#!/usr/bin/env node
// What code checks about the quote agent's proposal, and how a draft moves
// (api/_quote-agent.js, design 2026-12-19 sections 2, 3 and 7; PR 2).
//
// Holds shut:
//   1. A cited URL counts only when this run's own web results retrieved it;
//      a market price counts only when the opened page shows it.
//   2. At most two questions; a line promising hardware, or carrying a price,
//      link or contact detail, is removed and lowers confidence.
//   3. Confidence is the lower of code's and the model's.
//   4. The model's risk view raises the level one step at most, never lowers
//      it, never blocks, never touches a request the owner released.
//   5. End to end with a scripted model: one sweep drafts the X16 request at
//      the server price, saves it, emails the owner once (deduped by key),
//      and sends nothing to the customer.
//   6. Retries: after 10 min, then 30 min; the third counted failure is final;
//      an outage or the day's budget gives the try back and waits 2 h; a run
//      that died leaves a pending row resumed after 10 min.
//   7. Off, paused, or migration 145 missing: nothing is drafted and the
//      reason is plain. Held, blocked and likely-booked leads are skipped
//      with a reason.
//   8. Every value the agent writes into a CHECKed column of migration 145
//      is one the CHECK allows (values written through a variable are out of
//      check-status-constraint-drift's sight, so they are tied here).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import {
  verifyEvidence, confidenceFor, verifyProposal, escalatedLevel, draftEligibility, runQuoteAgent, autosendBlockersFor,
  RETRY_DELAYS_MIN, GIVE_BACK_DELAY_MIN, MAX_ATTEMPTS, DEAD_CLAIM_MINUTES, MAX_QUESTIONS, quoteAgentFlags, failureText,
  householdHoldsAutomation, agentStatus,
} from '../api/_quote-agent.js';
import { priceQuoteDraft } from '../api/booking/_quote-draft.js';
import { quotePriceInput } from '../api/_ai-research.js';
import { PROPOSAL_OUTCOMES, CONFIDENCE_LEVELS, TRIAGE_RISK_VIEWS, TRIAGE_SCHEMA } from '../api/_quote-agent.js';
import { AI_RUN_AGENTS, AiRun, runStatusForError } from '../api/_ai-cost.js';
import { RISK_LEVELS, INTAKE_INTENTS } from '../api/_intake-risk.js';
import {
  agentDb, scriptedClient, x16Script, x16Decision, contactFormLead, queueOf, response, toolUse, serverSearch, serverFetch,
  ENABLED_ENV, NOW, CASE_ID, X16,
} from './lib/quote-agent-fixtures.mjs';

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }
const MIN = 60 * 1000;
const priceX16 = async (input, opts = {}) => priceQuoteDraft({ zip: '78701', catalogLines: input.catalogLines, labor: input.labor, crewSize: input.crewSize, onsiteMinutesHigh: input.onsiteMinutesHigh, marketAnchors: opts.marketAnchors || [], env: {}, now: NOW });
const retrieved = () => new Map([
  ['https://maker.example.com/x16', { url: 'https://maker.example.com/x16', via: 'fetch', title: 'X16', text: 'Boxed weight 445 lb.' }],
  ['https://market.example.com/assembly', { url: 'https://market.example.com/assembly', via: 'fetch', title: 'Assembly', text: 'Treadmill assembly over 150 lbs: $189.99. Large equipment $165 - $230. Other jobs $75-$330.' }],
  ['https://search-only.example.com', { url: 'https://search-only.example.com', via: 'search', title: 'Listing', text: '' }],
]);

await check('a cited URL counts only when this run retrieved it; a price only when the opened page shows it', () => {
  const ev = verifyEvidence({
    product_facts: [
      { fact: 'Boxed weight', value: '445', unit: 'lb', urls: ['https://maker.example.com/x16'], estimate: false },
      { fact: 'Built weight', value: '430', unit: 'lb', urls: ['https://made-up.example.com/x16'], estimate: true },
    ],
    market_anchors: [
      { label: 'Retailer', amount_text: '$189.99', scope: 'Treadmill', url: 'https://market.example.com/assembly', comparable: true },
      { label: 'Range', amount_text: '$165-$230', scope: 'Large', url: 'https://market.example.com/assembly', comparable: true },
      { label: 'Wrong', amount_text: '$99.00', scope: 'Treadmill', url: 'https://market.example.com/assembly', comparable: true },
      { label: 'Search only', amount_text: '$150', scope: 'Treadmill', url: 'https://search-only.example.com', comparable: true },
      { label: 'Invented', amount_text: '$120', scope: 'Treadmill', url: 'https://never-opened.example.com', comparable: true },
      { label: 'Not alike', amount_text: '$75-$330', scope: 'Any job', url: 'https://market.example.com/assembly', comparable: false },
    ],
  }, { retrieved: retrieved() });
  assert.equal(ev.productFacts.length, 1);
  assert.equal(ev.dropped.facts, 1, 'a fact citing a page nobody opened is dropped');
  assert.equal(ev.dropped.anchors, 1);
  assert.deepEqual(ev.marketAnchors.map((a) => a.check), ['opened_price_found', 'opened_price_found', 'opened_price_not_found', 'search_result_not_opened', 'opened_price_found']);
  assert.deepEqual(ev.anchorsForPricing, [{ lowCents: 18999, highCents: 18999 }, { lowCents: 16500, highCents: 23000 }], 'only opened, found and comparable prices make the market band');
  assert.ok(ev.sources.every((s) => retrieved().has(s.url)));
});

await check('at most two questions; hardware promises and lines with a price, link or contact detail are removed', () => {
  const ev = verifyEvidence({
    questions: ['Is it upstairs?', 'Which model is it?', 'Is there parking?'],
    scope_included: ['Assemble the trainer', 'We will bring the mounting brackets for it', 'Includes a $20 haul-away', 'Call 512-555-0142 to book', 'See https://example.com'],
    easer_notes: ['Two people', 'Email sam.rivera@example.com'],
  }, { retrieved: new Map() });
  assert.equal(MAX_QUESTIONS, 2);
  assert.deepEqual(ev.questions, ['Is it upstairs?', 'Which model is it?']);
  assert.equal(ev.dropped.questions, 1);
  assert.deepEqual(ev.scopeIncluded, ['Assemble the trainer']);
  assert.equal(ev.dropped.hardware, 1);
  assert.equal(ev.dropped.lines, 4);
  assert.deepEqual(ev.easerNotes, ['Two people']);
});

await check('confidence is the lower of code\'s and the model\'s, with every reason named', async () => {
  const lead = contactFormLead();
  const anchors = [
    { label: 'A', amount_text: '$165-$230', scope: 'Large', url: 'https://market.example.com/assembly', comparable: true },
    { label: 'B', amount_text: '$75-$330', scope: 'Any', url: 'https://market.example.com/assembly', comparable: true },
  ];
  const clean = await verifyProposal({ decision: x16Decision({ market_anchors: anchors }), retrieved: retrieved(), lead, price: priceX16 });
  assert.equal(clean.priced.totalCents, 32908);
  assert.equal(clean.priced.marketPosition, 'in_band');
  assert.equal(clean.confidence, 'high', clean.confidenceReasons.join(' | '));
  const modelLow = await verifyProposal({ decision: x16Decision({ market_anchors: anchors, model_confidence: 'low' }), retrieved: retrieved(), lead, price: priceX16 });
  assert.equal(modelLow.confidence, 'low');
  assert.ok(modelLow.confidenceReasons.includes('The agent rated it low.'));
  const webError = await verifyProposal({ decision: x16Decision({ market_anchors: anchors }), retrieved: retrieved(), webErrors: [{ tool: 'web_fetch', code: 'url_not_accessible' }], lead, price: priceX16 });
  assert.equal(webError.confidence, 'medium');
  assert.ok(webError.confidenceReasons.includes('A web search or page could not be read.'));
  const noRisk = confidenceFor({ decision: x16Decision(), evidence: clean.evidence, priced: clean.priced, lead: { ...lead, risk: null } });
  assert.equal(noRisk.confidence, 'medium');
  const needsInfo = await verifyProposal({ decision: x16Decision({ outcome: 'needs_info', questions: ['Which model is it?'] }), retrieved: retrieved(), lead, price: priceX16 });
  assert.equal(needsInfo.confidence, 'low');
  const bad = await verifyProposal({ decision: x16Decision({ catalog_lines: [{ ...X16, item: 'Made-up trainer' }] }), retrieved: retrieved(), lead, price: priceX16 });
  assert.equal(bad.priced.ok, false);
  assert.equal(bad.confidence, 'low');
  // The lowest wins, whatever order the caps come in.
  assert.equal(confidenceFor({ decision: { outcome: 'priced', model_confidence: 'high' }, evidence: { dropped: {} }, priced: { ok: false, errors: ['x'] }, lead }).confidence, 'low');
});

await check('the model\'s risk view: one step up at most, never down, never block, never over the owner', () => {
  assert.equal(escalatedLevel('normal', 'review'), 'review');
  assert.equal(escalatedLevel('normal', 'hold'), 'review', 'normal goes to review, not straight to hold');
  assert.equal(escalatedLevel('review', 'hold'), 'hold');
  assert.equal(escalatedLevel('review', 'normal'), 'review', 'never lowered');
  assert.equal(escalatedLevel('hold', 'normal'), 'hold');
  assert.equal(escalatedLevel('hold', 'hold'), 'hold');
  assert.equal(escalatedLevel('normal', 'block'), 'normal', 'block is not a model view');
  assert.equal(escalatedLevel('block', 'normal'), 'block');
  assert.equal(escalatedLevel('normal', 'hold', { ownerVerdict: 'legit' }), 'normal', 'the owner released it');
});

await check('held, blocked, likely-booked and started requests are skipped with a reason', () => {
  const flags = quoteAgentFlags(ENABLED_ENV);
  const reason = (lead) => draftEligibility(lead, { flags, now: NOW }).reason;
  assert.equal(reason(contactFormLead({ state: 'held', risk: { id: 'r', level: 'hold', intent: 'quote' } })), 'Held for review.');
  assert.equal(reason(contactFormLead({ state: 'held', risk: { id: 'r', level: 'block', intent: 'quote' } })), 'Blocked.');
  assert.equal(reason(contactFormLead({ state: 'likely_booked' })), 'Likely booked by the same household.');
  assert.equal(reason(contactFormLead({ state: 'waiting_customer' })), 'Waiting on the customer.');
  assert.equal(reason(contactFormLead({ source: 'started_quote' })), 'Started quotes and unfinished bookings are listed for you, not drafted.');
  assert.equal(reason(contactFormLead({ risk: { id: 'r', level: 'normal', intent: 'pitch' } })), 'A sales pitch, not a request for work.');
  assert.equal(reason(contactFormLead({ receivedAt: new Date(NOW - 61 * 86400000).toISOString() })), 'Older than 60 days.');
  assert.equal(draftEligibility(contactFormLead(), { flags, now: NOW }).action, 'claim');
  // A household link drafts for the owner but holds any automatic send (PR 5).
  const held = contactFormLead({ automationHeld: true });
  assert.equal(draftEligibility(held, { flags, now: NOW }).eligible, true);
  assert.ok(autosendBlockersFor({ outcome: 'priced', confidence: 'high', lead: held, flags }).includes('A booking by the same household may already cover it.'));
  assert.equal(typeof householdHoldsAutomation, 'function');
});

await check('one sweep: the X16 draft at the server price, one owner email, nothing sent to the customer', async () => {
  const sb = agentDb();
  const client = scriptedClient(x16Script());
  const mails = [];
  let t = NOW;
  const run = () => runQuoteAgent(sb, { env: ENABLED_ENV, client, clock: () => (t += 5), notify: async (m) => { mails.push(m); return { ok: true }; }, loadQueue: queueOf(contactFormLead()) });
  const summary = await run();
  assert.equal(summary.drafted, 1, JSON.stringify(summary));
  const [row] = sb.db.ai_quote_proposals;
  assert.equal(row.status, 'drafted');
  assert.deepEqual([row.subtotal_cents, row.tax_cents, row.total_cents, row.easer_due_cents], [30400, 2508, 32908, 21280]);
  assert.match(row.customer_message, /\{total\}/, 'the stored message keeps its placeholder; code fills it when it is sent');
  assert.equal(row.autosend_eligible, false);
  assert.ok(row.autosend_blockers.includes('Automatic sending is off.'));
  assert.equal(row.model, 'claude-opus-5-5');
  assert.ok(row.run_id, 'the draft names its ai_runs row');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].meta.recipientType, 'owner');
  assert.equal(mails[0].meta.notificationKey, `quote-proposal-ready:${row.id}`);
  assert.match(mails[0].subject, /^Quote ready: Treadmill for Sam R\., \$329\.08$/);
  assert.match(mails[0].html, /Nothing has been sent\./);
  // Every request was a model call with tools; none forced a tool.
  assert.ok(client.calls.every((c) => c.params.tool_choice === undefined));
  assert.ok(client.calls.every((c) => c.params.model === 'claude-opus-5-5' && c.params.output_config.effort === 'high' && c.params.thinking.type === 'adaptive'));
  assert.ok(client.calls.every((c) => c.params.fallbacks === 'default' && c.params.betas.includes('server-side-fallback-2026-07-01')));
  // A second sweep finds the draft ready and does nothing.
  const again = await run();
  assert.equal(again.drafted, 0);
  assert.equal(client.calls.length, 3);
  assert.equal(mails.length, 1);
  assert.equal(sb.db.ai_quote_proposals.length, 1);
  // The case timeline says a draft is ready.
  assert.ok(sb.caseEvents.some((e) => /Quote agent: draft ready/.test(e.p_note || '')));
});

await check('retries: 10 min, then 30 min, then final; the card says so in plain words', async () => {
  assert.deepEqual([...RETRY_DELAYS_MIN], [10, 30, 120]);
  assert.equal(MAX_ATTEMPTS, 3);
  const sb = agentDb();
  const bad = x16Decision({ catalog_lines: [{ ...X16, item: 'Made-up trainer' }] });
  const client = scriptedClient([response({ stop_reason: 'tool_use', content: [toolUse('submit_quote_proposal', bad)] })]);
  const notes = [];
  const at = (offsetMin) => runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW + offsetMin * MIN, clock: () => NOW + offsetMin * MIN, notify: async (m) => { notes.push(m); }, loadQueue: queueOf(contactFormLead()) });
  let s = await at(0);
  let row = sb.db.ai_quote_proposals[0];
  assert.equal(s.failed, 1);
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, 1);
  assert.equal(Date.parse(row.next_attempt_at), NOW + 10 * MIN);
  assert.match(row.error_text, /could not be priced: Not in the catalog/);
  s = await at(5);
  assert.equal(client.calls.length, 1, 'not before its time');
  assert.ok(s.skipped.some((k) => /Next try after/.test(k.reason)));
  await at(11);
  row = sb.db.ai_quote_proposals[0];
  assert.equal(row.attempts, 2);
  assert.equal(Date.parse(row.next_attempt_at), NOW + 41 * MIN);
  await at(42);
  row = sb.db.ai_quote_proposals[0];
  assert.equal(row.attempts, 3);
  assert.equal(row.next_attempt_at, null, 'the third counted failure is final');
  assert.ok(sb.caseEvents.some((e) => /Quote agent: no draft\./.test(e.p_note || '')));
  s = await at(500);
  assert.equal(client.calls.length, 3);
  assert.ok(s.skipped.some((k) => k.reason === 'The agent could not prepare this.'));
  assert.equal(notes.length, 0, 'no owner email for a failed draft (the lead keeps its own alarm)');
});

await check('an outage gives the try back and waits 2 h; a dead run is resumed after 10 min', async () => {
  assert.equal(GIVE_BACK_DELAY_MIN, 120);
  const credit = Anthropic.APIError.generate(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, undefined, new Headers());
  const sb = agentDb();
  const client = scriptedClient([credit]);
  const s = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async () => {}, loadQueue: queueOf(contactFormLead()) });
  assert.equal(s.aiOutage?.code, 'AI_CREDIT_EXHAUSTED');
  const row = sb.db.ai_quote_proposals[0];
  assert.equal(row.attempts, 1);
  assert.equal(Date.parse(row.next_attempt_at), NOW + GIVE_BACK_DELAY_MIN * MIN);
  assert.equal(row.error_text, failureText('AI_CREDIT_EXHAUSTED'));
  assert.doesNotMatch(row.error_text, /\(\d{3}\)/, 'no status code for the owner');
  // A retry after an outage is not counted.
  const ok = scriptedClient(x16Script());
  await runQuoteAgent(sb, { env: ENABLED_ENV, client: ok, now: NOW + 121 * MIN, clock: () => NOW + 121 * MIN, notify: async () => {}, loadQueue: queueOf(contactFormLead()) });
  assert.equal(sb.db.ai_quote_proposals[0].status, 'drafted');
  assert.equal(sb.db.ai_quote_proposals[0].attempts, 1);

  // A pending row nobody finished: left alone for 10 minutes, then resumed.
  assert.equal(DEAD_CLAIM_MINUTES, 10);
  const dead = agentDb({ tables: { ai_quote_proposals: [{ id: '33333333-3333-4333-8333-333333333333', source_kind: 'case', case_id: CASE_ID, status: 'pending', attempts: 1, next_attempt_at: null, updated_at: new Date(NOW - 5 * MIN).toISOString(), created_at: new Date(NOW - 5 * MIN).toISOString() }] } });
  const c2 = scriptedClient(x16Script());
  let r = await runQuoteAgent(dead, { env: ENABLED_ENV, client: c2, now: NOW, clock: () => NOW, notify: async () => {}, loadQueue: queueOf(contactFormLead()) });
  assert.equal(c2.calls.length, 0);
  assert.ok(r.skipped.some((k) => k.reason === 'The agent is working on it.'));
  r = await runQuoteAgent(dead, { env: ENABLED_ENV, client: c2, now: NOW + 6 * MIN, clock: () => NOW + 6 * MIN, notify: async () => {}, loadQueue: queueOf(contactFormLead()) });
  assert.equal(r.drafted, 1);
  assert.equal(dead.db.ai_quote_proposals[0].attempts, 2, 'a resumed claim counts as a try');
});

await check('off, paused, or migration 145 missing: nothing is drafted and the reason is plain', async () => {
  const client = scriptedClient(x16Script());
  const off = await runQuoteAgent(agentDb(), { env: { ANTHROPIC_API_KEY: 'k' }, client, now: NOW, loadQueue: queueOf(contactFormLead()) });
  assert.equal(off.enabled, false);
  assert.equal(off.disabledReason, 'QUOTE_AGENT_ENABLED is not true.');
  const paused = await runQuoteAgent(agentDb({ controls: [{ agent: 'quote_agent', paused: true, autosend_paused: true }] }), { env: ENABLED_ENV, client, now: NOW, loadQueue: queueOf(contactFormLead()) });
  assert.equal(paused.paused, true);
  assert.equal(paused.disabledReason, 'Paused from the dashboard.');
  const missing = await runQuoteAgent(agentDb({ missing145: true }), { env: ENABLED_ENV, client, now: NOW, loadQueue: queueOf(contactFormLead()) });
  assert.equal(missing.missing145, true);
  assert.equal(missing.disabledReason, 'Migration 145 is not applied.');
  assert.equal(client.calls.length, 0, 'no model call in any of them');
  const status = await agentStatus(agentDb({ missing145: true }), { env: ENABLED_ENV, now: NOW });
  assert.equal(status.ok, true);
  assert.equal(status.missing145, true);
  assert.equal(status.state, 'Off. Migration 145 is not applied.');
  assert.ok(status.notes.some((n) => /Every request stays on the Leads board with its reply deadline/.test(n)));
});

await check('the agent status: totals are the sums of the lists beside them', async () => {
  const runs = [
    { id: 'r1', agent: 'quote_agent', step: 'research', status: 'ok', model_requested: 'claude-opus-5-5', model_used: 'claude-opus-5-5', cost_microusd: 340000, web_search_requests: 2, case_id: CASE_ID, started_at: new Date(NOW - 60 * MIN).toISOString() },
    { id: 'r2', agent: 'intake_risk', step: 'triage', status: 'ok', model_requested: 'claude-opus-5-5', model_used: 'claude-opus-5', cost_microusd: 30000, web_search_requests: 0, case_id: CASE_ID, started_at: new Date(NOW - 50 * MIN).toISOString() },
    { id: 'r3', agent: 'ai_assist', step: 'message_reply', status: 'ok', model_requested: 'claude-opus-5-5', model_used: 'claude-opus-5-5', cost_microusd: 120000, web_search_requests: 0, started_at: new Date(NOW - 40 * MIN).toISOString() },
    { id: 'r4', agent: 'ai_assist', step: 'message_reply', status: 'ok', model_requested: 'claude-opus-5-5', model_used: 'claude-opus-5-5', cost_microusd: 99000, web_search_requests: 0, started_at: new Date(NOW - 3 * 86400000).toISOString() },
  ];
  const s = await agentStatus(agentDb({ tables: { ai_runs: runs } }), { env: ENABLED_ENV, now: NOW });
  assert.equal(s.state, 'On. Drafts are prepared for you; nothing is sent without your tap.');
  assert.equal(s.today.runs.length, 3);
  assert.equal(s.today.totalMicrousd, s.today.runs.reduce((a, r) => a + r.costMicrousd, 0));
  assert.equal(s.today.quoteAgentMicrousd, 370000);
  assert.deepEqual(s.today.quoteAgentRunIds, ['r2', 'r1']);
  assert.equal(s.today.runs.find((r) => r.id === 'r2').fallbackServed, true);
  assert.equal(s.month.runs, s.month.byAgent.reduce((a, g) => a + g.runs, 0));
  assert.equal(s.month.totalMicrousd, s.month.byAgent.reduce((a, g) => a + g.costMicrousd, 0));
  assert.equal(s.autosend.enabled, false);
});

await check('every value written into a CHECKed column is one migration 145 allows', async () => {
  const sql = readFileSync(new URL('../api/migrations/145_quote_case_agent.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const allowed = (name) => {
    const m = sql.match(new RegExp(`CONSTRAINT ${name} CHECK \\(([^\\n]*)`));
    assert.ok(m, `${name} is in migration 145`);
    return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  };
  const subset = (values, name) => { for (const v of values) assert.ok(allowed(name).includes(v), `${v} is allowed by ${name}`); };
  assert.deepEqual([...PROPOSAL_OUTCOMES].sort(), allowed('ai_quote_proposals_outcome_check').sort());
  assert.deepEqual([...CONFIDENCE_LEVELS].sort(), allowed('ai_quote_proposals_confidence_check').sort());
  const draftSrc = readFileSync(new URL('../api/booking/_quote-draft.js', import.meta.url), 'utf8');
  subset([...new Set(draftSrc.match(/'[a-z]+_band'/g).map((x) => x.slice(1, -1)))], 'ai_quote_proposals_market_check');
  subset(TRIAGE_RISK_VIEWS, 'intake_risk_level_check');
  subset(TRIAGE_SCHEMA.properties.intent.enum, 'intake_risk_intent_check');
  assert.deepEqual([...RISK_LEVELS].sort(), allowed('intake_risk_level_check').sort());
  assert.deepEqual([...INTAKE_INTENTS].sort(), allowed('intake_risk_intent_check').sort());
  assert.deepEqual([...AI_RUN_AGENTS].sort(), allowed('ai_runs_agent_check').sort());
  for (const effort of allowed('ai_runs_effort_check')) assert.equal(new AiRun({ effort }).effort, effort);
  const statuses = allowed('ai_runs_status_check');
  subset(['AI_REFUSED', 'AI_NO_DECISION', 'AI_BUDGET', 'AI_TIMEOUT', 'AI_PRIVACY', 'X'].map(runStatusForError), 'ai_runs_status_check');
  for (const status of statuses.filter((x) => x !== 'running')) {
    const run = new AiRun({});
    await run.finish({ status });
    assert.equal(run.status, status);
  }
});

console.log(`\nQuote agent verify: ${passed} checks passed.`);

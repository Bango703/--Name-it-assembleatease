#!/usr/bin/env node
// The owner's actions on the agent's drafts (api/owner/quote-agent.js and
// api/_quote-agent.js; design 2026-12-19 section 8.5; PR 2).
//
// Holds shut:
//   1. The card's data (GET ?leadKey): every draft, newest first, with the
//      server's price for it now and the message with the price filled in;
//      a stored total that no longer matches today's price is flagged.
//   2. Dismiss needs a reason, is a compare-and-set on the draft, refuses a
//      draft of another request or one already sent, and notes the request.
//   3. Re-run only for a request still waiting and one the agent drafts; the
//      open draft is replaced and the next sweep picks the new one up.
//   4. Pause and resume are the instant switch; a paused agent drafts nothing.
//   5. Before migration 145 every action says so and changes nothing.
//   6. None of it sends anything to anyone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadLeadProposals, dismissProposal, rerunLead, setAgentPaused, runQuoteAgent, PROPOSALS_TABLE } from '../api/_quote-agent.js';
import { normalizeAgentAction, validateAgentAction, agentAction, AGENT_ACTIONS } from '../api/owner/quote-agent.js';
import { agentDb, scriptedClient, x16Script, contactFormLead, queueOf, ENABLED_ENV, NOW, CASE_ID, X16 } from './lib/quote-agent-fixtures.mjs';

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }
const MIN = 60 * 1000;
const LEAD_KEY = `case:${CASE_ID}`;
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555';
const iso = (t) => new Date(t).toISOString();

// A drafted X16 proposal as the agent stores it (the money is the server's, from priceQuoteDraft).
const drafted = (over = {}) => ({
  id: PROPOSAL_ID, source_kind: 'case', case_id: CASE_ID, booking_id: null, market_request_id: null,
  status: 'drafted', outcome: 'priced', catalog_lines: [{ ...X16 }], labor: null, crew_size: 2,
  onsite_minutes_low: 60, onsite_minutes_high: 120, zip: '78701',
  subtotal_cents: 30400, tax_cents: 2508, total_cents: 32908, easer_due_cents: 21280,
  customer_message: 'Hi Sam, assembling your incline trainer is {total}. Book it here: {book_link}',
  market_anchors: [], questions: [], confidence: 'high', confidence_reasons: [], autosend_blockers: ['Automatic sending is off.'],
  attempts: 1, next_attempt_at: null, model: 'claude-opus-5-5', run_id: null,
  created_at: iso(NOW - 30 * MIN), updated_at: iso(NOW - 30 * MIN),
  ...over,
});

await check('the card: every draft, the server\'s price now, the message with the price filled in', async () => {
  const sb = agentDb({ tables: { ai_quote_proposals: [drafted(), drafted({ id: '66666666-6666-4666-8666-666666666666', status: 'dismissed', dismiss_reason: 'Wrong item', updated_at: iso(NOW - 90 * MIN) })] } });
  const r = await loadLeadProposals(sb, LEAD_KEY, { env: ENABLED_ENV, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposals.map((p) => p.status), ['drafted', 'dismissed'], 'newest first');
  const head = r.proposals[0];
  assert.equal(head.stored.total, '$329.08');
  assert.equal(head.now.total, '$329.08');
  assert.equal(head.now.easerDueCents, 21280);
  assert.equal(head.priceChanged, false);
  assert.match(head.message, /assembling your incline trainer is \$329\.08\. Book it here: https:\/\/www\.assembleatease\.com\/book\?/);
  assert.equal(head.messageTemplate, drafted().customer_message, 'the stored template keeps its placeholders');
  assert.equal(r.proposals[1].now, null, 'only the newest open draft is re-priced');
  assert.equal(r.agent.enabled, true);
  for (const key of Object.keys(head)) assert.doesNotMatch(key, /^send|sendUrl|sendAction/i, 'the card carries no send action');

  // A stored total the catalog no longer gives is flagged; the card shows both.
  const stale = await loadLeadProposals(agentDb({ tables: { ai_quote_proposals: [drafted({ total_cents: 30000 })] } }), LEAD_KEY, { env: ENABLED_ENV, now: NOW });
  assert.equal(stale.proposals[0].priceChanged, true);
  assert.equal(stale.proposals[0].stored.total, '$300.00');
  assert.equal(stale.proposals[0].now.total, '$329.08');

  assert.deepEqual([(await loadLeadProposals(agentDb(), 'case:nope', { env: ENABLED_ENV })).status], [400]);
  const missing = await loadLeadProposals(agentDb({ missing145: true }), LEAD_KEY, { env: ENABLED_ENV });
  assert.deepEqual([missing.status, missing.error], [503, 'Migration 145 is not applied, so the agent has no drafts.']);
});

await check('dismiss: a reason, a compare-and-set, the right request, noted on the case', async () => {
  const sb = agentDb({ tables: { ai_quote_proposals: [drafted()] } });
  assert.equal((await dismissProposal(sb, { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'no' }, { now: NOW })).code, 'REASON_REQUIRED');
  const other = await dismissProposal(sb, { proposalId: PROPOSAL_ID, leadKey: 'case:77777777-7777-4777-8777-777777777777', reason: 'Wrong request' }, { now: NOW });
  assert.deepEqual([other.status, other.code], [409, 'PROPOSAL_LEAD_MISMATCH']);
  const r = await dismissProposal(sb, { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'They want two machines, not one.' }, { now: NOW });
  assert.equal(r.ok, true);
  const row = sb.db.ai_quote_proposals[0];
  assert.deepEqual([row.status, row.decided_by, row.dismiss_reason, row.decided_at], ['dismissed', 'owner', 'They want two machines, not one.', iso(NOW)]);
  assert.ok(sb.caseEvents.some((e) => e.p_note === 'Quote agent draft dismissed by the owner: They want two machines, not one.'));
  const again = await dismissProposal(sb, { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'Again' }, { now: NOW + MIN });
  assert.equal(again.alreadyDismissed, true, 'a second tap changes nothing');
  assert.equal(sb.db.ai_quote_proposals[0].decided_at, iso(NOW));
  const sent = await dismissProposal(agentDb({ tables: { ai_quote_proposals: [drafted({ status: 'sent', decided_by: 'owner', decided_at: iso(NOW) })] } }), { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'Too late' }, { now: NOW });
  assert.deepEqual([sent.status, sent.code], [409, 'PROPOSAL_CLOSED']);
  assert.equal((await dismissProposal(agentDb(), { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'Gone' }, { now: NOW })).code, 'PROPOSAL_NOT_FOUND');

  // A stale card: the draft changed after the owner's screen read it. Nothing is written.
  const live = agentDb({ tables: { ai_quote_proposals: [drafted({ updated_at: iso(NOW - 5 * MIN) })] } });
  const stale = Object.create(live);
  let served = false;
  stale.from = (table) => {
    if (table === 'ai_quote_proposals' && !served) {
      served = true;
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: drafted(), error: null }) }) }) };
    }
    return live.from(table);
  };
  const changed = await dismissProposal(stale, { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'Stale screen' }, { now: NOW });
  assert.deepEqual([changed.status, changed.code], [409, 'PROPOSAL_CHANGED']);
  assert.equal(live.db.ai_quote_proposals[0].status, 'drafted', 'a stale card changes nothing');
  assert.equal(live.caseEvents.length, 0, 'and notes nothing');
  const missing = await dismissProposal(agentDb({ missing145: true }), { proposalId: PROPOSAL_ID, leadKey: LEAD_KEY, reason: 'Anything' }, { now: NOW });
  assert.deepEqual([missing.status, missing.error], [503, 'Migration 145 is not applied. Nothing was changed.']);
});

await check('re-run: only a waiting request the agent drafts; the open draft is replaced and the next sweep drafts it', async () => {
  const lead = contactFormLead();
  const sb = agentDb({ tables: { ai_quote_proposals: [drafted()] } });
  const off = await rerunLead(sb, { leadKey: LEAD_KEY }, { env: { ANTHROPIC_API_KEY: 'k' }, now: NOW, loadQueue: queueOf(lead) });
  assert.deepEqual([off.status, off.code], [409, 'AGENT_OFF']);
  const paused = await rerunLead(agentDb({ controls: [{ agent: 'quote_agent', paused: true, autosend_paused: true }] }), { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(lead) });
  assert.deepEqual([paused.status, paused.error], [409, 'The quote agent is paused. Resume it, then re-run.']);
  const gone = await rerunLead(sb, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf() });
  assert.deepEqual([gone.status, gone.code], [404, 'LEAD_NOT_WAITING']);
  const held = await rerunLead(sb, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(contactFormLead({ state: 'held' })) });
  assert.deepEqual([held.status, held.error], [409, 'The agent does not draft this request: Held for review.']);
  assert.equal(sb.db.ai_quote_proposals.length, 1, 'nothing changed by a refused re-run');

  const r = await rerunLead(sb, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(lead) });
  assert.equal(r.ok, true);
  const [old, fresh] = sb.db.ai_quote_proposals;
  assert.equal(old.status, 'superseded');
  assert.deepEqual([fresh.status, fresh.attempts, fresh.next_attempt_at], ['pending', 1, iso(NOW)]);
  assert.ok(sb.caseEvents.some((e) => e.p_note === 'The owner asked the quote agent for a new draft.'));
  const client = scriptedClient(x16Script());
  const s = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW + MIN, clock: () => NOW + MIN, notify: async () => ({ ok: true }), loadQueue: queueOf(lead) });
  assert.equal(s.drafted, 1, JSON.stringify(s));
  assert.equal(sb.db[PROPOSALS_TABLE].find((p) => p.id === fresh.id).status, 'drafted');
  assert.equal(sb.db[PROPOSALS_TABLE].filter((p) => ['pending', 'drafted'].includes(p.status)).length, 1, 'one open draft per request');
});

await check('pause and resume: the instant switch; a paused agent drafts nothing', async () => {
  const sb = agentDb();
  const p = await setAgentPaused(sb, { paused: true }, { now: NOW });
  assert.deepEqual([p.ok, p.paused], [true, true]);
  assert.equal(sb.db.ai_agent_controls.find((c) => c.agent === 'quote_agent').updated_by, 'owner');
  const client = scriptedClient(x16Script());
  const s = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.deepEqual([s.paused, s.drafted, client.calls.length], [true, 0, 0]);
  const r = await setAgentPaused(sb, { paused: false }, { now: NOW + MIN });
  assert.equal(r.paused, false);
  const s2 = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW + MIN, clock: () => NOW + MIN, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(s2.drafted, 1);
  const missing = await setAgentPaused(agentDb({ missing145: true }), { paused: true }, { now: NOW });
  assert.deepEqual([missing.status, missing.error], [503, 'Migration 145 is not applied. Nothing was changed.']);
});

await check('the route: four agent actions, plain refusals, no send action anywhere', async () => {
  assert.deepEqual([...AGENT_ACTIONS], ['dismiss', 'rerun', 'pause', 'resume']);
  assert.equal(validateAgentAction(normalizeAgentAction({ action: 'send', leadKey: LEAD_KEY })), 'That action is not available.');
  assert.equal(validateAgentAction(normalizeAgentAction({ action: 'rerun', leadKey: 'nope' })), 'The request is missing its reference. Refresh Live Ops.');
  assert.equal(validateAgentAction(normalizeAgentAction({ action: 'dismiss', leadKey: LEAD_KEY, proposalId: 'x', reason: 'Because' })), 'The draft is missing its reference. Refresh Live Ops.');
  assert.equal(validateAgentAction(normalizeAgentAction({ action: 'dismiss', leadKey: LEAD_KEY, proposalId: PROPOSAL_ID, reason: '  ' })), 'Say why you are dismissing it.');
  assert.equal(validateAgentAction(normalizeAgentAction({ action: ' PAUSE ' })), null);
  const sb = agentDb();
  assert.equal((await agentAction(sb, normalizeAgentAction({ action: 'pause' }), { now: NOW })).paused, true);
  assert.equal((await agentAction(sb, normalizeAgentAction({ action: 'resume' }), { now: NOW })).paused, false);
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const agent = read('api/_quote-agent.js');
  for (const fn of ['dismissProposal', 'rerunLead', 'setAgentPaused', 'loadLeadProposals', 'previewProposal']) {
    const start = agent.indexOf(`export async function ${fn}(`);
    assert.ok(start > 0, fn);
    const body = agent.slice(start, agent.indexOf('\nexport ', start + 10));
    assert.doesNotMatch(body, /\b(sendEmail|sendSms|sendText|sendPushToUser|sendCustomerPush|notify|tell)\(/, `${fn} sends nothing`);
  }
});

console.log(`\nQuote agent owner actions: ${passed} checks passed.`);

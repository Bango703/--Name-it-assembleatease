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
//   7. Spam and Scam: a contact-form or phone request only, a compare-and-set
//      on the current risk check, the case closed through its domain service
//      with no message to the sender (PR 2, owner card).
//   8. The card's words: which "use" button a draft gets and why not, the price
//      checks, the risk panel, the retry line and the last run, all in plain
//      words with no raw error code.
//   9. Re-run never races a run that holds a fresh claim (409 AGENT_WORKING,
//      and the card hides the button); it replaces a failed draft too, so a
//      request is never counted twice on the panel, and the sweep closes a
//      failed draft whose request left the queue. A final failed draft hands
//      the case back to AI assist.
//  10. "Use this price" is refused when a quote is already out, when the
//      request no longer waits for a price, and for labor priced for a crew
//      (the quote window records no crew); a draft that no longer prices says
//      why once, in the owner's words.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  loadLeadProposals, dismissProposal, rerunLead, setAgentPaused, runQuoteAgent, PROPOSALS_TABLE,
  proposalUseVerdict, priceChecks, riskOwnerView, retryLine, lastRunSummary, agentStatus, quoteAgentOwnedCaseIds,
} from '../api/_quote-agent.js';
import {
  normalizeAgentAction, validateAgentAction, agentAction, AGENT_ACTIONS,
  normalizeLeadAction, validateLeadAction, markLeadVerdict, LEAD_ACTIONS, LEAD_VERDICT_EVENT,
} from '../api/owner/quote-agent.js';
import { computeLeadQueue } from '../api/_lead-queue.js';
import { agentDb, scriptedClient, x16Script, contactFormLead, caseRow, queueOf, ENABLED_ENV, NOW, CASE_ID, RISK_ID, X16 } from './lib/quote-agent-fixtures.mjs';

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
  assert.match(head.message, /^Assembling your incline trainer is \$329\.08\. Book it here: https:\/\/www\.assembleatease\.com\/book\?/, 'filled in, with no greeting of its own (the email adds one)');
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
  // The card sends the draft's updatedAt; a draft that changed since is refused before any write.
  const moved = agentDb({ tables: { ai_quote_proposals: [drafted({ updated_at: iso(NOW - 5 * MIN) })] } });
  const behind = await agentAction(moved, normalizeAgentAction({ action: 'dismiss', leadKey: LEAD_KEY, proposalId: PROPOSAL_ID, reason: 'Old screen', updatedAt: iso(NOW - 30 * MIN) }), { now: NOW });
  assert.deepEqual([behind.status, behind.code, behind.error], [409, 'PROPOSAL_CHANGED', 'This draft changed while you were looking. Refresh Live Ops.']);
  assert.equal(moved.db.ai_quote_proposals[0].status, 'drafted', 'an out-of-date card changes nothing');
  const current = await agentAction(moved, normalizeAgentAction({ action: 'dismiss', leadKey: LEAD_KEY, proposalId: PROPOSAL_ID, reason: 'Current screen', updatedAt: iso(NOW - 5 * MIN) }), { now: NOW });
  assert.equal(current.ok, true, 'the card that matches the draft dismisses it');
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

await check('re-run never races a run at work; a failed draft is replaced and leaves the panel', async () => {
  const lead = contactFormLead();
  // A run claimed it four minutes ago and is still researching: Re-run is refused and hidden.
  const claimed = drafted({ status: 'pending', outcome: null, total_cents: null, next_attempt_at: null, updated_at: iso(NOW - 4 * MIN), created_at: iso(NOW - 4 * MIN) });
  const busy = agentDb({ tables: { ai_quote_proposals: [claimed] } });
  const refused = await rerunLead(busy, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(lead) });
  assert.deepEqual([refused.status, refused.code, refused.error], [409, 'AGENT_WORKING', 'The agent is working on it. Refresh in a few minutes.']);
  assert.deepEqual(busy.db.ai_quote_proposals.map((p) => p.status), ['pending'], 'the run at work keeps its claim');
  const card = await loadLeadProposals(busy, LEAD_KEY, { env: ENABLED_ENV, now: NOW });
  assert.deepEqual(card.proposals[0].rerun, { ok: false, reason: 'The agent is working on it.' }, 'the card hides Re-run');
  // A claim past the dead-claim window, or a draft queued for the next run, may be replaced.
  for (const row of [
    { ...claimed, updated_at: iso(NOW - 11 * MIN) },
    { ...claimed, next_attempt_at: iso(NOW + 5 * MIN), updated_at: iso(NOW - MIN) },
  ]) {
    const sb = agentDb({ tables: { ai_quote_proposals: [row] } });
    assert.equal((await rerunLead(sb, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(lead) })).ok, true);
    assert.deepEqual(sb.db.ai_quote_proposals.map((p) => p.status), ['superseded', 'pending']);
  }

  // A final failed draft: Re-run replaces it, the next sweep drafts, and the
  // panel counts the request once, as the draft that is ready.
  const failed = drafted({ status: 'failed', outcome: null, total_cents: null, error_code: 'AI_NO_DECISION', error_text: 'The agent did not reach a decision.', attempts: 3, next_attempt_at: null });
  const sb = agentDb({ tables: { ai_quote_proposals: [failed] } });
  assert.equal((await quoteAgentOwnedCaseIds(sb, [caseRow({ created_at: iso(NOW - 3 * 3600 * 1000) })], { env: ENABLED_ENV, now: NOW, ownerAddress: 'owner@example.com' })).has(CASE_ID), false, 'a final failed draft hands the case back to AI assist');
  const retrying = agentDb({ tables: { ai_quote_proposals: [{ ...failed, attempts: 1, next_attempt_at: iso(NOW + 10 * MIN) }] } });
  assert.equal((await quoteAgentOwnedCaseIds(retrying, [caseRow()], { env: ENABLED_ENV, now: NOW, ownerAddress: 'owner@example.com' })).has(CASE_ID), true, 'a failed draft that will try again stays the agent\'s');
  assert.equal((await rerunLead(sb, { leadKey: LEAD_KEY }, { env: ENABLED_ENV, now: NOW, loadQueue: queueOf(lead) })).ok, true);
  assert.equal(sb.db.ai_quote_proposals[0].status, 'superseded', 'the failed draft is replaced');
  const s = await runQuoteAgent(sb, { env: ENABLED_ENV, client: scriptedClient(x16Script()), now: NOW + MIN, clock: () => NOW + MIN, notify: async () => ({ ok: true }), loadQueue: queueOf(lead) });
  assert.equal(s.drafted, 1, JSON.stringify(s));
  const panel = await agentStatus(sb, { env: ENABLED_ENV, now: NOW + 2 * MIN });
  assert.deepEqual(panel.drafts.groups.map((g) => [g.status, g.rows.length]), [['drafted', 1]], 'no failed group after the re-run');

  // Two open rows for one request (a failure and a newer draft): counted once, as the newest.
  const both = agentDb({ tables: { ai_quote_proposals: [failed, drafted({ id: '66666666-6666-4666-8666-666666666666', updated_at: iso(NOW - MIN) })] } });
  const twice = await agentStatus(both, { env: ENABLED_ENV, now: NOW });
  assert.deepEqual(twice.drafts.groups.map((g) => [g.status, g.rows.length]), [['drafted', 1]]);
  assert.equal(twice.drafts.rows.length, 1);

  // A failed draft whose request left the queue is closed by the sweep's reconcile step.
  const left = agentDb({ tables: { ai_quote_proposals: [failed] } });
  const swept = await runQuoteAgent(left, { env: ENABLED_ENV, client: scriptedClient([]), now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf() });
  assert.equal(swept.superseded, 1);
  assert.equal(left.db.ai_quote_proposals[0].status, 'superseded');
  assert.equal((await agentStatus(left, { env: ENABLED_ENV, now: NOW })).drafts.rows.length, 0, 'it leaves the panel');
});

await check('"Use this price": refused when a quote is already out, when the request no longer waits, and for a labor crew', async () => {
  const BOOKING_ID = '33333333-3333-4333-8333-333333333333';
  const booking = (over = {}) => ({
    id: BOOKING_ID, ref: 'AAE-QATEST0001', status: 'pending', payment_status: 'not_required', payment_method_type: 'card', quote_amount_cents: null,
    service: 'Fitness Equipment', details: 'Treadmill', address: null, customer_name: 'Sam Rivera', customer_email: 'sam.rivera@example.com', customer_phone: '(512) 555-0142',
    service_city: 'Austin', service_zip: '78701', date: '2026-12-28', time: '10:00 AM', created_at: iso(NOW - 3 * 3600 * 1000), ...over,
  });
  const bookingDraft = (over = {}) => drafted({ source_kind: 'booking', case_id: null, booking_id: BOOKING_ID, customer_message: 'Assembling your incline trainer is {total}.', ...over });
  const use = async (bookingOver = {}, draftOver = {}) => {
    const sb = agentDb({ tables: { bookings: [booking(bookingOver)], ai_quote_proposals: [bookingDraft(draftOver)] } });
    const r = await loadLeadProposals(sb, `booking:${BOOKING_ID}`, { env: ENABLED_ENV, now: NOW });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.proposals[0];
  };
  const waiting = await use();
  assert.deepEqual([waiting.use.kind, waiting.use.ok, waiting.use.totalCents], ['price', true, 32908], 'a request waiting for a price may use it');
  assert.equal(waiting.now.crewSize, 2, 'the card carries the crew to the quote window');
  const out = await use({ payment_status: 'quote_pending_approval', quote_amount_cents: 35000 });
  assert.deepEqual([out.use.ok, out.use.reason], [false, 'A quote for $350.00 is already out. Set a new amount yourself to resend it.']);
  const confirmed = await use({ status: 'confirmed', payment_status: 'authorized' });
  assert.deepEqual([confirmed.use.ok, confirmed.use.reason], [false, 'This request no longer waits for a price.']);
  // Labor for two people: the quote window records no crew, so it would go out as a one-person job.
  const crew = await use({}, { catalog_lines: [], labor: { hours: 3, crew: 2 }, crew_size: 2, total_cents: null });
  assert.deepEqual([crew.use.ok, crew.use.reason], [false, 'This draft prices labor for a crew of 2. Ask Easers for a price, or set the price yourself.']);
  const solo = await use({}, { catalog_lines: [], labor: { hours: 3, crew: 1 }, crew_size: 1, total_cents: null });
  assert.equal(solo.use.ok, true, 'labor for one person may use the price');
  // A draft that no longer prices says why once, on the button, in the owner's words.
  const retired = await use({}, { catalog_lines: [{ ...X16, item: 'Retired treadmill model' }] });
  assert.equal(retired.use.reason, 'It no longer prices: Fitness Equipment: Retired treadmill model is not in the catalog. Re-run it, or price it yourself.');
  assert.equal(retired.previewProblem, null, 'said once: the button carries it');
  assert.doesNotMatch(JSON.stringify(retired), /match_catalog|Use the exact name/);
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

// The case-status RPC as migration 130 runs it: a compare-and-set on the status.
function transitionRpc(calls) {
  return (args, db) => {
    calls.push(args);
    const row = (db.operations_cases || []).find((c) => c.id === args.p_case_id);
    if (!row || row.status !== args.p_expected_status) return { data: null, error: { message: 'The case changed.' } };
    row.status = args.p_target_status;
    return { data: [{ ...row }], error: null };
  };
}
const heldRisk = (over = {}) => ({
  id: RISK_ID, case_id: CASE_ID, booking_id: null, market_request_id: null, intent: 'quote', score: 70, level: 'hold',
  signals: [{ code: 'link_in_message', label: 'A link in the message', evidence: 'example.net/offer', hard: false }],
  owner_verdict: null, owner_verdict_at: null, hold_expires_at: iso(NOW + 60 * MIN), superseded_at: null, model_view: null, ...over,
});

await check('spam and scam: a case only, a compare-and-set, the case closed with no message, nothing sent', async () => {
  assert.deepEqual([...LEAD_ACTIONS], ['release', 'spam', 'scam']);
  assert.equal(validateLeadAction(normalizeLeadAction({ action: ' SCAM ', riskId: RISK_ID, leadKey: LEAD_KEY })), null);
  assert.equal(validateLeadAction(normalizeLeadAction({ action: 'spam', riskId: 'x', leadKey: LEAD_KEY })), 'This request has no risk check to mark. Refresh Live Ops.');
  assert.equal(validateLeadAction(normalizeLeadAction({ action: 'block', riskId: RISK_ID, leadKey: LEAD_KEY })), 'That action is not available.');

  const calls = [];
  const sb = agentDb({ tables: { intake_risk_assessments: [heldRisk()], activity_logs: [] }, rpc: { transition_operations_case_v1: transitionRpc(calls) } });
  const r = await markLeadVerdict(sb, normalizeLeadAction({ action: 'scam', riskId: RISK_ID, leadKey: LEAD_KEY }), { now: new Date(NOW) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.verdict, r.previousLevel, r.caseClosed, r.caseRef, r.offerBlock, r.warning, r.alreadyMarked], ['scam', 'hold', true, 'AAE-CS-TEST-0001', true, null, false]);
  const risk = sb.db.intake_risk_assessments[0];
  assert.deepEqual([risk.owner_verdict, risk.level, risk.hold_expires_at, risk.owner_verdict_at], ['scam', 'block', null, iso(NOW)]);
  assert.equal(sb.db.operations_cases[0].status, 'closed');
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].p_expected_status, calls[0].p_target_status, calls[0].p_public_message, calls[0].p_confirmed], ['open', 'closed', null, true], 'closed with no message to the sender');
  assert.equal(calls[0].p_note, 'Closed as scam on the Leads board. Nothing was sent to the sender.');
  const logged = sb.db.activity_logs.find((a) => a.event_type === LEAD_VERDICT_EVENT);
  assert.deepEqual([logged.metadata.verdict, logged.metadata.previousLevel, logged.metadata.caseClosed], ['scam', 'hold', true]);

  // Before: the request sits in Held. After: the closed case is off the board.
  const before = computeLeadQueue({ cases: [{ ...sb.db.operations_cases[0], status: 'open' }], risks: [heldRisk()], now: NOW });
  assert.deepEqual(before.lanes.held.map((l) => l.caseId), [CASE_ID]);
  const after = computeLeadQueue({ cases: [{ ...sb.db.operations_cases[0] }], risks: [risk], now: NOW });
  assert.equal(after.leads.filter((l) => l.caseId === CASE_ID).length, 0, 'a closed case is off the board');

  // A second tap: no second write, no second close.
  const again = await markLeadVerdict(sb, normalizeLeadAction({ action: 'scam', riskId: RISK_ID, leadKey: LEAD_KEY }), { now: new Date(NOW + MIN) });
  assert.deepEqual([again.ok, again.alreadyMarked, again.caseClosed, again.verdictAt], [true, true, true, iso(NOW)]);
  assert.equal(calls.length, 1, 'an already closed case is not closed again');
  // A different verdict is refused with the one already given.
  const other = await markLeadVerdict(sb, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }), { now: new Date(NOW) });
  assert.deepEqual([other.status, other.code, other.error], [409, 'RISK_VERDICT_EXISTS', 'You already marked this request scam. Nothing was changed.']);
  const legit = agentDb({ tables: { intake_risk_assessments: [heldRisk({ owner_verdict: 'legit', level: 'normal' })] } });
  assert.equal((await markLeadVerdict(legit, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }))).error, 'You already marked this request a real customer. Nothing was changed. To drop it, close it in Cases.');

  // A booking quote is declined from Bookings, never closed as spam here.
  const booking = await markLeadVerdict(agentDb(), normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: 'booking:33333333-3333-4333-8333-333333333333' }));
  assert.deepEqual([booking.status, booking.code, booking.error], [409, 'VERDICT_NEEDS_CASE', 'Spam and Scam close a contact-form or phone request. Decline a booking from Bookings.']);
  // Another request's check, a replaced check, a missing check: refused, nothing written.
  const wrong = await markLeadVerdict(agentDb({ tables: { intake_risk_assessments: [heldRisk()] } }), normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: 'case:77777777-7777-4777-8777-777777777777' }));
  assert.equal(wrong.code, 'RISK_LEAD_MISMATCH');
  const replaced = agentDb({ tables: { intake_risk_assessments: [heldRisk({ superseded_at: iso(NOW - MIN) })] } });
  assert.equal((await markLeadVerdict(replaced, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }))).code, 'RISK_SUPERSEDED');
  assert.equal(replaced.db.intake_risk_assessments[0].owner_verdict, null);
  assert.equal((await markLeadVerdict(agentDb({ tables: { intake_risk_assessments: [] } }), normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }))).code, 'RISK_NOT_FOUND');
  const missing = await markLeadVerdict(agentDb({ missing145: true }), normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }));
  assert.deepEqual([missing.status, missing.error], [503, 'Migration 145 is not applied, so there is no risk check to mark. Nothing was changed.']);

  // The mark holds when the close does not; the owner is told to close it in Cases.
  const stuck = agentDb({ tables: { intake_risk_assessments: [heldRisk()], activity_logs: [] }, rpc: { transition_operations_case_v1: () => ({ data: null, error: { message: 'boom' } }) } });
  const warned = await markLeadVerdict(stuck, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }), { now: new Date(NOW) });
  assert.deepEqual([warned.ok, warned.caseClosed, warned.offerBlock, warned.warning], [true, false, false, 'Marked spam, but the case did not close. Close it in Cases.']);
  assert.equal(stuck.db.intake_risk_assessments[0].owner_verdict, 'spam');
  const waiting = agentDb({ tables: { operations_cases: [{ ...sb.db.operations_cases[0], status: 'resolved' }], intake_risk_assessments: [heldRisk()], activity_logs: [] } });
  assert.equal((await markLeadVerdict(waiting, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }))).caseClosed, true, 'a resolved case needs no close');
  const escalated = agentDb({ tables: { operations_cases: [{ ...sb.db.operations_cases[0], status: 'escalated' }], intake_risk_assessments: [heldRisk()], activity_logs: [] } });
  assert.equal((await markLeadVerdict(escalated, normalizeLeadAction({ action: 'spam', riskId: RISK_ID, leadKey: LEAD_KEY }))).warning, 'Marked spam, but the case is escalated. Close it in Cases.');

  // Nothing reaches the sender: no email, text or push, and only the closing RPC and the case's own event log run.
  for (const db of [sb, stuck]) {
    for (const entry of db.log || []) if (entry.rpc) assert.ok(['transition_operations_case_v1', 'append_operations_case_event_v1'].includes(entry.rpc), entry.rpc);
  }
});

await check('the card\'s words: the use button, the price checks, the risk panel, the retry line, the last run', async () => {
  const okPreview = { ok: true, priced: { totalCents: 32908 }, message: { ok: true, text: 'Hi', problems: [] } };
  assert.deepEqual(proposalUseVerdict(drafted({ source_kind: 'booking' }), { preview: okPreview }), { kind: 'price', ok: true, reason: null, totalCents: 32908 });
  assert.deepEqual(proposalUseVerdict(drafted({ source_kind: 'booking' }), {}), { kind: 'price', ok: false, reason: 'Today\'s price could not be checked. Re-run it, or price it yourself.' });
  assert.equal(proposalUseVerdict(drafted({ source_kind: 'booking', outcome: 'out_of_scope' }), { preview: okPreview }).reason, 'This draft has no price.');
  assert.equal(proposalUseVerdict(drafted({ source_kind: 'booking' }), { preview: { ok: false, reason: 'The item is no longer in the catalog.' } }).reason, 'The item is no longer in the catalog.');
  assert.deepEqual(proposalUseVerdict(drafted(), { preview: okPreview }), { kind: 'reply', ok: true, reason: null });
  assert.equal(proposalUseVerdict(drafted(), { preview: { ok: true, priced: {}, message: { ok: false, problems: ['It promises hardware.'] } } }).reason, 'The message needs your words: It promises hardware.');
  assert.equal(proposalUseVerdict(drafted({ customer_message: null }), { preview: okPreview }).reason, 'The draft has no message. Write your own.');
  for (const status of ['pending', 'failed', 'dismissed', 'sent']) assert.deepEqual(proposalUseVerdict(drafted({ status }), { preview: okPreview }).kind, null, `${status}: no use button`);

  assert.deepEqual(priceChecks({ ok: false }), []);
  assert.deepEqual(priceChecks({ ok: true, meetsProfitFloor: true, meetsCrewFloor: true, marketPosition: 'in_band' }), []);
  const checks = priceChecks({ ok: true, zipAssumed: true, meetsProfitFloor: false, contributionCents: 1500, minContributionCents: 2500, meetsCrewFloor: false, perPersonHourCents: 3000, crewFloorCents: 4000, marketPosition: 'above_band' });
  assert.equal(checks.length, 4);
  assert.match(checks[0], /No Texas ZIP code is known/);
  assert.equal(checks[1], 'Below the profit floor: we keep $15.00 after the card fee, under the $25.00 minimum.');
  assert.equal(checks[2], 'Under-priced for the crew: $30.00 per person-hour, under the $40.00 floor.');
  assert.equal(checks[3], 'More than 15% above the highest comparable price.');

  const risk = riskOwnerView(heldRisk({ model_view: { risk_view: 'hold', summary: 'Asks for payment by gift card.', reasons: ['Gift card'], at: iso(NOW) } }), { now: NOW });
  assert.deepEqual([risk.level, risk.levelLabel, risk.ownerVerdict], ['hold', 'Held', null]);
  assert.deepEqual(risk.signals, [{ label: 'A link in the message', evidence: 'example.net/offer', hard: false }]);
  assert.equal(risk.aiView.summary, 'Asks for payment by gift card.');
  assert.equal(riskOwnerView(heldRisk({ hold_expires_at: iso(NOW - MIN) }), { now: NOW }).level, 'review', 'an expired hold reads as review');
  assert.equal(riskOwnerView(heldRisk({ signals: ['contact_blocked'] }), { now: NOW }).signals[0].label, 'A check on this request', 'a bare code is never shown');
  assert.equal(riskOwnerView(null), null);

  assert.equal(retryLine(drafted()), null);
  assert.equal(retryLine(drafted({ status: 'failed', next_attempt_at: '2026-12-21T20:00:00Z' })), 'The agent tries again after 2026-12-21 2:00 PM CT.');
  assert.equal(retryLine(drafted({ status: 'failed', next_attempt_at: null })), 'The agent will not try again on its own. Re-run it, or price it yourself.');

  assert.equal(lastRunSummary({ status: 'success', error_text: 'disabled: QUOTE_AGENT_ENABLED is not true.' }), 'Did not run: QUOTE_AGENT_ENABLED is not true.');
  assert.equal(lastRunSummary({ status: 'success', error_text: 'disabled: something new' }), 'Did not run: it was off.');
  assert.equal(lastRunSummary({ status: 'error', error_text: 'TypeError: x is undefined at line 12' }), 'The run stopped on an error. The next run is within 5 minutes.');
  assert.equal(lastRunSummary({ status: 'partial', records_processed: 2, error_text: 'case:1 HTTP 529' }), 'Ran with problems: 2 handled; the rest are retried on later runs.');
  assert.equal(lastRunSummary({ status: 'success', records_processed: 0 }), 'Ran: nothing was waiting.');
  assert.equal(lastRunSummary({ status: 'success', records_processed: 3 }), 'Ran: 3 handled.');

  // A failed draft: the owner reads what happened, never the stored code.
  const failedRow = drafted({ status: 'failed', outcome: null, total_cents: null, error_code: 'AI_CREDIT_EXHAUSTED', error_text: 'The AI account is out of credit. Add credit, then re-run it.', next_attempt_at: null });
  const card = await loadLeadProposals(agentDb({ tables: { ai_quote_proposals: [failedRow] } }), LEAD_KEY, { env: ENABLED_ENV, now: NOW });
  assert.equal(card.proposals[0].error, 'The AI account is out of credit. Add credit, then re-run it.');
  assert.doesNotMatch(JSON.stringify(card.proposals[0]), /AI_CREDIT_EXHAUSTED/);
  const bare = await loadLeadProposals(agentDb({ tables: { ai_quote_proposals: [{ ...failedRow, error_text: null }] } }), LEAD_KEY, { env: ENABLED_ENV, now: NOW });
  assert.equal(bare.proposals[0].error, 'The agent could not prepare this.');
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
  // The owner route imports no way to reach a customer or an Easer.
  const route = read('api/owner/quote-agent.js');
  assert.doesNotMatch(route, /\b(sendEmail|sendSms|sendText|sendPushToUser|sendCustomerPush|sendOperationCaseUpdate)\b/, 'the owner route sends nothing');
  assert.doesNotMatch(route, /publicMessage\s*:/, 'no case transition here carries a message to the sender');
});

console.log(`\nQuote agent owner actions: ${passed} checks passed.`);

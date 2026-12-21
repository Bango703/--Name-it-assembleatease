#!/usr/bin/env node
// The AI works cases the way the company does (owner, 2026-12-21: "why is ai
// not closing these cases pertaining to jobs thats already completed? or issues
// that is now resolve case just open ... i need this ai to act like he works
// and understand the company to know what to do or say in different
// scenerio"). Fixtures are shaped like the four cases open that day:
//   1. an Easer's question on a finished, paid job; we asked for a cost and
//      never heard back: closes as request_lapsed after 14 days;
//   2. a critical contact-sharing case: never closes; one recommendation;
//   3. a quote request we answered: closes as a stale lead only from
//      2027-01-01, never as "answered";
//   4. an Easer's question on a job whose pay the owner paused, then resumed:
//      closes as hold_released 24 hours after the resume, not before.
// Also locked: a reply after our ask blocks request_lapsed (a text code cannot
// tie to the booking is shown to the AI, and a close it was not shown is refused); a pause, a card
// dispute, a damage review or a payout review blocks both new reasons; an
// unchanged review leaves one line and is not re-run every five minutes; the
// owner's pause and resume are written onto the linked cases, and a failure
// there never fails the resume; the Easer's pay is never misstated.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CASE_PLAYBOOK, CASE_TIMERS, PAYOUTS_ACTOR, bookingMoneyOpen, casePlaybookText, correctPayClaims,
  customerPaymentState, easerPayState, isContactShareCase, sentencesOf,
} from '../api/_case-playbook.js';
import { caseCloseCandidate, systemPrompt, AI_CASE_CLOSE_REASONS } from '../api/_ai-assist.js';
import { verifyCaseClose, researchCase, adviseCase, CONTACT_SHARE_DECISION, caseRecordLines, caseHistoryLines } from '../api/_ai-agent.js';
import { reviewCasesForClosing, reviewTrigger, loadRepliesAfterAsk } from '../api/_ai-assist-runner.js';
import { runResearchTool, newSeen } from '../api/_ai-research.js';
import { setPayoutPause, noteLinkedCases } from '../api/_payout-pause.js';
import { formatCaseEvents } from '../api/owner/cases.js';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const iso = (t) => new Date(t).toISOString();

// ── An in-memory database with the reads and the two case RPCs the code uses ─
function database(seed, clock = { now: Date.now() }) {
  const tables = JSON.parse(JSON.stringify(seed));
  const rpcs = [];
  const fail = { rpc: null, table: null };
  const value = (row, key) => {
    if (!key.includes('->>')) return row[key];
    const [col, path] = key.split('->>');
    const v = row[col]?.[path];
    return v === undefined || v === null ? v : String(v);
  };
  return {
    tables, rpcs, fail, clock,
    rpc(name, args) {
      rpcs.push({ name, args });
      if (fail.rpc && (fail.rpc === name || fail.rpc === '*')) return Promise.resolve({ data: null, error: { message: 'Fixture RPC outage' } });
      const events = (tables.operations_case_events ||= []);
      const c = (tables.operations_cases || []).find((row) => row.id === args.p_case_id);
      if (name === 'append_operations_case_event_v1') {
        const row = { case_id: args.p_case_id, event_type: args.p_event_type, actor_type: args.p_actor_type, actor_name: args.p_actor_name, note: args.p_note, public_message: args.p_public_message, metadata: args.p_metadata, created_at: iso(clock.now) };
        events.push(row);
        return Promise.resolve({ data: [row], error: null });
      }
      if (name === 'transition_operations_case_v1') {
        if (!c || c.status !== args.p_expected_status) return Promise.resolve({ data: null, error: { message: 'stale status' } });
        const row = { case_id: c.id, event_type: 'status_changed', actor_type: args.p_actor_type, actor_name: args.p_actor_name, note: args.p_note, public_message: args.p_public_message, metadata: {}, from_status: c.status, to_status: args.p_target_status, created_at: iso(clock.now) };
        c.status = args.p_target_status;
        events.push(row);
        return Promise.resolve({ data: [{ ...c }], error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unknown rpc ${name}` } });
    },
    from(table) {
      const filters = [];
      let patch = null;
      const q = {
        select() { return q; },
        update(p) { patch = p; return q; },
        insert(p) { (tables[table] ||= []).push(...[].concat(p)); return Promise.resolve({ error: null }); },
        upsert(p) { return q.insert(p); },
        eq(k, v) { filters.push((r) => value(r, k) === v); return q; },
        neq(k, v) { filters.push((r) => value(r, k) !== v); return q; },
        is(k, v) { filters.push((r) => (r[k] ?? null) === v); return q; },
        in(k, v) { filters.push((r) => v.includes(r[k])); return q; },
        gt(k, v) { filters.push((r) => String(r[k] ?? '') > String(v)); return q; },
        gte(k, v) { filters.push((r) => String(r[k] ?? '') >= String(v)); return q; },
        lt(k, v) { filters.push((r) => String(r[k] ?? '') < String(v)); return q; },
        lte(k, v) { filters.push((r) => String(r[k] ?? '') <= String(v)); return q; },
        like(k, v) { const re = new RegExp(`^${String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`); filters.push((r) => re.test(String(r[k] ?? ''))); return q; },
        ilike(k, v) { const re = new RegExp(`^${String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`, 'i'); filters.push((r) => re.test(String(r[k] ?? ''))); return q; },
        or(expr) { if (String(expr).includes('payout_status.not.in.(paid,transferred)')) filters.push((r) => !['paid', 'transferred'].includes(r.payout_status)); return q; },
        not() { return q; }, order() { return q; }, limit() { return q; }, range() { return q; },
        maybeSingle() {
          if (fail.table === table) return Promise.resolve({ data: null, error: { message: 'Fixture outage' } });
          const rows = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: rows[0] ? { ...rows[0] } : null, error: null });
        },
        single() { return q.maybeSingle(); },
        then(resolve, reject) {
          if (fail.table === table) return Promise.resolve({ data: null, error: { message: 'Fixture outage' } }).then(resolve, reject);
          const rows = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
          if (patch) rows.forEach((r) => Object.assign(r, patch));
          return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null, count: rows.length }).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

// A model that answers with one scripted decision and records what it was told.
function scriptedModel(name, input) {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (params) => {
      calls.push(JSON.parse(JSON.stringify(params)));
      return { stop_reason: 'tool_use', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `t${calls.length}`, name, input }] };
    } } },
  };
}

// The AI's half of a close, mocked: it opened the booking and decided.
function mockResearch(decide) {
  const calls = [];
  const fn = async (args) => {
    calls.push({ ref: args.operationCase.case_ref, provenReasons: [...args.provenReasons] });
    const d = decide(args);
    const opened = new Map(args.booking ? [[args.booking.ref, args.booking]] : []);
    return { close: d.close === true, reason: d.reason ?? null, certain: d.close === true, evidence: args.booking ? [args.booking.ref] : [], note: d.note || '', nextStep: d.nextStep || '', seen: { bookings: d.opened === false ? new Map() : opened, cases: new Map() }, toolCalls: 2, model: 'claude-opus-5-5', household: [] };
  };
  fn.calls = calls;
  return fn;
}

const quiet = { laterBookings: async () => [], spamContext: async () => null, ownerAddress: 'owner@example.test' };
const lastNote = (db, caseId) => (db.tables.operations_case_events || []).filter((e) => e.case_id === caseId && e.event_type === 'internal_note').at(-1);
const transitions = (db) => db.rpcs.filter((r) => r.name === 'transition_operations_case_v1');

// ── Fixtures, shaped like the four real cases (names shortened) ─────────────
const aiNote = (caseId, at, note, reasons) => ({ case_id: caseId, event_type: 'internal_note', actor_type: 'system', actor_name: 'AI assistant', note, public_message: null, metadata: { aiReview: true, researched: true, decision: 'keep_open', reasons, reason: null }, created_at: at });

// Case 1: Phil asked about brick on Oct 26; we asked him to buy anchors and send
// the cost first; he never answered. The job was completed and Phil was paid.
const CASE1 = { id: 'c1', case_ref: 'AAE-CS-T1', status: 'open', severity: 'normal', case_type: 'support', source: 'easer_report', created_by_type: 'easer', easer_id: 'e-phil', booking_id: 'b1', subject: 'Easer reported a job issue', description: 'Job requires drilling into brick. The screws in the kit are not made for masonry.', created_at: '2026-10-26T20:28:38Z', last_public_update_at: '2026-10-26T20:36:54Z' };
const BOOKING1 = { id: 'b1', ref: 'AAE-TPAID0001', status: 'completed', payment_status: 'captured', payout_status: 'paid', payout_mode_snapshot: 'stripe_connect', payout_paused_at: null, stripe_transfer_id: 'tr_1', paid_out_at: '2026-10-29T00:00:00Z', stripe_dispute_hold: false, damage_review_status: 'not_required', payout_review_status: 'not_required', completed_at: '2026-10-27T21:58:43Z', updated_at: '2026-11-17T19:43:45Z', assembler_id: 'e-phil', assembler_name: 'Phil H.', assembler_due: 10500, easer_bonus_cents: 0, easer_reimbursement_cents: 0, is_test_booking: false, customer_name: 'Kim C.' };
const CASE1_EVENTS = [
  { case_id: 'c1', event_type: 'created', actor_type: 'easer', actor_name: 'Phil H.', note: 'Case created: Easer reported a job issue', public_message: 'We received your request.', metadata: {}, created_at: '2026-10-26T20:28:38Z' },
  { case_id: 'c1', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', note: null, public_message: 'Thank you for contacting AssembleAtEase.', metadata: {}, created_at: '2026-10-26T20:36:22Z' },
  { case_id: 'c1', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', note: null, public_message: 'Would you be able to pick up masonry anchors and screws and finish the installation? If so, could you let us know the estimated cost first?', metadata: {}, created_at: '2026-10-26T20:36:54Z' },
  ...['2026-11-27T15:55:11Z', '2026-11-30T16:00:10Z', '2026-12-04T00:40:17Z', '2026-12-07T22:15:17Z', '2026-12-10T22:20:17Z', '2026-12-13T22:25:15Z', '2026-12-16T22:30:17Z', '2026-12-19T22:35:13Z']
    .map((at) => aiNote('c1', at, 'AI review: left open. Booking AAE-TPAID0001 was completed on 2026-10-27. Phil H. is due $105.00. We asked Phil for the cost of anchors and he has not replied.', ['booking_finished', 'answered'])),
];
const MESSAGES1 = [
  { booking_id: 'b1', sender: 'assembler', recipient_type: 'owner', body: 'Job requires drilling into brick.', created_at: '2026-10-26T20:28:38Z' },
  { booking_id: 'b1', sender: 'assembler', recipient_type: 'customer', body: 'On my way.', created_at: '2026-10-27T14:00:00Z' },
];

// Case 2: a blocked phone number in a message from Phil to a customer.
const CASE2 = { id: 'c2', case_ref: 'AAE-OP-T2', status: 'open', severity: 'critical', case_type: 'account', source: 'system', created_by_type: 'system', easer_id: 'e-phil', booking_id: 'b2', source_ref: 'relay-contact:e-phil:b2', subject: 'An Easer tried to share contact details with a customer', description: 'Blocked message: "text me at 512 555 0100"', metadata: { guard: 'relay_contact' }, created_at: '2026-11-08T17:02:49Z' };
const BOOKING2 = { ...BOOKING1, id: 'b2', ref: 'AAE-TPAID0002', assembler_due: 48671, paid_out_at: '2026-11-18T00:00:00Z', completed_at: '2026-11-14T22:25:08Z', stripe_transfer_id: 'tr_2' };
const CASE2_EVENTS = [
  { case_id: 'c2', event_type: 'created', actor_type: 'system', actor_name: 'System', note: 'Case created', public_message: null, metadata: {}, created_at: '2026-11-08T17:02:49Z' },
  { case_id: 'c2', event_type: 'internal_note', actor_type: 'system', actor_name: 'System', note: 'Another blocked attempt: "call me 512 555 0100"', public_message: null, metadata: {}, created_at: '2026-11-08T17:05:00Z' },
  { case_id: 'c2', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', note: null, public_message: 'Our team is reviewing this and will follow up here.', metadata: {}, created_at: '2026-11-27T00:00:02Z' },
];

// Case 3: a quote request from the contact form, answered 50 minutes later.
const CASE3 = { id: 'c3', case_ref: 'AAE-CS-T3', status: 'open', severity: 'normal', case_type: 'support', source: 'contact_form', created_by_type: 'customer', booking_id: null, customer_name: 'Josh B.', customer_email: 'josh@example.test', customer_phone: '+15125550123', subject: 'Treadmill assembly quote', description: 'How much to assemble a treadmill?', created_at: '2026-12-10T23:40:50Z', last_public_update_at: '2026-12-11T00:30:46Z' };
const CASE3_EVENTS = [
  { case_id: 'c3', event_type: 'created', actor_type: 'customer', actor_name: 'Josh B.', note: 'Case created', public_message: null, metadata: {}, created_at: '2026-12-10T23:40:50Z' },
  { case_id: 'c3', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', note: null, public_message: 'Thanks for reaching out. Treadmill assembly starts at $129; book online for the time that suits you.', metadata: {}, created_at: '2026-12-11T00:30:46Z' },
];

// Case 4: Luis asked about coming back; the job finished; the owner paused his
// pay on Dec 17 over a customer report and resumed it on Dec 19.
const RESUMED_AT = Date.parse('2026-12-19T23:18:57Z');
const CASE4 = { id: 'c4', case_ref: 'AAE-CS-T4', status: 'open', severity: 'normal', case_type: 'support', source: 'easer_report', created_by_type: 'easer', easer_id: 'e-luis', booking_id: 'b4', subject: 'Easer requested job support', description: 'If I need to come back tomorrow to finish, who do I contact?', created_at: '2026-12-15T17:37:14Z', last_public_update_at: '2026-12-15T20:24:56Z' };
const BOOKING4 = { ...BOOKING1, id: 'b4', ref: 'AAE-THELD0004', payout_status: 'pending', stripe_transfer_id: null, paid_out_at: null, completed_at: '2026-12-16T22:50:53Z', assembler_id: 'e-luis', assembler_name: 'Luis M.', assembler_due: 25487, easer_bonus_cents: 9750, connect_transfer_waiting_since: '2026-12-20T00:00:17Z' };
const CASE4_EVENTS = [
  { case_id: 'c4', event_type: 'created', actor_type: 'easer', actor_name: 'Luis M.', note: 'Case created', public_message: 'We received your request.', metadata: {}, created_at: '2026-12-15T17:37:14Z' },
  { case_id: 'c4', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', note: null, public_message: 'You can contact us right here about coming back tomorrow.', metadata: {}, created_at: '2026-12-15T20:24:56Z' },
  { case_id: 'c4', event_type: 'internal_note', actor_type: 'owner', actor_name: 'Owner', note: 'Emailed Luis for photos; his payout is on hold while we review the report.', public_message: null, metadata: {}, created_at: '2026-12-18T02:41:26Z' },
  aiNote('c4', '2026-12-18T22:50:13Z', "AI review: left open. Luis's payout of $352.37 has been on hold since Dec 17 while we look into the report.", ['duplicate', 'booking_finished', 'answered']),
];
const ACTIVITY4 = [
  { booking_id: 'b4', event_type: 'payout_paused', description: 'Easer payout paused: $352.37 to Luis M. is held.', metadata: {}, created_at: '2026-12-17T19:46:54Z' },
  { booking_id: 'b4', event_type: 'payout_resumed', description: "Easer payout resumed: $352.37 to Luis M. The problem was not caused by the Easer's work. Customer complaint closed with no evidence.", metadata: { outcome: 'not_easer_fault' }, created_at: iso(RESUMED_AT) },
];
const MESSAGES4 = [
  { booking_id: 'b4', sender: 'assembler', recipient_type: 'owner', body: 'Do you know why the payment is on hold?', created_at: '2026-12-18T21:13:01Z' },
  { booking_id: 'b4', sender: 'assembler', recipient_type: 'owner', body: 'I sent the email with two pictures.', created_at: '2026-12-18T22:21:31Z' },
];

const world = (over = {}) => ({
  operations_cases: [], operations_case_events: [], bookings: [BOOKING1, BOOKING2, BOOKING4], activity_logs: [...ACTIVITY4],
  messages: [...MESSAGES1, ...MESSAGES4], sms_conversations: [{ id: 'sms-phil', easer_id: 'e-phil', booking_id: null }], sms_messages: [
    { conversation_id: 'sms-phil', direction: 'outbound', occurred_at: '2026-10-26T21:00:00Z' },
    { conversation_id: 'sms-phil', direction: 'inbound', occurred_at: '2026-10-26T20:00:00Z' },
  ], operational_events: [], ...over,
});

// ── 1. Money in true words (the source of "Phil is due $105.00") ─────────────
{
  assert.equal(easerPayState(BOOKING1).state, 'paid');
  assert.match(easerPayState(BOOKING1).words, /^Paid: the Easer's \$105\.00 was paid on 2026-10-29\./);
  assert.equal(easerPayState(BOOKING4).state, 'owed');
  assert.match(easerPayState(BOOKING4).words, /^Owed, not paid yet: the Easer's \$352\.37/);
  assert.doesNotMatch(easerPayState(BOOKING4).words, /\bwas paid\b|\bon hold\b/, 'a resumed payout waiting for funds is neither paid nor held');
  assert.equal(easerPayState({ ...BOOKING4, payout_paused_at: '2026-12-17T19:46:54Z', payout_pause_category: 'work_problem' }).state, 'on_hold');
  assert.equal(customerPaymentState(BOOKING1).state, 'charged');
  assert.equal(bookingMoneyOpen(BOOKING1), null);
  assert.ok(bookingMoneyOpen({ ...BOOKING1, payout_paused_at: '2026-12-17T19:46:54Z' }), 'a paused payout is open money');
  assert.ok(bookingMoneyOpen({ ...BOOKING1, stripe_dispute_hold: true }), 'a card dispute is open money');
  assert.ok(bookingMoneyOpen({ ...BOOKING1, damage_review_status: 'review_required' }), 'a damage review is open money');
  assert.ok(bookingMoneyOpen({ ...BOOKING1, payout_review_status: 'review_required' }), 'a payout review is open money');
  assert.ok(bookingMoneyOpen({ ...BOOKING1, payment_status: 'authorized' }), 'a card only held is not settled');

  // A false sentence about the Easer's pay is removed and the true one added.
  assert.deepEqual(sentencesOf('Phil H. is due $105.00. Done.'), ['Phil H. is due $105.00.', ' Done.'], 'an initial or an amount does not end a sentence');
  const fixed = correctPayClaims('Booking AAE-TPAID0001 was completed on 2026-10-27. Phil H. is due $105.00. Nothing else is open.', BOOKING1);
  assert.equal(fixed.removed, 1);
  assert.doesNotMatch(fixed.text, /due \$105/);
  assert.match(fixed.text, /Easer pay \(from the booking\): Paid: the Easer's \$105\.00 was paid on 2026-10-29\./);
  assert.equal(correctPayClaims('Luis M. was paid $352.37 on Dec 20.', BOOKING4).removed, 1, 'never "paid" before a transfer');
  assert.equal(correctPayClaims("Luis's payout of $352.37 has been on hold since Dec 17.", BOOKING4).removed, 1, 'never "on hold" after the resume');
  assert.equal(correctPayClaims('The customer was charged $394.14 and paid in full.', BOOKING4).removed, 0, "the customer's payment is not the Easer's pay");

  // get_booking states both in plain words (the timeline's "Easer due" was read as current).
  const sb = database(world({ activity_logs: [{ booking_id: 'b1', event_type: 'completed', actor_type: 'easer', description: 'Job marked complete by Easer. Amount charged: $162.38. Easer due: $105.00', metadata: {}, created_at: '2026-10-27T21:58:43Z' }] }));
  const opened = JSON.parse(await runResearchTool(sb, 'get_booking', { ref: 'AAE-TPAID0001' }, newSeen()));
  assert.equal(opened.easer_pay, easerPayState(BOOKING1).words);
  assert.equal(opened.customer_payment, 'Customer charged.');
  const research = read('api/_ai-research.js');
  assert.match(research, /easer_pay: booking\.assembler_id \|\| booking\.assembler_name \? easerPayState\(booking\)\.words : 'No Easer is assigned\.'/);
}
console.log('PASS money words: paid, owed, on hold and charged come from the booking; a false pay sentence is removed; get_booking says it plainly');

// ── 2. The playbook reaches the AI ───────────────────────────────────────────
{
  const keys = CASE_PLAYBOOK.map((p) => p.key);
  for (const k of ['easer_job_question', 'we_asked_no_reply', 'complaint_pay_hold', 'lead', 'spam', 'contact_sharing', 'owner_only', 'test_booking', 'duplicate', 'thanks_or_review']) {
    assert.ok(keys.includes(k), `playbook covers ${k}`);
  }
  const text = casePlaybookText();
  assert.match(text, /captured/i);
  assert.match(text, /\bwe\b/);
  assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');
  assert.doesNotMatch(text, /\bbecause\b/i, 'copy states the fact and the action, never why');
  const contact = CASE_PLAYBOOK.find((p) => p.key === 'contact_sharing');
  assert.match(`${contact.done} ${contact.owner}`, /never|owner/i);
  assert.match(systemPrompt(), /How we handle cases|how we handle/i, 'the system prompt carries the short playbook');
  assert.equal(AI_CASE_CLOSE_REASONS.request_lapsed, 'We asked for something and got no reply in 14 days');
  assert.equal(AI_CASE_CLOSE_REASONS.hold_released, "The owner decided the hold on the Easer's pay");
  assert.equal(CASE_TIMERS.requestLapsedDays, 14);
  assert.equal(CASE_TIMERS.holdReleasedHours, 24);
  assert.equal(CASE_TIMERS.rereviewBackstopDays, 7);

  // The case prompt: the playbook, the records in true words, one latest AI check.
  const now = Date.parse('2026-12-21T18:00:00Z');
  const client = scriptedModel('submit_case_decision', { decision: 'keep_open', reason: 'none', certain: false, evidence: [], note: 'x', next_step: 'y' });
  const proof = caseCloseCandidate({ operationCase: CASE1, booking: BOOKING1, events: CASE1_EVENTS, now });
  await researchCase({ client, sb: database(world()), operationCase: CASE1, booking: BOOKING1, events: CASE1_EVENTS, provenReasons: proof.reasons, payoutResumes: [] });
  const task = client.calls[0].messages[0].content;
  assert.match(task, /<records>[\s\S]*Easer pay: Paid: the Easer's \$105\.00 was paid on 2026-10-29\.[\s\S]*<\/records>/);
  assert.match(task, /Before you close it as request_lapsed: open AAE-TPAID0001 with get_booking/);
  assert.ok(task.includes(casePlaybookText()), 'the full playbook is in the task');
  assert.equal((task.match(/our earlier AI check, not a message to anyone/g) || []).length, 1, 'only the latest AI check is shown, marked as ours');
  assert.equal(caseHistoryLines(CASE1_EVENTS).filter((l) => /AI check/.test(l)).length, 1);
  assert.match(caseRecordLines({ operationCase: CASE4, booking: BOOKING4, events: CASE4_EVENTS, payoutResumes: ACTIVITY4, now }).join('\n'), /The owner resumed the Easer's pay on 2026-12-19/);
}
console.log("PASS playbook: ten scenarios, the money words and copy rules; the case prompt carries it with the records' own pay line");

// ── 3. Case 1: our ask lapsed, so the case closes as request_lapsed ──────────
{
  const now = Date.parse('2026-12-21T18:00:00Z');
  const proof = caseCloseCandidate({ operationCase: CASE1, booking: BOOKING1, events: CASE1_EVENTS, now });
  assert.deepEqual(proof.blockers, []);
  assert.ok(proof.reasons.includes('request_lapsed'), 'proven by the records');
  assert.equal(iso(proof.lastAskAt), '2026-10-26T20:36:54.000Z', 'our ask, not the AI notes after it');
  // Not before 14 days.
  assert.ok(!caseCloseCandidate({ operationCase: CASE1, booking: BOOKING1, events: CASE1_EVENTS.slice(0, 3), now: Date.parse('2026-11-08T00:00:00Z') }).reasons.includes('request_lapsed'));

  const clock = { now };
  const db = database(world({ operations_cases: [CASE1], operations_case_events: CASE1_EVENTS }), clock);
  const research = mockResearch(() => ({ close: true, reason: 'request_lapsed', note: 'We asked Phil H. on Oct 26 for the cost of masonry anchors and he never answered. Phil H. is due $105.00. The job was completed on Oct 27.' }));
  const run = await reviewCasesForClosing(db, { client: {}, now, research, ...quiet });
  assert.equal(run.closed, 1, run.errors.join('; '));
  assert.deepEqual(run.closedRefs, ['AAE-CS-T1']);
  const t = transitions(db)[0].args;
  assert.equal(t.p_target_status, 'closed');
  assert.equal(t.p_public_message, null, 'closing sends nobody a message');
  assert.match(t.p_note, /^Closed by AI \(We asked for something and got no reply in 14 days\)\. Our last message to them was on 2026-10-26; no answer came back on the case, the booking messages, texts\. /);
  assert.doesNotMatch(t.p_note, /due \$105/, 'the false pay sentence never reaches the close note');
  assert.match(t.p_note, /Easer pay \(from the booking\): Paid/);
  assert.equal(lastNote(db, 'c1').metadata.mode, 'close');

  // The AI's key must turn too: it kept it open, so it stays open.
  const db2 = database(world({ operations_cases: [CASE1], operations_case_events: CASE1_EVENTS }), { now });
  await reviewCasesForClosing(db2, { client: {}, now, research: mockResearch(() => ({ close: false, reason: 'none', note: 'Not sure.', nextStep: 'Ask Phil.' })), ...quiet });
  assert.equal(transitions(db2).length, 0);
  // And it must have opened the booking.
  const notOpened = verifyCaseClose({ review: { close: true, reason: 'request_lapsed', evidence: [], seen: { bookings: new Map(), cases: new Map() } }, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere: { replies: [], checked: [], unavailable: [] } });
  assert.equal(notOpened.ok, false);
  assert.match(notOpened.why, /did not open AAE-TPAID0001/);
}
console.log('PASS case 1: a finished, paid job whose ask went unanswered 14 days closes as request_lapsed; the note never misstates the pay');

// ── 4. A reply after our ask blocks request_lapsed, wherever it came ─────────
{
  const now = Date.parse('2026-12-21T18:00:00Z');
  // On the case.
  const replied = [...CASE1_EVENTS, { case_id: 'c1', event_type: 'public_update', actor_type: 'easer', actor_name: 'Phil H.', note: null, public_message: 'The anchors cost $18.', metadata: {}, created_at: '2026-10-28T10:00:00Z' }];
  const onCase = caseCloseCandidate({ operationCase: CASE1, booking: BOOKING1, events: replied, now });
  assert.ok(!onCase.reasons.includes('request_lapsed'), 'a reply on the case');
  // In the booking messages.
  const viaMessage = database(world({ messages: [...MESSAGES1, { booking_id: 'b1', sender: 'assembler', recipient_type: 'owner', body: 'Anchors were $18, receipt attached.', created_at: '2026-10-28T10:00:00Z' }] }));
  const elsewhere = await loadRepliesAfterAsk(viaMessage, CASE1, BOOKING1, Date.parse('2026-10-26T20:36:54Z'));
  assert.equal(elsewhere.replies.length, 1);
  const proof = caseCloseCandidate({ operationCase: CASE1, booking: BOOKING1, events: CASE1_EVENTS, now });
  const review = { close: true, reason: 'request_lapsed', evidence: [BOOKING1.ref], seen: { bookings: new Map([[BOOKING1.ref, {}]]), cases: new Map() } };
  const refused = verifyCaseClose({ review, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere });
  assert.equal(refused.ok, false);
  assert.match(refused.why, /They wrote to us after our ask \(the booking messages, 2026-10-28\)/);
  // By a text linked to this booking.
  const viaText = database(world({ sms_messages: [{ conversation_id: 'sms-phil', direction: 'inbound', booking_id: 'b1', body: 'Anchors were $18.', occurred_at: '2026-10-29T09:00:00Z' }] }));
  assert.equal((await loadRepliesAfterAsk(viaText, CASE1, BOOKING1, Date.parse('2026-10-26T20:36:54Z'))).replies[0].where, 'a text');
  // A text linked to no booking (an Easer texts about every job): the AI is
  // shown it and decides; a close it was not shown it for is refused. A text
  // linked to another booking is about that job.
  const unlinkedDb = database(world({ sms_messages: [
    { conversation_id: 'sms-phil', direction: 'inbound', booking_id: null, body: 'Confirmed, still in progress.', occurred_at: '2026-10-26T21:29:11Z' },
    { conversation_id: 'sms-phil', direction: 'inbound', booking_id: 'b2', body: 'On my way to the next job.', occurred_at: '2026-11-14T15:00:00Z' },
  ] }));
  const unlinked = await loadRepliesAfterAsk(unlinkedDb, CASE1, BOOKING1, Date.parse('2026-10-26T20:36:54Z'));
  assert.equal(unlinked.replies.length, 0);
  assert.deepEqual(unlinked.unlinkedTexts.map((t) => t.body), ['Confirmed, still in progress.']);
  assert.match(verifyCaseClose({ review, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere: unlinked }).why, /The AI was not shown 1 text they sent after our ask/);
  assert.equal(verifyCaseClose({ review: { ...review, textsShown: 1 }, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere: unlinked }).ok, true);
  // End to end with the real research step: it opens the booking, is shown the text, and closes.
  const turns = [[{ name: 'get_booking', input: { ref: 'AAE-TPAID0001' } }], [{ name: 'submit_case_decision', input: { decision: 'close', reason: 'request_lapsed', certain: true, evidence: ['AAE-TPAID0001'], note: 'The text on Oct 26 confirmed the job was in progress; it does not answer the anchor cost.', next_step: '' } }]];
  let turn = 0;
  const model = { calls: [], beta: { messages: { create: async (params) => {
    model.calls.push(JSON.parse(JSON.stringify(params)));
    const step = turns[Math.min(turn, turns.length - 1)];
    turn += 1;
    return { stop_reason: 'tool_use', model: 'claude-opus-5-5', content: step.map((x, n) => ({ type: 'tool_use', id: `u${turn}-${n}`, name: x.name, input: x.input })) };
  } } } };
  const e2e = database(world({ operations_cases: [CASE1], operations_case_events: CASE1_EVENTS, sms_messages: unlinkedDb.tables.sms_messages }), { now });
  const closed = await reviewCasesForClosing(e2e, { client: model, now, ...quiet });
  assert.equal(closed.closed, 1, closed.errors.join('; '));
  assert.match(model.calls[0].messages[0].content, /Texts from them after our ask, linked to no booking[^\n]*\n- 2026-10-26 21:29: "Confirmed, still in progress\."/);
  assert.match(transitions(e2e)[0].args.p_note, /The AI read the 1 text they sent since, linked to no booking, and found no answer to it\./);
  // An unreadable source is unknown, never none.
  const broken = database(world());
  broken.fail.table = 'messages';
  const unknown = await loadRepliesAfterAsk(broken, CASE1, BOOKING1, Date.parse('2026-10-26T20:36:54Z'));
  assert.equal(verifyCaseClose({ review, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere: unknown }).ok, false);
  assert.equal(verifyCaseClose({ review, operationCase: CASE1, events: CASE1_EVENTS, provenReasons: proof.reasons, now, booking: BOOKING1, elsewhere: null }).ok, false, 'not checked: not closed');
  // Through the runner: the reply is read before the AI is asked, so
  // request_lapsed is never offered, and the reply is recorded for the owner.
  const db = database(world({ operations_cases: [CASE1], operations_case_events: CASE1_EVENTS.slice(0, 3), messages: [...MESSAGES1, { booking_id: 'b1', sender: 'assembler', recipient_type: 'owner', body: 'Anchors were $18.', created_at: '2026-10-28T10:00:00Z' }] }), { now });
  const asked = mockResearch(() => ({ close: true, reason: 'request_lapsed', note: 'Nothing came back.' }));
  await reviewCasesForClosing(db, { client: {}, now, research: asked, ...quiet });
  assert.equal(transitions(db).length, 0);
  assert.equal(asked.calls[0].provenReasons.includes('request_lapsed'), false, 'never offered once they wrote back');
  assert.match(lastNote(db, 'c1').note, /Not closed: That reason is not proven/);
  assert.deepEqual(lastNote(db, 'c1').metadata.repliesAfterAsk, { count: 1, first: { where: 'the booking messages', at: '2026-10-28T10:00:00Z' }, unlinkedTexts: 0, checked: ['the booking messages', 'texts'], unavailable: [] });
  // Case 4: Luis wrote to us on Dec 18, after our Dec 15 answer; even once 14 days pass, it never lapses.
  const later = Date.parse('2026-12-30T21:00:00Z');
  const proof4 = caseCloseCandidate({ operationCase: CASE4, booking: BOOKING4, events: CASE4_EVENTS, now: later, payoutResumes: ACTIVITY4 });
  assert.ok(proof4.reasons.includes('request_lapsed'));
  const luis = await loadRepliesAfterAsk(database(world()), CASE4, BOOKING4, proof4.lastAskAt);
  assert.equal(luis.replies.length, 2);
  assert.equal(verifyCaseClose({ review: { ...review, evidence: [BOOKING4.ref], seen: { bookings: new Map([[BOOKING4.ref, {}]]), cases: new Map() } }, operationCase: CASE4, events: CASE4_EVENTS, provenReasons: proof4.reasons, now: later, booking: BOOKING4, elsewhere: luis }).ok, false);
}
console.log('PASS replies: an answer on the case, in the booking messages or by a text on the booking blocks request_lapsed; other texts are shown to the AI; an unreadable source is unknown');

// ── 5. Case 4: the owner resumed the pay; closes 24 hours later, not before ──
{
  const before = RESUMED_AT + 23 * HOUR;
  const after = RESUMED_AT + 25 * HOUR;
  const early = caseCloseCandidate({ operationCase: CASE4, booking: BOOKING4, events: CASE4_EVENTS, now: before, payoutResumes: ACTIVITY4 });
  assert.ok(!early.reasons.includes('hold_released'), 'not before 24 hours');
  const proof = caseCloseCandidate({ operationCase: CASE4, booking: BOOKING4, events: CASE4_EVENTS, now: after, payoutResumes: ACTIVITY4 });
  assert.deepEqual(proof.blockers, []);
  assert.ok(proof.reasons.includes('hold_released'));
  assert.equal(proof.resume.at, RESUMED_AT);
  // A resume from before the case opened decides nothing about it.
  assert.ok(!caseCloseCandidate({ operationCase: { ...CASE4, created_at: '2026-12-20T00:00:00Z' }, booking: BOOKING4, events: CASE4_EVENTS, now: after, payoutResumes: ACTIVITY4 }).reasons.includes('hold_released'));
  // Someone wrote on the case after the resume: it waits for us.
  const wrote = [...CASE4_EVENTS, { case_id: 'c4', event_type: 'public_update', actor_type: 'easer', actor_name: 'Luis M.', public_message: 'When will I get paid?', metadata: {}, created_at: iso(RESUMED_AT + 2 * HOUR) }];
  assert.ok(!caseCloseCandidate({ operationCase: CASE4, booking: BOOKING4, events: wrote, now: after, payoutResumes: ACTIVITY4 }).reasons.includes('hold_released'));
  // Only a captured, completed job.
  assert.ok(!caseCloseCandidate({ operationCase: CASE4, booking: { ...BOOKING4, payment_status: 'authorized' }, events: CASE4_EVENTS, now: after, payoutResumes: ACTIVITY4 }).reasons.includes('hold_released'));

  // Through the runner: before 24 hours it stays open; after, it closes.
  const clock = { now: before };
  const db = database(world({ operations_cases: [CASE4], operations_case_events: CASE4_EVENTS }), clock);
  const research = mockResearch(({ provenReasons }) => (provenReasons.includes('hold_released')
    ? { close: true, reason: 'hold_released', note: "The owner resumed Luis M.'s payout on Dec 19 after finding the problem was not his work. Luis M. was paid $352.37." }
    : { close: false, reason: 'none', note: 'The owner has not decided the hold yet.', nextStep: 'Wait for the hold decision.' }));
  await reviewCasesForClosing(db, { client: {}, now: before, research, ...quiet });
  assert.equal(transitions(db).length, 0, 'not before 24 hours');
  clock.now = after;
  const run = await reviewCasesForClosing(db, { client: {}, now: after, research, ...quiet });
  assert.equal(run.closed, 1, run.errors.join('; '));
  const note = transitions(db)[0].args.p_note;
  assert.match(note, /^Closed by AI \(The owner decided the hold on the Easer's pay\)\. The owner resumed the Easer's pay on 2026-12-19: Easer payout resumed: \$352\.37 to Luis M\./);
  assert.match(note, /Easer pay now: Owed, not paid yet: the Easer's \$352\.37 is in the payout queue/, 'where the pay is tracked now');
  assert.doesNotMatch(note, /was paid \$352/, 'never "paid" without a transfer');
  assert.deepEqual(research.calls.map((c) => c.provenReasons.includes('hold_released')), [false, true], 'looked at again when the proof changed');
}
console.log('PASS case 4: a resumed hold closes the case as hold_released 24 hours later, never before, and never claims the Easer was paid');

// ── 6. A pause, a dispute, a damage review or a payout review blocks both ───
{
  const now = RESUMED_AT + 25 * HOUR;
  const holds = {
    paused: { payout_paused_at: '2026-12-20T10:00:00Z', payout_pause_category: 'work_problem' },
    dispute: { stripe_dispute_hold: true },
    damage: { damage_review_status: 'review_required' },
    payoutReview: { payout_review_status: 'review_required' },
  };
  for (const [name, hold] of Object.entries(holds)) {
    const lapsed = caseCloseCandidate({ operationCase: CASE1, booking: { ...BOOKING1, ...hold }, events: CASE1_EVENTS, now });
    assert.ok(!lapsed.reasons.includes('request_lapsed'), `${name} blocks request_lapsed`);
    const released = caseCloseCandidate({ operationCase: CASE4, booking: { ...BOOKING4, ...hold }, events: CASE4_EVENTS, now, payoutResumes: ACTIVITY4 });
    assert.ok(!released.reasons.includes('hold_released'), `${name} blocks hold_released`);
  }
  // The never-close types, high and critical, and the hard words stay blockers.
  for (const over of [{ case_type: 'damage' }, { case_type: 'payment' }, { severity: 'high' }, { severity: 'critical' }]) {
    const p = caseCloseCandidate({ operationCase: { ...CASE4, ...over }, booking: BOOKING4, events: CASE4_EVENTS, now, payoutResumes: ACTIVITY4 });
    assert.ok(p.blockers.length > 0, `${JSON.stringify(over)} blocks`);
    assert.equal(p.adviseOnly, true, `${JSON.stringify(over)} gets advice instead`);
  }
  const hurt = caseCloseCandidate({ operationCase: { ...CASE1, description: 'I was injured on the job.' }, booking: BOOKING1, events: CASE1_EVENTS, now });
  assert.ok(hurt.blockers.some((b) => /mentions/.test(b)), 'a hard stop word blocks');
}
console.log('PASS holds: a pause, a card dispute, a damage review or a payout review blocks both reasons; owner-only cases stay blocked');

// ── 7. Case 3: a lead closes as a stale lead only, from 2027-01-01 ───────────
{
  const now = Date.parse('2026-12-21T18:00:00Z');
  const proof = caseCloseCandidate({ operationCase: CASE3, events: CASE3_EVENTS, now });
  assert.deepEqual(proof.reasons, ['answered']);
  const answered = verifyCaseClose({ review: { close: true, reason: 'answered', evidence: [], seen: { bookings: new Map(), cases: new Map() } }, operationCase: CASE3, events: CASE3_EVENTS, provenReasons: proof.reasons, now });
  assert.equal(answered.ok, false, 'a lead never closes as merely answered');
  assert.match(answered.why, /closes as a stale lead, 21 days after our last answer/);
  const stale = (t) => verifyCaseClose({ review: { close: true, reason: 'stale_lead', evidence: [], seen: { bookings: new Map(), cases: new Map() }, household: [] }, operationCase: CASE3, events: CASE3_EVENTS, provenReasons: [], laterBookings: [], now: t });
  assert.equal(stale(now).ok, false);
  assert.equal(stale(Date.parse('2027-01-01T00:00:00Z')).ok, false, 'not before 21 days from our answer');
  assert.equal(stale(Date.parse('2027-01-01T01:00:00Z')).ok, true);

  // Through the runner: the clock running is a reason to look again.
  const clock = { now };
  const db = database(world({ operations_cases: [CASE3], operations_case_events: CASE3_EVENTS }), clock);
  const research = mockResearch(() => ({ close: true, reason: 'stale_lead', note: 'We answered on Dec 11; no reply and no booking since.' }));
  await reviewCasesForClosing(db, { client: {}, now, research, ...quiet });
  assert.equal(transitions(db).length, 0);
  assert.match(lastNote(db, 'c3').note, /Not closed: The request is less than 21 days old|Not closed: Our last reply is less than 21 days old/);
  clock.now = Date.parse('2026-12-25T18:00:00Z');
  await reviewCasesForClosing(db, { client: {}, now: clock.now, research, ...quiet });
  assert.equal(research.calls.length, 1, 'nothing changed: not looked at again');
  clock.now = Date.parse('2027-01-01T01:00:00Z');
  const run = await reviewCasesForClosing(db, { client: {}, now: clock.now, research, ...quiet });
  assert.equal(run.closed, 1, run.errors.join('; '));
  assert.equal(lastNote(db, 'c3').metadata.trigger, 'a clock ran');
}
console.log('PASS case 3: a lead closes only as a stale lead from 2027-01-01, and the clock running is what brings the AI back');

// ── 8. Case 2: never closed; one recommendation; the policy is never softened ─
{
  const now = Date.parse('2026-12-21T18:00:00Z');
  assert.equal(isContactShareCase(CASE2), true);
  const proof = caseCloseCandidate({ operationCase: CASE2, booking: BOOKING2, events: CASE2_EVENTS, now });
  assert.equal(proof.adviseOnly, true);
  assert.ok(proof.blockers.length > 0);
  const tables = world({
    operations_cases: [CASE2, { ...CASE2, id: 'c2b', case_ref: 'AAE-OP-T2B', status: 'closed', booking_id: 'b9', source_ref: 'relay-contact:e-phil:b9', created_at: '2026-10-01T00:00:00Z' }],
    operations_case_events: CASE2_EVENTS,
    operational_events: [1, 2, 3].map((n) => ({ event_type: 'easer_contact_share_blocked', payload: { easer_id: 'e-phil', booking_id: 'b2' }, created_at: `2026-11-08T17:0${n}:00Z` })),
  });
  const clock = { now };
  const db = database(tables, clock);
  const model = scriptedModel('submit_case_advice', {
    what_happened: 'Phil H. tried to send his phone number to the customer on Nov 8. This looks like a minor misunderstanding. The message was blocked.',
    already_done: 'On Nov 27 we posted that our team is reviewing it.',
    decision_needed: 'No action needed; close the case.',
    recipient: 'easer',
    draft: 'A message you sent on this booking included personal contact details and was not delivered. Keep all messages and photos with customers in the app. This is a written warning under your Contractor Agreement.',
    evidence: ['AAE-TPAID0002'],
  });
  const research = mockResearch(() => ({ close: true, reason: 'answered', note: 'x' }));
  const run = await reviewCasesForClosing(db, { client: model, now, research, ...quiet });
  assert.equal(run.advised, 1, run.errors.join('; '));
  assert.equal(research.calls.length, 0, 'never researched for closing');
  assert.equal(transitions(db).length, 0, 'never closed');
  assert.ok(!db.rpcs.some((r) => r.args.p_public_message), 'never sends');
  const note = lastNote(db, 'c2');
  assert.equal(note.metadata.mode, 'advise');
  assert.match(note.note, /^AI recommendation \(your decision; nothing was closed or sent\)\./);
  assert.match(note.note, /Decision needed: Decide a written warning or removal from the platform \(Contractor Agreement Section 11\)\./);
  assert.equal(note.metadata.nextStep, CONTACT_SHARE_DECISION);
  assert.doesNotMatch(note.note, /minor|misunderstanding|No action needed/i, 'the policy is never softened');
  assert.match(note.note, /Blocked attempts on this case: 2/);
  assert.match(note.note, /Contact-sharing cases for this Easer on other bookings: 1 \(AAE-OP-T2B, closed, 2026-10-01\)/);
  assert.match(note.note, /Blocked messages logged for this Easer in total: 3\./);
  assert.match(note.note, /Draft to the Easer \(not sent\): "A message you sent/);
  const task = model.calls[0].messages[0].content;
  assert.match(task, /Zero tolerance/);
  assert.match(task, /Blocked attempts on this case: 2/);
  assert.equal(model.calls[0].tools.at(-1).name, 'submit_case_advice');

  // Written once: nothing changed, never again, even after the weekly check.
  for (const t of [now + 5 * 60000, now + 8 * DAY]) {
    clock.now = t;
    await reviewCasesForClosing(db, { client: model, now: t, research, ...quiet });
  }
  assert.equal(model.calls.length, 1, 'one recommendation, not one per run');
  // Another blocked attempt is new activity: one more look, recorded in one line if nothing moved.
  clock.now = now + 9 * DAY;
  db.tables.operations_case_events.push({ case_id: 'c2', event_type: 'internal_note', actor_type: 'system', actor_name: 'System', note: 'Another blocked attempt: "my number is 512 555 0100"', metadata: {}, created_at: iso(clock.now - HOUR) });
  await reviewCasesForClosing(db, { client: model, now: clock.now, research, ...quiet });
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].messages[0].content, /Blocked attempts on this case: 3/);
  const second = lastNote(db, 'c2');
  assert.equal(second.metadata.trigger, 'new case activity');
}
console.log('PASS case 2: a contact-sharing case is never closed; one recommendation counts repeat attempts and never softens the policy');

// ── 9. No repeated notes ─────────────────────────────────────────────────────
{
  // Case 1 before 14 days: left open, then looked at again only when something changes.
  const start = Date.parse('2026-11-01T18:00:00Z');
  const events = CASE1_EVENTS.slice(0, 3);
  const clock = { now: start };
  const db = database(world({ operations_cases: [CASE1], operations_case_events: events }), clock);
  const research = mockResearch(() => ({ close: false, reason: 'none', note: 'We asked Phil H. for the anchor cost on Oct 26. Phil H. is due $105.00.', nextStep: 'Wait for Phil to send the anchor cost.' }));
  await reviewCasesForClosing(db, { client: {}, now: start, research, ...quiet });
  const first = lastNote(db, 'c1');
  assert.match(first.note, /^AI review: left open\./);
  assert.doesNotMatch(first.note, /due \$105/, 'a left-open note never misstates the pay');
  assert.ok(first.metadata.bookingState, 'the booking fingerprint is recorded');
  // Every five minutes for a day: never again.
  for (let t = start + 5 * 60000; t < start + DAY; t += 5 * 60000) {
    clock.now = t;
    await reviewCasesForClosing(db, { client: {}, now: t, research, ...quiet });
  }
  assert.equal(research.calls.length, 1, 'the five-minute cron does not re-review an unchanged case');
  // The weekly check: the same outcome is one line, the full text kept.
  clock.now = start + 7 * DAY + HOUR;
  await reviewCasesForClosing(db, { client: {}, now: clock.now, research, ...quiet });
  assert.equal(research.calls.length, 2);
  const weekly = lastNote(db, 'c1');
  assert.equal(weekly.metadata.unchanged, true);
  assert.match(weekly.note, /^AI review \(the weekly check\): same as the check on 2026-11-01, left open\. Next: Wait for Phil to send the anchor cost\.$/);
  assert.match(weekly.metadata.fullNote, /^AI review: left open\./);
  // The booking changed: looked at again.
  db.tables.bookings.find((b) => b.id === 'b1').payout_status = 'transferred';
  clock.now += HOUR;
  await reviewCasesForClosing(db, { client: {}, now: clock.now, research, ...quiet });
  assert.equal(research.calls.length, 3);
  assert.equal(lastNote(db, 'c1').metadata.trigger, 'the booking changed');
  // A different next step is a full note again.
  const moved = mockResearch(() => ({ close: false, reason: 'none', note: 'Different.', nextStep: 'Call the customer about the wall anchors today.' }));
  db.tables.operations_case_events.push({ case_id: 'c1', event_type: 'internal_note', actor_type: 'owner', actor_name: 'Owner', note: 'Called Phil.', metadata: {}, created_at: iso(clock.now) });
  clock.now += HOUR;
  await reviewCasesForClosing(db, { client: {}, now: clock.now, research: moved, ...quiet });
  assert.equal(lastNote(db, 'c1').metadata.unchanged, undefined);

  // reviewTrigger in one place.
  const review = { event_type: 'internal_note', actor_name: 'AI assistant', metadata: { aiReview: true, researched: true, reasons: ['answered'], bookingState: 'completed|captured|paid||tr_1', clocks: [] }, created_at: '2026-12-01T00:00:00Z' };
  const created = { event_type: 'created', actor_type: 'customer', created_at: '2026-11-01T00:00:00Z' };
  const t0 = Date.parse('2026-12-02T00:00:00Z');
  assert.equal(reviewTrigger([created, review], ['answered'], t0, { bookingState: 'completed|captured|paid||tr_1', clocks: [] }), null);
  assert.equal(reviewTrigger([created, review], ['answered'], t0, { bookingState: 'completed|captured|transferred||tr_1', clocks: [] }), 'the booking changed');
  assert.equal(reviewTrigger([created, review], ['answered', 'request_lapsed'], t0, {}), 'the proof changed');
  assert.equal(reviewTrigger([created, review], ['answered'], t0, { clocks: ['stale_lead'] }), 'a clock ran');
  assert.equal(reviewTrigger([created, review], ['answered'], Date.parse('2026-12-08T00:00:01Z'), {}), 'the weekly check');
  assert.equal(reviewTrigger([created, review], ['answered'], Date.parse('2026-12-08T00:00:01Z'), { backstop: false }), null, 'advice has no weekly check');
  assert.equal(reviewTrigger([created, review, { event_type: 'notification_attempted', actor_name: 'System', created_at: '2026-12-01T01:00:00Z' }], ['answered'], t0, {}), null, 'a notification attempt is not activity');
  // A review from before the fingerprint existed is not "changed" on it.
  const old = { ...review, metadata: { aiReview: true, researched: true, reasons: ['answered'] } };
  assert.equal(reviewTrigger([created, old], ['answered'], t0, { bookingState: 'x', clocks: [] }), null);
}
console.log('PASS no repeats: an unchanged case is not re-reviewed every five minutes; the weekly check writes one line; a booking change brings it back');

// ── 10. The owner's pause and resume are written onto the linked cases ──────
{
  const PAUSED = { ...BOOKING4, payout_paused_at: '2026-12-17T19:46:54Z', payout_pause_reason: 'Customer says the cable machine was not assembled correctly.', payout_paused_by: 'owner', payout_pause_category: 'work_problem', completed_at: '2026-12-16T22:50:53Z', payout_mode_snapshot: 'manual' };
  const cases = [
    { id: 'k1', case_ref: 'AAE-CS-K1', status: 'open', booking_id: 'b4' },
    { id: 'k2', case_ref: 'AAE-CS-K2', status: 'waiting_easer', booking_id: 'b4' },
    { id: 'k3', case_ref: 'AAE-CS-K3', status: 'closed', booking_id: 'b4' },
    { id: 'k4', case_ref: 'AAE-CS-K4', status: 'open', booking_id: 'other' },
  ];
  const db = database({ bookings: [PAUSED], operations_cases: cases, operations_case_events: [], activity_logs: [], financial_event_audit: [] });
  const resumed = await setPayoutPause(db, { bookingId: 'b4', pause: false, outcome: 'not_easer_fault', note: 'Customer complaint closed with no evidence.' });
  assert.equal(resumed.ok, true);
  const notes = db.tables.operations_case_events;
  assert.deepEqual(notes.map((e) => e.case_id).sort(), ['k1', 'k2'], 'every open case on the booking, never a closed one or another booking');
  for (const n of notes) {
    assert.equal(n.event_type, 'internal_note');
    assert.equal(n.actor_type, 'system');
    assert.equal(n.actor_name, PAYOUTS_ACTOR);
    assert.equal(n.note, "Payout resumed: $352.37 to Luis M. The problem was not caused by the Easer's work. Customer complaint closed with no evidence. Record the payout from this booking when you pay the Easer.");
    assert.equal(n.metadata.action, 'payout_resumed');
    assert.equal(n.metadata.outcome, 'not_easer_fault');
  }
  assert.equal(resumed.message, 'Payout resumed. Record the payout from this booking when you pay the Easer.', 'the owner message is unchanged');

  const db2 = database({ bookings: [{ ...BOOKING4, payout_mode_snapshot: 'manual' }], operations_cases: cases, operations_case_events: [], activity_logs: [], financial_event_audit: [] });
  const paused = await setPayoutPause(db2, { bookingId: 'b4', pause: true, category: 'work_problem', reason: 'Customer says the cable machine wobbles.' });
  assert.equal(paused.ok, true);
  assert.equal(db2.tables.operations_case_events.length, 2);
  assert.equal(db2.tables.operations_case_events[0].note, 'Payout paused: $352.37 to Luis M. is held. The customer reported a problem with the work. Customer says the cable machine wobbles.');

  // Best effort: a failed case note never fails the resume.
  const failing = database({ bookings: [PAUSED], operations_cases: cases, operations_case_events: [], activity_logs: [], financial_event_audit: [] });
  failing.fail.rpc = '*';
  const errors = console.error;
  console.error = () => {};
  try {
    const stillOk = await setPayoutPause(failing, { bookingId: 'b4', pause: false, outcome: 'not_easer_fault', note: '' });
    assert.equal(stillOk.ok, true, 'the resume stands');
    assert.equal(failing.tables.bookings[0].payout_paused_at, null);
    const unreadable = database({ bookings: [PAUSED], operations_cases: cases, activity_logs: [], financial_event_audit: [] });
    unreadable.fail.table = 'operations_cases';
    assert.equal((await setPayoutPause(unreadable, { bookingId: 'b4', pause: false, outcome: 'not_easer_fault', note: '' })).ok, true);
    assert.equal(await noteLinkedCases(unreadable, PAUSED, 'x'), 0);
  } finally {
    console.error = errors;
  }
  const source = read('api/_payout-pause.js');
  assert.match(source, /export async function noteLinkedCases\(sb, booking, note, metadata = \{\}\) \{\n  try \{/, 'the write-back is wrapped');
  assert.doesNotMatch(source.slice(source.indexOf('export async function noteLinkedCases')), /\.update\(|\.insert\(/, 'it only appends case notes');
}
console.log("PASS write-back: the owner's pause and resume land on every open case of the booking; a failure there never fails the resume");

// ── 11. The owner timeline folds the earlier AI checks ──────────────────────
{
  const events = formatCaseEvents(CASE1_EVENTS.map((e, i) => ({ id: `e${i}`, ...e })));
  const checks = events.filter((e) => e.aiCheck);
  assert.equal(checks.length, 8);
  assert.equal(checks.filter((e) => e.aiCheck === 'latest').length, 1);
  assert.equal(checks.at(-1).aiCheck, 'latest');
  assert.ok(events.filter((e) => !e.aiCheck).every((e) => e.actor.name !== 'AI assistant'));
  const ui = read('owner/assets/cases.js');
  assert.match(ui, /earlier AI check' \+ \(earlier\.length === 1 \? '' : 's'\)/);
  assert.match(ui, /event\.aiCheck === 'latest' && event\.metadata && event\.metadata\.unchanged && event\.metadata\.fullNote/);
}
console.log('PASS timeline: the server marks the latest AI check; the screen folds the earlier ones');

// ── 12. Wiring ───────────────────────────────────────────────────────────────
{
  const runner = read('api/_ai-assist-runner.js');
  const advise = runner.slice(runner.indexOf('async function adviseOnCase'), runner.indexOf('/**\n * Look at open cases'));
  assert.ok(advise.length > 500 && advise.length < 4000, 'the advise step was found');
  assert.doesNotMatch(advise, /publicMessage|sendEmail|sendSms|transitionOperationCase/, 'advice never sends or closes');
  assert.match(runner, /\.order\('created_at', \{ ascending: false \}\)\.limit\(CASE_EVENT_WINDOW\)/, 'the newest events are read, not the oldest 60');
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts['test:launch:recent'], /node scripts\/test-ai-case-playbook\.mjs$/);
  assert.equal(pkg.scripts['test:launch'].length, 8123, 'test:launch itself is untouched');
}
console.log('PASS wiring: advice sends nothing; the newest case events are read; the test runs with the launch gate');

console.log('\nAI case playbook: 12 checks passed.');

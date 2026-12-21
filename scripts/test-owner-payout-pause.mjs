#!/usr/bin/env node
// The owner can pause one Easer payout (owner, 2026-12-17, AAE-JMVJPSQXFJ: "i need
// to pause payment until this is investigated. not refund the customer but pause
// payment from processing to easer").
//   - a pause names a Contractor Agreement 3.10 ground and says what happened,
//     and holds only the Easer's money;
//   - every payout path refuses a paused payout: the automatic Stripe transfer,
//     a recorded payout, and the database itself;
//   - the owner sees the ground and their note; the Easer is shown the ground in
//     plain words (3.10: "The Company will show the reason for a hold in the
//     Easer dashboard") and is emailed, and never sees the note;
//   - resuming records how it was resolved, tells the Easer, and says truthfully
//     when the money goes, or what still holds it;
//   - a paused job gets no review request and stays in Live Ops until resumed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PAYOUT_PAUSE_CATEGORIES, PAYOUT_PAUSE_OUTCOMES, easerPauseMessage,
  isPayoutPaused, pauseRefusal, payoutPauseBlock, resumeTiming, setPayoutPause,
} from '../api/_payout-pause.js';
import { canSendPostjobMessage } from '../api/_postjob-notifications.js';
import { noticeFor } from '../api/assembler/notifications.js';
import { verifyConnectPayoutReleaseState } from '../api/cron/release-payouts.js';
import { deriveManualPayoutReadiness } from '../api/owner/_finance-ledger.js';
import { toEaserEarningDto } from '../api/assembler/_earnings.js';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const BOOKING = {
  id: 'b1', ref: 'AAE-PAUSE-TEST', status: 'completed', assembler_id: 'e1', assembler_name: 'Luis Example',
  assembler_due: 25487, easer_bonus_cents: 9750, easer_reimbursement_cents: 0,
  payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
  payout_review_status: 'not_required', damage_review_status: 'not_required',
  completed_at: '2026-12-16T22:50:53Z', stripe_transfer_id: null, paid_out_at: null,
  financial_operation_key: null, financial_reconciliation_required_at: null,
  payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null, payout_pause_category: null,
};
const NOTE = 'Customer says the machine was not assembled correctly.';
const PAUSED = { ...BOOKING, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner', payout_pause_category: 'work_problem' };

// Records what the route would send the Easer, without sending anything.
function noticeSpy(result = { emailed: true, reason: null }) {
  const calls = [];
  const fn = async (booking, details) => {
    calls.push({ booking, details });
    if (result instanceof Error) throw result;
    return result;
  };
  return { fn, calls };
}

// A small stand-in for the Supabase client: applies .eq/.is filters to one row.
function fakeSb(row) {
  const state = { row: { ...row }, writes: [], activity: [], audit: [] };
  const from = (table) => {
    let patch = null;
    const filters = [];
    const q = {
      select() { return q; },
      update(p) { patch = p; return q; },
      insert(p) { (table === 'activity_logs' ? state.activity : state.audit).push(p); return Promise.resolve({ error: null }); },
      eq(k, v) { filters.push((r) => r[k] === v); return q; },
      is(k, v) { filters.push((r) => (r[k] ?? null) === v); return q; },
      or(expr) { if (expr.includes('payout_status.not.in.(paid,transferred)')) filters.push((r) => !['paid', 'transferred'].includes(r.payout_status)); return q; },
      maybeSingle() { return Promise.resolve({ data: { ...state.row }, error: null }); },
      then(resolve) {
        const match = filters.every((f) => f(state.row));
        if (patch && match) { state.row = { ...state.row, ...patch }; state.writes.push(patch); }
        return Promise.resolve({ data: match ? [{ ...state.row }] : [], error: null }).then(resolve);
      },
    };
    return q;
  };
  return { from, state };
}

// ── Pausing ──────────────────────────────────────────────────────────────────
{
  assert.equal(pauseRefusal(BOOKING), null, 'an unsent payout can be paused');
  assert.equal(pauseRefusal({ ...BOOKING, payout_status: 'transferred', stripe_transfer_id: 'tr_1' }).code, 'PAYOUT_ALREADY_SENT');
  assert.equal(pauseRefusal({ ...BOOKING, payout_status: 'paid' }).code, 'PAYOUT_ALREADY_SENT');
  assert.equal(pauseRefusal({ ...BOOKING, assembler_id: null }).code, 'NO_EASER');
  assert.equal(pauseRefusal({ ...BOOKING, financial_operation_key: 'payout:connect:b1' }).code, 'PAYOUT_IN_PROGRESS', 'a transfer being sent right now is not raced');
  assert.equal(pauseRefusal({ ...BOOKING, payout_paused_at: '2026-12-17T19:46:51Z' }).code, 'ALREADY_PAUSED');

  const sb = fakeSb(BOOKING);
  const noGround = await setPayoutPause(sb, { bookingId: 'b1', pause: true, reason: NOTE });
  assert.equal(noGround.code, 'CATEGORY_REQUIRED', 'a pause names what the customer reported');
  const madeUp = await setPayoutPause(sb, { bookingId: 'b1', pause: true, category: 'easer_was_rude', reason: NOTE });
  assert.equal(madeUp.code, 'CATEGORY_REQUIRED', 'only a 3.10 ground is accepted');
  const short = await setPayoutPause(sb, { bookingId: 'b1', pause: true, category: 'work_problem', reason: 'bad' });
  assert.equal(short.code, 'REASON_REQUIRED', 'a pause says what happened');
  assert.equal(sb.state.writes.length, 0);

  const spy = noticeSpy();
  const paused = await setPayoutPause(sb, { bookingId: 'b1', pause: true, category: 'work_problem', reason: NOTE, notifyEaser: spy.fn });
  assert.equal(paused.ok, true, paused.error);
  assert.ok(sb.state.row.payout_paused_at && sb.state.row.payout_paused_by === 'owner');
  assert.equal(sb.state.row.payout_pause_category, 'work_problem');
  assert.equal(paused.easerNotified, true);
  assert.match(paused.message, /^Payout paused\. Luis Example is not paid the \$352\.37 until you resume it\. Their Payouts screen says: "The customer reported a problem with the work on this job\." Luis Example was emailed\. The customer's payment is unchanged\.$/);
  const written = Object.keys(sb.state.writes[0]).sort();
  assert.deepEqual(written, ['payout_pause_category', 'payout_pause_reason', 'payout_paused_at', 'payout_paused_by'], 'a pause writes nothing about the customer payment, tax or fee');
  assert.equal(spy.calls.length, 1, 'the Easer is told once');
  assert.equal(spy.calls[0].details.paused, true);
  assert.equal(spy.calls[0].details.category.key, 'work_problem');
  assert.equal(spy.calls[0].details.dueCents, 35237);
  assert.ok(!JSON.stringify(spy.calls[0].details).includes('not assembled correctly'), 'the notice is never handed the owner note');
  assert.equal(sb.state.activity[0].event_type, 'payout_paused', 'on the booking timeline');
  assert.equal(sb.state.activity[0].metadata.category, 'work_problem');
  assert.equal(sb.state.activity[0].metadata.easerEmailed, true);
  assert.equal(sb.state.audit[0].event_type, 'payout_paused', 'in the financial audit');

  // A notice that fails never undoes the pause, and the owner is told.
  const failing = fakeSb(BOOKING);
  const quiet = await setPayoutPause(failing, { bookingId: 'b1', pause: true, category: 'damage_reported', reason: NOTE, notifyEaser: noticeSpy(new Error('provider down')).fn });
  assert.equal(quiet.ok, true);
  assert.ok(failing.state.row.payout_paused_at, 'still paused');
  assert.equal(quiet.easerNotified, false);
  assert.match(quiet.message, /Luis Example could not be emailed \(the email did not send\)\. Message them from the booking\./);

  // The notice module sends the ground, never the note.
  const notice = read('api/_payout-pause-notice.js');
  assert.ok(!/payout_pause_reason/.test(notice), 'the Easer email never reads the owner note');
  assert.match(notice, /notificationType: 'easer_payout_on_hold'/);
  assert.match(notice, /notificationType: 'easer_payout_hold_lifted'/);
  assert.match(notice, /replyTo: ownerEmail\(\)/, 'a reply with photos reaches us');
}
console.log('PASS pause: needs a 3.10 ground and a reason, holds only the Easer payout, tells the Easer, recorded twice');

// ── Every payout path refuses a paused payout ───────────────────────────────
{
  const paused = PAUSED;
  assert.equal(isPayoutPaused(paused), true);
  assert.equal(payoutPauseBlock(paused).code, 'OWNER_PAYOUT_PAUSED');

  const cron = read('api/cron/release-payouts.js');
  assert.match(cron, /\.is\('financial_reconciliation_required_at', null\)\n\s*\/\/[^\n]*\n\s*\.is\('payout_paused_at', null\)/, 'the hourly job never selects a paused payout');
  assert.match(cron, /&& !isPayoutPaused\(booking\)/, 'and filters it again');
  const sb = fakeSb({ ...paused, financial_operation_key: 'payout:connect:b1', financial_operation_type: 'payout_connect', financial_operation_started_at: '2026-12-17T23:00:01Z' });
  const recheck = await verifyConnectPayoutReleaseState(sb, paused, 'payout:connect:b1', 35237);
  assert.deepEqual(recheck, { ok: false, reason: 'owner_payout_paused' }, 'a pause placed after the hourly query still stops the transfer');

  const manual = read('api/booking/payout.js');
  const block = manual.indexOf('payoutPauseBlock(booking)');
  assert.ok(block > 0 && block < manual.indexOf("sb.rpc('record_booking_payout'"), 'a recorded payout is refused before anything is written');

  const sql = read('api/migrations/138_owner_payout_pause.sql');
  assert.match(sql, /ADD CONSTRAINT bookings_payout_pause_truth_check/);
  assert.match(sql, /BEFORE UPDATE OF payout_status ON public\.bookings/, 'the database refuses a recorded payout while paused');
  assert.match(sql, /NEW\.stripe_transfer_id IS NULL/, 'but never refuses to record a transfer that already happened');

  const grounds = read('api/migrations/139_payout_pause_category.sql');
  const listed = grounds.match(/payout_pause_category IN \(([^)]*)\)/)[1].match(/'([a-z_]+)'/g).map(v => v.slice(1, -1));
  assert.deepEqual(listed.sort(), PAYOUT_PAUSE_CATEGORIES.map(c => c.key).sort(), 'the database accepts exactly the grounds the code offers');
  assert.match(grounds, /payout_pause_category IS NOT NULL\)/, 'a pause cannot exist without its ground');
  assert.match(grounds, /NOTIFY pgrst, 'reload schema';/);
}
console.log('PASS paths: the hourly transfer, its last check before Stripe, a recorded payout, and the database');

// ── What the owner and the Easer see ────────────────────────────────────────
{
  const readiness = deriveManualPayoutReadiness(PAUSED, { owed: 35237, hasCurrentCompletionEvidence: true });
  assert.equal(readiness.disposition, 'on_hold');
  assert.equal(readiness.holdCodes[0], 'owner_payout_paused', "first, so the owner's Payouts tab names the pause and not the Connect rail");
  assert.equal(readiness.holdReasons[0], 'You paused this payout. The customer reported a problem with the work. Customer reported an assembly problem.', 'the owner sees the ground and their own note');
  const row = { payoutStatus: 'pending', payoutDisposition: 'on_hold', payoutHoldCodes: readiness.holdCodes, payoutHoldReasons: readiness.holdReasons, payoutMode: 'stripe_connect', payoutPauseCategory: 'work_problem' };
  const easer = toEaserEarningDto(row);
  assert.equal(easer.payout.status_label, 'On Hold');
  assert.equal(easer.payout.disposition, 'on_hold');
  assert.equal(easer.payout.status_message, 'The customer reported a problem with the work on this job. Your payout is on hold while we review it. Use Contact Support on the job to tell us what happened.', 'the Easer is shown the ground (Contractor Agreement 3.10)');
  assert.ok(!JSON.stringify(easer).includes('assembly problem'), 'the Easer never sees the owner note');
  for (const ground of PAYOUT_PAUSE_CATEGORIES) {
    const shown = toEaserEarningDto({ ...row, payoutPauseCategory: ground.key }).payout.status_message;
    assert.equal(shown, easerPauseMessage(ground.key));
    assert.ok(shown.startsWith(ground.easerReason), `${ground.key} states its ground`);
  }
  assert.match(toEaserEarningDto({ ...row, payoutPauseCategory: 'card_dispute' }).payout.status_message, /until the dispute is closed/);

  // A step only the Easer can take is never hidden behind the pause.
  const withPhoto = deriveManualPayoutReadiness({ ...PAUSED, evidence_requested_at: '2026-12-16T20:00:00Z' }, { owed: 35237, hasCurrentCompletionEvidence: false });
  const both = toEaserEarningDto({ ...row, payoutHoldCodes: withPhoto.holdCodes });
  assert.equal(both.payout.status_label, 'Action Required');
  assert.equal(both.payout.action, 'upload_completion_evidence');
  assert.match(both.payout.status_message, /^The customer reported a problem with the work on this job\. .* Upload a completion photo to continue your payout\.$/);

  // The other 3.10 holds state their ground too.
  assert.match(toEaserEarningDto({ ...row, payoutHoldCodes: ['customer_dispute_open'] }).payout.status_message, /^The customer disputed the card payment for this job\./);
  assert.match(toEaserEarningDto({ ...row, payoutHoldCodes: ['damage_review_open'] }).payout.status_message, /^A damage report on this job is being reviewed\./);
  assert.match(toEaserEarningDto({ ...row, payoutHoldCodes: ['refund_review_incomplete'] }).payout.status_message, /^The customer received a refund on this job\./);

  const ledger = read('api/owner/_finance-ledger.js');
  assert.match(ledger, /payout_paused_at, payout_pause_reason, payout_paused_by, payout_pause_category/, 'the one ledger reader selects the pause and its ground');
  assert.match(ledger, /payoutPauseCategory: b\.payout_paused_at/, 'and carries the ground to the Easer screen');

  // The in-app notices behind the two emails.
  assert.equal(noticeFor('easer_payout_on_hold').title, 'Payout on hold');
  assert.equal(noticeFor('easer_payout_hold_lifted').title, 'Payout update', 'true whether or not another hold remains');
}
console.log('PASS screens: the owner sees the ground and note; the Easer sees the ground, never the note, and any step of theirs');

// ── Resuming ─────────────────────────────────────────────────────────────────
{
  // Completed long ago, so the 24-hour window is over whatever the clock says.
  const sb = fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' });
  const noOutcome = await setPayoutPause(sb, { bookingId: 'b1', pause: false, otherHoldsFor: () => [] });
  assert.equal(noOutcome.code, 'OUTCOME_REQUIRED', 'a resume records how it was resolved');
  assert.ok(sb.state.row.payout_paused_at, 'and stays paused until it does');
  const spy = noticeSpy();
  const resumed = await setPayoutPause(sb, { bookingId: 'b1', pause: false, outcome: 'not_easer_fault', note: 'Customer moved a part.', otherHoldsFor: async () => [], notifyEaser: spy.fn });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(sb.state.row.payout_paused_at, null);
  assert.equal(sb.state.row.payout_pause_category, null, 'all four pause fields clear together (migration 139)');
  assert.equal(sb.state.activity[0].event_type, 'payout_resumed');
  assert.equal(sb.state.activity[0].metadata.outcome, 'not_easer_fault', 'the finding is recorded');
  assert.equal(sb.state.activity[0].metadata.category, 'work_problem');
  assert.equal(sb.state.activity[0].metadata.pausedReason, 'Customer reported an assembly problem.');
  assert.deepEqual(spy.calls[0].details, { paused: false, dueCents: 35237, stillHeld: false });
  assert.match(resumed.message, /^Payout resumed\. It is sent to the Easer at the start of the next hour\. Luis Example was emailed\.$/);
  assert.deepEqual(PAYOUT_PAUSE_OUTCOMES.map(o => o.key), ['not_easer_fault', 'corrected_by_easer', 'resolved_with_customer', 'paused_by_mistake']);

  // Something else still holds it: the Easer is told the review is over, not that money is coming.
  const held = fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' });
  const heldSpy = noticeSpy();
  const stillHeld = await setPayoutPause(held, { bookingId: 'b1', pause: false, outcome: 'corrected_by_easer', otherHoldsFor: async () => ['The requested current-Easer completion photo is missing.'], notifyEaser: heldSpy.fn });
  assert.equal(heldSpy.calls[0].details.stillHeld, true);
  assert.match(stillHeld.message, /^Payout resumed\. It stays on hold: The requested current-Easer completion photo is missing\./);

  const early = resumeTiming(BOOKING, { now: new Date('2026-12-17T20:00:00Z').getTime() });
  assert.match(early, /after Dec 17, 4:50 PM Central/, 'before the 24-hour window ends, the time it ends');
  assert.match(resumeTiming({ ...BOOKING, payout_mode_snapshot: 'manual' }), /Record the payout from this booking/);
  assert.match(resumeTiming(BOOKING, { otherHolds: ['A financial operation or reconciliation hold is still open.'] }), /^It stays on hold: A financial operation/, 'never "on its way" while something else holds it');
  const notPaused = await setPayoutPause(fakeSb(BOOKING), { bookingId: 'b1', pause: false });
  assert.equal(notPaused.code, 'NOT_PAUSED');
}
console.log('PASS resume: clears the pause and says when the money goes, or what still holds it');

// ── Resuming when Stripe is short (Held-Pay Floor, 2026-12-19) ──────────────
// A resumed payout whose charge was already paid out to the bank cannot be
// sent until Stripe has the money. The route previews that after the resume
// (previewReleaseFunding) and the message says so instead of "next hour".
{
  const short = { state: 'short', availableCents: 2000, dueCents: 35237, floorActive: false, topup: 'off' };
  const sb = fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' });
  const asked = [];
  const resumed = await setPayoutPause(sb, {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    notifyEaser: noticeSpy().fn,
    fundingFor: async (booking) => { asked.push(booking.id); return short; },
  });
  assert.equal(resumed.ok, true, resumed.error);
  assert.deepEqual(asked, ['b1'], 'the preview runs once, after the resume is saved');
  assert.equal(sb.state.row.payout_paused_at, null, 'the preview never stops the resume');
  assert.match(resumed.message, /^Payout resumed\. Stripe has \$20\.00 of the \$352\.37\. It cannot be sent until Stripe has the full amount\. Live Ops shows it\. Luis Example was emailed\.$/);

  const topup = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    fundingFor: async () => ({ ...short, floorActive: true, topup: 'auto' }),
  });
  assert.match(topup.message, /We move the rest from your bank automatically, and the Easer is paid when it arrives\./);
  const needsOk = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    fundingFor: async () => ({ ...short, floorActive: true, topup: 'needs_ok' }),
  });
  assert.match(needsOk.message, /Moving the rest from your bank needs your OK in Live Ops\./);
  const floor = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    fundingFor: async () => ({ ...short, floorActive: true }),
  });
  assert.match(floor.message, /Your Stripe deposits to the bank wait until it is covered, then the Easer is paid automatically\./);

  const covered = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    fundingFor: async () => ({ state: 'covered', availableCents: 50000, dueCents: 35237 }),
  });
  assert.match(covered.message, /^Payout resumed\. It is sent to the Easer at the start of the next hour\./, 'covered keeps the existing sentence');

  const broken = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault', otherHoldsFor: async () => [],
    fundingFor: async () => { throw new Error('Stripe timed out'); },
  });
  assert.equal(broken.ok, true, 'a failed preview never undoes the resume');
  assert.match(broken.message, /Its sending time could not be checked\. Live Ops shows it within the hour\./);

  const heldAsked = [];
  const held = await setPayoutPause(fakeSb({ ...PAUSED, completed_at: '2026-01-01T00:00:00Z' }), {
    bookingId: 'b1', pause: false, outcome: 'not_easer_fault',
    otherHoldsFor: async () => ['A financial operation or reconciliation hold is still open.'],
    fundingFor: async (booking) => { heldAsked.push(booking.id); return short; },
  });
  assert.deepEqual(heldAsked, [], 'something else still holds it: Stripe is not asked');
  assert.match(held.message, /^Payout resumed\. It stays on hold:/);
}
console.log('PASS resume while Stripe is short: the message says so, and never blocks the resume');

// ── Owner screen wiring ──────────────────────────────────────────────────────
{
  const owner = read('owner/index.html');
  assert.match(owner, /renderPayoutPauseSection\(b\);/);
  assert.match(owner, /fetch\('\/api\/owner\/payout-pause', \{ headers: headers\(\) \}\)/, 'the choices come from the server');
  assert.match(owner, /payload\.category = choice; payload\.reason = text;/);
  assert.match(owner, /payload\.outcome = choice; payload\.note = text;/);
  assert.ok(!/work_problem|not_easer_fault/.test(owner), 'the page keeps no copy of the grounds or outcomes');
  const route = read('api/owner/payout-pause.js');
  assert.match(route, /if \(!verifyOwner\(req\)\) return res\.status\(401\)/, 'owner only');
  assert.match(route, /hasCurrentCompletionEvidence: await hasCurrentCompletionEvidence\(sb, booking\)/, 'resume checks the real photo, not an assumption');

  // GET returns the grounds with the exact words the Easer is shown.
  process.env.OWNER_PASSWORD = 'offline-test-owner';
  const { default: handler } = await import('../api/owner/payout-pause.js');
  const res = { statusCode: null, body: null, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; return this; } };
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 401, 'GET is owner only too');
  await handler({ method: 'GET', headers: { 'x-owner-password': 'offline-test-owner' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.categories.map(c => c.key), PAYOUT_PAUSE_CATEGORIES.map(c => c.key));
  assert.equal(res.body.categories[0].easerMessage, easerPauseMessage('work_problem'));
  assert.deepEqual(res.body.outcomes.map(o => o.key), PAYOUT_PAUSE_OUTCOMES.map(o => o.key));
}
console.log('PASS owner screen: grounds and outcomes from the server, owner-only endpoint, real evidence check');

// ── Around the pause: no review request, visible until resumed ──────────────
{
  const open = { openCases: new Set(), suppressed: new Set() };
  const done = { ...BOOKING, customer_email: 'shauna@example.com', is_test_booking: false, return_visit_required: false };
  assert.equal(canSendPostjobMessage(done, open), true);
  assert.equal(canSendPostjobMessage({ ...done, payout_paused_at: PAUSED.payout_paused_at }, open), false, 'no review request while the payout is paused');
  // The automatic review ask reads its bookings through api/_review-asks.js
  // (planReviewAsks), shared by the cron and the owner's due list.
  for (const cron of ['api/_review-asks.js', 'api/cron/followup.js', 'api/_notification-retry-eligibility.js']) {
    assert.match(read(cron), /POSTJOB_GATE_FIELDS/, `${cron} selects the fields the gate reads`);
  }
  const ops = read('api/owner/live-ops.js');
  assert.match(ops, /\.not\('payout_paused_at', 'is', null\)/, 'Live Ops loads every paused payout');
  assert.match(ops, /type: 'easer_payout_paused'/);
  assert.match(ops, /severity: days >= 7 \? 'high' : 'medium'/);
  assert.match(read('api/cron/daily-summary.js'), /Paused by you/);
}
console.log('PASS around it: no review request while paused; Live Ops and the daily summary show it until resumed');

#!/usr/bin/env node
// The owner can pause one Easer payout (owner, 2026-12-17, AAE-JMVJPSQXFJ: "i need
// to pause payment until this is investigated. not refund the customer but pause
// payment from processing to easer").
//   - a pause needs a reason and holds only the Easer's money;
//   - every payout path refuses a paused payout: the automatic Stripe transfer,
//     a recorded payout, and the database itself;
//   - the owner sees why it is held; the Easer sees "On Hold", never the note;
//   - resuming says truthfully when the money goes, or what still holds it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isPayoutPaused, pauseRefusal, payoutPauseBlock, resumeTiming, setPayoutPause,
} from '../api/_payout-pause.js';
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
  payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null,
};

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
  const short = await setPayoutPause(sb, { bookingId: 'b1', pause: true, reason: 'bad' });
  assert.equal(short.code, 'REASON_REQUIRED', 'a pause says what happened');
  assert.equal(sb.state.writes.length, 0);

  const paused = await setPayoutPause(sb, { bookingId: 'b1', pause: true, reason: 'Customer says the machine was not assembled correctly.' });
  assert.equal(paused.ok, true, paused.error);
  assert.ok(sb.state.row.payout_paused_at && sb.state.row.payout_paused_by === 'owner');
  assert.match(paused.message, /Payout paused\. Luis Example is not paid the \$352\.37 until you resume it\. The customer's payment is unchanged\./);
  const written = Object.keys(sb.state.writes[0]).sort();
  assert.deepEqual(written, ['payout_pause_reason', 'payout_paused_at', 'payout_paused_by'], 'a pause writes nothing about the customer payment, tax or fee');
  assert.equal(sb.state.activity[0].event_type, 'payout_paused', 'on the booking timeline');
  assert.equal(sb.state.audit[0].event_type, 'payout_paused', 'in the financial audit');
}
console.log('PASS pause: needs a reason, holds only the Easer payout, recorded twice');

// ── Every payout path refuses a paused payout ───────────────────────────────
{
  const paused = { ...BOOKING, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner' };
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
}
console.log('PASS paths: the hourly transfer, its last check before Stripe, a recorded payout, and the database');

// ── What the owner and the Easer see ────────────────────────────────────────
{
  const paused = { ...BOOKING, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner' };
  const readiness = deriveManualPayoutReadiness(paused, { owed: 35237, hasCurrentCompletionEvidence: true });
  assert.equal(readiness.disposition, 'on_hold');
  assert.ok(readiness.holdCodes.includes('owner_payout_paused'));
  assert.ok(readiness.holdReasons.includes('You paused this payout: Customer reported an assembly problem.'), 'the owner sees their own reason');
  const easer = toEaserEarningDto({ payoutStatus: 'pending', payoutDisposition: 'on_hold', payoutHoldCodes: readiness.holdCodes, payoutMode: 'stripe_connect' });
  assert.equal(easer.payout.status_label, 'On Hold');
  assert.equal(easer.payout.disposition, 'on_hold');
  assert.ok(!JSON.stringify(easer).includes('assembly problem'), 'the Easer never sees the owner note');
  assert.match(read('api/owner/_finance-ledger.js'), /payout_paused_at, payout_pause_reason, payout_paused_by/, 'the one ledger reader selects the pause');
}
console.log('PASS screens: the owner sees the reason; the Easer sees On Hold only');

// ── Resuming ─────────────────────────────────────────────────────────────────
{
  // Completed long ago, so the 24-hour window is over whatever the clock says.
  const sb = fakeSb({ ...BOOKING, completed_at: '2026-01-01T00:00:00Z', payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner' });
  const resumed = await setPayoutPause(sb, { bookingId: 'b1', pause: false, otherHoldsFor: () => [] });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(sb.state.row.payout_paused_at, null);
  assert.equal(sb.state.activity[0].event_type, 'payout_resumed');
  assert.match(resumed.message, /^Payout resumed\. It is sent to the Easer at the start of the next hour\.$/);

  const early = resumeTiming(BOOKING, { now: new Date('2026-12-17T20:00:00Z').getTime() });
  assert.match(early, /after Dec 17, 4:50 PM Central/, 'before the 24-hour window ends, the time it ends');
  assert.match(resumeTiming({ ...BOOKING, payout_mode_snapshot: 'manual' }), /Record the payout from this booking/);
  assert.match(resumeTiming(BOOKING, { otherHolds: ['A financial operation or reconciliation hold is still open.'] }), /^It stays on hold: A financial operation/, 'never "on its way" while something else holds it');
  const notPaused = await setPayoutPause(fakeSb(BOOKING), { bookingId: 'b1', pause: false });
  assert.equal(notPaused.code, 'NOT_PAUSED');
}
console.log('PASS resume: clears the pause and says when the money goes, or what still holds it');

// ── Owner screen wiring ──────────────────────────────────────────────────────
{
  const owner = read('owner/index.html');
  assert.match(owner, /renderPayoutPauseSection\(b\);/);
  assert.match(owner, /fetch\('\/api\/owner\/payout-pause'/);
  assert.match(read('api/owner/payout-pause.js'), /if \(!verifyOwner\(req\)\) return res\.status\(401\)/, 'owner only');
}
console.log('PASS owner screen: one control, owner-only endpoint');

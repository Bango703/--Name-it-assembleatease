#!/usr/bin/env node
// The words around Easer pay kept in Stripe (Held-Pay Floor, 2026-12-19).
//
// AAE-JMVJPSQXFJ: a paused payout of $352.37 outlived its charge's settlement,
// Stripe's daily payout sent the money to the bank, and the resumed transfer
// was refused. The release cron now waits instead of failing. This locks what
// each person is told about that wait:
//   - the Easer sees "Pending" (their pay is approved and waiting to be sent),
//     never "On Hold", and no Stripe, balance, bank, top-up or floor wording;
//   - the owner's Resume message says whether Stripe has the money;
//   - every Live Ops alert names its booking, and an alert about several
//     bookings is the sum of the rows it carries;
//   - a waiting payout never shows twice (named alert and raw MONEY row).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import { toEaserEarningDto } from '../api/assembler/_earnings.js';
import { deriveManualPayoutReadiness, loadLedgerFirstFinanceRows } from '../api/owner/_finance-ledger.js';
import { resumeTiming } from '../api/_payout-pause.js';
import {
  buildEaserPayAlerts,
  buildEaserPayLiveOps,
  computeShortfallCents,
  fundingStatusForOwner,
  loadBookingFundingLine,
  loadEaserPayAlerts,
  loadOwnerEaserPaySummary,
  OWED_REASON_LABELS,
  previewReleaseFunding,
  topupRefusalNextStep,
} from '../api/_easer-pay-in-stripe.js';
import { isShownAsEaserPayAlert } from '../api/owner/live-ops.js';
import { easerPayInStripeLine } from '../api/cron/daily-summary.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.parse('2026-12-19T15:00:00Z');
const H = 3600000;
const iso = ms => new Date(ms).toISOString();

for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'HELD_PAY_FLOOR_MAX_CENTS', 'HELD_PAY_FLOOR_BASE_CENTS', 'EASER_PAY_TOPUP_RETRY_HOURS']) delete process.env[k];

const EASER_BANNED = /stripe|balance|top-?up|bank|floor|minimum/i;
const OWNER_BANNED = /balance_insufficient|connect_transfer|payout_status|_cents|waiting_funds|needs_owner_ok|stripe_connect\b|—/;

const LUIS = {
  id: 'b-luis', ref: 'AAE-JMVJPSQXFJ', status: 'completed', assembler_id: 'e-luis', assembler_name: 'Luis',
  assembler_due: 25487, easer_bonus_cents: 9750, easer_reimbursement_cents: 0,
  cancellation_easer_due_cents: null, cancellation_easer_payout_status: null,
  payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
  payout_review_status: 'not_required', completed_at: iso(NOW - 72 * H), cancelled_at: null, date: '2026-12-16',
  stripe_payment_intent_id: 'pi_luis', stripe_transfer_id: null, stripe_dispute_id: null, stripe_dispute_status: null,
  damage_review_status: 'not_required', evidence_requested_at: null, return_visit_required: false,
  financial_operation_key: null, financial_reconciliation_required_at: null,
  payout_paused_at: null, payout_pause_category: null, is_test_booking: false, source: 'online', service: 'Fitness Equipment',
  connect_transfer_waiting_since: iso(NOW - 2 * H), connect_transfer_last_error: 'Stripe available $20.00 of $352.37',
  connect_transfer_revision: 0, stripe_source_charge_id: 'ch_luis', stripe_funds_available_at: iso(NOW - 24 * H),
};

// ── 1. The Easer sees "Pending" while the payout waits for funds ────────────
{
  // Through the real ledger, the way /api/assembler/earnings builds it.
  const sb = createFakeSupabase({ tables: { bookings: [LUIS], payout_ledger: [] } });
  const finance = await loadLedgerFirstFinanceRows(sb, { assemblerId: 'e-luis' });
  const row = finance.rows.find(r => r.bookingId === LUIS.id);
  assert.ok(row, 'the waiting payout is an earning');
  assert.equal(row.payoutDisposition, 'pending', 'a waiting payout with its lock released is pending, not held');
  assert.deepEqual(row.payoutHoldCodes, [], 'no hold code is added for waiting');
  assert.equal(row.ownerPayoutLabel, OWED_REASON_LABELS.waiting_funds, 'the owner row says it waits for Stripe funds');
  const dto = toEaserEarningDto(row);
  assert.equal(dto.payout.status_label, 'Pending');
  assert.equal(dto.payout.status_message, 'Your payout is ready and waiting to be sent.');
  // The words the Easer reads (rail is a field name the page maps, not text).
  assert.doesNotMatch(`${dto.payout.status_label} ${dto.payout.status_message}`, EASER_BANNED, 'the Easer is never shown Stripe, balance, bank, top-up or floor words');
  assert.ok(!('ownerPayoutLabel' in dto) && !JSON.stringify(dto).includes('Waiting for Stripe funds'), 'the owner label never reaches the Easer');

  // The lock is what used to make it "On Hold": a refused transfer kept it forever.
  const locked = deriveManualPayoutReadiness({ ...LUIS, financial_operation_key: 'connect-transfer-x' }, { owed: 35237 });
  assert.ok(locked.holdCodes.includes('financial_reconciliation_open'), 'a held lock is a hold');
  const unlocked = deriveManualPayoutReadiness(LUIS, { owed: 35237 });
  assert.deepEqual(unlocked.holdCodes, ['stripe_connect_path'], 'a released lock leaves only the Connect rail');

  // Without migration 141 the earning still loads; only the owner label is missing.
  const old = createFakeSupabase({ tables: { bookings: [LUIS], payout_ledger: [] }, missingColumns: { bookings: ['connect_transfer_waiting_since'] } });
  const oldFinance = await loadLedgerFirstFinanceRows(old, { assemblerId: 'e-luis' });
  assert.equal(oldFinance.rows.length, 1, 'a database without 141 still loads every earning');
  assert.equal(oldFinance.rows[0].ownerPayoutLabel, null);
  console.log('PASS the Easer sees Pending while pay waits for Stripe funds; the owner sees why');
}

// ── 2. The owner's Resume message ───────────────────────────────────────────
{
  const past = { ...LUIS, completed_at: iso(NOW - 72 * H) };
  const now = NOW;
  const SENT = 'It is sent to the Easer at the start of the next hour.';
  assert.equal(resumeTiming(past, { now }), SENT, 'no preview: the existing sentence');
  assert.equal(resumeTiming(past, { now, funding: { state: 'pending_charge' } }), SENT);
  assert.equal(resumeTiming(past, { now, funding: { state: 'covered', availableCents: 50000, dueCents: 35237 } }), SENT);
  const short = { state: 'short', availableCents: 2000, dueCents: 35237 };
  assert.equal(resumeTiming(past, { now, funding: { ...short, floorActive: true, topup: 'auto' } }),
    'Stripe has $20.00 of the $352.37. We move the rest from your bank automatically, and the Easer is paid when it arrives.');
  // Over a cap, or after a refused top-up, the planner waits for the owner.
  assert.equal(resumeTiming(past, { now, funding: { ...short, floorActive: true, topup: 'needs_ok' } }),
    'Stripe has $20.00 of the $352.37. Moving the rest from your bank needs your OK in Live Ops.');
  assert.equal(resumeTiming(past, { now, funding: { ...short, floorActive: true, topup: 'off' } }),
    'Stripe has $20.00 of the $352.37. Your Stripe deposits to the bank wait until it is covered, then the Easer is paid automatically.');
  assert.equal(resumeTiming(past, { now, funding: { ...short, floorActive: false, topup: 'off' } }),
    'Stripe has $20.00 of the $352.37. It cannot be sent until Stripe has the full amount. Live Ops shows it.');
  // No top-up is promised without the floor that keeps it in Stripe.
  assert.equal(resumeTiming(past, { now, funding: { ...short, floorActive: false, topup: 'auto', topupEnabled: true } }),
    'Stripe has $20.00 of the $352.37. It cannot be sent until Stripe has the full amount. Live Ops shows it.');
  // A balance below zero is shown as one.
  assert.equal(resumeTiming(past, { now, funding: { ...short, availableCents: -5000, floorActive: false } }),
    'Stripe has -$50.00 of the $352.37. It cannot be sent until Stripe has the full amount. Live Ops shows it.');
  assert.equal(resumeTiming(past, { now, funding: { state: 'unknown' } }),
    'Its sending time could not be checked. Live Ops shows it within the hour.');
  // The branches before it are unchanged: other holds, manual mode, the hold window.
  assert.match(resumeTiming(past, { now, otherHolds: ['A financial operation or reconciliation hold is still open.'], funding: short }), /^It stays on hold:/);
  assert.match(resumeTiming({ ...past, payout_mode_snapshot: 'manual' }, { now, funding: short }), /Record the payout/);
  assert.match(resumeTiming({ ...past, completed_at: iso(NOW - 2 * H) }, { now, funding: short }), /automatically after .* Central/);

  const route = read('api/owner/payout-pause.js');
  assert.match(route, /fundingFor: async \(booking\) =>[\s\S]{0,300}previewReleaseFunding\(sb,/, 'the route previews funding after a resume');
  assert.match(route, /payout_mode_snapshot !== 'stripe_connect'[\s\S]{0,120}return null/, 'a manual payout never calls Stripe');
  console.log('PASS the Resume message says whether Stripe has the money, and keeps the existing sentence');
}

// The preview says what the planner will really do: a top-up over a cap, or
// after an earlier one failed, needs the owner's OK; none without the floor.
{
  const past = { ...LUIS, completed_at: iso(NOW - 72 * H) };
  const now = NOW;
  // Stripe's own top-up list is read before a bank transfer is promised (G3).
  const stripeWith = (listed = [], listFails = null) => ({
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
    topups: { async list() { if (listFails) throw listFails; return { object: 'list', data: listed, has_more: false }; } },
    // The platform's bank, and no OK for it in Stripe (bankOff reads these:
    // a read that fails is "not known", never "not allowed").
    payouts: { async list() { return { data: [{ id: 'po_test', currency: 'usd', type: 'bank_account', destination: 'ba_test' }] }; } },
    paymentMethods: { async retrieve(id) { return { id, type: 'us_bank_account', customer: null }; } },
    setupIntents: { async list() { return { object: 'list', data: [], has_more: false }; } },
  });
  const stripe = stripeWith();
  const applied = { id: 'fl1', created_at: iso(NOW - H), status: 'applied', floor_cents: 37237 };
  // The owner allowed bank pulls (migration 146's row); bankOff: never allowed.
  const ACTIVE_BANK = { currency: 'usd', status: 'active', payment_method_id: 'ba_test', bank_account_id: 'ba_test', setup_intent_id: 'seti_test', mandate_id: 'mandate_test', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 30 * 24 * H) };
  const sbWith = (floorRows, funding = [], { bankOff = false } = {}) => createFakeSupabase({ tables: { platform_held_pay_floor: floorRows, easer_pay_funding: funding, platform_topup_funding_source: bankOff ? [] : [{ ...ACTIVE_BANK }] } });
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  const auto = await previewReleaseFunding(sbWith([applied]), stripe, LUIS, { now: NOW });
  assert.deepEqual([auto.state, auto.floorActive, auto.topup], ['short', true, 'auto']);
  const big = { ...LUIS, id: 'b-big', assembler_due: 250000, easer_bonus_cents: 0 };
  assert.equal((await previewReleaseFunding(sbWith([applied]), stripe, big, { now: NOW })).topup, 'needs_ok', 'over the per-transfer limit');
  const failedBefore = [{ id: 'x', booking_id: LUIS.id, seq: 1, status: 'failed', stripe_topup_id: 'tu_x', amount_cents: 33237, created_at: iso(NOW - 24 * H) }];
  // Failed, canceled or returned: only Try again now asks again, and the
  // Resume message says so (G8d: a route of its own, not "needs your OK").
  const MANUAL = 'We do not retry it automatically; press Try again now in Live Ops to ask Stripe again.';
  const failedPreview = await previewReleaseFunding(sbWith([applied], failedBefore), stripe, LUIS, { now: NOW });
  assert.deepEqual([failedPreview.topup, failedPreview.topupNext], ['try_again', `The last bank transfer moved no money. ${MANUAL}`], 'not retried automatically');
  assert.equal(resumeTiming(past, { now, funding: failedPreview }), `Stripe has $20.00 of the $352.37. The last bank transfer moved no money. ${MANUAL}`);
  for (const status of ['canceled', 'reversed']) {
    assert.equal((await previewReleaseFunding(sbWith([applied], [{ ...failedBefore[0], status }]), stripe, LUIS, { now: NOW })).topup, 'try_again', `${status}: waits for the owner's Try again now`);
  }
  // Whether the last one moved money is not known: never "moved no money".
  const unknownPreview = await previewReleaseFunding(sbWith([applied], [{ ...failedBefore[0], stripe_topup_id: null, failure_message: 'Stripe did not answer the request within 23 hours' }]), stripe, LUIS, { now: NOW });
  assert.equal(unknownPreview.topupNext, 'Whether the last bank transfer moved money is not known. We check Stripe for an earlier bank transfer for this booking before asking again; press Try again now in Live Ops.');
  // Stripe refused before moving anything: the planner asks again by itself,
  // at its retry time. Inside the window the preview says so, and when.
  const RETRY = 'Top-ups are temporarily unavailable for this account.';
  const refusedBefore = [{ ...failedBefore[0], status: 'refused', failure_message: RETRY, resolved_at: iso(NOW - H) }];
  const later = await previewReleaseFunding(sbWith([applied], refusedBefore), stripe, LUIS, { now: NOW });
  assert.deepEqual([later.topup, later.topupRetryAt], ['retry_later', '2026-12-20T14:30:00.000Z'], 'a refused top-up inside its window is asked again later, not now');
  assert.equal(later.topupNext, 'We ask Stripe again at 8:30 AM CT on Dec 20.');
  assert.equal(resumeTiming(past, { now, funding: later }),
    `Stripe has $20.00 of the $352.37. Stripe refused the last bank transfer. ${later.topupNext}`, 'the Resume message: refused, when we ask again');
  // Refused because Stripe needed the owner's OK for bank pulls (2026-12-21):
  // never on the clock. Not allowed yet: the fact and the one step, no time.
  const BANK = 'Your default usd bank account has not been verified. Please follow https://stripe.com/docs/connect/top-ups to verify your bank account before retrying.';
  const MANDATE = 'BankAccount ba_1ThYOJFofFuw3QLK6rlSuR7M must have an active mandate to be valid. Please associate a mandate with this BankAccount by passing mandate_data to SetupIntents. See https://docs.stripe.com/payments/ach-direct-debit/set-up-payment for more details.';
  for (const message of [BANK, MANDATE]) {
    const blocked = await previewReleaseFunding(sbWith([applied], [{ ...refusedBefore[0], failure_message: message }], { bankOff: true }), stripe, LUIS, { now: NOW });
    assert.equal(blocked.topup, 'bank', 'waits for Allow bank pulls');
    assert.equal(blocked.topupRetryAt, null, 'no time is promised');
    assert.match(blocked.topupNext, /^Stripe does not have your OK to pull money from your bank\. Press Allow bank pulls in Live Ops\./);
    assert.equal(resumeTiming(past, { now, funding: blocked }), `Stripe has $20.00 of the $352.37. ${blocked.topupNext}`);
    assert.doesNotMatch(blocked.topupNext, /ba_|pm_|http|mandate_data|SetupIntent|We ask Stripe again/);
    // Allowed since (the refused request named no bank): the next run asks.
    assert.equal((await previewReleaseFunding(sbWith([applied], [{ ...refusedBefore[0], failure_message: message }]), stripe, LUIS, { now: NOW })).topup, 'auto', 'once allowed, asked at the next run');
  }
  assert.doesNotMatch(resumeTiming(past, { now, funding: later }), /We move the rest from your bank automatically/);
  // An unknown refusal: no invented step, still the time.
  const unknownLater = await previewReleaseFunding(sbWith([applied], [{ ...refusedBefore[0], failure_message: 'Top-ups are not enabled for this account.' }]), stripe, LUIS, { now: NOW });
  assert.equal(resumeTiming(past, { now, funding: unknownLater }), 'Stripe has $20.00 of the $352.37. Stripe refused the last bank transfer. We ask Stripe again at 8:30 AM CT on Dec 20.');
  // Past its retry time: the next run asks, so it is automatic again.
  assert.equal((await previewReleaseFunding(sbWith([applied], [{ ...refusedBefore[0], resolved_at: iso(NOW - 30 * H) }]), stripe, LUIS, { now: NOW })).topup, 'auto');
  // The owner's retry of a failed one was refused: the latest row decides.
  assert.equal((await previewReleaseFunding(sbWith([applied], [...failedBefore, { ...refusedBefore[0], seq: 2 }]), stripe, LUIS, { now: NOW })).topup, 'retry_later');
  assert.equal((await previewReleaseFunding(sbWith([applied], [...refusedBefore, { ...failedBefore[0], seq: 2 }]), stripe, LUIS, { now: NOW })).topup, 'try_again');
  const week = [{ id: 'w', booking_id: 'other', seq: 1, status: 'used', amount_cents: 190000, created_at: iso(NOW - 24 * H) }];
  assert.equal((await previewReleaseFunding(sbWith([applied], week), stripe, LUIS, { now: NOW })).topup, 'needs_ok', 'over the weekly limit');
  const refused = await previewReleaseFunding(sbWith([applied, { id: 'fl2', created_at: iso(NOW - 0.5 * H), status: 'refused', floor_cents: 37237 }]), stripe, LUIS, { now: NOW });
  assert.deepEqual([refused.floorActive, refused.topup], [false, 'off'], 'no floor in Stripe: no top-up is promised');
  assert.equal(resumeTiming(past, { now, funding: refused }), 'Stripe has $20.00 of the $352.37. It cannot be sent until Stripe has the full amount. Live Ops shows it.');

  // G3. A bank transfer the owner added in Stripe that covers it: nothing is
  // promised and nothing else is asked.
  const dashboard = { id: 'tu_dash', object: 'topup', status: 'pending', amount: 40000, created: Math.floor((NOW - H) / 1000), metadata: {} };
  const covered = await previewReleaseFunding(sbWith([applied]), stripeWith([dashboard]), LUIS, { now: NOW });
  const COVERED_NEXT = 'Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest. Nothing else is asked. Luis is paid when the money on its way arrives.';
  assert.deepEqual([covered.topup, covered.topupNext], ['covered', COVERED_NEXT]);
  assert.equal(resumeTiming(past, { now, funding: covered }), `Stripe has $20.00 of the $352.37. ${COVERED_NEXT}`);
  assert.doesNotMatch(resumeTiming(past, { now, funding: covered }), /We move the rest|Try again now|We ask Stripe again/);
  // Too small to cover it: the usual promise.
  assert.equal((await previewReleaseFunding(sbWith([applied]), stripeWith([{ ...dashboard, amount: 1000 }]), LUIS, { now: NOW })).topup, 'auto');
  // A top-up Stripe already made for this booking that no row holds.
  const tagged = await previewReleaseFunding(sbWith([applied], failedBefore), stripeWith([{ ...dashboard, id: 'tu_tag', amount: 33237, metadata: { type: 'easer_pay_funding', bookingId: LUIS.id, seq: '2' } }]), LUIS, { now: NOW });
  assert.deepEqual([tagged.topup, tagged.topupNext], ['covered', 'Stripe already has a $332.37 bank transfer for this booking. It is recorded before anything new is asked.']);
  // Stripe's list could not be read: no time, no promise.
  const unchecked = await previewReleaseFunding(sbWith([applied], refusedBefore), stripeWith([], new Error('connection reset')), LUIS, { now: NOW });
  assert.deepEqual([unchecked.topup, unchecked.topupRetryAt], ['unchecked', null]);
  assert.equal(resumeTiming(past, { now, funding: unchecked }), 'Stripe has $20.00 of the $352.37. Stripe could not be checked just now. Live Ops shows what happens next within the hour.');
  assert.doesNotMatch(resumeTiming(past, { now, funding: unchecked }), /We ask Stripe again|We move the rest|\d:\d\d/);
  delete process.env.HELD_PAY_FLOOR_ENABLED;
  delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  // Every reader of the preview's routes knows the new one.
  const pause = read('api/_payout-pause.js');
  assert.match(pause, /funding\.topup === 'retry_later'\) return `\$\{has\} Stripe refused the last bank transfer\./, 'resumeTiming reads retry_later');
  assert.match(pause, /\['try_again', 'covered', 'unchecked', 'in_flight', 'held', 'not_ready', 'bank'\]\.includes\(funding\.topup\)/, 'and every route that carries its own sentence');
  console.log('PASS the Resume preview promises an automatic bank transfer only when one will be made');
}

// ── 3. Live Ops alerts name their bookings; counts are their rows ───────────
{
  const b = (over) => ({ ...LUIS, ...over });
  const waitingA = b({ id: 'w1', ref: 'AAE-W1', assembler_name: 'Ana', connect_transfer_waiting_since: iso(NOW - 3 * H) });
  const waitingOld = b({ id: 'w2', ref: 'AAE-W2', assembler_name: 'Ben', connect_transfer_waiting_since: iso(NOW - 80 * H) });
  const waitingTopup = b({ id: 'w3', ref: 'AAE-W3', assembler_name: 'Cy' });
  const needsOk = b({ id: 'w4', ref: 'AAE-W4', assembler_name: 'Di' });
  const topupRefused = b({ id: 'w5', ref: 'AAE-W5', assembler_name: 'Ed' });
  const pausedWaiting = b({ id: 'w6', ref: 'AAE-W6', payout_paused_at: iso(NOW - H) });
  const refused = b({ id: 'r1', ref: 'AAE-R1', assembler_name: 'Flo', connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'account_invalid' });
  const notReady = b({ id: 'r2', ref: 'AAE-R2', connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'Easer Stripe account not ready' });
  const paidAfter = b({ id: 'r3', ref: 'AAE-R3', connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: null });
  const reversedB = b({ id: 'v1', ref: 'AAE-V1', connect_transfer_waiting_since: null, payout_status: 'transferred', stripe_transfer_id: 'tr_v1' });
  const bookings = [waitingA, waitingOld, waitingTopup, needsOk, topupRefused, pausedWaiting, refused, notReady, paidAfter, reversedB];
  const funding = [
    { booking_id: 'w3', seq: 1, status: 'pending', amount_cents: 33237, expected_available_at: '2026-12-24T12:00:00Z' },
    { booking_id: 'w4', seq: 1, status: 'needs_owner_ok', amount_cents: 150000 },
    { booking_id: 'w5', seq: 1, status: 'refused', amount_cents: 33237, failure_message: 'Top-ups are not enabled on this account.' },
    { booking_id: 'v1', seq: 1, status: 'reversed', amount_cents: 33237, resolved_at: iso(NOW - 24 * H) },
  ];
  // The planner's coverage, read in production before any amount is offered
  // (coverageForPromises): Di's payout needs the full amount waiting for the OK.
  const okCoverage = { ok: true, failed: null, tagged: new Map(), onItsWay: new Map(), needs: new Map([['w4', { dueCents: 150000, needCents: 150000, fromAvailableCents: 0, fromOnItsWayCents: 0 }]]) };
  const alerts = buildEaserPayAlerts({
    now: NOW, bookings, funding, availableCents: 2000,
    transferReasons: new Map([['r1', 'The destination account is closed.']]),
    topupEnabled: true, floorActive: true, coverage: okCoverage,
  });
  for (const a of alerts) {
    assert.ok(a.ref && a.bookingId, `${a.type} names its booking`);
    assert.doesNotMatch(a.message, OWNER_BANNED, `${a.type} uses owner words, no codes or column names`);
  }
  const byType = t => alerts.filter(a => a.type === t);
  const waiting = byType('easer_payout_waiting_funds');
  assert.deepEqual(waiting.map(a => a.ref).sort(), ['AAE-W1', 'AAE-W2', 'AAE-W3'],
    'one waiting alert per waiting booking; paused or bank-transfer rows are named once elsewhere');
  assert.equal(waiting.find(a => a.ref === 'AAE-W1').message, "Ana's $352.37 for AAE-W1 is approved. Stripe has $20.00. Ana is paid when Stripe has the full amount.");
  assert.equal(waiting.find(a => a.ref === 'AAE-W1').severity, 'high');
  assert.equal(waiting.find(a => a.ref === 'AAE-W2').severity, 'critical', 'critical after 72 hours');
  assert.equal(waiting.find(a => a.ref === 'AAE-W3').message, "Cy's $352.37 for AAE-W3 is approved. Stripe has $20.00. $332.37 is on its way from your bank, expected Dec 24.");
  const ok = byType('easer_pay_topup_needs_ok');
  assert.equal(ok.length, 1);
  assert.equal(ok[0].message, 'Move $1500.00 from your bank to pay Di for AAE-W4?');
  assert.equal(ok[0].action, 'approve_easer_pay_topup');
  // Approve only where approveTopup would move the money.
  const needsOnly = (over, opts) => buildEaserPayAlerts({ now: NOW, bookings: [{ ...needsOk, ...over }], funding: [funding[1]], ...opts })[0];
  const flagOff = needsOnly({}, { topupEnabled: false, floorActive: true });
  assert.deepEqual([flagOff.action, flagOff.message], ['review_timeline',
    'Moving $1500.00 from your bank to pay Di for AAE-W4 needs your OK, and automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED), so nothing is moved.'],
    'transfers off (the rollback): no Approve button, and the alert says so');
  const floorDown = needsOnly({}, { topupEnabled: true, floorActive: false });
  assert.deepEqual([floorDown.action, floorDown.message], ['review_timeline',
    'Moving $1500.00 from your bank to pay Di for AAE-W4 needs your OK. The bank transfer waits until Stripe keeps Easer pay back from your bank deposits.']);
  const photoHeld = needsOnly({ evidence_requested_at: iso(NOW - H) }, { topupEnabled: true, floorActive: true });
  assert.deepEqual([photoHeld.action, photoHeld.message], ['review_timeline',
    'Moving $1500.00 from your bank to pay Di for AAE-W4 needs your OK once this hold ends: Completion photo requested.']);
  assert.equal(byType('easer_pay_topup_refused')[0].message, 'Stripe did not move $332.37 from your bank for AAE-W5: Top-ups are not enabled on this account. Ed is paid when Stripe has the full amount.');
  assert.equal(byType('easer_pay_topup_reversed')[0].message, 'Your bank returned the $332.37 moved for AAE-V1. Stripe will take it from your bank account.');
  const failed = byType('connect_transfer_failed');
  assert.deepEqual(failed.map(a => a.ref), ['AAE-R1'], 'only a real refusal: not the account-not-ready skip, not a later success');
  assert.equal(failed[0].message, "Stripe refused Flo's $352.37 for AAE-R1: The destination account is closed.");
  assert.equal(buildEaserPayAlerts({ now: NOW, bookings: [refused] })[0].message, "Stripe refused Flo's $352.37 for AAE-R1: account invalid.", 'a bare code becomes words');

  // The floor: one alert about several bookings is the sum of the rows it lists.
  const rowsA = b({ id: 'f1', ref: 'AAE-F1', connect_transfer_waiting_since: null, payout_paused_at: iso(NOW - H) });
  const rowsB = b({ id: 'f2', ref: 'AAE-F2', connect_transfer_waiting_since: null, assembler_due: 10000, easer_bonus_cents: 0 });
  const gone = b({ id: 'f3', ref: 'AAE-F3', connect_transfer_waiting_since: null, payout_status: 'transferred', stripe_transfer_id: 'tr_f3' });
  const floorRow = { status: 'computed_only', owed_booking_ids: ['f1', 'f2', 'f3'], base_cents: 2000, floor_cents: 47237 };
  const off = buildEaserPayAlerts({ now: NOW, bookings: [rowsA, rowsB, gone], floorComputed: floorRow, floorEnabled: false });
  assert.equal(off.length, 1);
  assert.equal(off[0].type, 'held_pay_floor_off');
  assert.deepEqual(off[0].rows.map(r => r.ref), ['AAE-F1', 'AAE-F2'], 'a payout already sent is not listed');
  assert.equal(off[0].rows.reduce((t, r) => t + r.dueCents, 0), 45237);
  assert.equal(off[0].message, "$452.37 of Easer pay can go to your bank in Stripe's next deposit.", 'the amount is the sum of the listed rows');
  assert.equal(off[0].ref, 'AAE-F1, AAE-F2');
  assert.equal(off[0].bookingId, 'f1');
  const refusedFloor = buildEaserPayAlerts({ now: NOW, bookings: [rowsA, rowsB], floorDecision: { ...floorRow, status: 'refused', floor_cents: 47237 }, floorEnabled: true });
  assert.equal(refusedFloor[0].type, 'held_pay_floor_unavailable');
  assert.equal(refusedFloor[0].severity, 'critical');
  assert.equal(refusedFloor[0].message, 'Stripe would not keep $452.37 of Easer pay out of your bank deposits. Set it once: Stripe Dashboard > Settings > Payouts > Minimum balance > $472.37.');
  const capped = buildEaserPayAlerts({ now: NOW, bookings: [rowsA, rowsB], floorDecision: { ...floorRow, status: 'capped' }, floorEnabled: true, floorMaxCents: 40000 });
  assert.equal(capped[0].type, 'held_pay_floor_capped');
  assert.equal(capped[0].message, 'Easer pay waiting in Stripe is $452.37, above the $400.00 limit. $52.37 can still go to your bank.');
  // Owed plus the base is over the limit, but the limit still covers what is owed.
  assert.equal(buildEaserPayAlerts({ now: NOW, bookings: [rowsA, rowsB], floorDecision: { ...floorRow, status: 'capped' }, floorEnabled: true, floorMaxCents: 46000 }).length, 0,
    'no "above the limit" alert for an amount below it');
  assert.equal(buildEaserPayAlerts({ now: NOW, bookings: [rowsA, rowsB], floorComputed: floorRow, floorEnabled: true }).length, 0, 'floor on: no "can go to your bank" alert');

  // The owner page knows the new action and the alert carries the booking.
  const ui = read('owner/index.html');
  assert.match(ui, /approve_easer_pay_topup:'Approve bank transfer'/, 'the new action is in actionLabels');
  assert.match(ui, /action === 'approve_easer_pay_topup'[\s\S]{0,700}\/api\/owner\/easer-pay-in-stripe[\s\S]{0,300}approve_topup/, 'the button posts the approval');
  console.log('PASS Live Ops alerts name their booking, and an aggregate alert is the sum of its rows');
}

// ── 3b. A waiting mark under another hold is not a wait ─────────────────────
// A payout marked waiting for funds and later held by something else (a
// dispute, a refund review, a reconciliation hold, an unready Easer account,
// or a Stripe refusal for another reason) is never announced as "approved,
// sent at the start of the next hour".
{
  const b = (over) => ({ ...LUIS, connect_transfer_waiting_since: iso(NOW - 30 * H), ...over });
  const held = [
    b({ id: 'h1', ref: 'AAE-H1', stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' }),
    b({ id: 'h2', ref: 'AAE-H2', payment_status: 'partially_refunded', payout_review_status: 'review_required' }),
    b({ id: 'h3', ref: 'AAE-H3', connect_transfer_last_error: 'Easer Stripe account not ready' }),
    b({ id: 'h5', ref: 'AAE-H5', financial_reconciliation_required_at: iso(NOW - H) }),
  ];
  const refusedLater = b({ id: 'h4', ref: 'AAE-H4', assembler_name: 'Gus', connect_transfer_revision: 3, connect_transfer_last_error: 'account_closed' });
  const alerts = buildEaserPayAlerts({ now: NOW, bookings: [...held, refusedLater], availableCents: 50000 });
  assert.deepEqual(alerts.filter(a => a.type === 'easer_payout_waiting_funds').map(a => a.ref), [],
    'no "is approved ... sent at the start of the next hour" for a payout something else holds');
  const failed = alerts.filter(a => a.type === 'connect_transfer_failed');
  assert.deepEqual(failed.map(a => a.ref), ['AAE-H4'], "Stripe's later refusal is shown, not hidden by the old waiting mark");
  assert.equal(failed[0].message, "Stripe refused Gus's $352.37 for AAE-H4: account closed.");

  assert.equal(fundingStatusForOwner(held[2], null, { availableCents: 50000 }), "Luis's Stripe account cannot receive transfers yet.");
  assert.equal(fundingStatusForOwner(refusedLater, null, { availableCents: 50000 }), 'Stripe refused the last transfer: account closed.');
  assert.equal(fundingStatusForOwner(held[0], null, { availableCents: 50000 }), null, 'a dispute speaks for itself, not as a wait for funds');
  // A balance below zero is shown as one.
  const negative = buildEaserPayAlerts({ now: NOW, bookings: [b({ id: 'n1', ref: 'AAE-N1', assembler_name: 'Ivy' })], availableCents: -5000 });
  assert.equal(negative[0].message, "Ivy's $352.37 for AAE-N1 is approved. Stripe has -$50.00. Ivy is paid when Stripe has the full amount.");
  assert.equal(fundingStatusForOwner({ ...LUIS, connect_transfer_waiting_since: '2026-12-19T15:00:00Z' }, null, { availableCents: -5000 }),
    'Waiting for Stripe funds: -$50.00 of $352.37 since Dec 19, 9:00 AM.');

  // The Payouts tab: an old waiting mark after another refusal is not "Waiting for Stripe funds".
  const sb = createFakeSupabase({ tables: { bookings: [refusedLater], payout_ledger: [] } });
  const finance = await loadLedgerFirstFinanceRows(sb, { assemblerId: 'e-luis' });
  assert.equal(finance.rows.find(r => r.bookingId === 'h4').ownerPayoutLabel, null);

  // The release cron clears the mark for those causes.
  const release = read('api/cron/release-payouts.js');
  assert.match(release, /patch\.connect_transfer_waiting_since = code === 'balance_insufficient'\s*\? \(b\.connect_transfer_waiting_since \|\| nowIso\)\s*: null;/,
    'a refusal for any other reason clears waiting');
  assert.match(release, /connect_transfer_last_error: CONNECT_NOT_READY_ERROR,[\s\S]{0,200}connect_transfer_waiting_since: null,/,
    'an unready Easer account clears waiting');
  console.log('PASS a waiting mark under another hold is never shown as approved and about to send');
}

// ── 3c. "Kept back for Easers" only when Stripe's minimum balance covers it ─
{
  const tables = () => ({ bookings: [LUIS], profiles: [], easer_pay_funding: [], platform_held_pay_floor: [] });
  const stripeAt = floor => ({
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 40000 }], pending: [] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: floor } } } }; } },
  });
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  assert.equal((await loadOwnerEaserPaySummary(createFakeSupabase({ tables: tables() }), stripeAt(37237), { now: NOW })).owed.keptBack, true);
  assert.equal((await loadOwnerEaserPaySummary(createFakeSupabase({ tables: tables() }), stripeAt(2000), { now: NOW })).owed.keptBack, false,
    'floor on but not yet written: owed, not kept back');
  process.env.HELD_PAY_FLOOR_ENABLED = 'false';
  assert.equal((await loadOwnerEaserPaySummary(createFakeSupabase({ tables: tables() }), stripeAt(37237), { now: NOW })).owed.keptBack, false,
    'floor off: owed, not kept back');
  delete process.env.HELD_PAY_FLOOR_ENABLED;
  console.log('PASS the Finance card says "kept back" only while the minimum balance covers it');
}

// ── 4. The loader reads, and fails visibly without migration 141 ────────────
{
  process.env.HELD_PAY_FLOOR_ENABLED = 'false';
  process.env.STRIPE_CONNECT_ENABLED = 'true';
  const tables = {
    bookings: [LUIS],
    easer_pay_funding: [],
    platform_held_pay_floor: [{ id: 'h1', created_at: iso(NOW - 0.5 * H), status: 'computed_only', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [LUIS.id] }],
    financial_event_audit: [],
  };
  const stripe = { balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [{ currency: 'usd', amount: 13004 }] }; } } };
  const loaded = await loadEaserPayAlerts(createFakeSupabase({ tables }), { now: NOW, stripe });
  assert.equal(loaded.ok, true, loaded.error);
  assert.deepEqual(loaded.alerts.map(a => a.type).sort(), ['easer_payout_waiting_funds', 'held_pay_floor_off']);
  const missing = await loadEaserPayAlerts(createFakeSupabase({ tables, missingColumns: { bookings: ['connect_transfer_waiting_since'] } }), { now: NOW, stripe });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'Migration 141 is not applied');
  process.env.STRIPE_CONNECT_ENABLED = 'false';
  const off = await loadEaserPayAlerts(createFakeSupabase({ tables }), { now: NOW, stripe });
  assert.deepEqual(off, { ok: true, enabled: false, alerts: [], waitingOnBank: [], error: null }, 'Connect off: nothing is read or shown');
  delete process.env.STRIPE_CONNECT_ENABLED;

  const api = read('api/owner/live-ops.js');
  assert.match(api, /if \(payAlerts\.ok\) alerts\.push\(\.\.\.payAlerts\.alerts\)/, 'the alerts join the one Needs you now list');
  assert.match(api, /Live Ops could not load Easer pay waiting in Stripe/, 'a failed read says so instead of showing zero');
  assert.match(api, /loadSelfDiagnosedFailures\(sb, .*\{ payoutAlertsShown: payAlerts\.ok && payAlerts\.enabled \}\);/, 'raw rows are hidden only when the named alerts loaded');
  delete process.env.HELD_PAY_FLOOR_ENABLED;
  console.log('PASS the alert loader reads its rows and says so when migration 141 is missing');
}

// ── 5. A waiting payout is not also a raw MONEY incident ────────────────────
{
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt', metadata: { definitive: true, code: 'balance_insufficient' } }), true);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt', metadata: { definitive: false } }), false, 'an ambiguous failure stays a raw incident');
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt', metadata: null }), false);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'easer_pay_topup_refused' }), true);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'refund_failed' }), false);
  const release = read('api/cron/release-payouts.js');
  assert.match(release, /eventType: 'transfer_waiting_funds'[\s\S]{0,300}status: 'deferred'/, 'waiting is audited as deferred, which Live Ops never reads as failed');
  console.log('PASS a waiting payout is a named alert, never also a raw MONEY row');
}

// ── 6. The booking line, the Finance card, the Payouts tab, the reserve ─────
{
  const line = fundingStatusForOwner({ ...LUIS, connect_transfer_waiting_since: '2026-12-19T15:00:00Z' }, null, { availableCents: 2000 });
  assert.equal(line, 'Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 9:00 AM.');
  const refusedLine = fundingStatusForOwner({ ...LUIS, connect_transfer_waiting_since: null, connect_transfer_last_error: 'account_invalid' }, null, {});
  assert.equal(refusedLine, 'Stripe refused the last transfer: account invalid.', 'no raw code reaches the owner');
  assert.equal(fundingStatusForOwner({ ...LUIS, connect_transfer_waiting_since: null, connect_transfer_last_error: 'Easer Stripe account not ready' }, null, {}),
    "Luis's Stripe account cannot receive transfers yet.");
  assert.equal(fundingStatusForOwner({ ...LUIS, payout_status: 'transferred', stripe_transfer_id: 'tr_x' }, null, {}), null);

  assert.equal(computeShortfallCents([{ dueCents: 35237, settlesAt: iso(NOW - H) }, { dueCents: 5000, settlesAt: iso(NOW + 5 * H) }], 2000, { now: NOW }), 33237,
    'only settled pay draws on the available balance');
  assert.equal(computeShortfallCents([], null), null, 'unknown balance, unknown shortfall');

  const summary = await loadOwnerEaserPaySummary(createFakeSupabase({
    tables: { bookings: [LUIS], profiles: [], easer_pay_funding: [], platform_held_pay_floor: [] },
  }), {
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: 2000 } } } }; } },
  }, { now: NOW });
  assert.equal(summary.ok, true, summary.errors.join('; '));
  assert.equal(summary.owed.count, summary.owed.rows.length, 'the count is the length of the list');
  assert.equal(summary.owed.owedCents, summary.owed.rows.reduce((t, r) => t + r.dueCents, 0), 'the amount is the sum of the list');
  assert.equal(summary.shortfallCents, 33237);
  assert.equal(summary.owed.rows[0].reasonLabel, 'Waiting for Stripe funds');
  assert.equal(summary.owed.rows[0].drawsOnAvailable, true);

  const ui = read('owner/index.html');
  assert.match(ui, /<h3>Easer pay kept in Stripe<\/h3>/, 'the Finance card exists');
  assert.match(ui, /figure\('owed', owed\.keptBack \? 'Kept back for Easers' : 'Easer pay owed'/, 'the owed amount opens its rows, and says "kept back" only when it is');
  assert.match(ui, /' counted', Number\(d\.shortfallCents\)/, 'the shortfall sub-line counts rows, settled or unknown');
  assert.equal(summary.owed.keptBack, false, 'floor off: nothing is kept back');
  assert.match(ui, /figure\('short', 'Short by'/, 'the shortfall opens its rows');
  assert.match(ui, /figure\('topups', 'Open bank transfers'/, 'open bank transfers open their rows');
  assert.match(ui, /filter\(function \(row\) \{ return row\.drawsOnAvailable; \}\)/, 'the shortfall rows are the server\'s set, not a browser filter of its own');
  assert.match(ui, /reserveParts\.manualPayouts = totals\.total_pending_manual == null/, 'the reserve uses manual-mode pending pay');
  assert.match(ui, /function easerPayToCoverCents\(\)[\s\S]{0,300}connectShortfall/, 'and only the Connect shortfall');
  assert.match(ui, /isConnectPending && job\.owner_label/, 'the Payouts tab shows the server label for a waiting payout');
  assert.match(ui, /\/api\/owner\/easer-pay-in-stripe\?bookingId=/, 'the booking panel shows the server line');
  const payouts = read('api/owner/payouts.js');
  assert.match(payouts, /if \(b\.payoutMode !== 'stripe_connect'\) e\.total_pending_manual \+= owed;/);
  assert.match(payouts, /owner_label: b\.ownerPayoutLabel \|\| null/);
  const ownerApi = read('api/owner/easer-pay-in-stripe.js');
  assert.match(ownerApi, /if \(!verifyOwner\(req\)\) return res\.status\(401\)/, 'owner only');
  assert.match(ownerApi, /\['approve_topup', 'retry_topup', 'allow_bank_pulls', 'verify_bank_pulls'\]\.includes\(action\)/);
  console.log('PASS booking line, Finance card, Payouts label and reserve come from the server');
}

// ── 7. The daily summary for Connect payouts ────────────────────────────────
{
  process.env.STRIPE_CONNECT_ENABLED = 'true';
  const stripe = {
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
  };
  const sb = createFakeSupabase({ tables: { bookings: [LUIS], profiles: [] } });
  assert.equal(await easerPayInStripeLine(sb, { stripe, now: NOW }), '1 Easer payout waits in Stripe ($352.37): AAE-JMVJPSQXFJ; Stripe is short $332.37.',
    'the count is openable: it names its bookings');
  const summary = read('api/cron/daily-summary.js');
  assert.ok(summary.indexOf('${easerPayInStripe ?') > summary.indexOf("</td></tr></table>` : ''}"),
    'the Stripe line stands on its own, not under the owed list it does not count');
  assert.match(summary, /owed\.some\(r => !r\.connect\) \? .*a manual payout only leaves when you record it/, 'the manual sentence only when a manual payout is owed');
  process.env.STRIPE_CONNECT_ENABLED = 'false';
  assert.equal(await easerPayInStripeLine(sb, { stripe, now: NOW }), null, 'Connect off: no line');
  delete process.env.STRIPE_CONNECT_ENABLED;
  console.log('PASS the daily summary states Connect pay waiting in Stripe and the shortfall');
}

// ── 8. No em dash in the new owner strings ──────────────────────────────────
{
  const mod = read('api/_easer-pay-in-stripe.js');
  const section = mod.slice(mod.indexOf('// ── 7. Owner summary and Live Ops alerts'));
  const strings = section.match(/`[^`]*`|'[^'\n]*'/g) || [];
  assert.ok(strings.length > 20);
  for (const s of strings) assert.ok(!s.includes('—'), `no em dash in ${s.slice(0, 60)}`);
  const pause = read('api/_payout-pause.js');
  const branch = pause.slice(pause.indexOf('function releaseNowTiming'), pause.indexOf('function noticeSentence'));
  assert.ok(branch.length > 100 && !branch.includes('—'));
  console.log('PASS no em dash in the new owner strings');
}

// ── 9. A bank transfer that moved no money: what the owner does next ───────
// AAE-JMVJPSQXFJ, 2026-12-20 00:30 UTC: Stripe refused the $332.37 top-up
// because the bank was not verified for adding funds; 2026-12-21 because it
// had no mandate. A refusal only the owner fixes waits for Allow bank pulls
// (one alert, one button, no time); any other refusal says when we ask again;
// a top-up that reached the bank waits for Try again now.
{
  const BANK = 'Your default usd bank account has not been verified. Please follow https://stripe.com/docs/connect/top-ups to verify your bank account before retrying.';
  const STEP = 'Press Allow bank pulls in Live Ops.';
  const MANUAL = 'We do not retry it automatically; press Try again now in Live Ops to ask Stripe again.';
  const AT = Date.parse('2026-12-20T00:30:07Z');
  const AFTER = Date.parse('2026-12-20T00:45:00Z');
  assert.equal(topupRefusalNextStep(BANK), STEP, 'the unverified-bank refusal maps to its step');
  assert.equal(topupRefusalNextStep('Top-ups are not enabled for this account.'), null, 'an unknown refusal gets no invented step');
  assert.equal(topupRefusalNextStep(null), null);
  // A reused-key refusal is never repeated by itself, and the owner checks Stripe first.
  const IDEM = 'Keys for idempotent requests can only be used with the same parameters they were first used with.';
  // What the planner reads, as loadEaserPayAlerts passes it: the coverage
  // (coverageForPromises) holds what each payout needs, which the next ask is for.
  const cov = (needs) => ({ ok: true, failed: null, tagged: new Map(), onItsWay: new Map(),
    needs: new Map(Object.entries(needs).map(([id, n]) => [id, { dueCents: n + 2000, needCents: n, fromAvailableCents: 2000, fromOnItsWayCents: 0 }])) });
  const LIVE = { topupEnabled: true, topupRetryHours: 24, floorActive: true, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0,
    coverage: cov({ wi: 33237, w5: 33237, w6: 33237, w7: 33237, w8: 33237, w9: 33237 }) };
  const CHECK = 'We check Stripe for an earlier bank transfer for this booking before asking again; press Try again now in Live Ops.';
  const idemAlert = buildEaserPayAlerts({ now: AFTER, bookings: [{ ...LUIS, id: 'wi', ref: 'AAE-WI', assembler_name: 'Jo' }],
    funding: [{ booking_id: 'wi', seq: 1, status: 'refused', amount_cents: 33237, failure_code: 'StripeIdempotencyError', failure_message: IDEM, resolved_at: iso(AT) }], ...LIVE });
  assert.equal(idemAlert[0].action, 'retry_easer_pay_topup');
  // G8c: a refused repeat of a key is an unknown outcome, never "did not move".
  assert.equal(idemAlert[0].message, `Stripe refused a repeat of the request to move $332.37 from your bank for AAE-WI, so whether the first one moved money is not known. ${CHECK} Jo is paid when Stripe has the full amount.`,
    'Try again now checks Stripe itself: the owner is not sent to look');
  assert.doesNotMatch(idemAlert[0].message, /Stripe did not move|Keys for idempotent/);

  const b = (over) => ({ ...LUIS, ...over });
  const row = (bookingId, status, over = {}) => ({ booking_id: bookingId, seq: 1, status, amount_cents: 33237, failure_message: null, created_at: iso(AT), updated_at: iso(AT), resolved_at: iso(AT), ...over });
  const ed = b({ id: 'w5', ref: 'AAE-W5', assembler_name: 'Ed' });
  const fay = b({ id: 'w6', ref: 'AAE-W6', assembler_name: 'Fay' });
  const gil = b({ id: 'w7', ref: 'AAE-W7', assembler_name: 'Gil' });
  const hal = b({ id: 'w8', ref: 'AAE-W8', assembler_name: 'Hal' });
  const disputed = b({ id: 'w9', ref: 'AAE-W9', assembler_name: 'Ida', stripe_dispute_id: 'dp_9', stripe_dispute_status: 'needs_response' });
  const funding = [
    row('w5', 'refused', { failure_message: BANK }),
    row('w6', 'failed', { stripe_topup_id: 'tu_w6', failure_message: 'The bank account is closed.' }),
    row('w7', 'canceled', { stripe_topup_id: 'tu_w7' }),
    row('w8', 'reversed', { stripe_topup_id: 'tu_w8' }),
    row('w9', 'refused', { failure_message: BANK }),
  ];
  const on = buildEaserPayAlerts({ now: AFTER, bookings: [ed, fay, gil, hal, disputed], funding, availableCents: 2000, ...LIVE });
  for (const a of on) assert.doesNotMatch(a.message, OWNER_BANNED, `${a.type} uses owner words`);
  const byRef = ref => on.filter(a => a.ref === ref);
  for (const ref of ['AAE-W5', 'AAE-W6', 'AAE-W7', 'AAE-W8', 'AAE-W9']) assert.equal(byRef(ref).length, 1, `${ref} is in Needs you now once`);

  const refused = byRef('AAE-W5')[0];
  assert.equal(refused.type, 'easer_pay_bank_pulls');
  assert.equal(refused.action, 'allow_bank_pulls');
  // G8b: a refusal we know shows its short cause; Stripe's text stays in the audit.
  const CAUSE = 'Stripe had not verified your bank for bank pulls';
  assert.equal(refused.message, 'Stripe has not verified your bank for bank pulls. This holds Ed\'s $352.37 for AAE-W5. Press Allow bank pulls.');
  assert.match(refused.consent, /^Allow Stripe to pull money from your bank account into your Stripe balance to pay Easers\? Up to \$1000\.00 a transfer and \$2000\.00 a week/);
  for (const a of on) assert.doesNotMatch(a.message, /Your default usd bank account|stripe\.com\/docs/, `${a.ref}: never Stripe's raw instruction`);
  const failed = byRef('AAE-W6')[0];
  assert.deepEqual([failed.type, failed.action], ['easer_pay_topup_failed', 'retry_easer_pay_topup']);
  assert.equal(failed.message, `Stripe did not move $332.37 from your bank for AAE-W6: The bank account is closed. ${MANUAL} Fay is paid when Stripe has the full amount.`);
  const canceled = byRef('AAE-W7')[0];
  assert.deepEqual([canceled.type, canceled.action], ['easer_pay_topup_canceled', 'retry_easer_pay_topup']);
  assert.equal(canceled.message, `The $332.37 transfer from your bank for AAE-W7 was canceled. ${MANUAL} Gil is paid when Stripe has the full amount.`);
  const reversed = byRef('AAE-W8')[0];
  assert.deepEqual([reversed.type, reversed.action], ['easer_pay_topup_reversed', 'retry_easer_pay_topup']);
  assert.equal(reversed.message, `Your bank returned the $332.37 moved for AAE-W8. Stripe will take it from your bank account. ${MANUAL} Hal is paid when Stripe has the full amount.`);
  const held = byRef('AAE-W9')[0];
  assert.equal(held.action, 'review_timeline', 'a payout another hold keeps is not offered Try again now');
  assert.doesNotMatch(held.message, /We ask Stripe again|Try again now/, 'and nothing is promised for it');
  // G8a: it names the hold, and drops the "paid when Stripe has" tail.
  assert.equal(held.message, `Stripe did not move $332.37 from your bank for AAE-W9: ${CAUSE}. Nothing is asked again while this hold lasts: Customer dispute open.`);

  // An unknown refusal: when we ask again, no invented step.
  const unknown = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [row('w5', 'refused', { failure_message: 'Top-ups are not enabled for this account.' })], ...LIVE });
  assert.equal(unknown[0].message, 'Stripe did not move $332.37 from your bank for AAE-W5: Top-ups are not enabled for this account. We ask Stripe again at 7:30 PM CT on Dec 20. Ed is paid when Stripe has the full amount.');
  // Past its time (that run did not ask): the next run is named, never a past one.
  const late = buildEaserPayAlerts({ now: Date.parse('2026-12-21T05:10:00Z'), bookings: [ed], funding: [row('w5', 'refused', { failure_message: 'Top-ups are not enabled for this account.' })], ...LIVE });
  assert.match(late[0].message, /We ask Stripe again at 11:30 PM CT on Dec 20\./);
  // Bank transfers off: nothing is promised and no button that would be refused.
  const off = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [row('w5', 'refused', { failure_message: BANK })] });
  assert.equal(off.length, 1);
  assert.equal(off[0].action, 'review_timeline');
  assert.equal(off[0].message, `Stripe did not move $332.37 from your bank for AAE-W5: ${CAUSE}. Ed is paid when Stripe has the full amount.`);

  // Stripe never answered (marked failed after 23 hours, no top-up id):
  // whether money moved is not known, and Try again now checks Stripe first.
  const unanswered = row('w6', 'failed', { stripe_topup_id: null, failure_message: 'Stripe did not answer the request within 23 hours' });
  const ghost = buildEaserPayAlerts({ now: AFTER, bookings: [fay], funding: [unanswered], ...LIVE })[0];
  assert.deepEqual([ghost.type, ghost.action], ['easer_pay_topup_failed', 'retry_easer_pay_topup']);
  assert.equal(ghost.message, `Stripe never answered the request to move $332.37 from your bank for AAE-W6, so whether money moved is not known. ${CHECK} Fay is paid when Stripe has the full amount.`);
  assert.doesNotMatch(ghost.message, /Stripe did not move/, 'never claims Stripe moved nothing');
  assert.equal(fundingStatusForOwner({ ...LUIS, connect_transfer_waiting_since: '2026-12-19T15:00:00Z' }, { ...unanswered, booking_id: LUIS.id }, { availableCents: 2000, now: AFTER, topupEnabled: true, retryHours: 24, floorActive: true, maxCents: 100000, weeklyMaxCents: 200000, weekCents: 0 }),
    `Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 9:00 AM. Stripe never answered the request to move $332.37 from your bank, so whether money moved is not known. ${CHECK}`);
  // Stripe said failed (it has the top-up): the existing words.
  assert.match(byRef('AAE-W6')[0].message, /^Stripe did not move \$332\.37 from your bank for AAE-W6: The bank account is closed\./);

  // The floor not active: no time, no button; the floor alert says why.
  const floorDown = buildEaserPayAlerts({ now: AFTER, bookings: [ed, fay], funding: [row('w5', 'refused', { failure_message: BANK }), unanswered], ...LIVE, floorActive: false });
  for (const a of floorDown) {
    assert.equal(a.action, 'review_timeline', `${a.ref}: no Try again now the server would refuse`);
    assert.doesNotMatch(a.message, /We ask Stripe again|Try again now|Verify the bank|Allow bank pulls/, `${a.ref}: nothing promised`);
    assert.match(a.message, / The bank transfer waits until Stripe keeps Easer pay back from your bank deposits\. /);
  }
  // Over a cap the retry comes back for the owner's OK; Stripe is not asked.
  const bigRow = row('w5', 'refused', { amount_cents: 150000, failure_message: 'Top-ups are not enabled for this account.' });
  const capped = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [bigRow], ...LIVE, coverage: cov({ w5: 150000 }) })[0];
  assert.equal(capped.message, 'Stripe did not move $1500.00 from your bank for AAE-W5: Top-ups are not enabled for this account. $1500.00 is over the bank-transfer limit, so at 7:30 PM CT on Dec 20 it comes back to Live Ops for your OK. Ed is paid when Stripe has the full amount.');
  assert.doesNotMatch(capped.message, /We ask Stripe again/);
  const weekly = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [row('w5', 'refused', { failure_message: 'Top-ups are not enabled for this account.' })], ...LIVE, topupWeekCents: 190000 })[0];
  assert.match(weekly.message, /\$332\.37 is over the bank-transfer limit, so at 7:30 PM CT on Dec 20 it comes back to Live Ops for your OK\./, 'the rolling 7-day cap too');
  const cappedOwner = buildEaserPayAlerts({ now: AFTER, bookings: [gil], funding: [row('w7', 'canceled', { stripe_topup_id: 'tu_w7', amount_cents: 150000 })], ...LIVE, coverage: cov({ w7: 150000 }) })[0];
  assert.equal(cappedOwner.message, `The $1500.00 transfer from your bank for AAE-W7 was canceled. ${MANUAL} $1500.00 is over the bank-transfer limit, so it comes back for your OK before Stripe is asked. Gil is paid when Stripe has the full amount.`);
  // The 7-day total unknown: no time is promised.
  const unread = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [row('w5', 'refused', { failure_message: 'Top-ups are not enabled for this account.' })], ...LIVE, topupWeekCents: null })[0];
  assert.doesNotMatch(unread.message, /We ask Stripe again|comes back/);
  // A completion-photo hold: no button, nothing promised (the planner skips it).
  const photo = buildEaserPayAlerts({ now: AFTER, bookings: [{ ...ed, evidence_requested_at: iso(AT) }], funding: [row('w5', 'refused', { failure_message: BANK })], ...LIVE })[0];
  assert.equal(photo.action, 'review_timeline');
  assert.doesNotMatch(photo.message, /We ask Stripe again|Try again now/);
  assert.equal(photo.message, `Stripe did not move $332.37 from your bank for AAE-W5: ${CAUSE}. Nothing is asked again while this hold lasts: Completion photo requested.`);

  // The booking line says the same thing.
  const waitingLuis = { ...LUIS, connect_transfer_waiting_since: '2026-12-19T15:00:00Z' };
  const ctx = { availableCents: 2000, now: AFTER, topupEnabled: true, retryHours: 24, floorActive: true, maxCents: 100000, weeklyMaxCents: 200000, weekCents: 0, coverage: cov({ [LUIS.id]: 33237 }) };
  const head = 'Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 9:00 AM.';
  assert.equal(fundingStatusForOwner(waitingLuis, row(LUIS.id, 'refused', { failure_message: BANK }), ctx),
    `${head} Stripe did not move $332.37 from your bank. Stripe has not verified your bank for bank pulls. ${STEP}`);
  assert.equal(fundingStatusForOwner(waitingLuis, row(LUIS.id, 'failed', { stripe_topup_id: 'tu_l', failure_message: 'The bank account is closed.' }), ctx),
    `${head} Stripe did not move $332.37 from your bank: The bank account is closed. ${MANUAL}`);
  assert.equal(fundingStatusForOwner(waitingLuis, row(LUIS.id, 'canceled', { stripe_topup_id: 'tu_l' }), ctx), `${head} The $332.37 transfer from your bank was canceled. ${MANUAL}`);
  assert.equal(fundingStatusForOwner(waitingLuis, row(LUIS.id, 'reversed', { stripe_topup_id: 'tu_l' }), ctx), `${head} Your bank returned the $332.37. ${MANUAL}`);
  assert.equal(fundingStatusForOwner(waitingLuis, row(LUIS.id, 'failed', { stripe_topup_id: 'tu_l', failure_message: 'The bank account is closed.' }), { availableCents: 2000 }),
    `${head} Stripe did not move $332.37 from your bank: The bank account is closed.`, 'bank transfers off: no promise, one period');
  assert.equal(fundingStatusForOwner({ ...waitingLuis, payout_paused_at: iso(AT) }, row(LUIS.id, 'refused', { failure_message: BANK }), ctx),
    `Stripe did not move $332.37 from your bank: ${CAUSE}. Nothing is asked again while this hold lasts: Paused by you.`, 'a paused payout is not asked again, so nothing is promised, and the hold is named');

  // The loader reads every status, so the latest row is the latest.
  process.env.STRIPE_CONNECT_ENABLED = 'true';
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  const tables = {
    bookings: [LUIS],
    easer_pay_funding: [
      { id: 'e1', booking_id: LUIS.id, seq: 1, status: 'refused', amount_cents: 33237, failure_message: BANK, created_at: iso(NOW - 48 * H), updated_at: iso(NOW - 48 * H), resolved_at: iso(NOW - 48 * H) },
      { id: 'e2', booking_id: LUIS.id, seq: 2, status: 'canceled', amount_cents: 33237, stripe_topup_id: 'tu_e2', created_at: iso(NOW - 2 * H), updated_at: iso(NOW - H), resolved_at: iso(NOW - H) },
    ],
    platform_held_pay_floor: [{ id: 'fl-on', created_at: new Date(Date.now() - 0.5 * H).toISOString(), status: 'applied', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [] }],
    financial_event_audit: [],
    // The owner allowed bank pulls since the old refusal (migration 146's row).
    platform_topup_funding_source: [{ currency: 'usd', status: 'active', payment_method_id: 'ba_test', bank_account_id: 'ba_test', setup_intent_id: 'seti_test', mandate_id: 'mandate_test', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 24 * H) }],
  };
  const stripe = {
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
    topups: { async list() { return { object: 'list', data: [], has_more: false }; } },
  };
  const loaded = await loadEaserPayAlerts(createFakeSupabase({ tables }), { now: NOW, stripe });
  assert.equal(loaded.ok, true, loaded.error);
  assert.deepEqual(loaded.alerts.map(a => [a.type, a.action]), [['easer_pay_topup_canceled', 'retry_easer_pay_topup']],
    'the canceled seq 2 decides, not the older refusal; and the payout is named once');
  const line = await loadBookingFundingLine(createFakeSupabase({ tables: { ...tables, easer_pay_funding: [{ ...tables.easer_pay_funding[0], resolved_at: new Date().toISOString() }] } }), stripe, LUIS.id);
  assert.equal(line.ok, true, line.error);
  assert.match(line.line, /We ask Stripe again at \d{1,2}:30 (AM|PM) CT on [A-Z][a-z]{2} \d{1,2}\.$/, 'the booking panel line names the next ask');
  // The floor not active: the loaders read it, and nothing is promised.
  const floorOff = { ...tables, platform_held_pay_floor: [{ ...tables.platform_held_pay_floor[0], status: 'refused' }] };
  const offLoaded = await loadEaserPayAlerts(createFakeSupabase({ tables: floorOff }), { now: NOW, stripe });
  assert.deepEqual(offLoaded.alerts.map(a => [a.type, a.action]), [['easer_pay_topup_canceled', 'review_timeline']], 'no button the server would refuse');
  assert.match(offLoaded.alerts[0].message, /The bank transfer waits until Stripe keeps Easer pay back from your bank deposits\./);
  const offLine = await loadBookingFundingLine(createFakeSupabase({ tables: { ...floorOff, easer_pay_funding: [{ ...tables.easer_pay_funding[0], resolved_at: new Date().toISOString() }] } }), stripe, LUIS.id);
  assert.doesNotMatch(offLine.line, /We ask Stripe again|Try again now/);
  assert.match(offLine.line, /The bank transfer waits until Stripe keeps Easer pay back from your bank deposits\.$/);
  delete process.env.STRIPE_CONNECT_ENABLED;
  delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  delete process.env.HELD_PAY_FLOOR_ENABLED;

  // The owner page: the button and what it posts.
  const ui = read('owner/index.html');
  assert.match(ui, /retry_easer_pay_topup:'Try again now'/, 'the action is in actionLabels, so the button renders');
  const handler = ui.slice(ui.indexOf("if (action === 'retry_easer_pay_topup')"));
  assert.ok(handler.length > 0 && ui.includes("if (action === 'retry_easer_pay_topup')"), 'the handler exists');
  const body = handler.slice(0, handler.indexOf('return;\n    }') + 1);
  assert.match(body, /fetch\('\/api\/owner\/easer-pay-in-stripe', \{\s*method: 'POST'/);
  assert.match(body, /body: JSON\.stringify\(\{ action: 'retry_topup', bookingId: bookingId \}\)/, 'it posts retry_topup with the booking');
  const NEUTRAL = 'No answer from the server. Live Ops below shows whether a bank transfer started.';
  assert.ok(body.includes(`toast(retryBody.error || '${NEUTRAL}', 'error')`), 'a refusal shows the server\'s reason; no body claims no outcome');
  assert.ok(body.includes(`} catch (e) {\n        toast('${NEUTRAL}', 'error');`), 'a lost answer claims no outcome');
  const approveHandler = ui.slice(ui.indexOf("if (action === 'approve_easer_pay_topup')"));
  const approveBody = approveHandler.slice(0, approveHandler.indexOf('return;\n    }') + 1);
  assert.ok(approveBody.includes(`toast(topupBody.error || '${NEUTRAL}', 'error')`), 'Approve: the same outcome-neutral fallback');
  assert.ok(approveBody.includes(`} catch (e) {\n        toast('${NEUTRAL}', 'error');`), 'Approve: a lost answer claims no outcome');
  for (const h of [body, approveBody]) assert.doesNotMatch(h, /Nothing was moved/, 'the page never claims nothing moved; only the server can say');
  assert.match(body, /toast\(retryBody\.message \|\| /, 'a success shows the server\'s sentence');
  assert.match(body, /loadLiveOps\(\);/, 'and Live Ops refreshes');
  console.log('PASS a bank transfer that moved no money says what the owner does next, and Try again now posts it');
}

// ── 10. One sentence per state, and Stripe's list read before a promise ────
{
  const AT = Date.parse('2026-12-20T00:30:07Z');
  const AFTER = Date.parse('2026-12-20T00:45:00Z');
  // The planner's coverage, read before an amount is offered (coverageForPromises).
  const needOf = (needs) => ({ ok: true, failed: null, tagged: new Map(), onItsWay: new Map(),
    needs: new Map(Object.entries(needs).map(([id, n]) => [id, { dueCents: n + 2000, needCents: n, fromAvailableCents: 2000, fromOnItsWayCents: 0 }])) });
  const LIVE = { topupEnabled: true, topupRetryHours: 24, floorActive: true, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0, coverage: needOf({ w4: 150000, nr: 150000 }) };
  const ctx = { availableCents: 2000, now: AFTER, topupEnabled: true, retryHours: 24, floorActive: true, maxCents: 100000, weeklyMaxCents: 200000, weekCents: 0, coverage: needOf({ w4: 150000, nr: 150000 }) };
  const row = (bookingId, status, over = {}) => ({ booking_id: bookingId, seq: 1, status, amount_cents: 33237, failure_message: null, created_at: iso(AT), updated_at: iso(AT), resolved_at: iso(AT), ...over });
  const ed = { ...LUIS, id: 'w5', ref: 'AAE-W5', assembler_name: 'Ed' };
  const di = { ...LUIS, id: 'w4', ref: 'AAE-W4', assembler_name: 'Di' };
  const head = 'Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 7:00 AM.';

  // G4. Right after a Try again that Stripe did not answer: never "on its way".
  const asked = row('w5', 'requested', { stripe_topup_id: null, resolved_at: null, created_at: iso(AFTER), approved_at: iso(AFTER), approved_by: 'owner' });
  const ASKED = 'Stripe has not answered the request to move $332.37 from your bank yet. We send the same request again at 7:30 PM CT on Dec 19; nothing new is asked.';
  const askedAlert = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [asked], availableCents: 2000, ...LIVE });
  assert.equal(askedAlert.length, 1);
  assert.equal(askedAlert[0].message, `Ed's $352.37 for AAE-W5 is approved. Stripe has $20.00. ${ASKED}`);
  assert.equal(fundingStatusForOwner(ed, asked, ctx), `${head} ${ASKED}`, 'the booking line says the same');
  for (const said of [askedAlert[0].message, fundingStatusForOwner(ed, asked, ctx)]) assert.doesNotMatch(said, /on its way/);
  // Only a row Stripe answered is on its way.
  assert.equal(fundingStatusForOwner(ed, { ...asked, stripe_topup_id: 'tu_1', status: 'pending', expected_available_at: '2026-12-24T12:00:00Z' }, ctx), `${head} $332.37 is on its way from your bank, expected Dec 24.`);
  // Bank transfers off since: it is not sent again; Stripe's list decides.
  assert.equal(fundingStatusForOwner(ed, asked, { availableCents: 2000, now: AFTER }), `${head} Stripe has not answered the request to move $332.37 from your bank yet. Nothing new is asked until Stripe's own list is checked for it.`);

  // G3. Stripe already has, or is receiving, enough: no time, no button.
  // readTopupCoverage's shape: each payout's need, and which money covers it
  // (the FIFO allocation of the balance and the money on its way).
  const covered = { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 };
  const covers = { ok: true, needs: new Map([['w5', covered], ['w4', covered]]), availableCents: 2000, onItsWayCents: 40000, tagged: new Map(), failed: null };
  const COVERS = 'Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest. Nothing else is asked.';
  const refusedEd = row('w5', 'refused', { failure_message: 'Top-ups are not enabled for this account.' });
  // 2026-12-21 (COVERED-PAYOUT-NOT-AN-ALARM): money on its way covers it, so
  // nothing waits on the owner: listed under Waiting on the bank, never an
  // alert, and the refusal is history, never the lead.
  const coveredView = buildEaserPayLiveOps({ now: AFTER, bookings: [ed], funding: [refusedEd], ...LIVE, coverage: covers });
  assert.deepEqual(coveredView.alerts, []);
  assert.deepEqual(coveredView.waitingOnBank.map(w => [w.ref, w.action, w.message]), [['AAE-W5', 'review_timeline',
    "Ed's $352.37 for AAE-W5 is approved. Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest. Ed is paid when the money on its way arrives."]]);
  assert.equal(fundingStatusForOwner(ed, refusedEd, { ...ctx, coverage: covers }), `${head} ${COVERS}`, 'the booking line leads with what covers it too');
  const okRow = row('w4', 'needs_owner_ok', { amount_cents: 150000, resolved_at: null });
  const coveredOk = buildEaserPayLiveOps({ now: AFTER, bookings: [di], funding: [okRow], ...LIVE, coverage: covers });
  assert.deepEqual(coveredOk.alerts, [], 'no question for the owner while money on its way pays it');
  assert.deepEqual(coveredOk.waitingOnBank.map(w => w.ref), ['AAE-W4']);
  assert.equal(fundingStatusForOwner(di, okRow, { ...ctx, coverage: covers }), `${head} Moving $1500.00 from your bank to pay Di is not needed now. ${COVERS}`);
  // A top-up Stripe made for this booking that no row holds.
  const tagged = { ...covers, tagged: new Map([['w5', { id: 'tu_t', amount: 33237 }]]) };
  assert.match(buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [refusedEd], ...LIVE, coverage: { ...tagged, needs: new Map() } })[0].message, /^Stripe did not move \$332\.37 from your bank for AAE-W5: Top-ups are not enabled for this account\. Stripe already has a \$332\.37 bank transfer for this booking\. It is recorded before anything new is asked\./);
  // Stripe's list could not be read: no time is promised.
  const unread = { ok: false, failed: 'stripe', error: 'connection reset' };
  const uncheckedAlert = buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [refusedEd], ...LIVE, coverage: unread })[0];
  assert.deepEqual([uncheckedAlert.action, uncheckedAlert.message], ['review_timeline', 'Stripe did not move $332.37 from your bank for AAE-W5: Top-ups are not enabled for this account. Stripe could not be checked just now. Ed is paid when Stripe has the full amount.']);
  assert.doesNotMatch(uncheckedAlert.message, /We ask Stripe again|Try again now/);
  // Not enough on its way: the usual promise.
  const short = { ...covers, needs: new Map([['w5', { dueCents: 35237, needCents: 33237, fromAvailableCents: 2000, fromOnItsWayCents: 0 }]]), onItsWayCents: 0 };
  assert.match(buildEaserPayAlerts({ now: AFTER, bookings: [ed], funding: [refusedEd], ...LIVE, coverage: short })[0].message, /We ask Stripe again at 7:30 PM CT on Dec 20\./);

  // G8d. The needs-your-OK sentence is one function for the alert and the line.
  const notReady = { ...di, id: 'nr', ref: 'AAE-NR', connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'Easer Stripe account not ready' };
  const nrOk = row('nr', 'needs_owner_ok', { amount_cents: 150000, resolved_at: null });
  const nrAlert = buildEaserPayAlerts({ now: AFTER, bookings: [notReady], funding: [nrOk], ...LIVE })[0];
  const WAITS = "Di's payout waits until their payout account is ready. Until then, money in Stripe pays other waiting payouts first.";
  assert.deepEqual([nrAlert.action, nrAlert.message], ['approve_easer_pay_topup', `Move $1500.00 from your bank to pay Di for AAE-NR? ${WAITS}`]);
  assert.equal(fundingStatusForOwner(notReady, nrOk, ctx), `Di's Stripe account cannot receive transfers yet. Moving $1500.00 from your bank to pay Di needs your OK: press Approve bank transfer in Live Ops. ${WAITS}`);
  const nrFailed = row('nr', 'failed', { stripe_topup_id: 'tu_nr', failure_message: 'The bank declined.' });
  const nrRetry = buildEaserPayAlerts({ now: AFTER, bookings: [notReady], funding: [nrFailed], ...LIVE })[0];
  assert.deepEqual([nrRetry.action, nrRetry.message], ['retry_easer_pay_topup', `Stripe did not move $332.37 from your bank for AAE-NR: The bank declined. Nothing is asked again by itself while Di's Stripe account is not ready. Try again now in Live Ops asks Stripe. ${WAITS}`]);
  const disputed = { ...di, stripe_dispute_id: 'dp_4', stripe_dispute_status: 'needs_response' };
  const HELD = 'needs your OK once this hold ends: Customer dispute open.';
  assert.ok(buildEaserPayAlerts({ now: AFTER, bookings: [disputed], funding: [okRow], ...LIVE })[0].message.endsWith(`AAE-W4 ${HELD}`));
  assert.equal(fundingStatusForOwner(disputed, okRow, ctx), `Moving $1500.00 from your bank to pay Di ${HELD}`);

  // G2. The photo rule's own verdict: a supplied photo is no hold; a failed check holds and says so.
  const photoDi = { ...di, evidence_requested_at: iso(AT - 10 * H), job_started_at: iso(AT - 20 * H) };
  const failedCheck = new Map([['w4', { held: true, reason: 'evidence_lookup_failed', error: new Error('connection reset') }]]);
  assert.equal(buildEaserPayAlerts({ now: AFTER, bookings: [photoDi], funding: [okRow], ...LIVE, evidence: failedCheck })[0].message,
    'Moving $1500.00 from your bank to pay Di for AAE-W4 needs your OK once this hold ends: Completion photos could not be checked.');
  const suppliedPhoto = new Map([['w4', { held: false, reason: null, error: null }]]);
  assert.equal(buildEaserPayAlerts({ now: AFTER, bookings: [photoDi], funding: [okRow], ...LIVE, evidence: suppliedPhoto })[0].action, 'approve_easer_pay_topup', 'the requested photo is on file: Approve is offered');
  assert.equal(buildEaserPayAlerts({ now: AFTER, bookings: [photoDi], funding: [okRow], ...LIVE })[0].action, 'review_timeline', 'no verdict: the request holds');

  // The loaders read Stripe's list once, and only when a promise is about to be made.
  process.env.STRIPE_CONNECT_ENABLED = 'true';
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  const second = { ...LUIS, id: 'b-two', ref: 'AAE-TWO', assembler_name: 'Ana', connect_transfer_waiting_since: iso(NOW - H) };
  const tables = (funding) => ({
    bookings: [LUIS, second],
    easer_pay_funding: funding,
    platform_held_pay_floor: [{ id: 'fl-on', created_at: new Date(Date.now() - 0.5 * H).toISOString(), status: 'applied', floor_cents: 72474, base_cents: 2000, owed_cents: 70474, owed_booking_ids: [] }],
    financial_event_audit: [],
    platform_topup_funding_source: [{ currency: 'usd', status: 'active', payment_method_id: 'ba_test', bank_account_id: 'ba_test', mandate_id: 'mandate_test', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 24 * H) }],
  });
  const canceled = (bookingId) => ({ id: `c-${bookingId}`, booking_id: bookingId, seq: 1, status: 'canceled', amount_cents: 33237, stripe_topup_id: `tu_c_${bookingId}`, created_at: iso(NOW - 2 * H), updated_at: iso(NOW - H), resolved_at: iso(NOW - H) });
  const stripeListing = (listed, fails = null) => {
    const s = {
      lists: 0,
      balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
      topups: { async list() { s.lists++; if (fails) throw fails; return { object: 'list', data: listed, has_more: false }; } },
    };
    return s;
  };
  const dash = { id: 'tu_dash', object: 'topup', status: 'pending', amount: 80000, created: Math.floor((NOW - H) / 1000), metadata: {} };
  const s1 = stripeListing([dash]);
  const loaded = await loadEaserPayAlerts(createFakeSupabase({ tables: tables([canceled(LUIS.id), canceled(second.id)]) }), { now: NOW, stripe: s1 });
  assert.equal(loaded.ok, true, loaded.error);
  assert.equal(s1.lists, 1, 'one read of Stripe\'s list for every alert in the request');
  // Covered by money on its way: Waiting on the bank, not Needs you now (2026-12-21).
  assert.deepEqual(loaded.alerts, [], 'covered: nothing waits on the owner');
  assert.deepEqual(loaded.waitingOnBank.map(a => [a.ref, a.action]), [[LUIS.ref, 'review_timeline'], ['AAE-TWO', 'review_timeline']], 'covered: no button but Open booking');
  // $800.00 on its way and $20.00 in Stripe, allocated in release order (oldest completion first).
  const loadedSaid = Object.fromEntries(loaded.waitingOnBank.map(a => [a.ref, a.message]));
  assert.match(loadedSaid[LUIS.ref], /Stripe has \$20\.00 of it, and \$332\.37 on its way from your bank covers the rest\. Luis is paid when the money on its way arrives\.$/);
  assert.match(loadedSaid['AAE-TWO'], /\$352\.37 on its way to Stripe from your bank covers this\. Ana is paid when the money on its way arrives\.$/);
  const s2 = stripeListing([], new Error('connection reset'));
  const unreadLoaded = await loadEaserPayAlerts(createFakeSupabase({ tables: tables([canceled(LUIS.id)]) }), { now: NOW, stripe: s2 });
  assert.equal(unreadLoaded.alerts[0].action, 'review_timeline');
  assert.match(unreadLoaded.alerts[0].message, /Stripe could not be checked just now\./);
  const s3 = stripeListing([dash]);
  const line = await loadBookingFundingLine(createFakeSupabase({ tables: tables([canceled(LUIS.id)]) }), s3, LUIS.id);
  assert.equal(s3.lists, 1);
  assert.match(line.line, /Stripe has \$20\.00 of it, and \$332\.37 on its way from your bank covers the rest\. Nothing else is asked\.$/);
  // A transfer on its way and a payout with none: Live Ops reads Stripe's
  // list once, since whether money on its way covers a waiting payout decides
  // whether it is an alert at all (2026-12-21: a covered payout read as high,
  // then critical after 72 hours, while the bank's money was on its way).
  const s4 = stripeListing([dash]);
  const onItsWay = await loadEaserPayAlerts(createFakeSupabase({ tables: tables([{ ...canceled(LUIS.id), status: 'pending', resolved_at: null }]) }), { now: NOW, stripe: s4 });
  assert.equal(s4.lists, 1);
  assert.deepEqual([onItsWay.alerts, onItsWay.waitingOnBank.map(w => w.ref)], [[], [LUIS.ref, 'AAE-TWO']]);
  // The booking line promises nothing for a transfer on its way: not read there.
  const s5 = stripeListing([dash]);
  await loadBookingFundingLine(createFakeSupabase({ tables: tables([{ ...canceled(LUIS.id), status: 'pending', resolved_at: null }]) }), s5, LUIS.id);
  assert.equal(s5.lists, 0);
  // Nothing waiting and nothing promised: not read.
  const s6 = stripeListing([dash]);
  const paidTables = tables([]);
  paidTables.bookings = paidTables.bookings.map(b => ({ ...b, connect_transfer_waiting_since: null, payout_status: 'transferred', stripe_transfer_id: `tr_${b.id}` }));
  await loadEaserPayAlerts(createFakeSupabase({ tables: paidTables }), { now: NOW, stripe: s6 });
  assert.equal(s6.lists, 0);
  delete process.env.STRIPE_CONNECT_ENABLED;
  delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  delete process.env.HELD_PAY_FLOOR_ENABLED;

  // The Finance card: a failed photo check is named as one.
  const photoLuis = { ...LUIS, evidence_requested_at: iso(NOW - 10 * H), job_started_at: iso(NOW - 80 * H) };
  const counts = { booking_required_completion_photo_counts: ({ p_booking_ids }) => ({ data: p_booking_ids.map(id => ({ booking_id: id, required_photo_count: 1 })), error: null }) };
  const card = (extra) => loadOwnerEaserPaySummary(createFakeSupabase({
    tables: { bookings: [photoLuis], profiles: [], easer_pay_funding: [], platform_held_pay_floor: [], booking_evidence: [], ...(extra.tables || {}) },
    rpc: counts, failOn: extra.failOn || {},
  }), {
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: 2000 }], pending: [] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: 2000 } } } }; } },
  }, { now: NOW });
  assert.equal((await card({})).owed.rows[0].reasonLabel, 'Completion photo requested');
  assert.equal((await card({ failOn: { booking_evidence: { select: { message: 'connection reset' } } } })).owed.rows[0].reasonLabel, 'Completion photos could not be checked');
  const onFile = [{ id: 'ev1', booking_id: LUIS.id, evidence_type: 'completion_photo', uploaded_by: LUIS.assembler_id, uploaded_on_behalf_of: null, created_at: iso(NOW - 5 * H) }];
  assert.equal((await card({ tables: { booking_evidence: onFile } })).owed.rows[0].reasonLabel, 'Waiting for Stripe funds', 'the requested photo is on file: money is what it waits for');
  console.log('PASS one sentence per state for the alert and the line; Stripe\'s list is read once before a promise; the photo rule\'s verdict is named');
}

console.log('\nEaser pay copy tests passed.');

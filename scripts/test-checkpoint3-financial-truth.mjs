import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateEaserAppointmentGate } from '../api/booking/_appointment-gates.js';
import { isCurrentCompletionEvidence } from '../api/booking/_completion-evidence.js';
import { captureOrRecoverBookingPayment } from '../api/booking/_stripe-booking-payment.js';
import { allocateCollectedTaxCents } from '../api/_source-of-truth.js';
import { getFinancialPeriodRange } from '../api/owner/financial-dashboard.js';
import { summarizeFinanceRows } from '../api/owner/_finance-ledger.js';

const appointmentMs = Date.parse('2026-07-13T12:00:00.000Z');
const tooEarly = evaluateEaserAppointmentGate({
  date: '2026-07-13',
  time: '7:00 AM – 9:00 AM',
  stage: 'completed',
  nowMs: appointmentMs - 31 * 60_000,
});
assert.equal(tooEarly.allowed, false, 'completion must be blocked outside its Austin appointment window');
assert.equal(tooEarly.code, 'APPOINTMENT_STAGE_TOO_EARLY');
assert.equal(evaluateEaserAppointmentGate({
  date: '2026-07-13',
  time: '7:00 AM – 9:00 AM',
  stage: 'completed',
  nowMs: appointmentMs - 30 * 60_000,
}).allowed, true, 'completion may open at the configured early boundary');
assert.equal(evaluateEaserAppointmentGate({ date: 'bad', time: 'bad', stage: 'completed' }).allowed, false);

const bookingEvidenceTruth = {
  assembler_id: 'easer-current',
  job_started_at: '2026-07-13T12:30:00.000Z',
};
assert.equal(isCurrentCompletionEvidence({
  evidence_type: 'completion_photo',
  uploaded_by: 'easer-current',
  created_at: '2026-07-13T12:30:00.000Z',
}, bookingEvidenceTruth), true);
assert.equal(isCurrentCompletionEvidence({
  evidence_type: 'damage_claim',
  uploaded_by: 'easer-current',
  created_at: '2026-07-13T12:31:00.000Z',
}, bookingEvidenceTruth), false, 'unrelated evidence must never satisfy completion');
assert.equal(isCurrentCompletionEvidence({
  evidence_type: 'completion_photo',
  uploaded_by: 'easer-previous',
  created_at: '2026-07-13T12:31:00.000Z',
}, bookingEvidenceTruth), false, 'a previous Easer photo must never satisfy completion');
assert.equal(isCurrentCompletionEvidence({
  evidence_type: 'completion_photo',
  uploaded_by: 'easer-current',
  created_at: '2026-07-13T12:29:59.000Z',
}, bookingEvidenceTruth), false, 'pre-work evidence must never satisfy completion');

const auditRows = [];
const fakeSb = {
  from: () => ({
    insert: async row => {
      auditRows.push(row);
      return { error: null };
    },
  }),
};
const depositBooking = {
  id: 'booking-deposit',
  ref: 'AAE-DEPOSIT',
  service: 'Furniture assembly',
  customer_name: 'Customer',
  total_price: 10_000,
  deposit_amount: 2_500,
  is_deposit: true,
  payment_status: 'deposit_paid',
  stripe_deposit_intent_id: 'pi_deposit',
  stripe_customer_id: 'cus_1',
  stripe_payment_method_id: 'pm_1',
};
const stripeCalls = [];
const fakeStripe = {
  paymentIntents: {
    list: async params => {
      assert.equal(params.customer, 'cus_1');
      return { data: [] };
    },
    retrieve: async id => {
      assert.equal(id, 'pi_deposit');
      return {
        id,
        status: 'succeeded',
        currency: 'usd',
        amount_received: 2_500,
        metadata: { bookingId: depositBooking.id, type: 'customer_booking' },
        latest_charge: { balance_transaction: { fee: 103 } },
      };
    },
    create: async (params, options) => {
      stripeCalls.push({ params, options });
      return {
        id: 'pi_balance',
        status: 'succeeded',
        currency: 'usd',
        amount_received: params.amount,
        metadata: params.metadata,
        latest_charge: { balance_transaction: { fee: 248 } },
      };
    },
  },
};
const depositResult = await captureOrRecoverBookingPayment({
  stripe: fakeStripe,
  sb: fakeSb,
  booking: depositBooking,
  eventSource: 'checkpoint_test',
});
// Assert the MONEY CONTRACT, not the object shape. Change-order capture added
// informational keys to this result, and a deepEqual on the whole object would
// fail on any additive field even when every amount is identical — which turns a
// safe extension into a red build and teaches people to loosen the test.
// These four values are the actual guarantee: what was charged, the fee, and the
// deposit-balance identifiers.
assert.equal(depositResult.amountCharged, 10_000, 'Deposit flow must still charge the full amount.');
assert.equal(depositResult.actualStripeFee, 351, 'Deposit flow must still report the combined Stripe fee.');
assert.equal(depositResult.balancePaymentIntentId, 'pi_balance');
assert.equal(depositResult.balanceAmountCaptured, 7_500);
// A change-order lookup that fails must NEVER reduce the primary capture — the
// job is done and the main payment is taken; an unrecoverable extra is chased,
// not rolled back.
assert.equal(depositResult.changeOrderCapturedCents, 0, 'No change orders in this fixture, so nothing extra may be captured.');
assert.ok(Array.isArray(depositResult.changeOrderFailures), 'Change-order outcomes must always be reported.');
assert.equal(stripeCalls[0].params.amount, 7_500);
assert.equal(stripeCalls[0].params.metadata.type, 'customer_booking_balance');
assert.equal(stripeCalls[0].options.idempotencyKey, 'booking-complete-balance-booking-deposit');
assert.ok(auditRows.some(row => row.idempotency_key === 'booking-complete-balance-booking-deposit'));

const financeSummary = summarizeFinanceRows([
  {
    status: 'completed', netCharged: 10_000, taxCollected: 700, stripeFee: 320,
    stripeFeeIsActual: true, paidOut: false, payoutDisposition: 'pending', owed: 6_000, platformRevenue: 2_980,
  },
  {
    status: 'cancelled', cancellationEarnings: true, netCharged: 5_000, taxCollected: 0,
    stripeFee: 175, stripeFeeIsActual: true, paidOut: false, payoutDisposition: 'pending', owed: 3_500, platformRevenue: 1_325,
  },
]);
assert.equal(financeSummary.completedJobs, 1, 'cancellation earnings must not inflate completed-job count');
assert.equal(financeSummary.cancellationEarningEvents, 1);
assert.equal(financeSummary.pendingPayouts, 9_500, 'owner reserves must include both earning types');

assert.equal(allocateCollectedTaxCents({
  invoiceTotalCents: 37_965,
  invoiceTaxCents: 2_893,
  grossCollectedCents: 37_400,
}), 2_850, 'partial owner-manual collections must allocate only tax actually collected');

const julyMonthAtUtcBoundary = getFinancialPeriodRange(
  'month',
  new Date('2026-08-01T04:30:00.000Z'),
);
assert.equal(julyMonthAtUtcBoundary.from, '2026-07-01T05:00:00.000Z');
assert.equal(julyMonthAtUtcBoundary.to, '2026-08-01T04:30:00.000Z');
const augustMonthInAustin = getFinancialPeriodRange(
  'month',
  new Date('2026-08-01T05:00:00.000Z'),
);
assert.equal(augustMonthInAustin.from, '2026-08-01T05:00:00.000Z');

const load = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [
  ownerComplete,
  easerComplete,
  ownerCancel,
  customerCancel,
  guestCancel,
  payout,
  payoutCron,
  webhook,
  rejection,
  assignments,
  easerPayoutPage,
  financeLedger,
  ownerPayouts,
  migration,
  readiness,
  staleBooking,
  reschedule,
  operationHelper,
  stripeHelper,
  cancellationStripeHelper,
] = await Promise.all([
  load('api/booking/complete.js'),
  load('api/booking/assembler-complete.js'),
  load('api/booking/cancel.js'),
  load('api/booking/customer-cancel.js'),
  load('api/booking/guest-cancel.js'),
  load('api/booking/payout.js'),
  load('api/cron/release-payouts.js'),
  load('api/assembler/stripe-webhook.js'),
  load('api/assembler/update.js'),
  load('api/booking/my-assignments.js'),
  load('assembler/payouts.html'),
  load('api/owner/_finance-ledger.js'),
  load('api/owner/payouts.js'),
  load('api/migrations/035_financial_completion_reservations.sql'),
  load('api/owner/live-readiness-check.js'),
  load('api/cron/stale-booking.js'),
  load('api/booking/reschedule.js'),
  load('api/booking/_financial-operation.js'),
  load('api/booking/_stripe-booking-payment.js'),
  load('api/booking/_cancellation-stripe-truth.js'),
]);

for (const source of [ownerComplete, easerComplete]) {
  assert.match(source, /evaluateEaserAppointmentGate/);
  assert.match(source, /loadCurrentCompletionEvidence/);
  assert.match(source, /resolveOrCreateEaserFeeSnapshot/);
  assert.match(source, /reserveBookingFinancialOperation/);
  assert.match(source, /expectedStatuses:\s*\[BOOKING_STATUS\.IN_PROGRESS\]/);
  assert.match(source, /\.eq\('financial_operation_key', operationKey\)/);
  assert.match(source, /stripe_balance_payment_intent_id/);
  assert.match(source, /const operationKey = `complete:\$\{booking\.id\}`/);
}
for (const source of [ownerCancel, customerCancel, guestCancel]) {
  assert.match(source, /reserveBookingFinancialOperation/);
  assert.match(source, /\.eq\('financial_operation_key', operationKey\)/);
  assert.match(source, /cancellation_easer_due_cents/);
}
assert.match(ownerCancel, /bookingCancellationPaymentIntentIds\(booking\)/);
assert.match(ownerCancel, /loadBookingCancellationPaymentIntents\(stripe, booking\)/);
assert.match(cancellationStripeHelper, /stripe_balance_payment_intent_id/);
assert.match(ownerCancel, /keyPrefix: 'owner-cancel-refund'/);
assert.match(ownerCancel, /\$\{keyPrefix\}-\$\{booking\.id\}-\$\{row\.paymentIntentId\}/);
assert.match(ownerCancel, /stripe\.refunds\.list/);
assert.match(webhook, /customer_booking_balance/);
assert.match(webhook, /stripe_balance_amount_captured/);
assert.match(payout, /booking\.payout_mode_snapshot !== 'manual'/);
assert.match(payout, /PAYOUT_MODE_RECONCILIATION_REQUIRED/);
assert.doesNotMatch(payout, /isStripeConnectEnabled/, 'historical manual liabilities must not be rerouted by the current Connect flag');
assert.match(payout, /loadCurrentCompletionEvidence/);
assert.match(payoutCron, /payout:connect:/);
assert.match(payoutCron, /cancellation_easer_due_cents/);
assert.match(rejection, /easer-application-rejection-refund-\$\{assemblerId\}/);
// Rejection refund truth (retrieve + list + pagination) is loaded through the
// centralized helper; the aggregate must reach the exact canonical fee with a
// confirmed refund id + timestamp before the application is marked refunded.
assert.match(rejection, /loadEaserApplicationFeeRefundTruth/);
assert.match(rejection, /validateEaserApplicationPaymentIntent/);
assert.match(rejection, /refundedCents !== EASER_APPLICATION_FEE_CENTS \|\| !refundId \|\| !refundedAt/);
assert.match(rejection, /Stripe could not safely cancel or refund the application payment\. The application was not rejected/);
assert.match(assignments, /cancellation_easer_due_cents/);
assert.match(assignments, /easer_fee_pct_snapshot/);
assert.match(assignments, /\.eq\('evidence_type', 'completion_photo'\)/);
assert.match(easerPayoutPage, /Cancellation trip earnings/);
assert.match(financeLedger, /cancellationEarningRows/);
assert.match(ownerPayouts, /cancellation_earnings/);
assert.match(migration, /Migration 035/);
assert.match(migration, /reserve_booking_financial_operation/);
assert.match(migration, /financial_operation_key/);
assert.match(migration, /p_check_assembler_id/);
assert.match(migration, /p_expected_financial_snapshot/);
assert.match(migration, /completion_owner', 'completion_easer/);
assert.match(migration, /evidence\.evidence_type = 'completion_photo'/);
assert.match(migration, /VALUES \(35, 'financial_completion_reservations'\)/);
assert.match(readiness, /REQUIRED_SCHEMA_MIGRATION\s*=\s*67/);
assert.match(readiness, /DATABASE_SCHEMA_067/);
assert.match(readiness, /Apply migrations 038-067 in order/);
assert.doesNotMatch(readiness, /DATABASE_SCHEMA_036|Apply migrations 034-036/);
assert.match(operationHelper, /p_check_assembler_id: true/);
assert.match(operationHelper, /p_expected_financial_snapshot/);
assert.match(stripeHelper, /paymentIntents\.list/);
assert.match(stripeHelper, /DUPLICATE_BALANCE_PAYMENT_REVIEW_REQUIRED/);
assert.match(reschedule, /\.is\('financial_operation_key', null\)/);
assert.match(staleBooking, /easer_fee_snapshot_easer_id: null/);
assert.match(staleBooking, /assignment_token: null/);
assert.match(staleBooking, /status: 'confirmed'/);
assert.match(staleBooking, /needs_manual_dispatch: true/);
assert.match(staleBooking, /dispatch_paused: true/);
assert.match(staleBooking, /requeueQuery\.eq\('assignment_token', b\.assignment_token\)/);
assert.match(staleBooking, /eventType: 'dispatch_manual_required'/);
assert.match(staleBooking, /Unaccepted booking lookup failed/);
assert.match(staleBooking, /\.is\('financial_operation_key', null\)/);
assert.ok(
  staleBooking.indexOf("requeueQuery.select('id')") < staleBooking.indexOf('// Notify owner to reassign'),
  'auto-requeue notifications must happen only after the exact CAS succeeds',
);
// The expiry itself moved to the shared engine (2026-12-04); the order holds there.
const pendingExpiryEngine = await readFile(new URL('../api/booking/_pending-expiry.js', import.meta.url), 'utf8');
assert.ok(
  pendingExpiryEngine.indexOf(".select('id');", pendingExpiryEngine.indexOf('declinedRows')) < pendingExpiryEngine.indexOf('// Notify customer', pendingExpiryEngine.indexOf('declinedRows')),
  'stale-decline notifications must happen only after the exact CAS succeeds',
);

// ── PR-0a design constraint: byte-identical without extra work or a helper ──
// Change-order tax, the crew lead share, the change-order pool and the payout
// route holds take effect only when a booking has an authorized or captured
// change order, or an active helper. Every other booking must produce exactly
// the numbers it did before. The reference functions below are the completion,
// pool and estimate code as it stood before that change, copied verbatim.
{
  const { computeBookingSplitFromSnapshot: splitOf, sameDaySplitParts: sameDayOf } = await import('../api/_source-of-truth.js');
  const { computeCompletionSplit, completionTaxPatch, bookingForReceipt } = await import('../api/booking/_completion-split.js');
  const { laborPoolCents } = await import('../api/booking/_crew.js');
  const { changeOrderSplitAddition } = await import('../api/booking/_change-orders.js');
  const { buildEaserFeeSnapshot } = await import('../api/booking/_easer-fee-snapshot.js');
  const { payoutRouteHolds } = await import('../api/booking/_payout-route-hold.js');
  const { deriveManualPayoutReadiness } = await import('../api/owner/_finance-ledger.js');

  const oldEaserCompletion = (booking, finalAmount, feePct) => {
    const sameDay = sameDayOf(booking);
    const split = splitOf({
      amountChargedCents: finalAmount - sameDay.grossCents,
      taxCents: (booking.tax_amount || 0) - sameDay.taxCents,
      feePct,
      assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
      reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
      giftCardAppliedCents: booking.gift_card_applied_cents || 0,
    });
    split.platformFeeCents += sameDay.platformExtra;
    split.assemblerDueCents += sameDay.bonusCents;
    return split;
  };
  const oldOwnerCompletion = (booking, finalAmount, feePct) => splitOf({
    amountChargedCents: finalAmount,
    taxCents: booking.tax_amount || 0,
    feePct,
    assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
    reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
    giftCardAppliedCents: booking.gift_card_applied_cents || 0,
  });
  const oldPool = booking => Math.max(0, splitOf({
    amountChargedCents: booking.amount_charged ?? null,
    totalPriceCents: booking.total_price ?? null,
    taxCents: booking.tax_amount || 0,
    feePct: booking.easer_fee_pct_snapshot ?? null,
    assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
    reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
    giftCardAppliedCents: booking.gift_card_applied_cents || 0,
  }).assemblerDueCents || 0);

  let seed = 20261224;
  const rand = (lo, hi) => { seed = (seed * 1103515245 + 12345) % 2147483648; return lo + (seed % (hi - lo + 1)); };
  const notBillable = ['pending_customer_approval', 'declined', 'voided', 'refunded'];
  for (let i = 0; i < 600; i += 1) {
    const total = rand(5000, 400000);
    const sameDayFee = rand(0, 3) === 0 ? 6900 : 0;
    const booking = {
      id: `bk-${i}`, status: ['confirmed', 'in_progress', 'completed'][rand(0, 2)],
      total_price: total,
      tax_amount: rand(0, 5) === 0 ? null : Math.round(total * 0.0825 / 1.0825),
      amount_charged: rand(0, 1) ? null : total + sameDayFee,
      easer_fee_pct_snapshot: rand(0, 4) === 0 ? null : rand(10, 30),
      assemblecash_redeemed_cents: rand(0, 3) === 0 ? rand(0, 2000) : 0,
      review_reward_discount_cents: rand(0, 4) === 0 ? 1000 : 0,
      gift_card_applied_cents: rand(0, 5) === 0 ? rand(0, 5000) : 0,
      same_day_fee_cents: sameDayFee,
      same_day_easer_bonus_cents: sameDayFee ? 3000 : 0,
      assembler_id: 'easer-1', assembler_due: rand(0, 1) ? rand(1000, 90000) : null,
      payout_status: 'pending', payout_mode_snapshot: ['manual', 'stripe_connect'][rand(0, 1)], payment_status: 'captured',
    };
    const feePct = rand(10, 30);
    const charged = total + sameDayFee;
    const leadOnly = [{ easer_id: 'easer-1', role: 'lead', due_cents: 100, payout_status: 'owed', removed_at: null }];
    const pendingExtra = [{ status: notBillable[rand(0, notBillable.length - 1)], subtotal_cents: 5000, tax_cents: 413, total_cents: 5413 }];

    for (const crew of [[], leadOnly]) {
      for (const capturedChangeOrderRows of [[], undefined]) {
        const easer = computeCompletionSplit({ booking, amountChargedCents: charged, feePct, capturedChangeOrderRows, crew, applySameDay: true });
        const old = oldEaserCompletion(booking, charged, feePct);
        assert.equal(easer.assemblerDueCents, old.assemblerDueCents, `Easer completion due changed for ${booking.id}`);
        assert.equal(easer.platformFeeCents, old.platformFeeCents, `Easer completion fee changed for ${booking.id}`);
        assert.equal(easer.feePct, old.feePct);
        assert.equal(easer.poolCents > 0, old.assemblerDueCents > 0, 'the payout_status decision is unchanged');
        assert.deepEqual(completionTaxPatch(easer), {}, 'no tax_amount key in the completion update');
        assert.equal(bookingForReceipt(booking, easer), booking, 'the receipt reads the same booking object');

        const owner = computeCompletionSplit({ booking, amountChargedCents: charged, feePct, capturedChangeOrderRows, crew });
        const oldOwner = oldOwnerCompletion(booking, charged, feePct);
        assert.equal(owner.assemblerDueCents, oldOwner.assemblerDueCents, `owner completion due changed for ${booking.id}`);
        assert.equal(owner.platformFeeCents, oldOwner.platformFeeCents, `owner completion fee changed for ${booking.id}`);
        assert.deepEqual(completionTaxPatch(owner), {});
      }
    }

    for (const rows of [undefined, null, [], pendingExtra]) {
      assert.equal(laborPoolCents(booking, rows), oldPool(booking), `the pool changed for ${booking.id}`);
      assert.deepEqual(changeOrderSplitAddition(booking, rows), { subtotalCents: 0, taxCents: 0, totalCents: 0, count: 0 });
    }

    const at = '2026-12-24T00:00:00.000Z';
    const before = buildEaserFeeSnapshot(booking, { id: 'easer-1', has_membership: false }, { snapshottedAt: at });
    for (const changeOrderRows of [[], pendingExtra]) {
      assert.deepEqual(buildEaserFeeSnapshot(booking, { id: 'easer-1', has_membership: false }, { snapshottedAt: at, changeOrderRows }), before,
        `the earnings snapshot changed for ${booking.id}`);
    }

    const done = { ...booking, status: 'completed' };
    assert.deepEqual(payoutRouteHolds(done, { helperCount: 0, changeOrderCapturedCents: 0, unchecked: false }), [], 'no hold without a helper or extra work');
    const readiness = deriveManualPayoutReadiness(done, { owed: 5000, hasCurrentCompletionEvidence: true });
    assert.deepEqual(deriveManualPayoutReadiness(done, { owed: 5000, hasCurrentCompletionEvidence: true, routeHolds: [] }), readiness,
      'payout readiness is unchanged');
  }
  console.log('PASS 600 bookings with no extra work and no helper: completion, pool, snapshot and payout holds are byte-identical');
}

console.log('checkpoint3 financial truth tests: PASS');

// What cancelling this booking will do, in the owner's words, before they do it.
//
// AAE-SWYEKDE7TW, 2026-12-04: the customer never paid, no Easer was ever
// assigned, and the owner's Cancel dialog warned that 15% "may be charged" and
// offered to waive it. The dialog ran its own copy of the fee policy from the
// clock alone; the server would have charged nothing. The same copy hid the fee
// on a rescheduled booking more than a day out, which the server does charge,
// so the owner could not waive a fee they were never shown.
//
// This builds the preview from the rules the cancellation itself runs:
// evaluateCancellationPolicy for the fee, the booking stage for what payment
// exists, and closingEmailDecision for whether the customer is told. The
// dialog renders these lines and nothing else.

import { evaluateCancellationPolicy } from './_cancellation-policy-truth.js';
import { bookingStage, BOOKING_STAGE } from './_booking-stage.js';

const dollars = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;

// The owner's words for each fee reason in computeCancellationFee.
export const OWNER_FEE_REASON_WORDS = Object.freeze({
  easer_no_show: 'the Easer missed this visit',
  no_easer_accepted: 'no Easer has accepted this job',
  free_window: 'more than 24 hours before the appointment',
  notice_unknown: 'the appointment time could not be read',
  late_window: 'within 24 hours of the appointment',
  rescheduled: 'this booking was rescheduled',
  imminent_window: 'within 2 hours of the appointment',
  pro_committed: 'the Easer is already on the way',
  no_show: 'the customer missed the appointment',
});

const CAPTURED_STATUSES = new Set(['captured', 'partially_refunded', 'deposit_paid']);
// Reasons the policy gives for a $0 fee. Any other reason with a $0 fee means
// a $0 subtotal, which gets no reason at all rather than a misleading one.
const NO_FEE_REASONS = new Set(['easer_no_show', 'no_easer_accepted', 'free_window', 'notice_unknown']);
const whyNoFee = (policy) => (NO_FEE_REASONS.has(policy.reason) ? `: ${OWNER_FEE_REASON_WORDS[policy.reason]}` : '');

/**
 * ownerCancellationPreview(booking, { nowMs, emailDecision })
 *   emailDecision  the result of closingEmailDecision for this booking
 * Returns { stage, feeCents, feePct, tier, reason, chargeable, waivable,
 *           policyUnavailable, lines: string[] }.
 */
export function ownerCancellationPreview(booking, { nowMs, emailDecision = null } = {}) {
  const stage = bookingStage(booking);
  const paymentStatus = String(booking?.payment_status || '');
  const hold = paymentStatus === 'authorized';
  const captured = CAPTURED_STATUSES.has(paymentStatus);

  let policy = null;
  let policyUnavailable = false;
  try {
    ({ policy } = evaluateCancellationPolicy(booking, { nowMs }));
  } catch {
    policyUnavailable = true;
  }

  const lines = [];
  let chargeable = false;
  let waivable = false;

  if (stage === BOOKING_STAGE.PAYMENT_UNFINISHED) {
    lines.push('The customer never finished paying. Nothing is charged, and the open payment request is closed.');
  } else if (captured) {
    lines.push('The customer\'s payment is refunded in full.');
  } else if (policyUnavailable) {
    // The server refuses an unwaived cancel here, so the dialog says so.
    lines.push('The fee rule cannot be applied: this booking has no reschedule history. Tick "Waive" to cancel with no fee.');
    waivable = hold;
  } else if (hold && policy.feeCents > 0) {
    chargeable = true;
    waivable = true;
    lines.push(`A ${policy.feePct}% fee of ${dollars(policy.feeCents)} (service subtotal, no tax) is charged from the card hold: ${OWNER_FEE_REASON_WORDS[policy.reason]}. The rest of the hold is released.`);
  } else if (hold) {
    lines.push(`No fee${whyNoFee(policy)}. The card hold is released in full.`);
  } else if (policy.feeCents > 0) {
    lines.push(`A ${dollars(policy.feeCents)} fee would apply (${OWNER_FEE_REASON_WORDS[policy.reason]}), but there is no card hold to take it from. Nothing is charged.`);
  } else {
    lines.push(`Nothing is charged${whyNoFee(policy)}.`);
  }

  if (booking?.assembler_id) {
    lines.push(booking.assembler_accepted_at
      ? 'The assigned Easer is taken off the job.'
      : 'The pending Easer assignment is withdrawn.');
  }

  if (emailDecision) {
    if (emailDecision.send) lines.push('The customer is emailed that the booking is cancelled.');
    else if (emailDecision.reason === 'customer_never_told') lines.push('The customer is not emailed: nothing was ever sent to them about this booking.');
    else lines.push('The customer is not emailed: their email history could not be read.');
  }

  return {
    stage,
    feeCents: chargeable ? policy.feeCents : 0,
    feePct: chargeable ? policy.feePct : 0,
    tier: policy ? policy.tier : null,
    reason: policy ? policy.reason : null,
    chargeable,
    waivable,
    policyUnavailable,
    lines,
  };
}

/**
 * What happened, once it has: one line for the owner's confirmation toast.
 * Every figure is a fact from Stripe's answer in the cancellation.
 */
export function ownerCancellationSummary({ feeCaptured = 0, refundAmount = 0, releasedWithoutCharge = false, paymentUnfinished = false, customerEmailed = null }) {
  let text;
  if (feeCaptured > 0) text = `Booking cancelled. A ${dollars(feeCaptured)} fee was charged and the rest of the hold released.`;
  else if (refundAmount > 0) text = `Booking cancelled. ${dollars(refundAmount)} was refunded.`;
  else if (releasedWithoutCharge) text = paymentUnfinished
    ? 'Booking cancelled. Nothing was charged; the open payment request is closed.'
    : 'Booking cancelled. Nothing was charged; the card hold is released.';
  else text = 'Booking cancelled. Nothing was charged.';
  if (customerEmailed === true) text += ' The customer was emailed.';
  else if (customerEmailed === false) text += ' The customer was not emailed.';
  return text;
}

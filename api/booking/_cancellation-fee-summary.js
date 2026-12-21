// The words for a cancellation fee, for the customer and for the owner.
//
// The fee AND its reason come from one place: computeCancellationFee() in
// api/_source-of-truth.js returns `reason`. This module only turns that code
// into sentences. It never works out a reason of its own.
//
// Why: AAE-TYRHONCHIO was cancelled on the day of the job with no Easer
// accepted. The owner email said "No fee charged (24h+ notice)" and the
// tracking page's own copy of the policy had no "no Easer accepted" rule, so
// both explained a $0 outcome with a guessed cause (Article 16), and the page
// could quote a fee the server would never charge (Article 3).

import { esc } from '../_email.js';
import { BOOKING_PAYMENT_METHOD, normalizeBookingPaymentMethod } from './_payment-method.js';
import { CANCELLATION_POLICY } from '../_source-of-truth.js';

export const CANCELLATION_REASONS = Object.freeze([
  'easer_no_show',
  'no_easer_accepted',
  'free_window',
  'notice_unknown',
  'late_window',
  'rescheduled',
  'imminent_window',
  'pro_committed',
  'no_show',
]);

const dollars = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;

function assertReason(policy) {
  if (!policy || !CANCELLATION_REASONS.includes(policy.reason)) {
    throw new Error(`Cancellation fee reason missing or unknown: ${policy && policy.reason}`);
  }
}

// What the customer is told before cancelling: the dollar amount, never a
// percentage to work out or a reason (owner, 2026-12-20). The reason stays in
// policy.reason for the owner.
export function customerCancellationMessage(policy) {
  assertReason(policy);
  const fee = Number(policy.feeCents || 0);
  return fee > 0 ? `Cancelling now costs ${dollars(fee)}.` : 'Cancelling is free.';
}

// What the customer is told after cancelling (email, tracking page and the
// app's banner): the money fact only. Every surface already says the booking
// is cancelled in its own title or headline, so this never says it again.
// `paymentMethod` names Klarna, where the fee is charged through Klarna.
// `holdReleased` says a Klarna purchase existed to cancel: a checkout left
// unfinished on Klarna's page has none, and is told only that nothing was charged.
export function customerCancellationResult({ policy, feeCaptured = 0, holdReleased = false, paymentMethod = null }) {
  assertReason(policy);
  const captured = Number(feeCaptured || 0);
  const klarna = normalizeBookingPaymentMethod(paymentMethod) === BOOKING_PAYMENT_METHOD.KLARNA;
  // A Klarna purchase is cancelled, not "uncharged": Klarna sets its own
  // schedule, so only what we did is said.
  if (captured > 0) {
    return klarna
      ? `A ${dollars(captured)} cancellation fee was charged through Klarna. The rest of your Klarna purchase is cancelled.`
      : `A ${dollars(captured)} cancellation fee was charged.`;
  }
  return klarna && holdReleased ? 'Your Klarna purchase is cancelled in full.' : 'Nothing was charged.';
}

/**
 * The cancellation terms, said once, the same everywhere a customer reads
 * them before booking: every confirmation email and the chatbot render this,
 * and the booking page (book.html, [data-cancellation-terms]) carries this
 * exact text, held to it by scripts/test-cancellation-fee-summary.mjs. Built
 * from CANCELLATION_POLICY and computeCancellationFee's rule: nothing is
 * charged unless a pro accepted the job (owner, 2026-12-20: seven
 * hand-written versions, some quoting a fee the server never charges).
 */
export function customerCancellationTerms(p = CANCELLATION_POLICY) {
  return `Cancel free up to ${p.freeWindowHours} hours before your visit. After your pro confirms, a later cancellation costs ${p.lateFeePct}% of the service price, or ${p.imminentFeePct}% within ${p.imminentWindowHours} hours of the visit, once your pro is on the way, or if no one is home.`;
}

/** What changing the time does to cancelling, shown before the customer confirms a new time. */
export function rescheduleCancellationNote(p = CANCELLATION_POLICY) {
  return `After you change the time, cancelling costs ${p.lateFeePct}% of the service price once your pro confirms, or ${p.imminentFeePct}% within ${p.imminentWindowHours} hours of the visit or once your pro is on the way.`;
}

// The preview the tracking page renders. Built on the server from the rule.
export function cancellationPreview(policy) {
  assertReason(policy);
  return {
    fee_cents: policy.feeCents,
    fee_pct: policy.feePct,
    tier: policy.tier,
    reason: policy.reason,
    message: customerCancellationMessage(policy),
  };
}

function noticeText(hoursAway) {
  if (typeof hoursAway !== 'number' || !Number.isFinite(hoursAway)) return null;
  return hoursAway >= 1 ? `${Math.round(hoursAway)} hours` : 'under 1 hour';
}

// What the owner is told after a cancellation. `feeCaptured` is the fact from
// Stripe (what was actually collected), the policy is the decision.
export function cancellationFeeSummary({ policy, feeCaptured = 0, hoursAway = null }) {
  assertReason(policy);
  const owed = Number(policy.feeCents || 0);
  const captured = Number(feeCaptured || 0);
  const notice = noticeText(hoursAway);
  const noticeSuffix = notice ? ` Notice given: ${notice}.` : '';

  if (captured > 0) {
    return { text: `Cancellation fee of ${dollars(captured)} (${policy.feePct}% ${policy.tier} tier, reason: ${policy.reason.replace(/_/g, ' ')}) charged.${noticeSuffix}`, needsAction: false };
  }
  if (owed > 0) {
    return {
      text: `A ${dollars(owed)} cancellation fee (${policy.feePct}% ${policy.tier} tier, reason: ${policy.reason.replace(/_/g, ' ')}) was owed but was NOT charged: there was no card hold to collect it from.${noticeSuffix} Decide whether to collect it.`,
      needsAction: true,
    };
  }
  switch (policy.reason) {
    case 'easer_no_show':
      return { text: `No fee charged: the assigned Easer did not show for this job.${noticeSuffix}`, needsAction: false };
    case 'no_easer_accepted':
      return { text: `No fee charged: no Easer had accepted this job.${noticeSuffix}`, needsAction: false };
    case 'free_window':
      return { text: `No fee charged: cancelled with ${notice || '24+ hours'} notice.`, needsAction: false };
    case 'notice_unknown':
      return { text: 'No fee charged: the appointment time could not be read, so no fee was applied.', needsAction: false };
    default:
      // A fee reason with a $0 fee means a $0 subtotal; say exactly that.
      return { text: `No fee charged: the ${policy.tier} tier applied (${policy.reason.replace(/_/g, ' ')}) but the service subtotal was $0.${noticeSuffix}`, needsAction: false };
  }
}

export function cancellationFeeSummaryHtml(args) {
  const { text, needsAction } = cancellationFeeSummary(args);
  return needsAction
    ? `<p style="background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px 14px;color:#991b1b"><strong>Action needed:</strong> ${esc(text)}</p>`
    : `<p>${esc(text)}</p>`;
}

import { safeTokenHashMatch } from '../_payment-security.js';
import { appointmentTimestampMs } from './_appt-date.js';

export const RECOVERABLE_PAYMENT_INTENT_STATUSES = Object.freeze([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
]);

export const STANDARD_RECOVERY_PAYMENT_STATUSES = Object.freeze([
  'pending',
  'failed',
]);

export const QUOTE_PENDING_PAYMENT_STATUSES = Object.freeze([
  'quote_pending_approval',
  'quote_authorization_pending',
]);

export function isRecoverablePaymentIntentStatus(status) {
  return RECOVERABLE_PAYMENT_INTENT_STATUSES.includes(String(status || ''));
}

/**
 * A checkout the customer has not finished: the booking still waits on its
 * first payment (a Klarna redirect left open, a declined card). It is a booking
 * record, but not a job anyone can staff yet. Market Demand labels it, and
 * cron/checkout-followup.js emails the customer a link to finish (live,
 * 2026-12-03: a Grand Prairie Klarna checkout sat unfinished, the map called it
 * "Booked", and the customer heard nothing until the owner wrote by hand).
 */
export function isUnfinishedCheckout(status, paymentStatus) {
  return String(status || '').trim().toLowerCase() === 'pending'
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(String(paymentStatus || '').trim().toLowerCase());
}

/**
 * Has the appointment's arrival window begun? Null date or an unreadable time
 * answers false: this rule only ever closes a booking, so it never guesses one
 * closed (AAE-SWYEKDE7TW, 2026-12-04: an unpaid Klarna checkout could still be
 * paid days after its date, and payment confirms and dispatches the booking).
 */
export function appointmentHasStarted(booking = {}, nowMs = Date.now()) {
  if (!booking?.date) return false;
  const startMs = appointmentTimestampMs(booking.date, booking.time);
  return Number.isFinite(startMs) && startMs <= Number(nowMs);
}

/**
 * A first payment is owed before any work: the checkout itself, or a confirmed
 * booking whose hold never completed. Once the appointment has started, that
 * payment can no longer be taken; the appointment moves first.
 */
export function isStandardRecoveryBooking(booking = {}, { nowMs = Date.now() } = {}) {
  const paymentStatus = String(booking.payment_status || '');
  const initialPayment = booking.status === 'pending'
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(paymentStatus);
  const confirmedPaymentHold = booking.status === 'confirmed'
    && booking.dispatch_status === 'payment_hold'
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(paymentStatus);
  return (initialPayment || confirmedPaymentHold)
    && !!booking.stripe_payment_intent_id
    && !appointmentHasStarted(booking, nowMs);
}

/**
 * Why a first payment can no longer be taken, or null when it still can or the
 * booking owes nothing. Read by the secure payment page so a customer is told
 * the fact instead of "this page is busy".
 */
export function paymentClosedReason(booking = {}, { nowMs = Date.now() } = {}) {
  const status = String(booking.status || '');
  if (['cancelled', 'declined', 'refunded'].includes(status)) return 'booking_closed';
  if (status === 'completed') return 'booking_completed';
  const paymentStatus = String(booking.payment_status || '');
  const firstPaymentOwed = (status === 'pending'
      || (status === 'confirmed' && booking.dispatch_status === 'payment_hold'))
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(paymentStatus);
  if (firstPaymentOwed && appointmentHasStarted(booking, nowMs)) {
    return status === 'pending' ? 'appointment_passed' : 'appointment_passed_confirmed';
  }
  return null;
}

export function isThumbtackStripeRecoveryBooking(booking = {}) {
  return booking?.source === 'owner_manual'
    && booking?.external_platform === 'thumbtack'
    && !!booking?.external_agreement_verified_at
    && booking?.payment_method == null
    && booking?.status === 'confirmed'
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(String(booking?.payment_status || ''))
    && !!booking?.stripe_payment_intent_id;
}

/**
 * A job already under way whose payment still needs fixing.
 *
 * The Easer is en route, on site, or working, and the customer's payment has
 * not come through. Refusing here is the worst of every option: the work is
 * happening, nobody can pay, and the customer is told the link expired.
 *
 * 'authorized' is deliberately NOT in this list. A booking marked authorized
 * owes nothing, and this predicate feeds Track My Booking and the owner's
 * Email Secure Payment Link as well as the secure page — including it would
 * put a payment prompt in front of a customer whose money is already held. The
 * case it was meant to catch, a local 'authorized' row whose Stripe hold has
 * actually died, is handled inside payment-recovery.js, which reads the live
 * intent and can tell the difference.
 */
export function isActivePaymentRecoveryBooking(booking = {}) {
  return ['en_route', 'arrived', 'in_progress'].includes(String(booking.status || ''))
    && STANDARD_RECOVERY_PAYMENT_STATUSES.includes(String(booking.payment_status || ''))
    && !!booking.stripe_payment_intent_id;
}

/**
 * The one answer to "can this person pay right now".
 *
 * Three surfaces ask it and they must never disagree: the secure page decides
 * whether to render a card form, the owner's Email Secure Payment Link decides
 * whether to send, and Track My Booking decides whether to show Amount due. If
 * they drift, a customer is handed a button that 409s, or is shown nothing on a
 * booking that owes money.
 *
 * Widening it — as the active-job rule above does — widens all three at once,
 * which is the point. Widen HERE, never at a caller.
 */
export function canRecoverPaymentNow(booking = {}, { nowMs = Date.now() } = {}) {
  return isStandardRecoveryBooking(booking, { nowMs })
    || isActivePaymentRecoveryBooking(booking)
    || isThumbtackStripeRecoveryBooking(booking);
}

export function hasValidGuestPaymentToken(booking = {}, token) {
  return safeTokenHashMatch(token, booking.guest_mutation_token_hash);
}

export function hasValidPaymentRecoveryToken(booking = {}, token) {
  return safeTokenHashMatch(token, booking.payment_recovery_token_hash);
}

export function validateBookingPaymentIntent(booking = {}, intent = {}, options = {}) {
  const expectedType = options.type || 'customer_booking';
  const expectedAmount = Number(options.amountCents ?? booking.total_price ?? 0);
  const expectedLiveMode = typeof options.expectedLiveMode === 'boolean'
    ? options.expectedLiveMode
    : String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live_')
      ? true
      : (String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_') ? false : null);
  const intentCustomerId = typeof intent?.customer === 'string'
    ? intent.customer
    : intent?.customer?.id || null;
  const errors = [];

  if (!intent?.id || intent.id !== booking.stripe_payment_intent_id) errors.push('payment_intent_id');
  if (intent?.metadata?.bookingId !== booking.id) errors.push('booking_metadata');
  if (intent?.metadata?.type !== expectedType) errors.push('payment_type');
  if (intent?.currency !== 'usd') errors.push('currency');
  if (intent?.capture_method !== 'manual') errors.push('capture_method');
  if (!Number.isInteger(expectedAmount) || expectedAmount <= 0 || intent?.amount !== expectedAmount) errors.push('amount');
  if (booking.stripe_customer_id && intentCustomerId !== booking.stripe_customer_id) errors.push('stripe_customer_id');
  if (expectedLiveMode != null && intent?.livemode !== expectedLiveMode) errors.push('livemode');

  return {
    ok: errors.length === 0,
    errors,
    expectedAmount,
    expectedType,
  };
}

export function classifyPendingExpiry(booking = {}, options = {}) {
  const nowMs = Number(options.nowMs ?? Date.now());
  const staleBeforeMs = Number(options.staleBeforeMs ?? nowMs);
  if (booking.status !== 'pending') return { eligible: false, reason: 'not_pending' };

  const paymentStatus = String(booking.payment_status || '');
  const createdAtMs = Date.parse(booking.created_at || '');
  const createdIsStale = Number.isFinite(createdAtMs) && createdAtMs < staleBeforeMs;

  if (QUOTE_PENDING_PAYMENT_STATUSES.includes(paymentStatus)) {
    const quoteExpiresMs = Date.parse(booking.quote_expires_at || '');
    if (!Number.isFinite(quoteExpiresMs)) {
      return { eligible: false, reason: 'quote_expiry_missing', requiresReconciliation: true };
    }
    return quoteExpiresMs <= nowMs
      ? { eligible: true, kind: 'quote', paymentStatus }
      : { eligible: false, reason: 'quote_not_expired' };
  }

  if (paymentStatus === 'card_saved') {
    return createdIsStale
      ? { eligible: true, kind: 'quote_request', paymentStatus }
      : { eligible: false, reason: 'quote_request_not_stale' };
  }

  if (STANDARD_RECOVERY_PAYMENT_STATUSES.includes(paymentStatus)) {
    // An unfinished checkout closes when its appointment starts, not a week
    // after it was made: by then nobody can come, and a late payment would
    // confirm a booking for a time that has passed.
    if (appointmentHasStarted(booking, nowMs)) {
      return { eligible: true, kind: 'standard_payment', paymentStatus, trigger: 'appointment_passed' };
    }
    return createdIsStale
      ? { eligible: true, kind: 'standard_payment', paymentStatus, trigger: 'stale' }
      : { eligible: false, reason: 'payment_not_stale' };
  }

  if (paymentStatus === 'not_required') {
    return createdIsStale
      ? { eligible: true, kind: 'no_payment_request', paymentStatus }
      : { eligible: false, reason: 'request_not_stale' };
  }

  return { eligible: false, reason: 'unsupported_payment_state', requiresReconciliation: true };
}

// One way to turn an unfinished booking into a saved-card booking.
//
// A card hold only lasts a few days (the 2-day card rule in _booking-window.js
// exists because AAE-DVSNHXE4OO's on-the-spot Visa hold for a 5-day-out job
// died before capture). So when a booking that is still waiting on its first
// payment is paid by card for a date past IMMEDIATE_AUTHORIZATION_DAYS, the
// card is SAVED (a SetupIntent), the booking becomes confirmed / card_saved,
// and api/cron/authorize-scheduled-payments.js places the hold two days before
// the visit, exactly like a booking made that far ahead on /book.
//
// Three callers, one copy:
//   api/booking.js               a card retry of an unfinished checkout (often a
//                                Klarna payment that did not finish) lands on
//                                that booking instead of inserting a second one
//   api/booking/payment-recovery.js  "pay by card" on the secure payment page
//   api/booking/rebook-payment.js    the owner's replacement-appointment link
//
// Order is what keeps it safe, the same order as payment-recovery's
// replacement: take the booking's financial lock first (the Stripe webhook
// leaves a locked booking alone), then cancel any open payment that is not
// finished, then compare-and-set the row to the saved card and release the
// lock in the same write. A payment the customer finished a moment ago is never
// cancelled: it is reported back as alreadyPaid and nothing changes.

import { isAutomaticDispatchZip } from '../_source-of-truth.js';
import { loadAutomaticDispatchMarkets } from '../_dispatch-areas.js';
import { logActivity } from './_activity.js';
import { BOOKING_PAYMENT_METHOD } from './_payment-method.js';
import { SAVED_CARD_FIELDS } from './_held-card-reschedule.js';
import { isRecoverablePaymentIntentStatus } from './_pending-payment-recovery.js';
import { needsScheduledAuthorization, SCHEDULED_AUTHORIZATION_LEAD_DAYS } from './_booking-window.js';

// A lock type the database already allows (migration 098). It is taken by a
// direct compare-and-set, never through the reserve RPC, exactly as
// payment-recovery's replacement takes it.
export const SAVED_CARD_SWITCH_OPERATION_TYPE = 'payment_recovery_replacement';

// Statuses that mean the customer's money is already held or taken.
const PAID_INTENT_STATUSES = new Set(['requires_capture', 'succeeded', 'processing']);

/**
 * Does paying by card from the secure payment link save the card instead of
 * holding it now? Yes for an unfinished checkout whose visit is past the card
 * window (the 2-day card rule, needsScheduledAuthorization): a hold taken now
 * can lapse before the work (AAE-DVSNHXE4OO). The booking becomes a confirmed
 * saved-card booking and the scheduled-payment job places the hold
 * SCHEDULED_AUTHORIZATION_LEAD_DAYS before the visit, exactly as a booking made
 * that far ahead on /book. A confirmed booking keeps its own payment path, and
 * a Thumbtack job keeps its agreed card hold.
 *
 * One answer for the secure page (api/booking/payment-recovery.js) and the
 * link that sends people there (api/owner/send-payment-continuation.js).
 */
export function savesCardForRecovery(booking = {}, now = new Date()) {
  return booking.status === 'pending'
    && booking.external_platform !== 'thumbtack'
    && needsScheduledAuthorization(booking.date, now);
}

export function stripeId(value) {
  return typeof value === 'string' ? value : value?.id || null;
}

export function stripeLivemodeForSecret(secret) {
  if (String(secret || '').startsWith('sk_live_')) return true;
  if (String(secret || '').startsWith('sk_test_')) return false;
  return null;
}

/** The linked Stripe customer, else one for this email, else a new one. */
export async function getOrCreateStripeCustomer(stripe, booking, { source = 'saved_card' } = {}) {
  const linkedId = stripeId(booking.stripe_customer_id);
  if (linkedId) {
    const linked = await stripe.customers.retrieve(linkedId);
    if (!linked?.deleted) return linked;
  }
  const existing = await stripe.customers.list({ email: booking.customer_email, limit: 1 });
  const reusable = existing.data.find(customer => !customer?.deleted);
  return reusable || stripe.customers.create({
    email: booking.customer_email,
    name: booking.customer_name,
    metadata: { bookingRef: booking.ref, source },
  });
}

/**
 * Create the SetupIntent that saves a card for this booking, without a charge
 * or a hold. `type` goes into metadata and is what savedCardSetupMatches checks
 * at finalize, so a SetupIntent made for one flow cannot finish another.
 */
export async function prepareSavedCardSetup(booking, { stripe, type, idempotencyKey, customerSource = 'saved_card' }) {
  const customer = await getOrCreateStripeCustomer(stripe, booking, { source: customerSource });
  const setupIntent = await stripe.setupIntents.create({
    customer: customer.id,
    payment_method_types: ['card'],
    usage: 'off_session',
    metadata: {
      bookingId: booking.id,
      bookingRef: booking.ref,
      type,
      email: String(booking.customer_email || '').toLowerCase(),
      appointmentDate: booking.date,
    },
  }, { idempotencyKey });
  if (!setupIntent.client_secret) throw new Error('SetupIntent client secret missing');
  // A repeated idempotency key replays the FIRST response for 24 hours, so the
  // status above is always the creation status ('requires_payment_method'),
  // even after the customer saved the card. The live status is what tells a
  // caller the card is already saved (setupComplete), so a reload after a
  // failed finalize goes straight to finalize instead of a second card form.
  // If the read fails, the creation response stands: the page then finishes
  // through confirmCardSetup's "already succeeded" answer.
  try {
    const live = await stripe.setupIntents.retrieve(setupIntent.id);
    if (live?.id === setupIntent.id) {
      return { setupIntent: { ...setupIntent, ...live, client_secret: live.client_secret || setupIntent.client_secret }, customer };
    }
  } catch (error) {
    console.error('[saved-card-switch] SetupIntent status could not be read:', error?.message || error);
  }
  return { setupIntent, customer };
}

/**
 * Is this SetupIntent a finished card save made for exactly this booking,
 * this appointment date and this flow, in the right Stripe mode?
 */
export function savedCardSetupMatches(setupIntent, booking, { type, secretKey = process.env.STRIPE_SECRET_KEY } = {}) {
  const expectedLivemode = stripeLivemodeForSecret(secretKey);
  return setupIntent?.status === 'succeeded'
    && setupIntent.metadata?.bookingId === booking.id
    && setupIntent.metadata?.bookingRef === booking.ref
    && setupIntent.metadata?.type === type
    && String(setupIntent.metadata?.email || '').toLowerCase() === String(booking.customer_email || '').toLowerCase()
    && setupIntent.metadata?.appointmentDate === booking.date
    && !!stripeId(setupIntent.customer)
    && !!stripeId(setupIntent.payment_method)
    && expectedLivemode != null
    && setupIntent.livemode === expectedLivemode;
}

function whereExact(query, column, value) {
  return value == null ? query.is(column, null) : query.eq(column, value);
}

async function releaseLock(sb, bookingId, operationKey) {
  const { error } = await sb.from('bookings').update({
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
  }).eq('id', bookingId).eq('financial_operation_key', operationKey);
  if (error) console.error('[saved-card-switch] lock release failed:', error.message || error);
}

/**
 * Turn `booking` (as read, still waiting on its first payment) into a
 * confirmed saved-card booking using a SetupIntent the caller has ALREADY
 * verified belongs to this booking. Never throws for an expected refusal.
 *
 * Returns one of
 *   { ok: true, customerId, paymentMethodId, automaticDispatch, alreadyFinalized }
 *   { ok: false, alreadyPaid: true }       the open payment finished; nothing changed
 *   { ok: false, status, code, error }     nothing changed (or the lock was released)
 *
 * `match` adds exact-column checks to every compare-and-set (rebook pins the
 * guest token hash). `dispatchPaused: true` keeps the booking off the dispatch
 * board until its hold is placed (rebook's rule); otherwise the booking is
 * offered now, as booking.js does for a saved card. `dispatch: false` leaves
 * the offer to the caller. `activity` replaces the timeline entry's event type,
 * description and metadata when a caller already has its own.
 */
export async function switchBookingToSavedCard({
  sb,
  stripe,
  booking,
  setupIntent,
  confirmedBy = 'scheduled_card_setup',
  actorType = 'customer',
  actorName = 'Customer',
  dispatchPaused = false,
  dispatch = true,
  match = {},
  dispatcher = null,
  activity = null,
  now = () => new Date(),
} = {}) {
  const customerId = stripeId(setupIntent?.customer);
  const paymentMethodId = stripeId(setupIntent?.payment_method);
  if (setupIntent?.status !== 'succeeded' || !customerId || !paymentMethodId) {
    return { ok: false, status: 409, code: 'SAVED_CARD_SETUP_INCOMPLETE', error: 'The card was not saved. Please try again.' };
  }

  const openIntentId = booking.stripe_payment_intent_id || null;
  const operationKey = `saved-card-switch:${booking.id}:${openIntentId || 'none'}`;
  const isAlreadyFinalized = async () => {
    const { data: current } = await sb.from('bookings')
      .select('id, status, payment_status, stripe_customer_id, stripe_payment_method_id')
      .eq('id', booking.id)
      .maybeSingle();
    return current?.status === 'confirmed'
      && current?.payment_status === 'card_saved'
      && current?.stripe_customer_id === customerId
      && current?.stripe_payment_method_id === paymentMethodId;
  };

  // 1. The lock, on the exact state the caller decided on.
  let lockQuery = sb.from('bookings').update({
    financial_operation_key: operationKey,
    financial_operation_type: SAVED_CARD_SWITCH_OPERATION_TYPE,
    financial_operation_started_at: now().toISOString(),
  })
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null);
  lockQuery = whereExact(lockQuery, 'stripe_payment_intent_id', openIntentId);
  for (const [column, value] of Object.entries(match)) lockQuery = whereExact(lockQuery, column, value);
  const { data: lockRows, error: lockError } = await lockQuery.select('id');
  if (lockError) return { ok: false, status: 503, code: 'SAVED_CARD_LOCK_UNAVAILABLE', error: 'Your booking could not be updated just now. Please try again.' };
  if (!lockRows?.length) {
    if (await isAlreadyFinalized()) return { ok: true, customerId, paymentMethodId, alreadyFinalized: true, automaticDispatch: null };
    return { ok: false, status: 409, code: 'SAVED_CARD_STATE_CHANGED', error: 'This booking changed a moment ago. Reload this page.' };
  }

  // 2. The open payment, under the lock. Finished a moment ago: keep it.
  if (openIntentId) {
    try {
      let live = await stripe.paymentIntents.retrieve(openIntentId);
      if (PAID_INTENT_STATUSES.has(live.status)) {
        await releaseLock(sb, booking.id, operationKey);
        return { ok: false, alreadyPaid: true };
      }
      if (live.status !== 'canceled') {
        if (!isRecoverablePaymentIntentStatus(live.status)) throw new Error(`payment is ${live.status}`);
        live = await stripe.paymentIntents.cancel(openIntentId, {}, {
          idempotencyKey: `saved-card-switch-cancel-${booking.id}-${openIntentId}`,
        });
      }
      if (live.status !== 'canceled') throw new Error(`Stripe returned ${live.status} after cancellation`);
    } catch (error) {
      console.error('[saved-card-switch] open payment could not be cancelled:', error?.message || error);
      await releaseLock(sb, booking.id, operationKey);
      return { ok: false, status: 409, code: 'SAVED_CARD_OPEN_PAYMENT_UNRESOLVED', error: 'Your booking could not be switched to a saved card just now. Reload this page and try again.' };
    }
  }

  // 3. The saved card, in the same write that releases the lock.
  const automaticDispatch = isAutomaticDispatchZip(booking.service_zip || '', await loadAutomaticDispatchMarkets(sb));
  const { data: rows, error: updateError } = await sb.from('bookings').update({
    ...SAVED_CARD_FIELDS,
    status: 'confirmed',
    payment_method_type: BOOKING_PAYMENT_METHOD.CARD,
    confirmed_at: now().toISOString(),
    confirmed_by: confirmedBy,
    stripe_customer_id: customerId,
    stripe_payment_method_id: paymentMethodId,
    dispatch_paused: dispatchPaused,
    dispatch_status: null,
    needs_manual_dispatch: !automaticDispatch,
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
  })
    .eq('id', booking.id)
    .eq('financial_operation_key', operationKey)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .select('id');
  if (updateError || !rows?.length) {
    await releaseLock(sb, booking.id, operationKey);
    if (await isAlreadyFinalized()) return { ok: true, customerId, paymentMethodId, alreadyFinalized: true, automaticDispatch };
    return {
      ok: false,
      status: updateError ? 503 : 409,
      code: 'SAVED_CARD_STATE_CHANGED',
      error: 'Your card was saved, but the booking changed a moment ago. Reload this page; do not enter the card again.',
    };
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: activity?.eventType || 'payment_switched_to_saved_card',
    actorType,
    actorName,
    description: activity?.description
      || `The booking now uses a saved card. The card hold is placed ${SCHEDULED_AUTHORIZATION_LEAD_DAYS} days before ${booking.date}.${openIntentId ? ' The unfinished payment was cancelled.' : ''}`,
    metadata: activity?.metadata || { setupIntentId: setupIntent.id || null, cancelledPaymentIntentId: openIntentId, confirmedBy },
  }).catch(() => {});

  // 4. Offered now, the same way booking.js offers a saved-card booking.
  if (dispatch && !dispatchPaused && automaticDispatch) {
    try {
      const dispatchBooking = dispatcher || (await import('./_dispatch-internal.js')).dispatchBooking;
      await dispatchBooking(booking.id);
    } catch (error) {
      console.error('[saved-card-switch] dispatch failed:', error?.message || error);
    }
  }
  return { ok: true, customerId, paymentMethodId, automaticDispatch, alreadyFinalized: false };
}

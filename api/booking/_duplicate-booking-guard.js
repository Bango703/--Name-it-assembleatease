// Duplicate-booking guard.
//
// /api/booking creates the booking row before the card is authorized, so a
// declined card leaves a real pending+unpaid booking behind. Nothing cleans it
// up, and the next attempt used to create another one — a customer whose card
// failed three times produced three bookings, three AAE- references, three rows
// in the owner's queue, and three cancellation emails when the owner cleared
// them out.
//
// These helpers decide when it is safe to land a retry on the booking that
// already exists instead of minting a new one. They are pure so the decision
// can be tested without Supabase or Stripe.

import { deriveGuestMutationToken } from '../_payment-security.js';
import { normalizeBookingPaymentMethod } from './_payment-method.js';

// How long after creation an unpaid booking is still considered the same
// checkout attempt rather than a genuine second booking of the same slot.
export const UNPAID_BOOKING_REUSE_WINDOW_MS = 2 * 60 * 60 * 1000;

// A declined card leaves the PaymentIntent in one of these — still confirmable
// with another card, which is exactly what a retry needs.
const REUSABLE_INTENT_STATUSES = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
]);

// The card already went through. Confirming again would authorize a second
// hold on the customer's card.
const AUTHORIZED_INTENT_STATUSES = new Set([
  'requires_capture',
  'succeeded',
  'processing',
]);

/**
 * Is this cart eligible for the reuse path at all?
 *
 * A promo code or an AssembleCash token holds a redemption reservation bound to
 * the original booking ref. Re-pointing one at a different booking is a money
 * change, not a de-duplication, so those carts always take the normal create
 * path and are allowed to duplicate as they did before.
 */
export function cartAllowsBookingReuse({ hasPromo, hasAssembleCash }) {
  return !hasPromo && !hasAssembleCash;
}

/**
 * Is this stored booking row a safe landing spot for the retry?
 *
 * The row must still be unpaid and unassigned, and its stored total — the money
 * truth for that booking — must match what this attempt priced. A mismatch
 * means the cart changed, and reusing the row would charge the wrong amount.
 */
export function isReusableBookingRow(row, { amountCents, giftCardId = null }) {
  if (!row) return false;
  // A gift card paid part of the row (migration 127): the retry must carry the
  // same card, and the full price (card hold plus gift card) must match.
  const giftCents = Number(row.gift_card_applied_cents || 0);
  if (giftCardId || giftCents > 0) {
    if (!giftCardId || row.gift_card_id !== giftCardId || giftCents <= 0) return false;
    if (Number(row.total_price) + giftCents !== Number(amountCents)) return false;
  } else if (Number(row.total_price) !== Number(amountCents)) return false;
  if (row.promo_code) return false;
  if (Number(row.assemblecash_redeemed_cents || 0) > 0) return false;
  if (!row.stripe_payment_intent_id) return false;
  return true;
}

function phoneDigits(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits;
}

function itemKeys(rows) {
  return rows
    .map(row => [
      String(row?.service_category || '').trim(),
      String(row?.item_name || '').trim(),
      Number(row?.quantity),
      Number(row?.item_price),
    ].join('\u0000'))
    .sort();
}

/**
 * May a card retry for a visit past the card window (the saved-card path in
 * api/booking.js) take over this unfinished booking?
 *
 * isReusableBookingRow and the lookup already matched the email, slot,
 * service, address and server total. The takeover keeps the stored row and
 * its booking_items, while the confirmation, the texts and the owner email are
 * built from THIS request. So everything else the customer could have changed
 * between the two attempts must match as well, or the row would keep the
 * first attempt's details under the second attempt's emails: the name, the
 * phone (digits), the notes (trimmed), text-message consent, the service city
 * and ZIP, and the item list (category, name, quantity, unit price; order does
 * not matter). Anything different, or items that could not be read, answers
 * false and the request becomes a new booking, as before the takeover existed.
 *
 * `rowItems` is the stored booking_items rows (null when they could not be
 * read); `request.itemRows` is this request's rows as api/booking.js would
 * insert them (buildBookingItemRows).
 */
export function savedCardRetryMatchesBooking(row, rowItems, request = {}) {
  if (!row || !Array.isArray(rowItems) || !Array.isArray(request.itemRows)) return false;
  if (String(row.customer_name || '').trim() !== String(request.name || '').trim()) return false;
  const storedPhone = phoneDigits(row.customer_phone);
  if (!storedPhone || storedPhone !== phoneDigits(request.phone)) return false;
  if (String(row.details || '').trim() !== String(request.details || '').trim()) return false;
  if (Boolean(row.sms_consent_at) !== (request.smsConsent === true)) return false;
  if (String(row.service_city || '').trim().toLowerCase() !== String(request.city || '').trim().toLowerCase()) return false;
  if (String(row.service_zip || '').trim() !== String(request.zip || '').trim()) return false;
  const stored = itemKeys(rowItems);
  const requested = itemKeys(request.itemRows);
  return stored.length === requested.length && stored.every((key, index) => key === requested[index]);
}

/**
 * The 409 for a retry whose booking's payment went through a moment ago (the
 * Klarna app, or another tab) while the retry held the booking's financial
 * lock. The Stripe webhook leaves a locked booking alone and Stripe does not
 * send that event again, so nothing else would confirm it. The page confirms it
 * through /api/booking-confirmed with this booking id and guest token, the same
 * call a return from the payment page makes: Stripe is checked again there,
 * the booking is confirmed, the confirmation is sent and the job is offered,
 * once. The token is derived exactly as the normal booking response derives it.
 */
export function alreadyAuthorizedRetryBody(row, { email, message }) {
  return {
    error: message,
    code: 'BOOKING_ALREADY_AUTHORIZED',
    ref: row.ref,
    bookingId: row.id,
    paymentIntentId: row.stripe_payment_intent_id || null,
    paymentMethodType: normalizeBookingPaymentMethod(row.payment_method_type),
    guestMutationToken: deriveGuestMutationToken({ bookingId: row.id, ref: row.ref, email }),
  };
}

/**
 * What should happen with the PaymentIntent already attached to that booking?
 *
 * Stripe is the financial truth here, so the intent's own amount is checked
 * against this attempt before anything is reused.
 *
 * @returns {'reuse'|'replace'|'already_authorized'|'unusable'}
 */
export function classifyExistingIntent(intent, { amountCents, paymentMethodType } = {}) {
  if (!intent) return 'unusable';
  if (Number(intent.amount) !== Number(amountCents)) return 'unusable';
  if (AUTHORIZED_INTENT_STATUSES.has(intent.status)) return 'already_authorized';
  const requestedMethod = String(paymentMethodType || '').trim().toLowerCase();
  const intentMethods = Array.isArray(intent.payment_method_types) && intent.payment_method_types.length
    ? intent.payment_method_types
    : ['card'];
  if (requestedMethod && !intentMethods.includes(requestedMethod)) {
    return REUSABLE_INTENT_STATUSES.has(intent.status) || intent.status === 'canceled'
      ? 'replace'
      : 'unusable';
  }
  if (REUSABLE_INTENT_STATUSES.has(intent.status) && intent.client_secret) return 'reuse';
  return 'unusable';
}

import { klarnaDateEligible, klarnaWindowLastDate } from './_booking-window.js';
import { formatCalendarDayLong } from './_appt-date.js';

export const BOOKING_PAYMENT_METHOD = Object.freeze({
  CARD: 'card',
  KLARNA: 'klarna',
});

export function normalizeBookingPaymentMethod(value) {
  const normalized = String(value || BOOKING_PAYMENT_METHOD.CARD).trim().toLowerCase();
  return Object.values(BOOKING_PAYMENT_METHOD).includes(normalized) ? normalized : null;
}

export function isKlarnaEnabled() {
  return String(process.env.KLARNA_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * May a new Klarna payment be taken for this booking? The date rule is
 * Klarna's own window (KLARNA_IMMEDIATE_AUTHORIZATION_DAYS in _booking-window.js),
 * never the card's scheduled-authorization rule. Every verdict carries
 * lastDate, the last Chicago date Klarna is offered for, so a refusal can name
 * it instead of a day count.
 */
export function getKlarnaEligibility({
  enabled = isKlarnaEnabled(),
  quoteRequested = false,
  date = null,
  now = new Date(),
  accountMode = '',
  amountCents = 0,
} = {}) {
  const lastDate = klarnaWindowLastDate(now);
  const verdict = (eligible, reason) => ({ eligible, reason, lastDate });
  if (!enabled) return verdict(false, 'disabled');
  if (quoteRequested) return verdict(false, 'custom_quote');
  if (!klarnaDateEligible(date, now)) return verdict(false, 'future_booking');
  if (String(accountMode || '').trim().toLowerCase() === 'business') {
    return verdict(false, 'business_booking');
  }
  if (!Number.isInteger(Number(amountCents)) || Number(amountCents) <= 0) {
    return verdict(false, 'invalid_amount');
  }
  return verdict(true, null);
}

/**
 * What the customer is told when Klarna is refused (HTTP 409
 * KLARNA_NOT_AVAILABLE from /api/booking). Plain words, the fact and the
 * action: the last date by name, never a day count.
 */
export function klarnaUnavailableMessage(verdict = {}) {
  switch (verdict.reason) {
    case 'future_booking':
      return `Klarna is available for appointments through ${formatCalendarDayLong(verdict.lastDate)}. Choose card to finish booking.`;
    case 'custom_quote':
      return 'Klarna is not available for custom quotes. Choose card to continue.';
    case 'business_booking':
      return 'Klarna is not available for business bookings. Choose card to continue.';
    default:
      return 'Klarna is not available for this booking. Choose card to continue.';
  }
}

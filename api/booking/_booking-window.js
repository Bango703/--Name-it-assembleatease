import { chicagoTodayIso, parseIsoCalendarDate } from './_appt-date.js';

export const BOOKING_WINDOW_DAYS = 30;

/**
 * How early a card hold may be taken. Both numbers together are bounded by the
 * SHORTEST authorization window any card network gives us.
 *
 * Stripe's windows:
 *   Visa merchant-initiated ... 4 days 18 hours (114h)  <- the floor
 *   Visa customer-initiated ... 7 days
 *   Mastercard / Amex / Disc .. 7 days
 *
 * At 6 and 5 both were longer than that floor, so a Visa hold could die before
 * its own appointment. AAE-DVSNHXE4OO was booked Sep 19 for Sep 24 — five days
 * out, inside IMMEDIATE_AUTHORIZATION_DAYS — authorized on the spot, and dead
 * on the 23rd. The Easer worked the 24th and capture failed on a finished job.
 *
 * The two must stay EQUAL. IMMEDIATE decides what skips the cron altogether
 * (see needsScheduledAuthorization), so any value above the scheduled lead
 * re-opens the same hole for bookings taken inside that gap — which is exactly
 * how the incident above bypassed the scheduled path.
 *
 * Two days, not three. Worst case — a long job, the completion buffer, and a
 * late appointment authorized at the previous morning's cron — three days
 * needs 109 of the 114 hours available and leaves five. Two leaves twenty-nine,
 * and still surfaces a dead card about forty-eight hours before an Easer
 * travels. scripts/test-authorization-lead-time.mjs holds the arithmetic and
 * fails with the exact shortfall if either number rises.
 */
export const IMMEDIATE_AUTHORIZATION_DAYS = 2;
export const SCHEDULED_AUTHORIZATION_LEAD_DAYS = 2;

/**
 * How far ahead Klarna is offered: today through today + this many days,
 * counted in Chicago calendar dates. Klarna is authorized at checkout, so this
 * is Klarna's own window and has nothing to do with the card rule above
 * (needsScheduledAuthorization stays the CARD rule; the iOS app, setup-intent
 * and rebook-payment read it that way).
 *
 * Stripe's rule: a Klarna manual-capture payment must be captured by midnight
 * UTC of the 28th calendar day after the charge request, and it cannot be
 * placed again without the customer. klarnaCaptureDeadlineMs in
 * _authorization-window.js counts one day less than that, from the UTC date we
 * recorded the payment.
 *
 * Headroom at 6: the latest booking is the 6-8 PM slot on today+6. Its expected
 * completion (slot start + EXPECTED_COMPLETION_BUFFER_HOURS) is 06:00 Chicago on
 * today+7, at most 12:00 UTC. The conservative deadline is 00:00 UTC on
 * today+27 at the earliest. That leaves about 19.5 days for reschedules,
 * Easer-proposed times, return visits and a late finish, none of which can
 * place a Klarna payment again. scripts/test-klarna-payment-policy.mjs holds
 * the arithmetic and prints the shortfall if this number rises past it.
 *
 * The browser gets this number only from /api/booking-config (klarna.windowDays).
 */
export const KLARNA_IMMEDIATE_AUTHORIZATION_DAYS = 6;

export function addIsoDays(isoDate, days) {
  const parsed = parseIsoCalendarDate(isoDate);
  if (!parsed || !Number.isInteger(days)) return null;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function bookingWindow(now = new Date()) {
  const firstDate = chicagoTodayIso(now);
  return {
    firstDate,
    lastDate: addIsoDays(firstDate, BOOKING_WINDOW_DAYS),
    immediateAuthorizationLastDate: addIsoDays(firstDate, IMMEDIATE_AUTHORIZATION_DAYS),
  };
}

export function validateBookingWindowDate(date, now = new Date()) {
  const requestedDate = parseIsoCalendarDate(date);
  const window = bookingWindow(now);
  if (!requestedDate) return { ok: false, code: 'INVALID_APPOINTMENT_DATE', ...window };
  const requestedIso = requestedDate.toISOString().slice(0, 10);
  return {
    ok: requestedIso >= window.firstDate && requestedIso <= window.lastDate,
    code: requestedIso < window.firstDate ? 'APPOINTMENT_IN_PAST' : 'BOOKING_WINDOW_RESTRICTED',
    requestedDate,
    requestedIso,
    ...window,
  };
}

export function needsScheduledAuthorization(date, now = new Date()) {
  const result = validateBookingWindowDate(date, now);
  return result.ok && result.requestedIso > result.immediateAuthorizationLastDate;
}

export function scheduledAuthorizationDate(date) {
  return addIsoDays(date, -SCHEDULED_AUTHORIZATION_LEAD_DAYS);
}

/** The last Chicago date Klarna is offered for, from today. */
export function klarnaWindowLastDate(now = new Date()) {
  return addIsoDays(chicagoTodayIso(now), KLARNA_IMMEDIATE_AUTHORIZATION_DAYS);
}

/** True when a new Klarna payment may be taken for an appointment on this date. */
export function klarnaDateEligible(date, now = new Date()) {
  const result = validateBookingWindowDate(date, now);
  return result.ok && result.requestedIso <= klarnaWindowLastDate(now);
}

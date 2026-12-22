import { appointmentTimestampMs, chicagoTodayIso } from './_appt-date.js';
import { isSameDayAppointment, SAME_DAY_MIN_LEAD_MINUTES } from '../_source-of-truth.js';

/**
 * The appointment windows a new booking may choose, written exactly as
 * api/booking.js stores and accepts them (en dash). Reschedules use the hyphen
 * form in reschedule.js TIME_SLOTS and normalize, so the two lists differ only
 * in the dash. scripts/test-customer-native-app.mjs fails if this list and the
 * allowedSlots check inside api/booking.js ever disagree.
 */
export const BOOKING_TIME_SLOTS = Object.freeze([
  '8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM', '12:00 PM – 2:00 PM',
  '2:00 PM – 4:00 PM', '4:00 PM – 6:00 PM', '6:00 PM – 8:00 PM',
]);

/**
 * The same-day lead time: a window on today's date (America/Chicago) must
 * start at least SAME_DAY_MIN_LEAD_MINUTES from now, so an Easer can be found
 * and get there. It holds whether or not the same-day FEE is on:
 * SAME_DAY_ENABLED decides only the fee (sameDayFeeForAppointment).
 *
 * 2026-12-22: AAE-CVWDAVDADY was booked at 1:51 PM for the 2:00 PM window the
 * same day. The lead time was applied only when the fee was charged, the fee
 * was off, so only "the window has not started" was checked, and the Easer who
 * accepted at 2:04 PM could only propose the next morning.
 *
 * Other dates are not gated: the latest a booking can be made on one day is
 * still more than the lead time before the next morning's first window.
 */
export function meetsSameDayLeadTime(date, startMs, nowMs = Date.now()) {
  if (!isSameDayAppointment(date, new Date(nowMs))) return true;
  return Number.isFinite(startMs) && startMs - nowMs >= SAME_DAY_MIN_LEAD_MINUTES * 60000;
}

/** The lead time in words ("3 hours"), from the server constant. */
export function sameDayLeadTimeWords(minutes = SAME_DAY_MIN_LEAD_MINUTES) {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${minutes} minutes`;
}

/**
 * The one sentence for a window inside the lead time (code SAME_DAY_LEAD_TIME),
 * said by a new booking, the price check and a customer reschedule. It names
 * no fee and no "same-day" product: the rule holds with the fee off.
 */
export function sameDayLeadTimeMessage() {
  return `Choose an arrival window that starts at least ${sameDayLeadTimeWords()} from now, or another day.`;
}

/**
 * The windows still open on a date: the same two gates api/booking.js applies
 * after the slot list (the start has not passed; a window today keeps the
 * same-day lead time, fee or no fee).
 */
export function openBookingSlots(date, now = new Date()) {
  const nowMs = now.getTime();
  return BOOKING_TIME_SLOTS.filter((slot) => {
    const startMs = appointmentTimestampMs(date, slot);
    if (startMs == null || startMs <= nowMs) return false;
    return meetsSameDayLeadTime(date, startMs, nowMs);
  });
}

export function todayOpenBookingSlots(now = new Date()) {
  const today = chicagoTodayIso(now);
  return { today, slots: openBookingSlots(today, now) };
}

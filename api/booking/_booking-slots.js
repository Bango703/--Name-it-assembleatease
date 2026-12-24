import { appointmentTimestampMs, chicagoTodayIso } from './_appt-date.js';
import { isSameDayAppointment, SAME_DAY_MIN_LEAD_MINUTES } from '../_source-of-truth.js';
import { catalogItemFor, getBookingCatalog } from '../_pricing.js';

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

/**
 * Outdoor structures are booked only in windows that finish in daylight
 * (2026-12-24, backlog LONG-JOB-WINDOWS): a window's start plus the cart's
 * outdoor hours per pro (each outdoor line's high hours times its quantity,
 * added up) must be at or before the month's latest finish. A cart no single
 * visit can hold is told to book separate visits. The
 * rule and the table live once in assets/js/booking-source-of-truth.js
 * (outdoorSlotFits, outdoorLatestFinish), which /book reads to show only those
 * windows. This is the server's check for a new booking and the price check;
 * an app build that offers every window gets this sentence, naming the
 * windows that work. Applies to quote requests too: approval keeps the time.
 * Returns null when the window works.
 */
export function outdoorWindowProblem({ pricing, date, time, now = new Date() } = {}) {
  if (!date || !time || !pricing?.normalizedItems) return null;
  const catalog = getBookingCatalog();
  if (typeof catalog.outdoorCartFits !== 'function' || typeof catalog.laborFor !== 'function') return null;
  const outdoor = [];
  for (const [service, lines] of Object.entries(pricing.normalizedItems)) {
    for (const line of lines || []) {
      const item = catalogItemFor(service, line.name);
      const labor = item?.outdoor === true ? catalog.laborFor(item) : null;
      if (labor) outdoor.push({ item, qty: line.qty, highHours: labor.highHours * Math.max(1, Number(line.qty) || 1) });
    }
  }
  if (!outdoor.length) return null;
  // The whole cart's outdoor hours, quantity included: one visit builds them in turn.
  const fits = (slot) => catalog.outdoorCartFits(date, slot, outdoor);
  if (fits(time)) return null;
  if (!catalog.outdoorCartFitsOneVisit(outdoor, BOOKING_TIME_SLOTS[0])) {
    return { code: 'OUTDOOR_DAYLIGHT_WINDOW', error: catalog.outdoorTooLongForOneVisit, allowedWindows: [] };
  }
  const windows = openBookingSlots(date, now).filter(fits);
  const longest = outdoor.reduce((a, b) => (b.highHours > a.highHours ? b : a));
  return {
    code: 'OUTDOOR_DAYLIGHT_WINDOW',
    error: outdoorWindowMessage(longest.item.name, windows),
    allowedWindows: windows,
  };
}

/** The one sentence for OUTDOOR_DAYLIGHT_WINDOW, naming the windows that work. */
export function outdoorWindowMessage(itemName, windows = []) {
  if (!windows.length) return `For ${itemName}, choose another day.`;
  const list = windows.length === 1
    ? `the ${windows[0]} window`
    : `${windows.slice(0, -1).join(', ')} or ${windows[windows.length - 1]}`;
  return `For ${itemName}, choose ${list}, or another day.`;
}

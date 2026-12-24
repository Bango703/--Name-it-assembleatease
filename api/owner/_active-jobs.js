// ─── What counts as an active job, and what stage it is at ──────────────────
//
// Live Ops showed "1 Active Jobs" directly above "No active jobs right now" on
// 2026-09-22. Both statements came from the same payload. The count was made on
// the server (every operational booking except 'pending') and the list was made
// in the browser (enRoute + arrived + inProgress + awaitingAcceptance), so a
// booking that was confirmed, staffed AND accepted — the healthiest state a job
// reaches before the day itself — was counted by one and shown by neither. The
// owner had to leave Live Ops and open the Bookings page to find his only live
// job.
//
// One rule, one module, one list. The count is the list's length and the stage
// is decided here, so the panel renders a verdict instead of making one
// (Articles 1, 2 and 4).

import { slotStartMinutes } from '../_easer-work-preferences.js';
import { bookingStage, BOOKING_STAGE_INFO } from '../booking/_booking-stage.js';
import { arrivalVerdict, ARRIVAL_VERDICT_FIELDS } from '../_geocode.js';
import { enRouteOwnerView } from '../_en-route-location.js';

// Ordered by what an operator needs to see first: work happening right now,
// then work that is set, then work still waiting on someone.
export const ACTIVE_JOB_STAGE_ORDER = Object.freeze([
  'in_progress',
  'arrived',
  'en_route',
  'scheduled',
  'awaiting_accept',
  'needs_easer',
  'payment_hold',
  'return_visit',
]);

// Stages where the Easer has checked in, so there is an arrival to show.
export const ON_SITE_STAGES = Object.freeze(['arrived', 'in_progress']);

/**
 * Does the row's check-in belong to the visit the row is dated for? A return
 * visit can be scheduled while the job is still arrived or in progress
 * (api/owner/schedule-return-visit.js), and the status stays put: the stage is
 * still arrived or in progress, the row is dated for the return day, and the
 * Easer cannot tap Arrived again, so checked_in_at is the first visit's. It
 * belongs to the return visit only when it came after the return visit was
 * scheduled; with no schedule time recorded, nobody can say, so it is not shown.
 */
export function checkInIsThisVisit(booking) {
  if (booking?.return_visit_required !== true) return true;
  const checkedIn = Date.parse(booking.checked_in_at || '');
  const scheduled = Date.parse(booking.return_visit_scheduled_at || '');
  return Number.isFinite(checkedIn) && Number.isFinite(scheduled) && checkedIn > scheduled;
}

/** Every column the Live Ops arrival verdict reads, for the Live Ops projection. */
export const ACTIVE_JOB_ARRIVAL_FIELDS = Object.freeze([
  ...ARRIVAL_VERDICT_FIELDS, 'return_visit_required', 'return_visit_scheduled_at',
]);

/** The date/time an operator cares about: the return visit when one is open. */
export function operationalDate(booking) {
  return booking?.return_visit_required ? booking.return_visit_date : booking?.date;
}

export function operationalTime(booking) {
  return booking?.return_visit_required ? booking.return_visit_time : booking?.time;
}

/**
 * Which bookings are operational at all: everything that is not cancelled or
 * declined, and not finished — a completed job still counts while it owes a
 * return visit.
 */
export function isOperationalBooking(booking) {
  if (!booking) return false;
  const status = String(booking.status || '');
  if (['cancelled', 'declined'].includes(status)) return false;
  return status !== 'completed' || booking.return_visit_required === true;
}

/**
 * The stage an operator would name out loud. 'scheduled' is the one that had no
 * home before: assigned, accepted, and simply waiting for the day. Decided in
 * booking/_booking-stage.js, the one stage rule every surface shares; an
 * unassigned job whose payment is not ready is 'payment_hold', never 'needs_easer'.
 */
export function activeJobStage(booking) {
  return bookingStage(booking);
}

/**
 * A day's schedule in clock order, by the start of each slot (2026-11-16:
 * comparing slot text put "11:00 AM" above "8:00 AM"). A slot without a
 * readable time goes last; equal starts keep their order.
 */
export function orderByStartTime(rows = []) {
  const start = row => slotStartMinutes(row?.time) ?? 24 * 60;
  return rows.slice().sort((a, b) => start(a) - start(b));
}

/**
 * The list Live Ops shows and counts.
 *
 * Only active stages are listed. A checkout not paid, an open quote or a request
 * not yet confirmed lives in the payment and request panels; a refunded booking
 * is closed. Everything listed is counted, so no job can be counted without
 * being visible. The label is the server's (_stage_label), so the screen never
 * keeps its own.
 *
 * Whether the Easer was at the address is the same verdict the Bookings list
 * carries (arrivalVerdict), shown only while they are on site and only for the
 * visit the row is dated for (checkInIsThisVisit). Live Ops selects the
 * distance and accuracy it needs, never the coordinates.
 *
 * Whether an Easer on the way is sharing their location is the line
 * api/_en-route-location.js decides (enRouteOwnerView), on the en_route stage
 * only, and null when the feature is off or migration 148 is missing. It
 * carries labels, never a coordinate; the map's pins are the only coordinates
 * the owner is sent (buildEnRouteMap).
 *
 * @param {Array} operationalBookings bookings already filtered by isOperationalBooking
 * @param {{ enRouteLocations?: object|null, nowMs?: number }} [options] loadEnRouteLocations' result
 * @returns {Array} each booking with _stage, _stage_label, _stage_kind, _stage_date, _stage_time, _arrival and _en_route
 */
export function buildActiveJobs(operationalBookings = [], { enRouteLocations = null, nowMs = Date.now() } = {}) {
  return operationalBookings
    .map(booking => ({ booking, stage: activeJobStage(booking) }))
    .filter(({ stage }) => ACTIVE_JOB_STAGE_ORDER.includes(stage))
    .map(({ booking, stage }) => ({
      ...booking,
      _stage: stage,
      _stage_label: BOOKING_STAGE_INFO[stage].label,
      _stage_kind: BOOKING_STAGE_INFO[stage].kind,
      _stage_date: operationalDate(booking),
      _stage_time: operationalTime(booking),
      _arrival: ON_SITE_STAGES.includes(stage) && checkInIsThisVisit(booking) ? arrivalVerdict(booking) : null,
      _en_route: stage === 'en_route' ? enRouteOwnerView(booking, enRouteLocations, nowMs) : null,
    }))
    .sort((a, b) => {
      const byStage = ACTIVE_JOB_STAGE_ORDER.indexOf(a._stage) - ACTIVE_JOB_STAGE_ORDER.indexOf(b._stage);
      if (byStage !== 0) return byStage;
      return String(a._stage_date || '').localeCompare(String(b._stage_date || ''));
    });
}

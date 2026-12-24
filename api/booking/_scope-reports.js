// Size reports: an Easer says a job is bigger than the booking says
// (migration 153, owner 2026-12-23). The ONE owner of how a report is read and
// reviewed. The endpoint that files one is api/booking/scope-report.js; the
// owner reviews it through api/owner/easer-signals.js.
//
// What a report does:
//   - holds the booking (dispatch_paused, and needs_manual_dispatch when no
//     Easer holds it), so it is never offered again at the booked price;
//   - keeps the reporter off it (dispatch_exclusions, scope_reported);
//   - a cancellation by the reporter while it is open, or after the owner
//     confirmed it during the same assignment, carries no strike
//     (classifyEaserCancellation). A confirmed report does not carry over to a
//     later assignment of the same job (after a reprice, say);
//   - one report per Easer per booking: after the owner reviewed theirs, the
//     same Easer cannot send another on that job;
//   - a drop while one is open keeps the owner's hold (drop-job.js).
// The owner's review records the decision and never changes the booking's
// dispatch flags: the owner then assigns, sends a price change, or cancels.
//
// Before migration 153 every reader sees "no report" and nothing is blocked.

import { SCOPE_REPORT_STATUS, SCOPE_REPORT_REASONS } from '../_source-of-truth.js';
import { isMissingTableError } from './_dispatch-exclusions.js';

export const SCOPE_REPORTS_TABLE = 'easer_scope_reports';
export const SCOPE_REPORT_BUCKET = 'booking-evidence';
const COLUMNS = 'id, booking_id, reporter_id, reporter_role, reason, brand, model, manual_hours, note, photo_path, status, created_at, reviewed_at, review_note, strike_applied';

/** The label for a report's reason code (Easer and owner see the same words). */
export function scopeReportReasonLabel(code) {
  return SCOPE_REPORT_REASONS.find(r => r.code === code)?.label || 'Bigger than booked';
}

/**
 * A report that excuses its reporter's cancellation: open, or confirmed by the
 * owner and sent during the current assignment (at or after acceptedAt). With
 * no acceptedAt, only an open report counts.
 */
export function reportExcusesCancellation(report, { acceptedAt = null } = {}) {
  if (!report) return false;
  if (report.status === SCOPE_REPORT_STATUS.OPEN) return true;
  if (report.status !== SCOPE_REPORT_STATUS.CONFIRMED) return false;
  const acceptedMs = new Date(acceptedAt || NaN).getTime();
  const createdMs = new Date(report.created_at || NaN).getTime();
  return Number.isFinite(acceptedMs) && Number.isFinite(createdMs) && createdMs >= acceptedMs;
}

async function safeRead(run) {
  try {
    const { data, error } = await run();
    if (!error) return { data, missing: false, error: null };
    if (isMissingTableError(error)) return { data: null, missing: true, error: null };
    return { data: null, missing: false, error: error.message || String(error) };
  } catch (error) {
    return { data: null, missing: false, error: error?.message || String(error) };
  }
}

/** The open report on a booking, if any. { report, missing, error }. */
export async function loadOpenScopeReport(sb, bookingId) {
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select(COLUMNS)
    .eq('booking_id', bookingId).eq('status', SCOPE_REPORT_STATUS.OPEN).limit(1));
  return { report: (r.data || [])[0] || null, missing: r.missing, error: r.error };
}

/**
 * This Easer's latest report on a booking that excuses a cancellation of the
 * current assignment (reportExcusesCancellation), or null. { report, missing, error }.
 */
export async function loadExcusingScopeReport(sb, bookingId, easerId, { acceptedAt = null } = {}) {
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select(COLUMNS)
    .eq('booking_id', bookingId).eq('reporter_id', easerId)
    .in('status', [SCOPE_REPORT_STATUS.OPEN, SCOPE_REPORT_STATUS.CONFIRMED])
    .order('created_at', { ascending: false }).limit(5));
  const report = (r.data || []).find(row => reportExcusesCancellation(row, { acceptedAt })) || null;
  return { report, missing: r.missing, error: r.error };
}

/** This Easer's reports on a booking the owner already reviewed. { rows, missing, error }. */
export async function loadReviewedScopeReports(sb, bookingId, easerId) {
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select('id, status, created_at, reviewed_at')
    .eq('booking_id', bookingId).eq('reporter_id', easerId)
    .in('status', [SCOPE_REPORT_STATUS.CONFIRMED, SCOPE_REPORT_STATUS.REJECTED])
    .limit(5));
  return { rows: r.data || [], missing: r.missing, error: r.error };
}

/** Every report on a booking, newest first (owner). { rows, missing, error }. */
export async function loadBookingScopeReports(sb, bookingId) {
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select(COLUMNS)
    .eq('booking_id', bookingId).order('created_at', { ascending: false }).limit(20));
  return { rows: r.data || [], missing: r.missing, error: r.error };
}

/** Every open report (Live Ops), oldest first. { rows, missing, error }. */
export async function loadOpenScopeReports(sb, { limit = 50 } = {}) {
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select(COLUMNS)
    .eq('status', SCOPE_REPORT_STATUS.OPEN).order('created_at', { ascending: true }).limit(limit));
  return { rows: r.data || [], missing: r.missing, error: r.error };
}

/**
 * This Easer's reports that are open, or confirmed during their current
 * assignment of the job, by booking id (the Easer app). `bookings` are the rows
 * the app shows ({ id, assembler_accepted_at }; an offer has no acceptance).
 * Returns { byBooking: Map(id -> { report, held }), missing }. `held` is the
 * booking's saved dispatch pause; missing is true before migration 153.
 */
export async function loadEaserScopeReportsByBooking(sb, easerId, bookings = []) {
  const acceptedAtById = new Map();
  for (const b of bookings || []) if (b?.id) acceptedAtById.set(b.id, b.assembler_accepted_at || null);
  const ids = [...acceptedAtById.keys()];
  if (!easerId || !ids.length) return { byBooking: new Map(), missing: false };
  const r = await safeRead(() => sb.from(SCOPE_REPORTS_TABLE).select('id, booking_id, status, created_at')
    .eq('reporter_id', easerId).in('booking_id', ids)
    .in('status', [SCOPE_REPORT_STATUS.OPEN, SCOPE_REPORT_STATUS.CONFIRMED])
    .order('created_at', { ascending: false }));
  const reports = new Map();
  for (const row of r.data || []) {
    if (reports.has(row.booking_id)) continue;
    if (reportExcusesCancellation(row, { acceptedAt: acceptedAtById.get(row.booking_id) })) reports.set(row.booking_id, row);
  }
  // Whether each of those jobs is really on hold. Unknown reads as not held,
  // so the app never says "on hold" for a pause it has not seen.
  const paused = new Set();
  if (reports.size) {
    try {
      const { data, error } = await sb.from('bookings').select('id, dispatch_paused').in('id', [...reports.keys()]);
      if (!error) for (const b of data || []) if (b.dispatch_paused === true) paused.add(b.id);
    } catch (_) { /* not held */ }
  }
  const byBooking = new Map([...reports].map(([id, report]) => [id, { report, held: paused.has(id) }]));
  return { byBooking, missing: r.missing };
}

/**
 * What the Easer app shows on a job with a report. Easer words only. "On hold"
 * only when the booking's dispatch pause is saved.
 */
export function easerScopeReportView(entry) {
  const report = entry?.report || null;
  if (!report) return null;
  const held = entry.held === true;
  return {
    status: report.status,
    line: report.status === SCOPE_REPORT_STATUS.CONFIRMED
      ? (held ? 'Your size report is confirmed. The job is on hold while we update it.' : 'Your size report is confirmed. We will let you know when the job changes.')
      : (held ? 'Size report sent. The job is on hold. We will let you know when it changes.' : 'Size report sent. We will let you know when the job changes.'),
  };
}

// Easers kept off one booking (migration 152, owner 2026-12-23).
//
// The ONE owner of who must not be offered a booking again for a reason other
// than having already held an offer on it (that is the offer-history exclusion
// in _dispatch-internal.js, DISPATCH_HISTORY_EXCLUSION_STATUSES). Written by the
// owner's reassign and release, an Easer's time proposal, a drop, a size report
// and an owner assignment the Easer declined or left unanswered for 24 hours
// (cron/stale-booking.js); read by dispatchBooking. An owner removal applies to
// every date; a time proposal only to the date the Easer could not make.
//
// A row applies while it is not cleared and its applies_to_date is null (every
// date) or the booking's date. So "proposed another time" stops applying the
// moment the booking moves to another date, with no write.
//
// Nothing here may block the action that calls it, or dispatch itself: before
// migration 152 (or on any read error) a write is skipped and logged, and the
// reader returns no exclusions, which is exactly the behaviour before the table.

export const DISPATCH_EXCLUSIONS_TABLE = 'dispatch_exclusions';

export const DISPATCH_EXCLUSION_REASONS = Object.freeze({
  OWNER_REMOVED: 'owner_removed',
  PROPOSED_OTHER_TIME: 'proposed_other_time',
  DROPPED: 'dropped',
  SCOPE_REPORTED: 'scope_reported',
  DECLINED_ASSIGNMENT: 'declined_assignment',
});

/** Owner-facing words for each reason (the booking's Dispatch exclusions list). */
export const DISPATCH_EXCLUSION_LABELS = Object.freeze({
  owner_removed: 'You removed them from this job',
  proposed_other_time: 'They proposed another time',
  dropped: 'They gave the job back',
  scope_reported: 'They reported the job is bigger than booked',
  declined_assignment: 'They did not accept your assignment',
});

const ACTORS = new Set(['owner', 'easer', 'system']);

export function isMissingTableError(error) {
  if (!error) return false;
  return ['42P01', 'PGRST205'].includes(error.code)
    || /dispatch_exclusions|easer_scope_reports|schema cache|does not exist/i.test(String(error.message || ''));
}

function dateOnly(value) {
  const s = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Whether one exclusion row keeps its Easer off this booking now. Pure. */
export function exclusionApplies(row, booking) {
  if (!row || row.cleared_at) return false;
  const on = dateOnly(row.applies_to_date);
  if (!on) return true;
  return on === dateOnly(booking?.date);
}

/**
 * Record that an Easer is kept off a booking. Never throws and never blocks the
 * caller. A repeat of an active row is a no-op (unique index, 23505).
 * Returns { ok, recorded, duplicate?, missing?, error? }.
 */
export async function writeDispatchExclusion(sb, { bookingId, easerId, reason, appliesToDate = null, createdBy = 'system', note = null }) {
  if (!bookingId || !easerId) return { ok: false, recorded: false, error: 'bookingId and easerId are required' };
  if (!Object.values(DISPATCH_EXCLUSION_REASONS).includes(reason)) return { ok: false, recorded: false, error: `Unknown exclusion reason: ${reason}` };
  const row = {
    booking_id: bookingId,
    easer_id: easerId,
    reason,
    applies_to_date: dateOnly(appliesToDate),
    created_by: ACTORS.has(createdBy) ? createdBy : 'system',
    note: note ? String(note).slice(0, 500) : null,
  };
  try {
    const { error } = await sb.from(DISPATCH_EXCLUSIONS_TABLE).insert(row);
    if (!error) return { ok: true, recorded: true };
    if (error.code === '23505') return { ok: true, recorded: false, duplicate: true };
    if (isMissingTableError(error)) {
      console.error('[dispatch-exclusions] table missing (migration 152); exclusion not recorded:', reason, bookingId);
      return { ok: false, recorded: false, missing: true };
    }
    console.error('[dispatch-exclusions] write failed:', error.message || error);
    return { ok: false, recorded: false, error: error.message || String(error) };
  } catch (error) {
    console.error('[dispatch-exclusions] write threw:', error?.message || error);
    return { ok: false, recorded: false, error: error?.message || String(error) };
  }
}

/** Clear the active rows matching the filter. Never throws. Returns { ok, cleared, missing?, error? }. */
export async function clearDispatchExclusions(sb, { bookingId, easerId = null, reason = null, exclusionId = null, clearedBy = 'system' }) {
  if (!bookingId && !exclusionId) return { ok: false, cleared: 0, error: 'bookingId or exclusionId is required' };
  try {
    let q = sb.from(DISPATCH_EXCLUSIONS_TABLE)
      .update({ cleared_at: new Date().toISOString(), cleared_by: ACTORS.has(clearedBy) ? clearedBy : 'system' })
      .is('cleared_at', null);
    if (exclusionId) q = q.eq('id', exclusionId);
    if (bookingId) q = q.eq('booking_id', bookingId);
    if (easerId) q = q.eq('easer_id', easerId);
    if (reason) q = q.eq('reason', reason);
    const { data, error } = await q.select('id');
    if (!error) return { ok: true, cleared: (data || []).length };
    if (isMissingTableError(error)) return { ok: false, cleared: 0, missing: true };
    return { ok: false, cleared: 0, error: error.message || String(error) };
  } catch (error) {
    return { ok: false, cleared: 0, error: error?.message || String(error) };
  }
}

/**
 * Every exclusion row on a booking (active and cleared), newest first, for the
 * owner. Never throws. Returns { rows, missing, error }.
 */
export async function loadBookingExclusions(sb, bookingId) {
  try {
    const { data, error } = await sb.from(DISPATCH_EXCLUSIONS_TABLE)
      .select('id, booking_id, easer_id, reason, applies_to_date, note, created_by, created_at, cleared_at, cleared_by')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (!error) return { rows: data || [], missing: false, error: null };
    if (isMissingTableError(error)) return { rows: [], missing: true, error: null };
    return { rows: [], missing: false, error: error.message || String(error) };
  } catch (error) {
    return { rows: [], missing: false, error: error?.message || String(error) };
  }
}

/**
 * The Easers kept off this booking now. Never throws: on a missing table or
 * a read error it returns an empty set with the reason, and dispatch goes on
 * as it did before migration 152.
 * Returns { easerIds: Set, rows, missing, error }.
 */
export async function loadActiveExclusions(sb, booking) {
  const empty = { easerIds: new Set(), rows: [] };
  if (!booking?.id) return { ...empty, missing: false, error: null };
  try {
    const { data, error } = await sb.from(DISPATCH_EXCLUSIONS_TABLE)
      .select('id, easer_id, reason, applies_to_date, cleared_at')
      .eq('booking_id', booking.id)
      .is('cleared_at', null);
    if (error) {
      if (isMissingTableError(error)) return { ...empty, missing: true, error: null };
      return { ...empty, missing: false, error: error.message || String(error) };
    }
    const rows = (data || []).filter(row => exclusionApplies(row, booking));
    return { easerIds: new Set(rows.map(row => row.easer_id).filter(Boolean)), rows, missing: false, error: null };
  } catch (error) {
    return { ...empty, missing: false, error: error?.message || String(error) };
  }
}

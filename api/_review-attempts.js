import { recordOperationalEvents } from './_observability.js';
import { loadReviewAskVerdicts } from './_review-asks.js';
import { loadReviewCredits } from './_reviews-truth.js';

/**
 * _review-attempts.js: reviews that did not save, recorded and shown.
 *
 * 2026-12-24: the owner believed a customer had reviewed an Easer. Nothing
 * could prove otherwise, because a refused or failed submission to
 * api/review.js (a bad or expired link, an email that did not match, a save
 * that failed) left no trace anywhere. A customer who tried and was turned
 * away was invisible (Article 14).
 *
 * Now every refusal after the request is parsed is one operational event,
 * review_submit_refused, with a reason code, the channel (web or app) and the
 * booking id and ref only when the ref resolved to a real booking. Never the
 * customer's email, phone, name or review text.
 *
 * Retries and bots cannot flood it: one event per booking, reason and hour
 * (a stable request_id that operational_events' UNIQUE (request_id,
 * event_type) keeps once), and one per reason and hour for a ref that matched
 * no booking. A recording never changes what the customer is told and never
 * holds the answer longer than REVIEW_REFUSAL_RECORD_BUDGET_MS.
 *
 * The owner reads them in the Reviews panel ("Reviews that did not save",
 * api/owner/reviews.js through loadReviewRefusals), with the reason in their
 * words and the next action.
 */

export const REVIEW_REFUSED_EVENT = 'review_submit_refused';
export const REVIEW_REFUSAL_RECORD_BUDGET_MS = 600;
export const REVIEW_REFUSAL_WINDOW_DAYS = 30;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

// Each reason: what happened, in the owner's words, and the owner's next step
// ('send_link': a fresh review link through Request Review; 'complete_job';
// null: nothing to do on a booking).
export const REVIEW_REFUSAL_REASONS = Object.freeze({
  missing_fields: { owner: 'The form was sent without a rating, email or booking reference.', next: 'send_link' },
  invalid_input: { owner: 'The rating, email or written review did not pass the form checks.', next: 'send_link' },
  bad_link: { owner: 'The page was opened without a working secure review link.', next: 'send_link' },
  link_expired: { owner: 'The secure review link had expired.', next: 'send_link' },
  email_mismatch: { owner: 'The email on the link does not match the booking.', next: 'send_link' },
  not_completed: { owner: 'The job was not marked completed.', next: 'complete_job' },
  already_reviewed: { owner: 'A review was already saved for this booking.', next: null },
  booking_not_found: { owner: 'The booking reference matched no booking.', next: null },
  wrong_account: { owner: 'The app account signed in is not on this booking.', next: 'send_link' },
  save_failed: { owner: 'Our server could not save the review.', next: 'send_link' },
  rate_limited: { owner: 'Too many tries from one connection in a short time.', next: null },
  app_signin: { owner: 'The app sign-in had expired.', next: null },
});

// The owner's next step, in words.
export const REVIEW_REFUSAL_NEXT_TEXT = Object.freeze({
  send_link: 'Send a new review link.',
  complete_job: 'Mark the job completed, then send a review link.',
  none: 'No booking to follow up.',
});

// Reasons where the ref is not looked up: it matched nothing, or the request
// was refused before it was read.
const NO_LOOKUP = new Set(['booking_not_found', 'rate_limited', 'app_signin']);

// This instance's recent keys, so a burst never reaches the database twice.
const recentKeys = new Map();
const RECENT_LIMIT = 500;

export function _resetReviewRefusalMemoryForTests() {
  recentKeys.clear();
}

/** The event's stable request_id: one per booking (or none), reason and hour. */
export function reviewRefusalKey({ bookingId = null, reason, now = Date.now() }) {
  return `review_refused:${bookingId || 'unresolved'}:${reason}:${Math.floor(now / HOUR_MS)}`;
}

/** The event row. Holds no email, phone, name or review text. */
export function reviewRefusalRow({ reason, channel, status, booking = null, now = Date.now() }) {
  const code = REVIEW_REFUSAL_REASONS[reason] ? reason : 'save_failed';
  return {
    request_id: reviewRefusalKey({ bookingId: booking?.id || null, reason: code, now }),
    event_type: REVIEW_REFUSED_EVENT,
    route: '/api/review',
    method: 'POST',
    actor_role: 'customer',
    stage: 'submit',
    status_code: Number(status) || null,
    reason_code: code,
    reason_detail: REVIEW_REFUSAL_REASONS[code].owner,
    mutation_result: 'refused',
    payload: {
      reason: code,
      channel: channel === 'app' ? 'app' : 'web',
      booking_id: booking?.id || null,
      booking_ref: booking?.id ? (booking.ref || null) : null,
    },
  };
}

/**
 * Records one refused submission. Best effort: never throws.
 * booking: the booking the ref resolved to, when the handler has it; else, for
 * a reason that reads the ref, it is looked up here (id and ref only).
 * Returns { recorded, deduped, error }.
 */
export async function recordReviewRefusal(sb, { reason, channel = 'web', status = null, booking = null, ref = null } = {}, {
  now = Date.now(),
  record = recordOperationalEvents,
} = {}) {
  try {
    if (!sb || !REVIEW_REFUSAL_REASONS[reason]) return { recorded: false, deduped: false, error: 'nothing to record' };
    let resolved = booking?.id ? { id: booking.id, ref: booking.ref || null } : null;
    const normalizedRef = String(ref || '').trim().toUpperCase();
    if (!resolved && !NO_LOOKUP.has(reason) && /^[A-Z0-9-]{6,40}$/.test(normalizedRef)) {
      const { data } = await sb.from('bookings').select('id, ref').eq('ref', normalizedRef).maybeSingle();
      if (data?.id) resolved = { id: data.id, ref: data.ref || normalizedRef };
    }
    const row = reviewRefusalRow({ reason, channel, status, booking: resolved, now });
    const seenUntil = recentKeys.get(row.request_id) || 0;
    if (seenUntil > now) return { recorded: false, deduped: true, error: null };
    if (recentKeys.size >= RECENT_LIMIT) recentKeys.clear();
    recentKeys.set(row.request_id, now + HOUR_MS);
    const result = await record(sb, [row], { ignoreDuplicates: true });
    if (result && result.ok === false) {
      recentKeys.delete(row.request_id);
      return { recorded: false, deduped: false, error: result.error || 'not recorded' };
    }
    return { recorded: true, deduped: false, error: null };
  } catch (error) {
    return { recorded: false, deduped: false, error: error?.message || String(error) };
  }
}

/** Waits for a promise at most ms, then moves on. Never throws. */
export async function withinBudget(promise, ms = REVIEW_REFUSAL_RECORD_BUDGET_MS) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  try {
    return await Promise.race([Promise.resolve(promise).catch(error => ({ error: error?.message || String(error) })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answers a refused review with exactly the given status and body, after
 * recording it (bounded by REVIEW_REFUSAL_RECORD_BUDGET_MS). The record can
 * fail or be slow; the answer is the same either way.
 */
export async function refuseReview(sb, res, { status, reason, body, channel, booking = null, ref = null }, options = {}) {
  try {
    await withinBudget(recordReviewRefusal(sb, { reason, channel, status, booking, ref }, options), options.budgetMs ?? REVIEW_REFUSAL_RECORD_BUDGET_MS);
  } catch (_) { /* the customer's answer never depends on the record */ }
  return res.status(status).json(body);
}

const REFUSAL_BOOKING_FIELDS = 'id, ref, service, status, customer_name, customer_email, completed_at, review_requested_at, assembler_id, assembler_name, is_test_booking';

// Deploy-order-safe: review_request_count (migration 064) may not exist.
async function readRefusalBookings(sb, ids) {
  const first = await sb.from('bookings').select(REFUSAL_BOOKING_FIELDS + ', review_request_count').in('id', ids);
  if (first.error && (first.error.code === '42703' || /review_request_count/.test(first.error.message || ''))) {
    return sb.from('bookings').select(REFUSAL_BOOKING_FIELDS).in('id', ids);
  }
  return first;
}

/**
 * The owner's list of reviews that did not save, in the last
 * REVIEW_REFUSAL_WINDOW_DAYS days, newest first: one row per booking and
 * reason (and one per reason for refs that matched no booking). A booking that
 * has a review now is left out and counted in resolvedLater.
 * Returns { rows, resolvedLater, windowDays }. Throws on a failed read.
 */
export async function loadReviewRefusals(sb, { now = Date.now(), days = REVIEW_REFUSAL_WINDOW_DAYS } = {}) {
  const since = new Date(now - days * DAY_MS).toISOString();
  const { data, error } = await sb.from('operational_events')
    .select('request_id, reason_code, status_code, payload, created_at')
    .eq('event_type', REVIEW_REFUSED_EVENT)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) throw new Error(`refused reviews lookup failed: ${error.message || error}`);

  const groups = new Map();
  for (const event of data || []) {
    const reason = REVIEW_REFUSAL_REASONS[event.reason_code] ? event.reason_code : (REVIEW_REFUSAL_REASONS[event.payload?.reason] ? event.payload.reason : null);
    if (!reason) continue;
    const bookingId = event.payload?.booking_id || null;
    const key = `${bookingId || 'unresolved'}|${reason}`;
    const group = groups.get(key) || { bookingId, reason, firstAt: null, lastAt: null, occurrences: 0, channels: new Set() };
    group.occurrences++;
    if (!group.lastAt || event.created_at > group.lastAt) group.lastAt = event.created_at;
    if (!group.firstAt || event.created_at < group.firstAt) group.firstAt = event.created_at;
    group.channels.add(event.payload?.channel === 'app' ? 'app' : 'web');
    groups.set(key, group);
  }

  const bookingIds = [...new Set([...groups.values()].map(g => g.bookingId).filter(Boolean))];
  const bookings = new Map();
  const reviewed = new Set();
  for (let i = 0; i < bookingIds.length; i += 100) {
    const chunk = bookingIds.slice(i, i + 100);
    const [{ data: rows, error: bookingError }, { data: reviewRows, error: reviewError }] = await Promise.all([
      readRefusalBookings(sb, chunk),
      sb.from('reviews').select('booking_id').in('booking_id', chunk),
    ]);
    if (bookingError) throw new Error(`refused reviews booking lookup failed: ${bookingError.message || bookingError}`);
    if (reviewError) throw new Error(`refused reviews review lookup failed: ${reviewError.message || reviewError}`);
    for (const b of rows || []) bookings.set(b.id, b);
    for (const r of reviewRows || []) reviewed.add(r.booking_id);
  }
  const open = [...bookings.values()].filter(b => !reviewed.has(b.id));
  const [verdicts, credits] = await Promise.all([
    open.length ? loadReviewAskVerdicts(sb, open, { now }) : new Map(),
    open.length ? loadReviewCredits(sb, open) : new Map(),
  ]);

  let resolvedLater = 0;
  const rows = [];
  for (const group of groups.values()) {
    if (group.bookingId && reviewed.has(group.bookingId)) { resolvedLater++; continue; }
    const booking = group.bookingId ? bookings.get(group.bookingId) || null : null;
    if (booking?.is_test_booking === true) continue;
    const verdict = booking ? verdicts.get(booking.id) || null : null;
    let next = REVIEW_REFUSAL_REASONS[group.reason].next || 'none';
    if (!booking) next = 'none';
    if (booking && next === 'send_link' && booking.status !== 'completed') next = 'complete_job';
    rows.push({
      bookingId: booking?.id || null,
      ref: booking?.ref || null,
      service: booking?.service || null,
      customer: booking?.customer_name || null,
      easers: booking ? (credits.get(booking.id) || []).map(c => ({ id: c.easerId, name: c.name, role: c.role })) : [],
      reason: group.reason,
      reasonText: REVIEW_REFUSAL_REASONS[group.reason].owner,
      next,
      nextText: REVIEW_REFUSAL_NEXT_TEXT[next],
      firstAt: group.firstAt,
      lastAt: group.lastAt,
      occurrences: group.occurrences,
      channels: [...group.channels].sort(),
      canSend: next === 'send_link' && Boolean(verdict?.canSend) && Boolean(booking?.customer_email),
      blockedReason: next === 'send_link' && verdict && !verdict.canSend ? verdict.blockedReason : null,
      caseWarning: verdict?.caseWarning || null,
      asks: verdict?.asks ?? null,
      maxAsks: verdict?.maxAsks ?? null,
      resend: Boolean(booking?.review_requested_at),
    });
  }
  rows.sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')));
  return { rows, resolvedLater, windowDays: days };
}

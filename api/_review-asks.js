import { POSTJOB_GATE_FIELDS, canSendPostjobMessage, loadPostjobSuppressions } from './_postjob-notifications.js';
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';

/**
 * _review-asks.js: the ONE rule for asking a customer for a review.
 *
 * Read by the automatic sender (api/cron/review-request.js), the owner's
 * "Review requests due" tile (api/owner/monitor.js), the owner's Request Review
 * button (api/review-request.js) and the booking list that draws that button
 * (api/booking/list.js). Before 2026-12-20 the tile had its own rule (completed,
 * never asked) and counted AAE-JMVJPSQXFJ, a booking with an open complaint the
 * cron correctly held; the button ignored open cases, existing reviews and
 * every count (one customer received six asks).
 *
 * The rule:
 * - First ask 2+ days after completion, one follow-up 5+ days later.
 * - A case about the work holds the ask; it goes out after the case closes. Only
 *   cases about the job hold it: an account case, or a support case an Easer or
 *   the system opened (Easer job help, a release request), does not.
 * - Asks stop 30 days after the later of completion and the last closed case.
 * - Never after a review exists. Never more than 3 asks in total, counting the
 *   owner's manual sends.
 */

export const REVIEW_ASK_RULES = Object.freeze({
  FIRST_DELAY_DAYS: 2,
  FOLLOWUP_GAPS: Object.freeze([5]),
  MAX_AUTOMATIC: 2,
  MAX_TOTAL: 3,
  MAX_AGE_DAYS: 30,
});

// Customer review asks as notification_log records them, automatic and manual.
export const REVIEW_ASK_NOTIFICATION_TYPES = Object.freeze(['review_request', 'review_request_1', 'review_request_2', 'review_request_3']);
export const REVIEW_HELD_EVENT = 'review_request_held';

const DAY_MS = 86400000;
const CLOSED_CASE_STATUSES = new Set(['resolved', 'closed']);
const CANDIDATE_LIMIT = 100;

export const REVIEW_ASK_BOOKING_FIELDS = 'id, ref, service, customer_name, customer_email, completed_at, review_requested_at, assembler_id, assembler_name, job_started_at, evidence_requested_at, source, payment_status, status, return_visit_required, is_test_booking, ' + POSTJOB_GATE_FIELDS;

/** Whether an operations case holds the review ask while it is open. */
export function caseHoldsReviewAsk(operationCase = {}) {
  const type = String(operationCase.case_type || '').toLowerCase();
  if (type === 'account') return false;
  const openedBy = String(operationCase.created_by_type || '').toLowerCase();
  if (type === 'support' && (openedBy === 'easer' || openedBy === 'system')) return false;
  // Every other type, and anything unknown, is about the job: hold.
  return true;
}

export function isOpenCase(operationCase = {}) {
  return !CLOSED_CASE_STATUSES.has(String(operationCase.status || '').toLowerCase());
}

function caseClosedAt(operationCase = {}) {
  const at = Date.parse(operationCase.closed_at || operationCase.resolved_at || operationCase.updated_at || '');
  return Number.isFinite(at) ? at : null;
}

/** Per booking: the open case holding the ask, and when the last holding case closed. */
export function summarizeReviewCases(cases = []) {
  const byBooking = new Map();
  for (const c of cases) {
    if (!c?.booking_id || !caseHoldsReviewAsk(c)) continue;
    const entry = byBooking.get(c.booking_id) || { openCase: null, lastClosedAt: null };
    if (isOpenCase(c)) {
      if (!entry.openCase) entry.openCase = { id: c.id || null, caseRef: c.case_ref || null, caseType: c.case_type || null };
    } else {
      const closed = caseClosedAt(c);
      if (closed != null && (entry.lastClosedAt == null || closed > entry.lastClosedAt)) entry.lastClosedAt = closed;
    }
    byBooking.set(c.booking_id, entry);
  }
  return byBooking;
}

/** How many asks the booking already had (stored count or the log, whichever is higher). */
export function askCountOf(booking, loggedAsks = 0) {
  const stored = Number(booking?.review_request_count ?? (booking?.review_requested_at ? 1 : 0)) || 0;
  return Math.max(stored, Number(loggedAsks) || 0);
}

/**
 * The automatic decision for one booking. Pure.
 * ctx: { reviewed:Set, cases:Map (summarizeReviewCases), suppressed:Set,
 *        hasCount:boolean, now:number }
 * Returns { state: 'due'|'held'|'wait'|'done'|'blocked', step?, reason }.
 */
export function reviewAskDecision(booking, ctx) {
  const now = ctx.now ?? Date.now();
  if (ctx.reviewed?.has(booking.id)) return { state: 'done', reason: 'reviewed' };
  const caseInfo = ctx.cases?.get(booking.id) || { openCase: null, lastClosedAt: null };
  const completedAt = Date.parse(booking.completed_at || '');
  if (!Number.isFinite(completedAt)) return { state: 'blocked', reason: 'no_completion_time' };
  const windowStart = Math.max(completedAt, caseInfo.lastClosedAt || 0);
  if (windowStart < now - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS) return { state: 'done', reason: 'window_closed' };

  const count = ctx.hasCount === false
    ? (booking.review_requested_at ? REVIEW_ASK_RULES.MAX_AUTOMATIC : 0)
    : askCountOf(booking);
  if (count >= REVIEW_ASK_RULES.MAX_AUTOMATIC) return { state: 'done', reason: 'automatic_asks_used' };

  // Every gate except the case, so a held ask names only the case.
  const gates = canSendPostjobMessage(booking, { openCases: new Set(), suppressed: ctx.suppressed || new Set() });
  if (!gates) return { state: 'blocked', reason: 'not_eligible' };

  const lastSent = booking.review_requested_at ? Date.parse(booking.review_requested_at) : null;
  const due = count === 0
    ? completedAt <= now - REVIEW_ASK_RULES.FIRST_DELAY_DAYS * DAY_MS
    : lastSent != null && lastSent <= now - REVIEW_ASK_RULES.FOLLOWUP_GAPS[count - 1] * DAY_MS;
  if (!due) return { state: 'wait', reason: 'not_yet' };
  if (caseInfo.openCase) return { state: 'held', step: count + 1, reason: 'open_case', openCase: caseInfo.openCase };
  return { state: 'due', step: count + 1, reason: 'due' };
}

export class ReviewAskPlanError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Cases (any status) for these bookings. Throws ReviewAskPlanError on a failed read. */
export async function loadReviewCases(sb, bookingIds) {
  if (!bookingIds?.length) return [];
  const { data, error } = await sb.from('operations_cases')
    .select('id, case_ref, booking_id, case_type, created_by_type, status, resolved_at, closed_at, updated_at')
    .in('booking_id', bookingIds);
  if (error) throw new ReviewAskPlanError('open_case_lookup_failed', `case lookup failed: ${error.message || error}`);
  return data || [];
}

/**
 * Every completed booking the automatic ask could still reach, decided once.
 * Returns { hasCount, candidates, due:[{booking, step}], held:[{booking, step, openCase}] }.
 * Throws ReviewAskPlanError with code query_failed | review_lookup_failed |
 * open_case_lookup_failed | preferences_failed.
 */
export async function planReviewAsks(sb, { now = Date.now() } = {}) {
  const cutoff = new Date(now - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS).toISOString();

  // Deploy-order-safe: review_request_count (migration 064) may not exist.
  let hasCount = true;
  let { data: recent, error } = await sb.from('bookings')
    .select(REVIEW_ASK_BOOKING_FIELDS + ', review_request_count')
    .eq('status', 'completed')
    .gte('completed_at', cutoff)
    .or(`review_request_count.is.null,review_request_count.lt.${REVIEW_ASK_RULES.MAX_AUTOMATIC}`)
    .limit(CANDIDATE_LIMIT);
  if (error && (error.code === '42703' || /review_request_count/.test(error.message || ''))) {
    hasCount = false;
    ({ data: recent, error } = await sb.from('bookings')
      .select(REVIEW_ASK_BOOKING_FIELDS)
      .eq('status', 'completed')
      .gte('completed_at', cutoff)
      .limit(CANDIDATE_LIMIT));
  }
  if (error) throw new ReviewAskPlanError('query_failed', `booking lookup failed: ${error.message || error}`);
  const byId = new Map((recent || []).map(b => [b.id, b]));

  // Older jobs whose case closed inside the window: the 30 days run from the close.
  const { data: closedCases, error: closedError } = await sb.from('operations_cases')
    .select('booking_id, case_type, created_by_type, status, resolved_at, closed_at, updated_at')
    .not('booking_id', 'is', null)
    .in('status', ['resolved', 'closed'])
    .gte('updated_at', cutoff)
    .limit(200);
  if (closedError) throw new ReviewAskPlanError('open_case_lookup_failed', `closed case lookup failed: ${closedError.message || closedError}`);
  const reopenIds = [...new Set((closedCases || [])
    .filter(c => caseHoldsReviewAsk(c) && (caseClosedAt(c) ?? 0) >= now - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS)
    .map(c => c.booking_id)
    .filter(id => !byId.has(id)))];
  if (reopenIds.length) {
    const older = await sb.from('bookings')
      .select(REVIEW_ASK_BOOKING_FIELDS + (hasCount ? ', review_request_count' : ''))
      .in('id', reopenIds.slice(0, CANDIDATE_LIMIT))
      .eq('status', 'completed');
    if (older.error) throw new ReviewAskPlanError('query_failed', `booking lookup failed: ${older.error.message || older.error}`);
    for (const b of older.data || []) byId.set(b.id, b);
  }

  const candidates = [...byId.values()];
  if (!candidates.length) return { hasCount, candidates, due: [], held: [] };
  const ids = candidates.map(b => b.id);

  const { data: reviewRows, error: reviewError } = await sb.from('reviews').select('booking_id').in('booking_id', ids);
  if (reviewError) throw new ReviewAskPlanError('review_lookup_failed', `review lookup failed: ${reviewError.message || reviewError}`);
  const cases = summarizeReviewCases(await loadReviewCases(sb, ids));
  let suppressed;
  try {
    suppressed = await loadPostjobSuppressions(sb);
  } catch (prefError) {
    throw new ReviewAskPlanError('preferences_failed', `email preferences lookup failed: ${prefError?.message || prefError}`);
  }
  const ctx = { reviewed: new Set((reviewRows || []).map(r => r.booking_id)), cases, suppressed, hasCount, now };

  const due = [];
  const held = [];
  for (const booking of candidates) {
    const decision = reviewAskDecision(booking, ctx);
    if (decision.state === 'due') due.push({ booking, step: decision.step });
    else if (decision.state === 'held') held.push({ booking, step: decision.step, openCase: decision.openCase });
  }
  return { hasCount, candidates, due, held };
}

/** The row the owner sees for a due or held ask. */
export function reviewAskRow({ booking, step, openCase = null }) {
  return {
    bookingId: booking.id,
    ref: booking.ref,
    customer: booking.customer_name || null,
    service: booking.service || null,
    completedAt: booking.completed_at || null,
    ask: step,
    caseRef: openCase?.caseRef || null,
  };
}

/**
 * The manual button's verdict for one booking: whether a review exists, how many
 * asks went out, and the open case holding it. Reads only; never sends.
 * Returns { ok, reviewed, asks, maxAsks, openCase, canSend, blockedCode, blockedReason }
 * or { ok:false, error } when it could not be checked.
 */
export async function reviewAskStatus(sb, booking) {
  const [reviewRes, logRes] = await Promise.all([
    sb.from('reviews').select('id').eq('booking_id', booking.id).limit(1),
    sb.from('notification_log').select('id, status, notification_type')
      .eq('booking_id', booking.id)
      .eq('recipient_type', 'customer')
      .in('notification_type', REVIEW_ASK_NOTIFICATION_TYPES),
  ]);
  if (reviewRes.error) return { ok: false, error: 'Review status could not be checked.' };
  if (logRes.error) return { ok: false, error: 'Earlier review requests could not be counted.' };
  let cases;
  try {
    cases = summarizeReviewCases(await loadReviewCases(sb, [booking.id]));
  } catch {
    return { ok: false, error: 'Open cases could not be checked.' };
  }
  const loggedAsks = (logRes.data || []).filter(row => NOTIFICATION_SUCCESS_STATUSES.includes(row.status)).length;
  return reviewAskVerdict(booking, {
    reviewed: (reviewRes.data || []).length > 0,
    loggedAsks,
    openCase: cases.get(booking.id)?.openCase || null,
  });
}

/** Pure part of reviewAskStatus, shared with the booking list. */
export function reviewAskVerdict(booking, { reviewed, loggedAsks = 0, openCase = null }) {
  const asks = askCountOf(booking, loggedAsks);
  let blockedCode = null;
  let blockedReason = null;
  if (reviewed) {
    blockedCode = 'REVIEW_EXISTS';
    blockedReason = 'This customer already left a review.';
  } else if (asks >= REVIEW_ASK_RULES.MAX_TOTAL) {
    blockedCode = 'REVIEW_ASK_LIMIT';
    blockedReason = `This customer was asked ${asks} times. No more review requests can be sent.`;
  }
  return {
    ok: true,
    reviewed: Boolean(reviewed),
    asks,
    maxAsks: REVIEW_ASK_RULES.MAX_TOTAL,
    openCase,
    canSend: !blockedCode,
    blockedCode,
    blockedReason,
    caseWarning: openCase
      ? `This booking has an open case${openCase.caseRef ? ` (${openCase.caseRef})` : ''}. The automatic request waits until it closes.`
      : null,
  };
}

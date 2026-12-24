import { POSTJOB_GATE_FIELDS, postjobBlockReason, loadPostjobSuppressions } from './_postjob-notifications.js';
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';
import { loadContactBlocks, matchContactBlock } from './_contact-blocks.js';
import { ownerEmail } from './_email.js';
import { loadReviewCredits } from './_reviews-truth.js';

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
 * - A complaint case holds the ask; it goes out after the case closes. Dispute,
 *   damage, quality, late-arrival, no-show and missing-hardware cases always
 *   hold it; a support, payment or safety case holds it when the customer (or
 *   the owner, for the customer) raised it. Account cases, and cases an Easer,
 *   the system or Stripe raised (Easer job help, a release request, a card
 *   problem), do not.
 * - Asks stop 30 days after the later of completion and the last closed case.
 * - Never after a review exists. Never more than 3 asks in total, counting the
 *   owner's manual sends.
 * - An ask counts once the provider took it, whoever recorded it: the stored
 *   count or notification_log, whichever is higher, for the cron, the tile and
 *   the button alike (loadReviewAskLog). A queued ask the retry worker delivers
 *   later is counted from its log row the moment it goes out.
 * - Each automatic ask has a delivery key (reviewAskKey). A key the sender
 *   refused for good (failed without retry, cancelled, expired) is tried once
 *   more under a second key; after that, or at once when the address bounced,
 *   the customer marked mail as spam, or the outcome is unknown, the ask is
 *   "not sent": never due again, shown to the owner with its reason, and
 *   written on the booking timeline once.
 * - A customer on the owner's block list is never due.
 */

export const REVIEW_ASK_RULES = Object.freeze({
  FIRST_DELAY_DAYS: 2,
  FOLLOWUP_GAPS: Object.freeze([5]),
  MAX_AUTOMATIC: 2,
  MAX_TOTAL: 3,
  MAX_AGE_DAYS: 30,
  // The daily sender's start time drifts by seconds to minutes. An ask whose
  // due time falls inside a run's hour goes out on that run, so the date the
  // owner sees (reviewRunForDueAt) is the date it is sent, whatever second the
  // run starts. The sender, the panel and the retry worker all read it here.
  RUN_TOLERANCE_MS: 60 * 60 * 1000,
});
export const REVIEW_ASK_RUN_TOLERANCE_MS = REVIEW_ASK_RULES.RUN_TOLERANCE_MS;

// Customer review asks as notification_log records them, automatic and manual.
export const REVIEW_ASK_NOTIFICATION_TYPES = Object.freeze(['review_request', 'review_request_1', 'review_request_2', 'review_request_3']);
export const REVIEW_HELD_EVENT = 'review_request_held';
export const REVIEW_NOT_SENT_EVENT = 'review_request_not_sent';
// Delivery keys per automatic ask: the first, and one more after a refusal.
export const REVIEW_ASK_KEY_ATTEMPTS = 2;

/** The automatic ask's delivery key. Attempt 1 keeps the original key shape. */
export function reviewAskKey(bookingId, step, attempt = 1) {
  return attempt > 1 ? `review:${bookingId}:${step}:${attempt}` : `review:${bookingId}:${step}`;
}

// Outcomes the outside world decided: never sent again automatically.
const FINAL_REFUSALS = Object.freeze({
  bounced: 'the email bounced',
  complained: 'the customer marked an earlier email as spam',
  uncertain: 'the last attempt has an unknown outcome',
});

const DAY_MS = 86400000;
const CLOSED_CASE_STATUSES = new Set(['resolved', 'closed']);
const CANDIDATE_LIMIT = 100;

export const REVIEW_ASK_BOOKING_FIELDS = 'id, ref, service, customer_name, customer_email, completed_at, review_requested_at, assembler_id, assembler_name, job_started_at, evidence_requested_at, source, payment_status, status, return_visit_required, is_test_booking, ' + POSTJOB_GATE_FIELDS;

// Case types that are complaints about the job whoever opened them.
const COMPLAINT_CASE_TYPES = new Set(['dispute', 'damage', 'quality', 'late_arrival', 'no_show', 'missing_hardware']);

/** Whether an operations case holds the review ask while it is open. */
export function caseHoldsReviewAsk(operationCase = {}) {
  const type = String(operationCase.case_type || '').toLowerCase();
  if (type === 'account') return false;
  // A complaint type, or a case whose type is not recorded: hold.
  if (!type || COMPLAINT_CASE_TYPES.has(type)) return true;
  // Support, payment, safety: a complaint when the customer raised it, or the
  // owner for them. Not when an Easer, the system or Stripe did.
  const openedBy = String(operationCase.created_by_type || '').toLowerCase();
  return !openedBy || openedBy === 'customer' || openedBy === 'owner';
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
 * Per booking, what notification_log says about its asks. Pure over rows of
 * notification_log (customer, REVIEW_ASK_NOTIFICATION_TYPES).
 * Returns Map(bookingId -> { sent, lastSentAt, steps: Map(step -> { success,
 * pending, refused, refusedReason, finalReason }) }).
 */
export function summarizeReviewAskLog(rows = [], now = Date.now()) {
  const byBooking = new Map();
  for (const row of rows || []) {
    if (!row?.booking_id) continue;
    if (row.recipient_type && row.recipient_type !== 'customer') continue;
    const entry = byBooking.get(row.booking_id) || { sent: 0, lastSentAt: null, steps: new Map() };
    const success = NOTIFICATION_SUCCESS_STATUSES.includes(row.status);
    if (success) {
      entry.sent++;
      const at = Date.parse(row.sent_at || '');
      if (Number.isFinite(at) && (entry.lastSentAt == null || at > entry.lastSentAt)) entry.lastSentAt = at;
    }
    const match = /^review_request_(\d+)$/.exec(String(row.notification_type || ''));
    if (match) {
      const step = Number(match[1]);
      const info = entry.steps.get(step) || { success: false, pending: false, refused: 0, refusedReason: null, finalReason: null };
      const expired = Date.parse(row.send_expires_at || '') <= now;
      if (success) info.success = true;
      else if (FINAL_REFUSALS[row.status]) info.finalReason = row.error_text || FINAL_REFUSALS[row.status];
      else if (row.status === 'cancelled' || (row.status === 'failed' && !row.next_attempt_at) || expired) {
        info.refused++;
        info.refusedReason = row.error_text || row.status;
      } else info.pending = true;
      entry.steps.set(step, info);
    }
    byBooking.set(row.booking_id, entry);
  }
  return byBooking;
}

/** The customer review asks notification_log holds for these bookings. Throws ReviewAskPlanError. */
export async function loadReviewAskLog(sb, bookingIds, { now = Date.now() } = {}) {
  if (!bookingIds?.length) return new Map();
  const { data, error } = await sb.from('notification_log')
    .select('booking_id, recipient_type, notification_type, status, error_text, next_attempt_at, send_expires_at, sent_at')
    .in('booking_id', bookingIds)
    .eq('recipient_type', 'customer')
    .in('notification_type', REVIEW_ASK_NOTIFICATION_TYPES);
  if (error) throw new ReviewAskPlanError('ask_log_failed', 'Earlier review requests could not be counted.');
  return summarizeReviewAskLog(data || [], now);
}

/**
 * The automatic decision for one booking. Pure.
 * ctx: { reviewed:Set, cases:Map (summarizeReviewCases), suppressed:Set,
 *        hasCount:boolean, now:number, log:Map (summarizeReviewAskLog) }
 * Returns { state: 'due'|'held'|'wait'|'done'|'blocked'|'not_sent', step?, attempt?, reason }.
 */
export function reviewAskDecision(booking, ctx) {
  const now = ctx.now ?? Date.now();
  if (ctx.reviewed?.has(booking.id)) return { state: 'done', reason: 'reviewed' };
  const caseInfo = ctx.cases?.get(booking.id) || { openCase: null, lastClosedAt: null };
  const completedAt = Date.parse(booking.completed_at || '');
  if (!Number.isFinite(completedAt)) return { state: 'blocked', reason: 'no_completion_time' };
  // While a case holds the ask, its window has not started: it runs from the close.
  const windowStart = Math.max(completedAt, caseInfo.lastClosedAt || 0);
  if (!caseInfo.openCase && windowStart < now - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS) return { state: 'done', reason: 'window_closed' };

  const logged = ctx.log?.get(booking.id) || null;
  const count = ctx.hasCount === false
    ? Math.max(booking.review_requested_at ? REVIEW_ASK_RULES.MAX_AUTOMATIC : 0, logged?.sent || 0)
    : askCountOf(booking, logged?.sent || 0);
  if (count >= REVIEW_ASK_RULES.MAX_AUTOMATIC) return { state: 'done', reason: 'automatic_asks_used' };

  // Every gate except the case, so a held ask names only the case.
  const gate = postjobBlockReason(booking, { openCases: new Set(), suppressed: ctx.suppressed || new Set() });
  if (gate) return { state: 'blocked', reason: 'not_eligible', gate };

  const stored = booking.review_requested_at ? Date.parse(booking.review_requested_at) : null;
  const lastSent = [stored, logged?.lastSentAt].filter(Number.isFinite).reduce((a, b) => Math.max(a, b), -Infinity);
  // When the next ask becomes due (the sender sends it on its next run after).
  const dueAt = count === 0
    ? completedAt + REVIEW_ASK_RULES.FIRST_DELAY_DAYS * DAY_MS
    : (Number.isFinite(lastSent) ? lastSent + REVIEW_ASK_RULES.FOLLOWUP_GAPS[count - 1] * DAY_MS : null);
  const due = dueAt != null && dueAt <= now + REVIEW_ASK_RUN_TOLERANCE_MS;
  if (!due) return { state: 'wait', reason: 'not_yet', nextAt: dueAt, windowStart };
  const step = count + 1;
  if (caseInfo.openCase) return { state: 'held', step, reason: 'open_case', openCase: caseInfo.openCase };
  const attempts = logged?.steps.get(step) || null;
  if (attempts?.finalReason) return { state: 'not_sent', step, reason: attempts.finalReason };
  if ((attempts?.refused || 0) >= REVIEW_ASK_KEY_ATTEMPTS) return { state: 'not_sent', step, reason: attempts.refusedReason || 'the sender refused it' };
  return { state: 'due', step, attempt: (attempts?.refused || 0) + 1, reason: 'due' };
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

/** Customers on the owner's block list never get an automatic ask. Fails open, like sendEmail. */
async function blockedCustomerEmails(sb, bookings) {
  const state = await loadContactBlocks(sb);
  const blocked = new Set();
  if (!state.blocks?.length) return blocked;
  for (const b of bookings) {
    const email = String(b.customer_email || '').trim().toLowerCase();
    if (email && matchContactBlock(state.blocks, email, { ownerAddress: ownerEmail() })) blocked.add(email);
  }
  return blocked;
}

/**
 * Every completed booking the automatic ask could still reach, decided once.
 * Returns { hasCount, candidates, due:[{booking, step, attempt, lastAttempt}],
 * held:[{booking, step, openCase}], notSent:[{booking, step, reason}],
 * unrecorded:[{booking, asks, lastSentAt}] } (unrecorded: asks the log has and
 * the booking does not, for the sender to write down).
 * Throws ReviewAskPlanError with code query_failed | review_lookup_failed |
 * open_case_lookup_failed | preferences_failed | ask_log_failed.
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

  // Older jobs a case still holds, or whose case closed inside the window (the
  // 30 days run from the close). A held ask stays on the owner's list however
  // long the case stays open.
  const [{ data: closedCases, error: closedError }, { data: openCases, error: openError }] = await Promise.all([
    sb.from('operations_cases')
      .select('booking_id, case_type, created_by_type, status, resolved_at, closed_at, updated_at')
      .not('booking_id', 'is', null)
      .in('status', ['resolved', 'closed'])
      .gte('updated_at', cutoff)
      .limit(200),
    sb.from('operations_cases')
      .select('booking_id, case_type, created_by_type, status')
      .not('booking_id', 'is', null)
      .not('status', 'in', '("resolved","closed")')
      .limit(200),
  ]);
  if (closedError || openError) {
    const failure = closedError || openError;
    throw new ReviewAskPlanError('open_case_lookup_failed', `case lookup failed: ${failure.message || failure}`);
  }
  const olderIds = [...new Set([
    ...(closedCases || []).filter(c => !isOpenCase(c) && caseHoldsReviewAsk(c) && (caseClosedAt(c) ?? 0) >= now - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS),
    ...(openCases || []).filter(c => isOpenCase(c) && caseHoldsReviewAsk(c)),
  ].map(c => c.booking_id).filter(id => id && !byId.has(id)))];
  if (olderIds.length) {
    const older = await sb.from('bookings')
      .select(REVIEW_ASK_BOOKING_FIELDS + (hasCount ? ', review_request_count' : ''))
      .in('id', olderIds.slice(0, CANDIDATE_LIMIT))
      .eq('status', 'completed');
    if (older.error) throw new ReviewAskPlanError('query_failed', `booking lookup failed: ${older.error.message || older.error}`);
    for (const b of older.data || []) byId.set(b.id, b);
  }

  const candidates = [...byId.values()];
  if (!candidates.length) return { hasCount, candidates, due: [], held: [], notSent: [], unrecorded: [] };
  const ids = candidates.map(b => b.id);

  const { data: reviewRows, error: reviewError } = await sb.from('reviews').select('booking_id').in('booking_id', ids);
  if (reviewError) throw new ReviewAskPlanError('review_lookup_failed', `review lookup failed: ${reviewError.message || reviewError}`);
  const cases = summarizeReviewCases(await loadReviewCases(sb, ids));
  const log = await loadReviewAskLog(sb, ids, { now });
  let suppressed;
  try {
    suppressed = new Set([...await loadPostjobSuppressions(sb), ...await blockedCustomerEmails(sb, candidates)]);
  } catch (prefError) {
    throw new ReviewAskPlanError('preferences_failed', `email preferences lookup failed: ${prefError?.message || prefError}`);
  }
  const ctx = { reviewed: new Set((reviewRows || []).map(r => r.booking_id)), cases, suppressed, hasCount, now, log };

  const due = [];
  const held = [];
  const notSent = [];
  const unrecorded = [];
  for (const booking of candidates) {
    const decision = reviewAskDecision(booking, ctx);
    if (decision.state === 'due') due.push({ booking, step: decision.step, attempt: decision.attempt, lastAttempt: decision.attempt >= REVIEW_ASK_KEY_ATTEMPTS });
    else if (decision.state === 'held') held.push({ booking, step: decision.step, openCase: decision.openCase });
    else if (decision.state === 'not_sent') notSent.push({ booking, step: decision.step, reason: decision.reason });
    const logged = log.get(booking.id);
    if (logged?.sent && logged.sent > askCountOf(booking)) {
      unrecorded.push({ booking, asks: logged.sent, lastSentAt: logged.lastSentAt != null ? new Date(logged.lastSentAt).toISOString() : null });
    }
  }
  return { hasCount, candidates, due, held, notSent, unrecorded };
}

/** The row the owner sees for a due, held or not-sent ask. */
export function reviewAskRow({ booking, step, openCase = null, reason = null }) {
  return {
    bookingId: booking.id,
    ref: booking.ref,
    customer: booking.customer_name || null,
    service: booking.service || null,
    completedAt: booking.completed_at || null,
    ask: step,
    caseRef: openCase?.caseRef || null,
    ...(reason ? { reason } : {}),
  };
}

/**
 * The manual button's verdict for each booking: whether a review exists, how
 * many asks went out (the stored count or the log, whichever is higher, the
 * same count the automatic sender uses) and the open case holding the ask.
 * One batched read for the owner's booking list (api/booking/list.js) and the
 * send itself (reviewAskStatus). Reads only. Throws when a source cannot be
 * read; the email preference and block lists are only used to word the case
 * warning, so an unreadable one leaves that sentence out instead.
 */
export async function loadReviewAskVerdicts(sb, bookings = [], { now = Date.now() } = {}) {
  const ids = [...new Set((bookings || []).map(b => b?.id).filter(Boolean))];
  const verdicts = new Map();
  if (!ids.length) return verdicts;
  const { data: reviewRows, error: reviewError } = await sb.from('reviews').select('booking_id').in('booking_id', ids);
  if (reviewError) throw new ReviewAskPlanError('review_lookup_failed', 'Review status could not be checked.');
  const log = await loadReviewAskLog(sb, ids, { now });
  const cases = summarizeReviewCases(await loadReviewCases(sb, ids));
  const reviewed = new Set((reviewRows || []).map(row => row.booking_id));
  const anyOpenCase = ids.some(id => cases.get(id)?.openCase);
  let suppressed = null;
  if (anyOpenCase) {
    try {
      suppressed = new Set([...await loadPostjobSuppressions(sb), ...await blockedCustomerEmails(sb, bookings.filter(Boolean))]);
    } catch {
      suppressed = null;
    }
  }
  for (const booking of bookings) {
    if (!booking?.id) continue;
    const openCase = cases.get(booking.id)?.openCase || null;
    const automatic = openCase && suppressed
      ? reviewAskDecision(booking, { reviewed, cases, suppressed, hasCount: true, now, log }).state
      : null;
    verdicts.set(booking.id, reviewAskVerdict(booking, {
      reviewed: reviewed.has(booking.id),
      loggedAsks: log.get(booking.id)?.sent || 0,
      openCase,
      automatic,
    }));
  }
  return verdicts;
}

/**
 * The verdict for one booking, for the send (api/review-request.js) and the
 * retry worker. Returns the verdict, or { ok:false, error } when it could not
 * be checked (the caller then sends nothing).
 */
export async function reviewAskStatus(sb, booking) {
  try {
    const verdicts = await loadReviewAskVerdicts(sb, [booking]);
    return verdicts.get(booking.id) || { ok: false, error: 'Review status could not be checked.' };
  } catch (error) {
    if (error instanceof ReviewAskPlanError && error.code === 'open_case_lookup_failed') return { ok: false, error: 'Open cases could not be checked.' };
    return { ok: false, error: error?.message || 'Review status could not be checked.' };
  }
}

// What the case warning adds about the automatic ask, by its decision state.
function automaticAskNote(state) {
  if (state === 'held' || state === 'wait') return ' The automatic request waits until it closes.';
  if (state === 'done') return ' No automatic request is left.';
  return '';
}

/**
 * Pure part of reviewAskStatus, shared with the booking list. `automatic` is
 * the automatic sender's decision state for the booking (reviewAskDecision),
 * when it is known; the warning only promises an automatic ask that is left.
 */
export function reviewAskVerdict(booking, { reviewed, loggedAsks = 0, openCase = null, automatic = null }) {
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
      ? `This booking has an open case${openCase.caseRef ? ` (${openCase.caseRef})` : ''}.${automaticAskNote(automatic)}`
      : null,
  };
}

// ── Review status by job (owner's Reviews panel) ─────────────────────────────
//
// 2026-12-24: the owner believed a customer had reviewed an Easer. No review
// existed: one ask was held by an open case and went out days later, the other
// job's first ask was not due yet. Nothing on the dashboard said so. This is
// that answer, per completed job, from the same decision the sender makes.

// The automatic sender runs daily at this hour, UTC (vercel.json
// "/api/cron/review-request" "0 14 * * *"; scripts/test-review-attempts-visible.mjs
// fails if they part).
export const REVIEW_ASK_RUN_HOUR_UTC = 14;
export const REVIEW_STATUS_WINDOW_DAYS = 60;
const STATUS_LIMIT = 1000;

/** The sender's first run at or after a time. */
export function nextReviewRunAt(at) {
  const t = Number(at);
  if (!Number.isFinite(t)) return null;
  const run = new Date(t);
  run.setUTCHours(REVIEW_ASK_RUN_HOUR_UTC, 0, 0, 0);
  if (run.getTime() < t) run.setUTCDate(run.getUTCDate() + 1);
  return run.getTime();
}

/** The run that sends an ask due at a time: the first run whose hour holds it. */
export function reviewRunForDueAt(dueAt) {
  const t = Number(dueAt);
  if (!Number.isFinite(t)) return null;
  return nextReviewRunAt(t - REVIEW_ASK_RUN_TOLERANCE_MS);
}

// Why a post-job gate stops the ask, in the owner's words.
export const REVIEW_GATE_TEXT = Object.freeze({
  not_completed: 'the job is not completed',
  test_booking: 'test booking',
  return_visit: 'a return visit is still due',
  payout_paused: 'the Easer payout is paused',
  card_dispute: 'the card payment is disputed',
  damage_review: 'a damage report is under review',
  no_email: 'no customer email on the booking',
  open_case: 'an open case',
  unsubscribed: 'the customer unsubscribed from these emails',
});

/**
 * The review state of one completed job. Pure.
 * ctx: { review (row or null), cases:Map, log:Map, suppressed:Set, hasCount, now }
 * Returns { state, asks, lastAskedAt, nextAskAt, reason, caseRef, review }.
 * state: reviewed | held | due | waiting | not_sent | asks_used | window_closed
 */
export function reviewJobStatus(booking, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const logged = ctx.log?.get(booking.id) || null;
  const asks = askCountOf(booking, logged?.sent || 0);
  const stored = Date.parse(booking.review_requested_at || '');
  const lastAsked = [stored, logged?.lastSentAt].filter(Number.isFinite).reduce((a, b) => Math.max(a, b), -Infinity);
  const base = {
    asks,
    lastAskedAt: Number.isFinite(lastAsked) ? new Date(lastAsked).toISOString() : null,
    nextAskAt: null,
    reason: null,
    caseRef: null,
    review: null,
  };
  if (ctx.review) {
    return {
      ...base,
      state: 'reviewed',
      review: { rating: Number(ctx.review.rating) || null, at: ctx.review.created_at || null, approved: ctx.review.approved === true },
    };
  }
  const openCase = ctx.cases?.get(booking.id)?.openCase || null;
  const decision = reviewAskDecision(booking, {
    reviewed: new Set(), cases: ctx.cases, suppressed: ctx.suppressed, hasCount: ctx.hasCount, now, log: ctx.log,
  });
  const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  if (decision.state === 'held' || (decision.state === 'wait' && openCase)) {
    return { ...base, state: 'held', caseRef: openCase?.caseRef || null };
  }
  if (decision.state === 'due') return { ...base, state: 'due', nextAskAt: iso(nextReviewRunAt(now)) };
  if (decision.state === 'wait') {
    const run = reviewRunForDueAt(decision.nextAt);
    // The window closes before that run: no automatic ask is left to promise.
    if (run != null && Number.isFinite(decision.windowStart)
        && decision.windowStart < run - REVIEW_ASK_RULES.MAX_AGE_DAYS * DAY_MS) {
      return { ...base, state: 'asks_used' };
    }
    return { ...base, state: 'waiting', nextAskAt: iso(run) };
  }
  if (decision.state === 'not_sent') return { ...base, state: 'not_sent', reason: String(decision.reason || 'reason unknown') };
  if (decision.state === 'blocked') {
    const reason = decision.reason === 'no_completion_time'
      ? 'no completion time on the booking'
      : (REVIEW_GATE_TEXT[decision.gate] || 'the booking is not eligible');
    return { ...base, state: 'not_sent', reason };
  }
  if (decision.reason === 'window_closed') return { ...base, state: 'window_closed' };
  return { ...base, state: 'asks_used' };
}

// Owner words for each state. The row's own facts (dates, counts) are added
// by the panel from the row; these are the fixed parts.
export const REVIEW_STATUS_LABELS = Object.freeze({
  reviewed: 'Reviewed',
  held: 'Held by an open case',
  due: 'Request due',
  waiting: 'Waiting for the next request',
  not_sent: 'Not sent',
  asks_used: 'No automatic request left',
  window_closed: 'Request window closed',
});

async function inChunks(ids, read) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) out.push(...(await read(ids.slice(i, i + 100))));
  return out;
}

/**
 * Every completed, non-test job in the last REVIEW_STATUS_WINDOW_DAYS days with
 * the Easers it credits and its review state (reviewJobStatus), newest first.
 * easerId: only the jobs that Easer worked. The count is the list's length;
 * easers lists every Easer on any job in the window, with their job count.
 * Returns { rows, easers, windowDays, truncated }. Throws ReviewAskPlanError.
 */
export async function reviewStatusByJob(sb, { now = Date.now(), easerId = null, days = REVIEW_STATUS_WINDOW_DAYS } = {}) {
  const since = new Date(now - days * DAY_MS).toISOString();
  let hasCount = true;
  const select = fields => sb.from('bookings')
    .select(fields)
    .eq('status', 'completed')
    .gte('completed_at', since)
    .order('completed_at', { ascending: false })
    .limit(STATUS_LIMIT);
  let { data, error } = await select(REVIEW_ASK_BOOKING_FIELDS + ', review_request_count');
  if (error && (error.code === '42703' || /review_request_count/.test(error.message || ''))) {
    hasCount = false;
    ({ data, error } = await select(REVIEW_ASK_BOOKING_FIELDS));
  }
  if (error) throw new ReviewAskPlanError('query_failed', `booking lookup failed: ${error.message || error}`);
  const bookings = (data || []).filter(b => b.is_test_booking !== true);
  if (!bookings.length) return { rows: [], easers: [], windowDays: days, truncated: false };
  const ids = bookings.map(b => b.id);

  const reviews = await inChunks(ids, async chunk => {
    const { data: rows, error: reviewError } = await sb.from('reviews').select('booking_id, rating, approved, created_at').in('booking_id', chunk);
    if (reviewError) throw new ReviewAskPlanError('review_lookup_failed', `review lookup failed: ${reviewError.message || reviewError}`);
    return rows || [];
  });
  const cases = summarizeReviewCases(await inChunks(ids, chunk => loadReviewCases(sb, chunk)));
  const log = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    for (const [id, entry] of await loadReviewAskLog(sb, ids.slice(i, i + 100), { now })) log.set(id, entry);
  }
  let suppressed;
  try {
    suppressed = new Set([...await loadPostjobSuppressions(sb), ...await blockedCustomerEmails(sb, bookings)]);
  } catch (prefError) {
    throw new ReviewAskPlanError('preferences_failed', `email preferences lookup failed: ${prefError?.message || prefError}`);
  }
  let credits;
  try {
    credits = await loadReviewCredits(sb, bookings);
  } catch (creditError) {
    throw new ReviewAskPlanError('crew_lookup_failed', `crew lookup failed: ${creditError?.message || creditError}`);
  }
  const reviewByBooking = new Map();
  for (const r of reviews) if (!reviewByBooking.has(r.booking_id)) reviewByBooking.set(r.booking_id, r);

  const all = bookings.map(booking => {
    const status = reviewJobStatus(booking, { review: reviewByBooking.get(booking.id) || null, cases, log, suppressed, hasCount, now });
    const verdict = reviewAskVerdict(booking, {
      reviewed: reviewByBooking.has(booking.id),
      loggedAsks: log.get(booking.id)?.sent || 0,
      openCase: cases.get(booking.id)?.openCase || null,
    });
    return {
      bookingId: booking.id,
      ref: booking.ref,
      service: booking.service || null,
      customer: booking.customer_name || null,
      completedAt: booking.completed_at || null,
      easers: (credits.get(booking.id) || []).map(c => ({ id: c.easerId, name: c.name, role: c.role })),
      ...status,
      label: REVIEW_STATUS_LABELS[status.state],
      canSend: verdict.canSend && Boolean(booking.customer_email),
      blockedReason: verdict.canSend ? (booking.customer_email ? null : 'No customer email on this booking.') : verdict.blockedReason,
      caseWarning: verdict.caseWarning,
      resend: Boolean(booking.review_requested_at),
    };
  });

  const easerMap = new Map();
  for (const row of all) {
    for (const e of row.easers) {
      const entry = easerMap.get(e.id) || { id: e.id, name: e.name, jobs: 0 };
      entry.jobs++;
      if (!entry.name && e.name) entry.name = e.name;
      easerMap.set(e.id, entry);
    }
  }
  const easers = [...easerMap.values()].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const rows = easerId ? all.filter(row => row.easers.some(e => e.id === easerId)) : all;
  return { rows, easers, windowDays: days, truncated: (data || []).length >= STATUS_LIMIT };
}

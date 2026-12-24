import { sendEmail as defaultSendEmail, ownerEmail, esc } from './_email.js';
import { sendPushToUser as defaultSendPush } from './_push.js';
import {
  createOperationCase as defaultCreateCase,
  OPERATION_CASE_SEVERITIES,
  OPERATION_CASE_SOURCES,
  OPERATION_CASE_TYPES,
} from './_operation-cases.js';

/**
 * What a new review sets in motion for the owner and the Easer.
 *
 * Before 2026-12-20 a 1-star review reached the Easer's phone, comment and all,
 * within seconds, and reached the owner not at all: no email, no push, no case.
 * The review email promises "If anything is not right, reply to this email and
 * we will take care of it", and nothing took care of it.
 *
 * Now:
 *   1-2 stars  an operations case (quality, source customer_review) opens; the
 *              owner is emailed and pushed; Live Ops lists the case until it is
 *              resolved (api/owner/live-ops.js). The Easer's push names the
 *              booking and carries none of the customer's words.
 *   3 stars    the owner is emailed and pushed; no case.
 *   4-5 stars  the Easer's push as before; the owner sees it in the daily summary.
 * Test bookings raise nothing, for the owner or the Easer: they are rehearsals,
 * and the Easer's Reviews list leaves them out (countsTowardRating), so a push
 * would point at a review the Easer cannot find.
 *
 * The owner's subject and push say a case opened only when one did. A case
 * that could not open is opened by the daily review run (healReviewCases).
 */

const SITE = 'https://www.assembleatease.com';
export const REVIEW_ALERT_NOTIFICATION = 'customer_review_alert';
export const REVIEW_CASE_SOURCE_PREFIX = 'customer_review:';

/** 'case' | 'alert' | 'none' for a rating. */
export function reviewAlertLevel(rating) {
  const n = Number(rating);
  if (n >= 1 && n <= 2) return 'case';
  if (n === 3) return 'alert';
  return 'none';
}

/** The push the assigned Easer gets. A low rating never carries the comment. */
export function easerReviewPush({ rating, ref, body, service }) {
  if (reviewAlertLevel(rating) === 'case') {
    return { title: 'New review', body: `New review on ${ref}. Open your reviews to read it.` };
  }
  const text = String(body || '').trim();
  return { title: `New ${rating}-star review`, body: text ? text.slice(0, 140) : `For ${service}.` };
}

export function reviewCaseSourceRef(bookingId) {
  return `${REVIEW_CASE_SOURCE_PREFIX}${bookingId}`;
}

/** The case subject. Live Ops reads the rating and ref back out of it. */
export function reviewCaseSubject(rating, ref) {
  return `${rating}-star review on ${ref}`;
}

export function parseReviewCaseSubject(subject) {
  const match = /^(\d)-star review on (\S+)$/.exec(String(subject || '').trim());
  return match ? { rating: Number(match[1]), ref: match[2] } : { rating: null, ref: null };
}

function isSourceCheckError(error) {
  const text = String(error?.message || error || '');
  return error?.code === '23514' || /operations_cases_source_check/i.test(text);
}

/**
 * Opens the quality case for a 1-2 star review. Idempotent through the
 * (source, source_ref) key. Until migration 144 adds the customer_review
 * source, the database refuses it, so the case opens as a customer report with
 * the same source_ref; Live Ops and the cron read the source_ref, not the source.
 */
export async function openReviewCase(sb, { booking, rating, body, easerName }, { createOperationCase = defaultCreateCase } = {}) {
  const input = {
    caseType: OPERATION_CASE_TYPES.QUALITY,
    source: OPERATION_CASE_SOURCES.CUSTOMER_REVIEW,
    sourceRef: reviewCaseSourceRef(booking.id),
    severity: Number(rating) === 1 ? OPERATION_CASE_SEVERITIES.HIGH : OPERATION_CASE_SEVERITIES.NORMAL,
    subject: reviewCaseSubject(rating, booking.ref),
    description: [
      `${booking.customer_name || 'The customer'} rated the ${booking.service || 'job'} ${rating} of 5${easerName ? ` (Easer: ${easerName})` : ''}.`,
      `Comment: ${String(body || '').trim() || 'No comment left.'}`,
    ].join('\n\n'),
    bookingId: booking.id,
    customerName: booking.customer_name,
    customerEmail: booking.customer_email,
    customerPhone: booking.customer_phone,
    easerId: booking.assembler_id || null,
    createdByType: 'customer',
    createdByName: booking.customer_name || 'Customer',
    metadata: { origin: 'customer_review', rating: Number(rating) },
  };
  try {
    return await createOperationCase(sb, input);
  } catch (error) {
    if (!isSourceCheckError(error)) throw error;
    return createOperationCase(sb, { ...input, source: OPERATION_CASE_SOURCES.CUSTOMER_REPORT });
  }
}

/** The owner's email about a 1-3 star review. A fragment; owner mail has no sign-off. */
export function buildOwnerReviewAlert({ booking, rating, body, easerName, caseRef, caseError }) {
  const comment = String(body || '').trim();
  const level = reviewAlertLevel(rating);
  // The subject states what happened: a case opened, or none could.
  const subject = `${rating}-star review on ${booking.ref}${level !== 'case' ? '' : (caseRef ? ': case opened' : ': no case opened')}`;
  const caseLine = level !== 'case'
    ? '<p style="margin:0 0 12px">No case was opened for a 3-star review. Open the booking if you want to follow up.</p>'
    : caseRef
      ? `<p style="margin:0 0 12px">Case <strong>${esc(caseRef)}</strong> is open. Live Ops lists it until you resolve it in Cases.</p>`
      : `<p style="margin:0 0 12px;color:#991b1b">No case could be opened${caseError ? `: ${esc(caseError)}` : ''}. The daily review run tries again; open one in Cases if it is urgent.</p>`;
  const html = `<p style="margin:0 0 12px;font-size:16px;font-weight:700">${esc(booking.customer_name || 'A customer')} rated ${esc(booking.ref)} ${rating} of 5.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 14px;font-size:14px;line-height:1.6">
  <tr><td style="padding:2px 14px 2px 0;color:#71717a">Booking</td><td style="padding:2px 0">${esc(booking.ref)}</td></tr>
  <tr><td style="padding:2px 14px 2px 0;color:#71717a">Service</td><td style="padding:2px 0">${esc(booking.service || '')}</td></tr>
  <tr><td style="padding:2px 14px 2px 0;color:#71717a">Easer</td><td style="padding:2px 0">${esc(easerName || 'Not recorded')}</td></tr>
  <tr><td style="padding:2px 14px 2px 0;color:#71717a">Rating</td><td style="padding:2px 0">${rating} of 5</td></tr>
</table>
<p style="margin:0 0 12px;padding:12px 14px;background:#fafafa;border:1px solid #e4e4e7;border-radius:6px">${comment ? esc(comment) : 'No comment left.'}</p>
${caseLine}
<p style="margin:0"><a href="${SITE}/owner/" style="color:#0099CC">Open the dashboard</a></p>`;
  return { subject, html };
}

/** The owner's push when the customer left no comment: what is true about the case. */
export function ownerPushBody(level, caseRef) {
  if (level !== 'case') return 'Open the dashboard.';
  return caseRef ? `Case ${caseRef} is open. Open the dashboard.` : 'No case was opened. Open the dashboard.';
}

/** The owner's own app accounts (profiles.is_owner), for the push. */
export async function loadOwnerProfileIds(sb) {
  const { data, error } = await sb.from('profiles').select('id').eq('is_owner', true);
  if (error) throw new Error(`owner account lookup failed: ${error.message || error}`);
  return (data || []).map(row => row.id);
}

/**
 * Everything a saved review triggers besides the reward. Never throws; every
 * failure is reported in the result so the caller can log it.
 * Returns { level, caseRef, caseError, ownerEmail, ownerPush, easerPush }.
 */
export async function handleReviewAlerts(sb, { booking, rating, body, easerName, easerIds = null }, deps = {}) {
  const sendEmail = deps.sendEmail || defaultSendEmail;
  const sendPushToUser = deps.sendPushToUser || defaultSendPush;
  const level = reviewAlertLevel(rating);
  const result = { level, caseRef: null, caseError: null, ownerEmail: null, ownerPush: null, easerPush: null, easerPushes: [] };
  const isTest = booking.is_test_booking === true;

  if (!isTest && level === 'case') {
    try {
      const opened = await openReviewCase(sb, { booking, rating, body, easerName }, deps);
      result.caseRef = opened?.case_ref || null;
    } catch (error) {
      result.caseError = error?.message || 'case could not be opened';
      console.error('[review-alerts] case not opened:', booking.ref, result.caseError);
    }
  }

  const tasks = [];
  if (!isTest && level !== 'none') {
    const { subject, html } = buildOwnerReviewAlert({ booking, rating, body, easerName, caseRef: result.caseRef, caseError: result.caseError });
    tasks.push(sendEmail({
      to: ownerEmail(),
      subject,
      html,
      meta: {
        bookingId: booking.id,
        notificationType: REVIEW_ALERT_NOTIFICATION,
        recipientType: 'owner',
        notificationKey: `review_alert:${booking.id}`,
      },
    }).then(r => { result.ownerEmail = r?.ok === true ? 'sent' : (r?.error || 'not sent'); })
      .catch(error => { result.ownerEmail = error?.message || 'not sent'; }));

    tasks.push(loadOwnerProfileIds(sb).then(async ids => {
      if (!ids.length) { result.ownerPush = 'no owner app account'; return; }
      const comment = String(body || '').trim();
      const outcomes = await Promise.all(ids.map(id => sendPushToUser(id, {
        title: `${rating}-star review on ${booking.ref}`,
        body: comment ? comment.slice(0, 140) : ownerPushBody(level, result.caseRef),
        url: '/owner/',
      }, { bookingId: booking.id, notificationType: REVIEW_ALERT_NOTIFICATION, recipientType: 'owner' }).catch(error => ({ ok: false, error: error?.message }))));
      result.ownerPush = outcomes.some(o => o?.ok) ? 'sent' : (outcomes.find(o => o?.error)?.error || 'not delivered');
    }).catch(error => { result.ownerPush = error?.message || 'not sent'; }));
  }

  // Every pro the review credits hears about it, each once (the lead and any
  // crew helper, api/_reviews-truth.js reviewCreditedEasers). Without a list,
  // the lead alone, as before.
  const recipients = [...new Set((Array.isArray(easerIds) ? easerIds : [booking.assembler_id]).filter(Boolean))];
  if (recipients.length && !isTest) {
    const payload = easerReviewPush({ rating, ref: booking.ref, body, service: booking.service });
    for (const easerId of recipients) {
      tasks.push(sendPushToUser(easerId, { ...payload, jobId: booking.id },
        { bookingId: booking.id, notificationType: 'customer_review', recipientType: 'easer' })
        .then(r => r?.ok ? 'sent' : (r?.reason || r?.error || 'not delivered'))
        .catch(error => error?.message || 'not sent')
        .then(outcome => {
          result.easerPushes.push({ easerId, outcome });
          if (easerId === recipients[0]) result.easerPush = outcome;
        }));
    }
  }

  await Promise.all(tasks);
  return result;
}

// How far back the daily run looks for a low rating with no case.
const CASE_HEAL_WINDOW_DAYS = 30;
const CASE_HEAL_BOOKING_FIELDS = 'id, ref, service, status, customer_name, customer_email, customer_phone, assembler_id, assembler_name, is_test_booking';

/**
 * Self-heal, run daily by api/cron/review-request.js: every 1-2 star review on
 * a real booking in the last 30 days has its case. A case opened under either
 * source (customer_review, or customer_report before migration 144) counts,
 * whatever its status, so a case the owner already closed is never reopened.
 * Returns { checked, opened, openedRefs, failed: [{ ref, error }] }.
 */
export async function healReviewCases(sb, { now = Date.now(), createOperationCase = defaultCreateCase } = {}) {
  const since = new Date(now - CASE_HEAL_WINDOW_DAYS * 86400000).toISOString();
  const { data: reviews, error } = await sb.from('reviews')
    .select('booking_id, rating, body, created_at')
    .lte('rating', 2)
    .gte('created_at', since)
    .limit(200);
  if (error) throw new Error(`low rating lookup failed: ${error.message || error}`);
  const low = (reviews || []).filter(r => r.booking_id && reviewAlertLevel(r.rating) === 'case');
  const summary = { checked: low.length, opened: 0, openedRefs: [], failed: [] };
  if (!low.length) return summary;

  const bookingIds = [...new Set(low.map(r => r.booking_id))];
  const [{ data: bookings, error: bookingError }, { data: cases, error: caseError }] = await Promise.all([
    sb.from('bookings').select(CASE_HEAL_BOOKING_FIELDS).in('id', bookingIds),
    sb.from('operations_cases').select('source_ref').in('source_ref', bookingIds.map(reviewCaseSourceRef)),
  ]);
  if (bookingError || caseError) throw new Error(`review case lookup failed: ${(bookingError || caseError).message || bookingError || caseError}`);
  const byId = new Map((bookings || []).map(b => [b.id, b]));
  const hasCase = new Set((cases || []).map(row => row.source_ref));

  for (const review of low) {
    const booking = byId.get(review.booking_id);
    if (!booking || booking.is_test_booking === true) continue;
    const ref = reviewCaseSourceRef(booking.id);
    if (hasCase.has(ref)) continue;
    try {
      const opened = await openReviewCase(sb, { booking, rating: Number(review.rating), body: review.body, easerName: booking.assembler_name || null }, { createOperationCase });
      hasCase.add(ref);
      summary.opened++;
      summary.openedRefs.push(opened?.case_ref || booking.ref);
    } catch (openError) {
      summary.failed.push({ ref: booking.ref, error: openError?.message || 'case could not be opened' });
    }
  }
  return summary;
}

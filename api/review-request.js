import { getSupabase } from './_supabase.js';
import { verifyOwner, sendEmail, ownerEmail } from './_email.js';
import { issueReviewToken } from './_review-token.js';
import { buildReviewEmail, completionPhotoUrl } from './_review-email.js';
import { logActivity } from './booking/_activity.js';
import { isBlockedSendResult } from './_contact-blocks.js';
import { reviewAskStatus, REVIEW_ASK_RULES } from './_review-asks.js';

// Owner-triggered manual review request ("Request Review" / "Resend Review Request"
// in the dashboard). The owner may send while a case about the job is open (the
// automatic sender waits), but only after confirming the warning the dashboard
// shows. Never after the customer reviewed, and never past 3 asks in total,
// automatic and manual together (api/_review-asks.js). AAE-URF7O9P3XY received
// six review emails and AAE-JMVJPSQXFJ was one click from an ask in the middle
// of a complaint before 2026-12-20. Uses the same email (clickable stars +
// completion photo + pro name) as the cron, via api/_review-email.js.
// Why a review request did not go out, in the owner's words. One generic line
// for every cause hid the two that are working as intended (owner, 2026-11-17):
// a customer who unsubscribed, and a booking marked as a test.
export function reviewSendRefusal(result) {
  if (result?.suppressed === true && result.reason === 'unsubscribed') {
    return { status: 409, code: 'CUSTOMER_UNSUBSCRIBED', error: 'This customer unsubscribed from these emails, so no review request was sent.' };
  }
  if (isBlockedSendResult(result)) {
    return { status: 409, code: 'RECIPIENT_BLOCKED', error: 'This address is blocked. Unblock it under Blocked senders to email them. Nothing was marked sent.' };
  }
  if (result?.skipped === 'test_booking') {
    return { status: 409, code: 'TEST_BOOKING', error: 'Automatic emails are not sent for test bookings. Nothing was marked sent.' };
  }
  const reason = String(result?.error || '').trim().slice(0, 200);
  return {
    status: 502,
    code: 'EMAIL_NOT_SENT',
    error: reason
      ? `The review email was not sent: ${reason.replace(/[.\s]+$/, '')}. Nothing was marked sent.`
      : 'The review email was not sent and the email service gave no reason. Nothing was marked sent.',
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const bookingId = String(payload.bookingId || '').trim();
  const resend = payload.resend === true;
  const ownerAcknowledged = payload.ownerAcknowledged === true;
  const caseAcknowledged = payload.caseAcknowledged === true;
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });

  const sb = getSupabase();
  const { data: b, error } = await sb
    .from('bookings')
    .select('*')
    .eq('id', bookingId)
    .single();

  if (error || !b) return res.status(404).json({ error: 'Booking not found' });
  if (b.status !== 'completed') return res.status(400).json({ error: 'Booking must be completed before requesting a review' });
  if (!b.customer_email) return res.status(400).json({ error: 'No customer email on this booking' });
  // Whether this customer may be asked at all: a review already left, the
  // 3-ask total, and an open case about the job, checked before anything else.
  const askStatus = await reviewAskStatus(sb, b);
  if (!askStatus.ok) {
    return res.status(503).json({ error: `${askStatus.error} No review email was sent.`, code: 'REVIEW_ASK_UNVERIFIED' });
  }
  if (!askStatus.canSend) {
    return res.status(409).json({ error: askStatus.blockedReason, code: askStatus.blockedCode, asks: askStatus.asks, maxAsks: askStatus.maxAsks });
  }
  if (askStatus.openCase && !caseAcknowledged) {
    return res.status(409).json({
      error: `${askStatus.caseWarning} Confirm in the dashboard to send it anyway.`,
      code: 'REVIEW_CASE_OPEN',
      caseRef: askStatus.openCase.caseRef || null,
    });
  }
  if (b.review_requested_at && (!resend || !ownerAcknowledged)) {
    return res.status(409).json({
      error: 'A review request was already sent. Confirm the resend from the owner dashboard before sending another email.',
      code: 'REVIEW_RESEND_CONFIRMATION_REQUIRED',
    });
  }

  // One durable key per ask makes repeated owner clicks join the existing send
  // instead of creating multiple quiet-hours queue entries. The ask number is
  // the count of earlier asks (stored or logged), so each allowed ask is a new
  // email; the stored count stops at the automatic maximum, which is all the
  // automatic sequence reads.
  const sendNumber = askStatus.asks + 1;
  const nextCount = Math.min(sendNumber, REVIEW_ASK_RULES.MAX_AUTOMATIC);

  let reviewToken;
  try {
    reviewToken = issueReviewToken({ bookingId: b.id, ref: b.ref, email: b.customer_email });
  } catch (tokenError) {
    console.error('Review request token error:', tokenError?.message || tokenError);
    return res.status(503).json({ error: 'Secure review links are not configured. No review email was sent.' });
  }
  const reviewUrl = `https://www.assembleatease.com/review?ref=${encodeURIComponent(b.ref)}&email=${encodeURIComponent(b.customer_email)}&token=${encodeURIComponent(reviewToken)}`;

  const photoUrl = await completionPhotoUrl(sb, b);
  const proFirst = (b.assembler_name || '').split(' ')[0] || '';
  const { subject, html, preheader } = buildReviewEmail(1, b, reviewUrl, { photoUrl, proFirst });

  const result = await sendEmail({
    to:      b.customer_email,
    subject,
    html,
    replyTo: ownerEmail(),
    meta:    {
      bookingId,
      notificationType: 'review_request',
      preheader,
      // The owner pressed the button, so a test booking may receive it; the
      // automatic sender never sets this.
      ownerInitiated: true,
      recipientType: 'customer',
      notificationKey: `review_request_manual:${b.id}:${sendNumber}`,
      reviewRequestStep: nextCount,
      reviewAskNumber: sendNumber,
    },
  });

  if (result.deferred) {
    return res.status(202).json({
      deferred: true,
      nextAttemptAt: result.nextAttemptAt || null,
      message: 'The review request is scheduled for the next permitted sending time. It has not been sent yet.',
    });
  }

  if (!result.ok || (result.suppressed === true && result.reason !== 'already_sent')) {
    const refusal = reviewSendRefusal(result);
    console.error('Review request send error:', result.error || result.reason || result.skipped || 'no reason returned');
    return res.status(refusal.status).json({ error: refusal.error, code: refusal.code });
  }
  // This click matched an email that had already gone out; nothing new was sent.
  if (result.suppressed === true) {
    return res.status(200).json({ success: true, alreadySent: true, sentAt: result.sentAt || null });
  }

  // Mark as sent AND advance the shared counter so the automatic cron treats this as
  // a completed step (never re-sends step 1 on top of a manual send).
  const sentAt = result.sentAt || new Date().toISOString();
  let { error: updateError } = await sb
    .from('bookings')
    .update({ review_requested_at: sentAt, review_request_count: nextCount })
    .eq('id', b.id);
  // Deploy-order-safe: if review_request_count (migration 064) isn't applied yet,
  // retry with just the timestamp so a manual send never fails on the missing column.
  if (updateError && (updateError.code === '42703' || /review_request_count/.test(updateError.message || ''))) {
    ({ error: updateError } = await sb
      .from('bookings')
      .update({ review_requested_at: sentAt })
      .eq('id', b.id));
  }
  await logActivity(sb, {
    bookingId: b.id,
    eventType: resend ? 'review_request_resent' : 'review_request_sent',
    actorType: 'owner',
    actorName: 'Owner',
    description: resend
      ? 'Customer review request resent from the owner dashboard.'
      : 'Customer review request sent from the owner dashboard.',
    metadata: { customerEmail: b.customer_email, sentAt, trackingUpdated: !updateError, ask: sendNumber, openCase: askStatus.openCase?.caseRef || null },
  }).catch(activityError => console.warn('Review request activity log skipped:', activityError?.message || activityError));

  return res.status(200).json({
    success: true,
    resent: resend,
    ask: sendNumber,
    maxAsks: askStatus.maxAsks,
    trackingUpdated: !updateError,
    warning: updateError ? 'The email was sent, but the booking timestamp could not be updated.' : null,
  });
}

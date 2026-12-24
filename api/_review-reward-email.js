import { esc, sendEmail as defaultSendEmail, ownerEmail, EMAIL_SIGN_OFF_SLOT } from './_email.js';
import { greetingFirstName } from './_person-name.js';
import { ensureReviewReward, reviewRewardTerms } from './_review-rewards.js';
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';
import { loadContactBlocks, matchContactBlock, isBlockedSendResult } from './_contact-blocks.js';
import { logActivity } from './booking/_activity.js';

/**
 * The $10 thank-you after a review: the email, its delivery, and the daily heal.
 *
 * One email for the website and the app alike (an app rating earns the same
 * code). Before 2026-12-20 it was a hand-built page with no logo, no greeting,
 * and a line saying the reward was for "a review submitted on the website",
 * which an app reviewer had never written. It is now a fragment, so sendEmail
 * frames it like every other email (logo header, card, footer) and puts the
 * team sign-off at the slot.
 */

const SITE = 'https://www.assembleatease.com';
export const REVIEW_REWARD_NOTIFICATION = 'review_reward';
// Written on the booking timeline the one time the heal finds a thank-you
// email the sender refused for good, so the owner is told once, not daily.
export const REVIEW_REWARD_NOT_SENT_EVENT = 'review_reward_email_not_sent';
// How far back the heal looks for a review whose code or email is missing.
const HEAL_WINDOW_DAYS = 60;

export function reviewRewardBookUrl(code) {
  return `${SITE}/book?promo=${encodeURIComponent(code)}`;
}

/** { subject, html (a fragment for sendEmail), preheader, text-free } */
export function buildReviewRewardEmail({ customerName, service, code, expiresAt }) {
  const first = greetingFirstName(customerName);
  const job = String(service || '').trim();
  const html = `<p style="margin:0 0 14px;font-size:15px;line-height:1.7;color:#3f3f46">Hi ${esc(first)},</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.7;color:#3f3f46">Thank you for rating your ${job ? `${esc(job)} job` : 'job'}. Here is your $10 thank-you code.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;background:#f0f9ff;border:1px solid #bae6fd;border-radius:8px"><tr><td style="padding:16px 18px">
  <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#0099CC">Your code</p>
  <p style="margin:0 0 10px;font-size:18px;font-weight:700;letter-spacing:0.04em;color:#1a1a1a">${esc(code)}</p>
  <p style="margin:0;font-size:14px;line-height:1.6;color:#3f3f46">${esc(reviewRewardTerms(expiresAt))}</p>
</td></tr></table>
<p style="margin:0 0 6px;text-align:center"><a href="${reviewRewardBookUrl(code)}" style="display:inline-block;background:#00BFFF;color:#0d1b2a;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:6px">Book with this code</a></p>
${EMAIL_SIGN_OFF_SLOT}`;
  return {
    subject: 'Your $10 thank-you code',
    html,
    preheader: 'Thanks for your rating. Here is your $10 code.',
  };
}

/** Sends the reward email once per booking (notificationKey). Never throws. */
export async function sendReviewRewardEmail(booking, reward, { sendEmail = defaultSendEmail } = {}) {
  const { subject, html, preheader } = buildReviewRewardEmail({
    customerName: booking.customer_name,
    service: booking.service,
    code: reward.code,
    expiresAt: reward.expiresAt,
  });
  try {
    const result = await sendEmail({
      to: booking.customer_email,
      replyTo: ownerEmail(),
      subject,
      html,
      meta: {
        bookingId: booking.id,
        notificationType: REVIEW_REWARD_NOTIFICATION,
        recipientType: 'customer',
        preheader,
        notificationKey: `review_reward:${booking.id}`,
      },
    });
    return result || { ok: false, error: 'Email send did not complete' };
  } catch (error) {
    return { ok: false, error: error?.message || 'Email send failed' };
  }
}

export function rewardEmailSent(result) {
  return result?.ok === true && (result.suppressed !== true || result.reason === 'already_sent');
}

// Delivery outcomes that end a key for good: reserve_notification_send_v1
// (migration 096) answers "blocked" for it on every later attempt.
const FINAL_SEND_STATUSES = new Set(['cancelled', 'uncertain', 'bounced', 'complained']);

/** Per booking, what notification_log says about the thank-you email. Pure. */
export function summarizeRewardLog(rows = [], now = Date.now()) {
  const byBooking = new Map();
  for (const row of rows || []) {
    if (!row?.booking_id) continue;
    const entry = byBooking.get(row.booking_id) || { sent: false, pending: false, refusedReason: null };
    const expired = Date.parse(row.send_expires_at || '') <= now;
    if (NOTIFICATION_SUCCESS_STATUSES.includes(row.status)) entry.sent = true;
    else if (FINAL_SEND_STATUSES.has(row.status) || (row.status === 'failed' && !row.next_attempt_at) || expired) {
      entry.refusedReason = row.error_text || row.status;
    } else entry.pending = true;
    byBooking.set(row.booking_id, entry);
  }
  return byBooking;
}

/**
 * Self-heal, run daily by api/cron/review-request.js: every recent review on a
 * booking with a customer email gets its code and its email, whatever failed
 * when the review was saved. Codes are reused (ensureReviewReward) and the email
 * carries one notificationKey per booking, so a heal never sends twice.
 *
 * Only what can still succeed is tried. A customer on the owner's block list
 * gets the code (it shows on the review page and in the app) and no email, and
 * is not a failure. An email the sender refused for good (bounced, cancelled,
 * expired, failed without a retry) is never tried again: it is written on the
 * booking timeline and returned in notSent once, for the owner. An email the
 * retry worker still holds is left to it.
 * Returns { checked, issued, emailed, failed, suppressed, pending, notSent:[{ bookingId, ref, reason, code }] }.
 */
export async function healReviewRewards(sb, { now = Date.now(), sendEmail = defaultSendEmail } = {}) {
  const since = new Date(now - HEAL_WINDOW_DAYS * 86400000).toISOString();
  const { data: reviews, error } = await sb.from('reviews')
    .select('booking_id, created_at')
    .gte('created_at', since)
    .limit(200);
  if (error) throw new Error(`reviews lookup failed: ${error.message || error}`);
  const bookingIds = [...new Set((reviews || []).map(r => r.booking_id).filter(Boolean))];
  const summary = { checked: bookingIds.length, issued: 0, emailed: 0, failed: 0, suppressed: 0, pending: 0, notSent: [] };
  if (!bookingIds.length) return summary;

  const [{ data: bookings, error: bookingError }, { data: codes, error: codeError }, { data: sentRows, error: sentError }, { data: reported, error: reportedError }] = await Promise.all([
    sb.from('bookings').select('id, ref, service, customer_name, customer_email').in('id', bookingIds),
    sb.from('review_reward_codes').select('booking_id, status').in('booking_id', bookingIds),
    sb.from('notification_log').select('booking_id, status, error_text, next_attempt_at, send_expires_at')
      .eq('notification_type', REVIEW_REWARD_NOTIFICATION)
      .in('booking_id', bookingIds),
    sb.from('activity_logs').select('booking_id')
      .eq('event_type', REVIEW_REWARD_NOT_SENT_EVENT)
      .in('booking_id', bookingIds),
  ]);
  if (bookingError || codeError || sentError || reportedError) {
    throw new Error(`reward heal lookup failed: ${(bookingError || codeError || sentError || reportedError).message}`);
  }
  const hasCode = new Set((codes || []).map(row => row.booking_id));
  // A code already used on a booking needs no email.
  const spent = new Set((codes || []).filter(row => row.status === 'redeemed').map(row => row.booking_id));
  const log = summarizeRewardLog(sentRows || [], now);
  const alreadyReported = new Set((reported || []).map(row => row.booking_id));
  // The owner's block list, read once (fails open, like sendEmail itself).
  const blocks = (await loadContactBlocks(sb)).blocks || [];
  const isBlocked = email => Boolean(blocks.length && matchContactBlock(blocks, email, { ownerAddress: ownerEmail() }));

  const reportNotSent = async (booking, reward, reason) => {
    if (alreadyReported.has(booking.id)) return;
    alreadyReported.add(booking.id);
    summary.notSent.push({ bookingId: booking.id, ref: booking.ref, reason, code: reward?.code || null });
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: REVIEW_REWARD_NOT_SENT_EVENT,
      actorType: 'system',
      actorName: 'Review requests',
      description: `The $10 thank-you email was not sent: ${reason}. It is not tried again.`,
      metadata: { reason },
    });
  };

  for (const booking of bookings || []) {
    if (!booking.customer_email) continue;
    const logged = log.get(booking.id) || { sent: false, pending: false, refusedReason: null };
    if (spent.has(booking.id) || (hasCode.has(booking.id) && logged.sent)) continue;
    const blocked = isBlocked(booking.customer_email);
    // Nothing left to do for a code that exists: the email is sent, held by
    // the retry worker, refused for good, or not wanted (block list).
    if (hasCode.has(booking.id) && (logged.pending || blocked || (logged.refusedReason && alreadyReported.has(booking.id)))) {
      if (blocked) summary.suppressed++;
      else if (logged.pending) summary.pending++;
      continue;
    }
    try {
      const reward = await ensureReviewReward(sb, booking);
      if (!reward.reused) summary.issued++;
      if (logged.sent) continue;
      if (blocked) { summary.suppressed++; continue; }
      if (logged.pending) { summary.pending++; continue; }
      if (logged.refusedReason) { await reportNotSent(booking, reward, logged.refusedReason); continue; }
      const result = await sendReviewRewardEmail(booking, reward, { sendEmail });
      if (rewardEmailSent(result)) summary.emailed++;
      else if (isBlockedSendResult(result) || result?.suppressed) summary.suppressed++;
      else if (result?.deferred || result?.retryScheduled) summary.pending++;
      else if (result?.logged === true) await reportNotSent(booking, reward, result.error || result.skipped || 'the sender refused it');
      else summary.failed++;
    } catch (healError) {
      summary.failed++;
      console.error('[review-reward-heal]', booking.ref || booking.id, healError?.message || healError);
    }
  }
  return summary;
}

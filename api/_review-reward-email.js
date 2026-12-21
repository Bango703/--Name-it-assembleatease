import { esc, sendEmail as defaultSendEmail, ownerEmail, EMAIL_SIGN_OFF_SLOT } from './_email.js';
import { greetingFirstName } from './_person-name.js';
import { ensureReviewReward, reviewRewardTerms } from './_review-rewards.js';
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';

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
<p style="margin:0 0 6px"><a href="${reviewRewardBookUrl(code)}" style="display:inline-block;background:#00BFFF;color:#0d1b2a;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:6px">Book with this code</a></p>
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

/**
 * Self-heal, run daily by api/cron/review-request.js: every recent review on a
 * booking with a customer email gets its code and its email, whatever failed
 * when the review was saved. Codes are reused (ensureReviewReward) and the email
 * carries one notificationKey per booking, so a heal never sends twice.
 * Returns { checked, issued, emailed, failed }.
 */
export async function healReviewRewards(sb, { now = Date.now(), sendEmail = defaultSendEmail } = {}) {
  const since = new Date(now - HEAL_WINDOW_DAYS * 86400000).toISOString();
  const { data: reviews, error } = await sb.from('reviews')
    .select('booking_id, created_at')
    .gte('created_at', since)
    .limit(200);
  if (error) throw new Error(`reviews lookup failed: ${error.message || error}`);
  const bookingIds = [...new Set((reviews || []).map(r => r.booking_id).filter(Boolean))];
  const summary = { checked: bookingIds.length, issued: 0, emailed: 0, failed: 0 };
  if (!bookingIds.length) return summary;

  const [{ data: bookings, error: bookingError }, { data: codes, error: codeError }, { data: sentRows, error: sentError }] = await Promise.all([
    sb.from('bookings').select('id, ref, service, customer_name, customer_email').in('id', bookingIds),
    sb.from('review_reward_codes').select('booking_id').in('booking_id', bookingIds),
    sb.from('notification_log').select('booking_id, status')
      .eq('notification_type', REVIEW_REWARD_NOTIFICATION)
      .in('booking_id', bookingIds),
  ]);
  if (bookingError || codeError || sentError) {
    throw new Error(`reward heal lookup failed: ${(bookingError || codeError || sentError).message}`);
  }
  const hasCode = new Set((codes || []).map(row => row.booking_id));
  const emailed = new Set((sentRows || [])
    .filter(row => NOTIFICATION_SUCCESS_STATUSES.includes(row.status))
    .map(row => row.booking_id));

  for (const booking of bookings || []) {
    if (!booking.customer_email) continue;
    if (hasCode.has(booking.id) && emailed.has(booking.id)) continue;
    try {
      const reward = await ensureReviewReward(sb, booking);
      if (!reward.reused) summary.issued++;
      if (!emailed.has(booking.id)) {
        const result = await sendReviewRewardEmail(booking, reward, { sendEmail });
        if (rewardEmailSent(result) || result?.deferred) summary.emailed++;
        else summary.failed++;
      }
    } catch (healError) {
      summary.failed++;
      console.error('[review-reward-heal]', booking.ref || booking.id, healError?.message || healError);
    }
  }
  return summary;
}

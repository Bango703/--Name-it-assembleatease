import { randomBytes } from 'crypto';

export const REVIEW_REWARD_MINIMUM_CENTS = 10000;
export const REVIEW_REWARD_DISCOUNT_CENTS = 1000;
const CODE_PREFIX = 'AAE10-';

export function isReviewRewardCode(value) {
  return /^AAE10-[A-F0-9]{24}$/.test(String(value || '').trim().toUpperCase());
}

export function createReviewRewardCode() {
  return `${CODE_PREFIX}${randomBytes(12).toString('hex').toUpperCase()}`;
}

export async function issueReviewReward(sb, booking) {
  const code = createReviewRewardCode();
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt);
  expiresAt.setUTCFullYear(expiresAt.getUTCFullYear() + 1);
  const { error } = await sb.from('review_reward_codes').insert({
    booking_id: booking.id,
    customer_email: String(booking.customer_email || '').trim().toLowerCase(),
    code,
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    status: 'issued',
  });
  if (error) throw error;
  return { code, expiresAt: expiresAt.toISOString() };
}

// Said wherever a customer sees a pro's rating (tracking page, app): the
// rating includes reviews that earned a thank-you code, so the code is disclosed.
export const REVIEW_INCENTIVE_DISCLOSURE = 'Customers who leave a review get a $10 credit, whatever their rating.';

// The thank-you terms in one line, for the email, the review page and the app.
export function reviewRewardTerms(expiresAt) {
  const at = expiresAt ? new Date(expiresAt) : null;
  const expiry = at && !Number.isNaN(at.getTime())
    ? at.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Chicago' })
    : '';
  return `$10 off a future booking of $100 or more. One use, with the same email address.${expiry ? ` Expires ${expiry}.` : ' Expires in 1 year.'}`;
}

/**
 * The booking's one reward code: the existing code when the booking already has
 * one, otherwise a new one. Runs AFTER the review is saved (api/review.js), so a
 * failure here can never stop a review; the daily heal
 * (api/_review-reward-email.js healReviewRewards) issues any code still missing.
 *
 * booking_id is UNIQUE (migration 117). Before 2026-12-20 the code was issued
 * BEFORE the review insert, so an insert failure or a timeout in between left
 * an orphan code and every later attempt failed on the unique key: the
 * customer could never review again. Reusing the existing code closes that.
 */
export async function ensureReviewReward(sb, booking, { attempts = 3, waitMs = 150 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const existing = await findReviewReward(sb, booking.id);
      if (existing) return { ...existing, reused: true };
      const issued = await issueReviewReward(sb, booking);
      return { ...issued, status: 'issued', reused: false };
    } catch (error) {
      lastError = error;
      // A unique-key race means another request issued it: read it next turn.
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, waitMs * attempt));
    }
  }
  throw lastError || new Error('Review reward could not be issued');
}

export async function findReviewReward(sb, bookingId) {
  const { data, error } = await sb.from('review_reward_codes')
    .select('code, expires_at, status')
    .eq('booking_id', bookingId)
    .maybeSingle();
  if (error) throw error;
  return data ? { code: data.code, expiresAt: data.expires_at, status: data.status } : null;
}

export async function reserveReviewReward(sb, { code, email, bookingId }) {
  const { data, error } = await sb.rpc('reserve_review_reward_v1', {
    p_code: String(code || '').trim().toUpperCase(),
    p_customer_email: String(email || '').trim().toLowerCase(),
    p_booking_id: bookingId,
  });
  if (error) throw error;
  return data === true;
}

export async function releaseReviewReward(sb, bookingId) {
  if (!bookingId) return;
  const { error } = await sb.rpc('release_review_reward_v1', { p_booking_id: bookingId });
  if (error) throw error;
}

export async function completeReviewReward(sb, bookingId) {
  if (!bookingId) return;
  const { error } = await sb.rpc('complete_review_reward_v1', { p_booking_id: bookingId });
  if (error) throw error;
}

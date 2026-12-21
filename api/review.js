import { getSupabase } from './_supabase.js';
import { clientIp, limitOrRespond } from './_ratelimit.js';
import { logActivity } from './booking/_activity.js';
import { verifyReviewToken } from './_review-token.js';
import { customerAccountUser, usesCustomerAccount } from './booking/_customer-access.js';
import { customerOwnsBooking } from './booking/_customer-booking-auth.js';
import { maskCustomerNameForEaser } from './booking/_customer-contact-release.js';
import { ensureReviewReward, reviewRewardTerms } from './_review-rewards.js';
import { sendReviewRewardEmail, rewardEmailSent } from './_review-reward-email.js';
import { handleReviewAlerts } from './_review-alerts.js';
import { annotateReviews, countsTowardRating, recalcEaserRating } from './_reviews-truth.js';
import { recordOperationalEvents } from './_observability.js';

// What the customer is told once the review is saved, on the web and in the app.
export const REVIEW_SAVED_MESSAGE = 'Thanks. Your review was sent to our team and your pro.';

export default async function handler(req, res) {
  const sb = getSupabase();

  // GET: reviews that count (shown, real, finished job), with the customer's
  // first name and last initial only. Nothing on the site reads this today; it
  // is kept for scripts/simulate-validation and never returns a full name.
  if (req.method === 'GET') {
    try {
      const { data, error } = await sb
        .from('reviews')
        .select('id, booking_id, customer_name, service, rating, body, approved, created_at')
        .eq('approved', true)
        .order('created_at', { ascending: false })
        .limit(50);
      if (error) throw error;
      const counted = (await annotateReviews(sb, data || [])).filter(countsTowardRating);
      return res.status(200).json({
        reviews: counted.map(review => ({
          id: review.id,
          customer_name: maskCustomerNameForEaser(review.customer_name) || 'Customer',
          service: review.service,
          rating: review.rating,
          body: review.body,
          created_at: review.created_at,
        })),
      });
    } catch (error) {
      console.error('Reviews GET error:', error?.code, error?.message || error);
      return res.status(500).json({ error: 'Failed to fetch reviews' });
    }
  }

  // ── POST — submit a new review ────────────────────────────────────
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    if (!(await limitOrRespond(req, res, [{ type: 'default', key: clientIp(req) }], { route: '/api/review' }))) return;
  } catch (_) {}

  const payload = (req.body && typeof req.body === 'object') ? req.body : {};
  const { ref, rating, body, token } = payload;
  // Two doors, one review: the secure link in the review email (ref + email +
  // token), or the customer app's signed-in session on a booking it owns.
  const viaApp = !token && usesCustomerAccount(req);
  const appCustomer = viaApp ? await customerAccountUser(sb, req) : null;
  if (viaApp && !appCustomer) return res.status(401).json({ error: 'Sign in again to leave a review.' });
  const email = viaApp ? appCustomer.email : payload.email;
  const normalizedRef = String(ref || '').toUpperCase().trim();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const parsedRating = parseInt(rating, 10);
  // The written review is OPTIONAL — a star rating is a complete answer.
  // Demanding a paragraph cost the rating AND the tip from every customer who
  // did not feel like writing one, because the tip only runs once the review
  // saves. Rating is the field that must be present.
  if (!ref || !email || !rating) {
    return res.status(400).json({ error: 'Missing required fields: ref, email, rating' });
  }
  if (!token && !viaApp) {
    return res.status(403).json({ error: 'Use the secure review link sent to your booking email.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }
  if (normalizedRef.length < 6) {
    return res.status(400).json({ error: 'Booking reference is invalid.' });
  }
  if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
    return res.status(400).json({ error: 'Rating must be 1-5' });
  }
  // Empty is fine. A half-word is not — if they chose to write, it should say
  // something, or it is noise on the Easer's record.
  const reviewBody = typeof body === 'string' ? body.trim() : '';
  if (reviewBody.length > 0 && reviewBody.length < 10) {
    return res.status(400).json({ error: 'Either leave the review text empty, or write at least a sentence.' });
  }

  // Verify booking exists, is completed, and email matches
  const { data: booking, error: bErr } = await sb
    .from('bookings')
    .select('id, ref, customer_name, customer_phone, service, status, customer_email, customer_id, assembler_id, assembler_name, is_test_booking')
    .eq('ref', normalizedRef)
    .single();

  if (bErr || !booking) {
    return res.status(404).json({ error: 'Booking not found. Check your reference number.' });
  }
  if (viaApp) {
    if (!customerOwnsBooking(booking, appCustomer)) {
      return res.status(404).json({ error: 'Booking not found. Check your reference number.' });
    }
  } else if (!booking.customer_email || booking.customer_email.toLowerCase() !== normalizedEmail) {
    return res.status(403).json({ error: 'Email does not match this booking.' });
  }
  if (booking.status !== 'completed') {
    return res.status(400).json({ error: 'Reviews can only be left for completed jobs.' });
  }
  if (!viaApp && !verifyReviewToken(token, {
    bookingId: booking.id,
    ref: booking.ref,
    email: booking.customer_email,
  })) {
    return res.status(403).json({
      error: 'This secure review link is invalid or expired. Ask AssembleAtEase to send a new review link.',
    });
  }

  // Prevent duplicate reviews — use maybeSingle() so missing row is not an error
  const { data: existing, error: dupErr } = await sb
    .from('reviews')
    .select('id')
    .eq('booking_id', booking.id)
    .maybeSingle();

  if (dupErr) {
    console.error('Duplicate review check error:', dupErr.code, dupErr.message);
    return res.status(500).json({ error: 'Unable to verify review status. Please try again.' });
  }
  if (existing) {
    return res.status(409).json({ error: 'A review has already been submitted for this booking.' });
  }

  // The review is saved FIRST. Before 2026-12-20 the thank-you code was issued
  // before this insert: a failed insert or a timeout in between left a code on
  // the booking's unique key and every later attempt failed, so the customer
  // could never review. Nothing after this line can cost the review.
  // Do not write assembler_id here: some environments may not have that column.
  const reviewRow = {
    booking_id: booking.id,
    customer_name: booking.customer_name,
    service: booking.service,
    rating: parsedRating,
    body: reviewBody,
    approved: true,
  };
  const { error: insErr } = await insertReviewWithRetry(sb, reviewRow, 2);
  if (insErr) {
    if (insErr.code === '23505') {
      return res.status(409).json({ error: 'A review has already been submitted for this booking.' });
    }
    console.error('Review insert error:', insErr.code, insErr.message);
    return res.status(500).json({ error: 'Failed to save review. Please try again.' });
  }

  // The thank-you code: the booking's existing code, or a new one, with retry.
  // A failure is logged on its own and healed by the daily review-request run
  // (api/_review-reward-email.js healReviewRewards), which issues and emails it.
  let reward = null;
  let rewardError = null;
  try {
    reward = await ensureReviewReward(sb, booking);
  } catch (error) {
    rewardError = error?.message || 'reward could not be issued';
    console.error('[review] reward not issued; the daily heal will issue it:', booking.ref, error?.code, rewardError);
    await recordOperationalEvents(sb, [{
      event_type: 'review_reward_issue_failed',
      route: '/api/review',
      method: 'POST',
      actor_role: 'customer',
      stage: 'reward',
      reason_code: error?.code || 'reward_issue_failed',
      reason_detail: rewardError,
      mutation_result: 'deferred_to_heal',
      payload: { booking_id: booking.id, booking_ref: booking.ref },
    }]).catch(() => {});
  }

  // Everything else the review sets in motion, side by side, all awaited so
  // nothing is cut off when the response leaves: the reward email, the owner's
  // alert and case for a low rating, the Easer's push, the timeline entry and
  // the Easer's rating.
  const [rewardEmail, alerts, , ratingResult] = await Promise.all([
    reward && reward.status !== 'redeemed' && booking.customer_email
      ? sendReviewRewardEmail(booking, reward)
      : Promise.resolve(null),
    handleReviewAlerts(sb, {
      booking,
      rating: parsedRating,
      body: reviewBody,
      easerName: booking.assembler_name || null,
    }).catch(error => ({ error: error?.message || 'alerts failed' })),
    logActivity(sb, {
      bookingId:   booking.id,
      eventType:   'review_submitted',
      actorType:   'customer',
      actorName:   booking.customer_name,
      description: `Customer left a ${parsedRating}-star review`,
      metadata:    { rating: parsedRating, reviewRewardIssued: Boolean(reward), rewardError },
    }).catch(() => null),
    booking.assembler_id
      ? recalcEaserRating(sb, booking.assembler_id).catch(error => ({ error: error?.message || 'recalc failed' }))
      : Promise.resolve(null),
  ]);
  if (rewardEmail && !rewardEmailSent(rewardEmail) && !rewardEmail.deferred) {
    console.error('Review reward email delivery failed:', rewardEmail.error || rewardEmail.reason || 'suppressed', booking.id);
  }
  if (alerts?.error || alerts?.caseError) console.error('[review] owner alert problem:', booking.ref, alerts.error || alerts.caseError);
  if (ratingResult?.error) {
    // On record for the owner (and Sentry); the daily review run
    // (healEaserRatings) recalculates the rating from the saved review.
    console.error('[review] rating recalc failed:', booking.ref, ratingResult.error);
    await recordOperationalEvents(sb, [{
      event_type: 'rating_recalc_failed',
      route: '/api/review',
      method: 'POST',
      actor_role: 'customer',
      stage: 'rating',
      reason_code: 'rating_recalc_failed',
      reason_detail: ratingResult.error,
      mutation_result: 'deferred_to_heal',
      payload: { booking_id: booking.id, booking_ref: booking.ref, easer_id: booking.assembler_id },
    }]).catch(() => {});
  }

  // A code this booking already spent (an earlier interrupted attempt) is not
  // offered again as if it were new; the booking holds one code only.
  const rewardSpent = reward?.status === 'redeemed';
  return res.status(200).json({
    success: true,
    message: REVIEW_SAVED_MESSAGE,
    reward: reward && !rewardSpent
      ? {
        code: reward.code,
        expiresAt: reward.expiresAt,
        terms: reviewRewardTerms(reward.expiresAt),
        emailSent: rewardEmailSent(rewardEmail),
      }
      : null,
    // The code could not be issued just now; it is emailed once it is.
    rewardPending: !reward,
    rewardUsed: rewardSpent,
  });
}

function isTransientInsertError(error) {
  const transientCodes = new Set(['40001', '40P01', '57P01', '57014']);
  return transientCodes.has(error?.code);
}

async function insertReviewWithRetry(sb, reviewRow, maxAttempts = 2) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { error } = await sb.from('reviews').insert(reviewRow);
    if (!error) return { error: null };
    lastError = error;
    if (!isTransientInsertError(error) || attempt === maxAttempts) break;
    await new Promise(resolve => setTimeout(resolve, 100 * attempt));
  }
  return { error: lastError };
}

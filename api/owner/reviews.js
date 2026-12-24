import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { loadReviews, summarizeReviews, recalcEaserRating, loadReviewCredits } from '../_reviews-truth.js';
import { loadReviewRefusals } from '../_review-attempts.js';
import { reviewStatusByJob } from '../_review-asks.js';
import { logActivity } from '../booking/_activity.js';

/**
 * What Hide and Show really change, in the owner's words. No page on the site
 * lists website reviews; "approved" decides whether a review is in the Easer's
 * Reviews list and in their rating (which dispatch ranks by and the customer's
 * tracking page shows). Before 2026-12-20 the dashboard said "Review now
 * visible on site" and the rating was never recalculated, so a hidden 1-star
 * stayed in the Easer's header and in dispatch.
 */
export function reviewVisibilityMessage({ approved, easerName, easerNames = null, rating, error }) {
  // Every pro credited with the review (lead first); the rating line is the lead's.
  const names = (easerNames || []).filter(Boolean);
  const who = names.length > 1 ? names.join(' and ') : (names[0] || easerName || 'the Easer');
  const ratingWho = names.length > 1 ? `${names[0]}'s rating` : 'Rating';
  // The list changes at once; the rating only once it is recalculated.
  if (error) {
    const listed = approved
      ? `Review shown. It is back in ${who}'s reviews list.`
      : `Review hidden. It is out of ${who}'s reviews list.`;
    return `${listed} The rating could not be recalculated: ${error}. The daily review run recalculates it.`;
  }
  const did = approved
    ? `Review shown. It is back in ${who}'s reviews and rating.`
    : `Review hidden. It is out of ${who}'s reviews and rating.`;
  if (!rating) return did;
  return rating.reviewCount
    ? `${did} ${ratingWho} now ${Number(rating.rating).toFixed(1)} from ${rating.reviewCount} review${rating.reviewCount === 1 ? '' : 's'}.`
    : `${did} No reviews count toward the rating now.`;
}

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  const sb = getSupabase();

  // PATCH — toggle approved or featured
  if (req.method === 'PATCH') {
    const { id, approved, featured } = req.body || {};
    if (!isUuid(id)) return res.status(400).json({ error: 'A valid review id is required' });
    const updates = {};
    if (typeof approved === 'boolean') updates.approved = approved;
    if (typeof featured === 'boolean') updates.featured = featured;
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'A boolean approved or featured value is required' });
    const { error, data } = await sb.from('reviews').update(updates).eq('id', id).select('id, booking_id, rating');
    if (error) return res.status(500).json({ error: 'Failed to update review' });
    if (!data?.length) return res.status(404).json({ error: 'Review not found' });
    if (typeof approved !== 'boolean') return res.status(200).json({ success: true });

    // Hide and Show change the Easer's rating, so the rating is recalculated
    // by the one rule (api/_reviews-truth.js) before the owner is answered.
    const review = data[0];
    let booking = null;
    let recalcError = null;
    if (review.booking_id) {
      // An unread booking is a rating that was not recalculated: said, never
      // reported as done.
      const { data: row, error: lookupError } = await sb.from('bookings').select('id, ref, assembler_id, assembler_name').eq('id', review.booking_id).maybeSingle();
      if (lookupError) {
        recalcError = 'the booking could not be read';
        console.error('[owner-reviews] booking lookup failed:', lookupError.message || lookupError);
      }
      booking = row || null;
    }
    let rating = null;
    if (booking?.assembler_id) {
      try {
        rating = await recalcEaserRating(sb, booking.assembler_id);
      } catch (recalcFailure) {
        recalcError = recalcFailure?.message || 'reason unknown';
        console.error('[owner-reviews] rating recalc failed:', recalcError);
      }
    }
    // Crew helpers on the job are credited with the review too
    // (api/_reviews-truth.js reviewCreditedEasers): their ratings move with it.
    let creditedNames = null;
    if (booking) {
      try {
        const credited = (await loadReviewCredits(sb, [booking])).get(booking.id) || [];
        const helpers = credited.filter(c => c.role === 'helper');
        if (helpers.length) creditedNames = [booking.assembler_name || credited.find(c => c.role === 'lead')?.name || 'the lead Easer', ...helpers.map(c => c.name || 'a crew Easer')];
        for (const helper of helpers) await recalcEaserRating(sb, helper.easerId);
      } catch (helperFailure) {
        recalcError = recalcError || `a crew helper's rating: ${helperFailure?.message || 'reason unknown'}`;
        console.error('[owner-reviews] helper rating recalc failed:', helperFailure?.message || helperFailure);
      }
    }
    if (booking) {
      await logActivity(sb, {
        bookingId: booking.id,
        eventType: approved ? 'review_shown' : 'review_hidden',
        actorType: 'owner',
        actorName: 'Owner',
        description: approved
          ? 'Owner showed the customer review: it counts toward the Easer\'s rating again.'
          : 'Owner hid the customer review: it no longer counts toward the Easer\'s rating.',
        metadata: { reviewId: review.id, rating: review.rating, easerRating: rating, recalcError },
      }).catch(logError => console.warn('[owner-reviews] timeline entry skipped:', logError?.message || logError));
    }
    return res.status(200).json({
      success: true,
      approved,
      easerRating: rating,
      message: reviewVisibilityMessage({ approved, easerName: booking?.assembler_name, easerNames: creditedNames, rating, error: recalcError }),
    });
  }

  // Reviews are customer/business records. Hide them through PATCH rather than
  // destroying the only moderation trail from the operating dashboard.
  if (req.method === 'DELETE') {
    return res.status(405).json({ error: 'Reviews must be hidden, not permanently deleted.' });
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let reviews;
  try {
    reviews = await loadReviews(sb);
  } catch (error) {
    console.error('[owner-reviews]', error?.message || error);
    return res.status(500).json({ error: 'Reviews could not be loaded. Refresh to try again.' });
  }
  const easerFilter = typeof req.query?.easer === 'string' && isUuid(req.query.easer) ? req.query.easer : null;
  // Three lists, each read on its own: one that cannot be read says so and
  // never shows as empty (Article 16). Counts on the panel are list lengths.
  const [credits, refusals, status] = await Promise.all([
    reviewBookings(sb, reviews).then(rows => loadReviewCredits(sb, rows).then(map => ({ rows, map }))).catch(error => ({ error })),
    loadReviewRefusals(sb).catch(error => ({ error })),
    reviewStatusByJob(sb, { easerId: easerFilter }).catch(error => ({ error })),
  ]);
  if (credits.error) console.error('[owner-reviews] booking or crew lookup failed:', credits.error?.message || credits.error);
  if (refusals.error) console.error('[owner-reviews] refused reviews lookup failed:', refusals.error?.message || refusals.error);
  if (status.error) console.error('[owner-reviews] review status lookup failed:', status.error?.message || status.error);
  const bookingById = new Map((credits.rows || []).map(b => [b.id, b]));
  const listed = reviews.map(review => ({
    ...review,
    booking_ref: bookingById.get(review.booking_id)?.ref || null,
    easers: credits.map ? (credits.map.get(review.booking_id) || []).map(c => ({ id: c.easerId, name: c.name, role: c.role })) : null,
  }));
  return res.status(200).json({
    // The list and its counts come from one place: test-booking reviews are
    // listed (marked) but never counted.
    reviews: listed,
    summary: summarizeReviews(reviews),
    easersError: credits.error ? 'The Easer on each review could not be loaded.' : null,
    notSaved: refusals.error
      ? { rows: null, error: 'Reviews that did not save could not be loaded. Refresh to try again.' }
      : { rows: refusals.rows, resolvedLater: refusals.resolvedLater, windowDays: refusals.windowDays, error: null },
    byJob: status.error
      ? { rows: null, error: 'Review status by job could not be loaded. Refresh to try again.' }
      : { rows: status.rows, easers: status.easers, easerId: easerFilter, windowDays: status.windowDays, truncated: status.truncated, error: null },
  });
}

/** The bookings behind these reviews: ref, lead and crew, for the panel. */
async function reviewBookings(sb, reviews) {
  const ids = [...new Set((reviews || []).map(r => r.booking_id).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await sb.from('bookings').select('id, ref, assembler_id, assembler_name').in('id', ids.slice(i, i + 100));
    if (error) throw new Error(`review bookings lookup failed: ${error.message || error}`);
    rows.push(...(data || []));
  }
  return rows;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

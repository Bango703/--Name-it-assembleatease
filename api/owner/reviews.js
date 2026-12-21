import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { loadReviews, summarizeReviews, recalcEaserRating } from '../_reviews-truth.js';
import { logActivity } from '../booking/_activity.js';

/**
 * What Hide and Show really change, in the owner's words. No page on the site
 * lists website reviews; "approved" decides whether a review is in the Easer's
 * Reviews list and in their rating (which dispatch ranks by and the customer's
 * tracking page shows). Before 2026-12-20 the dashboard said "Review now
 * visible on site" and the rating was never recalculated, so a hidden 1-star
 * stayed in the Easer's header and in dispatch.
 */
export function reviewVisibilityMessage({ approved, easerName, rating, error }) {
  const who = easerName || 'the Easer';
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
    ? `${did} Rating now ${Number(rating.rating).toFixed(1)} from ${rating.reviewCount} review${rating.reviewCount === 1 ? '' : 's'}.`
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
      message: reviewVisibilityMessage({ approved, easerName: booking?.assembler_name, rating, error: recalcError }),
    });
  }

  // Reviews are customer/business records. Hide them through PATCH rather than
  // destroying the only moderation trail from the operating dashboard.
  if (req.method === 'DELETE') {
    return res.status(405).json({ error: 'Reviews must be hidden, not permanently deleted.' });
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const reviews = await loadReviews(sb);
    // The list and its counts come from one place: test-booking reviews are
    // listed (marked) but never counted.
    return res.status(200).json({ reviews, summary: summarizeReviews(reviews) });
  } catch (error) {
    console.error('[owner-reviews]', error?.message || error);
    return res.status(500).json({ error: 'Failed to fetch reviews' });
  }
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

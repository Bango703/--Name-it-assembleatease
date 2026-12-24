import { getSupabase } from '../_supabase.js';
import {
  authenticateBearerUser,
  respondWithEaserAccessError,
} from '../_easer-access.js';
import { countsTowardRating, loadCreditedBookingIds } from '../_reviews-truth.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store');

  const authenticated = await authenticateBearerUser(req);
  if (!authenticated.ok) return respondWithEaserAccessError(res, authenticated);

  const sb = getSupabase();
  const { data: profile, error: profileError } = await sb.from('profiles')
    .select('id')
    .eq('id', authenticated.user.id)
    .eq('role', 'assembler')
    .maybeSingle();
  if (profileError) {
    console.error('[easer-reviews] Profile lookup failed:', profileError.message || profileError);
    return res.status(503).json({
      error: 'Reviews could not be verified right now. Please retry.',
      code: 'REVIEWS_PROFILE_LOOKUP_FAILED',
    });
  }
  if (!profile) return res.status(403).json({ error: 'Easer access required' });

  // The reviews that count toward this Easer's rating, by the one rule
  // (countsTowardRating: shown, finished job, not a test booking), so the list
  // and the rating in the header can never disagree. The jobs are the ones they
  // led and the ones they worked as crew (loadCreditedBookingIds), the same
  // jobs recalcEaserRating counts.
  let bookingById;
  try {
    bookingById = await loadCreditedBookingIds(sb, authenticated.user.id, { completedOnly: true });
  } catch (bookingError) {
    console.error('[easer-reviews] Completed booking lookup failed:', bookingError?.message || bookingError);
    return res.status(503).json({
      error: 'Reviews could not be loaded right now. Please retry.',
      code: 'REVIEWS_BOOKINGS_UNAVAILABLE',
    });
  }
  const bookingIds = [...bookingById.keys()];
  if (!bookingIds.length) return res.status(200).json({ reviews: [] });

  // A hundred jobs per read, so a long job history never outgrows the URL.
  const reviews = [];
  let reviewError = null;
  for (let i = 0; i < bookingIds.length && !reviewError; i += 100) {
    const { data, error } = await sb.from('reviews')
      .select('id, booking_id, customer_name, rating, body, approved, created_at')
      .in('booking_id', bookingIds.slice(i, i + 100))
      .eq('approved', true)
      .order('created_at', { ascending: false });
    if (error) reviewError = error;
    else reviews.push(...(data || []));
  }
  reviews.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  if (reviewError) {
    console.error('[easer-reviews] Review lookup failed:', reviewError.message || reviewError);
    return res.status(503).json({
      error: 'Reviews could not be loaded right now. Please retry.',
      code: 'REVIEWS_QUERY_UNAVAILABLE',
    });
  }

  const counted = reviews.filter(review => countsTowardRating({
    ...review,
    is_test: bookingById.get(review.booking_id)?.is_test_booking === true,
    booking_status: bookingById.get(review.booking_id)?.status || null,
  }));
  return res.status(200).json({
    reviews: counted.map(review => ({
      id: review.id,
      rating: review.rating,
      comment: review.body || '',
      customerWouldRehire: false,
      customerFirstName: String(review.customer_name || 'Customer').trim().split(/\s+/)[0],
      createdAt: review.created_at,
    })),
  });
}

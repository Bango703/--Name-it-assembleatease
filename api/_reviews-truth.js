/**
 * _reviews-truth.js: the ONE answer to "which reviews count".
 *
 * A review left on a test booking (bookings.is_test_booking) is a rehearsal, not
 * a customer's opinion. 2026-10-15: the App Review test job's 5-star rating was
 * the only review in the system, so the owner dashboard showed "1 review, 5.0"
 * while the owner's real account correctly showed none.
 *
 * Every reader that counts or averages reviews uses summarizeReviews over rows
 * from loadReviews, so the dashboard, the monitor and the finance goals agree.
 *
 * An Easer's rating (profiles.rating / review_count) counts exactly the reviews
 * countsTowardRating accepts: shown (approved), on a completed booking, not a
 * test booking. recalcEaserRating is the only writer of those two columns, the
 * Easer's own Reviews list uses the same rule (api/assembler/reviews.js), and
 * the owner's Hide/Show recalculates through it (api/owner/reviews.js). Before
 * 2026-12-20 three formulas disagreed: hiding a review dropped it from the
 * Easer's list while their header and dispatch kept the old average.
 *
 * Who a review credits (2026-12-24, two-pro playsets): every pro who worked the
 * job, the lead (bookings.assembler_id) and each helper on booking_crew that
 * was not removed and whose pay was not voided (crewRowCreditsReview). The
 * rating, the Easer's own Reviews list, the owner's Reviews panel and the push
 * on a new review all read it from here (reviewCreditedEasers,
 * loadReviewCredits, loadCreditedBookingIds). A single-Easer job credits its
 * lead alone, exactly as before.
 */
import { loadCrew } from './booking/_crew.js';

// Dispatch ranks by a Bayesian average: every Easer starts at RATING_PRIOR as if
// they had RATING_PRIOR_WEIGHT reviews at that value. An unrated Easer ranks
// like a 4.5, and one review cannot swing anyone far. Before this, no reviews
// scored 0 while a 1-star average scored 15, so a badly reviewed Easer
// outranked a new one.
export const RATING_PRIOR = 4.5;
export const RATING_PRIOR_WEIGHT = 3;
// The tier rating bar (4.5 / 4.8) applies once an Easer has this many counted
// reviews. Below it, the rating neither blocks nor earns a tier.
export const TIER_MIN_REVIEWS = 5;
// Points per rating star in the dispatch score (0-75), the same scale as before.
export const DISPATCH_POINTS_PER_STAR = 15;

/** Marks each review row with is_test and booking_status from its booking. */
export async function annotateReviews(sb, reviews) {
  const rows = reviews || [];
  const bookingIds = [...new Set(rows.map(r => r.booking_id).filter(Boolean))];
  const byId = new Map();
  for (const chunk of chunks(bookingIds, 100)) {
    const { data: bookings, error: bookingError } = await sb.from('bookings')
      .select('id, is_test_booking, status')
      .in('id', chunk);
    if (bookingError) throw new Error(`review bookings lookup failed: ${bookingError.message || bookingError}`);
    for (const b of bookings || []) byId.set(b.id, b);
  }
  return rows.map(r => {
    const booking = byId.get(r.booking_id);
    return { ...r, is_test: booking?.is_test_booking === true, booking_status: booking?.status || null };
  });
}

/** Reviews (newest first) with is_test and booking_status set from their booking. */
export async function loadReviews(sb, { approvedOnly = false } = {}) {
  let query = sb.from('reviews').select('*').order('created_at', { ascending: false });
  if (approvedOnly) query = query.eq('approved', true);
  const { data, error } = await query;
  if (error) throw new Error(`reviews lookup failed: ${error.message || error}`);
  return annotateReviews(sb, data || []);
}

/** Counts over real reviews only. Test reviews are counted separately and nowhere else. */
export function summarizeReviews(reviews) {
  const real = (reviews || []).filter(r => r && r.is_test !== true);
  const rated = real.map(r => Number(r.rating || 0)).filter(n => n > 0);
  const total = real.length;
  const average = rated.length ? rated.reduce((s, n) => s + n, 0) / rated.length : null;
  return {
    total,
    average,
    fiveStar: real.filter(r => Number(r.rating) === 5).length,
    hidden: real.filter(r => r.approved !== true).length,
    testExcluded: (reviews || []).length - total,
  };
}

/**
 * Whether a review counts toward an Easer's rating: shown, on a completed
 * booking, not a test booking. Rows must carry is_test and booking_status
 * (annotateReviews / loadReviews).
 */
export function countsTowardRating(review) {
  return Boolean(review)
    && review.approved === true
    && review.is_test !== true
    && review.booking_status === 'completed'
    && Number(review.rating) >= 1;
}

/** { count, average (one decimal, or null), lowCount } over the counted reviews. */
export function summarizeRating(reviews) {
  const counted = (reviews || []).filter(countsTowardRating);
  const sum = counted.reduce((s, r) => s + Number(r.rating), 0);
  return {
    count: counted.length,
    average: counted.length ? Number((sum / counted.length).toFixed(1)) : null,
    lowCount: counted.filter(r => Number(r.rating) <= 2).length,
  };
}

/** The rating dispatch ranks by: the Bayesian average described above. */
export function rankingRating({ rating, review_count: reviewCount } = {}) {
  const value = Number(rating || 0);
  let count = Number(reviewCount || 0);
  // A stored rating with no stored count predates migration 007: one review.
  if (value > 0 && !(count > 0)) count = 1;
  if (!(value > 0) || !(count > 0)) return RATING_PRIOR;
  return (RATING_PRIOR * RATING_PRIOR_WEIGHT + value * count) / (RATING_PRIOR_WEIGHT + count);
}

/** Dispatch points for the rating, 0-75 as before. */
export function dispatchRatingPoints(profile = {}) {
  return Math.round(rankingRating(profile) * DISPATCH_POINTS_PER_STAR);
}

/**
 * Sort comparator: the best ranked Easer first by rankingRating, then the most
 * completed jobs. Quote price invites (api/booking/_quote-offer-invites.js) use
 * it, so an unrated Easer is never asked after a badly reviewed one, the same
 * order dispatch gives them.
 */
export function rankingOrder(a = {}, b = {}) {
  return (rankingRating(b) - rankingRating(a))
    || (Number(b.completed_jobs || 0) - Number(a.completed_jobs || 0));
}

/** Whether a profile clears a tier's rating bar (enforced from TIER_MIN_REVIEWS on). */
export function meetsTierRating(profile = {}, threshold) {
  if (Number(profile.review_count || 0) < TIER_MIN_REVIEWS) return true;
  return Number(profile.rating || 0) >= threshold;
}

// ── Who a review credits ──────────────────────────────────────────────────

function missingCrewTable(error) {
  const text = String(error?.message || '');
  return error?.code === '42P01' || error?.code === 'PGRST205'
    || (/booking_crew/.test(text) && /does not exist|schema cache/.test(text));
}

/** loadCrew (strict) a hundred bookings at a time. */
async function loadCrewInChunks(sb, bookingIds) {
  const all = new Map();
  for (const chunk of chunks([...new Set(bookingIds.filter(Boolean))], 100)) {
    for (const [id, rows] of await loadCrew(chunk, { sb, strict: true })) all.set(id, rows);
  }
  return all;
}

/** Whether a booking_crew row's Easer is credited with the job's review: a helper still on the job, pay not voided. */
export function crewRowCreditsReview(row) {
  return Boolean(row && row.easer_id)
    && row.role === 'helper'
    && !row.removed_at
    && row.payout_status !== 'void';
}

/**
 * The Easers a review on this booking credits, lead first, each once:
 * [{ easerId, role: 'lead'|'helper' }]. crewRows: the booking's booking_crew rows.
 */
export function reviewCreditedEasers(booking, crewRows = []) {
  const out = [];
  const seen = new Set();
  if (booking?.assembler_id) {
    out.push({ easerId: booking.assembler_id, role: 'lead' });
    seen.add(booking.assembler_id);
  }
  for (const row of crewRows || []) {
    if (!crewRowCreditsReview(row) || seen.has(row.easer_id)) continue;
    seen.add(row.easer_id);
    out.push({ easerId: row.easer_id, role: 'helper' });
  }
  return out;
}

/**
 * Per booking, the Easers its review credits (reviewCreditedEasers), with
 * names. Crew is read strictly: a failed read throws rather than leaving a
 * helper out. Returns Map(bookingId -> [{ easerId, role, name }]).
 */
export async function loadReviewCredits(sb, bookings = []) {
  const list = (bookings || []).filter(b => b?.id);
  const crew = await loadCrewInChunks(sb, list.map(b => b.id));
  const credits = new Map(list.map(b => [b.id, reviewCreditedEasers(b, crew.get(b.id) || [])]));
  const helperIds = [...new Set([...credits.values()].flat().filter(c => c.role === 'helper').map(c => c.easerId))];
  const names = new Map();
  for (const chunk of chunks(helperIds, 100)) {
    const { data, error } = await sb.from('profiles').select('id, full_name').in('id', chunk);
    if (error) throw new Error(`Easer lookup failed: ${error.message || error}`);
    for (const p of data || []) names.set(p.id, p.full_name || null);
  }
  for (const b of list) {
    credits.set(b.id, credits.get(b.id).map(c => ({
      ...c,
      name: c.role === 'lead' ? (b.assembler_name || names.get(c.easerId) || null) : (names.get(c.easerId) || null),
    })));
  }
  return credits;
}

/**
 * The bookings whose review counts toward this Easer: the ones they led and the
 * ones they worked as a helper (crewRowCreditsReview). A failed crew read
 * throws; a missing booking_crew table means no helper jobs.
 * Returns Map(bookingId -> { id, is_test_booking, status, assembler_id }).
 */
export async function loadCreditedBookingIds(sb, easerId, { completedOnly = false } = {}) {
  const byId = new Map();
  if (!easerId) return byId;
  let led = sb.from('bookings').select('id, is_test_booking, status, assembler_id').eq('assembler_id', easerId);
  if (completedOnly) led = led.eq('status', 'completed');
  const { data: ledRows, error: ledError } = await led;
  if (ledError) throw new Error('Booking lookup failed: ' + (ledError.message || ledError));
  for (const b of ledRows || []) byId.set(b.id, b);

  const { data: crewRows, error: crewError } = await sb.from('booking_crew')
    .select('booking_id, easer_id, role, payout_status, removed_at')
    .eq('easer_id', easerId)
    .eq('role', 'helper')
    .is('removed_at', null);
  if (crewError && !missingCrewTable(crewError)) throw new Error('Crew lookup failed: ' + (crewError.message || crewError));
  const helped = [...new Set((crewError ? [] : crewRows || []).filter(crewRowCreditsReview).map(r => r.booking_id).filter(id => id && !byId.has(id)))];
  for (const chunk of chunks(helped, 100)) {
    let query = sb.from('bookings').select('id, is_test_booking, status, assembler_id').in('id', chunk);
    if (completedOnly) query = query.eq('status', 'completed');
    const { data, error } = await query;
    if (error) throw new Error('Booking lookup failed: ' + (error.message || error));
    for (const b of data || []) byId.set(b.id, b);
  }
  return byId;
}

/**
 * Recalculate and store an Easer's rating and review count from the counted
 * reviews on the bookings they worked (led, or helped on as crew). No counted
 * review leaves 0 / 0, so hiding the last review takes the rating with it.
 * Returns { rating, reviewCount }.
 */
export async function recalcEaserRating(sb, easerId) {
  if (!easerId) return null;
  const bookingById = await loadCreditedBookingIds(sb, easerId);
  const reviews = [];
  for (const chunk of chunks([...bookingById.keys()], 100)) {
    const { data, error: rErr } = await sb
      .from('reviews')
      .select('booking_id, rating, approved')
      .in('booking_id', chunk);
    if (rErr) throw new Error('Review lookup failed: ' + (rErr.message || rErr));
    for (const r of data || []) {
      const booking = bookingById.get(r.booking_id);
      reviews.push({ ...r, is_test: booking?.is_test_booking === true, booking_status: booking?.status || null });
    }
  }
  const { count, average } = summarizeRating(reviews);
  const next = { rating: average ?? 0, review_count: count };
  const { error: uErr } = await sb.from('profiles').update(next).eq('id', easerId);
  if (uErr) throw new Error('Profile update failed: ' + (uErr.message || uErr));
  return { rating: next.rating, reviewCount: next.review_count };
}

const HEAL_PAGE = 1000;

async function readAll(build) {
  const rows = [];
  for (let from = 0; ; from += HEAL_PAGE) {
    const { data, error } = await build().range(from, from + HEAL_PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < HEAL_PAGE) return rows;
  }
}

/**
 * Self-heal, run daily by api/cron/review-request.js: every Easer whose stored
 * rating or review count disagrees with the counted reviews is recalculated
 * through recalcEaserRating. A recalculation that failed when a review was
 * saved, hidden or shown, or when a booking was marked as a test, is repaired
 * the next day. Looks at every Easer with a review and every profile holding a
 * rating. Returns { checked, fixed: [easer id], failed: [{ easerId, name, error }] }.
 */
export async function healEaserRatings(sb) {
  let reviews;
  try {
    reviews = await readAll(() => sb.from('reviews').select('booking_id, rating, approved').order('created_at', { ascending: true }));
  } catch (error) {
    throw new Error(`review lookup failed: ${error?.message || error}`);
  }
  const bookingIds = [...new Set(reviews.map(r => r.booking_id).filter(Boolean))];
  const bookingById = new Map();
  for (const chunk of chunks(bookingIds, 100)) {
    const { data, error } = await sb.from('bookings').select('id, assembler_id, is_test_booking, status').in('id', chunk);
    if (error) throw new Error(`review bookings lookup failed: ${error.message || error}`);
    for (const b of data || []) bookingById.set(b.id, b);
  }
  // Every pro the review credits, lead and helpers (crew read strictly).
  let crew;
  try {
    crew = await loadCrewInChunks(sb, [...bookingById.keys()]);
  } catch (error) {
    throw new Error(`review crew lookup failed: ${error?.message || error}`);
  }
  const byEaser = new Map();
  for (const review of reviews) {
    const booking = bookingById.get(review.booking_id);
    if (!booking) continue;
    for (const { easerId } of reviewCreditedEasers(booking, crew.get(booking.id) || [])) {
      const list = byEaser.get(easerId) || [];
      list.push({ ...review, is_test: booking.is_test_booking === true, booking_status: booking.status || null });
      byEaser.set(easerId, list);
    }
  }

  const profiles = new Map();
  const [{ data: rated, error: ratedError }, reviewed] = await Promise.all([
    sb.from('profiles').select('id, full_name, rating, review_count').or('rating.gt.0,review_count.gt.0').limit(5000),
    (async () => {
      const rows = [];
      for (const chunk of chunks([...byEaser.keys()], 100)) {
        const { data, error } = await sb.from('profiles').select('id, full_name, rating, review_count').in('id', chunk);
        if (error) throw new Error(`profile lookup failed: ${error.message || error}`);
        rows.push(...(data || []));
      }
      return rows;
    })(),
  ]);
  if (ratedError) throw new Error(`profile lookup failed: ${ratedError.message || ratedError}`);
  for (const p of [...(rated || []), ...reviewed]) profiles.set(p.id, p);

  const summary = { checked: profiles.size, fixed: [], failed: [] };
  for (const profile of profiles.values()) {
    const { count, average } = summarizeRating(byEaser.get(profile.id) || []);
    const storedCount = Number(profile.review_count || 0);
    const storedRating = Number(profile.rating || 0);
    if (storedCount === count && Math.abs(storedRating - (average ?? 0)) < 0.05) continue;
    try {
      await recalcEaserRating(sb, profile.id);
      summary.fixed.push(profile.id);
    } catch (error) {
      summary.failed.push({ easerId: profile.id, name: profile.full_name || null, error: error?.message || 'recalc failed' });
    }
  }
  return summary;
}

function chunks(values, size) {
  const out = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

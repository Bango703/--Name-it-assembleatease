#!/usr/bin/env node
// A review on a crew job credits every pro who worked it (2026-12-24, two-pro
// playsets). bookings.assembler_id names the lead; booking_crew adds the
// helpers (migration 077). Before this, a five-star review on a two-pro job
// raised the lead's rating and listed it for the lead only: the helper who
// carried half the job got nothing, no push, and an empty Reviews page.
//
// One rule, api/_reviews-truth.js: the lead plus each helper still on the job
// whose pay was not voided (crewRowCreditsReview / reviewCreditedEasers). The
// rating (recalcEaserRating, healEaserRatings), the Easer's Reviews list
// (api/assembler/reviews.js), the owner panel (api/owner/reviews.js), the
// owner's Hide/Show and the push on a new review all read it. A single-Easer
// job behaves exactly as before.
//
// Offline: in-memory tables, stubbed pushes, invented names.
import assert from 'node:assert/strict';
import { read, loadHandler, response, uuid, reviewRow, bookingRow, crewRow, reviewDatabase } from './lib/review-harness.mjs';
import * as truth from '../api/_reviews-truth.js';
import { handleReviewAlerts } from '../api/_review-alerts.js';
import { issueReviewToken, verifyReviewToken, reviewTokenFailure } from '../api/_review-token.js';
import { refuseReview, recordReviewRefusal, withinBudget, loadReviewRefusals, _resetReviewRefusalMemoryForTests } from '../api/_review-attempts.js';
import { recordOperationalEvents } from '../api/_observability.js';
import { reviewStatusByJob } from '../api/_review-asks.js';
import { ensureReviewReward, reviewRewardTerms } from '../api/_review-rewards.js';
import { rewardEmailSent } from '../api/_review-reward-email.js';
import { maskCustomerNameForEaser } from '../api/booking/_customer-contact-release.js';

const LEAD = uuid(101);
const HELPER = uuid(102);
const GONE = uuid(103);
const VOIDED = uuid(104);
const SOLO = uuid(105);

const crewJob = bookingRow({ id: uuid(1), ref: 'AAE-CREWJOB01', service: 'Playset Assembly', assembler_id: LEAD, assembler_name: 'Robin Sample' });
const soloJob = bookingRow({ id: uuid(2), ref: 'AAE-SOLOJOB02', assembler_id: SOLO, assembler_name: 'Sky Solo', customer_email: 'solo@example.test' });
const crew = [
  crewRow({ id: uuid(701), booking_id: uuid(1), easer_id: LEAD, role: 'lead' }),
  crewRow({ id: uuid(702), booking_id: uuid(1), easer_id: HELPER }),
  crewRow({ id: uuid(703), booking_id: uuid(1), easer_id: GONE, removed_at: '2026-12-15T13:00:00Z', removed_reason: 'not needed' }),
  crewRow({ id: uuid(704), booking_id: uuid(1), easer_id: VOIDED, payout_status: 'void' }),
];
const profiles = () => [
  { id: LEAD, full_name: 'Robin Sample', role: 'assembler', rating: 0, review_count: 0 },
  { id: HELPER, full_name: 'Jo Helper', role: 'assembler', rating: 0, review_count: 0 },
  { id: GONE, full_name: 'Kim Removed', role: 'assembler', rating: 0, review_count: 0 },
  { id: VOIDED, full_name: 'Val Voided', role: 'assembler', rating: 0, review_count: 0 },
  { id: SOLO, full_name: 'Sky Solo', role: 'assembler', rating: 0, review_count: 0 },
];
const profile = (db, id) => db.db.profiles.find(p => p.id === id);

// ── 1. The rule ──────────────────────────────────────────────────────────────
{
  assert.deepEqual(truth.reviewCreditedEasers(crewJob, crew), [{ easerId: LEAD, role: 'lead' }, { easerId: HELPER, role: 'helper' }],
    'the lead and the helper still on the job; not the removed helper, not the voided one, the lead once');
  assert.deepEqual(truth.reviewCreditedEasers(soloJob, []), [{ easerId: SOLO, role: 'lead' }], 'a single-Easer job: the lead alone');
  assert.deepEqual(truth.reviewCreditedEasers({ id: 'x', assembler_id: null }, []), []);
  assert.equal(truth.crewRowCreditsReview(crew[1]), true);
  assert.equal(truth.crewRowCreditsReview(crew[2]), false, 'removed');
  assert.equal(truth.crewRowCreditsReview(crew[3]), false, 'pay voided');
  assert.equal(truth.crewRowCreditsReview(crew[0]), false, 'a lead row credits through assembler_id, not twice');
  console.log('PASS the rule: lead plus helpers still on the job with pay not voided, each once');
}

// ── 2. The rating: helpers counted, single-Easer unchanged ──────────────────
{
  const db = reviewDatabase({
    bookings: [crewJob, soloJob], booking_crew: crew, profiles: profiles(),
    reviews: [reviewRow({ id: uuid(901), booking_id: uuid(1), rating: 4 }), reviewRow({ id: uuid(902), booking_id: uuid(2), rating: 5 })],
  });
  assert.deepEqual(await truth.recalcEaserRating(db, HELPER), { rating: 4, reviewCount: 1 }, 'the helper is credited');
  assert.deepEqual(await truth.recalcEaserRating(db, LEAD), { rating: 4, reviewCount: 1 });
  assert.deepEqual(await truth.recalcEaserRating(db, GONE), { rating: 0, reviewCount: 0 }, 'a removed helper is not');
  assert.deepEqual(await truth.recalcEaserRating(db, VOIDED), { rating: 0, reviewCount: 0 }, 'a voided helper is not');
  assert.deepEqual(await truth.recalcEaserRating(db, SOLO), { rating: 5, reviewCount: 1 }, 'single-Easer job: as before');
  assert.deepEqual([profile(db, HELPER).rating, profile(db, HELPER).review_count], [4, 1]);

  // Hidden reviews and test bookings leave the helper's rating too (the same countsTowardRating).
  db.db.reviews[0].approved = false;
  assert.deepEqual(await truth.recalcEaserRating(db, HELPER), { rating: 0, reviewCount: 0 });
  db.db.reviews[0].approved = true;

  // A failed crew read never writes a rating without the helper's reviews.
  const broken = reviewDatabase({ bookings: [crewJob], booking_crew: crew, profiles: profiles(), reviews: [reviewRow({ booking_id: uuid(1), rating: 4 })] },
    { failOn: { booking_crew: { select: { code: '57014', message: 'statement timeout' } } } });
  await assert.rejects(truth.recalcEaserRating(broken, HELPER), /Crew lookup failed/);
  assert.equal(profile(broken, HELPER).review_count, 0, 'nothing written on a failed read');
  // No booking_crew table at all: no helpers, the lead as before.
  const noTable = reviewDatabase({ bookings: [soloJob], profiles: profiles(), reviews: [reviewRow({ booking_id: uuid(2), rating: 3 })] },
    { failOn: { booking_crew: { select: { code: '42P01', message: 'relation "booking_crew" does not exist' } } } });
  assert.deepEqual(await truth.recalcEaserRating(noTable, SOLO), { rating: 3, reviewCount: 1 });

  // The daily heal repairs a helper's stale rating.
  const stale = reviewDatabase({ bookings: [crewJob, soloJob], booking_crew: crew, profiles: profiles(), reviews: [reviewRow({ booking_id: uuid(1), rating: 2 }), reviewRow({ id: uuid(902), booking_id: uuid(2), rating: 5 })] });
  const healed = await truth.healEaserRatings(stale);
  assert.deepEqual(healed.fixed.sort(), [LEAD, HELPER, SOLO].sort());
  assert.deepEqual([profile(stale, HELPER).rating, profile(stale, HELPER).review_count], [2, 1]);
  assert.deepEqual((await truth.healEaserRatings(stale)).fixed, [], 'then nothing');
  console.log('PASS the rating: the helper counted, removed and voided helpers not, single-Easer unchanged, failed crew read writes nothing, daily heal repairs');
}

// ── 3. The Easer's own Reviews list ──────────────────────────────────────────
{
  const db = reviewDatabase({
    bookings: [crewJob, soloJob], booking_crew: crew, profiles: profiles(),
    reviews: [reviewRow({ id: uuid(901), booking_id: uuid(1), rating: 4, body: 'Two pros, careful and quick.' }), reviewRow({ id: uuid(902), booking_id: uuid(2), rating: 5 })],
  });
  const listFor = async (userId, sb = db) => {
    const { handler } = await loadHandler('api/assembler/reviews.js', {
      getSupabase: () => sb,
      authenticateBearerUser: async () => ({ ok: true, user: { id: userId } }),
      respondWithEaserAccessError: (res, r) => res.status(401).json({ error: 'no' }),
      countsTowardRating: truth.countsTowardRating,
      loadCreditedBookingIds: truth.loadCreditedBookingIds,
    });
    const res = response();
    await handler({ method: 'GET', headers: {} }, res);
    return res;
  };
  for (const p of db.db.profiles) p.role = 'assembler';
  const helperList = await listFor(HELPER);
  assert.equal(helperList.statusCode, 200);
  assert.deepEqual(helperList.body.reviews.map(r => r.id), [uuid(901)], 'the helper sees the crew job\'s review');
  assert.deepEqual((await listFor(LEAD)).body.reviews.map(r => r.id), [uuid(901)]);
  assert.deepEqual((await listFor(GONE)).body.reviews, [], 'a removed helper does not');
  assert.deepEqual((await listFor(SOLO)).body.reviews.map(r => r.id), [uuid(902)], 'single-Easer: as before');
  const broken = reviewDatabase({ bookings: [crewJob], booking_crew: crew, profiles: profiles(), reviews: [] },
    { failOn: { booking_crew: { select: { code: '57014', message: 'timeout' } } } });
  const failed = await listFor(HELPER, broken);
  assert.equal(failed.statusCode, 503, 'an unreadable crew is said, never an empty list');
  assert.equal(failed.body.code, 'REVIEWS_BOOKINGS_UNAVAILABLE');
  console.log('PASS the Easer\'s Reviews list: the helper sees the crew review; removed helper and single-Easer behave as before; a failed read is a 503');
}

// ── 4. The push on a new review: each pro once ───────────────────────────────
{
  const pushes = [];
  const deps = { sendPushToUser: async (id, payload, meta) => { pushes.push({ id, payload, meta }); return { ok: true }; }, sendEmail: async () => ({ ok: true }) };
  const db = reviewDatabase({ profiles: profiles() });
  const crewResult = await handleReviewAlerts(db, { booking: crewJob, rating: 5, body: 'Great work.', easerName: 'Robin Sample and Jo Helper', easerIds: [LEAD, HELPER, HELPER] }, deps);
  assert.deepEqual(pushes.map(p => p.id).sort(), [LEAD, HELPER].sort(), 'each pro once');
  assert.ok(pushes.every(p => p.meta.notificationType === 'customer_review' && p.meta.recipientType === 'easer'));
  assert.equal(crewResult.easerPush, 'sent');
  assert.equal(crewResult.easerPushes.length, 2);
  pushes.length = 0;
  const solo = await handleReviewAlerts(db, { booking: soloJob, rating: 5, body: '', easerName: 'Sky Solo' }, deps);
  assert.deepEqual(pushes.map(p => p.id), [SOLO], 'single-Easer, no list: the lead, as before');
  assert.equal(solo.easerPush, 'sent');
  pushes.length = 0;
  await handleReviewAlerts(db, { booking: { ...crewJob, is_test_booking: true }, rating: 5, body: '', easerIds: [LEAD, HELPER] }, deps);
  assert.equal(pushes.length, 0, 'a test booking pushes nobody');
  console.log('PASS the push: every pro on the job once; single-Easer as before; test bookings none');
}

// ── 5. A review saved through api/review.js credits the crew ────────────────
{
  _resetReviewRefusalMemoryForTests();
  const db = reviewDatabase({ bookings: [crewJob], booking_crew: crew, profiles: profiles() });
  const alerts = [];
  const { handler } = await loadHandler('api/review.js', {
    getSupabase: () => db, clientIp: () => '203.0.113.9', limitOrRespond: async () => true, logActivity: async () => ({ ok: true }),
    verifyReviewToken, reviewTokenFailure, customerAccountUser: async () => null, usesCustomerAccount: () => false, customerOwnsBooking: () => false,
    maskCustomerNameForEaser, ensureReviewReward: (sb, b) => ensureReviewReward(sb, b, { waitMs: 0 }), reviewRewardTerms,
    sendReviewRewardEmail: async () => ({ ok: true }), rewardEmailSent,
    handleReviewAlerts: async (_sb, input) => { alerts.push(input); return { level: 'none' }; },
    annotateReviews: truth.annotateReviews, countsTowardRating: truth.countsTowardRating, recalcEaserRating: truth.recalcEaserRating,
    loadReviewCredits: truth.loadReviewCredits, recordOperationalEvents, refuseReview, recordReviewRefusal, withinBudget,
  });
  const res = response();
  const token = issueReviewToken({ bookingId: crewJob.id, ref: crewJob.ref, email: crewJob.customer_email });
  await handler({ method: 'POST', headers: {}, body: { ref: crewJob.ref, email: crewJob.customer_email, rating: 5, body: '', token } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual([profile(db, LEAD).rating, profile(db, LEAD).review_count], [5, 1]);
  assert.deepEqual([profile(db, HELPER).rating, profile(db, HELPER).review_count], [5, 1], 'the helper\'s rating moves before the answer');
  assert.deepEqual([profile(db, GONE).review_count, profile(db, VOIDED).review_count], [0, 0]);
  assert.deepEqual(alerts[0].easerIds, [LEAD, HELPER], 'the push goes to both');
  assert.equal(alerts[0].easerName, 'Robin Sample and Jo Helper', 'the owner\'s alert names both');

  // Single-Easer: exactly as before (lead only, lead's name).
  const soloDb = reviewDatabase({ bookings: [soloJob], profiles: profiles() });
  const soloAlerts = [];
  const { handler: soloHandler } = await loadHandler('api/review.js', {
    getSupabase: () => soloDb, clientIp: () => '203.0.113.9', limitOrRespond: async () => true, logActivity: async () => ({ ok: true }),
    verifyReviewToken, reviewTokenFailure, customerAccountUser: async () => null, usesCustomerAccount: () => false, customerOwnsBooking: () => false,
    maskCustomerNameForEaser, ensureReviewReward: (sb, b) => ensureReviewReward(sb, b, { waitMs: 0 }), reviewRewardTerms,
    sendReviewRewardEmail: async () => ({ ok: true }), rewardEmailSent,
    handleReviewAlerts: async (_sb, input) => { soloAlerts.push(input); return { level: 'none' }; },
    annotateReviews: truth.annotateReviews, countsTowardRating: truth.countsTowardRating, recalcEaserRating: truth.recalcEaserRating,
    loadReviewCredits: truth.loadReviewCredits, recordOperationalEvents, refuseReview, recordReviewRefusal, withinBudget,
  });
  const soloRes = response();
  await soloHandler({ method: 'POST', headers: {}, body: { ref: soloJob.ref, email: soloJob.customer_email, rating: 4, body: '', token: issueReviewToken({ bookingId: soloJob.id, ref: soloJob.ref, email: soloJob.customer_email }) } }, soloRes);
  assert.equal(soloRes.statusCode, 200);
  assert.deepEqual(soloAlerts[0].easerIds, [SOLO]);
  assert.equal(soloAlerts[0].easerName, 'Sky Solo');
  assert.deepEqual([profile(soloDb, SOLO).rating, profile(soloDb, SOLO).review_count], [4, 1]);
  console.log('PASS api/review.js: a crew review moves the lead\'s and the helper\'s ratings and pushes both; single-Easer exactly as before');
}

// ── 6. The owner panel names every pro; Hide moves the helper's rating ──────
{
  const db = reviewDatabase({
    bookings: [crewJob], booking_crew: crew, profiles: profiles(),
    reviews: [reviewRow({ id: '22222222-2222-4222-8222-222222222222', booking_id: uuid(1), rating: 5 })],
  });
  await truth.recalcEaserRating(db, HELPER);
  const { handler } = await loadHandler('api/owner/reviews.js', {
    getSupabase: () => db, verifyOwner: () => true, loadReviews: truth.loadReviews, summarizeReviews: truth.summarizeReviews,
    recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, logActivity: async () => ({ ok: true }),
    loadReviewRefusals, reviewStatusByJob,
  });
  const res = response();
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  assert.deepEqual(res.body.reviews[0].easers.map(e => [e.name, e.role]), [['Robin Sample', 'lead'], ['Jo Helper', 'helper']]);
  const statusRow = res.body.byJob.rows.find(r => r.ref === 'AAE-CREWJOB01');
  assert.deepEqual(statusRow.easers.map(e => e.name), ['Robin Sample', 'Jo Helper']);
  const helperOnly = response();
  await handler({ method: 'GET', headers: {}, query: { easer: HELPER } }, helperOnly);
  assert.deepEqual(helperOnly.body.byJob.rows.map(r => r.ref), ['AAE-CREWJOB01'], 'filtering by the helper finds the crew job');
  const hide = response();
  await handler({ method: 'PATCH', headers: {}, body: { id: '22222222-2222-4222-8222-222222222222', approved: false } }, hide);
  assert.equal(hide.statusCode, 200);
  assert.match(hide.body.message, /^Review hidden\. It is out of Robin Sample and Jo Helper's reviews and rating\./, 'the message names every pro it moved');
  assert.deepEqual([profile(db, HELPER).rating, profile(db, HELPER).review_count], [0, 0], 'hiding takes it out of the helper\'s rating too');
  assert.deepEqual([profile(db, LEAD).rating, profile(db, LEAD).review_count], [0, 0]);
  console.log('PASS owner panel: every pro on the review and in status by job; filtering by the helper finds the job; Hide moves the helper\'s rating');
}

// ── 6b. Marking a crew job as a test moves every credited pro's rating ─────
{
  const db = reviewDatabase({
    bookings: [crewJob, soloJob], booking_crew: crew, profiles: profiles(),
    reviews: [reviewRow({ id: uuid(911), booking_id: uuid(1), rating: 1 }), reviewRow({ id: uuid(912), booking_id: uuid(2), rating: 5 })],
  });
  for (const id of [LEAD, HELPER, SOLO]) await truth.recalcEaserRating(db, id);
  assert.deepEqual([profile(db, HELPER).rating, profile(db, HELPER).review_count], [1, 1]);
  const { handler } = await loadHandler('api/owner/mark-test-booking.js', {
    getSupabase: () => db, verifyOwner: () => true, logActivity: async () => ({ ok: true }), isDemoEaser: async () => false,
    recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, recordOperationalEvents,
  });
  const res = response();
  await handler({ method: 'POST', headers: {}, body: { bookingId: uuid(1), isTest: true } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual([profile(db, LEAD).rating, profile(db, LEAD).review_count], [0, 0], 'the lead loses the test job\'s review at once');
  assert.deepEqual([profile(db, HELPER).rating, profile(db, HELPER).review_count], [0, 0], 'and so does the helper, not a day later');
  // Single-Easer: exactly as before.
  const solo = response();
  await handler({ method: 'POST', headers: {}, body: { bookingId: uuid(2), isTest: true } }, solo);
  assert.equal(solo.statusCode, 200);
  assert.deepEqual([profile(db, SOLO).rating, profile(db, SOLO).review_count], [0, 0]);
  assert.equal(solo.body.ratingNote, 'No reviews count toward the Easer\'s rating now.');
  console.log('PASS marking a crew job as a test recalculates the lead and the helper at once; single-Easer as before');
}

// ── 7. Wiring ───────────────────────────────────────────────────────────────
{
  const source = read('api/_reviews-truth.js');
  assert.match(source, /export async function recalcEaserRating[\s\S]*?loadCreditedBookingIds\(sb, easerId\)/, 'the rating reads the credited jobs');
  assert.match(read('api/assembler/reviews.js'), /loadCreditedBookingIds\(sb, authenticated\.user\.id, \{ completedOnly: true \}\)/);
  assert.match(read('api/review.js'), /easerIds: credited\.map\(c => c\.easerId\)/);
  assert.match(read('api/owner/reviews.js'), /loadReviewCredits\(sb, \[booking\]\)/, 'Hide and Show recalculate the helpers');
  assert.match(read('api/owner/mark-test-booking.js'), /loadReviewCredits\(sb, \[booking\]\)/, 'marking a test booking recalculates the helpers');
  assert.doesNotMatch(read('api/booking/_crew.js'), /_reviews-truth/, 'the crew module never reads the review rule (one direction only)');
  console.log('PASS wiring: rating, Easer list, review submit and owner Hide/Show all read the one credit rule');
}

console.log('\nReview crew credit: PASS');

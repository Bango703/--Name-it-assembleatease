#!/usr/bin/env node
// Reviews that did not save, and where every job's review stands (2026-12-24).
//
// The owner believed a customer had reviewed an Easer. The reviews table held
// one row, on another Easer's job. A refused or failed POST to api/review.js
// (a bad or expired link, an email that did not match, a save that failed)
// left no trace anywhere, and no owner screen answered "did this customer
// review this Easer, and if not, where is the ask?".
//
// This guard proves, offline (in-memory tables, no network, invented names):
//   1. every refusal reason is recorded once, with no email, phone, name or
//      review text in the event;
//   2. retries and bots cannot flood it (one per booking, reason and hour;
//      unresolved refs capped per reason and hour);
//   3. a failed or slow record never changes, or noticeably slows, the
//      customer's answer;
//   4. the owner's list shows the refusals with the reason and next step, and
//      a booking reviewed later drops off it;
//   5. review status by job comes from the one ask rule, matches the facts the
//      lead verified in production, filters by Easer on the server, and its
//      count is its list;
//   6. the review page retries once on our failure and keeps the stars and
//      words; the owner panel renders what the server sent.
import assert from 'node:assert/strict';
import {
  read, loadHandler, response, DAY, uuid, reviewRow, bookingRow, crewRow, reviewDatabase,
} from './lib/review-harness.mjs';
import {
  refuseReview, recordReviewRefusal, withinBudget, loadReviewRefusals, reviewRefusalKey,
  REVIEW_REFUSAL_REASONS, REVIEW_REFUSED_EVENT, REVIEW_REFUSAL_RECORD_BUDGET_MS, _resetReviewRefusalMemoryForTests,
} from '../api/_review-attempts.js';
import { recordOperationalEvents } from '../api/_observability.js';
import { issueReviewToken, verifyReviewToken, reviewTokenFailure, REVIEW_TOKEN_TTL_MS } from '../api/_review-token.js';
import {
  annotateReviews, countsTowardRating, recalcEaserRating, loadReviewCredits, loadReviews, summarizeReviews,
} from '../api/_reviews-truth.js';
import {
  reviewStatusByJob, reviewJobStatus, nextReviewRunAt, REVIEW_ASK_RUN_HOUR_UTC, summarizeReviewCases,
  reviewAskDecision, REVIEW_STATUS_LABELS,
} from '../api/_review-asks.js';
import { ensureReviewReward, reviewRewardTerms } from '../api/_review-rewards.js';
import { rewardEmailSent } from '../api/_review-reward-email.js';
import { maskCustomerNameForEaser } from '../api/booking/_customer-contact-release.js';
import { logActivity } from '../api/booking/_activity.js';

const PII = [/pat\.testcustomer@example\.test/i, /Pat Testcustomer/i, /5125550199/, /Testcustomer/i];
const SECRET_WORDS = 'The shelf wobbled when we moved it.';

const BOOKING = bookingRow();
const tokenFor = (b, nowMs = Date.now()) => issueReviewToken({ bookingId: b.id, ref: b.ref, email: b.customer_email, nowMs });

// The real api/review.js with its rule modules; only the network-facing
// pieces (rate limiter, sign-in, emails, pushes) are stubbed.
async function reviewHandler(sb, overrides = {}) {
  return (await loadHandler('api/review.js', {
    getSupabase: () => sb,
    clientIp: () => '203.0.113.9',
    limitOrRespond: overrides.limitOrRespond || (async () => true),
    logActivity: async () => ({ ok: true }),
    verifyReviewToken, reviewTokenFailure,
    customerAccountUser: overrides.customerAccountUser || (async () => null),
    usesCustomerAccount: overrides.usesCustomerAccount || (() => false),
    customerOwnsBooking: overrides.customerOwnsBooking || (() => false),
    maskCustomerNameForEaser,
    ensureReviewReward: (db, b) => ensureReviewReward(db, b, { waitMs: 0 }),
    reviewRewardTerms,
    sendReviewRewardEmail: async () => ({ ok: true }),
    rewardEmailSent,
    handleReviewAlerts: async () => ({ level: 'none' }),
    annotateReviews, countsTowardRating, recalcEaserRating, loadReviewCredits,
    recordOperationalEvents: overrides.recordOperationalEvents || recordOperationalEvents,
    refuseReview: overrides.refuseReview || refuseReview,
    recordReviewRefusal: overrides.recordReviewRefusal || recordReviewRefusal,
    withinBudget,
  })).handler;
}

const post = async (sb, body, overrides = {}, headers = {}) => {
  const handler = await reviewHandler(sb, overrides);
  const res = response();
  await handler({ method: 'POST', headers, body }, res);
  return res;
};
const events = sb => (sb.db.operational_events || []).filter(e => e.event_type === REVIEW_REFUSED_EVENT);
const freshDb = (extra = {}) => reviewDatabase({ bookings: [bookingRow()], profiles: [{ id: uuid(101), full_name: 'Casey Fixture', rating: 0, review_count: 0 }], ...extra });

// ── 1. Each refusal reason is recorded, with no personal data ───────────────
const scenarios = [
  ['missing_fields', db => post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, token: 'x' }), 400, true],
  ['bad_link', db => post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5 }), 403, true],
  ['invalid_input', db => post(db, { ref: BOOKING.ref, email: 'not-an-email', rating: 5, token: 'x' }), 400, true],
  ['invalid_input', db => post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, body: 'meh', token: 'x' }), 400, true],
  ['booking_not_found', db => post(db, { ref: 'AAE-NOSUCH01', email: BOOKING.customer_email, rating: 5, token: 'x' }), 404, false],
  ['email_mismatch', db => post(db, { ref: BOOKING.ref, email: 'someone.else@example.test', rating: 5, token: tokenFor(BOOKING) }), 403, true],
  ['not_completed', db => { db.db.bookings[0].status = 'confirmed'; return post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: tokenFor(BOOKING) }); }, 400, true],
  ['bad_link', db => post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: 'forged.token' }), 403, true],
  ['link_expired', db => post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, body: SECRET_WORDS, token: tokenFor(BOOKING, Date.now() - REVIEW_TOKEN_TTL_MS - DAY) }), 403, true],
  ['already_reviewed', db => { db.db.reviews.push(reviewRow()); return post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: tokenFor(BOOKING) }); }, 409, true],
  ['app_signin', db => post(db, { ref: BOOKING.ref, rating: 5 }, { usesCustomerAccount: () => true }, { authorization: 'Bearer expired' }), 401, false],
  ['wrong_account', db => post(db, { ref: BOOKING.ref, rating: 5 }, { usesCustomerAccount: () => true, customerAccountUser: async () => ({ id: 'acct-9', email: 'other.account@example.test' }) }, { authorization: 'Bearer ok' }), 404, true],
];
for (const [reason, run, status, resolved] of scenarios) {
  _resetReviewRefusalMemoryForTests();
  const db = freshDb();
  const res = await run(db);
  assert.equal(res.statusCode, status, `${reason}: the customer gets ${status}`);
  const rows = events(db);
  assert.equal(rows.length, 1, `${reason}: one refusal on record`);
  const [row] = rows;
  assert.equal(row.reason_code, reason);
  assert.equal(row.status_code, status);
  assert.equal(row.payload.reason, reason);
  assert.equal(row.payload.channel, reason === 'app_signin' || reason === 'wrong_account' ? 'app' : 'web');
  assert.equal(row.payload.booking_id, resolved ? BOOKING.id : null, `${reason}: the booking only when the ref resolved`);
  assert.equal(row.payload.booking_ref, resolved ? BOOKING.ref : null);
  const text = JSON.stringify(row);
  for (const pattern of PII) assert.doesNotMatch(text, pattern, `${reason}: no personal data in the event`);
  assert.ok(!text.includes(SECRET_WORDS), `${reason}: never the review text`);
  assert.ok(!/token|forged/.test(JSON.stringify(row.payload)), `${reason}: never the link`);
  assert.equal(row.reason_detail, REVIEW_REFUSAL_REASONS[reason].owner);
}
{
  // Save failures: the duplicate check, the insert, and anything thrown.
  for (const [label, failOn] of [
    ['duplicate check', { reviews: { select: { code: '57014', message: 'canceling statement due to statement timeout' } } }],
    ['insert', { reviews: { insert: { code: '08006', message: 'connection reset' } } }],
  ]) {
    _resetReviewRefusalMemoryForTests();
    const db = reviewDatabase({ bookings: [bookingRow()] }, { failOn });
    const res = await post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 4, body: SECRET_WORDS, token: tokenFor(BOOKING) });
    assert.equal(res.statusCode, 500, `${label}: 500`);
    assert.equal(res.body.code, 'REVIEW_NOT_SAVED');
    assert.equal(res.body.retryable, true, 'the page may retry');
    assert.doesNotMatch(res.body.error, /server said|stack|PGRST|statement|connection/i, 'plain words to the customer');
    const rows = events(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason_code, 'save_failed');
    assert.equal(rows[0].payload.booking_id, BOOKING.id);
    assert.ok(!JSON.stringify(rows[0]).includes(SECRET_WORDS));
  }
  _resetReviewRefusalMemoryForTests();
  const db = freshDb();
  db.from = (orig => table => { if (table === 'bookings') throw new Error('socket hang up'); return orig(table); })(db.from);
  const res = await post(db, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 4, token: 'x' });
  assert.equal(res.statusCode, 500, 'a thrown error is answered, never left hanging');
  assert.equal(res.body.code, 'REVIEW_NOT_SAVED');
  // The rate limiter: its first refusal in a window is recorded, no ref.
  _resetReviewRefusalMemoryForTests();
  const limited = freshDb();
  const res429 = await post(limited, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: 'x' }, {
    limitOrRespond: async (_req, r, _checks, options) => { await options.onRefused(); r.status(429).json({ error: 'Please wait a minute.' }); return false; },
  });
  assert.equal(res429.statusCode, 429);
  assert.deepEqual(events(limited).map(e => [e.reason_code, e.payload.booking_id]), [['rate_limited', null]]);
  // Covered: every reason the module knows.
  const exercised = new Set([...scenarios.map(s => s[0]), 'save_failed', 'rate_limited']);
  assert.deepEqual([...exercised].sort(), Object.keys(REVIEW_REFUSAL_REASONS).sort(), 'every refusal reason has a scenario');
  // A saved review records no refusal.
  _resetReviewRefusalMemoryForTests();
  const ok = freshDb();
  const saved = await post(ok, { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: tokenFor(BOOKING) });
  assert.equal(saved.statusCode, 200);
  assert.equal(events(ok).length, 0);
  // An error thrown AFTER the review saved never tells the customer it was
  // lost: 200 with the saved message, the code left to the daily heal, and no
  // save_failed on record.
  _resetReviewRefusalMemoryForTests();
  const late = freshDb();
  const lateHandler = (await loadHandler('api/review.js', {
    getSupabase: () => late, clientIp: () => '203.0.113.9', limitOrRespond: async () => true,
    logActivity: async () => ({ ok: true }), verifyReviewToken, reviewTokenFailure,
    customerAccountUser: async () => null, usesCustomerAccount: () => false, customerOwnsBooking: () => false,
    maskCustomerNameForEaser,
    ensureReviewReward: (db, b) => ensureReviewReward(db, b, { waitMs: 0 }),
    reviewRewardTerms: () => { throw new RangeError('Invalid time value'); },
    sendReviewRewardEmail: async () => ({ ok: true }), rewardEmailSent,
    handleReviewAlerts: async () => ({ level: 'none' }),
    annotateReviews, countsTowardRating, recalcEaserRating, loadReviewCredits,
    recordOperationalEvents, refuseReview, recordReviewRefusal, withinBudget,
  })).handler;
  const lateRes = response();
  await lateHandler({ method: 'POST', headers: {}, body: { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5, token: tokenFor(BOOKING) } }, lateRes);
  assert.equal(late.db.reviews.length, 1, 'the review saved');
  assert.equal(lateRes.statusCode, 200, 'a saved review is never answered as lost');
  assert.equal(lateRes.body.success, true);
  assert.equal(lateRes.body.rewardPending, true, 'the code is promised by email (the daily heal)');
  assert.equal(lateRes.body.code, undefined);
  assert.equal(events(late).length, 0, 'no save_failed for a review that saved');
  console.log('PASS every refusal reason is recorded once: reason, channel, booking only when the ref resolved; no email, phone, name, words or link');
}

// ── 2. Retries and bots cannot flood it ──────────────────────────────────────
{
  _resetReviewRefusalMemoryForTests();
  const db = freshDb();
  const body = { ref: BOOKING.ref, email: 'someone.else@example.test', rating: 5, token: tokenFor(BOOKING) };
  for (let i = 0; i < 25; i++) await post(db, body);
  assert.equal(events(db).length, 1, 'twenty-five retries, one event');
  // Another instance (no shared memory) still writes it once: the stable request_id.
  _resetReviewRefusalMemoryForTests();
  await post(db, body);
  assert.equal(events(db).length, 1, 'the database keeps one per booking, reason and hour');
  // A different reason on the same booking is its own fact.
  await post(db, { ...body, email: BOOKING.customer_email, token: 'forged.token' });
  assert.equal(events(db).length, 2);
  // A bot walking refs: one event per reason and hour, never one per ref.
  for (let i = 0; i < 60; i++) await post(db, { ref: `AAE-BOT${String(i).padStart(5, '0')}`, email: 'bot@example.test', rating: 5, token: 'x' });
  const unresolved = events(db).filter(e => !e.payload.booking_id);
  assert.equal(unresolved.length, 1, 'sixty unknown refs, one capped event');
  // Next hour, a new event.
  const t = Date.parse('2026-12-24T15:10:00Z');
  assert.notEqual(reviewRefusalKey({ bookingId: BOOKING.id, reason: 'bad_link', now: t }), reviewRefusalKey({ bookingId: BOOKING.id, reason: 'bad_link', now: t + 3600000 }));
  assert.equal(reviewRefusalKey({ bookingId: BOOKING.id, reason: 'bad_link', now: t }), reviewRefusalKey({ bookingId: BOOKING.id, reason: 'bad_link', now: t + 60000 }));
  console.log('PASS dedupe: one event per booking, reason and hour across instances; unknown refs capped per reason and hour');
}

// ── 3. The record never changes or slows the customer's answer ──────────────
{
  const cases = [
    { ref: BOOKING.ref, email: 'someone.else@example.test', rating: 5, token: tokenFor(BOOKING) },
    { ref: 'AAE-NOSUCH01', email: BOOKING.customer_email, rating: 5, token: 'x' },
    { ref: BOOKING.ref, email: BOOKING.customer_email, rating: 5 },
  ];
  for (const body of cases) {
    _resetReviewRefusalMemoryForTests();
    const normal = await post(freshDb(), body);
    _resetReviewRefusalMemoryForTests();
    const refused = await post(freshDb(), body, { recordOperationalEvents: async () => ({ ok: false, error: 'insert refused' }) });
    _resetReviewRefusalMemoryForTests();
    const thrown = await post(freshDb(), body, { recordOperationalEvents: async () => { throw new Error('database down'); } });
    _resetReviewRefusalMemoryForTests();
    const started = Date.now();
    const slow = await post(freshDb(), body, { recordOperationalEvents: () => new Promise(() => {}) });
    const took = Date.now() - started;
    for (const other of [refused, thrown, slow]) {
      assert.equal(other.statusCode, normal.statusCode, 'same status whatever the record did');
      assert.deepEqual(other.body, normal.body, 'same words whatever the record did');
    }
    assert.ok(took < REVIEW_REFUSAL_RECORD_BUDGET_MS + 400, `a record that never answers holds the reply at most the budget (${took} ms)`);
  }
  // withinBudget itself: never throws, never waits past the budget.
  assert.deepEqual(await withinBudget(Promise.reject(new Error('x')), 50), { error: 'x' });
  assert.deepEqual(await withinBudget(new Promise(() => {}), 20), { timedOut: true });
  console.log('PASS a failed, thrown or hanging record changes nothing the customer sees and holds the answer at most ' + REVIEW_REFUSAL_RECORD_BUDGET_MS + ' ms');
}

// ── 4. The owner's list ──────────────────────────────────────────────────────
{
  _resetReviewRefusalMemoryForTests();
  const second = bookingRow({ id: uuid(2), ref: 'AAE-FIXTURE02', customer_email: 'sam.sample@example.test', customer_name: 'Sam Sample', assembler_id: uuid(102), assembler_name: 'Robin Sample', completed_at: '2026-12-22T23:58:00Z' });
  const third = bookingRow({ id: uuid(3), ref: 'AAE-FIXTURE03', customer_email: 'lee.later@example.test', review_requested_at: '2026-12-22T14:00:00Z', review_request_count: 1 });
  const db = reviewDatabase({
    bookings: [bookingRow({ review_requested_at: '2026-12-22T14:00:00Z', review_request_count: 1 }), second, third],
    profiles: [{ id: uuid(101), full_name: 'Casey Fixture' }, { id: uuid(102), full_name: 'Robin Sample' }, { id: uuid(103), full_name: 'Jo Helper' }],
    booking_crew: [crewRow({ booking_id: uuid(2), easer_id: uuid(103) })],
  });
  await recordReviewRefusal(db, { reason: 'link_expired', channel: 'web', status: 403, booking: { id: uuid(1), ref: 'AAE-FIXTURE01' } });
  await recordReviewRefusal(db, { reason: 'save_failed', channel: 'app', status: 500, booking: { id: uuid(2), ref: 'AAE-FIXTURE02' } });
  await recordReviewRefusal(db, { reason: 'bad_link', channel: 'web', status: 403, booking: { id: uuid(3), ref: 'AAE-FIXTURE03' } });
  await recordReviewRefusal(db, { reason: 'booking_not_found', channel: 'web', status: 404, ref: 'AAE-TYPO0001' });
  // Booking 3 was reviewed afterwards: it leaves the list.
  db.db.reviews.push(reviewRow({ id: uuid(903), booking_id: uuid(3) }));
  const list = await loadReviewRefusals(db);
  assert.equal(list.resolvedLater, 1, 'a booking reviewed later is counted, not listed');
  assert.deepEqual(list.rows.map(r => [r.ref, r.reason]).sort(), [['AAE-FIXTURE01', 'link_expired'], ['AAE-FIXTURE02', 'save_failed'], [null, 'booking_not_found']].sort());
  const expired = list.rows.find(r => r.reason === 'link_expired');
  assert.equal(expired.reasonText, 'The secure review link had expired.');
  assert.equal(expired.next, 'send_link');
  assert.equal(expired.canSend, true, 'a fresh link can go out');
  assert.equal(expired.resend, true, 'the send is a resend: one request already went out');
  assert.equal(expired.asks, 1);
  assert.deepEqual(expired.easers, [{ id: uuid(101), name: 'Casey Fixture', role: 'lead' }]);
  const crewJob = list.rows.find(r => r.reason === 'save_failed');
  assert.deepEqual(crewJob.easers.map(e => [e.name, e.role]), [['Robin Sample', 'lead'], ['Jo Helper', 'helper']], 'a crew job names every pro');
  assert.deepEqual(crewJob.channels, ['app']);
  const unknown = list.rows.find(r => !r.bookingId);
  assert.equal(unknown.next, 'none');
  assert.equal(unknown.canSend, false);
  // The send-link verdict is the one ask rule: three asks and no more.
  db.db.bookings[0].review_request_count = 3;
  const capped = (await loadReviewRefusals(db)).rows.find(r => r.reason === 'link_expired');
  assert.equal(capped.canSend, false);
  assert.match(capped.blockedReason, /asked 3 times/);
  console.log('PASS the owner list: booking, Easers (crew included), reason in owner words, next step, send-link verdict from the 3-ask rule; reviewed-later drops off');
}

// ── 5. Review status by job, from the one ask rule ───────────────────────────
{
  // The facts verified in production on 2026-12-24, with invented names.
  const NOW = Date.parse('2026-12-24T16:00:00Z');
  const lead = uuid(201);
  const owners = uuid(202);
  const job1 = bookingRow({ id: uuid(11), ref: 'AAE-JOBONE001', assembler_id: lead, assembler_name: 'Robin Sample', completed_at: '2026-12-16T20:00:00Z', review_requested_at: '2026-12-22T14:00:00Z', review_request_count: 1, customer_email: 'one@example.test' });
  const job2 = bookingRow({ id: uuid(12), ref: 'AAE-JOBTWO002', assembler_id: lead, assembler_name: 'Robin Sample', completed_at: '2026-12-22T23:58:00Z', customer_email: 'two@example.test' });
  const reviewed = bookingRow({ id: uuid(13), ref: 'AAE-REVIEWED3', assembler_id: owners, assembler_name: 'Casey Fixture', completed_at: '2026-12-19T18:00:00Z', review_requested_at: '2026-12-21T14:00:00Z', review_request_count: 1, customer_email: 'three@example.test' });
  const held = bookingRow({ id: uuid(14), ref: 'AAE-HELDCASE4', assembler_id: owners, assembler_name: 'Casey Fixture', completed_at: '2026-12-18T18:00:00Z', customer_email: 'four@example.test' });
  const test = bookingRow({ id: uuid(15), ref: 'AAE-TESTJOB05', is_test_booking: true, completed_at: '2026-12-20T18:00:00Z' });
  const old = bookingRow({ id: uuid(16), ref: 'AAE-OLDJOB006', assembler_id: lead, assembler_name: 'Robin Sample', completed_at: '2026-11-10T18:00:00Z', review_requested_at: '2026-11-12T14:00:00Z', review_request_count: 1, customer_email: 'six@example.test' });
  const db = reviewDatabase({
    bookings: [job1, job2, reviewed, held, test, old],
    reviews: [reviewRow({ booking_id: uuid(13), rating: 5, body: '', created_at: '2026-12-21T10:10:00Z' })],
    operations_cases: [
      { id: 'c1', case_ref: 'CASE-FIX0001', booking_id: uuid(11), case_type: 'quality', created_by_type: 'customer', status: 'resolved', resolved_at: '2026-12-21T20:00:00Z', closed_at: '2026-12-21T20:00:00Z', updated_at: '2026-12-21T20:00:00Z' },
      { id: 'c2', case_ref: 'CASE-FIX0002', booking_id: uuid(14), case_type: 'damage', created_by_type: 'customer', status: 'open' },
    ],
    notification_log: [
      { booking_id: uuid(11), recipient_type: 'customer', notification_type: 'review_request_1', status: 'sent', sent_at: '2026-12-22T14:00:00Z' },
      { booking_id: uuid(13), recipient_type: 'customer', notification_type: 'review_request_1', status: 'sent', sent_at: '2026-12-21T14:00:00Z' },
    ],
    profiles: [{ id: lead, full_name: 'Robin Sample' }, { id: owners, full_name: 'Casey Fixture' }],
  });
  const status = await reviewStatusByJob(db, { now: NOW });
  const byRef = new Map(status.rows.map(r => [r.ref, r]));
  assert.ok(!byRef.has('AAE-TESTJOB05'), 'test bookings are left out');
  assert.equal(status.rows.length, 5, 'every completed real job in 60 days');
  const one = byRef.get('AAE-JOBONE001');
  assert.equal(one.state, 'waiting');
  assert.equal(one.asks, 1);
  assert.equal(one.lastAskedAt, '2026-12-22T14:00:00.000Z');
  assert.equal(one.nextAskAt, '2026-12-27T14:00:00.000Z', 'the follow-up goes out on the Dec 27 run');
  const two = byRef.get('AAE-JOBTWO002');
  assert.equal(two.state, 'waiting');
  assert.equal(two.asks, 0);
  assert.equal(two.nextAskAt, '2026-12-25T14:00:00.000Z', 'the first ask goes out on the Dec 25 run');
  const three = byRef.get('AAE-REVIEWED3');
  assert.equal(three.state, 'reviewed');
  assert.deepEqual(three.review, { rating: 5, at: '2026-12-21T10:10:00Z', approved: true });
  assert.deepEqual(three.easers, [{ id: owners, name: 'Casey Fixture', role: 'lead' }], 'the review sits with the Easer who did the job');
  const four = byRef.get('AAE-HELDCASE4');
  assert.equal(four.state, 'held');
  assert.equal(four.caseRef, 'CASE-FIX0002');
  assert.equal(four.canSend, true, 'the owner may still send, after the case warning');
  assert.match(four.caseWarning, /CASE-FIX0002/);
  assert.equal(byRef.get('AAE-OLDJOB006').state, 'window_closed');
  for (const row of status.rows) assert.equal(row.label, REVIEW_STATUS_LABELS[row.state]);
  // Filtered on the server: the Easer the owner asked about.
  const robin = await reviewStatusByJob(db, { now: NOW, easerId: lead });
  assert.deepEqual(robin.rows.map(r => r.ref), ['AAE-JOBTWO002', 'AAE-JOBONE001', 'AAE-OLDJOB006']);
  assert.ok(robin.rows.every(r => r.state !== 'reviewed'), 'that Easer has no review: the screen says so in one look');
  assert.deepEqual(status.easers.map(e => [e.name, e.jobs]), [['Casey Fixture', 2], ['Robin Sample', 3]]);
  // The same decision the sender makes (no second rule).
  const decision = reviewAskDecision(job2, { reviewed: new Set(), cases: new Map(), suppressed: new Set(), hasCount: true, now: NOW, log: new Map() });
  assert.equal(decision.state, 'wait');
  assert.equal(decision.nextAt, Date.parse('2026-12-24T23:58:00Z'));
  assert.equal(nextReviewRunAt(decision.nextAt), Date.parse('2026-12-25T14:00:00Z'));
  assert.equal(nextReviewRunAt(Date.parse('2026-12-25T14:00:00Z')), Date.parse('2026-12-25T14:00:00Z'));
  // The date shown is the date it is sent, whatever second either run starts:
  // asked at 14:00:41, the follow-up shows Dec 27 and the Dec 27 run sends it
  // even when that run starts at 14:00:05.
  {
    const askedLate = { ...job1, review_requested_at: '2026-12-22T14:00:41Z' };
    const ctx = at => ({ now: Date.parse(at), cases: new Map(), log: new Map(), suppressed: new Set(), hasCount: true });
    assert.equal(reviewJobStatus(askedLate, ctx('2026-12-24T16:00:00Z')).nextAskAt, '2026-12-27T14:00:00.000Z');
    const decideAt = at => reviewAskDecision(askedLate, { reviewed: new Set(), cases: new Map(), suppressed: new Set(), hasCount: true, now: Date.parse(at), log: new Map() }).state;
    assert.equal(decideAt('2026-12-27T14:00:05Z'), 'due', 'the Dec 27 run sends it, early start or not');
    assert.equal(decideAt('2026-12-27T14:00:50Z'), 'due');
    assert.equal(decideAt('2026-12-26T14:00:30Z'), 'wait', 'never a day early');
    // A first ask is never promised for a run after the window closes.
    const lateManual = { ...job2, completed_at: '2026-11-26T15:00:00Z', review_requested_at: '2026-12-22T14:00:00Z', review_request_count: 1 };
    const closing = reviewJobStatus(lateManual, ctx('2026-12-24T16:00:00Z'));
    assert.equal(closing.state, 'asks_used', 'the follow-up would fall after the 30-day window: nothing promised');
    assert.equal(closing.nextAskAt, null);
  }
  // Gates name their reason.
  const paused = reviewJobStatus({ ...job2, payout_paused_at: '2026-12-23T00:00:00Z', completed_at: '2026-12-20T00:00:00Z' }, { now: NOW, cases: new Map(), log: new Map(), suppressed: new Set(), hasCount: true });
  assert.deepEqual([paused.state, paused.reason], ['not_sent', 'the Easer payout is paused']);
  const unsub = reviewJobStatus({ ...job2, completed_at: '2026-12-20T00:00:00Z' }, { now: NOW, cases: new Map(), log: new Map(), suppressed: new Set(['two@example.test']), hasCount: true });
  assert.deepEqual([unsub.state, unsub.reason], ['not_sent', 'the customer unsubscribed from these emails']);
  // The sender's hour is the cron's hour.
  const cron = JSON.parse(read('vercel.json')).crons.find(c => c.path === '/api/cron/review-request');
  assert.equal(cron.schedule, `0 ${REVIEW_ASK_RUN_HOUR_UTC} * * *`, 'REVIEW_ASK_RUN_HOUR_UTC matches vercel.json');
  console.log('PASS review status by job: one ask rule, production facts reproduced (held then sent, first ask Dec 25, follow-up Dec 27), filtered on the server, test jobs out');
}

// ── 6. The owner API and panel; the review page ──────────────────────────────
{
  _resetReviewRefusalMemoryForTests();
  const db = reviewDatabase({
    bookings: [bookingRow({ id: uuid(13), ref: 'AAE-REVIEWED3', assembler_id: uuid(202), assembler_name: 'Casey Fixture', completed_at: '2026-12-19T18:00:00Z' })],
    reviews: [reviewRow({ booking_id: uuid(13) })],
    profiles: [{ id: uuid(202), full_name: 'Casey Fixture' }],
  });
  await recordReviewRefusal(db, { reason: 'email_mismatch', status: 403, booking: { id: uuid(13), ref: 'AAE-REVIEWED3' } });
  const truth = await import('../api/_reviews-truth.js');
  const attempts = await import('../api/_review-attempts.js');
  const asks = await import('../api/_review-asks.js');
  const { handler } = await loadHandler('api/owner/reviews.js', {
    getSupabase: () => db, verifyOwner: () => true, loadReviews: truth.loadReviews, summarizeReviews: truth.summarizeReviews,
    recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, logActivity: async () => ({ ok: true }),
    loadReviewRefusals: attempts.loadReviewRefusals, reviewStatusByJob: asks.reviewStatusByJob,
  });
  const res = response();
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reviews.length, 1, 'the one real review is listed');
  assert.equal(res.body.reviews[0].booking_ref, 'AAE-REVIEWED3', 'with its booking');
  assert.deepEqual(res.body.reviews[0].easers, [{ id: uuid(202), name: 'Casey Fixture', role: 'lead' }], 'and its Easer');
  assert.deepEqual(res.body.summary, summarizeReviews(await loadReviews(db)));
  assert.deepEqual(res.body.notSaved.rows, [], 'a refusal on a booking that now has its review is not listed');
  assert.equal(res.body.notSaved.resolvedLater, 1);
  assert.ok(Array.isArray(res.body.byJob.rows));
  // One list that cannot be read says so; the others still load.
  const broken = reviewDatabase({ reviews: [], bookings: [] }, { failOn: { operational_events: { select: { message: 'permission denied' } } } });
  const { handler: h2 } = await loadHandler('api/owner/reviews.js', {
    getSupabase: () => broken, verifyOwner: () => true, loadReviews: truth.loadReviews, summarizeReviews: truth.summarizeReviews,
    recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, logActivity: async () => ({ ok: true }),
    loadReviewRefusals: attempts.loadReviewRefusals, reviewStatusByJob: asks.reviewStatusByJob,
  });
  const res2 = response();
  await h2({ method: 'GET', headers: {}, query: {} }, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.notSaved.rows, null, 'never an empty list in place of an unread one');
  assert.match(res2.body.notSaved.error, /could not be loaded/);
  // The easer filter is a UUID or nothing.
  const res3 = response();
  await handler({ method: 'GET', headers: {}, query: { easer: "x' or 1=1" } }, res3);
  assert.equal(res3.body.byJob.easerId, null);

  // The panel renders the server's lists and counts; it never filters by Easer itself.
  const panel = read('owner/assets/reviews.js');
  assert.match(read('owner/index.html'), /<script src="\/owner\/assets\/reviews\.js" defer><\/script>/);
  assert.match(panel, /'\/api\/owner\/reviews' \+ \(state\.easer \? '\?easer=' \+ encodeURIComponent\(state\.easer\) : ''\)/, 'the Easer filter is a server request');
  assert.doesNotMatch(panel, /easers\.some\(|\.filter\(function \(r\) \{ return r\.easers/, 'the panel never decides which jobs an Easer worked');
  assert.match(panel, /counts\.notsaved = L\.notSaved\.rows \? L\.notSaved\.rows\.length : null/, 'the count is the list');
  assert.match(panel, /counts\.byjob = L\.byJob\.rows \? L\.byJob\.rows\.length : null/);
  assert.match(panel, /fetch\('\/api\/review-request'/, 'a fresh link goes through the owner\'s Request Review path');
  assert.match(panel, /REVIEW_CASE_OPEN/, 'an open case is confirmed before sending');
  assert.doesNotMatch(read('owner/index.html'), /function renderReviews\(|var allReviews = \[\]/, 'one panel, not two');

  // The review page retries once on our failure and keeps the stars and words.
  const page = read('review.html');
  const submit = page.slice(page.indexOf('async function submitReview'), page.indexOf('function showErr('));
  assert.match(submit, /retry: !r\.ok && r\.status >= 500/, 'a 5xx is retried');
  assert.match(submit, /retry: true, offline: true/, 'no answer at all is retried');
  assert.match(submit, /if \(answer\.retry\) \{[\s\S]*?await postReview\(/, 'once, automatically');
  assert.equal((submit.match(/await postReview\(/g) || []).length, 2, 'exactly one retry');
  assert.match(submit, /second\.status === 409 && second\.data && second\.data\.code === 'REVIEW_EXISTS'[\s\S]*?showThankYou\(null\)/, 'a first try that saved after all is a thank-you, not an error');
  assert.match(page, /sessionStorage\.setItem\(REVIEW_DRAFT_KEY/, 'stars and words are kept in the tab');
  assert.match(page, /function restoreReviewDraft/);
  assert.match(page, /clearReviewDraft\(\);\s*TIP\.reward = data\.reward/, 'cleared once the review saves');
  assert.doesNotMatch(submit, /Something went wrong/, 'plain words, not a shrug');
  console.log('PASS owner API and panel: the real review with its booking and Easer, refusals and status by job from the server; the review page retries once and keeps the draft');
}

// ── 7. Wiring: every refusal in api/review.js goes through the record ──────
{
  const api = read('api/review.js');
  const postPart = api.slice(api.indexOf('// ── POST'));
  const direct = [...postPart.matchAll(/res\.status\((\d{3})\)/g)].map(m => m[1]).filter(code => code !== '200' && code !== '405');
  assert.deepEqual(direct, [], 'no refusal after parsing answers without the record');
  assert.match(api, /onRefused: \(\) => withinBudget\(recordReviewRefusal\(/, 'the rate limiter\'s refusal is recorded');
  assert.match(api, /catch \(error\) \{\s*console\.error\('\[review\] submit failed:'/, 'an unexpected error is answered and recorded');
  assert.match(read('api/_observability.js'), /ignoreDuplicates\s*\?\s*await sb\.from\(OPERATIONAL_EVENTS_TABLE\)\.upsert\(filled, \{ onConflict: 'request_id,event_type', ignoreDuplicates: true \}\)/);
  console.log('PASS wiring: every non-2xx answer of the review POST is recorded');
}

console.log('\nReview attempts visible: PASS');

#!/usr/bin/env node
// The review flow, end to end, after the 2026-12-20 audit.
//
// Production then: 12 real completed jobs, 11 asked, 0 reviews. One customer
// (AAE-URF7O9P3XY) got six review emails. The owner's "Review requests due: 1"
// tile pointed at AAE-JMVJPSQXFJ, a booking with an open complaint the
// automatic sender was rightly holding. A 1-star review would have reached the
// Easer's phone, comment and all, and the owner not at all. The review page
// said "Your review is live" and "Posted publicly" about reviews nobody
// publishes. Hiding a review left it in the Easer's rating.
//
// Every assertion here runs offline: in-memory tables, stubbed senders, no
// network, no environment file, no message to anyone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleReviewAlerts, reviewAlertLevel, easerReviewPush, reviewCaseSubject, parseReviewCaseSubject, REVIEW_CASE_SOURCE_PREFIX } from '../api/_review-alerts.js';
import {
  caseHoldsReviewAsk, reviewAskDecision, summarizeReviewCases, planReviewAsks, reviewAskRow,
  reviewAskVerdict, loadReviewAskVerdicts, reviewAskStatus, REVIEW_ASK_RULES, reviewAskKey, REVIEW_NOT_SENT_EVENT,
} from '../api/_review-asks.js';
import {
  annotateReviews, countsTowardRating, summarizeRating, recalcEaserRating, rankingRating,
  dispatchRatingPoints, meetsTierRating, RATING_PRIOR, TIER_MIN_REVIEWS,
} from '../api/_reviews-truth.js';
import { ensureReviewReward, reviewRewardTerms, REVIEW_INCENTIVE_DISCLOSURE } from '../api/_review-rewards.js';
import { buildReviewRewardEmail, sendReviewRewardEmail, rewardEmailSent, healReviewRewards } from '../api/_review-reward-email.js';
import { cronRunSummary, runLoggedCron } from '../api/cron/_cron-logger.js';
import { renderEmail, ownerEmail, EMAIL_SIGN_OFF_SLOT } from '../api/_email.js';
import { maskCustomerNameForEaser } from '../api/booking/_customer-contact-release.js';
import { deservedTier } from '../api/cron/tier-check.js';
import { ratingLine } from '../api/assembler/tier-status.js';
import { reviewVisibilityMessage } from '../api/owner/reviews.js';
import { loadReviewsLeft, reviewsSummaryHtml } from '../api/cron/daily-summary.js';
import { refuseReview, recordReviewRefusal, withinBudget } from '../api/_review-attempts.js';
import { reviewTokenFailure } from '../api/_review-token.js';
import { loadReviewCredits } from '../api/_reviews-truth.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const DAY = 86400000;
const NOW = Date.parse('2026-12-21T15:00:00Z');
const ago = days => new Date(NOW - days * DAY).toISOString();

// ── An in-memory table store with the PostgREST calls these modules make ────
function database(initial = {}, { unique = {} } = {}) {
  const rows = structuredClone(initial);
  const failures = new Map();
  const writes = [];
  const db = {
    rows, failures, writes,
    from(table) {
      rows[table] ||= [];
      let op = 'select';
      let payload;
      let single = false;
      const predicates = [];
      const query = {
        select() { return query; },
        eq(field, value) { predicates.push(row => row[field] === value); return query; },
        neq(field, value) { predicates.push(row => row[field] !== value); return query; },
        in(field, values) { predicates.push(row => values.includes(row[field])); return query; },
        is(field, value) { predicates.push(row => (row[field] ?? null) === value); return query; },
        not(field, operator, value) {
          if (operator === 'is') predicates.push(row => (row[field] ?? null) !== value);
          if (operator === 'in') predicates.push(row => !String(value).slice(1, -1).split(',').map(v => v.replace(/"/g, '')).includes(row[field]));
          return query;
        },
        like(field, pattern) {
          const prefix = String(pattern).replace(/%$/, '');
          predicates.push(row => String(row[field] || '').startsWith(prefix));
          return query;
        },
        gte(field, value) { predicates.push(row => row[field] != null && row[field] >= value); return query; },
        gt(field, value) { predicates.push(row => row[field] != null && row[field] > value); return query; },
        lt(field, value) { predicates.push(row => row[field] != null && row[field] < value); return query; },
        lte(field, value) { predicates.push(row => row[field] != null && row[field] <= value); return query; },
        or() { return query; },
        order() { return query; },
        limit() { return query; },
        range() { return query; },
        maybeSingle() { single = true; return query; },
        single() { single = true; return query; },
        update(value) { op = 'update'; payload = structuredClone(value); return query; },
        insert(value) { op = 'insert'; payload = structuredClone(value); return query; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            const failure = failures.get(`${table}:${op}`);
            if (failure) {
              if (typeof failure === 'object' && failure.times != null) {
                failure.times -= 1;
                if (failure.times <= 0) failures.delete(`${table}:${op}`);
              }
              return { data: null, error: { message: failure.message || String(failure), code: failure.code } };
            }
            let data = rows[table].filter(row => predicates.every(predicate => predicate(row)));
            if (op === 'insert') {
              const list = Array.isArray(payload) ? payload : [payload];
              const key = unique[table];
              if (key && list.some(row => rows[table].some(existing => existing[key] === row[key]))) {
                return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint on ${key}` } };
              }
              data = list.map(row => ({ id: `${table}-${rows[table].length + 1}`, ...row }));
              rows[table].push(...data);
              writes.push({ table, op, rows: data });
            } else if (op === 'update') {
              data.forEach(row => Object.assign(row, payload));
              writes.push({ table, op, payload });
            }
            return { data: structuredClone(single ? data[0] || null : data), error: null };
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
  return db;
}

// Runs a handler file with its imports replaced by the given dependencies,
// the same way scripts/test-postjob-announcement-notifications.mjs does.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function loadHandler(path, dependencies, exports = 'handler') {
  const source = read(path)
    .replace(/^﻿/, '')
    .replace(/^import [\s\S]*?;\n/gm, '')
    .replace(/export default async function/g, 'async function')
    .replace(/export async function/g, 'async function')
    .replace(/export function/g, 'function')
    .replace(/export const/g, 'const');
  return new AsyncFunction(...Object.keys(dependencies), `${source}\nreturn {${exports}};`)(...Object.values(dependencies));
}
const response = () => ({
  statusCode: 200, body: null,
  status(value) { this.statusCode = value; return this; },
  json(value) { this.body = value; return this; },
});

const booking = (overrides = {}) => ({
  id: 'b-1', ref: 'AAE-REVIEW01', service: 'TV Mounting', customer_name: 'Dana Reyes',
  customer_email: 'dana@example.com', customer_phone: '5125550100', status: 'completed',
  completed_at: ago(3), assembler_id: 'easer-1', assembler_name: 'Sam Carter',
  is_test_booking: false, return_visit_required: false, review_request_count: 0,
  ...overrides,
});

// ── 1. A low rating reaches the owner; the Easer's push carries no comment ──
{
  assert.equal(reviewAlertLevel(1), 'case');
  assert.equal(reviewAlertLevel(2), 'case');
  assert.equal(reviewAlertLevel(3), 'alert');
  assert.equal(reviewAlertLevel(4), 'none');
  assert.equal(reviewAlertLevel(5), 'none');

  const run = async (rating, body, overrides = {}, opts = {}) => {
    const sb = database({ profiles: [{ id: 'owner-1', is_owner: true }, { id: 'easer-1', is_owner: false }] });
    const cases = [];
    const emails = [];
    const pushes = [];
    const deps = {
      createOperationCase: opts.createOperationCase || (async (_sb, input) => { cases.push(input); return { case_ref: 'CASE-REV00001' }; }),
      sendEmail: async message => { emails.push(message); return opts.emailResult || { ok: true }; },
      sendPushToUser: async (id, payload, meta) => { pushes.push({ id, payload, meta }); return { ok: true }; },
    };
    const result = await handleReviewAlerts(sb, { booking: booking(overrides), rating, body, easerName: 'Sam Carter' }, deps);
    return { result, cases, emails, pushes };
  };

  const comment = 'He cracked the drywall and left without cleaning up.';
  const one = await run(1, comment);
  assert.equal(one.result.level, 'case');
  assert.equal(one.result.caseRef, 'CASE-REV00001');
  assert.equal(one.cases.length, 1, 'a 1-star review opens one case');
  assert.equal(one.cases[0].caseType, 'quality');
  assert.equal(one.cases[0].source, 'customer_review');
  assert.equal(one.cases[0].sourceRef, `${REVIEW_CASE_SOURCE_PREFIX}b-1`, 'one case per booking: the source_ref is the idempotency key');
  assert.equal(one.cases[0].severity, 'high');
  assert.equal(one.cases[0].bookingId, 'b-1');
  assert.equal(one.cases[0].subject, reviewCaseSubject(1, 'AAE-REVIEW01'));
  assert.equal(one.emails.length, 1, 'the owner is emailed');
  assert.equal(one.emails[0].to, ownerEmail());
  assert.equal(one.emails[0].meta.recipientType, 'owner');
  assert.equal(one.emails[0].meta.notificationKey, 'review_alert:b-1', 'one alert per booking');
  for (const part of ['AAE-REVIEW01', '1 of 5', 'cracked the drywall', 'Sam Carter', 'CASE-REV00001']) {
    assert.ok(one.emails[0].html.includes(part), `the owner email names ${part}`);
  }
  const ownerPush = one.pushes.find(p => p.id === 'owner-1');
  assert.ok(ownerPush, 'the owner is pushed');
  assert.equal(ownerPush.meta.recipientType, 'owner');
  const easerPush = one.pushes.find(p => p.id === 'easer-1');
  assert.equal(easerPush.payload.body, 'New review on AAE-REVIEW01. Open your reviews to read it.');
  assert.doesNotMatch(JSON.stringify(easerPush.payload), /drywall|1-star|1 star/, 'the Easer push carries neither the comment nor the rating');

  const two = await run(2, '');
  assert.equal(two.cases.length, 1, 'a 2-star review opens a case too');
  assert.equal(two.cases[0].severity, 'normal');
  assert.match(two.emails[0].html, /No comment left\./);

  // Until migration 144, the database refuses the new source: the case opens as
  // a customer report with the same source_ref, so nothing is lost.
  const sources = [];
  const fallback = await run(1, comment, {}, {
    createOperationCase: async (_sb, input) => {
      sources.push(input.source);
      if (input.source === 'customer_review') {
        const error = new Error('new row violates check constraint "operations_cases_source_check"');
        error.code = '23514';
        throw error;
      }
      return { case_ref: 'CASE-REV00002' };
    },
  });
  assert.deepEqual(sources, ['customer_review', 'customer_report']);
  assert.equal(fallback.result.caseRef, 'CASE-REV00002');

  // A case that cannot open at all is said in the owner's email, not hidden.
  const noCase = await run(1, comment, {}, { createOperationCase: async () => { throw new Error('rpc down'); } });
  assert.equal(noCase.result.caseRef, null);
  assert.match(noCase.result.caseError, /rpc down/);
  assert.match(noCase.emails[0].html, /No case could be opened: rpc down/);

  const three = await run(3, 'Fine, a little late.');
  assert.equal(three.cases.length, 0, 'a 3-star review opens no case');
  assert.equal(three.emails.length, 1, 'but the owner is told');
  assert.doesNotMatch(three.emails[0].subject, /case opened/);
  assert.match(three.emails[0].html, /No case was opened/);

  const five = await run(5, 'Fast and tidy.');
  assert.equal(five.cases.length, 0);
  assert.equal(five.emails.length, 0, 'a 5-star review waits for the daily summary');
  assert.equal(five.pushes.find(p => p.id === 'easer-1').payload.body, 'Fast and tidy.', 'a good review still reaches the Easer in full');

  const rehearsal = await run(1, comment, { is_test_booking: true });
  assert.equal(rehearsal.cases.length + rehearsal.emails.length, 0, 'a test booking raises nothing for the owner');

  const failedMail = await run(1, comment, {}, { emailResult: { ok: false, error: 'provider down' } });
  assert.equal(failedMail.result.ownerEmail, 'provider down', 'a failed owner email is reported, never thrown');

  assert.deepEqual(parseReviewCaseSubject(reviewCaseSubject(2, 'AAE-ABC123')), { rating: 2, ref: 'AAE-ABC123' });
  assert.deepEqual(parseReviewCaseSubject('Something else'), { rating: null, ref: null });
  assert.equal(easerReviewPush({ rating: 4, ref: 'AAE-X', body: '', service: 'Furniture Assembly' }).body, 'For Furniture Assembly.');

  const liveOps = read('api/owner/live-ops.js');
  assert.match(liveOps, /\.from\('operations_cases'\)[\s\S]{0,300}\.eq\('case_type', 'quality'\)\s*\.not\('status', 'in', '\("resolved","closed"\)'\)/,
    'Live Ops reads the open quality cases');
  assert.match(liveOps, /startsWith\(REVIEW_CASE_SOURCE_PREFIX\)/, 'and keeps the ones a review opened, by their source_ref');
  assert.match(liveOps, /type: 'low_rating_review_case'/);
  assert.match(liveOps, /\['low-rating review cases', reviewCasesRes\.error\]/, 'an unreadable case list is said, not shown as zero');
  assert.match(read('owner/assets/cases.js'), /customer_review: 'Customer review'/);
  assert.match(read('api/review.js'), /handleReviewAlerts\(sb, \{/);
  console.log('PASS low ratings: 1-2 stars open a case and reach the owner by email and push; 3 stars alert; the Easer push carries no comment');
}

// ── 2. The customer is told what is true ────────────────────────────────────
{
  const page = read('review.html');
  const { REVIEW_SAVED_MESSAGE } = await loadHandler('api/review.js', {}, 'REVIEW_SAVED_MESSAGE');
  assert.equal(REVIEW_SAVED_MESSAGE, 'Thanks. Your review was sent to our team and your pro.');
  assert.match(page, /<div class="success-title">Thanks\.<\/div>\s*<p class="success-desc"[^>]*>Your review was sent to our team and your pro\.<\/p>/);
  assert.doesNotMatch(page, /Your review is live/, 'nothing is published');
  assert.doesNotMatch(page, /Posted publicly/);
  assert.doesNotMatch(page, /before posting/);
  assert.doesNotMatch(page, /helps other homeowners/);

  // The thank-you code shows the moment the review saves, before any tip step.
  const submit = page.slice(page.indexOf('async function submitReview'));
  const saved = submit.indexOf('// The review is saved.');
  const early = submit.indexOf('showReviewReward(data.reward, data.rewardPending)');
  // The tip step (fix/tips-platform-charges) starts with startTip().
  const tip = submit.indexOf('startTip(');
  assert.ok(saved > -1 && early > saved && early < tip, 'the code shows as soon as the review saves, before the tip');
  // The code box lives outside the success screen, so it can show while the
  // form (and a tip) is still open.
  const successState = page.slice(page.indexOf('<div id="success-state"'), page.indexOf('<!-- The thank-you code.'));
  assert.doesNotMatch(successState, /id="review-reward"/, 'the code box is not locked inside the success screen');
  assert.match(page, /id="review-reward-success-slot"/);
  assert.match(page, /review-reward-terms/);
  assert.match(page, /'We will email you the code\.'/, 'a code the server could not issue yet is promised by email, not dropped');

  // Google sits in a section of its own, the same for every rating, never
  // directly under the code.
  const elsewhere = page.slice(page.indexOf('<div id="review-elsewhere"'));
  assert.ok(elsewhere.indexOf('id="google-review-link"') > -1 && elsewhere.indexOf('id="google-review-link"') < elsewhere.indexOf('</div>'),
    'the Google link is inside its own section');
  assert.match(page, /id="google-review-link"[^>]*class="btn btn-outline"/, 'Google is offered no louder than Facebook');
  assert.doesNotMatch(page.slice(page.indexOf('<script>')), /google-review-link/, 'no script shows, hides or moves the Google link by rating');
  assert.match(page, /Any rating qualifies\./);
  console.log('PASS copy: sent to our team and your pro, nothing public; the code shows on save; Google in its own section for every rating');
}

// ── 3. One review truth: the tile is the list the sender works from ─────────
{
  const sb = database({
    bookings: [
      booking({ id: 'due', ref: 'AAE-DUE00001' }),
      // AAE-JMVJPSQXFJ's shape: the customer's own support case is open.
      booking({ id: 'held', ref: 'AAE-HELD0001' }),
      booking({ id: 'easer-help', ref: 'AAE-EHELP001' }),
      booking({ id: 'early', ref: 'AAE-EARLY001', completed_at: ago(1) }),
      booking({ id: 'reviewed', ref: 'AAE-DONE0001' }),
      booking({ id: 'old-closed', ref: 'AAE-OLDC0001', completed_at: ago(45) }),
      booking({ id: 'old', ref: 'AAE-OLD00001', completed_at: ago(45) }),
      booking({ id: 'test', ref: 'AAE-TEST0001', is_test_booking: true }),
    ],
    operations_cases: [
      { id: 'c1', case_ref: 'CASE-HELD0001', booking_id: 'held', case_type: 'support', created_by_type: 'customer', status: 'open', updated_at: ago(1) },
      { id: 'c2', case_ref: 'CASE-EHLP0001', booking_id: 'easer-help', case_type: 'support', created_by_type: 'easer', status: 'open', updated_at: ago(1) },
      { id: 'c3', case_ref: 'CASE-OLDC0001', booking_id: 'old-closed', case_type: 'damage', created_by_type: 'customer', status: 'resolved', resolved_at: ago(3), updated_at: ago(3) },
    ],
    reviews: [{ booking_id: 'reviewed', rating: 5, approved: true }],
    email_suppressions: [],
  });
  const plan = await planReviewAsks(sb, { now: NOW });
  const dueRefs = plan.due.map(item => item.booking.ref).sort();
  assert.deepEqual(dueRefs, ['AAE-DUE00001', 'AAE-EHELP001', 'AAE-OLDC0001'],
    'due: never asked; an Easer help case does not hold; a job whose damage case closed 3 days ago is asked now');
  assert.deepEqual(plan.held.map(item => item.booking.ref), ['AAE-HELD0001'], 'the customer\'s open case holds the ask');
  const heldRow = reviewAskRow(plan.held[0]);
  assert.deepEqual(heldRow, {
    bookingId: 'held', ref: 'AAE-HELD0001', customer: 'Dana Reyes', service: 'TV Mounting',
    completedAt: plan.held[0].booking.completed_at, ask: 1, caseRef: 'CASE-HELD0001',
  });

  const monitor = read('api/owner/monitor.js');
  assert.match(monitor, /settle\(planReviewAsks\(sb/, 'the monitor plans with the cron\'s own rule');
  assert.match(monitor, /needsReviewCount: reviewRequestsDue\.length/, 'the count is the length of the due list');
  assert.match(monitor, /requestsDue: reviewRequestsDue/, 'the list ships with the count');
  assert.match(monitor, /\.filter\(countsTowardRating\)/, 'reviews counted the way the rating counts them');
  const owner = read('owner/index.html');
  assert.match(owner, /\(\(pd\.reviews \|\| \{\}\)\.requestsDue \|\| \[\]\)\.length/, 'the tile renders the server list length');
  assert.match(owner, /opsAction\('review_timeline'/, 'each due row opens the booking');
  const cron = read('api/cron/review-request.js');
  assert.match(cron, /plan = await planReviewAsks\(sb, \{ now \}\)/);
  assert.match(cron, /for \(const item of plan\.due\) \{\n    const \{ booking: b, step, attempt = 1, lastAttempt = false \} = item;/, 'the cron sends exactly the due list');
  console.log('PASS one truth: the "Review requests due" tile is the length of the list the sender sends, and opens into its rows');
}

// ── 4. Open cases delay the ask; the 30 days run from the later date ─────────
{
  const holds = (case_type, created_by_type) => caseHoldsReviewAsk({ case_type, created_by_type });
  for (const type of ['dispute', 'damage', 'quality', 'late_arrival', 'no_show', 'missing_hardware']) {
    assert.equal(holds(type, 'easer'), true, `${type} holds whoever opened it`);
  }
  assert.equal(holds('support', 'customer'), true, 'a customer complaint holds');
  assert.equal(holds('payment', 'customer'), true);
  assert.equal(holds('safety', 'customer'), true);
  assert.equal(holds('support', 'owner'), true, 'the owner logging a complaint for the customer holds');
  assert.equal(holds('support', 'easer'), false, 'Easer job help does not hold');
  assert.equal(holds('safety', 'easer'), false);
  assert.equal(holds('support', 'system'), false, 'a release request or AI receptionist case does not hold');
  assert.equal(holds('payment', 'stripe'), false, 'a card problem does not hold');
  assert.equal(holds('account', 'customer'), false, 'account cases never hold');
  assert.equal(holds('', ''), true, 'a case with no type recorded holds (fail safe)');

  const decide = (b, cases = [], extra = {}) => reviewAskDecision(b, {
    reviewed: new Set(), cases: summarizeReviewCases(cases), suppressed: new Set(), hasCount: true, now: NOW, ...extra,
  });
  const openCase = { booking_id: 'b-1', case_type: 'quality', created_by_type: 'customer', status: 'open', case_ref: 'CASE-Q0000001' };
  assert.equal(decide(booking(), [openCase]).state, 'held');
  assert.equal(decide(booking(), [{ ...openCase, status: 'resolved', resolved_at: ago(1) }]).state, 'due', 'closed: the ask goes out');
  assert.equal(decide(booking({ completed_at: ago(40) })).reason, 'window_closed', '30 days after completion with no case: done');
  assert.equal(decide(booking({ completed_at: ago(40) }), [{ ...openCase, status: 'closed', closed_at: ago(10) }]).state, 'due',
    'the window runs from the case closing, not the completion');
  assert.equal(decide(booking({ completed_at: ago(80) }), [{ ...openCase, status: 'closed', closed_at: ago(31) }]).reason, 'window_closed');
  assert.equal(decide(booking({ completed_at: ago(1) }), [openCase]).state, 'wait', 'not due yet is not held');
  assert.equal(decide(booking({ review_request_count: 1, review_requested_at: ago(6) })).step, 2, 'the follow-up after 5 days');
  assert.equal(decide(booking({ review_request_count: 2, review_requested_at: ago(6) })).reason, 'automatic_asks_used');
  assert.equal(decide(booking(), [], { reviewed: new Set(['b-1']) }).reason, 'reviewed');

  // The hold is written on the timeline once, however many runs it lasts.
  const sb = database({
    bookings: [booking({ id: 'held', ref: 'AAE-HELD0001' })],
    operations_cases: [{ id: 'c1', case_ref: 'CASE-HELD0001', booking_id: 'held', case_type: 'support', created_by_type: 'customer', status: 'open' }],
    reviews: [], email_suppressions: [], activity_logs: [],
  });
  const sent = [];
  const cronRuns = [];
  const { handler } = await loadHandler('api/cron/review-request.js', {
    getSupabase: () => sb,
    sendEmail: async message => { sent.push(message); return { ok: true }; },
    ownerEmail: () => 'owner@example.com',
    issueReviewToken: () => 'token',
    buildReviewEmail: step => ({ subject: `Review ${step}`, html: '<p>Review</p>', preheader: 'p' }),
    completionPhotoUrl: async () => null,
    minSendIntervalMs: () => 0,
    remainingDailyBudget: async () => ({ remaining: 20 }),
    broadcastFooter: () => '', unsubscribeUrl: () => '',
    planReviewAsks: (db, opts) => planReviewAsks(db, { ...opts, now: NOW }),
    REVIEW_HELD_EVENT: 'review_request_held',
    REVIEW_NOT_SENT_EVENT, reviewAskKey,
    healReviewRewards: async () => ({ checked: 0, issued: 0, emailed: 0, failed: 0 }),
    healReviewCases: async () => ({ checked: 0, opened: 0, failed: [] }),
    healEaserRatings: async () => ({ checked: 0, fixed: [], failed: [] }),
    logActivity: async (db, event) => {
      await db.from('activity_logs').insert({ booking_id: event.bookingId, event_type: event.eventType, description: event.description });
      return { ok: true };
    },
    runLoggedCron: (name, req, res, run) => runLoggedCron(name, req, res, run, { log: async (cron, summary) => { cronRuns.push({ cron, ...summary }); } }),
  });
  process.env.CRON_SECRET = 'offline-test';
  const request = { headers: { authorization: 'Bearer offline-test' } };
  for (let i = 0; i < 3; i++) await handler(request, response());
  assert.equal(sent.length, 0, 'a held ask sends nothing');
  const holdsLogged = sb.rows.activity_logs.filter(row => row.event_type === 'review_request_held');
  assert.equal(holdsLogged.length, 1, 'the timeline says "Review request held: open case" once');
  assert.match(holdsLogged[0].description, /^Review request held: open case CASE-HELD0001\./);
  sb.rows.operations_cases[0].status = 'resolved';
  sb.rows.operations_cases[0].resolved_at = ago(0);
  await handler(request, response());
  assert.equal(sent.length, 1, 'the ask goes out after the case closes');
  assert.equal(sent[0].meta.notificationKey, 'review:held:1');
  assert.equal(cronRuns.length, 4);
  assert.ok(cronRuns.every(run => run.cron === 'review-request' && run.status === 'ok'), 'every run is in cron_log');
  console.log('PASS open cases: complaint cases hold the ask, it goes after they close, the hold is logged once, the 30 days run from the later date');
}

// ── 5. The manual button: warned about a case, refused after a review, capped at 3 ──
{
  assert.equal(REVIEW_ASK_RULES.MAX_TOTAL, 3);
  const reviewed = reviewAskVerdict(booking(), { reviewed: true });
  assert.equal(reviewed.canSend, false);
  assert.equal(reviewed.blockedCode, 'REVIEW_EXISTS');
  assert.equal(reviewed.blockedReason, 'This customer already left a review.');
  const capped = reviewAskVerdict(booking({ review_request_count: 2 }), { reviewed: false, loggedAsks: 3 });
  assert.equal(capped.blockedCode, 'REVIEW_ASK_LIMIT');
  assert.match(capped.blockedReason, /asked 3 times/);
  const withCase = reviewAskVerdict(booking(), { reviewed: false, openCase: { caseRef: 'CASE-Q0000001' } });
  assert.equal(withCase.canSend, true, 'a case warns; it does not refuse');
  assert.match(withCase.caseWarning, /open case \(CASE-Q0000001\)/);

  // AAE-URF7O9P3XY: six asks logged, the stored count says two. The log wins.
  const sb = database({
    reviews: [],
    notification_log: [
      ...Array.from({ length: 6 }, (_, i) => ({ booking_id: 'b-1', recipient_type: 'customer', notification_type: i ? 'review_request' : 'review_request_1', status: 'sent' })),
      { booking_id: 'b-1', recipient_type: 'customer', notification_type: 'review_request', status: 'failed' },
      { booking_id: 'b-1', recipient_type: 'owner', notification_type: 'review_request', status: 'sent' },
    ],
    operations_cases: [],
  });
  const verdicts = await loadReviewAskVerdicts(sb, [booking({ review_request_count: 2 })]);
  assert.equal(verdicts.get('b-1').asks, 6, 'failed sends and owner copies are not asks');
  assert.equal(verdicts.get('b-1').canSend, false);
  sb.failures.set('operations_cases:select', 'offline');
  const unknown = await reviewAskStatus(sb, booking());
  assert.deepEqual(unknown, { ok: false, error: 'Open cases could not be checked.' }, 'an unreadable case list sends nothing');

  const api = read('api/review-request.js');
  const statusAt = api.indexOf('await reviewAskStatus(sb, b)');
  assert.ok(statusAt > -1 && statusAt < api.indexOf('await sendEmail('), 'the verdict is checked before anything is sent');
  assert.match(api, /if \(!askStatus\.canSend\) \{\s*return res\.status\(409\)\.json\(\{\s*error: askStatus\.blockedReason/);
  assert.match(api, /askStatus\.openCase && !caseAcknowledged[\s\S]{0,200}status\(409\)[\s\S]{0,200}REVIEW_CASE_OPEN/);
  const owner = read('owner/index.html');
  assert.match(owner, /caseAcknowledged: Boolean\(reviewAsk\.caseWarning\)/);
  assert.match(owner, /REVIEW_CASE_OPEN/);
  assert.match(owner, /<strong>Review request:<\/strong> ' \+ esc\(ask\.blockedReason/, 'a refused button says why instead of disappearing');
  assert.match(read('api/booking/list.js'), /loadReviewAskVerdicts\(/);
  assert.match(read('api/_notification-retry-eligibility.js'), /reviewAskStatus\(/, 'a queued manual ask is re-checked before the retry sends it');
  console.log('PASS manual asks: a case warns, a review refuses with 409, three asks in total including the log, and the reason is shown');
}

// ── 6. One rating: recalculated the same way on review, hide and show ───────
{
  const sb = database({
    bookings: [
      { id: 'r1', assembler_id: 'easer-1', status: 'completed', is_test_booking: false },
      { id: 'r2', assembler_id: 'easer-1', status: 'completed', is_test_booking: false },
      { id: 't1', assembler_id: 'easer-1', status: 'completed', is_test_booking: true },
      { id: 'x1', assembler_id: 'easer-1', status: 'refunded', is_test_booking: false },
      { id: 'h1', assembler_id: 'easer-1', status: 'completed', is_test_booking: false },
      { id: 'o1', assembler_id: 'easer-2', status: 'completed', is_test_booking: false },
    ],
    reviews: [
      { id: 'v1', booking_id: 'r1', rating: 5, approved: true },
      { id: 'v2', booking_id: 'r2', rating: 3, approved: true },
      { id: 'v3', booking_id: 't1', rating: 5, approved: true },
      { id: 'v4', booking_id: 'x1', rating: 1, approved: true },
      { id: 'v5', booking_id: 'h1', rating: 1, approved: false },
      { id: 'v6', booking_id: 'o1', rating: 1, approved: true },
    ],
    profiles: [{ id: 'easer-1', rating: 5, review_count: 9 }],
  });
  assert.deepEqual(await recalcEaserRating(sb, 'easer-1'), { rating: 4, reviewCount: 2 },
    'approved, real, completed, this Easer\'s: 5 and 3');
  assert.deepEqual(sb.rows.profiles[0], { id: 'easer-1', rating: 4, review_count: 2 });

  // The monitor's count and the rating agree on the same rows.
  const annotated = await annotateReviews(sb, sb.rows.reviews.filter(r => r.booking_id !== 'o1'));
  assert.deepEqual(summarizeRating(annotated), { count: 2, average: 4, lowCount: 0 });
  assert.equal(annotated.filter(countsTowardRating).length, 2);

  sb.rows.reviews.find(r => r.id === 'v1').approved = false;
  assert.deepEqual(await recalcEaserRating(sb, 'easer-1'), { rating: 3, reviewCount: 1 }, 'hiding takes it out of the rating');
  sb.rows.reviews.find(r => r.id === 'v2').approved = false;
  assert.deepEqual(await recalcEaserRating(sb, 'easer-1'), { rating: 0, reviewCount: 0 }, 'hiding the last one leaves 0 / 0');
  sb.rows.reviews.find(r => r.id === 'v5').approved = true;
  assert.deepEqual(await recalcEaserRating(sb, 'easer-1'), { rating: 1, reviewCount: 1 }, 'showing puts it back');
  sb.failures.set('profiles:update', 'offline');
  await assert.rejects(recalcEaserRating(sb, 'easer-1'), /Profile update failed/, 'a failed write is reported, not swallowed');

  assert.equal(reviewVisibilityMessage({ approved: false, easerName: 'Sam Carter', rating: { rating: 4.5, reviewCount: 3 } }),
    "Review hidden. It is out of Sam Carter's reviews and rating. Rating now 4.5 from 3 reviews.");
  assert.equal(reviewVisibilityMessage({ approved: true, easerName: 'Sam Carter', rating: { rating: 0, reviewCount: 0 } }),
    "Review shown. It is back in Sam Carter's reviews and rating. No reviews count toward the rating now.");
  assert.equal(reviewVisibilityMessage({ approved: false, easerName: 'Sam', error: 'offline' }),
    "Review hidden. It is out of Sam's reviews list. The rating could not be recalculated: offline. The daily review run recalculates it.",
    'a failed recalculation never says the rating changed');

  const ownerReviews = read('api/owner/reviews.js');
  assert.match(ownerReviews, /await recalcEaserRating\(sb, /, 'Hide/Show recalculates the rating');
  assert.match(read('api/review.js'), /recalcEaserRating\(sb, booking\.assembler_id\)/, 'a new review recalculates it, awaited');
  assert.doesNotMatch(read('api/review.js'), /async function recalcEaserRating/, 'no local copy of the rule');
  assert.match(read('api/owner/cleanup-test-data.js'), /recalcEaserRating\(sb, /);
  assert.match(read('api/assembler/reviews.js'), /countsTowardRating/, 'the Easer\'s own list shows what their rating counts');
  assert.match(read('owner/index.html'), /d\.message/, 'the owner sees the server\'s own words for Hide/Show');
  console.log('PASS one rating: recalcEaserRating counts approved, real, completed reviews; review, Hide and Show all call it');
}

// ── 7. Dispatch ranks on a Bayesian average; tiers judge the rating from 5 reviews ──
{
  assert.equal(RATING_PRIOR, 4.5);
  assert.equal(rankingRating({ rating: 0, review_count: 0 }), 4.5, 'no reviews: the prior, not zero');
  assert.equal(rankingRating({ rating: 5, review_count: 1 }), (4.5 * 3 + 5) / 4);
  assert.equal(rankingRating({ rating: 1, review_count: 1 }), (4.5 * 3 + 1) / 4);
  assert.equal(rankingRating({ rating: 5, review_count: null }), (4.5 * 3 + 5) / 4, 'a stored rating with no count is one review');
  assert.ok(rankingRating({ rating: 4.9, review_count: 20 }) > rankingRating({ rating: 5, review_count: 1 }),
    'twenty strong reviews outrank one perfect one');
  assert.ok(dispatchRatingPoints({ rating: 0, review_count: 0 }) > dispatchRatingPoints({ rating: 1, review_count: 1 }),
    'a new Easer is not ranked below a 1-star one');
  assert.ok(dispatchRatingPoints({ rating: 5, review_count: 1 }) - dispatchRatingPoints({ rating: 0, review_count: 0 }) <= 2,
    'one review moves an Easer a little, not 75 points');
  assert.ok(dispatchRatingPoints({ rating: 5, review_count: 200 }) <= 75, 'the same 0-75 scale as before');
  const dispatch = read('api/booking/_dispatch-internal.js');
  assert.match(dispatch, /score \+= dispatchRatingPoints\(e\);/);
  assert.match(dispatch, /review_count/, 'dispatch selects the count the average needs');

  assert.equal(TIER_MIN_REVIEWS, 5);
  assert.equal(meetsTierRating({ rating: 2, review_count: 4 }, 4.5), true, 'under 5 reviews the rating bar is not applied');
  assert.equal(meetsTierRating({ rating: 4.4, review_count: 5 }, 4.5), false);
  assert.equal(meetsTierRating({ rating: 4.5, review_count: 5 }, 4.5), true);
  const pro = { identity_verified: true, completed_jobs: 12, acceptance_rate: 90, completion_rate: 100 };
  assert.equal(deservedTier({ ...pro, rating: 0, review_count: 0 }), 'professional', 'no reviews yet is not a failed rating');
  assert.equal(deservedTier({ ...pro, rating: 3, review_count: 2 }), 'professional');
  assert.equal(deservedTier({ ...pro, rating: 3, review_count: 6 }), 'starter');
  assert.equal(ratingLine({ rating: 0, review_count: 2 }, 4.5), 'Rating: counts from 5 reviews (2 so far)');
  assert.equal(ratingLine({ rating: 4.8, review_count: 7 }, 4.5), 'Rating: 4.8 / 4.5 required');
  assert.match(read('api/cron/tier-check.js'), /review_count/);
  console.log('PASS ranking: dispatch uses a Bayesian average (prior 4.5, weight 3) on the 0-75 scale; tiers apply the rating from 5 reviews');
}

// ── 8. The review saves first; the code is reused, retried and healed ────────
{
  const existing = database({ review_reward_codes: [{ booking_id: 'b-1', code: 'AAE10-AAAAAAAAAAAAAAAAAAAAAAAA', expires_at: '2027-12-01T00:00:00Z', status: 'issued' }] }, { unique: { review_reward_codes: 'booking_id' } });
  const reused = await ensureReviewReward(existing, booking());
  assert.equal(reused.code, 'AAE10-AAAAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(reused.reused, true);
  assert.equal(existing.rows.review_reward_codes.length, 1, 'an existing code is reused, never a second one');

  const flaky = database({}, { unique: { review_reward_codes: 'booking_id' } });
  flaky.failures.set('review_reward_codes:insert', { message: 'timeout', code: '57014', times: 2 });
  const issued = await ensureReviewReward(flaky, booking(), { waitMs: 0 });
  assert.equal(issued.reused, false);
  assert.equal(flaky.rows.review_reward_codes.length, 1, 'retried until it issued');
  const down = database({}, { unique: { review_reward_codes: 'booking_id' } });
  down.failures.set('review_reward_codes:insert', 'offline');
  await assert.rejects(ensureReviewReward(down, booking(), { waitMs: 0 }));

  // The POST handler, with its imports replaced: the review row is written
  // before any code, and a code that cannot issue never costs the review.
  const postReview = async ({ rewardsDown = false, priorCode = null, priorStatus = 'issued' } = {}) => {
    const sb = database({
      bookings: [booking({ customer_id: null })],
      reviews: [],
      review_reward_codes: priorCode ? [{ booking_id: 'b-1', code: priorCode, expires_at: '2027-12-01T00:00:00Z', status: priorStatus }] : [],
      profiles: [{ id: 'easer-1', rating: 0, review_count: 0 }],
    }, { unique: { reviews: 'booking_id', review_reward_codes: 'booking_id' } });
    if (rewardsDown) sb.failures.set('review_reward_codes:insert', 'offline');
    const events = [];
    const alerts = [];
    const rewardEmails = [];
    const { handler } = await loadHandler('api/review.js', {
      getSupabase: () => sb,
      clientIp: () => '127.0.0.1',
      limitOrRespond: async () => true,
      logActivity: async () => ({ ok: true }),
      verifyReviewToken: () => true,
      customerAccountUser: async () => null,
      usesCustomerAccount: () => false,
      customerOwnsBooking: () => false,
      maskCustomerNameForEaser,
      ensureReviewReward: (db, b) => ensureReviewReward(db, b, { waitMs: 0 }),
      reviewRewardTerms,
      sendReviewRewardEmail: async (b, reward) => { rewardEmails.push({ b, reward }); return { ok: true }; },
      rewardEmailSent,
      handleReviewAlerts: async (_db, input) => { alerts.push(input); return { level: reviewAlertLevel(input.rating) }; },
      annotateReviews, countsTowardRating, recalcEaserRating,
      refuseReview, recordReviewRefusal, withinBudget, reviewTokenFailure, loadReviewCredits,
      recordOperationalEvents: async (_db, list) => { events.push(...list); },
    });
    const res = response();
    await handler({ method: 'POST', headers: {}, body: { ref: 'AAE-REVIEW01', email: 'dana@example.com', rating: 2, body: '', token: 'signed' } }, res);
    return { sb, res, events, alerts, rewardEmails };
  };

  const ok = await postReview();
  assert.equal(ok.res.statusCode, 200);
  assert.equal(ok.res.body.message, 'Thanks. Your review was sent to our team and your pro.');
  const order = ok.sb.writes.filter(w => w.op === 'insert').map(w => w.table);
  assert.ok(order.indexOf('reviews') > -1 && order.indexOf('reviews') < order.indexOf('review_reward_codes'), 'the review is saved before the code');
  assert.match(ok.res.body.reward.code, /^AAE10-[A-F0-9]{24}$/);
  assert.equal(ok.res.body.reward.terms, reviewRewardTerms(ok.res.body.reward.expiresAt));
  assert.equal(ok.res.body.reward.emailSent, true);
  assert.equal(ok.res.body.rewardPending, false);
  assert.equal(ok.rewardEmails.length, 1);
  assert.equal(ok.alerts[0].rating, 2, 'the alert sees the rating');
  assert.deepEqual(ok.sb.rows.profiles[0], { id: 'easer-1', rating: 2, review_count: 1 }, 'the rating is recalculated before the response');

  const down2 = await postReview({ rewardsDown: true });
  assert.equal(down2.res.statusCode, 200, 'a code that cannot issue never costs the review');
  assert.equal(down2.sb.rows.reviews.length, 1);
  assert.equal(down2.res.body.reward, null);
  assert.equal(down2.res.body.rewardPending, true, 'the page says the code will arrive by email');
  assert.equal(down2.events[0].event_type, 'review_reward_issue_failed', 'logged on its own');
  assert.equal(down2.events[0].mutation_result, 'deferred_to_heal');

  const orphan = await postReview({ priorCode: 'AAE10-BBBBBBBBBBBBBBBBBBBBBBBB' });
  assert.equal(orphan.res.body.reward.code, 'AAE10-BBBBBBBBBBBBBBBBBBBBBBBB', 'a code left from an interrupted attempt is reused');
  const spent = await postReview({ priorCode: 'AAE10-BBBBBBBBBBBBBBBBBBBBBBBB', priorStatus: 'redeemed' });
  assert.equal(spent.res.statusCode, 200);
  assert.equal(spent.res.body.reward, null, 'a code the booking already used is not offered as new');
  assert.equal(spent.res.body.rewardPending, false);
  assert.equal(spent.res.body.rewardUsed, true);
  assert.equal(spent.rewardEmails.length, 0);

  // The daily heal issues and emails what is missing, once.
  const heal = database({
    reviews: [{ booking_id: 'b-1', created_at: ago(2) }, { booking_id: 'b-2', created_at: ago(2) }],
    bookings: [booking(), booking({ id: 'b-2', ref: 'AAE-REVIEW02' })],
    review_reward_codes: [{ booking_id: 'b-2', code: 'AAE10-CCCCCCCCCCCCCCCCCCCCCCCC', expires_at: '2027-12-01T00:00:00Z', status: 'issued' }],
    notification_log: [{ booking_id: 'b-2', notification_type: 'review_reward', status: 'sent' }],
  }, { unique: { review_reward_codes: 'booking_id' } });
  const healMail = [];
  const healSend = async message => {
    healMail.push(message);
    heal.rows.notification_log.push({ booking_id: message.meta.bookingId, notification_type: 'review_reward', status: 'sent' });
    return { ok: true };
  };
  const quiet = { suppressed: 0, pending: 0, notSent: [] };
  assert.deepEqual(await healReviewRewards(heal, { now: NOW, sendEmail: healSend }), { checked: 2, issued: 1, emailed: 1, failed: 0, ...quiet });
  assert.deepEqual(await healReviewRewards(heal, { now: NOW, sendEmail: healSend }), { checked: 2, issued: 0, emailed: 0, failed: 0, ...quiet }, 'a heal never sends twice');
  assert.equal(healMail.length, 1);
  assert.match(read('api/cron/review-request.js'), /healReviewRewards\(sb, /, 'the heal runs daily with the review asks');
  console.log('PASS reward: the review saves first; the code is reused, retried, logged when it fails and healed daily');
}

// ── 9. The reward email: greeting, code, terms, one step, the team sign-off ──
{
  const expiresAt = '2027-12-21T18:00:00Z';
  const built = buildReviewRewardEmail({ customerName: 'Dana Reyes', service: 'TV Mounting', code: 'AAE10-DDDDDDDDDDDDDDDDDDDDDDDD', expiresAt });
  assert.equal(built.subject, 'Your $10 thank-you code');
  assert.match(built.html, /^<p[^>]*>Hi Dana,<\/p>/);
  assert.ok(built.html.includes('AAE10-DDDDDDDDDDDDDDDDDDDDDDDD'));
  assert.ok(built.html.includes(reviewRewardTerms(expiresAt)), 'the terms in one line');
  assert.equal((built.html.match(/<a /g) || []).length, 1, 'one next step');
  assert.match(built.html, /Book with this code/);
  assert.doesNotMatch(built.html, /website/i, 'worded for app and web alike');
  assert.equal(built.html.split(EMAIL_SIGN_OFF_SLOT).length - 1, 1);
  const rendered = renderEmail({ html: built.html, recipientType: 'customer', notificationType: 'review_reward', preheader: built.preheader });
  assert.match(rendered.html, /The AssembleAtEase Team/, 'framed by the shared shell with the team sign-off');
  assert.equal((rendered.html.match(/The AssembleAtEase Team/g) || []).length, 1);
  assert.match(reviewRewardTerms(expiresAt), /^\$10 off a future booking of \$100 or more\. One use, with the same email address\. Expires December 21, 2027\.$/);

  const sent = [];
  const result = await sendReviewRewardEmail(booking(), { code: 'AAE10-DDDDDDDDDDDDDDDDDDDDDDDD', expiresAt }, { sendEmail: async m => { sent.push(m); return { ok: true }; } });
  assert.equal(rewardEmailSent(result), true);
  assert.equal(sent[0].meta.notificationKey, 'review_reward:b-1', 'one reward email per booking');
  assert.equal(sent[0].meta.recipientType, 'customer');
  assert.equal(rewardEmailSent({ ok: true, suppressed: true, reason: 'already_sent' }), true);
  assert.equal(rewardEmailSent({ ok: false }), false);

  // The disclosure wherever a pro's rating is shown.
  assert.equal(REVIEW_INCENTIVE_DISCLOSURE, 'Customers who leave a review get a $10 credit, whatever their rating.');
  assert.match(read('api/booking/track.js'), /pro_rating_note: proRating \? REVIEW_INCENTIVE_DISCLOSURE : null/);
  assert.match(read('track.html'), /b\.pro_rating && b\.pro_rating_note/);
  const views = read('mobile/ios/Customer/Customer/CustomerViews.swift');
  assert.match(views, /detail\.proRatingNote/, 'the app shows the disclosure under the rating');
  assert.match(views, /Text\("Your \$10 thank-you code"\)/, 'the app shows the code once the review is saved');
  assert.match(read('mobile/ios/Customer/Customer/CustomerModels.swift'), /review\?\.string\("reward_code"\)/);
  console.log('PASS reward email: greeting, code, one-line terms, one button, one team sign-off; the $10 is disclosed beside every rating');
}

// ── 10. The four quiet crons write cron_log ──────────────────────────────────
{
  assert.equal(cronRunSummary(401, {}), null, 'an unauthorized call is not a run');
  assert.equal(cronRunSummary(500, { error: 'boom' }).status, 'error');
  assert.equal(cronRunSummary(200, { skipped: 'open_case_lookup_failed' }).status, 'partial');
  assert.equal(cronRunSummary(200, { sent: 2, partial: '1 review request could not be sent: AAE-REVIEW01 (provider down). It is tried again on the next daily run.' }).status, 'partial');
  // No cron promises a retry its key cannot get (2026-12-21 review pass).
  for (const file of ['api/cron/review-request.js', 'api/cron/followup.js']) assert.doesNotMatch(read(file), /next run retries/, file);
  assert.deepEqual(cronRunSummary(200, { sent: 2 }, 10), { status: 'ok', records: 2, errorText: null, duration: 10 });
  for (const [file, name] of [
    ['api/cron/review-request.js', 'review-request'],
    ['api/cron/daily-summary.js', 'daily-summary'],
    ['api/cron/followup.js', 'followup'],
    ['api/cron/weekly-summary.js', 'weekly-summary'],
  ]) {
    assert.match(read(file), new RegExp(`return runLoggedCron\\('${name}', req, res, `), `${file} records every run`);
  }
  // A thrown handler is an error row, and the caller still gets an answer.
  const logged = [];
  const res = response();
  await runLoggedCron('daily-summary', {}, res, async () => { throw new Error('mail down'); }, { log: async (cron, summary) => logged.push({ cron, ...summary }) });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(logged.map(l => [l.cron, l.status]), [['daily-summary', 'error']]);
  console.log('PASS cron logging: review-request, daily-summary, followup and weekly-summary each write cron_log, partial runs say what was left');
}

// ── 11. Privacy: masked names, no anon-readable reviews ─────────────────────
{
  const sb = database({
    reviews: [
      { id: 'v1', booking_id: 'r1', customer_name: 'Dana Reyes', service: 'TV Mounting', rating: 5, body: 'Great', approved: true, created_at: ago(1) },
      { id: 'v2', booking_id: 't1', customer_name: 'Travis Test', service: 'TV Mounting', rating: 5, body: 'Test', approved: true, created_at: ago(1) },
    ],
    bookings: [{ id: 'r1', status: 'completed', is_test_booking: false }, { id: 't1', status: 'completed', is_test_booking: true }],
  });
  const { handler } = await loadHandler('api/review.js', {
    getSupabase: () => sb, maskCustomerNameForEaser, annotateReviews, countsTowardRating,
  });
  const res = response();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  const list = res.body.reviews || res.body;
  assert.equal(list.length, 1, 'only reviews that count are listed');
  assert.equal(list[0].customer_name, 'Dana R.', 'first name and last initial only');
  assert.doesNotMatch(JSON.stringify(res.body), /Reyes|Travis/);

  const sql = read('api/migrations/144_review_flow.sql');
  assert.match(sql, /DROP POLICY IF EXISTS "public_read_approved" ON public\.reviews;/);
  assert.match(sql, /'customer_report', 'customer_review',/);
  assert.match(sql, /VALUES \(144, 'review_flow'\)/);
  for (const file of ['review.html', 'track.html', 'index.html', 'assets/js/app.js']) {
    assert.doesNotMatch(read(file), /from\(['"]reviews['"]\)|\/rest\/v1\/reviews/, `${file} never reads reviews with the public key`);
  }
  console.log('PASS privacy: GET /api/review masks the surname; migration 144 drops the anon-readable policy, and nothing depends on it');
}

// ── 12. New reviews in the owner's daily summary ─────────────────────────────
{
  const sb = database({
    reviews: [
      { id: 'v1', booking_id: 'r1', rating: 2, body: 'Late and rushed.', created_at: '2026-12-20T15:00:00Z' },
      { id: 'v2', booking_id: 't1', rating: 5, body: '', created_at: '2026-12-20T16:00:00Z' },
      { id: 'v3', booking_id: 'r2', rating: 5, body: '', created_at: '2026-12-19T16:00:00Z' },
    ],
    bookings: [
      { id: 'r1', ref: 'AAE-SUM00001', assembler_name: 'Sam Carter', is_test_booking: false },
      { id: 't1', ref: 'AAE-SUMTEST1', assembler_name: 'Sam Carter', is_test_booking: true },
      { id: 'r2', ref: 'AAE-SUM00002', assembler_name: 'Sam Carter', is_test_booking: false },
    ],
  });
  const left = await loadReviewsLeft(sb, '2026-12-20T06:00:00Z', '2026-12-21T06:00:00Z');
  assert.deepEqual(left, { rows: [{ ref: 'AAE-SUM00001', rating: 2, comment: 'Late and rushed.', easer: 'Sam Carter' }], error: null });
  const html = reviewsSummaryHtml(left);
  assert.match(html, /Yesterday's Reviews \(1\)/);
  assert.match(html, /AAE-SUM00001[\s\S]*2 of 5[\s\S]*Late and rushed\./);
  sb.failures.set('reviews:select', 'offline');
  const failed = await loadReviewsLeft(sb, '2026-12-20T06:00:00Z', '2026-12-21T06:00:00Z');
  assert.match(reviewsSummaryHtml(failed), /could not be read: offline/, 'an unreadable list is said, not left out');
  assert.equal(reviewsSummaryHtml({ rows: [], error: null }), '');
  console.log('PASS daily summary: yesterday\'s real reviews, every rating, with the comment and the Easer');
}

// ── 13. Review pass findings (2026-12-21), each reproduced before its fix ────
// Collected rather than thrown one by one, so a run against the old code shows
// every finding failing at once. Module namespaces, so a missing export fails
// its own check instead of the whole file.
{
  const failures = [];
  const check = async (id, run) => {
    try { await run(); console.log(`PASS ${id}`); } catch (error) { failures.push(id); console.error(`FAIL ${id}: ${error?.message || error}`); }
  };
  const alertsMod = await import('../api/_review-alerts.js');
  const asks = await import('../api/_review-asks.js');
  const truth = await import('../api/_reviews-truth.js');
  const rewardMail = await import('../api/_review-reward-email.js');
  const { _resetContactBlocksForTests } = await import('../api/_contact-blocks.js');
  process.env.CRON_SECRET = 'offline-test';
  const cronRequest = { headers: { authorization: 'Bearer offline-test' } };

  // The automatic sender with its imports replaced, cron_log captured.
  const cronHarness = async (sb, overrides = {}) => {
    const runs = [];
    const deps = {
      getSupabase: () => sb,
      sendEmail: async () => ({ ok: true }),
      ownerEmail: () => 'owner@example.com',
      issueReviewToken: () => 'token',
      buildReviewEmail: step => ({ subject: `Review ${step}`, html: '<p>Review</p>', preheader: 'p' }),
      completionPhotoUrl: async () => null,
      minSendIntervalMs: () => 0,
      remainingDailyBudget: async () => ({ remaining: 20 }),
      broadcastFooter: () => '', unsubscribeUrl: () => '',
      planReviewAsks: (db, opts) => asks.planReviewAsks(db, { ...opts, now: NOW }),
      REVIEW_HELD_EVENT: asks.REVIEW_HELD_EVENT,
      REVIEW_NOT_SENT_EVENT: asks.REVIEW_NOT_SENT_EVENT,
      reviewAskKey: asks.reviewAskKey,
      REVIEW_ASK_RULES: asks.REVIEW_ASK_RULES,
      healReviewRewards: async () => ({ checked: 0, issued: 0, emailed: 0, failed: 0 }),
      healReviewCases: async () => ({ checked: 0, opened: 0, failed: [] }),
      healEaserRatings: async () => ({ checked: 0, fixed: [], failed: [] }),
      logActivity: async (db, event) => {
        await db.from('activity_logs').insert({ booking_id: event.bookingId, event_type: event.eventType, description: event.description, metadata: event.metadata || null });
        return { ok: true };
      },
      runLoggedCron: (name, req, res, run) => runLoggedCron(name, req, res, run, { log: async (cron, summary) => { runs.push({ cron, ...summary }); } }),
      ...overrides,
    };
    const { handler } = await loadHandler('api/cron/review-request.js', deps);
    return { runs, run: async () => { const res = response(); await handler(cronRequest, res); return res; } };
  };

  // A sendEmail double that follows reserve_notification_send_v1 (migration
  // 096) for a key it has seen: a success is already_sent; a failed row with
  // its payload cleared, or a cancelled one, is blocked without the provider.
  const provider096 = (sb, refuse = () => true, { logged = false } = {}) => {
    const keys = new Map();
    let calls = 0;
    const send = async message => {
      const key = message.meta.notificationKey;
      const row = keys.get(key);
      if (row && ['provider_accepted', 'sent', 'delivered'].includes(row.status)) return { ok: true, suppressed: true, reason: 'already_sent' };
      if (row) return { ok: false, deferred: false, skipped: row.error_text || row.status, error: row.error_text || row.status, logged: true };
      calls++;
      const refused = refuse(key);
      const logRow = {
        booking_id: message.meta.bookingId, notification_type: message.meta.notificationType, recipient_type: 'customer',
        status: refused ? 'failed' : 'provider_accepted', error_text: refused ? 'The to address is invalid (HTTP 422).' : null,
        next_attempt_at: null, send_expires_at: new Date(NOW + DAY).toISOString(), sent_at: new Date(NOW).toISOString(),
      };
      keys.set(key, logRow);
      sb.rows.notification_log.push(logRow);
      return refused ? { ok: false, error: logRow.error_text, retryScheduled: false, ...(logged ? { logged: true } : {}) } : { ok: true };
    };
    return { send, calls: () => calls };
  };

  await check('REVIEW-ALERT-CLAIMS-CASE-OPENED: the subject and push say a case opened only when one did, and the daily run opens a missing one', async () => {
    const sb = database({ profiles: [{ id: 'owner-1', is_owner: true }] });
    const emails = [];
    const pushes = [];
    const deps = {
      createOperationCase: async () => { const e = new Error('canceling statement due to statement timeout'); e.code = '57014'; throw e; },
      sendEmail: async message => { emails.push(message); return { ok: true }; },
      sendPushToUser: async (id, payload) => { pushes.push({ id, payload }); return { ok: true }; },
    };
    const one = await alertsMod.handleReviewAlerts(sb, { booking: booking({ ref: 'AAE-ONESTAR1' }), rating: 1, body: 'Broke the shelf.', easerName: 'Sam Carter' }, deps);
    assert.equal(one.caseRef, null);
    assert.equal(emails[0].subject, '1-star review on AAE-ONESTAR1: no case opened', 'no case, so the subject does not say one opened');
    assert.match(emails[0].html, /No case could be opened: canceling statement due to statement timeout\./);
    deps.createOperationCase = async () => { const e = new Error('permission denied for function create_operations_case_v1'); e.code = '42501'; throw e; };
    await alertsMod.handleReviewAlerts(sb, { booking: booking({ ref: 'AAE-ONESTAR2' }), rating: 2, body: '', easerName: 'Sam Carter' }, deps);
    const ownerPush = pushes.filter(p => p.id === 'owner-1').at(-1);
    assert.doesNotMatch(ownerPush.payload.body, /A case is open/, 'the push never claims a case that does not exist');
    assert.match(ownerPush.payload.body, /No case was opened/);

    // The daily run opens the case that could not open, once, for real bookings.
    const healDb = database({
      reviews: [
        { booking_id: 'b-1', rating: 1, body: 'Broke the shelf.', created_at: ago(1) },
        { booking_id: 'b-2', rating: 2, body: '', created_at: ago(2) },
        { booking_id: 'b-3', rating: 5, body: '', created_at: ago(1) },
        { booking_id: 'b-4', rating: 1, body: '', created_at: ago(1) },
        { booking_id: 'b-5', rating: 1, body: '', created_at: ago(45) },
      ],
      bookings: [
        booking(), booking({ id: 'b-2', ref: 'AAE-REVIEW02' }), booking({ id: 'b-3', ref: 'AAE-REVIEW03' }),
        booking({ id: 'b-4', ref: 'AAE-TEST0004', is_test_booking: true }), booking({ id: 'b-5', ref: 'AAE-REVIEW05' }),
      ],
      operations_cases: [{ id: 'c-2', case_ref: 'CS-HAS2', source: 'customer_report', source_ref: 'customer_review:b-2', status: 'resolved' }],
    });
    const opened = [];
    const createOperationCase = async (db, input) => {
      opened.push(input);
      await db.from('operations_cases').insert({ case_ref: `CS-NEW${opened.length}`, source: input.source, source_ref: input.sourceRef, status: 'open' });
      return { id: `c-new-${opened.length}`, case_ref: `CS-NEW${opened.length}` };
    };
    const first = await alertsMod.healReviewCases(healDb, { now: NOW, createOperationCase });
    assert.equal(first.opened, 1, 'b-1 only: b-2 has a case (any status, any source), b-3 is 5 stars, b-4 is a test, b-5 is too old');
    assert.equal(opened[0].sourceRef, 'customer_review:b-1');
    const second = await alertsMod.healReviewCases(healDb, { now: NOW, createOperationCase });
    assert.equal(second.opened, 0, 'never a second case');
    const down = await alertsMod.healReviewCases(database({ reviews: [{ booking_id: 'b-1', rating: 1, created_at: ago(1) }], bookings: [booking()], operations_cases: [] }),
      { now: NOW, createOperationCase: async () => { throw new Error('rpc down'); } });
    assert.deepEqual(down.failed, [{ ref: 'AAE-REVIEW01', error: 'rpc down' }]);
    assert.match(read('api/cron/review-request.js'), /healReviewCases\(sb, /, 'the daily review run opens missing cases');
    const quiet = database({ bookings: [], reviews: [], operations_cases: [], email_suppressions: [], notification_log: [], activity_logs: [] });
    const caseCron = await cronHarness(quiet, { healReviewCases: async () => ({ checked: 1, opened: 0, failed: [{ ref: 'AAE-ONESTAR1', error: 'rpc down' }] }) });
    await caseCron.run();
    assert.equal(caseCron.runs[0].status, 'partial', 'a case that still cannot open shows in cron health');
    assert.match(caseCron.runs[0].errorText, /No case could be opened for the low rating on AAE-ONESTAR1: rpc down\. .*open one in Cases/);
  });

  await check('REVIEW-DUE-STRANDED-KEY: a refused key is tried once more under a new key, then leaves the due list and is reported once', async () => {
    const sb = database({ bookings: [booking({ id: 'stuck', ref: 'AAE-STUCK001' })], reviews: [], operations_cases: [], email_suppressions: [], notification_log: [], activity_logs: [] });
    const provider = provider096(sb);
    const cron = await cronHarness(sb, { sendEmail: provider.send });
    await cron.run();
    assert.equal(provider.calls(), 1);
    assert.doesNotMatch(cron.runs.at(-1).errorText || '', /next run retries/, 'no promise the code cannot keep');
    await cron.run();
    assert.equal(provider.calls(), 2, 'the second day tries a new key instead of being refused by the stuck one');
    await cron.run();
    await cron.run();
    assert.equal(provider.calls(), 2, 'after two refusals nothing is sent again');
    const plan = await asks.planReviewAsks(sb, { now: NOW });
    assert.equal(plan.due.length, 0, 'the stuck ask is not "due"');
    assert.deepEqual(plan.notSent.map(item => item.booking.ref), ['AAE-STUCK001']);
    assert.match(plan.notSent[0].reason, /invalid/);
    const reported = cron.runs.filter(run => /AAE-STUCK001/.test(run.errorText || '') && /Request Review/.test(run.errorText || ''));
    assert.equal(reported.length, 1, 'reported once, with the next step');
    assert.equal(sb.rows.activity_logs.filter(row => row.event_type === asks.REVIEW_NOT_SENT_EVENT).length, 1, 'and on the timeline once');
    assert.equal(cron.runs.at(-1).status, 'ok', 'a reported ask does not keep cron health partial');
    for (const status of ['bounced', 'complained', 'uncertain']) {
      const held = await asks.planReviewAsks(database({
        bookings: [booking()], reviews: [], operations_cases: [], email_suppressions: [],
        notification_log: [{ booking_id: 'b-1', recipient_type: 'customer', notification_type: 'review_request_1', status, error_text: null }],
      }), { now: NOW });
      assert.equal(held.due.length, 0, `${status}: never sent again automatically`);
      assert.equal(held.notSent.length, 1);
    }
    assert.doesNotMatch(read('api/cron/review-request.js'), /next run retries/);

    // The real sender says the refusal is on record (logged: true): the second
    // refusal is reported the same run, once, and never sent again.
    const sb2 = database({ bookings: [booking({ id: 'stuck2', ref: 'AAE-STUCK002' })], reviews: [], operations_cases: [], email_suppressions: [], notification_log: [], activity_logs: [] });
    const provider2 = provider096(sb2, () => true, { logged: true });
    const cron2 = await cronHarness(sb2, { sendEmail: provider2.send });
    await cron2.run();
    assert.match(cron2.runs[0].errorText, /AAE-STUCK002 \(The to address is invalid \(HTTP 422\)\)\. It is tried again on the next daily run\./);
    await cron2.run();
    assert.match(cron2.runs[1].errorText, /Review request not sent for AAE-STUCK002: .*Request Review/, 'the last refusal is final the day it happens');
    await cron2.run();
    assert.equal(provider2.calls(), 2);
    assert.equal(cron2.runs[2].status, 'ok');
    assert.equal(cron2.runs.filter(run => /Request Review/.test(run.errorText || '')).length, 1);
    assert.equal(sb2.rows.activity_logs.filter(row => row.event_type === asks.REVIEW_NOT_SENT_EVENT).length, 1);
    const owner = read('owner/index.html');
    assert.match(owner, /requestsNotSent/, 'the owner sees the asks that were not sent');
    assert.match(read('api/owner/monitor.js'), /requestsNotSent:/);
  });

  await check('REVIEW-DUE-ALREADY-DELIVERED: the due list and the manual button count the same asks', async () => {
    const delivered = { booking_id: 'b-1', recipient_type: 'customer', notification_type: 'review_request_1', status: 'delivered', sent_at: ago(1) };
    const sb = database({
      bookings: [booking({ service_zip: '79912', completed_at: ago(3), review_request_count: 0 })],
      reviews: [], operations_cases: [], email_suppressions: [], notification_log: [delivered], activity_logs: [],
    });
    const plan = await asks.planReviewAsks(sb, { now: NOW });
    const verdicts = await asks.loadReviewAskVerdicts(sb, [sb.rows.bookings[0]]);
    assert.equal(verdicts.get('b-1').asks, 1);
    assert.equal(plan.due.length, 0, 'an ask already delivered is not due');
    assert.equal(plan.unrecorded?.[0]?.asks, 1, 'the plan counts it the way the button does');
    const cron = await cronHarness(sb, { sendEmail: async () => { throw new Error('nothing should be sent'); } });
    await cron.run();
    assert.equal(sb.rows.bookings[0].review_request_count, 1, 'the run records the delivered ask on the booking');
    assert.equal(sb.rows.bookings[0].review_requested_at, delivered.sent_at);
    assert.match(read('api/cron/notification-retries.js'), /review_request_\(\\d\+\)/, 'the retry worker records the automatic asks it delivers');
  });

  await check('REVIEW-HEAL-PERMANENT-PARTIAL + REV-L2-6: a blocked customer or a refused key is never retried daily', async () => {
    _resetContactBlocksForTests();
    const base = () => ({
      reviews: [{ booking_id: 'b-1', created_at: ago(1) }],
      bookings: [booking()],
      review_reward_codes: [{ booking_id: 'b-1', code: 'AAE10-EEEEEEEEEEEEEEEEEEEEEEEE', expires_at: '2027-12-01T00:00:00Z', status: 'issued' }],
      notification_log: [], activity_logs: [],
    });
    const blockedDb = database({ ...base(), contact_blocks: [{ id: 'blk-1', kind: 'email', value: 'dana@example.com' }] });
    let sends = 0;
    for (let day = 0; day < 3; day++) {
      const summary = await rewardMail.healReviewRewards(blockedDb, { now: NOW, sendEmail: async () => { sends++; return { ok: true, suppressed: true, reason: 'blocked' }; } });
      assert.equal(summary.failed, 0, 'a blocked customer is not a failure');
    }
    assert.equal(sends, 0, 'and is never sent to');
    const raceDb = database(base());
    const race = await rewardMail.healReviewRewards(raceDb, { now: NOW, sendEmail: async () => ({ ok: true, suppressed: true, reason: 'blocked' }) });
    assert.equal(race.failed, 0);
    assert.equal(race.suppressed, 1);

    const refusedDb = database({ ...base(), notification_log: [{ booking_id: 'b-1', notification_type: 'review_reward', status: 'cancelled', error_text: 'Notification expired or retry limit reached; owner review required', next_attempt_at: null }] });
    let refusedSends = 0;
    const day1 = await rewardMail.healReviewRewards(refusedDb, { now: NOW, sendEmail: async () => { refusedSends++; return { ok: false, skipped: 'blocked' }; } });
    const day2 = await rewardMail.healReviewRewards(refusedDb, { now: NOW, sendEmail: async () => { refusedSends++; return { ok: false, skipped: 'blocked' }; } });
    assert.equal(refusedSends, 0, 'a key the sender refuses for good is not tried again');
    assert.equal(day1.failed + day2.failed, 0);
    assert.equal(day1.notSent.length, 1, 'reported once');
    assert.equal(day2.notSent.length, 0);
    const quiet = database({ bookings: [], reviews: [], operations_cases: [], email_suppressions: [], notification_log: [], activity_logs: [] });
    const firstDay = await cronHarness(quiet, { healReviewRewards: async () => day1 });
    await firstDay.run();
    assert.match(firstDay.runs[0].errorText || '', /AAE-REVIEW01/, 'the day it is found, cron health names the booking');
    assert.doesNotMatch(firstDay.runs[0].errorText || '', /next run retries/);
    const laterDay = await cronHarness(quiet, { healReviewRewards: async () => day2 });
    await laterDay.run();
    assert.equal(laterDay.runs[0].status, 'ok', 'and never again');
  });

  await check('REVIEW-TEST-BOOKING-EASER-PUSH: a review on a test booking pushes nobody', async () => {
    const pushes = [];
    await alertsMod.handleReviewAlerts(database({ profiles: [] }), { booking: booking({ is_test_booking: true }), rating: 5, body: 'Great job, thank you!', easerName: 'Sam' }, {
      sendEmail: async () => ({ ok: true }), sendPushToUser: async (id, payload) => { pushes.push({ id, payload }); return { ok: true }; },
    });
    assert.equal(pushes.length, 0, 'the Easer\'s list never shows a test review, so the push would point at nothing');
  });

  await check('REVIEW-HELD-LIST-DROPS-OPEN-CASE: an open case past day 30 still shows as held, and the ask goes after it closes', async () => {
    const sb = database({
      bookings: [booking({ id: 'dana', ref: 'AAE-DANA', completed_at: ago(31) })],
      operations_cases: [{ id: 'c1', case_ref: 'CS-DAMAGE1', booking_id: 'dana', case_type: 'damage', created_by_type: 'customer', status: 'open', updated_at: ago(31) }],
      reviews: [], email_suppressions: [], notification_log: [],
    });
    const held = await asks.planReviewAsks(sb, { now: NOW });
    assert.deepEqual(held.held.map(item => item.booking.ref), ['AAE-DANA']);
    sb.rows.operations_cases[0].status = 'resolved';
    sb.rows.operations_cases[0].resolved_at = new Date(NOW).toISOString();
    sb.rows.operations_cases[0].updated_at = new Date(NOW).toISOString();
    const after = await asks.planReviewAsks(sb, { now: NOW });
    assert.deepEqual(after.due.map(item => item.booking.ref), ['AAE-DANA']);
  });

  await check('REVIEW-CASE-WARNING-NO-AUTO-ASK: the warning promises an automatic ask only when one is left', async () => {
    const openCase = { id: 'c1', case_ref: 'CS-COMPLAIN1', booking_id: 'b-1', case_type: 'quality', created_by_type: 'customer', status: 'open' };
    const used = database({ reviews: [], notification_log: [], operations_cases: [openCase], email_suppressions: [] });
    const usedVerdict = (await asks.loadReviewAskVerdicts(used, [booking({ review_request_count: 2, review_requested_at: ago(10) })])).get('b-1');
    assert.equal(usedVerdict.caseWarning, 'This booking has an open case (CS-COMPLAIN1). No automatic request is left.');
    const left = database({ reviews: [], notification_log: [], operations_cases: [openCase], email_suppressions: [] });
    const leftVerdict = (await asks.loadReviewAskVerdicts(left, [booking()])).get('b-1');
    assert.equal(leftVerdict.caseWarning, 'This booking has an open case (CS-COMPLAIN1). The automatic request waits until it closes.');
  });

  await check('REV-L2-1-MARK-TEST-NO-RECALC: marking a booking test or real recalculates the Easer\'s rating', async () => {
    const markHandler = async sb => (await loadHandler('api/owner/mark-test-booking.js', {
      getSupabase: () => sb, verifyOwner: () => true, logActivity: async () => ({ ok: true }), isDemoEaser: async () => false,
      recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, recordOperationalEvents: async () => {},
    })).handler;
    const ID = '11111111-1111-4111-8111-111111111111';
    const toReal = database({
      bookings: [{ id: ID, ref: 'AAE-MARK0001', status: 'completed', is_test_booking: true, assembler_id: 'easer-1', amount_charged: 5000 }],
      reviews: [{ booking_id: ID, rating: 1, approved: true }],
      profiles: [{ id: 'easer-1', rating: 0, review_count: 0 }],
    });
    const realRes = response();
    await (await markHandler(toReal))({ method: 'POST', headers: {}, body: { bookingId: ID, isTest: false } }, realRes);
    assert.equal(realRes.statusCode, 200);
    assert.deepEqual(toReal.rows.profiles[0], { id: 'easer-1', rating: 1, review_count: 1 });
    const toTest = database({
      bookings: [{ id: ID, ref: 'AAE-MARK0002', status: 'completed', is_test_booking: false, assembler_id: 'easer-1', amount_charged: 0 }],
      reviews: [{ booking_id: ID, rating: 5, approved: true }],
      profiles: [{ id: 'easer-1', rating: 5, review_count: 1 }],
    });
    const testRes = response();
    await (await markHandler(toTest))({ method: 'POST', headers: {}, body: { bookingId: ID, isTest: true } }, testRes);
    assert.deepEqual(toTest.rows.profiles[0], { id: 'easer-1', rating: 0, review_count: 0 });
    assert.ok(testRes.body.easerRating, 'the owner is told the new rating');
    assert.equal(testRes.body.ratingNote, 'No reviews count toward the Easer\'s rating now.');
    assert.equal(realRes.body.ratingNote, 'The Easer\'s rating is now 1.0 from 1 review.');
    assert.match(read('owner/index.html'), /markBody\.ratingNote \? ' ' \+ markBody\.ratingNote : ''\), markBody\.ratingError \? 'error' : 'success'\)/, 'the toast says it, red when it failed');
    const failing = database({
      bookings: [{ id: ID, ref: 'AAE-MARK0003', status: 'completed', is_test_booking: true, assembler_id: 'easer-1', amount_charged: 5000 }],
      reviews: [{ booking_id: ID, rating: 1, approved: true }], profiles: [{ id: 'easer-1', rating: 0, review_count: 0 }],
    });
    failing.failures.set('profiles:update', { message: 'canceling statement due to statement timeout', code: '57014' });
    const events = [];
    const failingHandler = (await loadHandler('api/owner/mark-test-booking.js', {
      getSupabase: () => failing, verifyOwner: () => true, logActivity: async () => ({ ok: true }), isDemoEaser: async () => false,
      recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, recordOperationalEvents: async (_db, list) => { events.push(...list); return { ok: true }; },
    })).handler;
    const failRes = response();
    await failingHandler({ method: 'POST', headers: {}, body: { bookingId: ID, isTest: false } }, failRes);
    assert.equal(failRes.statusCode, 200, 'the flag still changes');
    assert.match(failRes.body.ratingNote, /could not be recalculated: Profile update failed: canceling statement due to statement timeout\. The daily review run recalculates it\./);
    assert.deepEqual(events.map(e => e.event_type), ['rating_recalc_failed']);
    assert.match(read('scripts/audit-source-of-truth.mjs'), /\['api\/owner\/mark-test-booking\.js', 'recalcEaserRating\(', '_reviews-truth\.js'\]/);
  });

  await check('REV-L2-2-CREATE-RECALC-NO-REPAIR: a failed recalculation is recorded and the daily run repairs it', async () => {
    const sb = database({
      bookings: [booking({ customer_id: null })], reviews: [], review_reward_codes: [],
      profiles: [{ id: 'easer-1', rating: 0, review_count: 0 }],
    }, { unique: { reviews: 'booking_id', review_reward_codes: 'booking_id' } });
    sb.failures.set('profiles:update', { message: 'canceling statement due to statement timeout', code: '57014' });
    const events = [];
    const { handler } = await loadHandler('api/review.js', {
      getSupabase: () => sb, clientIp: () => '127.0.0.1', limitOrRespond: async () => true, logActivity: async () => ({ ok: true }),
      verifyReviewToken: () => true, customerAccountUser: async () => null, usesCustomerAccount: () => false, customerOwnsBooking: () => false,
      maskCustomerNameForEaser, ensureReviewReward: (db, b) => ensureReviewReward(db, b, { waitMs: 0 }), reviewRewardTerms,
      sendReviewRewardEmail: async () => ({ ok: true }), rewardEmailSent, handleReviewAlerts: async () => ({ level: 'case' }),
      annotateReviews, countsTowardRating, recalcEaserRating,
      refuseReview, recordReviewRefusal, withinBudget, reviewTokenFailure, loadReviewCredits,
      recordOperationalEvents: async (_db, list) => { events.push(...list); },
    });
    const res = response();
    await handler({ method: 'POST', headers: {}, body: { ref: 'AAE-REVIEW01', email: 'dana@example.com', rating: 1, body: '', token: 'signed' } }, res);
    assert.equal(res.statusCode, 200, 'the review still saves');
    assert.ok(events.some(e => e.event_type === 'rating_recalc_failed'), 'the failed recalculation is on record for the owner');
    sb.failures.clear();
    const repaired = await truth.healEaserRatings(sb);
    assert.deepEqual(repaired.fixed, ['easer-1']);
    assert.deepEqual(sb.rows.profiles[0], { id: 'easer-1', rating: 1, review_count: 1 });
    const stale = database({
      bookings: [{ id: 'r1', assembler_id: 'easer-1', status: 'completed', is_test_booking: false }, { id: 't1', assembler_id: 'easer-2', status: 'completed', is_test_booking: true }],
      reviews: [{ booking_id: 'r1', rating: 4, approved: true }, { booking_id: 't1', rating: 5, approved: true }],
      profiles: [{ id: 'easer-1', role: 'assembler', rating: 4, review_count: 1 }, { id: 'easer-2', role: 'assembler', rating: 5, review_count: 1 }, { id: 'easer-3', role: 'assembler', rating: 0, review_count: 0 }],
    });
    assert.deepEqual((await truth.healEaserRatings(stale)).fixed, ['easer-2'], 'only the rating that disagrees with the rule is rewritten');
    assert.deepEqual(stale.rows.profiles[1], { id: 'easer-2', role: 'assembler', rating: 0, review_count: 0 });
    assert.deepEqual((await truth.healEaserRatings(stale)).fixed, [], 'then nothing');
    assert.match(read('api/cron/review-request.js'), /healEaserRatings\(sb\)/);
  });

  await check('REV-L2-3-HIDE-CLAIMS-RECALC-ON-LOOKUP-FAILURE: an unreadable booking is said, not reported as recalculated', async () => {
    const sb = database({
      reviews: [{ id: '22222222-2222-4222-8222-222222222222', booking_id: 'b-1', rating: 1, approved: true }],
      bookings: [booking()], profiles: [{ id: 'easer-1', rating: 1, review_count: 1 }],
    });
    sb.failures.set('bookings:select', { message: 'connection reset', code: '08006' });
    const { handler } = await loadHandler('api/owner/reviews.js', {
      getSupabase: () => sb, verifyOwner: () => true, loadReviews: truth.loadReviews, summarizeReviews: truth.summarizeReviews,
      recalcEaserRating: truth.recalcEaserRating, logActivity: async () => ({ ok: true }),
    });
    const res = response();
    await handler({ method: 'PATCH', headers: {}, body: { id: '22222222-2222-4222-8222-222222222222', approved: false } }, res);
    assert.match(res.body.message, /could not be recalculated/, 'the dashboard turns the toast red on this text');
  });

  await check('REV-L2-4-QUOTE-INVITES-RAW-RATING: quote invites rank Easers the way dispatch does', async () => {
    assert.equal(typeof truth.rankingOrder, 'function');
    const ordered = [{ id: 'one-star', rating: 1, review_count: 3, completed_jobs: 9 }, { id: 'new-easer', rating: 0, review_count: 0, completed_jobs: 0 }].sort(truth.rankingOrder);
    assert.deepEqual(ordered.map(e => e.id), ['new-easer', 'one-star']);
    const { listAskableEasers } = await loadHandler('api/booking/_quote-offer-invites.js', {
      findEligibleEasers: async () => ({ easers: [{ id: 'one-star', rating: 1, review_count: 3, completed_jobs: 9 }, { id: 'new-easer', rating: 0, review_count: 0, completed_jobs: 0 }] }),
      QUOTE_OFFER_MAX_INVITES: 8, rankingOrder: truth.rankingOrder,
    }, 'listAskableEasers');
    const askable = await listAskableEasers(database({ quote_price_offers: [] }), { id: 'q-1' });
    assert.deepEqual(askable.easers.map(e => e.id), ['new-easer', 'one-star']);
    assert.match(read('scripts/audit-source-of-truth.mjs'), /\['api\/booking\/_quote-offer-invites\.js', 'rankingOrder', '_reviews-truth\.js'\]/);
  });

  await check('REV-L2-5-COPY-SAID-TWICE: each fact on the review page is said once', async () => {
    const page = read('review.html');
    // Who reads the review: once on the form (the trust row), once after it is
    // sent (the thank-you line). The hero shows on both screens, so it says
    // neither.
    assert.match(page, /<p class="page-desc">Takes 30 seconds\.<\/p>/, 'the hero no longer repeats who reads it');
    assert.equal(page.match(/Read by our team and your pro/g)?.length, 1);
    const form = page.slice(page.indexOf('<div id="form-state">'));
    assert.doesNotMatch(form, /review was sent to our team/, 'the form screen does not say it twice');
    assert.doesNotMatch(page, /Enter the same email address at checkout/, 'the terms already say it');
    assert.doesNotMatch(page, /Your \$10 code will arrive by email/, 'the title already says $10');
    assert.match(page, /'We also emailed this code to you\.'/);
    assert.match(page, /: 'Save this code\.';/);
  });

  if (failures.length) throw new Error(`${failures.length} review pass finding(s) still reproduce: ${failures.join(', ')}`);
}

console.log('\nReview flow truth tests passed.');

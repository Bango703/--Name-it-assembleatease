// Owner Reviews panel (2026-12-24: "customer left review on [an Easer] but i
// dont see in reviews in owner dash").
//
// Every /api/owner/reviews answer here comes from the real handler
// (api/owner/reviews.js) over an in-memory database, so the page renders real
// server verdicts: the reviews with their booking and Easers, the reviews that
// did not save (api/_review-attempts.js) and review status by job
// (api/_review-asks.js). Four states: no reviews; the one production-shaped
// review; refused attempts with the fresh-link action; a crew job. Desktop
// first: 1920x1080, and the 125% and 150% zoom windows (1536x864, 1280x720).
// No request leaves this machine; every name is invented.
import { test, expect } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
import { createFakeSupabase } from '../../scripts/lib/fake-supabase.mjs';
import * as truth from '../../api/_reviews-truth.js';
import { loadReviewRefusals, recordReviewRefusal, _resetReviewRefusalMemoryForTests } from '../../api/_review-attempts.js';
import { reviewStatusByJob } from '../../api/_review-asks.js';

const SHOTS = process.env.REVIEW_PANEL_SHOTS || process.env.HYBRID_SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const NOW = new Date('2026-12-24T16:00:00Z');
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LEAD = u(101);
const HELPER = u(102);
const OWNERS = u(103);

const booking = (n, over = {}) => ({
  id: u(n), ref: `AAE-PANEL${String(n).padStart(4, '0')}`, service: 'Furniture Assembly', status: 'completed',
  customer_name: `Customer ${n}`, customer_email: `customer${n}@example.test`, assembler_id: LEAD, assembler_name: 'Robin Sample',
  completed_at: '2026-12-16T20:00:00Z', review_requested_at: null, review_request_count: 0, is_test_booking: false,
  return_visit_required: false, payout_paused_at: null, stripe_dispute_hold: false, damage_review_status: null, ...over,
});
const review = (n, over = {}) => ({
  id: u(900 + n), booking_id: u(n), customer_name: `Customer ${n}`, service: 'Furniture Assembly', rating: 5, body: '',
  approved: true, featured: false, created_at: '2026-12-21T10:10:00Z', ...over,
});
const PROFILES = [
  { id: LEAD, full_name: 'Robin Sample', role: 'assembler' },
  { id: HELPER, full_name: 'Jo Helper', role: 'assembler' },
  { id: OWNERS, full_name: 'Casey Fixture', role: 'assembler' },
];

function database(tables) {
  return createFakeSupabase({
    tables: { bookings: [], reviews: [], booking_crew: [], profiles: PROFILES, operational_events: [], operations_cases: [], notification_log: [], email_suppressions: [], contact_blocks: [], ...tables },
    unique: { operational_events: [['request_id', 'event_type']] },
  });
}

// The real handler, with its imports given directly (no network module loads).
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
async function ownerReviewsHandler(sb) {
  const source = readFileSync(new URL('../../api/owner/reviews.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    .replace(/^import [\s\S]*?;\n/gm, '').replace(/export default async function/g, 'async function').replace(/export function/g, 'function');
  const deps = {
    getSupabase: () => sb, verifyOwner: () => true, loadReviews: truth.loadReviews, summarizeReviews: truth.summarizeReviews,
    recalcEaserRating: truth.recalcEaserRating, loadReviewCredits: truth.loadReviewCredits, logActivity: async () => ({ ok: true }),
    loadReviewRefusals: (db, opts = {}) => loadReviewRefusals(db, { now: Date.now(), ...opts }),
    reviewStatusByJob: (db, opts = {}) => reviewStatusByJob(db, { now: NOW.getTime(), ...opts }),
  };
  return (await new AsyncFunction(...Object.keys(deps), `${source}\nreturn handler;`)(...Object.values(deps)));
}
async function answer(sb, url) {
  const handler = await ownerReviewsHandler(sb);
  const res = { statusCode: 200, body: null, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; return this; } };
  await handler({ method: 'GET', headers: {}, query: Object.fromEntries(new URL(url).searchParams) }, res);
  return res;
}

async function openReviews(page, sb, { width = 1920, height = 1080, onReviewRequest = null } = {}) {
  await page.setViewportSize({ width, height });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  const seen = { reviews: [], reviewRequests: [] };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/owner/reviews') {
      seen.reviews.push(url.search);
      const res = await answer(sb, route.request().url());
      return route.fulfill({ status: res.statusCode, contentType: 'application/json', body: JSON.stringify(res.body) });
    }
    if (url.pathname === '/api/review-request') {
      seen.reviewRequests.push(JSON.parse(route.request().postData() || '{}'));
      const reply = onReviewRequest ? onReviewRequest() : { success: true, ask: 2, maxAsks: 3, trackingUpdated: true };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply) });
    }
    if (url.pathname === '/api/owner/session') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'e2e-session' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="reviews"]').first().click();
  await expect(page.locator('#reviews-stats-row .kpi')).toHaveCount(5);
  return seen;
}
const cardValues = page => page.locator('#reviews-stats-row .kpi .kpi-value').allTextContents();
const tabCount = (page, key) => page.locator(`#reviews-tabs [data-review-tab="${key}"] .tab-count`);
async function staysInWindow(page) {
  const s = await page.evaluate(() => ({ h: document.scrollingElement.scrollHeight, vh: innerHeight, w: document.scrollingElement.scrollWidth, vw: innerWidth }));
  expect(s.w).toBeLessThanOrEqual(s.vw);
  // Under 800px of height the console header scrolls away by design
  // (OWNER-DASH-LAYOUT); from 800px up the screen is one window tall.
  if (s.vh >= 800) expect(s.h).toBeLessThanOrEqual(s.vh + 1);
}
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/reviews-${name}.png` }) : null);

test('no reviews: every card reads zero and each list says what is true', async ({ page }) => {
  const sb = database({});
  await openReviews(page, sb);
  expect(await cardValues(page)).toEqual(['0', '—', '0', '0', '0']);
  await expect(page.locator('#reviews-list')).toContainText('No reviews yet.');
  await page.click('#reviews-tabs [data-review-tab="notsaved"]');
  await expect(page.locator('#reviews-list')).toContainText('No refused or failed review submissions on record in the last 30 days.');
  await page.click('#reviews-tabs [data-review-tab="byjob"]');
  await expect(page.locator('#reviews-list')).toContainText('No completed jobs in the last 60 days.');
  await staysInWindow(page);
  await shot(page, 'empty-1920');
});

test('one review, the production row shape: listed with its booking and its Easer; the other Easer\'s jobs show where their asks stand', async ({ page }) => {
  const sb = database({
    bookings: [
      booking(1, { assembler_id: OWNERS, assembler_name: 'Casey Fixture', completed_at: '2026-12-19T18:00:00Z', review_requested_at: '2026-12-21T14:00:00Z', review_request_count: 1 }),
      booking(2, { completed_at: '2026-12-16T20:00:00Z', review_requested_at: '2026-12-22T14:00:00Z', review_request_count: 1 }),
      booking(3, { completed_at: '2026-12-22T23:58:00Z' }),
    ],
    reviews: [review(1)],
    notification_log: [{ booking_id: u(2), recipient_type: 'customer', notification_type: 'review_request_1', status: 'sent', sent_at: '2026-12-22T14:00:00Z' }],
  });
  const seen = await openReviews(page, sb);
  expect(await cardValues(page)).toEqual(['1', '5.0 / 5', '1', '0', '0']);
  const item = page.locator('#reviews-list > .v2-item');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('AAE-PANEL0001');
  await expect(item).toContainText('Easer: Casey Fixture');
  await expect(item).toContainText('No comment left.');
  await shot(page, 'one-review-1920');

  await page.click('#reviews-tabs [data-review-tab="byjob"]');
  await expect(tabCount(page, 'byjob')).toHaveText('3');
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(3);
  // Filter by the Easer the owner asked about: a server request, not a browser filter.
  await page.selectOption('#reviews-easer', LEAD);
  await expect.poll(() => seen.reviews.some(q => q.includes(`easer=${LEAD}`))).toBe(true);
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(2);
  await expect(tabCount(page, 'byjob')).toHaveText('2');
  await expect(page.locator('#reviews-list [data-job-status="reviewed"]')).toHaveCount(0);
  await expect(page.locator('#reviews-list')).toContainText('Asked 1 time, last Dec 22, 2026. The next request goes out Dec 27');
  await expect(page.locator('#reviews-list')).toContainText('Not asked yet. The first request goes out Dec 25');
  await staysInWindow(page);
  await shot(page, 'by-job-filtered-1920');
});

test('a review that did not save: reason in owner words and a fresh link through Request Review', async ({ page }) => {
  _resetReviewRefusalMemoryForTests();
  const sb = database({
    bookings: [booking(4, { review_requested_at: '2026-12-18T14:00:00Z', review_request_count: 1 })],
  });
  await recordReviewRefusal(sb, { reason: 'link_expired', channel: 'web', status: 403, booking: { id: u(4), ref: 'AAE-PANEL0004' } });
  await recordReviewRefusal(sb, { reason: 'booking_not_found', channel: 'web', status: 404, ref: 'AAE-TYPO00001' });
  page.on('dialog', dialog => dialog.accept());
  const seen = await openReviews(page, sb);
  expect((await cardValues(page))[4]).toBe('2');
  await page.click('#reviews-stats-row [data-kpi="notsaved"]');
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(2);
  const row = page.locator('#reviews-list [data-not-saved="' + u(4) + '"]');
  await expect(row).toContainText('AAE-PANEL0004');
  await expect(row).toContainText('The secure review link had expired.');
  await expect(row).toContainText('Easer: Robin Sample');
  await expect(page.locator('#reviews-list [data-not-saved="unresolved"]')).toContainText('No matching booking');
  await shot(page, 'not-saved-1920');
  await row.locator('[data-review-send]').click();
  await expect.poll(() => seen.reviewRequests.length).toBe(1);
  expect(seen.reviewRequests[0]).toEqual({ bookingId: u(4), resend: true, ownerAcknowledged: true, caseAcknowledged: false });
  await expect(page.locator('#toast')).toContainText('Review link sent to the customer.');
  for (const [width, height] of [[1536, 864], [1280, 720]]) {
    await page.setViewportSize({ width, height });
    await staysInWindow(page);
    await shot(page, `not-saved-${width}`);
  }
});

test('a crew job: the review names every pro; filtering by the helper finds it', async ({ page }) => {
  const sb = database({
    bookings: [booking(5, { service: 'Playset Assembly', completed_at: '2026-12-20T18:00:00Z' }), booking(6, { assembler_id: OWNERS, assembler_name: 'Casey Fixture' })],
    booking_crew: [
      { id: u(705), booking_id: u(5), easer_id: LEAD, role: 'lead', payout_status: 'owed', removed_at: null, added_at: '2026-12-19T12:00:00Z' },
      { id: u(706), booking_id: u(5), easer_id: HELPER, role: 'helper', payout_status: 'owed', removed_at: null, added_at: '2026-12-19T12:00:00Z' },
    ],
    reviews: [review(5, { rating: 4, body: 'Two pros, careful and quick.' })],
  });
  const seen = await openReviews(page, sb);
  await expect(page.locator('#reviews-list > .v2-item')).toContainText('Easer: Robin Sample, Jo Helper (crew)');
  await page.click('#reviews-tabs [data-review-tab="byjob"]');
  await page.selectOption('#reviews-easer', HELPER);
  await expect.poll(() => seen.reviews.some(q => q.includes(`easer=${HELPER}`))).toBe(true);
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(1);
  await expect(page.locator('#reviews-list [data-job-status="reviewed"]')).toContainText('Reviewed: 4 stars');
  for (const [width, height] of [[1920, 1080], [1536, 864], [1280, 720]]) {
    await page.setViewportSize({ width, height });
    await staysInWindow(page);
    await shot(page, `crew-by-job-${width}`);
  }
});

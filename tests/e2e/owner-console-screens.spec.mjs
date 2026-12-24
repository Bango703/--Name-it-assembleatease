// Every owner screen on the console frame (owner, 2026-11-16: "go through all,
// make sure every area follows the same update"). Each test is one screen, in a
// real browser on a desktop window with full-length fixed data:
//   - the number cards are the lengths of the lists they open, and open them;
//   - tabs carry the same counts;
//   - screens with a list stay inside the window (the list scrolls, the page does not);
//   - list and record sit side by side where a screen has both.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import { usesOwnerCreatedStripePayment } from '../../api/_owner-easer.js';

const NOW = new Date('2026-11-16T16:00:00Z');
const TODAY = '2026-11-16';
const SHOTS = process.env.HYBRID_SHOTS || '';
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ── Fixtures ──────────────────────────────────────────────────────────────
const booking = (n, over) => ({
  id: u(n), ref: `AAE-T${n}`, time: '10:00 AM', service: 'TV Mounting', service_city: 'Austin', service_zip: '78701',
  customer_phone: '5125550100', address: `${n} Main St`, created_at: `2026-11-1${n % 10}T12:00:00Z`, total_price: 20000, tax_amount: 1650, ...over,
});
const BOOKINGS = [
  booking(1, { status: 'pending', date: TODAY, time: '9:00 AM', customer_name: 'Ann Lee', customer_email: 'ann@example.test' }),
  booking(2, { status: 'confirmed', date: TODAY, time: '11:00 AM', customer_name: 'Bo Diaz', customer_email: 'bo@example.test', assembler_name: 'Pat Easer' }),
  booking(3, { status: 'completed', date: TODAY, time: '8:00 AM', customer_name: 'Cy Park', customer_email: 'cy@example.test' }),
  booking(4, { status: 'cancelled', date: TODAY, customer_name: 'Dee Fox', customer_email: 'dee@example.test' }),
  booking(5, { status: 'confirmed', date: '2026-11-18', customer_name: 'Bo Diaz', customer_email: 'bo@example.test' }),
  booking(6, { status: 'confirmed', date: TODAY, customer_name: 'Test Customer', customer_email: 'test@example.test', is_test_booking: true }),
];
const FINANCE = { summary: { platformGrossProfit: 10000 }, ledger: [], customerTotals: [{ key: 'email:bo@example.test', completedJobs: 2, paidCents: 90000 }] };

const LIVE = {
  businessDate: TODAY, summary: {},
  alerts: [{ severity: 'high', message: 'Furniture Assembly on Nov 18 has no Easer.', ref: 'AAE-L3', action: 'dispatch', bookingId: u(13) }],
  activeJobs: [
    { id: u(11), ref: 'AAE-L1', service: 'TV Mounting', _stage: 'en_route', _stage_date: TODAY, _stage_time: '9:00 AM', assembler_name: 'Pat Easer', customer_name: 'Ann Lee' },
    { id: u(12), ref: 'AAE-L2', service: 'Furniture Assembly', _stage: 'scheduled', _stage_date: TODAY, assembler_name: 'Sam Easer', customer_name: 'Bo Diaz' },
  ],
  todaySchedule: [{ id: u(11), ref: 'AAE-L1', service: 'TV Mounting', time: '9:00 AM', status: 'en_route', customer_name: 'Ann Lee', assembler_name: 'Pat Easer' }],
  onlineEasers: [
    { id: u(21), full_name: 'Pat Easer', tier: 'professional', status: 'working', booking_stage: 'en_route', booking_accepted: true },
    { id: u(22), full_name: 'Sam Easer', tier: 'starter', status: 'available' },
  ],
  unassigned: [{ id: u(13), ref: 'AAE-L3', service: 'Furniture Assembly', date: '2026-11-18', customer_name: 'Cy Park' }],
  needsManual: [{ id: u(14), ref: 'AAE-L4', service: 'Smart Home Setup', date: '2026-11-19', customer_name: 'Dee Fox', _dispatchState: 'needs_manual' }],
  awaitingDispatch: [{ id: u(15), ref: 'AAE-L5', service: 'TV Mounting', date: '2026-11-20', customer_name: 'Eve Ng', _dispatchState: 'active_offers', dispatch_offered_at: '2026-11-16T15:00:00Z' }],
  pendingPayment: [{ id: u(16), ref: 'AAE-L6', service: 'Office Assembly', date: '2026-11-21', customer_name: 'Fay Ito', created_at: '2026-11-16T10:00:00Z', payment_status: 'failed', stripe_payment_intent_id: 'pi_test' }],
  quoteNeedsPricing: [{ id: u(17), ref: 'AAE-L7', service: 'Custom Quote', customer_name: 'Gus Roy', created_at: '2026-11-15T10:00:00Z' }],
  offlineCount: 1, recentFailures: [], damageReports: [],
};

const easer = (i, status) => ({
  id: u(100 + i), full_name: `Easer ${i}`, email: `e${i}@example.test`, phone: '5125550199', status,
  tier: status === 'active' ? 'starter' : null, application_status: status === 'pending' ? 'applied' : 'approved',
  created_at: '2026-10-01T12:00:00Z', completed_jobs: i, identity_verified: true,
  readiness: { requirementsVerified: true, offerStatus: 'ready', jobTextsEnabled: true },
});
// One applicant waits on the ID step: the server sends its verdict and lists it
// in stats.idStepWaiting (api/assembler/list.js); the page only renders them.
const ID_STEP = {
  stage: 'started_not_finished', label: 'Started, not finished', sentence: 'Started the ID check and stopped.',
  remindable: true, retryReason: null, remindersSent: 1, remindersTotal: 3, lastReminderAt: '2026-11-15T15:17:00Z',
  nextReminderAt: '2026-11-17T15:17:00Z', linkWorksUntil: '2026-11-18T15:17:00Z', ownerAction: null,
};
const ASSEMBLERS = [...Array.from({ length: 22 }, (_, i) => easer(i, 'active')),
  { ...easer(30, 'pending'), identity_verified: false, identityStep: ID_STEP }, easer(31, 'pending'), easer(32, 'suspended')];

const WL_STATUS = i => (i < 15 ? 'pending' : i < 25 ? 'invited' : 'applied');
const WAITLIST = Array.from({ length: 30 }, (_, i) => ({
  id: 500 + i, name: `Lead ${i}`, email: `lead${i}@example.test`, phone: '5125550123', city: 'Austin', state: 'TX', zip: '78701',
  inDispatchArea: true, status: WL_STATUS(i), created_at: '2026-11-01T12:00:00Z',
}));

const call = (i) => ({
  reference: `call-${i}`, direction: 'inbound', from: `+1512555${String(1000 + i)}`, to: '+15125550000',
  status: i < 20 ? 'completed' : 'no-answer', firstObservedAt: '2026-11-15T15:00:00Z', lastObservedAt: '2026-11-15T15:05:00Z',
  reviewState: i < 10 ? 'reviewed' : 'unreviewed', reviewed: i < 10, requestState: i < 3 ? 'saved' : 'none_found',
  complete: true, terminalObserved: true, notificationState: 'delivered', durationSeconds: 60, revision: 1, events: [], cases: [],
});
const CALLS = Array.from({ length: 25 }, (_, i) => call(i));

const STAGE_OF = i => (i < 20 ? 'new' : i < 32 ? 'contacted' : i < 37 ? 'interested' : 'partner');
const PARTNERS = Array.from({ length: 40 }, (_, i) => ({
  id: u(600 + i), name: `Partner ${i}`, kind: 'apartment', city: 'Austin', stage: STAGE_OF(i), rank: i + 1,
  bookings: i >= 37 ? 2 : 0, completedJobs: 0, bookingRefs: [], bookingLink: 'https://www.assembleatease.com/book?partner=x',
  social: [], history: [], followUpOn: i < 3 ? '2026-11-14' : null, lastContactedOn: i >= 20 && i < 24 ? '2026-11-15' : null,
}));
const PARTNER_DATA = {
  tableMissing: false, seedAvailable: 0, seedImported: true, bookingCountsAvailable: true,
  stages: [{ id: 'new', label: 'New' }, { id: 'contacted', label: 'Contacted' }, { id: 'interested', label: 'Interested' }, { id: 'partner', label: 'Partner' }, { id: 'not_a_fit', label: 'Not a fit' }],
  kinds: [{ id: 'apartment', label: 'Apartment', template: 'A' }],
  partners: PARTNERS,
  summary: { weeklyTarget: 10, contactedThisWeek: PARTNERS.slice(20, 24).map(p => p.id), followUpDue: PARTNERS.slice(0, 3).map(p => p.id) },
};

const giftCard = (i) => ({
  id: u(700 + i), kind: i % 2 ? 'move_in_pass' : 'gift_card', name: i % 2 ? 'Move-In Pass' : 'Gift card', last4: String(1000 + i).slice(-4),
  status: i < 9 ? 'active' : 'void', paidCents: 5000, balancePaidCents: 2500, balanceBonusCents: 0,
  recipientName: `Friend ${i}`, recipientEmail: `f${i}@example.test`, purchaserName: `Buyer ${i}`, purchaserEmail: `b${i}@example.test`,
  deliveredAt: i < 2 ? null : '2026-11-10T12:00:00Z', createdAt: '2026-11-09T12:00:00Z',
  priorityUntil: i >= 2 && i < 5 ? '2026-12-10T12:00:00Z' : null,
});
const GIFT = {
  enabled: true, configured: true, cards: Array.from({ length: 12 }, (_, i) => giftCard(i)),
  summary: { soldCount: 12, soldCents: 60000, giftCardCount: 6, moveInPassCount: 6, outstandingPaidCents: 22500, outstandingBonusCents: 0, redeemedCents: 22500, undelivered: 2, activePriority: 3, voided: 3 },
};

const REVIEWS = [
  ...Array.from({ length: 16 }, (_, i) => ({ id: u(900 + i), rating: i < 10 ? 5 : 4, approved: i < 12, customer_name: `Reviewer ${i}`, service: 'TV Mounting', created_at: '2026-11-10T12:00:00Z', body: i % 3 ? 'Quick and careful work.' : '' })),
  { id: u(950), rating: 5, approved: true, is_test: true, customer_name: 'Test', service: 'TV Mounting', created_at: '2026-11-10T12:00:00Z' },
  { id: u(951), rating: 3, approved: false, is_test: true, customer_name: 'Test', service: 'TV Mounting', created_at: '2026-11-10T12:00:00Z' },
];
// notSaved and byJob: the panel's other two lists (api/_review-attempts.js,
// api/_review-asks.js reviewStatusByJob); tests/e2e/owner-reviews-panel.spec.mjs drives them.
const REVIEW_DATA = {
  reviews: REVIEWS, summary: { total: 16, average: 4.63, fiveStar: 10, hidden: 4, testExcluded: 2 },
  notSaved: { rows: [], resolvedLater: 0, windowDays: 30, error: null }, byJob: { rows: [], easers: [], easerId: null, windowDays: 60, truncated: false, error: null },
};

const PHOTO_STATE = i => (i < 5 ? 'available' : i < 8 ? 'collected' : 'on_website');
const PHOTOS = {
  photos: Array.from({ length: 9 }, (_, i) => ({ id: u(1000 + i), bookingRef: `AAE-P${i}`, service: 'TV Mounting', city: 'Austin', date: '2026-11-10', previewUrl: null, state: PHOTO_STATE(i), websiteService: PHOTO_STATE(i) === 'on_website' ? 'tv-mounting' : null, suggestedServices: ['tv-mounting'] })),
  counts: { available: 5, collected: 3, onWebsite: 1 },
  services: { 'tv-mounting': 'TV Mounting' }, checklist: ['Finished work'],
};

const conv = (i, over) => ({ kind: 'sms', conversationId: `sms-${i}`, customerName: `Texter ${i}`, phone: `+1512555020${i}`,
  lastMessage: { at: '2026-11-16T15:00:00Z', direction: 'SMS to you', body: `Message ${i}` }, needsReply: false, unreadForOwner: 0, ...over });
const CONVERSATIONS = [conv(1, { needsReply: true, unreadForOwner: 1 }), conv(2, { needsReply: true }), conv(3, { unreadForOwner: 2 }), conv(4), conv(5), conv(6)];

const API = {
  '/api/owner/session': { token: 'e2e-session' },
  '/api/booking/list': { bookings: BOOKINGS, count: BOOKINGS.length },
  '/api/owner/financial-dashboard': FINANCE,
  '/api/owner/live-ops': LIVE,
  '/api/assembler/list': { assemblers: ASSEMBLERS, stats: { pending: 2, idStepWaiting: [u(130)] }, services: [] },
  '/api/owner/waitlist': { entries: WAITLIST, stats: { pending: 15 } },
  '/api/owner/partners': PARTNER_DATA,
  '/api/owner/gift-cards': GIFT,
  '/api/owner/reviews': REVIEW_DATA,
  '/api/owner/website-photos': PHOTOS,
  '/api/owner/messages': { conversations: CONVERSATIONS, needsReply: ['sms:sms-1', 'sms:sms-2'], smsAvailable: true },
  '/api/owner/promo': { settings: {}, performance: { redemptions: 2, totalDiscountCents: 5000, totalRevenueCents: 40000, recentBookings: [] }, publicPromo: null },
  '/api/owner/social-automation': { snapshot: { channels: [] } },
  '/api/owner/site-chat': { conversations: [], summary: {}, hours: 48 },
};

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openView(page, view) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/owner/voice-calls') {
      const ref = url.searchParams.get('reference');
      if (ref) return json(route, { call: CALLS.find(c => c.reference === ref) });
      return json(route, { enabled: true, reviewStateAvailable: true, unreviewed: 15, calls: CALLS, nextCursor: null, warning: 'Caller ID is unverified.', scope: 'Last 30 days.' });
    }
    return json(route, API[url.pathname] || {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  if (view !== 'liveops') await page.locator(`a[data-view="${view}"]`).first().click();
}

// The values of the number cards in a row, in order.
async function cardValues(page, row) {
  return page.locator(`${row} .kpi .kpi-value`).allTextContents();
}
async function staysInWindow(page) {
  const s = await page.evaluate(() => ({ h: document.scrollingElement.scrollHeight, vh: innerHeight, w: document.scrollingElement.scrollWidth, vw: innerWidth }));
  expect(s.w).toBeLessThanOrEqual(s.vw);
  expect(s.h).toBeLessThanOrEqual(s.vh + 1);
}
async function besideEachOther(page, left, right) {
  const a = await page.locator(left).boundingBox();
  const b = await page.locator(right).boundingBox();
  expect(b.x).toBeGreaterThan(a.x + a.width - 1);
  expect(Math.abs(b.y - a.y)).toBeLessThan(4);
}
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/console-${name}.png` }) : null);

test('Live Ops: five cards, each the length of a list on the page; Need an Easer opens its tab', async ({ page }) => {
  await openView(page, 'liveops');
  await expect(page.locator('#ops-summary .kpi')).toHaveCount(5);
  expect(await cardValues(page, '#ops-summary')).toEqual(['1', '2', '1', '2', '1']);
  await expect(page.locator('#ops-alerts-bar tbody tr')).toHaveCount(1);
  await expect(page.locator('#ops-active tbody tr')).toHaveCount(2);
  await expect(page.locator('#ops-today tbody tr')).toHaveCount(1);
  // Bookings needing action: tabs with counts; All is every group together.
  // A quote waiting for its price (quoteNeedsPricing) is on the Leads board,
  // not in these tabs (tests/e2e/owner-lead-queue.spec.mjs).
  const tab = key => page.locator(`#ops-action-tabs [data-ops-tab="${key}"] .tab-count`);
  await expect(tab('all')).toHaveText('4');
  await expect(tab('easer')).toHaveText('2');
  await expect(tab('offers')).toHaveText('1');
  await expect(tab('payment')).toHaveText('1');
  await expect(tab('recon')).toHaveText('0');
  await expect(page.locator('#ops-unassigned tbody tr')).toHaveCount(4);
  await expect(page.locator('#ops-unassigned')).not.toContainText('AAE-L7');
  await shot(page, 'liveops');
  await page.click('#ops-summary [data-kpi="easer"]');
  await expect(page.locator('#ops-action-tabs .tab.active')).toHaveAttribute('data-ops-tab', 'easer');
  await expect(page.locator('#ops-unassigned tbody tr')).toHaveCount(2);
  await page.click('#ops-action-tabs [data-ops-tab="payment"]');
  await expect(page.locator('#ops-unassigned tbody tr')).toHaveCount(1);
});

test('Today: cards and tabs are the same filters, and the rows match', async ({ page }) => {
  await openView(page, 'today');
  await expect(page.locator('.topbar-title')).toHaveText('Today\'s Schedule');
  await expect(page.locator('#today-count')).toHaveText('3');
  await expect(page.locator('#today-pending')).toHaveText('1');
  await expect(page.locator('#today-confirmed')).toHaveText('1');
  await expect(page.locator('#today-done')).toHaveText('1');
  await expect(page.locator('#today-list .today-job-card')).toHaveCount(3);
  await expect(page.locator('#today-list')).not.toContainText('Test Customer');
  // Ordered by the clock (the text order put 11:00 AM above 8:00 AM).
  await expect(page.locator('#today-list .today-job-card td:first-child strong')).toHaveText(['8:00 AM', '9:00 AM', '11:00 AM']);
  await staysInWindow(page);
  await shot(page, 'today');
  await page.click('#today-stats-row [data-kpi="pending"]');
  await expect(page.locator('#today-tabs .tab.active')).toHaveAttribute('data-today-tab', 'pending');
  await expect(page.locator('#today-list .today-job-card')).toHaveCount(1);
  await expect(page.locator('#today-list')).toContainText('Ann Lee');
});

test('Messages: cards for all, waiting and unread open their tabs', async ({ page }) => {
  await openView(page, 'messages');
  expect(await cardValues(page, '#inbox-kpis')).toEqual(['6', '2', '2']);
  await expect(page.locator('#inbox-list .inbox-row')).toHaveCount(6);
  await shot(page, 'messages');
  await page.click('#inbox-kpis [data-kpi="reply"]');
  await expect(page.locator('#inbox-tabs .tab.active')).toHaveAttribute('data-inbox-tab', 'reply');
  await expect(page.locator('#inbox-list .inbox-row')).toHaveCount(2);
  await page.click('#inbox-tabs [data-inbox-tab="unread"]');
  await expect(page.locator('#inbox-list .inbox-row')).toHaveCount(2);
  await staysInWindow(page);
});

test('Phone Calls: cards over the loaded calls, list beside the call, page holds still', async ({ page }) => {
  await openView(page, 'voice-calls');
  expect(await cardValues(page, '#voice-calls-kpis')).toEqual(['25', '15', '5', '3']);
  await expect(page.locator('#voice-calls-list .voice-call-row')).toHaveCount(25);
  await expect(page.locator('#voice-calls-detail')).toContainText('Caller ID is unverified');
  await besideEachOther(page, '#voice-calls-list', '#voice-calls-detail');
  await staysInWindow(page);
  await shot(page, 'calls');
  await page.click('#voice-calls-kpis [data-kpi="missed"]');
  await expect(page.locator('#voice-calls-list .voice-call-row')).toHaveCount(5);
  await page.click('#voice-calls-tabs [data-voice-tab="request"]');
  await expect(page.locator('#voice-calls-list .voice-call-row')).toHaveCount(3);
});

test('Easers: one card per status, each equal to its tab; a 25-person roster scrolls inside', async ({ page }) => {
  await openView(page, 'assemblers');
  expect(await cardValues(page, '#asm-stats-row')).toEqual(['22', '2', '1', '1', '0', '0']);
  // A status with nobody in it has no tab, so its card does not open.
  await expect(page.locator('#asm-stats-row div.kpi.is-static')).toHaveCount(2);
  await expect(page.locator('#asm-tbody tr')).toHaveCount(22);
  await expect(page.locator('#asm-tabs [data-tier="active"] .tab-count')).toHaveText('22');
  await staysInWindow(page);
  await shot(page, 'easers');
  await page.click('#asm-stats-row [data-kpi="pending"]');
  await expect(page.locator('#asm-tabs .tab.active')).toHaveAttribute('data-tier', 'pending');
  await expect(page.locator('#asm-tbody tr')).toHaveCount(2);
  await page.click('#asm-stats-row [data-kpi="suspended"]');
  await expect(page.locator('#asm-tbody tr')).toHaveCount(1);
  // Waiting on ID: the server's list, with its verdict as written.
  await page.click('#asm-stats-row [data-kpi="idstep"]');
  await expect(page.locator('#asm-tabs .tab.active')).toHaveAttribute('data-tier', 'idstep');
  await expect(page.locator('#asm-tabs [data-tier="idstep"] .tab-count')).toHaveText('1');
  await expect(page.locator('#asm-tbody tr')).toHaveCount(1);
  await expect(page.locator('#asm-tbody tr').first()).toContainText('Started, not finished');
  await expect(page.locator('#asm-tbody tr').first()).toContainText('Reminder 1 of 3 sent');
  await expect(page.locator('#asm-tbody tr').first()).toContainText('Link works until');
});

test('Easer Waitlist: cards are the tabs, thirty people scroll inside the card', async ({ page }) => {
  await openView(page, 'waitlist');
  expect(await cardValues(page, '#wl-stats-row')).toEqual(['30', '15', '10', '5']);
  await expect(page.locator('#wl-tbody tr')).toHaveCount(30);
  await shot(page, 'waitlist');
  await staysInWindow(page);
  await page.click('#wl-stats-row [data-kpi="invited"]');
  await expect(page.locator('#wl-tabs .tab.active')).toHaveAttribute('data-wl-status', 'invited');
  await expect(page.locator('#wl-tbody tr')).toHaveCount(10);
  await page.click('#wl-add-toggle');
  await expect(page.locator('#wl-add-panel')).toBeVisible();
  await expect(page.locator('#wl-add-panel .v2-field')).toHaveCount(7);
});

test('Customers: repeat card opens the repeat list; the average opens Financials', async ({ page }) => {
  await openView(page, 'customers');
  await expect(page.locator('#cust-total')).toHaveText('4');
  await expect(page.locator('#cust-repeat')).toHaveText('1');
  await expect(page.locator('#cust-tbody tr')).toHaveCount(4);
  await shot(page, 'customers');
  await staysInWindow(page);
  await page.click('#cust-stats-row [data-kpi="repeat"]');
  await expect(page.locator('#cust-tabs .tab.active')).toHaveAttribute('data-cust-tab', 'repeat');
  await expect(page.locator('#cust-tbody tr')).toHaveCount(1);
  await expect(page.locator('#cust-tbody')).toContainText('bo@example.test');
  // The search changes the cards and the list together.
  await page.click('#cust-tabs [data-cust-tab="all"]');
  await page.fill('#cust-search', 'ann');
  await expect(page.locator('#cust-total')).toHaveText('1');
  await expect(page.locator('#cust-tbody tr')).toHaveCount(1);
  await page.click('#cust-stats-row [data-kpi="ltv"]');
  await expect(page.locator('.topbar-title')).toHaveText('Financials');
});

test('Partners: cards open due and this week; stages are tabs; list beside the partner', async ({ page }) => {
  await openView(page, 'partners');
  expect(await cardValues(page, '#partners-kpis')).toEqual(['40', '4 / 10', '3', '6']);
  await expect(page.locator('#partners-stages .tab[data-partner-stage-filter="contacted"] .tab-count')).toHaveText('12');
  await expect(page.locator('#partners-list .partners-row')).toHaveCount(40);
  await besideEachOther(page, '.partners-listwrap', '#partners-detail');
  await staysInWindow(page);
  await shot(page, 'partners');
  await page.click('#partners-kpis [data-kpi="due"]');
  await expect(page.locator('#partners-list .partners-row')).toHaveCount(3);
  await page.click('#partners-kpis [data-kpi="week"]');
  await expect(page.locator('#partners-list .partners-row')).toHaveCount(4);
  await page.click('#partners-kpis [data-kpi="all"]');
  await expect(page.locator('#partners-list .partners-row')).toHaveCount(40);
});

test('Gift Cards: emails not sent and priority open their rows', async ({ page }) => {
  await openView(page, 'giftcards');
  expect(await cardValues(page, '#giftcards-kpis')).toEqual(['$600.00', '$225.00', '$0.00', '$225.00', '2', '3']);
  await expect(page.locator('#giftcards-body tbody tr')).toHaveCount(12);
  await shot(page, 'giftcards');
  await staysInWindow(page);
  await page.click('#giftcards-kpis [data-kpi="unsent"]');
  await expect(page.locator('#giftcards-tabs .tab.active')).toHaveAttribute('data-gc-tab', 'unsent');
  await expect(page.locator('#giftcards-body tbody tr')).toHaveCount(2);
  await page.click('#giftcards-kpis [data-kpi="priority"]');
  await expect(page.locator('#giftcards-body tbody tr')).toHaveCount(3);
  await page.click('#giftcards-tabs [data-gc-tab="void"]');
  await expect(page.locator('#giftcards-body tbody tr')).toHaveCount(3);
});

test('Reviews: counted reviews only, test bookings under their own tab', async ({ page }) => {
  await openView(page, 'reviews');
  expect(await cardValues(page, '#reviews-stats-row')).toEqual(['16', '4.6 / 5', '10', '4', '0']);
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(16);
  await shot(page, 'reviews');
  await expect(page.locator('#reviews-tabs [data-review-tab="test"] .tab-count')).toHaveText('2');
  await staysInWindow(page);
  await page.click('#reviews-stats-row [data-kpi="hidden"]');
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(4);
  await page.click('#reviews-stats-row [data-kpi="five"]');
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(10);
  await page.click('#reviews-tabs [data-review-tab="test"]');
  await expect(page.locator('#reviews-list > .v2-item')).toHaveCount(2);
});

test('Website Photos: cards are the three photo lists', async ({ page }) => {
  await openView(page, 'website-photos');
  expect(await cardValues(page, '#website-photos-view')).toEqual(['5', '3', '1']);
  await expect(page.locator('.wp-card')).toHaveCount(5);
  await shot(page, 'photos');
  await page.click('#website-photos-view [data-kpi="collected"]');
  await expect(page.locator('.wp-tabs .tab.active')).toHaveAttribute('data-wp-tab', 'collected');
  await expect(page.locator('.wp-card')).toHaveCount(3);
  await staysInWindow(page);
});

test('Marketing and AI Intelligence: one row of number cards, titled cards, no repeated page title', async ({ page }) => {
  await openView(page, 'marketing');
  await expect(page.locator('#marketing-stats-row .kpi')).toHaveCount(8);
  await expect(page.locator('#mk-redemptions')).toHaveText('2');
  await expect(page.locator('#marketing-view h2')).toHaveCount(0);
  await expect(page.locator('#marketing-view .v2-card-head h3')).toHaveText(['Acquisition and completed jobs', 'Social automation', 'Promo Control', 'Live promo settings', 'Recent redemptions']);
  // The acquisition report and the analytics browser setting moved here from Market Demand (owner, 2026-11-30).
  await expect(page.locator('#marketing-view #acquisition-internal')).toBeVisible();
  await shot(page, 'marketing');
  await page.locator('a[data-view="intelligence"]').first().click();
  await expect(page.locator('#intel-stats-row .kpi')).toHaveCount(4);
  await shot(page, 'intelligence');
  await expect(page.locator('#intelligence-view .v2-card-head h3')).toHaveText(['Platform analysis', 'Active alerts', 'Ask the AI', 'Website chat inbox']);
  await page.click('#intel-stats-row [data-kpi="payouts"]');
  await expect(page.locator('.topbar-title')).toHaveText('Financials');
});

test('No owner screen keeps the old number strip', async ({ page }) => {
  await openView(page, 'liveops');
  // Every screen draws number cards (kpi), never the old stat strip or c-stats.
  const old = await page.evaluate(() => Array.from(document.querySelectorAll('.content > [id$="-view"] .stats-row > .stat:not(.kpi), .content > [id$="-view"] .c-stats'))
    .map(n => n.closest('[id$="-view"]').id));
  expect([...new Set(old)].filter(id => id !== 'analytics-view')).toEqual([]);
});

// ── Bookings: owner-created jobs ──────────────────────────────────────────
// Create Booking sends an ordinary owner booking (the customer's agreement and
// the current legal versions); recording a cash payment sends the amount owed;
// an owner-created job whose money went through our Stripe reads as an
// owner-recorded job worked from Stripe, like any card booking.
const OWNER_CASH = {
  id: u(1201), ref: 'AAE-OWNERCASH1', source: 'owner_manual', status: 'completed', date: '2026-11-15', time: '10:00 AM',
  service: 'Furniture Assembly', service_city: 'Austin', service_zip: '78701', customer_name: 'Ann Cash', customer_email: 'ann@example.test',
  customer_phone: '5125550101', address: '1 Main St, Austin, TX 78701', total_price: 16238, amount_charged: 16238, tax_amount: 1238,
  payment_status: 'pending', payment_collected: false, created_at: '2026-11-14T12:00:00Z',
};
const OWNER_CARD_PAID = {
  id: u(1202), ref: 'AAE-OWNERCARD1', source: 'owner_manual', status: 'completed', date: '2026-10-26', time: '1:00 PM',
  service: 'Furniture Assembly', service_city: 'Austin', service_zip: '78701', customer_name: 'Cara Card', customer_email: 'cara@example.test',
  customer_phone: '5125550102', address: '2 Main St, Austin, TX 78701', total_price: 16238, amount_charged: 16238, tax_amount: 1238,
  payment_status: 'captured', stripe_payment_intent_id: 'pi_test_owner_card', payout_status: 'paid', assembler_name: 'Pat Easer',
  created_at: '2026-10-25T12:00:00Z',
};

async function openOwnerBookings(page, sent) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && sent[path] !== undefined) {
      sent[path] = req.postDataJSON();
      if (path === '/api/owner/create-booking') return json(route, { ok: true, booking: { id: u(1209), ref: 'AAE-NEWOWNER1' } });
      return json(route, { ok: true });
    }
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    // What api/booking/list.js adds to every row.
    if (path === '/api/booking/list') {
      const bookings = [OWNER_CASH, OWNER_CARD_PAID].map(b => ({ ...b, owner_created_stripe_payment: usesOwnerCreatedStripePayment(b) }));
      return json(route, { bookings, count: bookings.length });
    }
    if (path === '/api/legal-config') return json(route, { customerTermsVersion: '2026-10-18', privacyNoticeVersion: '2026-10-18' });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="bookings"]').first().click();
  await expect(page.locator('.topbar-title')).toHaveText('Bookings');
}

test('Bookings: Create Booking sends an ordinary owner booking with the customer agreement', async ({ page }) => {
  const sent = { '/api/owner/create-booking': null };
  await openOwnerBookings(page, sent);
  await page.click('#new-booking-btn');
  await expect(page.locator('#owner-create-booking-modal')).toBeVisible();
  await expect(page.locator('#ocb-customer-terms-row')).toBeVisible();
  await page.fill('#ocb-first', 'Ann');
  const service = 'King Bed Frame Assembly';
  await page.fill('#ocb-service', service);
  await page.fill('#ocb-address', '1 Main St, Austin, TX 78701');
  await page.fill('#ocb-date', '2026-11-20');
  await page.fill('#ocb-final', '150');
  // Without the customer's agreement the booking is refused.
  await page.click('#ocb-submit');
  await expect(page.locator('#ocb-error')).toContainText('Confirm the customer agreed');
  await page.check('#ocb-customer-terms');
  await page.click('#ocb-submit');
  await expect.poll(() => sent['/api/owner/create-booking']).not.toBeNull();
  const body = sent['/api/owner/create-booking'];
  expect(body).toMatchObject({ firstName: 'Ann', service, finalPriceCents: 15000, customerTermsAcceptedByOwner: true, sendConfirmation: true, termsVersion: '2026-10-18', privacyNoticeVersion: '2026-10-18' });
  expect(body).not.toHaveProperty('externalPlatform');
  expect(body).not.toHaveProperty('externalAgreementVerified');
});

test('Bookings: recording a cash payment on an owner-created job sends the amount owed', async ({ page }) => {
  const sent = { '/api/owner/mark-payment-collected': null };
  await openOwnerBookings(page, sent);
  await page.click('#tabs .tab[data-status="all"]');
  await page.locator('#bookings-list .bk-row', { hasText: 'Ann Cash' }).click();
  await page.click('#detail-panel [data-action="collect-payment"]');
  await expect(page.locator('#collection-reference')).toHaveCount(0);
  await page.selectOption('#collection-method', 'cash');
  await page.check('#collection-confirm-cb');
  await page.click('#reason-confirm');
  await expect.poll(() => sent['/api/owner/mark-payment-collected']).not.toBeNull();
  expect(sent['/api/owner/mark-payment-collected']).toMatchObject({ bookingId: u(1201), paymentMethod: 'cash', confirmedAmountCents: 16238 });
  expect(sent['/api/owner/mark-payment-collected']).not.toHaveProperty('externalPaymentReference');
});

test('Bookings: an owner-created job paid through our Stripe reads as owner-recorded and is worked from Stripe', async ({ page }) => {
  await openOwnerBookings(page, {});
  await page.click('#tabs .tab[data-status="all"]');
  await page.locator('#bookings-list .bk-row', { hasText: 'Cara Card' }).click();
  await expect(page.locator('#detail-panel')).toContainText('AAE-OWNERCARD1');
  const field = label => page.locator('#detail-panel .detail-field', { has: page.locator('label', { hasText: label }) });
  await expect(field('Lead Source')).toHaveText(/Owner-recorded/);
  // Its money went through our Stripe, so the record offers no offline-payment step.
  await expect(page.locator('#detail-actions')).not.toContainText('Owner-created payment workflow');
  await expect(page.locator('#detail-actions [data-action="collect-payment"]')).toHaveCount(0);
  await expect(page.locator('#detail-actions [data-action="record-manual-payment"]')).toHaveCount(0);
});

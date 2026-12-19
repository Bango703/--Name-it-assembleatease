// The Financials overview of the owner console (owner, 2026-11-13). In a real
// browser with fixed data:
//   - the six cards show the server's totals and shares;
//   - the chart draws one group per month, the breakdown lists its four parts,
//     the Easer table and recent transactions come from the server rows;
//   - each section tab shows its own sections, and one period control exists;
//   - health lines open the tab that holds their rows.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';

const SHOTS = process.env.HYBRID_SHOTS || '';
const FINANCE = {
  period: 'year',
  summary: {
    customerRevenue: 347316, salesTaxCollected: 26470, processingFees: 10161, easerPayouts: 227957, platformGrossProfit: 82728,
    estimatedNetOperatingProfit: 65362, completedJobs: 8, averageJobValue: 43415, grossProfitPerJob: 10341, grossMarginPct: 0.238,
    activeEasers: 9, addOnAttachmentRate: 0.25, repeatCustomerRate: 0, reworkRefundReserve: 0, operatingExpenses: 0,
  },
  // Same figures as summary, as api/owner/financial-dashboard.js sends them.
  executiveOverview: {
    platformGrossProfitPerCompletedJob: 10341, totalCustomerRevenue: 347316, completedJobs: 8, averageJobValue: 43415,
    platformGrossProfit: 82728, grossMarginPct: 0.238, estimatedNetOperatingProfit: 65362, addOnAttachmentRate: 0.25,
    addOnAttachmentRateSource: 'actual_booking_items', costedCompletedJobs: 0, operatingExpenses: 0,
  },
  labels: {}, assumptions: {},
  monthly: [
    { month: '2026-09', customerRevenue: 42651, salesTax: 3250, processingFees: 1267, easerEarnings: 27580, platformGross: 10554, completedJobs: 1 },
    { month: '2026-10', customerRevenue: 162600, salesTax: 12390, processingFees: 4744, easerEarnings: 113300, platformGross: 32166, completedJobs: 3 },
    { month: '2026-11', customerRevenue: 142065, salesTax: 10830, processingFees: 4150, easerEarnings: 87077, platformGross: 40008, completedJobs: 4 },
  ],
  breakdown: { totalCents: 347316, parts: [
    { key: 'easerEarnings', label: 'Easer earnings', cents: 227957, share: 227957 / 347316 },
    { key: 'platformGross', label: 'Platform gross', cents: 82728, share: 82728 / 347316 },
    { key: 'salesTax', label: 'Sales tax', cents: 26470, share: 26470 / 347316 },
    { key: 'processingFees', label: 'Processing fees', cents: 10161, share: 10161 / 347316 },
  ] },
  easerEarnings: [
    { easerId: 'e3', name: 'Phil Hawkins', jobs: 3, earnedCents: 135790, paidCents: 135790, owedCents: 0 },
    { easerId: 'e1', name: 'Travis Gibson', jobs: 3, earnedCents: 41557, paidCents: 30000, owedCents: 11557 },
  ],
  ledger: [
    { bookingId: 'b1', eventType: 'completed_job', status: 'completed', eventAt: '2026-10-27T18:00:00Z', service: 'Wooden patio assembly', customerName: 'Katt Tulan', customerRevenue: 16238 },
    { bookingId: 'b2', eventType: 'cancellation_earnings', status: 'cancelled', eventAt: '2026-10-18T18:00:00Z', service: 'Mounting & Hanging', customerName: 'Pamela Ray', customerRevenue: 2500 },
  ],
  serviceProfitability: [], expansionReadiness: {}, contractorTax: {}, clawbacks: { totalOwedCents: 0, items: [] },
  reconciliation: { mismatchedCount: 0, duplicateLedgerBookingCount: 0 },
};

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openFinancials(page, finance = FINANCE, extra = {}) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.install({ time: new Date('2026-11-13T15:00:00Z') });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/owner/financial-dashboard') return json(route, finance);
    if (path === '/api/booking/list') return json(route, { bookings: [], count: 0 });
    if (extra[path]) return json(route, extra[path]);
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="analytics"]').first().click();
  await expect(page.locator('.topbar-title')).toHaveText('Financials');
}

test('the overview shows the server totals, the chart, the breakdown and the tables', async ({ page }) => {
  await openFinancials(page);
  await expect(page.locator('#topbar-sub')).toHaveText('Revenue, payouts, fees and profitability for AssembleAtEase.');
  await expect(page.locator('#fin-total-platform-gross')).toHaveText('$827.28');
  await expect(page.locator('#an-gross')).toHaveText('$3,473.16');
  await expect(page.locator('#an-easer-payouts')).toHaveText('$2,279.57');
  await expect(page.locator('#fin-kpi-margin')).toHaveText('23.8% margin');
  await expect(page.locator('#fin-kpi-easer-share')).toHaveText('65.6% of payments');
  // One group of bars per month and a platform-gross point per month.
  await expect(page.locator('#fin-chart .fin-bar-a')).toHaveCount(3);
  await expect(page.locator('#fin-chart .fin-dot')).toHaveCount(3);
  await page.click('[data-fin-chart="jobs"]');
  await expect(page.locator('#fin-chart .fin-bar-b')).toHaveCount(0);
  await expect(page.locator('#fin-chart')).toContainText('Completed jobs');
  // Breakdown: four parts.
  await expect(page.locator('#fin-breakdown .fin-parts li')).toHaveCount(4);
  await expect(page.locator('#fin-breakdown')).toContainText('Easer earnings');
  // Easer table and recent transactions from the server rows.
  await expect(page.locator('#fin-easers tbody tr')).toHaveCount(2);
  await expect(page.locator('#fin-easers tbody tr').nth(1)).toContainText('Owed');
  await expect(page.locator('#fin-recent tbody tr')).toHaveCount(2);
  await expect(page.locator('#fin-recent tbody tr').nth(1)).toContainText('Cancellation fee');
  await expect(page.locator('#an-completed-jobs')).toHaveText('8');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-financials.png`, fullPage: true });
});

// Owner, 2026-12-08, looking at a chart that read May, Jul, Aug, Sep, Oct, Nov:
// "we are in december now." The server now sends every month from the first
// payment through the current one, months at zero included; the chart draws them.
const ZERO_MONTH = { customerRevenue: 0, salesTax: 0, processingFees: 0, easerEarnings: 0, platformGross: 0, completedJobs: 0 };
const paidMonth = (month, cents, jobs) => ({ month, customerRevenue: cents, salesTax: Math.round(cents * 0.076), processingFees: Math.round(cents * 0.03), easerEarnings: Math.round(cents * 0.65), platformGross: Math.round(cents * 0.244), completedJobs: jobs });

test('the chart shows every month through the current one, months at zero included', async ({ page }) => {
  const monthly = [
    paidMonth('2026-05', 15300, 1), { month: '2026-06', ...ZERO_MONTH }, paidMonth('2026-07', 48400, 2), paidMonth('2026-08', 64842, 1),
    paidMonth('2026-09', 56074, 2), paidMonth('2026-10', 162700, 2), paidMonth('2026-11', 75266, 1), { month: '2026-12', ...ZERO_MONTH },
  ];
  await openFinancials(page, { ...FINANCE, monthly });
  const labels = page.locator('#fin-chart svg text.fin-axis[text-anchor="middle"]');
  await expect(labels).toHaveText(['May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  // A month at zero keeps its place: a point on the line and a slot on the axis.
  await expect(page.locator('#fin-chart .fin-dot')).toHaveCount(8);
  await expect(page.locator('#fin-chart .fin-bar-a')).toHaveCount(8);
  await expect(page.locator('#fin-chart')).not.toContainText('Showing the newest');
  // No bar or label runs outside the chart at eight months.
  const box = await page.locator('#fin-chart svg').boundingBox();
  for (const bar of await page.locator('#fin-chart .fin-bar-b').all()) {
    const b = await bar.boundingBox();
    expect(b.x).toBeGreaterThanOrEqual(box.x);
    expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width);
  }
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-financials-months.png`, fullPage: true });
  await page.click('[data-fin-chart="jobs"]');
  await expect(labels).toHaveText(['May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  // Jobs are whole numbers: with two as the busiest month the axis read 0, 1, 1, 2, 2.
  await expect(page.locator('#fin-chart svg text.fin-axis[text-anchor="end"]')).toHaveText(['0', '1', '2', '3', '4']);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-financials-months-jobs.png`, fullPage: true });
});

test('past twelve months the chart draws the newest twelve and says so', async ({ page }) => {
  const keys = ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
  const monthly = keys.map((month, i) => (i % 5 === 1 ? { month, ...ZERO_MONTH } : paidMonth(month, 20000 + i * 9000, 1 + (i % 3))));
  await openFinancials(page, { ...FINANCE, monthly });
  const labels = page.locator('#fin-chart svg text.fin-axis[text-anchor="middle"]');
  await expect(labels).toHaveText(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  await expect(page.locator('#fin-chart .fin-card-note')).toHaveText('Showing the newest 12 of 14 months.');
  // Twelve months still fit: the two bars of a month never overlap the next month's.
  const bars = await page.locator('#fin-chart .fin-bar-a').all();
  expect(bars.length).toBe(12);
  let lastRight = -Infinity;
  for (const bar of bars) {
    const b = await bar.boundingBox();
    expect(b.x).toBeGreaterThan(lastRight);
    lastRight = b.x + b.width;
  }
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-financials-twelve.png`, fullPage: true });
});

test('each section tab shows its own sections, with one period control', async ({ page }) => {
  await openFinancials(page);
  await expect(page.locator('[data-fin-period="year"]')).toHaveCount(1);
  await expect(page.locator('#fin-overview')).toBeVisible();
  await page.click('.fin-tabbar [data-fin-tab="ledger"]');
  await expect(page.locator('#fin-overview')).toBeHidden();
  await expect(page.locator('#an-ledger')).toBeVisible();
  await expect(page.locator('.fin-tabbar [data-fin-tab="ledger"]')).toHaveClass(/active/);
  // The period control keeps its own active state when the section changes.
  await expect(page.locator('[data-fin-period="year"]')).toHaveClass(/active/);
  await page.click('.fin-tabbar [data-fin-tab="more"]');
  await expect(page.locator('#fin-details')).toBeVisible();
  await expect(page.locator('#an-ledger')).toBeHidden();
  // A health line opens the tab that holds its rows.
  await page.click('.fin-tabbar [data-fin-tab="overview"]');
  await page.locator('#fin-health .fin-health-row', { hasText: 'Sales tax' }).click();
  await expect(page.locator('.fin-tabbar [data-fin-tab="tax"]')).toHaveClass(/active/);
});

// Held-Pay Floor (2026-12-19): Easer pay kept in Stripe. Every amount is the
// sum of rows the server sends, and opens them. The reserve counts manual
// payouts in full and, for Stripe Connect, only what Stripe is short of.
const EASER_PAY = {
  connectEnabled: true, ok: true, errors: [],
  availableCents: 2000, pendingCents: 13004,
  floor: { currentCents: 2000, enabled: false, baseCents: 2000, maxCents: 500000, lastChangeAt: null, lastRows: [
    { at: '2026-11-13T14:30:00Z', status: 'baseline', statusLabel: 'Starting value', floorCents: 2000, owedCents: 0, error: null },
  ] },
  owed: { ok: true, keptBack: false, count: 2, owedCents: 45237, rows: [
    { bookingId: 'b-luis', ref: 'AAE-JMVJPSQXFJ', easerName: 'Luis', dueCents: 35237, settlesAt: '2026-11-11T00:00:00Z', reason: 'waiting_funds', reasonLabel: 'Waiting for Stripe funds', drawsOnAvailable: true },
    { bookingId: 'b-new', ref: 'AAE-NEW', easerName: 'Ana', dueCents: 10000, settlesAt: '2026-11-14T00:00:00Z', reason: 'in_hold_window', reasonLabel: 'Sends automatically', drawsOnAvailable: false },
  ] },
  shortfallCents: 33237,
  topups: { enabled: false, count: 0, open: [] },
  nextRunAt: '2026-11-13T15:30:00Z',
};
const PAYOUTS = { easers: [], totals: { total_pending: 55237, total_pending_manual: 10000, total_payable: 10000, total_connect_pending: 45237, total_on_hold: 0, total_paid: 0, jobs: 0 } };

test('Easer pay kept in Stripe: each amount opens its rows, and the reserve counts the shortfall', async ({ page }) => {
  await openFinancials(page, FINANCE, { '/api/owner/easer-pay-in-stripe': EASER_PAY, '/api/owner/payouts': PAYOUTS });
  const card = page.locator('#fin-easer-pay-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Available in Stripe$20.00');
  // Floor off: the pay is owed, not kept back (owed.keptBack is false).
  await expect(card).toContainText('Easer pay owed$452.372 payouts');
  await expect(card).not.toContainText('Kept back for Easers');
  await expect(card).toContainText('Short by$332.371 payout counted');
  await expect(card).toContainText('Minimum balance$20.00Off: not changed by us');
  await card.locator('[data-easer-pay-open="owed"]').click();
  const rows = page.locator('#fin-easer-pay-rows tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('AAE-JMVJPSQXFJ');
  await expect(rows.first()).toContainText('Waiting for Stripe funds');
  await card.locator('[data-easer-pay-open="short"]').click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('$352.37');
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/easer-pay-kept.png` });
  // Manual $100.00 in full plus the $332.37 Stripe is short; not all $552.37 owed.
  await expect(page.locator('#reserve-payouts')).toHaveText('$432.37');
  await expect(page.locator('#reserve-payouts-sub')).toHaveText('Manual $100.00 · Stripe short $332.37');
});

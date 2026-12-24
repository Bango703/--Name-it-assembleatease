// The Financials overview of the owner console (owner, 2026-11-13). In a real
// browser with fixed data:
//   - the six cards show the server's totals and shares;
//   - the chart draws one group per month, the breakdown lists its four parts,
//     the Easer table and recent transactions come from the server rows;
//   - each section tab shows its own sections, and one period control exists;
//   - health lines open the tab that holds their rows.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import {
  buildEaserEarnings, buildMonthlySeries, buildPlatformGrossBridge, buildRevenueBreakdown,
  grossMarginTarget, grossMarginVerdict, summarizeFinanceMoney, summarizeLaborCosting,
} from '../../api/owner/financial-dashboard.js';
import { financeChartFixtureRows } from '../../scripts/lib/finance-chart-fixtures.mjs';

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
  await expect(page.locator('#fin-kpi-margin')).toHaveText('After fees \u00b7 23.8% of sales before tax');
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
  const withYear = ["May '26", "Jun '26", "Jul '26", "Aug '26", "Sep '26", "Oct '26", "Nov '26", "Dec '26"];
  await expect(labels).toHaveText(withYear);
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
  await expect(labels).toHaveText(withYear);
  // Jobs are whole numbers on a whole step: with two as the busiest month the
  // axis once read 0, 1, 1, 2, 2; it reads 0, 1, 2.
  await expect(page.locator('#fin-chart svg text.fin-axis[text-anchor="end"]')).toHaveText(['0', '1', '2']);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-financials-months-jobs.png`, fullPage: true });
});

test('past twelve months the chart draws the newest twelve and says so', async ({ page }) => {
  const keys = ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
  const monthly = keys.map((month, i) => (i % 5 === 1 ? { month, ...ZERO_MONTH } : paidMonth(month, 20000 + i * 9000, 1 + (i % 3))));
  await openFinancials(page, { ...FINANCE, monthly });
  const labels = page.locator('#fin-chart svg text.fin-axis[text-anchor="middle"]');
  // Past eight months the year sits on the first month and on each January.
  await expect(labels).toHaveText(["Jan '26", 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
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

// FIN-CHART-TRUTH (2026-12-23). The 13 real jobs of 2026, rebuilt from rows
// by the server's own builders (scripts/lib/finance-chart-fixtures.mjs): the
// page shows a reimbursed job cost apart from Easer earnings, marks estimated
// fees, puts the axis on round steps, dates the months with a year, and shows
// commission, platform fee and platform gross tied to the cent.
const FIN_SHOT = process.env.FIN_CHART_SHOT || '';
function truthFinance() {
  const rows = financeChartFixtureRows();
  const money = summarizeFinanceMoney(rows);
  const labor = summarizeLaborCosting(rows, new Set(['owner']));
  const grossMarginPct = money.platformGrossProfit / money.salesBeforeTax;
  const target = grossMarginTarget();
  const labour = {
    ownerEaserEarnings: labor.ownerEaserEarnings, ownerEaserJobs: labor.ownerEaserJobs,
    externalEaserEarnings: labor.externalEaserEarnings, ownerEaserClassificationAvailable: true,
  };
  const reserve = Math.round(money.customerRevenue * 0.05);
  return {
    ...FINANCE,
    labels: { processingFees: 'actual_and_estimated' },
    summary: {
      ...money, ...labour, grossMarginPct, completedJobs: 13, averageJobValue: Math.round(money.customerRevenue / 13),
      grossProfitPerJob: Math.round(money.platformGrossProfit / 13), reworkRefundReserve: reserve, operatingExpenses: 0,
      tipProcessingFees: 0, estimatedNetOperatingProfit: money.platformGrossProfit - reserve,
    },
    executiveOverview: {
      ...FINANCE.executiveOverview, ...labour, platformGrossProfit: money.platformGrossProfit, totalCustomerRevenue: money.customerRevenue,
      grossMarginPct, completedJobs: 13, platformGrossProfitPerCompletedJob: Math.round(money.platformGrossProfit / 13),
      estimatedNetOperatingProfit: money.platformGrossProfit - reserve,
    },
    monthly: buildMonthlySeries(rows, { throughMonth: '2026-12' }),
    breakdown: buildRevenueBreakdown({ ...money, processingFeesEstimated: !money.processingFeesAllActual }),
    easerEarnings: buildEaserEarnings(rows),
    platformGrossBridge: buildPlatformGrossBridge(money),
    grossMarginTarget: { ...target, verdict: grossMarginVerdict(grossMarginPct, money.salesBeforeTax, target) },
    tips: { available: true, count: 1, customerPaidCents: 1000, paidToEasersCents: 1000, platformFeeCents: 0 },
    // The reimbursed job as the API sends it on the Ledger tab.
    ledger: [
      ...FINANCE.ledger,
      { bookingId: 'b-6', eventType: 'completed_job', status: 'completed', eventAt: '2026-10-04T18:00:00Z', ref: 'AAE-EYXG5NSDUN', service: 'Furniture Assembly',
        customerName: 'Customer 7', easerName: 'Phil Hawkins', customerRevenue: 37779, salesTax: 2879, processingFee: 1126, easerPayout: 27430, reimbursedJobCosts: 3000,
        platformGrossProfit: 6344, payoutStatus: 'paid', dataSource: 'ledger' },
    ],
  };
}

test('the charts say what each figure is: reimbursed costs apart, estimates marked, round axis, months with a year', async ({ page }) => {
  await openFinancials(page, truthFinance());
  // Easer earnings exclude the $30.00 reimbursed job cost; platform gross is unchanged.
  await expect(page.locator('#an-easer-payouts')).toHaveText('$3,396.72');
  await expect(page.locator('#fin-total-platform-gross')).toHaveText('$1,131.06');
  await expect(page.locator('#an-gross')).toHaveText('$5,096.37');
  await expect(page.locator('#fin-kpi-margin')).toHaveText('After fees \u00b7 24.0% of sales before tax');
  await expect(page.locator('#fin-kpi-revenue-sub')).toHaveText('Incl. tax, after refunds');
  await expect(page.locator('#fin-kpi-fee-share')).toHaveText('2.9% of payments (incl. estimate)');
  // The donut: five parts, reimbursed job costs among them, shares that add up.
  const parts = page.locator('#fin-breakdown .fin-parts li');
  await expect(parts).toHaveCount(5);
  await expect(parts.nth(0)).toContainText('Easer earnings$3,396.7266.7%');
  await expect(parts.nth(1)).toContainText('Reimbursed job costs$30.000.6%');
  await expect(parts.nth(2)).toContainText('Platform gross (after fees)$1,131.0622.2%');
  await expect(parts.nth(4)).toContainText('Processing fees (incl. estimate)$150.182.9%');
  const shares = await page.locator('#fin-breakdown .fin-parts em').allTextContents();
  expect(shares.reduce((t, v) => t + Math.round(parseFloat(v) * 10), 0)).toBe(1000);
  await expect(page.locator('#fin-breakdown .fin-donut-total')).toHaveText('$5,096');
  // Under the donut: the fee tied to platform gross as an itemized statement,
  // one row per line, the platform fee and platform gross ruled and emphasized.
  const bridge = page.locator('#fin-breakdown-notes .fin-bridge .c-st-row');
  await expect(bridge).toHaveText([
    'Commission (29.9% of sales before tax)$1,408.74',
    'Easer bonuses\u2212$97.50',
    'Reimbursed job costs\u2212$30.00',
    'Platform fee$1,281.24',
    'Processing fees (incl. estimate)\u2212$150.18',
    'Platform gross (after fees)$1,131.06',
  ]);
  await expect(page.locator('#fin-breakdown-notes .fin-bridge .c-st-sub')).toHaveText('Platform fee$1,281.24');
  await expect(page.locator('#fin-breakdown-notes .fin-bridge .c-st-total')).toHaveText('Platform gross (after fees)$1,131.06');
  // Amounts share one right edge, in tabular figures.
  const amountEdges = await bridge.evaluateAll(rows => rows.map(r => {
    const amount = r.lastElementChild;
    return { right: Math.round(amount.getBoundingClientRect().right), nums: getComputedStyle(amount).fontVariantNumeric };
  }));
  expect(new Set(amountEdges.map(a => a.right)).size).toBe(1);
  expect(amountEdges.every(a => a.nums.includes('tabular-nums'))).toBe(true);
  // Then the owner's own pay and tips, as small notes.
  const notes = page.locator('#fin-breakdown-notes .fin-card-note');
  await expect(notes).toHaveText([
    'Owner-Easer labor: $582.17 of Easer earnings, on 5 of 13 jobs.',
    'Excludes $10.00 in tips passed to Easers.',
  ]);
  // The margin tile: on sales before tax, judged by the server against 25%.
  await expect(page.locator('#an-gross-margin')).toHaveText('24.0%');
  await expect(page.locator('#an-gross-margin')).toHaveClass(/fin-tone-warn/);
  await expect(page.locator('#an-gross-margin-sub')).toHaveText('of sales before tax \u00b7 target 25%');
  // A round axis and a year on the months.
  await expect(page.locator('#fin-chart svg text.fin-axis[text-anchor="end"]')).toHaveText(['$0', '$500', '$1,000', '$1,500', '$2,000']);
  const labels = page.locator('#fin-chart svg text.fin-axis[text-anchor="middle"]');
  await expect(labels).toHaveText(["May '26", "Jun '26", "Jul '26", "Aug '26", "Sep '26", "Oct '26", "Nov '26", "Dec '26"]);
  await expect(page.locator('#fin-chart .fin-legend')).toHaveText(/Customer payments \(incl\. tax\)Easer earningsPlatform gross \(after fees\)/);
  // Each point names its month and value; October's Easer earnings exclude the reimbursement.
  await expect(page.locator('#fin-chart .fin-dot title').nth(5)).toHaveText('October 2026: platform gross (after fees) $372.81');
  await expect(page.locator('#fin-chart .fin-bar-b title').nth(5)).toContainText('Easer earnings $1,052.10, reimbursed job costs $30.00');
  // One color per series: Easer earnings are the same sky blue in both cards.
  const colors = await page.evaluate(() => {
    const css = el => getComputedStyle(el);
    const seg = [...document.querySelectorAll('#fin-breakdown .fin-donut-seg')][0];
    return {
      easerBar: css(document.querySelector('#fin-chart .fin-bar-b')).fill,
      paymentsBar: css(document.querySelector('#fin-chart .fin-bar-a')).fill,
      easerSegment: css(seg).stroke,
    };
  });
  expect(colors.easerBar).toBe('rgb(0, 191, 255)');
  expect(colors.easerSegment).toBe(colors.easerBar);
  expect(colors.paymentsBar).not.toBe(colors.easerBar);
  // The Easer table: Phil's earnings leave out the $30.00 he was repaid.
  await expect(page.locator('#fin-easers tbody tr', { hasText: 'Phil Hawkins' })).toContainText('$1,039.15');
  await expect(page.locator('#fin-easers-reimbursed')).toHaveText('Reimbursed job costs, paid to Easers and not in these columns: Phil Hawkins $30.00.');
  if (FIN_SHOT) await page.screenshot({ path: FIN_SHOT, fullPage: true });
  // The Ledger tab says how much of an Easer's pay was a reimbursed job cost.
  await page.click('.fin-tabbar [data-fin-tab="ledger"]');
  await expect(page.locator('#an-ledger-body tr', { hasText: 'AAE-EYXG5NSDUN' })).toContainText('-$274.30Incl. $30.00 reimbursed job costs');
  // The income statement on More: commission and platform fee as subtotals,
  // the bonus and the reimbursement between them.
  await page.click('.fin-tabbar [data-fin-tab="more"]');
  const statement = page.locator('#fin-formula .c-st-col').first();
  await expect(statement).toContainText("Easers' split\u2212$3,299.22");
  await expect(statement).toContainText('Easer bonuses\u2212$97.50');
  await expect(statement).toContainText('Reimbursed job costs\u2212$30.00');
  await expect(statement).toContainText('Processing fees (incl. estimate)\u2212$150.18');
  await expect(statement.locator('.c-st-sub')).toHaveText(['Commission (29.9% of sales before tax)$1,408.74', 'Platform fee$1,281.24']);
  await expect(statement.locator('.c-st-total')).toHaveText('Platform gross (after fees)$1,131.06');
  // A subtotal is ruled above, so it does not read as one more line item.
  const subRule = await statement.locator('.c-st-sub').first().evaluate(el => getComputedStyle(el).borderTopWidth);
  expect(subRule).toBe('1px');
  if (FIN_SHOT) await page.screenshot({ path: FIN_SHOT.replace(/\.png$/, '-more.png'), fullPage: true });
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

// The Expenses tab shows the saved expenses when it opens (2026-12-23: since
// the tracker shipped nothing loaded the list, and the tab said "Loading
// expenses..." until an expense was saved or removed).
test('the Expenses tab loads the saved expenses when it opens', async ({ page }) => {
  let expenseReads = 0;
  const EXPENSES = { expenses: [
    { id: 'x1', title: 'Business mailbox', vendor: 'Mail service', amount_cents: 798, due_date: '2026-11-20', status: 'upcoming', category: 'software', recurrence: 'monthly', created_at: '2026-11-01T12:00:00Z' },
    { id: 'x2', title: 'Domain renewal', amount_cents: 2000, due_date: '2026-11-02', payment_date: '2026-11-02', status: 'paid', category: 'software', created_at: '2026-11-01T12:00:00Z' },
  ] };
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/owner/expenses') expenseReads += 1; });
  await openFinancials(page, FINANCE, { '/api/owner/expenses': EXPENSES });
  await page.click('.fin-tabbar [data-fin-tab="expenses"]');
  const list = page.locator('#expense-list');
  await expect(list).toBeVisible();
  await expect(list).not.toContainText('Loading expenses');
  await expect(list).toContainText('Business mailbox');
  await expect(list).toContainText('Domain renewal');
  await expect(list.locator('[data-expense-action="paid"][data-expense-id="x1"]')).toBeVisible();
  await expect(page.locator('#expense-summary-cards')).toContainText('$7.98');
  expect(expenseReads).toBeGreaterThan(0);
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

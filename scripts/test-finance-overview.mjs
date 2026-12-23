#!/usr/bin/env node
// Financials overview (owner console, 2026-11-13). The chart, the revenue
// breakdown and the Easer table are built on the server from the same rows as
// the totals: the months add up to the totals, the four parts add up to
// customer payments, the Easers add up to Easer earnings. The page draws them
// and never sums money itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildMonthlySeries, buildRevenueBreakdown, buildEaserEarnings } from '../api/owner/financial-dashboard.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const rows = [
  // Completed late on Oct 31 in Austin: 03:00 UTC on Nov 1 is October locally.
  { status: 'completed', eventAt: '2026-11-01T03:00:00Z', netCharged: 21650, taxCollected: 1650, stripeFee: 658, paidOut: true, payoutAmount: 14000, assemblerId: 'e1', assemblerName: 'Alex' },
  { status: 'completed', eventAt: '2026-11-05T18:00:00Z', netCharged: 54125, taxCollected: 4125, stripeFee: 1600, paidOut: false, owed: 35000, assemblerId: 'e2', assemblerName: 'Sam' },
  { status: 'completed', date: '2026-11-20', netCharged: 10825, taxCollected: 825, stripeFee: 344, paidOut: false, owed: 7000, assemblerId: 'e1', assemblerName: 'Alex' },
  { status: 'cancelled', eventAt: '2026-09-10T15:00:00Z', netCharged: 2500, taxCollected: 0, stripeFee: 103, paidOut: true, payoutAmount: 1000, assemblerId: 'e2', assemblerName: 'Sam' },
  { status: 'completed', netCharged: 5000, taxCollected: 380, stripeFee: 175, paidOut: false, owed: 0 },
];
const sum = (list, f) => list.reduce((t, r) => t + f(r), 0);
const easer = r => (r.paidOut ? Number(r.payoutAmount || 0) : Number(r.owed || 0));
const totals = {
  customerRevenue: sum(rows, r => r.netCharged),
  salesTaxCollected: sum(rows, r => r.taxCollected),
  processingFees: sum(rows, r => r.stripeFee),
  easerPayouts: sum(rows, easer),
};
totals.platformGrossProfit = totals.customerRevenue - totals.salesTaxCollected - totals.processingFees - totals.easerPayouts;

// Months: Central-time months, an undated bucket last, and every total adds up.
const monthly = buildMonthlySeries(rows);
assert.deepEqual(monthly.map(m => m.month), ['2026-09', '2026-10', '2026-11', null]);
assert.equal(monthly.find(m => m.month === '2026-10').customerRevenue, 21650, 'a late-evening Oct 31 job is October in Austin');
assert.equal(monthly.find(m => m.month === '2026-11').completedJobs, 2);
assert.equal(sum(monthly, m => m.customerRevenue), totals.customerRevenue);
assert.equal(sum(monthly, m => m.salesTax), totals.salesTaxCollected);
assert.equal(sum(monthly, m => m.processingFees), totals.processingFees);
assert.equal(sum(monthly, m => m.easerEarnings), totals.easerPayouts);
assert.equal(sum(monthly, m => m.platformGross), totals.platformGrossProfit);

// A month with no payment is a month at zero, not a missing month. Owner,
// 2026-12-08, looking at a chart that read May, Jul, Aug, Sep, Oct, Nov: "we
// are in december now." The series runs from the first month with a row
// through the current month, and the months it adds change no total.
const gapRows = [
  { status: 'completed', date: '2026-05-14', netCharged: 15300, taxCollected: 1166, stripeFee: 474, paidOut: true, payoutAmount: 9894 },
  { status: 'completed', date: '2026-07-02', netCharged: 48400, taxCollected: 3689, stripeFee: 1434, paidOut: false, owed: 31663 },
  { status: 'completed', date: '2026-11-20', netCharged: 75266, taxCollected: 5736, stripeFee: 2213, paidOut: false, owed: 48671 },
];
const filled = buildMonthlySeries(gapRows, { throughMonth: '2026-12' });
assert.deepEqual(
  filled.map(m => m.month),
  ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
  'every month from the first payment through the current month, none left out',
);
for (const key of ['2026-06', '2026-08', '2026-09', '2026-10', '2026-12']) {
  assert.deepEqual(
    filled.find(m => m.month === key),
    { month: key, customerRevenue: 0, salesTax: 0, processingFees: 0, easerEarnings: 0, reimbursedJobCosts: 0, platformGross: 0, completedJobs: 0 },
    `${key} had no payment, so it is a month at zero`,
  );
}
assert.equal(sum(filled, m => m.customerRevenue), sum(gapRows, r => r.netCharged), 'the added months change no total');
assert.equal(sum(filled, m => m.easerEarnings), sum(gapRows, easer));
assert.equal(sum(filled, m => m.completedJobs), 3);
assert.deepEqual(
  buildMonthlySeries([{ status: 'completed', date: '2026-11-03', netCharged: 100 }], { throughMonth: '2027-02' }).map(m => m.month),
  ['2026-11', '2026-12', '2027-01', '2027-02'],
  'the months carry on across a year end',
);
assert.equal(buildMonthlySeries(gapRows, { throughMonth: '2026-06' }).at(-1).month, '2026-11', 'an earlier end never drops a month that has a payment');
assert.deepEqual(buildMonthlySeries(gapRows).map(m => m.month), ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'], 'gaps are filled without an end month too');
assert.deepEqual(buildMonthlySeries([], { throughMonth: '2026-12' }), [], 'no payments at all: no month is invented');
assert.deepEqual(buildMonthlySeries([{ netCharged: 500 }], { throughMonth: '2026-12' }).map(m => m.month), [null], 'undated rows alone invent no month');
assert.deepEqual(buildMonthlySeries(gapRows, { throughMonth: 'December' }).at(-1).month, '2026-11', 'a malformed end month is ignored');

// Breakdown: four parts that add up to customer payments (a fifth, reimbursed
// job costs, only when there are any: scripts/test-finance-chart-truth.mjs).
const breakdown = buildRevenueBreakdown(totals);
assert.equal(breakdown.totalCents, totals.customerRevenue);
assert.equal(sum(breakdown.parts, p => p.cents), totals.customerRevenue);
assert.ok(Math.abs(sum(breakdown.parts, p => p.share) - 1) < 1e-9);
assert.deepEqual(buildRevenueBreakdown({}).parts.map(p => p.share), [0, 0, 0, 0], 'no revenue, no shares');

// Easers: earned = paid + owed, and all Easers add up to Easer earnings.
const easers = buildEaserEarnings(rows);
assert.deepEqual(easers.map(e => e.name), ['Sam', 'Alex']);
const alex = easers.find(e => e.name === 'Alex');
assert.deepEqual([alex.jobs, alex.earnedCents, alex.paidCents, alex.owedCents], [2, 21000, 14000, 7000]);
easers.forEach(e => assert.equal(e.earnedCents, e.paidCents + e.owedCents));
assert.equal(sum(easers, e => e.earnedCents), totals.easerPayouts);

// The response carries them, and the page draws them without summing money.
const api = read('api/owner/financial-dashboard.js');
assert.match(api, /    monthly,\n    breakdown,\n    easerEarnings,\n/);
const page = read('owner/index.html');
const overview = page.slice(page.indexOf('function renderFinanceOverview(d)'), page.indexOf('// end renderFinanceOverview'));
assert.ok(overview.length > 200, 'one overview renderer');
assert.doesNotMatch(overview, /\.reduce\(/, 'the overview never adds money up itself');
// The endpoint ends the series at the current Central-time month, and the chart
// draws what it is sent: up to twelve months, and it says when older ones are
// left off. It never drops a month for having no money in it.
assert.match(api, /buildMonthlySeries\(financeRows, \{\s*throughMonth: chicagoTodayIso\(range\.to \? new Date\(range\.to\) : new Date\(\)\)\.slice\(0, 7\),\s*\}\)/);
const chart = page.slice(page.indexOf('function renderFinanceChart(d)'), page.indexOf('function renderFinanceBreakdown(d)'));
assert.ok(chart.length > 500, 'one chart renderer');
assert.match(chart, /var FIN_CHART_MONTHS = 12;/);
assert.match(chart, /var months = dated\.slice\(-FIN_CHART_MONTHS\);/);
assert.match(chart, /dated\.length > months\.length \? '<div class="fin-card-note">Showing the newest '/);
assert.doesNotMatch(chart, /filter\(function\(m\) \{ return m\.(customerRevenue|completedJobs|platformGross)/, 'the chart never hides a month by its amount');

// One place for per-service jobs and revenue (owner, 2026-11-27: "are these all just
// duplicates?"). Service Profitability has Jobs and Revenue from the server; the
// More tab used to recount both in the browser as two bar charts.
assert.ok(page.includes('id="an-service-profit-body"'), 'Service Profitability stays');
assert.doesNotMatch(page, /id="an-services"|id="an-rev-service"|Top Services by Volume|Revenue by Service/, 'no second copy of jobs or revenue per service');
const breakdowns = page.slice(page.indexOf('function renderFinancialBreakdowns(d)'), page.indexOf('async function loadPayoutLedger()'));
assert.ok(breakdowns.length > 100);
assert.doesNotMatch(breakdowns, /customerRevenue/, 'the page does not total revenue per service itself');
// The payout ledger is all time while the period buttons sit above it; it says so.
assert.match(page, /Easer Payout Ledger <span class="fin-card-note">All time, apart from the period above<\/span>/);

console.log('PASS finance overview: months, breakdown and Easer table add up to the totals; built on the server, drawn by the page.');

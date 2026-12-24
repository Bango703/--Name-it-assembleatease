#!/usr/bin/env node
// Financials charts tell the truth (FIN-CHART-TRUTH, 2026-12-23).
//
// A read-only pass over the 13 real completed jobs found the Financials panel
// arithmetically right but mislabelled: a $30.00 reimbursed job cost counted as
// Easer earnings, margins on a tax-inclusive base, a margin tile that turned
// green only at 30% (unreachable after card fees), no platform fee in
// aggregate, and estimated processing fees shown as fact. This test rebuilds
// those totals from rows and holds every one of them shut:
//   - Easer earnings exclude reimbursed job costs, which are their own part;
//   - the breakdown's parts add up to customer payments and its shown shares
//     to 100.0%;
//   - platform gross is unchanged by the relabelling;
//   - margin is on sales before tax, judged against a target the server
//     derives from getPlatformFeePct and that an ordinary month can reach;
//   - commission - bonuses - reimbursed job costs = platform fee, the same
//     figure the booking panel calls Platform Fee, and platform fee -
//     processing fees = platform gross, to the cent and checked row by row;
//   - an empty period claims no estimate;
//   - the finance row carries the gift card and the bonus from the booking.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildEaserEarnings,
  buildMonthlySeries,
  buildPlatformGrossBridge,
  buildRevenueBreakdown,
  grossMarginTarget,
  grossMarginVerdict,
  shareTenthsByLargestRemainder,
  summarizeFinanceMoney,
  summarizeLaborCosting,
} from '../api/owner/financial-dashboard.js';
import { loadLedgerFirstFinanceRows } from '../api/owner/_finance-ledger.js';
import { getPlatformFeePct, SALES_TAX_RATE, computeBookingFinancialSummary, estimateStripeFeeCents } from '../api/_source-of-truth.js';
import { financeChartFixtureRows, BONUS_REF, ESTIMATED_REF, REIMBURSED_REF } from './lib/finance-chart-fixtures.mjs';

process.env.EASER_MEMBERSHIP_ENABLED = 'false';
const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const sum = (list, f) => list.reduce((t, r) => t + Number(f(r) || 0), 0);

// ── The 13 jobs, as finance rows (scripts/lib/finance-chart-fixtures.mjs) ────
const rows = financeChartFixtureRows();
assert.equal(rows.length, 13);
assert.equal(rows.find(r => r.ref === ESTIMATED_REF).stripeFee, estimateStripeFeeCents(11000), 'the estimate is the canonical 2.9% + $0.30');

// ── Totals ────────────────────────────────────────────────────────────────────
const money = summarizeFinanceMoney(rows);
assert.equal(money.customerRevenue, 509637, 'customer payments $5,096.37');
assert.equal(money.salesTaxCollected, 38841, 'sales tax $388.41');
assert.equal(money.salesBeforeTax, 470796, 'sales before tax $4,707.96');
assert.equal(money.processingFees, 15018, 'processing fees $150.18');
assert.equal(money.processingFeesAllActual, false, 'one fee is an estimate');
assert.equal(money.easerSplit, 329922, "the Easers' split $3,299.22");
assert.equal(money.easerBonuses, 9750, 'owner bonus $97.50');
assert.equal(money.reimbursedJobCosts, 3000, 'reimbursed job cost $30.00');
assert.equal(money.easerPayouts, 339672, 'Easer earnings $3,396.72: the split plus the bonus, never the reimbursement');
assert.equal(money.commission, 140874, "commission $1,408.74: sales before tax less the Easers' split");
assert.equal(money.platformFee, 128124, 'platform fee $1,281.24: commission less the bonus and the reimbursed job cost');
assert.equal(money.platformGrossProfit, 113106, 'platform gross $1,131.06');

// Platform gross is the same number it always was: payments less tax, fees and
// everything paid to Easers. The reimbursement is a cost, subtracted once.
const paidToEasers = sum(rows, r => (r.paidOut ? r.payoutAmount : r.owed));
assert.equal(paidToEasers, 342672, 'what the old donut called Easer earnings ($3,426.72)');
assert.equal(money.platformGrossProfit, money.customerRevenue - money.salesTaxCollected - money.processingFees - paidToEasers);

// ── Breakdown: parts add up, shown shares add up ─────────────────────────────
const breakdown = buildRevenueBreakdown({ ...money, processingFeesEstimated: !money.processingFeesAllActual });
assert.deepEqual(breakdown.parts.map(p => p.key), ['easerEarnings', 'reimbursedJobCosts', 'platformGross', 'salesTax', 'processingFees']);
assert.deepEqual(breakdown.parts.map(p => p.cents), [339672, 3000, 113106, 38841, 15018]);
assert.equal(breakdown.totalCents, 509637);
assert.equal(sum(breakdown.parts, p => p.cents), breakdown.totalCents, 'the parts add up to the donut total');
assert.equal(breakdown.parts.find(p => p.key === 'reimbursedJobCosts').label, 'Reimbursed job costs');
assert.equal(breakdown.parts.find(p => p.key === 'platformGross').label, 'Platform gross (after fees)');
assert.equal(breakdown.parts.find(p => p.key === 'processingFees').label, 'Processing fees (incl. estimate)');
assert.deepEqual(breakdown.parts.map(p => p.shareTenths), [667, 6, 222, 76, 29], '66.7% + 0.6% + 22.2% + 7.6% + 2.9%');
assert.equal(sum(breakdown.parts, p => p.shareTenths), 1000, 'shown shares add up to 100.0%');
const noReimbursement = buildRevenueBreakdown({ customerRevenue: 10000, salesTaxCollected: 762, processingFees: 320, easerPayouts: 6466, platformGrossProfit: 2452 });
assert.deepEqual(noReimbursement.parts.map(p => p.key), ['easerEarnings', 'platformGross', 'salesTax', 'processingFees'], 'no reimbursement, no part');
assert.equal(noReimbursement.parts.at(-1).label, 'Processing fees', 'actual fees carry no estimate marker');
// The four parts the old donut showed rounded to 67.2 + 22.2 + 7.6 + 2.9 = 99.9%.
const oldParts = [342672, 113106, 38841, 15018];
assert.equal(sum(oldParts, v => Math.round(v * 1000 / 509637)), 999, 'rounding each share on its own showed 99.9%');
assert.deepEqual(shareTenthsByLargestRemainder(oldParts, 509637), [672, 222, 76, 30], 'largest remainder shows 100.0%');
assert.deepEqual(shareTenthsByLargestRemainder([100, -20, 20], 100), [1000, -200, 200], 'a negative part is rounded on its own');
assert.deepEqual(shareTenthsByLargestRemainder([1, 2], 0), [0, 0], 'no payments, no shares');

// ── Commission to platform fee to platform gross, to the cent ───────────────
const bridge = buildPlatformGrossBridge(money);
assert.equal(bridge.commissionCents, 140874);
assert.equal(bridge.salesBeforeTaxCents - bridge.easerSplitCents, bridge.commissionCents, "commission = sales before tax - the Easers' split");
assert.equal(bridge.commissionCents - bridge.easerBonusCents - bridge.reimbursedJobCostsCents, bridge.platformFeeCents, 'commission - bonuses - reimbursed job costs = platform fee');
assert.equal(bridge.platformFeeCents, 128124);
assert.equal(bridge.platformFeeCents - bridge.processingFeesCents, bridge.platformGrossCents, 'platform fee - processing fees = platform gross');
assert.equal(bridge.platformGrossCents, 113106);
assert.equal(bridge.ties, true);
assert.equal(money.platformGrossFromRows, 113106, 'row by row, from what each row paid its Easer in total');
assert.equal(buildPlatformGrossBridge({ ...money, platformGrossFromRows: money.platformGrossFromRows - 1 }).ties, false, 'a cent off row by row and the bridge says it does not tie');
assert.equal(buildPlatformGrossBridge({ ...money, platformFee: money.platformFee + 1 }).ties, false, 'a platform fee that does not follow from commission does not tie');
assert.equal((bridge.commissionShareOfSales * 100).toFixed(1), '29.9', 'commission is 29.9% of sales before tax (a $5.65 goodwill discount came out of it)');
assert.equal((bridge.platformFeeShareOfSales * 100).toFixed(1), '27.2');
assert.equal(bridge.processingFeesEstimated, true);
// "Platform fee" is one figure across the owner console: the booking panel and
// Partners show computeBookingFinancialSummary().platformFeeCents, which is
// after the bonus and the reimbursed job cost. On the bonus job it is -$0.90.
const bonusRow = rows.find(r => r.ref === BONUS_REF);
const bonusPanel = computeBookingFinancialSummary({
  amountChargedCents: bonusRow.netCharged, taxAmountCents: bonusRow.taxCollected, stripeFeeCents: bonusRow.stripeFee,
  assemblerDueCents: 22540, easerBonusCents: bonusRow.easerBonusCents,
});
assert.equal(bonusPanel.platformFeeCents, -90);
assert.equal(summarizeFinanceMoney([bonusRow]).platformFee, bonusPanel.platformFeeCents, 'the Financials platform fee is the booking panel platform fee');
const reimbursedRow = rows.find(r => r.ref === REIMBURSED_REF);
const reimbursedPanel = computeBookingFinancialSummary({
  amountChargedCents: reimbursedRow.netCharged, taxAmountCents: reimbursedRow.taxCollected, stripeFeeCents: reimbursedRow.stripeFee,
  assemblerDueCents: 24430, payoutAmountCents: reimbursedRow.payoutAmount, easerReimbursementCents: reimbursedRow.reimbursementCents,
});
assert.equal(summarizeFinanceMoney([reimbursedRow]).platformFee, reimbursedPanel.platformFeeCents, 'and on the reimbursed job');

// ── An empty period: no fees, so no estimate ─────────────────────────────────
const empty = summarizeFinanceMoney([]);
assert.equal(empty.processingFeesEstimated, false, 'no rows, nothing estimated');
assert.equal(empty.processingFeesAllActual, true);
assert.equal(buildPlatformGrossBridge(empty).processingFeesEstimated, false);
assert.equal(buildPlatformGrossBridge(empty).ties, true);
assert.equal(buildRevenueBreakdown({ ...empty, processingFeesEstimated: empty.processingFeesEstimated }).parts.at(-1).label, 'Processing fees');

// ── Margin on sales before tax, judged against a reachable target ────────────
const grossMarginPct = money.platformGrossProfit / money.salesBeforeTax;
assert.equal((grossMarginPct * 100).toFixed(1), '24.0', 'margin on sales before tax');
assert.equal((money.platformGrossProfit / money.customerRevenue * 100).toFixed(1), '22.2', 'the tax-inclusive base it replaced');
const target = grossMarginTarget();
assert.equal(target.basis, 'sales_before_tax');
assert.equal(target.platformFeePct, getPlatformFeePct(false) / 100, 'derived from the platform fee');
// The card rate is read off the canonical estimator, never a second constant.
const estimatorRate = (estimateStripeFeeCents(2_000_000) - estimateStripeFeeCents(1_000_000)) / 1_000_000;
assert.equal(target.ceilingPct, Math.round((getPlatformFeePct(false) / 100 - estimatorRate * (1 + SALES_TAX_RATE)) * 10000) / 10000, 'fee less card processing on the tax-inclusive charge');
assert.equal(target.targetPct, 0.25);
assert.ok(target.targetPct < target.ceilingPct, 'the target sits under the most a job can keep');
assert.equal(grossMarginTarget({ feePct: 25 }).targetPct, 0.20, 'a different fee moves the target with it');
assert.notEqual(target.targetPct, 0.30, 'the old unreachable 30% line is gone');
// Reachable: an ordinary job of any size, at the standard fee with real card
// fees and no bonus, keeps at least the target.
for (const pretax of [5000, 12400, 36215, 120000]) {
  const tax = Math.round(pretax * SALES_TAX_RATE);
  const split = Math.round(pretax * (1 - getPlatformFeePct(false) / 100));
  const job = summarizeFinanceMoney([{ status: 'completed', netCollected: pretax + tax, taxCollected: tax, stripeFee: estimateStripeFeeCents(pretax + tax), owed: split }]);
  const margin = job.platformGrossProfit / job.salesBeforeTax;
  assert.ok(margin >= target.targetPct, `a $${pretax / 100} job keeps ${(margin * 100).toFixed(2)}%, at or above the target`);
  assert.equal(grossMarginVerdict(margin, job.salesBeforeTax, target), 'on_target');
}
assert.equal(grossMarginVerdict(grossMarginPct, money.salesBeforeTax, target), 'below_target', 'the bonus and the reimbursement took this year under the target');
const withoutBonusOrReimbursement = (money.platformGrossProfit + money.easerBonuses + money.reimbursedJobCosts) / money.salesBeforeTax;
assert.equal(grossMarginVerdict(withoutBonusOrReimbursement, money.salesBeforeTax, target), 'on_target', 'the same year without them is on target');
assert.equal(grossMarginVerdict(-0.01, 1000, target), 'loss');
assert.equal(grossMarginVerdict(0, 0, target), 'no_sales');

// ── Months: October's Easer earnings exclude the reimbursement ───────────────
const monthly = buildMonthlySeries(rows, { throughMonth: '2026-12' });
const october = monthly.find(m => m.month === '2026-10');
assert.equal(october.customerRevenue, 162700, 'the busiest month, $1,627.00');
assert.equal(october.easerEarnings, 105210, 'October Easer earnings $1,052.10, not $1,082.10');
assert.equal(october.reimbursedJobCosts, 3000);
assert.equal(sum(monthly, m => m.easerEarnings), money.easerPayouts);
assert.equal(sum(monthly, m => m.reimbursedJobCosts), money.reimbursedJobCosts);
assert.equal(sum(monthly, m => m.platformGross), money.platformGrossProfit, 'monthly platform gross unchanged');
assert.deepEqual(monthly.find(m => m.month === '2026-06'),
  { month: '2026-06', customerRevenue: 0, salesTax: 0, processingFees: 0, easerEarnings: 0, reimbursedJobCosts: 0, platformGross: 0, completedJobs: 0 });

// ── Per Easer: earned excludes the reimbursement; all Easers add up ──────────
const easers = buildEaserEarnings(rows);
const phil = easers.find(e => e.easerId === 'phil');
assert.equal(phil.earnedCents, 24430 + 45010 + 34475, 'Phil earned his split; the $30.00 repaid a purchase');
assert.equal(phil.reimbursedCents, 3000);
assert.equal(phil.reimbursedOwedCents, 0, 'the reimbursed job was paid');
assert.equal(sum(easers, e => e.reimbursedCents), money.reimbursedJobCosts);
// A reimbursement still owed keeps the Easer at Owed even with no earnings owed.
const owedOnly = buildEaserEarnings([{ assemblerId: 'x', assemblerName: 'X', status: 'completed', paidOut: false, owed: 1500, payoutAmount: 0, reimbursementCents: 1500 }]);
assert.deepEqual([owedOnly[0].owedCents, owedOnly[0].reimbursedOwedCents], [0, 1500]);
easers.forEach(e => assert.equal(e.earnedCents, e.paidCents + e.owedCents));
assert.equal(sum(easers, e => e.earnedCents), money.easerPayouts);

// ── The owner's own pay inside Easer earnings ────────────────────────────────
const labor = summarizeLaborCosting(rows, new Set(['owner']));
assert.equal(labor.ownerEaserEarnings, 58217, 'the owner earned $582.17');
assert.equal(labor.ownerEaserJobs, 5, 'on 5 of the 13 jobs');
assert.equal(labor.externalEaserEarnings, money.easerPayouts - 58217);
assert.equal((labor.costedGrossMarginPct * 100).toFixed(1), '24.0', 'the labor-costed margin is on sales before tax too');

// ── Gift cards: the finance row carries what was collected ───────────────────
// A gift card is money collected when the card was sold (migration 127); the
// Financials panel never counts gift-card sales anywhere else, so customer
// payments count it on the booking, as tax and the Easer's split already do.
function mockSb({ bookings, ledger = [] }) {
  const build = name => {
    const filters = [];
    const b = {
      select: () => b,
      order: () => b,
      in(col, vals) { filters.push([col, vals]); return b; },
      then(resolve) {
        const src = name === 'bookings' ? bookings : name === 'payout_ledger' ? ledger : [];
        resolve({ data: src.filter(row => filters.every(([col, vals]) => vals.includes(row[col]))), error: null });
      },
    };
    return b;
  };
  return { from: build };
}
const NOW = '2026-12-10T18:00:00.000Z';
const booking = over => ({
  ref: over.id, source: 'online', status: 'completed', payment_status: 'captured', assembler_id: 'phil', assembler_name: 'Phil',
  payout_mode_snapshot: 'manual', payout_status: 'pending', completed_at: NOW, date: '2026-12-10', payout_review_status: 'not_required', ...over,
});
const ledgerFinance = await loadLedgerFirstFinanceRows(mockSb({ bookings: [
  // $120 job (pre-tax $110.85 + $9.15 tax), $20 of it paid by gift card.
  booking({ id: 'GIFT', amount_charged: 10000, total_price: 10000, gift_card_applied_cents: 2000, tax_amount: 915, stripe_fee: 320, assembler_due: 7760 }),
  // A bonus and a reimbursement ride on the booking columns.
  booking({ id: 'BONUS', amount_charged: 34856, total_price: 34856, tax_amount: 2656, stripe_fee: 1041, assembler_due: 22540, easer_bonus_cents: 9750, easer_reimbursement_cents: 3000 }),
  // A cancellation pays no bonus and no costs.
  booking({ id: 'CXL', status: 'cancelled', payment_status: 'cancellation_fee_captured', cancelled_at: NOW, cancellation_fee: 2500, cancellation_easer_due_cents: 1250, cancellation_easer_payout_status: 'pending', stripe_fee: 103, easer_bonus_cents: 9750 }),
] }), {});
const byRef = new Map(ledgerFinance.rows.map(r => [r.ref, r]));
assert.equal(byRef.get('GIFT').netCharged, 10000, 'the card paid $100.00');
assert.equal(byRef.get('GIFT').netCollected, 12000, 'the booking collected $120.00');
assert.equal(byRef.get('BONUS').easerBonusCents, 9750);
assert.equal(byRef.get('BONUS').reimbursementCents, 3000);
assert.equal(byRef.get('BONUS').owed, 22540 + 9750 + 3000, 'owed is easerPayoutDueCents');
assert.equal(byRef.get('CXL').easerBonusCents, 0, 'no bonus on a cancellation');
const giftMoney = summarizeFinanceMoney([byRef.get('GIFT')]);
assert.equal(giftMoney.customerRevenue, 12000, 'customer payments include the gift card');
assert.equal(giftMoney.salesBeforeTax, 12000 - 915);
assert.equal(giftMoney.platformGrossProfit, byRef.get('GIFT').platformRevenue, 'the dashboard and the canonical summary agree on a gift-card job');
const ledgerMoney = summarizeFinanceMoney(ledgerFinance.rows);
assert.equal(ledgerMoney.reimbursedJobCosts, 3000);
assert.equal(ledgerMoney.easerBonuses, 9750);
assert.equal(ledgerMoney.platformGrossProfit, sum(ledgerFinance.rows, r => r.platformRevenue), 'row platform gross and the total agree');

// ── The endpoint and the page use these, and the page decides nothing ───────
const api = read('api/owner/financial-dashboard.js');
assert.match(api, /const money = summarizeFinanceMoney\(financeRows\);/, 'the period totals come from the one summary');
assert.match(api, /const grossMarginPct = salesBeforeTax > 0 \? platformGrossProfit \/ salesBeforeTax : 0;/);
assert.match(api, /const netProfitPct = salesBeforeTax > 0 \? estimatedNetOperatingProfit \/ salesBeforeTax : 0;/);
assert.match(api, /grossMarginTarget: \{ \.\.\.marginTarget, verdict: grossMarginVerdictValue \}/);
assert.match(api, /platformGrossBridge,\n/);
assert.match(api, /const cardShare = estimatorCardRate\(\) \* \(1 \+ SALES_TAX_RATE\);/, 'the margin target reads the canonical card rate');
assert.doesNotMatch(api, /processingRate \* \(1 \+ SALES_TAX_RATE\)/);
assert.match(api, /processingFeesEstimated: money\.processingFeesEstimated,/, 'the breakdown marker follows the rows, not an empty-period default');
assert.equal((api.match(/row\.netCharged/g) || []).length, 1, 'every revenue sum reads what was collected (collectedCents is the one reader)');
const page = read('owner/index.html');
const summary = page.slice(page.indexOf('function renderFinancialSummary(d)'), page.indexOf('function setStatTone(valueId, tone)'));
assert.ok(summary.length > 1000);
assert.doesNotMatch(summary, /grossMarginPct[^;]*>=\s*0\.3/, 'no margin line hardcoded in the page');
assert.match(summary, /var marginTarget = d\.grossMarginTarget \|\| null;/);
assert.match(page, /<span class="fin-metric-sub" id="an-gross-margin-sub">of sales before tax<\/span>/);
assert.match(page, /<span class="kpi-label">Platform gross<\/span><span class="kpi-value" id="fin-total-platform-gross">&mdash;<\/span><span class="kpi-sub" id="fin-kpi-margin">After fees<\/span>/);
assert.match(page, /Reimbursed job costs, paid to Easers and not in these columns: /, 'the Easer table reports reimbursed job costs beside Earned, Paid and Owed');
const chart = page.slice(page.indexOf('function renderFinanceChart(d)'), page.indexOf('function renderFinanceBreakdown(d)'));
assert.match(chart, /Customer payments \(incl\. tax\)/);
assert.match(chart, /<circle class="fin-dot"[^']*'[^)]*\+ esc\(pt\.title\) \+ '<\/title><\/circle>'/, 'each dot has a tooltip');
assert.doesNotMatch(chart, /\.replace\(\/\\\.\\d\\d\$\/, ''\)/, 'no axis label is truncated');
const donut = page.slice(page.indexOf('function renderFinanceBreakdown(d)'), page.indexOf('// Health: each line is a figure the owner can open'));
assert.doesNotMatch(donut, /\.replace\(\/\\\.\\d\\d\$\/, ''\)/, 'the donut total is rounded, not truncated');
assert.match(donut, /Excludes ' \+ fmt\$\(tips\.paidToEasersCents\) \+ ' in tips passed to Easers\./);
// The bridge is an itemized statement, drawn only when the server says it ties.
const bridgeBlock = donut.slice(donut.indexOf('if (br && br.ties === true) {'), donut.indexOf('} else if (br && br.ties === false) {'));
assert.ok(bridgeBlock.length > 200, 'the bridge rows are drawn inside if (br && br.ties === true)');
assert.match(bridgeBlock, /finStRow\('Commission \(' \+ fmtPct\(br\.commissionShareOfSales\) \+ ' of sales before tax\)', fmtSigned\$\(br\.commissionCents\)\)/, 'the bridge starts from commission, not a second platform fee');
assert.match(bridgeBlock, /br\.easerBonusCents > 0 \? finStRow\('Easer bonuses', '-' \+ fmt\$\(br\.easerBonusCents\)\)/);
assert.match(bridgeBlock, /br\.reimbursedJobCostsCents > 0 \? finStRow\('Reimbursed job costs', '-' \+ fmt\$\(br\.reimbursedJobCostsCents\)\)/);
assert.match(bridgeBlock, /finStRow\('Platform fee', fmtSigned\$\(br\.platformFeeCents\), 'sub'\)/, 'the platform fee is the emphasized subtotal');
assert.match(bridgeBlock, /finStRow\('Platform fee \(' \+ fmtPct\(br\.platformFeeShareOfSales\) \+ ' of sales before tax\)', fmtSigned\$\(br\.platformFeeCents\)\)/);
assert.match(bridgeBlock, /finStRow\('Processing fees' \+ \(br\.processingFeesEstimated \? ' \(incl\. estimate\)' : ''\), '-' \+ fmt\$\(br\.processingFeesCents\)\)/);
assert.match(bridgeBlock, /finStRow\('Platform gross \(after fees\)', fmtSigned\$\(br\.platformGrossCents\), true\)/, 'platform gross is the emphasized total');
assert.match(donut, /notesEl\.innerHTML = bridge \+ notes\.map/, 'the statement sits above the muted notes');
// One row helper for every Financials statement (Articles 1-3).
assert.equal((page.match(/function finStRow\(label, value, total\)/g) || []).length, 1, 'one statement row helper');
const finStRowSrc = page.slice(page.indexOf('function finStRow(label, value, total)'), page.indexOf('// Health: each line is a figure the owner can open'));
assert.match(finStRowSrc, /raw\.replace\(\/\^-\/, '\\u2212'\)/, 'a leading minus is drawn as U+2212');
assert.match(finStRowSrc, /var negative = \/\^-\/\.test\(raw\) && total;/, 'red only for a negative total or subtotal');
const moreStatement = page.slice(page.indexOf("var formula = document.getElementById('fin-formula')"), page.indexOf("var note = document.getElementById('an-reconciliation-note')"));
assert.ok(moreStatement.length > 500);
assert.match(moreStatement, /finStRow\(/, 'the More statement uses the one row helper');
assert.doesNotMatch(moreStatement, /var stRow/, 'no second row helper on the More tab');
assert.match(donut, /'Owner-Easer labor: '/, 'one name for the owner\'s own labor, as on the More tab');
assert.match(page, /<span class="fin-metric-label">Owner-Easer labor<\/span>/);
assert.doesNotMatch(page, /Your own Easer pay|Stripe fees on tips|Stripe Fees on Tips/i, "one name for the fee on tips, as for every other processing fee");
assert.match(page, /<span class="fin-metric-label">Processing fees on tips<\/span>/);
assert.match(page, /reimbursedJobCosts: 'var\(--c-brand-ink\)'/);
// One color per series: Easer earnings are sky blue in the bars and the donut;
// customer payments are not.
const css = read('owner/assets/console.css');
assert.match(css, /\.fin-bar-b \{ fill: var\(--c-brand\); \}/);
assert.match(page, /easerEarnings: 'var\(--c-brand\)'/);
assert.doesNotMatch(css, /\.fin-bar-a \{ fill: var\(--c-brand\)/, 'payments are no longer the Easer color');
// The printed report keeps the reimbursement out of Easer earnings and in the cost.
const report = page.slice(page.indexOf("document.getElementById('export-csv-btn').addEventListener"), page.indexOf('// ─── Render list with search + status filter ───'));
assert.match(report, /var totContractor = totPayout \+ totReimbursed;/);

console.log('PASS finance chart truth: reimbursements are not Easer earnings, parts and shares add up, margin is on sales before tax against a reachable target, and commission, platform fee and platform gross tie to the cent.');

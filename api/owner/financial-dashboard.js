import { getSupabase } from '../_supabase.js';
import { loadContractorTaxYear } from './_contractor-tax.js';
import { verifyOwner } from '../_email.js';
import { MIN_PRETAX_BOOKING_BY_ZONE, SALES_TAX_RATE, estimateStripeFeeCents, getPlatformFeePct } from '../_source-of-truth.js';
import { chicagoTodayIso } from '../booking/_appt-date.js';
import { loadLedgerFirstFinanceRows } from './_finance-ledger.js';
import { loadDemoEaserIds } from '../_demo-accounts.js';
import { loadReviews, summarizeReviews } from '../_reviews-truth.js';
import { loadOwnerTips, summarizeOwnerTips } from '../booking/_tips.js';

const DEFAULT_ASSUMPTIONS = Object.freeze({
  reserveRate: 0.05,
  processingRate: 0.029,
  processingFixedCents: 30,
  baseAddOnAttachmentRate: 0.30,
  baseRepeatCustomerRate: 0.20,
  baseCancellationRate: 0.05,
});

const KNOWN_RECURRING_OPERATING_EXPENSES = Object.freeze([
  Object.freeze({
    key: 'business_mailbox',
    label: 'Business mailing address',
    vendor: 'Mailbox provider',
    amountCents: 798,
    cadence: 'monthly',
    firstPaymentDate: '2026-08-01',
    recurringStartDate: '2026-09-01',
  }),
]);

const MIN_PROFITABLE_TICKET_CENTS = MIN_PRETAX_BOOKING_BY_ZONE.austin_core;

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();
  const period = normalizePeriod(req.query.period);
  const range = getFinancialPeriodRange(period);
  let expenseSummary = emptyExpenseSummary();
  try {
    expenseSummary = await loadOwnerExpenseSummary(sb, range);
  } catch (error) {
    // Keep the booking and payout dashboard available if migration 116 has not
    // been applied. The response makes the expense figure unavailable explicit.
    console.warn('Owner expense summary unavailable:', error?.message || error);
    expenseSummary = { ...emptyExpenseSummary(), available: false };
  }

  let finance;
  try {
    finance = await loadLedgerFirstFinanceRows(sb, range);
  } catch (error) {
    console.error('Financial dashboard ledger load error:', error);
    return res.status(500).json({ error: 'Failed to load financial dashboard data' });
  }

  // The daily and weekly summary emails already exclude test bookings
  // (migration 094). This view did not, so the owner's revenue figure and his
  // summary email were reporting two different businesses. Excluded, not
  // hidden: the count is returned so nothing disappears without saying so.
  const allFinanceRows = finance.rows || [];
  const financeRows = allFinanceRows.filter(row => !row.isTestBooking);
  const excludedTestBookings = allFinanceRows.length - financeRows.length;
  const rows = financeRows.filter(row => row.status === 'completed');
  const cancellationRows = financeRows.filter(row => row.cancellationEarnings);
  const bookingIds = rows.map(row => row.bookingId).filter(Boolean);
  const issueBookingIds = await loadIssueBookingIds(sb, bookingIds);
  const itemMetrics = await loadBookingItemMetrics(sb, bookingIds);
  const contractorTax = await loadContractorTaxYear(sb);
  const clawbacks = await loadOpenClawbacks(sb);
  const assemblecashMetrics = await loadAssembleCashMetrics(sb, range);
  const tips = await loadTipFinance(sb, range);
  const completedJobs = rows.length;
  const grossCustomerRevenue = sum(financeRows, row => row.charged);
  const refunds = sum(financeRows, row => row.refund);
  const cancellationRefunds = sum(cancellationRows, row => row.refund);
  const refundedJobs = rows.filter(row => Number(row.refund || 0) > 0 || row.isRefunded).length;
  for (const row of rows) {
    if ((Number(row.refund || 0) > 0 || row.isRefunded) && row.bookingId) issueBookingIds.add(row.bookingId);
  }
  // One summary of the period's money (summarizeFinanceMoney): the KPIs, the
  // breakdown, the platform-fee bridge and the margin all read it.
  const money = summarizeFinanceMoney(financeRows);
  const {
    customerRevenue,
    salesTaxCollected, // pass-through liability — never profit
    salesBeforeTax,
    processingFees, // actual Stripe fee when captured (migration 011), else canonical estimate
    processingFeesAllActual,
    easerPayouts, // Easer earnings: never a reimbursed job cost
    easerBonuses,
    reimbursedJobCosts,
    platformGrossProfit,
  } = money;
  const completedCustomerRevenue = sum(rows, collectedCents);
  const cancellationCustomerRevenue = sum(cancellationRows, collectedCents);
  const cancellationEaserEarnings = sum(cancellationRows, row => easerCostParts(row).earnings);
  const completedPlatformGrossProfit = sum(rows, rowPlatformGross);
  const reworkRefundReserve = Math.round(completedCustomerRevenue * DEFAULT_ASSUMPTIONS.reserveRate);
  const operatingExpenses = expenseSummary.paidInPeriodCents;
  // Tips are the Easers' money, never revenue and never taxed. The Stripe fee
  // on a tip we charge is ours to pay: a platform cost line, nothing more.
  const tipProcessingFees = tips.platformFeeCents;
  const estimatedNetOperatingProfit = platformGrossProfit
    - reworkRefundReserve
    - operatingExpenses
    - tipProcessingFees;

  let activeEasers = 0;
  let ownerEaserIds = new Set();
  let ownerEaserClassificationAvailable = false;
  try {
    const { data: easerProfiles, error: easerProfilesError } = await sb
      .from('profiles')
      .select('id, status, is_owner')
      .eq('role', 'assembler');
    if (easerProfilesError) throw easerProfilesError;
    // A demo (App Review) account is not a working Easer: it would count toward
    // the 10-Easer expansion check and revenue per Easer (api/_demo-accounts.js).
    const demoEaserIds = await loadDemoEaserIds(sb);
    activeEasers = (easerProfiles || []).filter(profile => profile.status === 'active' && !demoEaserIds.has(profile.id)).length;
    ownerEaserIds = new Set((easerProfiles || []).filter(profile => profile.is_owner === true).map(profile => profile.id));
    ownerEaserClassificationAvailable = true;
  } catch (error) {
    console.warn('Financial dashboard active Easer count skipped:', error?.message || error);
  }

  const laborCosting = summarizeLaborCosting(financeRows, ownerEaserIds, {
    ownerClassificationAvailable: ownerEaserClassificationAvailable,
  });

  const grossProfitPerJob = completedJobs ? Math.round(completedPlatformGrossProfit / completedJobs) : 0;
  const averageJobValue = completedJobs ? Math.round(completedCustomerRevenue / completedJobs) : 0;
  // Margins are on sales before tax: sales tax is owed to the state, so a
  // tax-inclusive base understates every margin by the tax rate.
  const grossMarginPct = salesBeforeTax > 0 ? platformGrossProfit / salesBeforeTax : 0;
  const netProfitPct = salesBeforeTax > 0 ? estimatedNetOperatingProfit / salesBeforeTax : 0;
  const marginTarget = grossMarginTarget();
  const grossMarginVerdictValue = grossMarginVerdict(grossMarginPct, salesBeforeTax, marginTarget);
  const platformGrossBridge = buildPlatformGrossBridge(money);
  const revenuePerActiveEaser = activeEasers > 0 ? Math.round(customerRevenue / activeEasers) : 0;
  const repeatCustomerStats = getRepeatCustomerStats(rows);
  const refundReworkRate = completedJobs > 0 ? issueBookingIds.size / completedJobs : 0;
  const hasRealAddOnData = itemMetrics.persistedRows > 0;
  const addOnAttachmentRate = hasRealAddOnData
    ? (completedJobs > 0 ? itemMetrics.completedJobsWithAddOns / completedJobs : 0)
    : DEFAULT_ASSUMPTIONS.baseAddOnAttachmentRate;
  const averageAddOnValue = itemMetrics.completedJobsWithAddOns > 0
    ? Math.round(itemMetrics.totalAddOnRevenue / itemMetrics.completedJobsWithAddOns)
    : 0;
  const bundledJobs = rows.filter(row => !!row.bundleSlug).length;
  const bundleAttachRate = completedJobs > 0 ? bundledJobs / completedJobs : 0;
  const bundleAverageOrderValue = bundledJobs > 0
    ? Math.round(sum(rows.filter(row => !!row.bundleSlug), collectedCents) / bundledJobs)
    : 0;
  const serviceProfitability = buildServiceProfitability(rows, itemMetrics);
  // Owner console (2026-11-13): the chart, the revenue breakdown and the Easer
  // table come from the same rows as the totals above, so the months add up to
  // the totals and the Easers add up to Easer earnings.
  // The series ends at the month the period ends in, which is the current month
  // for every period this endpoint serves.
  const monthly = buildMonthlySeries(financeRows, {
    throughMonth: chicagoTodayIso(range.to ? new Date(range.to) : new Date()).slice(0, 7),
  });
  const breakdown = buildRevenueBreakdown({
    customerRevenue, salesTaxCollected, processingFees, easerPayouts, reimbursedJobCosts, platformGrossProfit,
    processingFeesEstimated: money.processingFeesEstimated,
  });
  const easerEarnings = buildEaserEarnings(financeRows);
  const expansionRows = period === 'all' ? financeRows : await loadExpansionRows(sb);
  const expansionReadiness = await buildExpansionReadiness(sb, expansionRows, activeEasers, expenseSummary.paidAllTimeCents);

  // The page shows the latest 100; the printable report asks for every row
  // (ledger=all) so its totals are the totals above.
  const ledgerLimit = String(req.query.ledger || '') === 'all' ? Infinity : 100;
  const ledger = financeRows
    .slice()
    .sort((a, b) => String(b.eventAt || b.date || '').localeCompare(String(a.eventAt || a.date || '')))
    .slice(0, ledgerLimit)
    .map(row => {
      const processingFee = Number(row.stripeFee || 0); // actual fee (migration 011) or canonical estimate — same source as the aggregate
      // Everything paid to the Easer for the row, reimbursed job costs included;
      // reimbursedJobCosts says how much of it was a reimbursed cost.
      const easerParts = easerCostParts(row);
      const easerPayout = easerParts.total;
      const netCustomerRevenue = collectedCents(row);
      const salesTax = Number(row.taxCollected || 0); // pass-through liability — excluded from profit
      return {
        bookingId: row.bookingId,
        status: row.status,
        eventType: row.eventType,
        eventAt: row.eventAt,
        ref: row.ref,
        completedAt: row.completedAt,
        jobStartedAt: row.jobStartedAt,
        cancelledAt: row.cancelledAt,
        date: row.date,
        service: row.service || 'Other',
        customerName: row.customerName || null,
        customerEmail: row.customerEmail || null,
        easerName: row.assemblerName || null,
        charged: row.charged,
        refund: row.refund,
        customerRevenue: netCustomerRevenue,
        salesTax,
        processingFee,
        easerPayout,
        reimbursedJobCosts: easerParts.reimbursed,
        bundleSlug: row.bundleSlug || null,
        assemblecashRedeemedCents: Number(row.assemblecashRedeemedCents || 0),
        platformGrossProfit: netCustomerRevenue - salesTax - processingFee - easerPayout,
        payoutStatus: row.payoutStatus || (row.paidOut ? 'paid' : 'pending'),
        dataSource: row.hasLedger ? 'ledger' : 'booking',
      };
    });

  return res.status(200).json({
    period,
    range,
    excludedTestBookings,
    customerTotals: buildCustomerTotals(financeRows),
    expenses: expenseSummary,
    assumptions: {
      ...DEFAULT_ASSUMPTIONS,
      processingFeeLabel: processingFeesAllActual
        ? 'Actual recorded Stripe processing fees'
        : 'Actual where recorded; otherwise estimated at 2.9% + $0.30',
      launchMinimums: MIN_PRETAX_BOOKING_BY_ZONE,
    },
    labels: {
      customerRevenue: 'actual',
      refunds: 'actual',
      refundedJobs: 'actual',
      repeatCustomerRate: repeatCustomerStats.source,
      addOnAttachmentRate: hasRealAddOnData ? 'actual_booking_items' : 'assumption_until_booking_items_exist',
      averageAddOnValue: hasRealAddOnData ? 'actual_booking_items' : 'missing_data',
      bundleAttachRate: 'actual_completed_bookings_with_bundle_slug',
      refundReworkRate: 'actual_refunds_plus_damage_claims_when_evidence_exists',
      easerPayouts: 'actual_or_pending_due',
      cancellationEaserEarnings: 'actual_or_pending_due_from_captured_cancellation_fees',
      assemblecashLiability: assemblecashMetrics.available ? 'actual_rewards_ledger' : 'missing_data',
      processingFees: processingFeesAllActual ? 'actual' : 'actual_and_estimated',
      platformGrossProfit: processingFeesAllActual ? 'actual' : 'actual_and_estimated',
      reworkRefundReserve: 'estimated',
      operatingExpenses: expenseSummary.available ? 'owner_entered_paid_expenses' : 'unavailable_expense_migration_required',
      estimatedNetOperatingProfit: expenseSummary.available ? 'estimated_reserve_plus_owner_entered_paid_expenses' : 'incomplete_expenses_unavailable',
      tipProcessingFees: tips.available ? 'actual_stripe_fee_on_tips_we_charged' : 'unavailable',
      tips: 'paid_to_easers_not_revenue',
      grossMarginPct: 'platform_gross_over_sales_before_tax',
      reimbursedJobCosts: 'owner_approved_job_costs_paid_to_easers_not_earnings',
    },
    summary: {
      completedJobs,
      cancellationEarningEvents: cancellationRows.length,
      cancellationCustomerRevenue,
      cancellationEaserEarnings,
      cancellationRefunds,
      grossCustomerRevenue,
      refunds,
      refundedJobs,
      customerRevenue,
      salesTaxCollected,
      salesBeforeTax,
      processingFees,
      easerPayouts,
      easerBonuses,
      reimbursedJobCosts,
      platformCommission: platformGrossBridge.commissionCents,
      platformFee: platformGrossBridge.platformFeeCents,
      ownerEaserEarnings: laborCosting.ownerEaserEarnings,
      ownerEaserJobs: laborCosting.ownerEaserJobs,
      externalEaserEarnings: laborCosting.externalEaserEarnings,
      ownerEaserClassificationAvailable,
      uncostedCompletedJobs: laborCosting.uncostedCompletedJobs,
      uncostedPlatformGross: laborCosting.uncostedPlatformGross,
      costedCompletedJobs: laborCosting.costedCompletedJobs,
      costedCustomerRevenue: laborCosting.costedCustomerRevenue,
      costedPlatformGrossProfit: laborCosting.costedPlatformGrossProfit,
      costedGrossProfitPerJob: laborCosting.costedGrossProfitPerJob,
      costedGrossMarginPct: laborCosting.costedGrossMarginPct,
      platformGrossProfit,
      reworkRefundReserve,
      operatingExpenses,
      tipProcessingFees,
      expenseDataAvailable: expenseSummary.available,
      upcomingExpenses: expenseSummary.outstandingCents,
      expensesDueNext30Days: expenseSummary.dueNext30DaysCents,
      estimatedNetOperatingProfit,
      grossProfitPerJob,
      averageJobValue,
      grossMarginPct,
      netProfitPct,
      activeEasers,
      revenuePerActiveEaser,
      repeatCustomers: repeatCustomerStats.repeatCustomers,
      totalCustomers: repeatCustomerStats.totalCustomers,
      repeatCustomerRate: repeatCustomerStats.rate,
      addOnAttachmentRate,
      completedJobsWithAddOns: itemMetrics.completedJobsWithAddOns,
      totalAddOnRevenue: itemMetrics.totalAddOnRevenue,
      averageAddOnValue,
      bundledJobs,
      bundleAttachRate,
      bundleAverageOrderValue,
      refundReworkJobs: issueBookingIds.size,
      refundReworkRate,
      assemblecashLiabilityCents: assemblecashMetrics.liabilityCents,
    },
    executiveOverview: {
      platformGrossProfitPerCompletedJob: grossProfitPerJob,
      totalCustomerRevenue: customerRevenue,
      completedJobs,
      cancellationEarningEvents: cancellationRows.length,
      cancellationCustomerRevenue,
      cancellationEaserEarnings,
      averageJobValue,
      platformGrossProfit,
      grossMarginPct,
      ownerEaserEarnings: laborCosting.ownerEaserEarnings,
      ownerEaserJobs: laborCosting.ownerEaserJobs,
      externalEaserEarnings: laborCosting.externalEaserEarnings,
      ownerEaserClassificationAvailable,
      uncostedCompletedJobs: laborCosting.uncostedCompletedJobs,
      uncostedPlatformGross: laborCosting.uncostedPlatformGross,
      costedCompletedJobs: laborCosting.costedCompletedJobs,
      costedPlatformGrossProfit: laborCosting.costedPlatformGrossProfit,
      costedGrossProfitPerJob: laborCosting.costedGrossProfitPerJob,
      costedGrossMarginPct: laborCosting.costedGrossMarginPct,
      operatingExpenses,
      expenseDataAvailable: expenseSummary.available,
      upcomingExpenses: expenseSummary.outstandingCents,
      expensesDueNext30Days: expenseSummary.dueNext30DaysCents,
      estimatedNetOperatingProfit,
      addOnAttachmentRate,
      addOnAttachmentRateSource: hasRealAddOnData ? 'actual_booking_items' : 'assumption',
      totalAddOnRevenue: itemMetrics.totalAddOnRevenue,
      averageAddOnValue,
      bundledJobs,
      bundleAttachRate,
      bundleAverageOrderValue,
      repeatCustomerRate: repeatCustomerStats.rate,
      repeatCustomerRateSource: repeatCustomerStats.source,
      refundReworkRate,
      refundReworkRateSource: 'refunds_and_damage_claim_evidence',
      activeEasers,
      assemblecashLiabilityCents: assemblecashMetrics.liabilityCents,
    },
    serviceProfitability,
    monthly,
    breakdown,
    easerEarnings,
    platformGrossBridge,
    grossMarginTarget: { ...marginTarget, verdict: grossMarginVerdictValue },
    contractorTax,
    clawbacks,
    tips,
    assemblecash: assemblecashMetrics,
    addOnMetrics: {
      tableAvailable: itemMetrics.tableAvailable,
      persistedRows: itemMetrics.persistedRows,
      hasRealData: hasRealAddOnData,
      completedJobsWithAddOns: itemMetrics.completedJobsWithAddOns,
      totalAddOnRevenue: itemMetrics.totalAddOnRevenue,
      totalBaseServiceRevenue: itemMetrics.totalBaseServiceRevenue,
      averageAddOnValue,
      attachmentRate: addOnAttachmentRate,
      source: hasRealAddOnData ? 'actual_booking_items' : (itemMetrics.tableAvailable ? 'assumption_no_booking_items_yet' : 'assumption_booking_items_unavailable'),
    },
    expansionReadiness,
    ledger,
    periodTimeZone: 'America/Chicago',
    reconciliation: finance.reconciliation,
  });
}

/**
 * Tips paid in the period (Central dates), from the one tip module. Tips are
 * shown as paid to Easers; only the Stripe fee on tips we charged is ours.
 */
async function loadTipFinance(sb, range = {}) {
  const empty = { available: false, count: 0, customerPaidCents: 0, refundedCents: 0, disputeLostCents: 0, paidToEasersCents: 0, owedBackByEasersCents: 0, platformFeeCents: 0, platformFeeUnknownCount: 0, sharesWaitingCount: 0 };
  try {
    const from = range.from ? String(range.from).slice(0, 10) : null;
    const to = range.to ? String(range.to).slice(0, 10) : null;
    const inRange = t => {
      const day = chicagoTodayIso(new Date(t.createdAt));
      return (!from || day >= from) && (!to || day <= to);
    };
    const tips = (await loadOwnerTips(sb)).filter(inRange);
    return { available: true, ...summarizeOwnerTips(tips) };
  } catch (error) {
    console.warn('Financial dashboard tips unavailable:', error?.message || error);
    return empty;
  }
}

function emptyExpenseSummary() {
  return {
    available: true,
    paidInPeriodCents: 0,
    paidAllTimeCents: 0,
    outstandingCents: 0,
    dueNext30DaysCents: 0,
    paidInPeriodCount: 0,
    upcomingCount: 0,
  };
}

async function loadOwnerExpenseSummary(sb, range = {}) {
  const { data, error } = await sb
    .from('owner_business_expenses')
    .select('amount_cents, status, due_date, payment_date')
    .neq('status', 'void')
    .limit(5000);
  if (error) throw error;

  const today = chicagoTodayIso(new Date());
  const dueThrough = addIsoCalendarDays(today, 30);
  const fromDate = range.from ? String(range.from).slice(0, 10) : null;
  const toDate = range.to ? String(range.to).slice(0, 10) : today;
  const summary = emptyExpenseSummary();
  for (const expense of data || []) {
    const amount = Math.max(0, Number(expense.amount_cents || 0));
    if (expense.status === 'paid') {
      summary.paidAllTimeCents += amount;
      const paidDate = String(expense.payment_date || '');
      if (paidDate && (!fromDate || paidDate >= fromDate) && paidDate <= toDate) {
        summary.paidInPeriodCents += amount;
        summary.paidInPeriodCount += 1;
      }
    } else if (expense.status === 'upcoming') {
      summary.outstandingCents += amount;
      summary.upcomingCount += 1;
      if (expense.due_date >= today && expense.due_date <= dueThrough) {
        summary.dueNext30DaysCents += amount;
      }
    }
  }
  return summary;
}

async function loadAssembleCashMetrics(sb, range = {}) {
  const empty = {
    available: false,
    liabilityCents: 0,
    earnedCentsInPeriod: 0,
    redeemedCentsInPeriod: 0,
    activeCustomers: 0,
  };
  try {
    const { data, error } = await sb
      .from('assemblecash_ledger')
      .select('customer_email, amount_earned_cents, amount_redeemed_cents, status, expires_at, created_at');
    if (error) {
      console.warn('AssembleCash metrics unavailable:', error.message || error);
      return empty;
    }
    const now = Date.now();
    const fromMs = range.from ? Date.parse(range.from) : null;
    const toMs = range.to ? Date.parse(range.to + 'T23:59:59Z') : null;
    const byEmail = new Map();
    let earnedCentsInPeriod = 0;
    let redeemedCentsInPeriod = 0;

    for (const row of data || []) {
      const email = String(row.customer_email || '').trim().toLowerCase();
      if (!email) continue;
      if (!byEmail.has(email)) byEmail.set(email, 0);

      const createdMs = Date.parse(row.created_at || '');
      const inRange = (!fromMs || createdMs >= fromMs) && (!toMs || createdMs <= toMs);
      const earned = Math.max(0, Number(row.amount_earned_cents || 0));
      const redeemed = Math.max(0, Number(row.amount_redeemed_cents || 0));

      if (row.status === 'available' && earned > 0) {
        const expiryMs = row.expires_at ? Date.parse(row.expires_at) : null;
        if (!expiryMs || expiryMs > now) {
          byEmail.set(email, byEmail.get(email) + earned);
        }
      }
      if (row.status === 'redeemed' && redeemed > 0) {
        byEmail.set(email, byEmail.get(email) - redeemed);
      }
      if (inRange && earned > 0) earnedCentsInPeriod += earned;
      if (inRange && redeemed > 0) redeemedCentsInPeriod += redeemed;
    }

    let liabilityCents = 0;
    let activeCustomers = 0;
    for (const value of byEmail.values()) {
      const balance = Math.max(0, Math.round(Number(value) || 0));
      liabilityCents += balance;
      if (balance > 0) activeCustomers += 1;
    }

    return {
      available: true,
      liabilityCents,
      earnedCentsInPeriod,
      redeemedCentsInPeriod,
      activeCustomers,
    };
  } catch (error) {
    console.warn('AssembleCash metrics skipped:', error?.message || error);
    return empty;
  }
}

function normalizePeriod(value) {
  const period = String(value || 'year').toLowerCase();
  return ['today', 'week', 'month', 'year', 'all'].includes(period) ? period : 'year';
}

export function getFinancialPeriodRange(period, nowInput = new Date()) {
  if (period === 'all') return {};
  const now = new Date(nowInput);
  if (Number.isNaN(now.getTime())) throw new Error('A valid financial period time is required');
  const today = chicagoTodayIso(now);
  let startDate = today;
  if (period === 'today') {
    startDate = today;
  } else if (period === 'week') {
    startDate = addIsoCalendarDays(today, -6);
  } else if (period === 'month') {
    startDate = `${today.slice(0, 7)}-01`;
  } else {
    startDate = `${today.slice(0, 4)}-01-01`;
  }
  return {
    from: new Date(chicagoLocalMidnightMs(startDate)).toISOString(),
    to: now.toISOString(),
  };
}

function addIsoCalendarDays(dateIso, days) {
  const value = new Date(`${dateIso}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function chicagoLocalMidnightMs(dateIso) {
  const year = Number(dateIso.slice(0, 4));
  const month = Number(dateIso.slice(5, 7));
  const day = Number(dateIso.slice(8, 10));
  const desiredLocalClock = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  let guess = desiredLocalClock + (6 * 60 * 60 * 1000);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(guess))
        .filter(part => part.type !== 'literal')
        .map(part => [part.type, part.value]),
    );
    const representedLocalClock = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second), 0,
    );
    const correction = desiredLocalClock - representedLocalClock;
    guess += correction;
    if (correction === 0) break;
  }
  return guess;
}

export function summarizeKnownOperatingCosts(period, range = {}, nowInput = new Date(), definitions = KNOWN_RECURRING_OPERATING_EXPENSES) {
  const now = new Date(nowInput);
  if (Number.isNaN(now.getTime())) throw new Error('A valid operating-cost time is required');
  const fromMs = Number.isFinite(Date.parse(range.from || '')) ? Date.parse(range.from) : Number.NEGATIVE_INFINITY;
  const rangeToMs = Number.isFinite(Date.parse(range.to || '')) ? Date.parse(range.to) : now.getTime();
  const toMs = Math.min(rangeToMs, now.getTime());

  const items = (definitions || []).map(definition => {
    const amountCents = Math.max(0, Number(definition.amountCents) || 0);
    const recognizedEvents = [];
    const firstPaymentMs = chicagoLocalMidnightMs(definition.firstPaymentDate);
    if (firstPaymentMs >= fromMs && firstPaymentMs <= toMs) {
      recognizedEvents.push({
        date: definition.firstPaymentDate,
        amountCents,
        status: 'confirmed',
      });
    }

    let recurringDate = definition.recurringStartDate;
    let recurringMs = chicagoLocalMidnightMs(recurringDate);
    while (recurringMs <= toMs) {
      if (recurringMs >= fromMs && recurringDate !== definition.firstPaymentDate) {
        recognizedEvents.push({
          date: recurringDate,
          amountCents,
          status: 'scheduled_assumption',
        });
      }
      recurringDate = addIsoCalendarMonths(recurringDate, 1);
      recurringMs = chicagoLocalMidnightMs(recurringDate);
    }

    const nextChargeDate = firstPaymentMs > toMs && firstPaymentMs < recurringMs
      ? definition.firstPaymentDate
      : recurringDate;

    return {
      key: definition.key,
      label: definition.label,
      vendor: definition.vendor,
      cadence: definition.cadence,
      amountCents,
      firstPaymentDate: definition.firstPaymentDate,
      recurringStartDate: definition.recurringStartDate,
      nextChargeDate,
      recognizedCents: sum(recognizedEvents, event => event.amountCents),
      confirmedCents: sum(recognizedEvents.filter(event => event.status === 'confirmed'), event => event.amountCents),
      scheduledAssumptionCents: sum(recognizedEvents.filter(event => event.status === 'scheduled_assumption'), event => event.amountCents),
      events: recognizedEvents,
    };
  });

  return {
    period,
    recognizedCents: sum(items, item => item.recognizedCents),
    confirmedCents: sum(items, item => item.confirmedCents),
    scheduledAssumptionCents: sum(items, item => item.scheduledAssumptionCents),
    monthlyRunRateCents: sum(items.filter(item => item.cadence === 'monthly'), item => item.amountCents),
    items,
  };
}

function addIsoCalendarMonths(dateIso, months) {
  const value = new Date(`${dateIso}T12:00:00Z`);
  value.setUTCMonth(value.getUTCMonth() + months);
  return value.toISOString().slice(0, 10);
}

export function allocateOperatingExpenses(period, annualOverrideCents, {
  range = {},
  rows = [],
  now = new Date(),
} = {}) {
  const annual = Math.max(0, Number(annualOverrideCents) || 0);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const parsedTo = Date.parse(range.to || '');
  const parsedFrom = Date.parse(range.from || '');
  const toMs = Number.isFinite(parsedTo) ? parsedTo : nowMs;
  let fromMs = Number.isFinite(parsedFrom) ? parsedFrom : null;

  if (period === 'all') {
    const eventTimes = (rows || [])
      .map(row => row.eventAt || row.completedAt || row.cancelledAt || row.createdAt || row.date)
      .map(value => Date.parse(value || ''))
      .filter(value => Number.isFinite(value) && value <= toMs);
    fromMs = eventTimes.length ? Math.min(...eventTimes) : null;
  }

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
    return { cents: 0, days: 0, from: null, to: Number.isFinite(toMs) ? new Date(toMs).toISOString() : null };
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const days = Math.max(1, Math.ceil((toMs - fromMs) / dayMs));
  return {
    cents: Math.round(annual * days / 365),
    days,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  };
}

export function summarizeLaborCosting(rows = [], ownerEaserIds = new Set(), {
  ownerClassificationAvailable = true,
} = {}) {
  const ownerIds = ownerEaserIds instanceof Set ? ownerEaserIds : new Set(ownerEaserIds || []);
  const earningRows = rows || [];
  const completedRows = earningRows.filter(row => row.status === 'completed');
  // Labor is Easer earnings; a reimbursed job cost repays a purchase and is
  // never labor (computeBookingFinancialSummary).
  const earnings = row => easerCostParts(row).earnings;
  const totalEaserEarnings = sum(earningRows, earnings);
  const ownerRows = earningRows.filter(row => ownerIds.has(row.assemblerId));
  const ownerEaserEarnings = ownerClassificationAvailable ? sum(ownerRows, earnings) : null;
  const ownerEaserJobs = ownerClassificationAvailable
    ? ownerRows.filter(row => row.status === 'completed').length
    : null;
  const externalEaserEarnings = ownerClassificationAvailable
    ? Math.max(0, totalEaserEarnings - Number(ownerEaserEarnings || 0))
    : null;
  const costedRows = completedRows.filter(row => earnings(row) > 0);
  const uncostedRows = completedRows.filter(row => earnings(row) <= 0);
  const costedCustomerRevenue = sum(costedRows, collectedCents);
  const costedSalesBeforeTax = costedCustomerRevenue - sum(costedRows, row => row.taxCollected);
  const costedPlatformGrossProfit = sum(costedRows, rowPlatformGross);

  return {
    ownerEaserEarnings,
    ownerEaserJobs,
    externalEaserEarnings,
    costedCompletedJobs: costedRows.length,
    costedCustomerRevenue,
    costedPlatformGrossProfit,
    costedGrossProfitPerJob: costedRows.length ? Math.round(costedPlatformGrossProfit / costedRows.length) : 0,
    costedGrossMarginPct: costedSalesBeforeTax > 0 ? costedPlatformGrossProfit / costedSalesBeforeTax : 0,
    uncostedCompletedJobs: uncostedRows.length,
    uncostedPlatformGross: sum(uncostedRows, rowPlatformGross),
    uncostedRefs: uncostedRows.map(row => row.ref).filter(Boolean),
  };
}

async function loadExpansionRows(sb) {
  try {
    const finance = await loadLedgerFirstFinanceRows(sb, {});
    return finance.rows || [];
  } catch (error) {
    console.warn('Expansion readiness all-time finance skipped:', error?.message || error);
    return [];
  }
}

async function buildExpansionReadiness(sb, rows, activeEasers, paidExpenseCents = 0) {
  const financeRows = rows || [];
  const completedRows = financeRows.filter(row => row.status === 'completed');
  const completedJobs = completedRows.length;
  const bookingIds = completedRows.map(row => row.bookingId).filter(Boolean);
  const damageClaimBookingIds = await loadIssueBookingIds(sb, bookingIds);
  const refundedJobs = completedRows.filter(row => Number(row.refund || 0) > 0 || row.isRefunded).length;
  const completedCustomerRevenue = sum(completedRows, collectedCents);
  // The same money summary as the period figures, over all time.
  const { platformGrossProfit } = summarizeFinanceMoney(financeRows);
  const reworkRefundReserve = Math.round(completedCustomerRevenue * DEFAULT_ASSUMPTIONS.reserveRate);
  const estimatedOperatingProfit = platformGrossProfit - reworkRefundReserve - Number(paidExpenseCents || 0);
  const refundRate = completedJobs > 0 ? refundedJobs / completedJobs : 0;
  const reworkRate = completedJobs > 0 ? damageClaimBookingIds.size / completedJobs : 0;
  const ratingStats = await loadCustomerRatingStats(sb);

  const checks = [
    {
      key: 'completed_jobs',
      label: '250+ completed jobs',
      value: completedJobs,
      target: 250,
      passed: completedJobs >= 250,
      display: String(completedJobs),
    },
    {
      key: 'customer_rating',
      label: '4.8+ customer rating',
      value: ratingStats.averageRating,
      target: 4.8,
      passed: ratingStats.averageRating >= 4.8,
      display: ratingStats.count ? ratingStats.averageRating.toFixed(2) : 'No reviews',
    },
    {
      key: 'operating_profit',
      label: 'Positive operating profit',
      value: estimatedOperatingProfit,
      target: 1,
      passed: estimatedOperatingProfit > 0,
      display: centsLabel(estimatedOperatingProfit),
    },
    {
      key: 'refund_rate',
      label: 'Refund rate under 2%',
      value: refundRate,
      target: 0.02,
      passed: refundRate < 0.02,
      display: percentLabel(refundRate),
    },
    {
      key: 'rework_rate',
      label: 'Rework rate under 5%',
      value: reworkRate,
      target: 0.05,
      passed: reworkRate < 0.05,
      display: percentLabel(reworkRate),
    },
    {
      key: 'active_easers',
      label: '10+ active Easers',
      value: activeEasers,
      target: 10,
      passed: activeEasers >= 10,
      display: String(activeEasers || 0),
    },
  ];

  return {
    scope: 'all_time',
    status: checks.every(check => check.passed) ? 'READY FOR EXPANSION' : 'NOT READY FOR EXPANSION',
    ready: checks.every(check => check.passed),
    completedJobs,
    customerRating: ratingStats.averageRating,
    reviewCount: ratingStats.count,
    activeEasers,
    estimatedOperatingProfit,
    refundRate,
    reworkRate,
    checks,
  };
}

async function loadCustomerRatingStats(sb) {
  try {
    // Approved reviews from real bookings only (test bookings never count).
    const summary = summarizeReviews(await loadReviews(sb, { approvedOnly: true }));
    return {
      count: summary.total,
      averageRating: summary.average || 0,
    };
  } catch (error) {
    console.warn('Expansion readiness customer rating skipped:', error?.message || error);
    return { count: 0, averageRating: 0 };
  }
}

function centsLabel(cents) {
  const n = Number(cents || 0);
  const prefix = n < 0 ? '-$' : '$';
  return prefix + (Math.abs(n) / 100).toFixed(2);
}

function percentLabel(value) {
  return (Number(value || 0) * 100).toFixed(1) + '%';
}

function estimateProcessingFee(cents) {
  const amount = Number(cents || 0);
  return amount > 0
    ? Math.round(amount * DEFAULT_ASSUMPTIONS.processingRate) + DEFAULT_ASSUMPTIONS.processingFixedCents
    : 0;
}

async function loadIssueBookingIds(sb, bookingIds) {
  const issueIds = new Set();
  if (!bookingIds.length) return issueIds;

  try {
    const { data, error } = await sb
      .from('booking_evidence')
      .select('booking_id')
      .in('booking_id', bookingIds)
      .eq('evidence_type', 'damage_claim');
    if (!error) {
      for (const row of data || []) {
        if (row.booking_id) issueIds.add(row.booking_id);
      }
    }
  } catch (error) {
    console.warn('Financial dashboard issue evidence skipped:', error?.message || error);
  }

  return issueIds;
}

async function loadBookingItemMetrics(sb, bookingIds) {
  const empty = {
    tableAvailable: false,
    persistedRows: 0,
    rows: [],
    byBookingId: new Map(),
    completedJobsWithAddOns: 0,
    totalAddOnRevenue: 0,
    totalBaseServiceRevenue: 0,
  };
  if (!bookingIds.length) return { ...empty, tableAvailable: true };

  try {
    const { data, error } = await sb
      .from('booking_items')
      .select('booking_id, service_category, service_name, item_name, item_price, quantity, is_add_on, add_on_name, add_on_price, line_total, add_on_revenue, base_service_revenue')
      .in('booking_id', bookingIds);

    if (error) {
      console.warn('Financial dashboard booking_items unavailable:', error.message || error);
      return empty;
    }

    const rows = data || [];
    const byBookingId = new Map();
    let totalAddOnRevenue = 0;
    let totalBaseServiceRevenue = 0;

    for (const item of rows) {
      const bookingId = item.booking_id;
      if (!bookingId) continue;
      if (!byBookingId.has(bookingId)) byBookingId.set(bookingId, []);
      byBookingId.get(bookingId).push(item);
      totalAddOnRevenue += Number(item.add_on_revenue || (item.is_add_on ? item.line_total : 0) || 0);
      totalBaseServiceRevenue += Number(item.base_service_revenue || (!item.is_add_on ? item.line_total : 0) || 0);
    }

    let completedJobsWithAddOns = 0;
    for (const items of byBookingId.values()) {
      if (items.some(item => item.is_add_on || Number(item.add_on_revenue || 0) > 0)) completedJobsWithAddOns++;
    }

    return {
      tableAvailable: true,
      persistedRows: rows.length,
      rows,
      byBookingId,
      completedJobsWithAddOns,
      totalAddOnRevenue,
      totalBaseServiceRevenue,
    };
  } catch (error) {
    console.warn('Financial dashboard booking_items skipped:', error?.message || error);
    return empty;
  }
}

// Open clawbacks = refunds issued after the Easer was already paid (recorded by
// refund.js as financial_event_audit 'clawback_required'). Money owed back to the
// platform. Read-only here; degrades gracefully if the audit table is missing.
async function loadOpenClawbacks(sb) {
  try {
    const { data, error } = await sb
      .from('financial_event_audit')
      .select('booking_id, refund_id, metadata, processed_at, status')
      .eq('event_type', 'clawback_required')
      .order('processed_at', { ascending: false })
      .limit(100);
    if (error) {
      console.warn('Clawbacks load unavailable:', error.message || error);
      return { available: false, items: [], totalOwedCents: 0, count: 0 };
    }
    const items = (data || [])
      .filter(r => (r.status || 'open') !== 'resolved')
      .map(r => {
        const m = r.metadata || {};
        return {
          bookingRef: m.ref || null,
          assemblerName: m.assemblerName || 'Easer',
          clawbackOwedCents: Number(m.clawbackOwedCents || 0),
          refundAmountCents: Number(m.refundAmountCents || 0),
          at: r.processed_at,
        };
      });
    return {
      available: true,
      items,
      totalOwedCents: items.reduce((s, i) => s + i.clawbackOwedCents, 0),
      count: items.length,
    };
  } catch (error) {
    console.warn('Clawbacks load skipped:', error?.message || error);
    return { available: false, items: [], totalOwedCents: 0, count: 0 };
  }
}

// Per customer, from the same rows and the same customer match as the repeat
// rate above: completed jobs and the money they paid (cancellation fees
// included). The Customers panel shows these, so its "spent" and "repeat" can
// never disagree with Financials.
export function buildCustomerTotals(financeRows) {
  const byCustomer = new Map();
  for (const row of financeRows || []) {
    const key = customerKey(row);
    if (!key) continue;
    const entry = byCustomer.get(key) || { key, completedJobs: 0, paidCents: 0 };
    if (row.status === 'completed') entry.completedJobs += 1;
    entry.paidCents += Math.max(0, collectedCents(row));
    byCustomer.set(key, entry);
  }
  return Array.from(byCustomer.values());
}

export function customerKeyFor(email, name) {
  return customerKey({ customerEmail: email, customerName: name });
}

function getRepeatCustomerStats(rows) {
  const byCustomer = new Map();
  for (const row of rows || []) {
    const key = customerKey(row);
    if (!key) continue;
    byCustomer.set(key, (byCustomer.get(key) || 0) + 1);
  }
  const totalCustomers = byCustomer.size;
  const repeatCustomers = Array.from(byCustomer.values()).filter(count => count > 1).length;
  return {
    totalCustomers,
    repeatCustomers,
    rate: totalCustomers > 0 ? repeatCustomers / totalCustomers : DEFAULT_ASSUMPTIONS.baseRepeatCustomerRate,
    source: totalCustomers > 0 ? 'actual_completed_customer_history_in_period' : 'assumption_no_completed_customer_history',
  };
}

function customerKey(row) {
  const email = String(row.customerEmail || '').trim().toLowerCase();
  if (email) return `email:${email}`;
  const name = String(row.customerName || '').trim().toLowerCase();
  return name ? `name:${name}` : '';
}

function buildServiceProfitability(rows, itemMetrics = {}) {
  const byService = new Map();
  const itemsByBooking = itemMetrics.byBookingId || new Map();

  for (const row of rows || []) {
    const bookingItems = row.bookingId ? (itemsByBooking.get(row.bookingId) || []) : [];
    if (bookingItems.length) {
      addBookingItemServiceAllocations(byService, row, bookingItems);
      continue;
    }

    const services = splitServiceNames(row.service);
    const count = services.length || 1;
    const chargedShare = Math.round(Number(row.charged || 0) / count);
    const revenueShare = Math.round(collectedCents(row) / count);
    const processingShare = Math.round(Number(row.stripeFee || 0) / count);
    const payoutShare = Math.round(payoutForProfit(row) / count);
    const refundShare = Math.round(Number(row.refund || 0) / count);
    const taxShare = Math.round(Number(row.taxCollected || 0) / count);

    for (const serviceName of services) {
      if (!byService.has(serviceName)) {
        byService.set(serviceName, {
          serviceName,
          completedJobs: 0,
          charged: 0,
          revenue: 0,
          salesTax: 0,
          baseServiceRevenue: 0,
          addOnRevenue: 0,
          jobsWithAddOns: 0,
          processingFees: 0,
          easerPayouts: 0,
          refunds: 0,
        });
      }
      const item = byService.get(serviceName);
      item.completedJobs += 1;
      item.charged += chargedShare;
      item.revenue += revenueShare;
      item.salesTax += taxShare;
      item.baseServiceRevenue += revenueShare;
      item.processingFees += processingShare;
      item.easerPayouts += payoutShare;
      item.refunds += refundShare;
    }
  }

  return Array.from(byService.values())
    .map(item => {
      const platformGrossProfit = item.revenue - (item.salesTax || 0) - item.processingFees - item.easerPayouts;
      const reworkRefundReserve = Math.round(item.revenue * DEFAULT_ASSUMPTIONS.reserveRate);
      const netContributionEstimate = platformGrossProfit - reworkRefundReserve;
      const averageTicket = item.completedJobs ? Math.round(item.revenue / item.completedJobs) : 0;
      const platformGrossPerJob = item.completedJobs ? Math.round(platformGrossProfit / item.completedJobs) : 0;
      return {
        ...item,
        averageTicket,
        platformGrossProfit,
        platformGrossPerJob,
        reworkRefundReserve,
        netContributionEstimate,
        addOnAttachmentRate: item.completedJobs ? item.jobsWithAddOns / item.completedJobs : 0,
        averageAddOnValue: item.jobsWithAddOns ? Math.round(item.addOnRevenue / item.jobsWithAddOns) : 0,
        recommendedAction: recommendServiceAction({
          serviceName: item.serviceName,
          completedJobs: item.completedJobs,
          averageTicket,
          platformGrossPerJob,
          netContributionEstimate,
        }),
      };
    })
    .sort((a, b) => b.platformGrossProfit - a.platformGrossProfit);
}

function addBookingItemServiceAllocations(byService, row, bookingItems) {
  const grouped = new Map();
  let totalLineRevenue = 0;

  for (const item of bookingItems) {
    const serviceName = String(item.service_category || item.service_name || row.service || 'Other').trim() || 'Other';
    const lineTotal = Number(item.line_total || 0);
    const addOnRevenue = Number(item.add_on_revenue || (item.is_add_on ? lineTotal : 0) || 0);
    const baseServiceRevenue = Number(item.base_service_revenue || (!item.is_add_on ? lineTotal : 0) || 0);

    totalLineRevenue += lineTotal;
    if (!grouped.has(serviceName)) {
      grouped.set(serviceName, {
        serviceName,
        lineTotal: 0,
        baseServiceRevenue: 0,
        addOnRevenue: 0,
        hasAddOn: false,
      });
    }
    const group = grouped.get(serviceName);
    group.lineTotal += lineTotal;
    group.baseServiceRevenue += baseServiceRevenue;
    group.addOnRevenue += addOnRevenue;
    if (addOnRevenue > 0 || item.is_add_on) group.hasAddOn = true;
  }

  const groups = Array.from(grouped.values());
  const fallbackShare = groups.length ? 1 / groups.length : 1;

  for (const group of groups) {
    const ratio = totalLineRevenue > 0 ? group.lineTotal / totalLineRevenue : fallbackShare;
    const chargedShare = Math.round(Number(row.charged || 0) * ratio);
    const revenueShare = Math.round(collectedCents(row) * ratio);
    const processingShare = Math.round(Number(row.stripeFee || 0) * ratio);
    const payoutShare = Math.round(payoutForProfit(row) * ratio);
    const refundShare = Math.round(Number(row.refund || 0) * ratio);
    const taxShare = Math.round(Number(row.taxCollected || 0) * ratio);

    if (!byService.has(group.serviceName)) {
      byService.set(group.serviceName, {
        serviceName: group.serviceName,
        completedJobs: 0,
        charged: 0,
        revenue: 0,
        salesTax: 0,
        baseServiceRevenue: 0,
        addOnRevenue: 0,
        jobsWithAddOns: 0,
        processingFees: 0,
        easerPayouts: 0,
        refunds: 0,
      });
    }
    const item = byService.get(group.serviceName);
    item.completedJobs += 1;
    item.charged += chargedShare;
    item.revenue += revenueShare;
    item.salesTax += taxShare;
    item.baseServiceRevenue += group.baseServiceRevenue;
    item.addOnRevenue += group.addOnRevenue;
    item.jobsWithAddOns += group.hasAddOn ? 1 : 0;
    item.processingFees += processingShare;
    item.easerPayouts += payoutShare;
    item.refunds += refundShare;
  }
}

function splitServiceNames(service) {
  const text = String(service || 'Other').trim();
  if (!text) return ['Other'];
  const parts = [];
  let current = '';
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth++;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      pushServicePart(parts, current);
      current = '';
    } else {
      current += char;
    }
  }
  pushServicePart(parts, current);
  return parts.length ? Array.from(new Set(parts)) : ['Other'];
}

function pushServicePart(parts, value) {
  const service = String(value || '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (service) parts.push(service);
}

function recommendServiceAction({ serviceName, completedJobs, averageTicket, platformGrossPerJob, netContributionEstimate }) {
  const name = String(serviceName || '').toLowerCase();
  if (name.includes('other') || name.includes('custom')) return 'Custom Quote';
  if (netContributionEstimate <= 0 && averageTicket < MIN_PROFITABLE_TICKET_CENTS) return 'Add-On Only';
  if (platformGrossPerJob < 3000 && averageTicket < MIN_PROFITABLE_TICKET_CENTS) return 'Bundle';
  if (platformGrossPerJob < 3500) return 'Raise Price';
  if (completedJobs < 2 && averageTicket < MIN_PROFITABLE_TICKET_CENTS) return 'Bundle';
  return 'Keep';
}


// Month of a finance row in Central time. A date-only value is already a
// local date; a timestamp is converted. Rows without either are "undated".
function financeRowMonth(row) {
  const value = row.eventAt || row.date;
  if (!value) return null;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text.slice(0, 7);
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }).slice(0, 7);
}

const emptyFinanceMonth = month => ({ month, customerRevenue: 0, salesTax: 0, processingFees: 0, easerEarnings: 0, reimbursedJobCosts: 0, platformGross: 0, completedJobs: 0 });

/** Every 'YYYY-MM' from first to last, both included. */
function monthKeysBetween(first, last) {
  const keys = [];
  let year = Number(first.slice(0, 4));
  let month = Number(first.slice(5, 7));
  // 600 months is a guard against a malformed key, not a business limit.
  for (let i = 0; i < 600; i += 1) {
    const key = `${year}-${String(month).padStart(2, '0')}`;
    if (key > last) break;
    keys.push(key);
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
  return keys;
}

/**
 * Totals per month, in cents, from the same per-row values as the summary.
 *
 * The months run without a gap from the first month that has a row through
 * `throughMonth` (the current Central-time month), so a month with no payment
 * is a month at zero, not a missing month. Owner, 2026-12-08, looking at a
 * chart that read May, Jul, Aug, Sep, Oct, Nov: "we are in december now."
 * Only months with rows were listed, so June was skipped and December was
 * absent, and the chart read as a month behind. The added months hold zeros,
 * so every total still adds up to the summary.
 */
export function buildMonthlySeries(financeRows = [], { throughMonth = null } = {}) {
  const months = new Map();
  for (const row of financeRows) {
    const key = financeRowMonth(row) || 'undated';
    const m = months.get(key) || emptyFinanceMonth(key === 'undated' ? null : key);
    const revenue = collectedCents(row);
    const tax = Number(row.taxCollected || 0);
    const fee = Number(row.stripeFee || 0);
    const easer = easerCostParts(row);
    m.customerRevenue += revenue;
    m.salesTax += tax;
    m.processingFees += fee;
    m.easerEarnings += easer.earnings;
    m.reimbursedJobCosts += easer.reimbursed;
    m.platformGross += revenue - tax - fee - easer.total;
    if (row.status === 'completed') m.completedJobs += 1;
    months.set(key, m);
  }
  const dated = [...months.keys()].filter(key => key !== 'undated').sort();
  if (dated.length) {
    const lastWithRows = dated[dated.length - 1];
    const through = /^\d{4}-\d{2}$/.test(String(throughMonth || '')) && throughMonth > lastWithRows ? throughMonth : lastWithRows;
    for (const key of monthKeysBetween(dated[0], through)) {
      if (!months.has(key)) months.set(key, emptyFinanceMonth(key));
    }
  }
  return [...months.values()].sort((a, b) => (a.month === null) - (b.month === null) || String(a.month).localeCompare(String(b.month)));
}

/**
 * Where customer payments went. The parts add up to customer payments:
 * Easer earnings, reimbursed job costs (only when there are any), platform
 * gross, sales tax and processing fees. shareTenths is each share in tenths of
 * a percent, rounded by largest remainder so the shown shares add up to 100.0%.
 */
export function buildRevenueBreakdown({
  customerRevenue = 0,
  salesTaxCollected = 0,
  processingFees = 0,
  easerPayouts = 0,
  reimbursedJobCosts = 0,
  platformGrossProfit = 0,
  processingFeesEstimated = false,
} = {}) {
  const total = Number(customerRevenue || 0);
  const parts = [
    ['easerEarnings', 'Easer earnings', easerPayouts],
    ...(Number(reimbursedJobCosts || 0) > 0 ? [['reimbursedJobCosts', 'Reimbursed job costs', reimbursedJobCosts]] : []),
    ['platformGross', 'Platform gross (after fees)', platformGrossProfit],
    ['salesTax', 'Sales tax', salesTaxCollected],
    ['processingFees', processingFeesEstimated ? 'Processing fees (incl. estimate)' : 'Processing fees', processingFees],
  ].map(([key, label, cents]) => ({ key, label, cents: Number(cents || 0), share: total > 0 ? Number(cents || 0) / total : 0 }));
  const tenths = shareTenthsByLargestRemainder(parts.map(part => part.cents), total);
  return {
    totalCents: total,
    parts: parts.map((part, i) => ({ ...part, shareTenths: tenths[i] })),
  };
}

/**
 * Each value's share of total in tenths of a percent (0-1000). When every
 * value is zero or more and they add up to total, the rounded shares add up to
 * exactly 1000: each is rounded down and the leftover tenths go to the largest
 * remainders. Otherwise (a negative part) each is rounded on its own.
 */
export function shareTenthsByLargestRemainder(values = [], total = 0) {
  const t = Number(total || 0);
  if (!(t > 0)) return values.map(() => 0);
  const cents = values.map(v => Number(v || 0));
  const exact = cents.map(v => (v * 1000) / t);
  const sumsToTotal = cents.reduce((a, v) => a + v, 0) === t;
  if (!sumsToTotal || cents.some(v => v < 0)) return exact.map(v => Math.round(v));
  const floors = exact.map(v => Math.floor(v));
  let left = 1000 - floors.reduce((a, v) => a + v, 0);
  const order = exact
    .map((v, i) => ({ i, remainder: v - floors[i] }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return floors;
}

/** Easer earnings in the period, per Easer: earned, paid, still owed. */
export function buildEaserEarnings(financeRows = []) {
  const easers = new Map();
  for (const row of financeRows) {
    const parts = easerCostParts(row);
    const earned = parts.earnings;
    if (!earned && !row.assemblerId) continue;
    const key = row.assemblerId || 'unassigned';
    const e = easers.get(key) || { easerId: row.assemblerId || null, name: row.assemblerName || 'No Easer recorded', jobs: 0, earnedCents: 0, paidCents: 0, owedCents: 0, reimbursedCents: 0, reimbursedOwedCents: 0 };
    if (row.status === 'completed') e.jobs += 1;
    e.earnedCents += earned;
    // Reimbursed job costs are paid with the job but are not earnings, so they
    // stay out of earned/paid/owed and are reported beside them.
    e.reimbursedCents += parts.reimbursed;
    if (row.paidOut) e.paidCents += earned; else { e.owedCents += earned; e.reimbursedOwedCents += parts.reimbursed; }
    easers.set(key, e);
  }
  return [...easers.values()].sort((a, b) => b.earnedCents - a.earnedCents || String(a.name).localeCompare(String(b.name)));
}

/**
 * The period's money from the finance rows, in cents. The one place the
 * dashboard adds up customer payments, tax, fees and what the Easers are paid.
 *
 *   customer payments - sales tax = sales before tax
 *   sales before tax - Easers' split = commission
 *   commission - Easer bonuses - reimbursed job costs = platform fee
 *   platform fee - processing fees = platform gross
 *
 * "Platform fee" means what it means on the booking panel and in Partners
 * (computeBookingFinancialSummary().platformFeeCents in api/_source-of-truth.js):
 * what the platform kept before processing, after bonuses and reimbursed job
 * costs. Commission is the same figure before those two.
 *
 * Easer earnings are the split plus bonuses. A reimbursed job cost is paid to
 * the Easer but is never earnings (computeBookingFinancialSummary); it is
 * subtracted from platform gross once.
 */
export function summarizeFinanceMoney(financeRows = []) {
  const rows = financeRows || [];
  const customerRevenue = sum(rows, collectedCents);
  const salesTaxCollected = sum(rows, row => row.taxCollected);
  const processingFees = sum(rows, row => row.stripeFee);
  // Estimated only when a row's fee is an estimate: a period with no rows has
  // no fees, and nothing in it is estimated.
  const processingFeesEstimated = rows.some(row => row.stripeFeeIsActual !== true);
  let easerPayouts = 0;
  let easerBonuses = 0;
  let reimbursedJobCosts = 0;
  for (const row of rows) {
    const parts = easerCostParts(row);
    easerPayouts += parts.earnings;
    easerBonuses += parts.bonus;
    reimbursedJobCosts += parts.reimbursed;
  }
  const salesBeforeTax = customerRevenue - salesTaxCollected;
  const easerSplit = easerPayouts - easerBonuses;
  const commission = salesBeforeTax - easerSplit;
  return {
    customerRevenue,
    salesTaxCollected,
    salesBeforeTax,
    processingFees,
    processingFeesAllActual: !processingFeesEstimated,
    processingFeesEstimated,
    easerPayouts,
    easerBonuses,
    easerSplit,
    reimbursedJobCosts,
    commission,
    platformFee: commission - easerBonuses - reimbursedJobCosts,
    platformGrossProfit: customerRevenue - salesTaxCollected - processingFees - easerPayouts - reimbursedJobCosts,
    // Row by row, from what each row paid its Easer in total (payoutForProfit)
    // rather than from the parts above: the bridge checks itself against it.
    platformGrossFromRows: sum(rows, rowPlatformGross),
  };
}

/**
 * Commission to platform gross, in cents: commission (sales before tax less
 * the Easers' split) less Easer bonuses and reimbursed job costs is the
 * platform fee; the platform fee less processing fees is platform gross.
 * `ties` is true when those lines reach the row-by-row platform gross to the
 * cent; the page shows the lines only then.
 */
export function buildPlatformGrossBridge(money = {}) {
  const salesBeforeTaxCents = Number(money.salesBeforeTax || 0);
  const commissionCents = Number(money.commission || 0);
  const easerBonusCents = Number(money.easerBonuses || 0);
  const reimbursedJobCostsCents = Number(money.reimbursedJobCosts || 0);
  const platformFeeCents = Number(money.platformFee || 0);
  const processingFeesCents = Number(money.processingFees || 0);
  const platformGrossCents = Number(money.platformGrossProfit || 0);
  const rowsGrossCents = money.platformGrossFromRows == null ? platformGrossCents : Number(money.platformGrossFromRows);
  const share = cents => (salesBeforeTaxCents > 0 ? cents / salesBeforeTaxCents : 0);
  return {
    salesBeforeTaxCents,
    easerSplitCents: Number(money.easerSplit || 0),
    commissionCents,
    commissionShareOfSales: share(commissionCents),
    easerBonusCents,
    reimbursedJobCostsCents,
    platformFeeCents,
    platformFeeShareOfSales: share(platformFeeCents),
    processingFeesCents,
    processingFeesEstimated: money.processingFeesEstimated === true
      || (money.processingFeesEstimated == null && money.processingFeesAllActual === false),
    platformGrossCents,
    ties: commissionCents - easerBonusCents - reimbursedJobCostsCents === platformFeeCents
      && platformFeeCents - processingFeesCents === platformGrossCents
      && platformGrossCents === rowsGrossCents,
  };
}

// Gross margin is judged on sales before tax. The platform keeps
// getPlatformFeePct() of sales before tax, and card processing (charged on the
// tax-inclusive amount) comes out of it, so the fee less the card rate is the
// most an ordinary job keeps. The target is one point under that, rounded
// down to a whole percent, which leaves room for the fixed per-charge fee and
// small bonuses or goodwill: an ordinary month reaches it. It assumes the
// standard catalog fee; a custom quote priced at a lower fee
// (PLATFORM_FEE_PCT_RANGE) keeps less by design.
const GROSS_MARGIN_TARGET_ALLOWANCE = 0.01;

// The card rate, read off the canonical estimator (estimateStripeFeeCents in
// api/_source-of-truth.js) so there is one rate: the fee on 2N less the fee on
// N is N times the rate, the fixed part cancelling out.
function estimatorCardRate() {
  const n = 1_000_000;
  return (estimateStripeFeeCents(2 * n) - estimateStripeFeeCents(n)) / n;
}

export function grossMarginTarget({ feePct = getPlatformFeePct(false) } = {}) {
  const platformFeePct = Number(feePct) / 100;
  const cardShare = estimatorCardRate() * (1 + SALES_TAX_RATE);
  const ceilingPct = platformFeePct - cardShare;
  const targetPct = Math.max(0, Math.floor((ceilingPct - GROSS_MARGIN_TARGET_ALLOWANCE) * 100 + 1e-9) / 100);
  return {
    basis: 'sales_before_tax',
    platformFeePct,
    ceilingPct: Math.round(ceilingPct * 10000) / 10000,
    targetPct,
  };
}

/** 'on_target' | 'below_target' | 'loss' | 'no_sales'. */
export function grossMarginVerdict(marginPct, salesBeforeTaxCents, target = grossMarginTarget()) {
  if (!(Number(salesBeforeTaxCents) > 0)) return 'no_sales';
  const margin = Number(marginPct || 0);
  if (margin < 0) return 'loss';
  return margin >= target.targetPct ? 'on_target' : 'below_target';
}

/** Customer payments on a row: the card charge after refunds plus any gift card. */
function collectedCents(row) {
  return Number((row.netCollected ?? row.netCharged) || 0);
}

/**
 * What a row pays its Easer, in parts. total is payoutForProfit (the paid
 * amount, else what is owed); the reimbursed job cost comes out first, the
 * rest is earnings, of which the bonus is the owner-added part and the rest
 * is the Easer's split. The parts always add up to total.
 */
function easerCostParts(row) {
  const total = payoutForProfit(row);
  const reimbursed = Math.min(total, Math.max(0, Number(row.reimbursementCents || 0)));
  const earnings = total - reimbursed;
  const bonus = Math.min(earnings, Math.max(0, Number(row.easerBonusCents || 0)));
  return { total, reimbursed, earnings, bonus, split: earnings - bonus };
}

function rowPlatformGross(row) {
  return collectedCents(row)
    - Number(row.taxCollected || 0)
    - Number(row.stripeFee || 0)
    - payoutForProfit(row);
}

function payoutForProfit(row) {
  if (row.paidOut) return Number(row.payoutAmount || 0);
  // A refund hold does not erase contractor earnings. Until the owner reviews
  // the job, the canonical amount remains a potential liability and must stay
  // in profitability and reserve calculations.
  return Number(row.owed || 0);
}

function dollarsToCents(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}

function dollarsToNonnegativeCents(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0;
}

function sum(rows, fn) {
  return (rows || []).reduce((total, row) => total + Number(fn(row) || 0), 0);
}

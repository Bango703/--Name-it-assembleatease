// Full-length data for the owner layout guard (tests/e2e/owner-layout-zoom.spec.mjs).
//
// The owner's real dashboard on 2026-12-23: 1196 partners with 433 first emails
// written, 54 cases averaging 450.9 hours to resolve, nine-plus text
// conversations with a long thread and an AI suggestion, no gift cards sold,
// and the Financials figures from the screenshot ($1,131.06 platform gross).
// Long names, long notes and real-size counts, so a layout that only works on
// short sample data fails here instead of on the owner's screen.
//
// Where the server has a builder for a payload (cases, leads, market demand,
// finance, Easer notices) the payload is built by the server's own code, so
// the page renders a real server answer. Nothing here leaves this machine.
import { CASE_VIEWS, countCaseViews, summarizeOperationCases } from '../../../api/owner/cases.js';
import { computeLeadQueue } from '../../../api/_lead-queue.js';
import { supportHours } from '../../../api/_business-hours.js';
import { leadBoardPayload, leadNeedsYouAlert } from '../../../api/owner/live-ops.js';
import { demandRowTag, groupDemandOutcomes } from '../../../api/owner/market-demand.js';
import { PARTNER_KINDS, PARTNER_STAGES } from '../../../api/_partners.js';
import { createOwnerEaserNoticesHandler } from '../../../api/owner/easer-notices.js';
import { engagementServer, shadowRun } from './engagement-db.mjs';
import { createOwnerEaserCustomNoticeHandler } from '../../../api/owner/easer-custom-notice.js';
import { customNoticeDeliveryKey } from '../../../api/_easer-custom-notices.js';
import {
  buildEaserEarnings, buildMonthlySeries, buildPlatformGrossBridge, buildRevenueBreakdown,
  grossMarginTarget, grossMarginVerdict, summarizeFinanceMoney, summarizeLaborCosting,
} from '../../../api/owner/financial-dashboard.js';
import { financeChartFixtureRows } from '../../../scripts/lib/finance-chart-fixtures.mjs';

// Wednesday Dec 23, 2026, 10:00 AM Central.
export const NOW = new Date('2026-12-23T16:00:00Z');
const NOW_MS = NOW.getTime();
export const TODAY = '2026-12-23';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ago = ms => new Date(NOW_MS - ms).toISOString();
const ahead = ms => new Date(NOW_MS + ms).toISOString();
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pick = (list, i) => list[i % list.length];

// ── People and places ─────────────────────────────────────────────────────
const FIRST = ['Alexandria', 'Bartholomew', 'Christopher', 'Danielle', 'Evangeline', 'Francisco', 'Gwendolyn', 'Harrison', 'Isabella', 'Jonathan', 'Katherine', 'Leonardo', 'Maximiliano', 'Natalia', 'Oluwaseun', 'Priyanka', 'Quentin', 'Rosalind', 'Sebastian', 'Theodora'];
const LAST = ['Montgomery-Whitfield', 'Vandenberghe', 'Castellanos', 'Oyelaran-Brooks', 'Fitzgerald', 'Nakamura', 'Abernathy', 'Delacroix-Ruiz', 'Kowalczyk', 'Thorncastle', 'Washington', 'Villanueva', 'Hargreaves', 'Okonkwo', 'Lindqvist'];
const name = i => `${pick(FIRST, i)} ${pick(LAST, i * 7 + 3)}`;
const email = i => `${pick(FIRST, i).toLowerCase()}.${pick(LAST, i * 7 + 3).toLowerCase().replace(/[^a-z]/g, '')}${i}@example.test`;
// Different digit shapes on purpose: proportional digits give each number its own width.
const PHONES = ['5125550111', '7372114489', '8325550188', '2105559090', '5125551717', '9725550404', '4695558866', '5125550000', '7375553131', '2145556262'];
const phone = i => pick(PHONES, i);
const CITIES = ['Austin', 'Round Rock', 'Pflugerville', 'Cedar Park', 'Houston', 'San Antonio', 'Dallas', 'Georgetown', 'Leander', 'Sugar Land'];
const SERVICES = ['Furniture Assembly', 'TV Mounting', 'Smart Home Setup', 'Fitness Equipment Assembly', 'Office Furniture Assembly', 'Outdoor & Playsets', 'Custom quote'];
const STREETS = ['Barton Springs Rd', 'South Congress Ave', 'North Lamar Blvd', 'Westheimer Rd', 'Riverside Dr', 'Shoal Creek Blvd', 'Medical Pkwy', 'Research Blvd'];
const EASERS_NAMED = ['Phil Hawkins', 'Travis Gibson', 'Marisol Gutierrez-Alvarado', 'Demetrius Washington', 'Luis Munoz', 'Ana Lopez'];

// ── Bookings (Bookings, Today, Customers) ─────────────────────────────────
const STATUSES = ['pending', 'confirmed', 'completed', 'completed', 'cancelled', 'confirmed', 'declined', 'en_route', 'completed', 'arrived', 'in_progress', 'completed'];
function booking(i, over = {}) {
  const status = pick(STATUSES, i);
  return {
    id: u(1000 + i), ref: `AAE-${(0x5A3F + i * 7919).toString(36).toUpperCase().padStart(10, 'Q').slice(0, 10)}`,
    status, date: `2026-12-${String(1 + (i % 28)).padStart(2, '0')}`, time: pick(['8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM', '1:00 PM – 3:00 PM', '3:00 PM – 5:00 PM'], i),
    service: pick(SERVICES.slice(0, 6), i), service_city: pick(CITIES, i), service_zip: pick(['78701', '78664', '78660', '77002', '78205', '75201'], i),
    customer_name: name(i), customer_email: email(i), customer_phone: phone(i),
    address: `${1200 + i * 37} ${pick(STREETS, i)}, Apt ${100 + i}`,
    details: 'IKEA PAX wardrobe 2 m wide with sliding doors, two HEMNES dressers and a MALM bed frame with storage. Third floor, elevator in the next building over.',
    total_price: 14500 + i * 1375, tax_amount: Math.round((14500 + i * 1375) * 0.0761), created_at: ago((30 - (i % 28)) * DAY),
    assembler_name: status === 'pending' || status === 'declined' ? null : pick(EASERS_NAMED, i), assembler_id: status === 'pending' ? null : u(100 + (i % 6)),
    payment_status: status === 'completed' ? 'captured' : status === 'cancelled' ? 'canceled' : 'authorized',
    is_test_booking: false, ...over,
  };
}
const BOOKINGS = [
  ...Array.from({ length: 44 }, (_, i) => booking(i)),
  booking(60, { status: 'pending', date: TODAY, time: '8:00 AM – 10:00 AM' }),
  booking(61, { status: 'confirmed', date: TODAY, time: '10:00 AM – 12:00 PM' }),
  booking(62, { status: 'en_route', date: TODAY, time: '1:00 PM – 3:00 PM' }),
  booking(63, { status: 'completed', date: TODAY, time: '7:00 AM – 9:00 AM' }),
  booking(64, { status: 'confirmed', date: TODAY, time: '3:00 PM – 5:00 PM', service: 'Outdoor & Playsets', details: 'Backyard Discovery Skyfort II playset with the wave slide and the rock wall, plus a 10 by 12 cedar gazebo on an existing patio.' }),
  // Repeat customers: the same person twice.
  booking(65, { status: 'completed', customer_name: name(2), customer_email: email(2), customer_phone: phone(2) }),
  booking(66, { status: 'completed', customer_name: name(5), customer_email: email(5), customer_phone: phone(5) }),
  booking(67, { status: 'confirmed', customer_name: 'Owner Test Booking', customer_email: 'test@example.test', is_test_booking: true }),
];

// ── Finance (the owner's 2026-12-23 screenshot figures) ───────────────────
function finance() {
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
  const customerTotals = BOOKINGS.filter(b => b.status === 'completed').map(b => ({
    key: `email:${b.customer_email}`, completedJobs: BOOKINGS.filter(x => x.customer_email === b.customer_email && x.status === 'completed').length, paidCents: b.total_price,
  }));
  return {
    period: 'year',
    labels: { processingFees: 'actual_and_estimated' },
    assumptions: { reserveRate: 0.05 },
    summary: {
      ...money, ...labour, grossMarginPct, completedJobs: 13, averageJobValue: Math.round(money.customerRevenue / 13),
      grossProfitPerJob: Math.round(money.platformGrossProfit / 13), reworkRefundReserve: reserve, operatingExpenses: 18900,
      tipProcessingFees: 0, estimatedNetOperatingProfit: money.platformGrossProfit - reserve - 18900, activeEasers: 9,
      addOnAttachmentRate: 0.31, repeatCustomerRate: 0.08,
    },
    executiveOverview: {
      ...labour, platformGrossProfit: money.platformGrossProfit, totalCustomerRevenue: money.customerRevenue,
      grossMarginPct, completedJobs: 13, averageJobValue: Math.round(money.customerRevenue / 13),
      platformGrossProfitPerCompletedJob: Math.round(money.platformGrossProfit / 13),
      estimatedNetOperatingProfit: money.platformGrossProfit - reserve - 18900, addOnAttachmentRate: 0.31,
      addOnAttachmentRateSource: 'actual_booking_items', costedCompletedJobs: 4, operatingExpenses: 18900,
    },
    monthly: buildMonthlySeries(rows, { throughMonth: '2026-12' }),
    breakdown: buildRevenueBreakdown({ ...money, processingFeesEstimated: !money.processingFeesAllActual }),
    easerEarnings: buildEaserEarnings(rows),
    platformGrossBridge: buildPlatformGrossBridge(money),
    grossMarginTarget: { ...target, verdict: grossMarginVerdict(grossMarginPct, money.salesBeforeTax, target) },
    tips: { available: true, count: 1, customerPaidCents: 1000, paidToEasersCents: 1000, platformFeeCents: 0 },
    ledger: BOOKINGS.filter(b => b.status === 'completed' || b.status === 'cancelled').slice(0, 24).map((b, i) => ({
      bookingId: b.id, ref: b.ref, eventType: b.status === 'cancelled' ? 'cancellation_earnings' : 'completed_job', status: b.status,
      eventAt: ago((i + 1) * 3 * DAY), date: b.date, service: b.service, customerName: b.customer_name, easerName: b.assembler_name || 'Phil Hawkins',
      customerRevenue: b.total_price, salesTax: b.tax_amount, processingFee: Math.round(b.total_price * 0.031), easerPayout: Math.round(b.total_price * 0.62),
      reimbursedJobCosts: i === 3 ? 3000 : 0, platformGrossProfit: Math.round(b.total_price * 0.22), payoutStatus: pick(['paid', 'owed', 'paid', 'in_transit'], i), dataSource: 'ledger',
    })),
    customerTotals,
    serviceProfitability: SERVICES.slice(0, 6).map((service, i) => ({ service, completedJobs: 1 + (i % 4), revenue: 40000 + i * 9000, platformGross: 9000 + i * 2100, grossMarginPct: 0.21 + i * 0.01 })),
    expansionReadiness: {}, contractorTax: {}, clawbacks: { totalOwedCents: 0, items: [] },
    reconciliation: { mismatchedCount: 0, duplicateLedgerBookingCount: 0 },
  };
}

const EXPENSES = {
  expenses: [
    { id: u(1501), title: 'Website hosting and serverless functions (Pro plan)', vendor: 'Hosting provider', category: 'hosting', amount_cents: 2000, due_date: '2027-01-02', recurrence: 'monthly', status: 'upcoming' },
    { id: u(1502), title: 'General liability insurance, annual premium installment', vendor: 'Commercial insurer', category: 'insurance', amount_cents: 14700, due_date: '2027-01-15', recurrence: 'monthly', status: 'upcoming' },
    { id: u(1503), title: 'Google Ads, Houston campaign', vendor: 'Google', category: 'marketing', amount_cents: 31000, due_date: '2026-12-31', recurrence: 'monthly', status: 'upcoming' },
    { id: u(1504), title: 'Business phone numbers and texting', vendor: 'Carrier', category: 'software', amount_cents: 4200, due_date: '2026-12-01', payment_date: '2026-12-01', recurrence: 'monthly', status: 'paid' },
    { id: u(1505), title: 'Domain renewal', vendor: 'Registrar', category: 'hosting', amount_cents: 2400, due_date: '2026-11-20', payment_date: '2026-11-20', recurrence: 'annual', status: 'paid' },
  ],
};
const TAX = {
  periods: [
    { period: '2026-Q4', taxableSalesCents: 214000, taxCollectedCents: 16290, taxRefundedCents: 0, netLiabilityCents: 16290, statePortionCents: 13375, localPortionCents: 2915, remittedCents: 0, outstandingCents: 16290 },
    { period: '2026-Q3', taxableSalesCents: 178400, taxCollectedCents: 13580, taxRefundedCents: 1210, netLiabilityCents: 12370, statePortionCents: 10153, localPortionCents: 2217, remittedCents: 12370, outstandingCents: 0 },
    { period: '2026-Q2', taxableSalesCents: 63700, taxCollectedCents: 4850, taxRefundedCents: 0, netLiabilityCents: 4850, statePortionCents: 3981, localPortionCents: 869, remittedCents: 4850, outstandingCents: 0 },
  ],
  totals: { outstandingCents: 16290 }, remittancesAvailable: true,
  remittances: [{ date_remitted: '2026-10-19', filing_period: '2026-Q3', amount_cents: 12370, reference: 'WebFile 12-3456789-0', notes: 'Filed online, confirmation saved to the tax folder' }],
};
const EASER_PAY = {
  connectEnabled: true, ok: true, errors: [], availableCents: 2000, pendingCents: 13004,
  floor: { currentCents: 2000, enabled: false, baseCents: 2000, maxCents: 500000, lastChangeAt: null, lastRows: [] },
  owed: { ok: true, keptBack: false, count: 2, owedCents: 45237, rows: [
    { bookingId: 'b-luis', ref: 'AAE-JMVJPSQXFJ', easerName: 'Luis Munoz', dueCents: 35237, settlesAt: '2026-12-11T00:00:00Z', reason: 'waiting_funds', reasonLabel: 'Waiting for Stripe funds', drawsOnAvailable: true },
    { bookingId: 'b-new', ref: 'AAE-NEWPAY0001', easerName: 'Ana Lopez', dueCents: 10000, settlesAt: '2026-12-26T00:00:00Z', reason: 'in_hold_window', reasonLabel: 'Sends automatically', drawsOnAvailable: false },
  ] },
  shortfallCents: 33237, topups: { enabled: false, count: 0, open: [] }, nextRunAt: '2026-12-23T16:30:00Z',
};
// Payout ledger rows: a long email, a short one, and digit shapes of different
// widths, so the Call button's x is measured against contacts of every length.
const payoutEaser = (i, phoneNumber, shortEmail) => ({
  assembler_id: u(100 + i), id: u(100 + i), assembler_name: i < 6 ? EASERS_NAMED[i] : name(70 + i), assembler_tier: pick(['starter', 'professional', 'elite'], i),
  email: shortEmail || `${pick(FIRST, i + 3).toLowerCase()}.${pick(LAST, i + 5).toLowerCase().replace(/[^a-z]/g, '')}.payouts${i}@easer.example.test`, phone: phoneNumber,
  payout_method_preference: i === 2 ? 'zelle' : null, connect_onboarded: i !== 2, connect_payouts_ready: i !== 2,
  jobs: 3 + i, total_owed: 41000 + i * 1700, total_paid: 30000 + i * 1100, total_payable: 0, total_connect_pending: 11000 + i * 600, total_on_hold: 0,
  last_earning_date: ago((i + 2) * DAY), unpaid_jobs: [], account_closure_status: null,
});
const PAYOUTS = { easers: [payoutEaser(0, '5125551111'), payoutEaser(1, '2108880000', 'al@ex.test'), payoutEaser(2, '7374449696')], totals: { total_pending: 55237, total_pending_manual: 10000, total_payable: 10000, total_connect_pending: 45237, total_on_hold: 0, total_paid: 412300, jobs: 13 } };

// ── Live Ops and the Leads board (server-built lanes) ─────────────────────
function leadWorld() {
  const quoteBooking = {
    id: u(1), ref: 'AAE-QUOTEE2E01', status: 'pending', payment_status: 'not_required', payment_method_type: 'card',
    is_test_booking: false, service: 'Custom quote', details: 'Wall unit with three pieces, a 75 inch TV above the fireplace and a floating media console',
    customer_name: 'Tobias Fenwick-Alcantara', customer_email: 'toby@example.test', customer_phone: '+15125550111', service_city: 'Austin', service_zip: '78701',
    date: '2026-12-30', time: '10:00 AM – 12:00 PM', quote_sent_at: null, created_at: ago(3 * HOUR),
  };
  const sentQuote = { ...quoteBooking, id: u(2), ref: 'AAE-QUOTEE2E02', payment_status: 'quote_pending_approval', customer_name: 'Katherine Tran-Nakamura', quote_sent_at: ago(20 * HOUR), created_at: ago(30 * HOUR) };
  const contactCase = over => ({
    case_type: 'support', source: 'contact_form', source_ref: 'fixture', status: 'open', severity: 'normal',
    booking_id: null, customer_phone: null, created_by_type: 'customer', last_public_update_at: null, ...over, created_by_name: over.customer_name,
  });
  const cases = [
    contactCase({ id: u(11), case_ref: 'AAE-CS-E2EJOSH', subject: 'NordicTrack Commercial 2450 treadmill assembly in a second-floor home gym', description: 'Can you assemble a NordicTrack treadmill this week? Delivery comes Monday afternoon and the stairs are narrow.', customer_name: 'Joshua Brownstone', customer_email: 'josh.fixture@example.test', created_at: ago(3 * DAY) }),
    { ...contactCase({ id: u(12), case_ref: 'AAE-CS-E2EPHONE', source: 'system', source_ref: 'telnyx-ai:call-1', created_by_type: 'system', subject: 'Phone request', description: 'Topic: New service request\nSummary: Wants a 12 by 14 cedar gazebo built on a new paver patio\nCity: Austin\nZIP code: 78745', customer_name: 'Dana Leigh Oyelaran', customer_email: '', customer_phone: '+15125550100', created_at: ago(5 * HOUR) }), created_by_name: 'Sora (AI intake)' },
    contactCase({ id: u(13), case_ref: 'AAE-CS-E2EHELD', subject: 'Grow your business with more booked calls every week', description: 'We help businesses get more calls. Book a call this week.', customer_name: 'Samuel Pitchford', customer_email: 'sam@pitch.example.test', created_at: ago(2 * HOUR) }),
    contactCase({ id: u(14), case_ref: 'AAE-CS-E2EMARK', subject: 'Pricing and appointment in Fischer texas', description: 'I have a small outdoor playhouse for a 2 year old and a dome climbing structure I need put up. Can someone reach out to me to discuss and I can provide links to the two pieces.', customer_name: 'Mark', customer_email: 'mark.rowe.fixture@gmail.com', created_at: ago(7 * DAY) }),
  ];
  const risks = [{
    id: u(41), case_id: u(13), booking_id: null, market_request_id: null, intent: 'pitch', score: 65, level: 'hold',
    signals: [
      { code: 'sales_pitch', label: 'A sales pitch to us that asks for no service', points: 35, hard: false, evidence: '"Book a call"' },
      { code: 'repeat_sender', label: 'More than one request from this sender in 14 days', points: 30, hard: false, evidence: '2 requests from this address in 14 days.' },
    ],
    hold_expires_at: ahead(20 * HOUR), owner_verdict: null, superseded_at: null, created_at: ago(2 * HOUR),
  }];
  const startedQuotes = [{
    id: u(31), request_ref: 'MR-E2E1', source: 'quote_started', status: 'new', customer_name: 'Lindsay Phillips-Okonkwo', customer_email: 'lindsay@example.test', customer_phone: '',
    requested_service: 'Office Furniture Assembly', services: [], details: 'Six sit-stand desks, six task chairs and two conference tables for a new suite', city: 'Austin', zip_code: '78701', created_at: ago(5 * HOUR), last_contacted_at: null,
  }];
  const candidates = [{
    id: u(21), ref: 'AAE-WWWTOIWDQH', status: 'completed', payment_status: 'captured', payment_method_type: 'card', is_test_booking: false,
    customer_name: 'Bianca Rowe', customer_email: 'bianca.fixture@gmail.com', customer_phone: '+15125550123', service: 'Outdoor & Playsets', service_city: 'Fischer', service_zip: '78623',
    created_at: ago(6 * DAY), items: ['Swing set / backyard playset assembly', 'Monkey bars / climbing frame'], itemText: 'Swing set / backyard playset assembly / Monkey bars / climbing frame',
  }];
  return { bookings: [quoteBooking, sentQuote], cases, risks, startedQuotes, candidates };
}
function leads() {
  const w = leadWorld();
  return leadBoardPayload(computeLeadQueue({
    now: NOW_MS, hours: supportHours({}), ownerAddress: 'owner@example.test',
    bookings: w.bookings, cases: w.cases, caseEvents: [], startedQuotes: w.startedQuotes, candidates: w.candidates,
    risks: w.risks, proposals: [], migration145: { applied: true, missing: [] },
  }));
}
function liveOps() {
  const board = leads();
  const alert = leadNeedsYouAlert(board);
  return {
    businessDate: TODAY,
    summary: { leadsNeedYou: board.counts.needs_you, leadsOverdue: board.counts.overdue, leadsTotal: board.counts.total },
    alerts: [
      ...(alert ? [alert] : []),
      { severity: 'high', message: 'Outdoor & Playsets in Cedar Park on Dec 26 has no Easer, and the customer is waiting on a confirmed arrival window.', ref: 'AAE-L3LONGREF', action: 'dispatch', bookingId: u(13) },
      { severity: 'medium', message: 'The card hold for Fitness Equipment Assembly on Dec 29 ends before the appointment. Renew it from the booking.', ref: 'AAE-L6HOLD000', action: 'review_timeline', bookingId: u(16) },
    ],
    activeJobs: [
      { id: u(11), ref: 'AAE-L1ENROUTE', service: 'TV Mounting', _stage: 'en_route', _stage_date: TODAY, _stage_time: '9:00 AM', assembler_name: 'Marisol Gutierrez-Alvarado', customer_name: name(1) },
      { id: u(12), ref: 'AAE-L2SCHEDUL', service: 'Furniture Assembly', _stage: 'scheduled', _stage_date: TODAY, assembler_name: 'Demetrius Washington', customer_name: name(2) },
      { id: u(18), ref: 'AAE-L8ARRIVED', service: 'Outdoor & Playsets', _stage: 'arrived', _stage_date: TODAY, _stage_time: '8:00 AM', assembler_name: 'Phil Hawkins', customer_name: name(8) },
    ],
    todaySchedule: BOOKINGS.filter(b => b.date === TODAY && !b.is_test_booking).map(b => ({ id: b.id, ref: b.ref, service: b.service, time: b.time, status: b.status, customer_name: b.customer_name, assembler_name: b.assembler_name })),
    onlineEasers: [
      { id: u(21), full_name: 'Marisol Gutierrez-Alvarado', tier: 'professional', status: 'working', booking_stage: 'en_route', booking_accepted: true },
      { id: u(22), full_name: 'Demetrius Washington', tier: 'starter', status: 'available' },
      { id: u(23), full_name: 'Phil Hawkins', tier: 'elite', status: 'working', booking_stage: 'arrived', booking_accepted: true },
    ],
    unassigned: [{ id: u(13), ref: 'AAE-L3LONGREF', service: 'Outdoor & Playsets', date: '2026-12-26', customer_name: name(3) }],
    needsManual: [{ id: u(14), ref: 'AAE-L4MANUAL0', service: 'Smart Home Setup', date: '2026-12-28', customer_name: name(4), _dispatchState: 'needs_manual' }],
    awaitingDispatch: [{ id: u(15), ref: 'AAE-L5OFFERS0', service: 'TV Mounting', date: '2026-12-30', customer_name: name(5), _dispatchState: 'active_offers', dispatch_offered_at: ago(HOUR) }],
    pendingPayment: [{ id: u(16), ref: 'AAE-L6HOLD000', service: 'Fitness Equipment Assembly', date: '2026-12-29', customer_name: name(6), created_at: ago(6 * HOUR), payment_status: 'failed', stripe_payment_intent_id: 'pi_test' }],
    quoteNeedsPricing: [],
    offlineCount: 4,
    recentFailures: [
      { id: 'f1', at: ago(2 * HOUR), source: 'email', summary: 'Assignment email to an Easer bounced: the mailbox is full.', ref: 'AAE-L2SCHEDUL' },
    ],
    damageReports: [],
    leads: board,
  };
}
const QUOTE_AGENT = {
  success: true, ok: true, status: 200, enabled: true, webResearch: true, maxLeadsPerRun: 5, backfillDays: 14,
  paused: false, pauseKnown: true, pausedAt: null, autosend: { enabled: false, paused: true },
  caps: { runCap: '$0.50', dailyCap: '$5.00', dailyCapMicrousd: 5000000, searchesPerLead: 3 },
  missing145: false,
  state: 'On. Drafts are prepared for you; nothing is sent without your tap.',
  lastRun: { at: ago(5 * 60000), atLabel: 'Dec 23, 9:55 AM', status: 'success', records: 2, summary: 'Ran: 2 handled.' },
  today: {
    complete: true, total: '$1.31', quoteAgent: '$1.24', budgetUsed: false,
    runs: [
      { id: 'r1', agent: 'quote_agent', label: 'Quote draft for a NordicTrack treadmill request', statusLabel: 'Finished', startedLabel: '9:55 AM', cost: '$0.62', capped: true, fallbackServed: false },
      { id: 'r2', agent: 'quote_agent', label: 'Quote draft for an office furniture request', statusLabel: 'Finished', startedLabel: '9:15 AM', cost: '$0.62', capped: true, fallbackServed: false },
      { id: 'r3', agent: 'case_review', label: 'Case review', statusLabel: 'Finished', startedLabel: '8:40 AM', cost: '$0.07', capped: false, fallbackServed: true },
    ],
  },
  month: { total: '$18.40', runs: 64, byAgent: [{ label: 'Quote agent', runs: 41, cost: '$15.92' }, { label: 'Case review', runs: 23, cost: '$2.48' }] },
  drafts: { groups: [{ status: 'ready', label: 'Ready for you', rows: [
    { leadKey: `case:${u(11)}`, leadLabel: 'AAE-CS-E2EJOSH', updatedLabel: 'Dec 23, 9:55 AM' },
    { leadKey: `market_request:${u(31)}`, leadLabel: 'MR-E2E1', updatedLabel: 'Dec 23, 9:15 AM' },
  ] }] },
  notes: [],
};

// ── Messages ──────────────────────────────────────────────────────────────
const conv = (i, over = {}) => ({
  kind: 'sms', conversationId: `sms-${i}`, customerName: i % 4 === 3 ? null : name(20 + i), phone: `+1${pick(PHONES, i)}`,
  lastMessage: { at: ago((i + 1) * 47 * 60000), direction: i % 2 ? 'You to SMS' : 'SMS to you', body: i % 3 === 0
    ? 'Hi, the delivery window moved to Thursday afternoon. Can your Easer still come at 2 PM, or should we pick the next morning? The building needs the moving elevator reserved a day ahead.'
    : `Thanks, see you then. Gate code is ${4100 + i}.` },
  needsReply: i < 4, unreadForOwner: i < 3 ? i + 1 : 0, ...over,
});
const CONVERSATIONS = Array.from({ length: 11 }, (_, i) => conv(i));
const THREAD = Array.from({ length: 28 }, (_, i) => ({
  id: `m${i}`, direction: i % 2 ? 'outbound' : 'inbound', status: i % 2 ? 'delivered' : undefined,
  body: i % 5 === 0
    ? 'Hi, this is about the PAX wardrobe and the two dressers. The delivery window moved to Thursday afternoon. Can your Easer still come at 2 PM, or should we move it to Friday morning? The building needs the moving elevator reserved a day ahead and I have to tell the front desk by noon.'
    : i % 2 ? 'Thanks for letting us know. Thursday at 2 PM still works. We will text when the Easer is on the way.' : 'Great, thank you. The gate code is 4100 and parking is in visitor spot 12.',
  occurred_at: ago((28 - i) * 3 * HOUR),
}));
function smsThread(id) {
  const c = CONVERSATIONS.find(x => x.conversationId === id) || CONVERSATIONS[0];
  return {
    conversation: { id: c.conversationId, customer_name: c.customerName, phone: c.phone, bookings: { ref: 'AAE-PAXWARDROB' } },
    messages: id === 'sms-0' ? THREAD : THREAD.slice(-4),
    replyEligibility: { consentRecorded: true },
  };
}
const AI_SMS = {
  enabled: true, autoReply: false, waiting: [],
  drafts: [{ id: 'ai-sms-1', status: 'ready', audience: 'customer', routine: false, category: 'schedule', categoryLabel: 'Schedule change',
    summary: 'The customer asks whether the Thursday 2 PM visit still works after the delivery moved, and needs an answer before noon to reserve the elevator.',
    nextStep: 'Confirm Thursday at 2 PM with the assigned Easer, then reply.',
    draft: 'Hi, Thursday at 2 PM still works. Your Easer will text when on the way. Please reserve the moving elevator for 2 to 5 PM.' }],
};
const AI_CASE = {
  enabled: true, autoReply: false, waiting: [],
  drafts: [{ id: 'ai-case-1', status: 'ready', audience: 'customer', category: 'high', categoryLabel: 'High priority',
    summary: 'The customer reports a wobbling dresser drawer after the visit on Dec 18 and sent two photos. The Easer is booked solid until Monday.',
    nextStep: 'Offer a return visit on Monday morning.',
    draft: 'Hi, thank you for the photos. We can send your Easer back on Monday between 9 and 11 AM to adjust the drawer runners at no charge. Does that time work?',
    reviewNote: 'Confirm Monday with the Easer before sending.' }],
};

// ── Cases (54, average 450.9 hours to resolve) ────────────────────────────
const CASE_STATUSES = ['open', 'open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer', 'resolved', 'closed', 'resolved', 'closed', 'open', 'in_progress'];
const SEVERITIES = ['normal', 'high', 'critical', 'normal', 'low', 'high', 'normal'];
const CASE_TYPES = [['support', 'Support Request'], ['damage', 'Damage'], ['quality', 'Quality'], ['payment', 'Payment'], ['late_arrival', 'Late arrival'], ['no_show', 'No-show'], ['account', 'Account']];
const SUBJECTS = [
  'Drawer on the HEMNES dresser does not close flush after the visit',
  'Customer asks to move the appointment because the delivery truck is late',
  'An Easer tried to share a personal phone number in the booking chat',
  'TV mount looks slightly uneven above the fireplace',
  'Refund question about the cancellation fee on a rescheduled job',
  'Easer arrived 40 minutes after the end of the arrival window',
  'Applicant asks why the identity check link expired before finishing',
];
function caseRow(i) {
  const [type, typeLabel] = pick(CASE_TYPES, i);
  const status = pick(CASE_STATUSES, i);
  return {
    id: `c0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, case_ref: `AAE-CS-${(46656 + i * 977).toString(36).toUpperCase()}`, ref: `AAE-CS-${(46656 + i * 977).toString(36).toUpperCase()}`,
    status, severity: pick(SEVERITIES, i), case_type: type, type, typeLabel, statusLabel: status.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()),
    subject: pick(SUBJECTS, i), description: 'The customer wrote after the visit:\nThe left drawer of the HEMNES dresser sticks and does not close flush. I attached two photos. The rest of the bedroom set looks great.\nPlease let me know when someone can come back.',
    updatedAt: ago((i % 20) * 7 * HOUR + HOUR), created_at: ago((i % 30) * DAY + 2 * HOUR),
    resolved_at: status === 'resolved' ? ago(i * HOUR) : null, closed_at: status === 'closed' ? ago(i * HOUR) : null,
    customer: { name: name(40 + i), email: email(40 + i), phone: `+1${pick(PHONES, i)}` },
    easer: { name: pick(EASERS_NAMED, i), email: `${pick(EASERS_NAMED, i).split(' ')[0].toLowerCase()}@easer.example.test` },
    booking: { id: u(1000 + i), ref: BOOKINGS[i % 44].ref, service: BOOKINGS[i % 44].service },
    notifications: { attempts: 3, failed: i % 5 === 0 ? 1 : 0, needsAttention: i % 5 === 0, latest: { status: i % 5 === 0 ? 'failed' : 'delivered', ownerAction: i % 5 === 0 ? 'The email bounced. Check the address with the customer.' : null } },
    source: pick(['contact_form', 'booking_chat', 'system', 'easer_report'], i), customerStatus: { label: 'In Progress' },
    availableActions: [
      { action: 'acknowledge', label: 'Acknowledge', requiresConfirmation: false },
      { action: 'waiting_customer', label: 'Waiting for Customer', requiresConfirmation: false },
      { action: 'resolve', label: 'Resolve', requiresConfirmation: true },
    ],
  };
}
const CASES = Array.from({ length: 54 }, (_, i) => caseRow(i));
const CASE_EVENTS = Array.from({ length: 12 }, (_, i) => ({
  id: `ev${i}`, eventType: pick(['created', 'public_update', 'internal_note', 'status_changed'], i), event_type: pick(['created', 'public_update', 'internal_note', 'status_changed'], i),
  actor_type: pick(['customer', 'owner', 'system', 'easer'], i), actor_name: pick(['Customer', 'Owner', 'AI assistant', 'Phil Hawkins'], i),
  createdAt: ago((12 - i) * 9 * HOUR), created_at: ago((12 - i) * 9 * HOUR), summary: 'Case updated',
  note: 'Asked the Easer for his Monday availability and sent the customer two windows to choose from. Waiting on both.',
  public_message: i % 4 === 1 ? 'Thank you for the photos. We can come back Monday between 9 and 11 AM.' : null, metadata: {},
}));
function casesList(q) {
  const type = q.get('caseType') || 'all', severity = q.get('severity') || 'all', view = q.get('view') || 'all', status = q.get('status') || 'all';
  const narrowed = CASES.filter(r => (type === 'all' || r.case_type === type) && (severity === 'all' || r.severity === severity));
  const list = narrowed.filter(r => (CASE_VIEWS[view] || CASE_VIEWS.all)(r) && (status === 'all' || r.status === status));
  return { summary: summarizeOperationCases(CASES), views: countCaseViews(narrowed), resolution: { resolvedLast30Days: 26, avgHoursToResolve: 450.9 }, hiddenTestCases: 2, cases: list };
}

// ── Phone calls ───────────────────────────────────────────────────────────
const call = (i) => ({
  reference: `call-${i}`, direction: i % 6 === 5 ? 'outbound' : 'inbound', from: `+1${pick(PHONES, i)}`, to: '+15125550000',
  status: i < 30 ? 'completed' : 'no-answer', firstObservedAt: ago((i + 1) * 5 * HOUR), lastObservedAt: ago((i + 1) * 5 * HOUR - 300000),
  reviewState: i < 12 ? 'reviewed' : 'unreviewed', reviewed: i < 12, requestState: i < 4 ? 'saved' : 'none_found',
  complete: true, terminalObserved: true, notificationState: 'delivered', durationSeconds: 60 + i * 13, revision: 1,
  events: [{ at: ago((i + 1) * 5 * HOUR), label: 'Call answered by Sora' }], cases: i < 4 ? [{ id: CASES[i].id, ref: CASES[i].ref, subject: CASES[i].subject }] : [],
});
const CALLS = Array.from({ length: 36 }, (_, i) => call(i));

// ── Easers and the waitlist ───────────────────────────────────────────────
const easer = (i, status) => ({
  id: u(100 + i), full_name: i < 6 ? EASERS_NAMED[i] : name(70 + i), email: `easer${i}@easer.example.test`, phone: pick(PHONES, i), status,
  tier: status === 'active' ? pick(['starter', 'professional', 'elite'], i) : null, application_status: status === 'pending' ? 'applied' : 'approved',
  created_at: ago((90 - i) * DAY), completed_jobs: i * 2, identity_verified: true, city: pick(CITIES, i), zip: pick(['78701', '78664', '77002', '78205'], i),
  services: SERVICES.slice(0, 1 + (i % 6)), rating: 4.6 + (i % 4) / 10,
  readiness: { requirementsVerified: true, offerStatus: 'ready', jobTextsEnabled: i % 4 !== 0 },
});
const ID_STEP = {
  stage: 'started_not_finished', label: 'Started, not finished', sentence: 'Started the ID check and stopped.',
  remindable: true, retryReason: null, remindersSent: 1, remindersTotal: 3, lastReminderAt: ago(DAY), nextReminderAt: ahead(DAY), linkWorksUntil: ahead(2 * DAY), ownerAction: null,
};
const ASSEMBLERS = [...Array.from({ length: 22 }, (_, i) => easer(i, 'active')),
  { ...easer(30, 'pending'), identity_verified: false, identityStep: ID_STEP }, easer(31, 'pending'), easer(32, 'suspended')];
const WL_STATUS = i => (i < 15 ? 'pending' : i < 25 ? 'invited' : 'applied');
const WAITLIST = Array.from({ length: 34 }, (_, i) => ({
  id: 500 + i, name: name(90 + i), email: email(90 + i), phone: pick(PHONES, i), city: pick(CITIES, i), state: 'TX', zip: pick(['78701', '77002', '78205', '75201'], i),
  inDispatchArea: i % 5 !== 4, status: WL_STATUS(i), created_at: ago((40 - i) * DAY), source: pick(['website', 'easer-jobs-houston-tx', 'referral'], i),
}));

// ── Partners (1196 on the list, 433 first emails written) ─────────────────
const PARTNER_NAMES = [
  'The Domain at Northshore Luxury Apartments', 'Keller Williams Realty Austin Southwest', 'Two Men and a Truck Round Rock and Georgetown',
  'Greystar Property Management Central Texas', 'Mueller Lakeside Residences', 'Compass Real Estate Westlake Hills', 'Rooms To Go Furniture Outlet Pflugerville',
  'Camden Rainey Street Apartments', 'Bellhop Moving Houston Heights', 'RPM Living Property Management',
];
const STAGE_AT = i => (i < 900 ? 'to_contact' : i < 1120 ? 'contacted' : i < 1160 ? 'interested' : i < 1180 ? 'partner' : 'not_a_fit');
function partnerRow(i) {
  const kind = pick(PARTNER_KINDS, i).id;
  return {
    id: u(20000 + i), name: i < PARTNER_NAMES.length ? PARTNER_NAMES[i] : `${pick(PARTNER_NAMES, i)}, ${pick(STREETS, Math.floor(i / PARTNER_NAMES.length))} ${Math.floor(i / 80) + 1}`, kind, city: pick(CITIES, i), stage: STAGE_AT(i), rank: i + 1,
    phone: `(${pick(['512', '737', '832', '210'], i)}) 555-${String(1000 + (i % 9000)).slice(-4)}`, email: `leasing${i}@partner.example.test`,
    website: `https://www.${pick(PARTNER_NAMES, i).toLowerCase().replace(/[^a-z]+/g, '')}.example.test/contact-us?utm_source=maps`,
    address: `${200 + i} ${pick(STREETS, i)}, ${pick(CITIES, i)}, TX ${pick(['78701', '78664', '77002', '78205'], i)}`,
    rating: 3.9 + (i % 11) / 10, reviewCount: 40 + i, mapsUrl: 'https://maps.example.test/place',
    bookings: i >= 1160 && i < 1180 ? 2 : 0, completedJobs: i >= 1160 && i < 1180 ? 1 : 0, bookingRefs: i >= 1160 && i < 1180 ? ['AAE-PARTNER001', 'AAE-PARTNER002'] : [],
    bookingLink: `https://www.assembleatease.com/book?utm_source=partner&utm_medium=referral&utm_campaign=p-${(1679616 + i).toString(36)}`,
    social: i % 3 ? ['https://www.facebook.com/example', 'https://www.instagram.com/example'] : [], notes: i % 7 ? '' : 'Spoke with the leasing manager. Wants a one-page flyer for the move-in packet and a code for residents.',
    history: [{ at: ago(10 * DAY), event: 'added' }, { at: ago(4 * DAY), event: 'stage', from: 'to_contact', to: 'contacted' }, { at: ago(2 * DAY), event: 'contact' }],
    followUpOn: i < 6 ? '2026-12-21' : i < 30 ? '2026-12-28' : null, lastContactedOn: i >= 900 && i < 912 ? '2026-12-21' : null, source: i % 50 ? 'seed' : 'manual',
    account: i === 0 ? { status: 'active', discountPct: 10, code: 'DOMAINNORTH', link: 'https://www.assembleatease.com/book?account=DOMAINNORTH',
      report: { jobs: 6, completed: 4, open: 1, cancelled: 1, chargedCents: 128450, platformFeeCents: 35211, easerPayCents: 79640, netEstimateCents: 31009, taxCents: 9120, refundedCents: 0, processingFeeCents: 4202, estimatedFeeJobs: 1, unpaidCompleted: 0, bookings: [] } } : null,
  };
}
const PARTNERS = Array.from({ length: 1196 }, (_, i) => partnerRow(i));
const PARTNER_DATA = {
  tableMissing: false, seedAvailable: 0, seedImported: true, bookingCountsAvailable: true,
  stages: PARTNER_STAGES, kinds: PARTNER_KINDS, partners: PARTNERS,
  accounts: { columnsReady: true, enabled: true },
  summary: { weeklyTarget: 10, contactedThisWeek: PARTNERS.slice(900, 912).map(p => p.id), followUpDue: PARTNERS.slice(0, 6).map(p => p.id) },
};
const OUTREACH_STEPS = ['intro', 'follow_up_1', 'follow_up_2', 'reply', 'inbound'];
const PARTNER_OUTREACH = {
  ready: true, paused: false, sendingWindow: true,
  mailbox: { connected: true, signedIn: true, address: 'partners@assembleatease.com' },
  today: { sent: 12, cap: 40 }, introsWaiting: 433,
  counts: { new: 612, ready: 433, active: 96, replied: 7, finished: 21, no_email: 18, not_a_fit: 5, opted_out: 3, bounced: 1 },
  needsYou: [
    { id: PARTNERS[1120].id, name: PARTNERS[1120].name, city: 'Austin', lastReplyAt: ago(3 * HOUR) },
    { id: PARTNERS[1121].id, name: PARTNERS[1121].name, city: 'Houston', lastReplyAt: ago(26 * HOUR) },
  ],
  recent: Array.from({ length: 18 }, (_, i) => {
    const step = pick(OUTREACH_STEPS, i);
    return {
      id: `po-${i}`, partnerName: PARTNERS[900 + i].name, direction: step === 'inbound' ? 'in' : 'out', step, status: i === 7 ? 'failed' : 'sent',
      classification: step === 'inbound' ? pick(['interested', 'question', 'not_now', 'auto_reply'], i) : null,
      subject: 'Assembly help for your new residents', body: 'Hello,\n\nWe assemble furniture, mount TVs and set up smart home devices for people moving in. Residents book online with a flat price.\n\nThe AssembleAtEase Team',
      sent_at: ago(i * 2 * HOUR), received_at: step === 'inbound' ? ago(i * 2 * HOUR) : null, created_at: ago(i * 2 * HOUR), error: i === 7 ? 'The mailbox refused the address.' : null,
    };
  }),
};
const PARTNER_THREAD = { messages: [
  { step: 'intro', status: 'sent', direction: 'out', sent_at: ago(4 * DAY), subject: 'Assembly help for your new residents', body: 'Hello,\n\nWe assemble furniture, mount TVs and set up smart home devices for people moving in. Residents book online with a flat price, and your office gets a code for a resident discount.\n\nThe AssembleAtEase Team' },
  { step: 'follow_up_1', status: 'draft', direction: 'out', send_after: ahead(DAY), subject: 'Following up: assembly for move-ins', body: 'Hello again,\n\nA quick follow-up on assembly help for new residents.\n\nThe AssembleAtEase Team' },
] };

// ── Gift cards: none sold yet (the owner's screen) ────────────────────────
const GIFT = {
  enabled: true, configured: true, cards: [],
  summary: { soldCount: 0, soldCents: 0, giftCardCount: 0, moveInPassCount: 0, outstandingPaidCents: 0, outstandingBonusCents: 0, redeemedCents: 0, undelivered: 0, activePriority: 0, voided: 0 },
};

// ── Reviews, photos, marketing, site chat ─────────────────────────────────
const REVIEWS = Array.from({ length: 23 }, (_, i) => ({
  id: u(900 + i), rating: i < 15 ? 5 : 4, approved: i < 18, customer_name: name(110 + i), service: pick(SERVICES.slice(0, 6), i), created_at: ago(i * 3 * DAY),
  body: i % 3 ? 'Arrived on time, assembled the PAX wardrobe and both dressers, anchored them to the wall and took every box to the recycling room. Careful, quick and friendly.' : '',
  is_test: false,
}));
// The Reviews panel's other two lists, full length: reviews that did not save
// (api/_review-attempts.js) and review status by job (api/_review-asks.js).
const REVIEW_EASERS = [{ id: u(140), name: name(140), role: 'lead' }, { id: u(141), name: name(141), role: 'lead' }, { id: u(142), name: name(142), role: 'helper' }];
const NOT_SAVED_REASONS = [
  ['link_expired', 'The secure review link had expired.', 'send_link', true],
  ['email_mismatch', 'The email on the link does not match the booking.', 'send_link', true],
  ['save_failed', 'Our server could not save the review.', 'send_link', false],
  ['not_completed', 'The job was not marked completed.', 'complete_job', false],
];
const NOT_SAVED = NOT_SAVED_REASONS.map(([reason, reasonText, next, canSend], i) => ({
  bookingId: u(960 + i), ref: BOOKINGS[i].ref, service: BOOKINGS[i].service, customer: name(160 + i),
  easers: i === 2 ? [REVIEW_EASERS[0], REVIEW_EASERS[2]] : [REVIEW_EASERS[i % 2]],
  reason, reasonText, next, nextText: next === 'send_link' ? 'Send a new review link.' : 'Mark the job completed, then send a review link.',
  firstAt: ago((i + 2) * DAY), lastAt: ago(i * 5 * HOUR + HOUR), occurrences: 1 + i, channels: i === 1 ? ['app', 'web'] : ['web'],
  canSend, blockedReason: canSend || next !== 'send_link' ? null : 'This customer was asked 3 times. No more review requests can be sent.',
  caseWarning: null, asks: 1, maxAsks: 3, resend: true,
}));
NOT_SAVED.push({ bookingId: null, ref: null, service: null, customer: null, easers: [], reason: 'booking_not_found', reasonText: 'The booking reference matched no booking.', next: 'none', nextText: 'No booking to follow up.', firstAt: ago(3 * DAY), lastAt: ago(2 * DAY), occurrences: 2, channels: ['web'], canSend: false, blockedReason: null, caseWarning: null, asks: null, maxAsks: null, resend: false });
const JOB_STATES = ['reviewed', 'waiting', 'held', 'due', 'not_sent', 'asks_used', 'window_closed', 'waiting', 'reviewed', 'waiting', 'reviewed', 'not_sent', 'waiting', 'reviewed'];
const JOB_LABELS = { reviewed: 'Reviewed', held: 'Held by an open case', due: 'Request due', waiting: 'Waiting for the next request', not_sent: 'Not sent', asks_used: 'No automatic request left', window_closed: 'Request window closed' };
const BY_JOB = JOB_STATES.map((state, i) => ({
  bookingId: u(980 + i), ref: BOOKINGS[i % BOOKINGS.length].ref, service: pick(SERVICES.slice(0, 6), i), customer: name(180 + i),
  completedAt: ago((i * 4 + 2) * DAY), easers: i % 5 === 2 ? [REVIEW_EASERS[0], REVIEW_EASERS[2]] : [REVIEW_EASERS[i % 2]],
  state, label: JOB_LABELS[state], asks: state === 'reviewed' ? 1 : i % 3, lastAskedAt: i % 3 ? ago((i + 1) * DAY) : null,
  nextAskAt: state === 'waiting' || state === 'due' ? ago(-(i + 1) * DAY) : null,
  reason: state === 'not_sent' ? 'the customer unsubscribed from these emails' : null, caseRef: state === 'held' ? 'CASE-LAYOUT01' : null,
  review: state === 'reviewed' ? { rating: 5 - (i % 2), at: ago(i * DAY), approved: true } : null,
  canSend: state === 'held' || state === 'asks_used' || state === 'window_closed', blockedReason: state === 'not_sent' ? null : null,
  caseWarning: state === 'held' ? 'This booking has an open case (CASE-LAYOUT01). The automatic request waits until it closes.' : null, resend: i % 3 > 0,
}));
const REVIEW_DATA = {
  reviews: REVIEWS, summary: { total: 23, average: 4.65, fiveStar: 15, hidden: 5, testExcluded: 0 },
  notSaved: { rows: NOT_SAVED, resolvedLater: 1, windowDays: 30, error: null },
  byJob: { rows: BY_JOB, easers: REVIEW_EASERS.map((e, i) => ({ id: e.id, name: e.name, jobs: 4 + i })), easerId: null, windowDays: 60, truncated: false, error: null },
};
const PHOTO_STATE = i => (i < 7 ? 'available' : i < 11 ? 'collected' : 'on_website');
const PHOTOS = {
  photos: Array.from({ length: 14 }, (_, i) => ({ id: u(1100 + i), bookingRef: BOOKINGS[i].ref, service: BOOKINGS[i].service, city: BOOKINGS[i].service_city, date: BOOKINGS[i].date, previewUrl: null, state: PHOTO_STATE(i), websiteService: PHOTO_STATE(i) === 'on_website' ? 'tv-mounting' : null, suggestedServices: ['tv-mounting', 'furniture-assembly'] })),
  counts: { available: 7, collected: 4, onWebsite: 3 },
  services: { 'tv-mounting': 'TV Mounting', 'furniture-assembly': 'Furniture Assembly' }, checklist: ['Finished work in good light', 'No faces, no house numbers', 'The whole item in frame'],
};
const SITE_CHAT = {
  hours: 48, summary: { conversations: 4, totalMessages: 22 },
  conversations: Array.from({ length: 4 }, (_, i) => ({
    conversationId: `sc-${i}`, visitorLabel: `Visitor ${i + 1} from Austin`, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)',
    paths: ['/tv-mounting-austin-tx', '/book'], startedAt: ago((i + 1) * 5 * HOUR), lastAt: ago((i + 1) * 5 * HOUR - 600000), messageCount: 6, userMessageCount: 3, assistantMessageCount: 3,
    preview: 'Do you mount a 77 inch TV on a brick fireplace, and do I need to buy the mount first?',
    messages: [
      { role: 'user', body: 'Do you mount a 77 inch TV on a brick fireplace, and do I need to buy the mount first?', createdAt: ago((i + 1) * 5 * HOUR) },
      { role: 'assistant', body: 'Yes. Our pros mount on brick with masonry anchors. You supply the mount; the pro brings the tools.', createdAt: ago((i + 1) * 5 * HOUR - 60000) },
    ],
  })),
};

// ── Market demand (server tags and outcome groups) ────────────────────────
function marketDemand() {
  const ready = { id: 'e1', recordType: 'easer', name: 'Marisol Gutierrez-Alvarado', status: 'active', applicationStatus: 'approved', city: 'Austin', state: 'TX', zip: '78701', lat: 30.2711, lng: -97.7437, radiusMiles: 50, eligible: true, isAvailable: true, missingItems: [] };
  const held = { id: 'e2', recordType: 'easer', name: 'Demetrius Washington', status: 'active', applicationStatus: 'approved', city: 'Houston', state: 'TX', zip: '77002', lat: 29.7559, lng: -95.3573, radiusMiles: 25, eligible: false, isAvailable: false, missingItems: ['Current contractor agreement'] };
  const waiting = { id: 'w1', recordType: 'waitlist', name: 'Casey Waiting', status: 'pending', city: 'Lubbock', state: 'TX', zip: '79401', lat: 33.5862, lng: -101.8467, radiusMiles: null };
  const b = (ref, over) => ({ id: ref, bookingId: ref, requestRef: ref, recordType: 'booking', status: 'confirmed', outcome: 'open', customerName: name(130), requestedService: 'Furniture Assembly', requestedDate: '2026-12-28', estimatedRevenue: 22835, ...over });
  const austin = [
    b('AAE-AUS00001', { city: 'Austin', zip: '78704', lat: 30.2433, lng: -97.7659 }),
    b('AAE-AUS00002', { city: 'Round Rock', zip: '78664', lat: 30.5148, lng: -97.6681, status: 'cancelled', outcome: 'closed' }),
    { id: 'r1', requestRef: 'MR-AUS0003', recordType: 'request', status: 'new', customerName: name(131), city: 'Austin', zip: '78745', lat: 30.2072, lng: -97.7997, requestedService: 'TV Mounting', estimatedRevenue: null },
  ];
  const houston = [b('AAE-HOU00001', { city: 'Katy', zip: '77449', lat: 29.8352, lng: -95.7343, needsManualDispatch: true, requestedService: 'Outdoor & Playsets' })];
  for (const row of [...austin, ...houston]) row.tag = demandRowTag(row);
  const supply = (all, readyRows, extra = {}) => ({ all, approved: all, ready: readyRows, online: readyRows.filter(r => r.isAvailable), pending: [], waitlist: [], reviewRecords: [], ...extra });
  const market = (key, label, status, over) => ({
    marketKey: key, marketLabel: label, city: label, state: 'TX', isActiveMarket: true, coverageKnown: true, activationStatus: status,
    requestCount: 0, bookedCount: 0, unbookedCount: 0, manualDispatchCount: 0, potentialRevenue: null, pricedRequestCount: 0,
    topServices: [], requestedZips: [], demandRows: [], totalEasers: 0, approvedEasers: 0, readyEasers: 0, waitlistEasers: 0,
    supplyRows: supply([], []), point: null, ...over,
  });
  return {
    generatedAt: NOW.toISOString(), supplyAvailable: true, waitlistAvailable: true,
    sourceStatus: { easers: 'available', waitlist: 'available', bookings: 'available', requests: 'available' },
    summary: { demandSignals: 4, bookedDemand: 3, unbookedDemand: 1, manualDispatchDemand: 1, readyEasers: 1, ownerActionRequired: 2 },
    markets: [
      market('central_texas', 'Austin / Central Texas', 'LIMITED COVERAGE', { requestCount: 3, bookedCount: 2, unbookedCount: 1, potentialRevenue: 45670, pricedRequestCount: 2,
        topServices: [{ service: 'Furniture Assembly', count: 2 }], requestedZips: ['78664', '78704', '78745'], demandRows: austin, outcomeGroups: groupDemandOutcomes(austin),
        totalEasers: 1, approvedEasers: 1, readyEasers: 1, supplyRows: supply([ready], [ready]), point: { lat: 30.3218, lng: -97.7446 } }),
      market('houston', 'Houston area', 'OWNER ASSIGNMENT', { requestCount: 1, bookedCount: 1, manualDispatchCount: 1, demandRows: houston, outcomeGroups: groupDemandOutcomes(houston),
        totalEasers: 1, approvedEasers: 1, readyEasers: 0, supplyRows: supply([held], []), point: { lat: 29.8352, lng: -95.7343 } }),
      market('lubbock', 'Lubbock area', 'COVERAGE NEEDED', { waitlistEasers: 1, supplyRows: supply([], [], { waitlist: [waiting] }), point: { lat: 33.5862, lng: -101.8467 } }),
      market('el_paso', 'El Paso and Far West Texas', 'COVERAGE NEEDED'),
    ],
    summaryRows: {
      demand: [...austin, ...houston], bookings: [austin[0], austin[1], houston[0]], unbooked: [austin[2]],
      manualAssignment: [houston[0]], ready: [ready], approved: [ready, held], allEasers: [ready, held], pending: [],
      waitlist: [waiting], reviewRecords: [], priced: [],
    },
    warnings: ['1 demand signal has no usable city or state.'],
  };
}

// ── Easer notices (the real handler over an in-memory database) ───────────
function noticesServer() {
  const profile = (n, full, over = {}) => ({ id: u(n), role: 'assembler', status: 'active', full_name: full, email: `easer${n}@mail.co`, account_closure_status: null, stripe_connect_payouts_enabled: true, is_demo_account: false, ...over });
  const tables = {
    profiles: [profile(1, 'Marcus Reed'), profile(2, 'Ana Lopez'), profile(3, 'Rafael Ibarra'), profile(4, 'Marisol Gutierrez-Alvarado')],
    bookings: [{ assembler_id: u(1), status: 'completed', completed_at: '2026-08-01T00:00:00Z', is_test_booking: false }],
    notification_log: [],
  };
  const match = (row, [op, col, val]) => (op === 'eq' ? row[col] === val : op === 'in' ? val.includes(row[col]) : op === 'gte' ? String(row[col] ?? '') >= String(val) : true);
  const sb = {
    from(table) {
      const q = { filters: [], head: false };
      const b = {
        select(_c, opts) { q.head = !!opts?.head; return b; },
        eq(c, v) { q.filters.push(['eq', c, v]); return b; },
        in(c, v) { q.filters.push(['in', c, v]); return b; },
        gte(c, v) { q.filters.push(['gte', c, v]); return b; },
        lt() { return b; }, not() { return b; }, order() { return b; }, limit() { return b; },
        then(resolve, reject) {
          const rows = (tables[table] || []).filter(row => q.filters.every(f => match(row, f)));
          return Promise.resolve(q.head ? { count: rows.length, error: null } : { data: rows, error: null }).then(resolve, reject);
        },
      };
      return b;
    },
  };
  const handler = createOwnerEaserNoticesHandler({
    getSb: () => sb, verify: () => true, send: async () => ({ ok: true }),
    acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
    log: async () => ({ ok: true }), record: async () => ({ ok: true }), now: () => NOW,
    audienceDeps: {
      isStripeConnectEnabled: () => true,
      loadContractorTaxYear: async () => ({ available: true, easers: [{ assemblerId: u(1), stripePaidCents: 250000, ytdPaidCents: 250000, tipCents: 0, ytdReimbursedCents: 0 }] }),
    },
  });
  return async () => {
    const out = { status: 200, body: null };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(body) { out.body = body; return res; } };
    await handler({ method: 'GET', headers: {}, body: undefined }, res);
    return out.body;
  };
}

// ── Notices the owner wrote (the real handler over an in-memory database) ─
// Three sent notices with long subjects, one of them read back from
// notification_log by each Easer's key, so the history table and an opened
// notice render real server answers.
export const CUSTOM_NOTICE_IDS = [u(9101), u(9102), u(9103)];
function customNoticesServer() {
  const profile = (n, full, over = {}) => ({ id: u(n), role: 'assembler', status: 'active', full_name: full, email: `easer${n}@mail.co`, account_closure_status: null, is_demo_account: false, ...over });
  const people = [
    profile(1, 'Marcus Reed'), profile(2, 'Ana Lopez'), profile(3, 'Rafael Ibarra'), profile(4, 'Marisol Gutierrez-Alvarado'),
    profile(5, 'Oluwaseun Okonkwo-Lindqvist'), profile(6, 'Theodora Vandenberghe', { status: 'suspended' }),
    profile(7, 'Demo Reviewer', { is_demo_account: true }), profile(8, 'Test Easer', { email: 'testeaser@assembleatease.com' }),
    profile(9, 'Closed Account Person', { account_closure_status: 'completed' }), profile(10, 'Your Own Easer Account', { is_owner: true }),
  ];
  const sentAt = ms => new Date(NOW_MS - ms).toISOString();
  const notices = [
    { id: CUSTOM_NOTICE_IDS[0], subject: 'Holiday hours and the week after Christmas: what to expect for offers, payouts and customer messages', audience: 'active', status: 'sent', revision: 1, created_at: sentAt(2 * DAY), updated_at: sentAt(2 * DAY), sent_started_at: sentAt(2 * DAY), sent_finished_at: sentAt(2 * DAY - 60_000), sent_count: 4, retrying_count: 0, cannot_send_count: 1,
      body: 'We are open every day between Christmas and New Year, except Christmas Day.\n\nOffers come in as usual. If you are taking time off, switch to Offline in your dashboard and you will not receive offers until you switch back to Online.\n\nThank you for the care you bring to every home.' },
    { id: CUSTOM_NOTICE_IDS[1], subject: 'New photo checklist for completed jobs', audience: 'active_and_suspended', status: 'sent', revision: 1, created_at: sentAt(9 * DAY), updated_at: sentAt(9 * DAY), sent_started_at: sentAt(9 * DAY), sent_finished_at: sentAt(9 * DAY - 120_000), sent_count: 6, retrying_count: 0, cannot_send_count: 0,
      body: 'Please take one photo of the finished item and one of the cleared work area before you mark a job done.' },
    { id: CUSTOM_NOTICE_IDS[2], subject: 'Parking downtown on game days', audience: 'active', status: 'sent', revision: 1, created_at: sentAt(20 * DAY), updated_at: sentAt(20 * DAY), sent_started_at: sentAt(20 * DAY), sent_finished_at: sentAt(20 * DAY - 30_000), sent_count: 5, retrying_count: 0, cannot_send_count: 0,
      body: 'On game days, allow extra time for parking downtown.' },
  ];
  const log = [u(1), u(2), u(3), u(4)].map(id => ({ channel: 'email', notification_key: customNoticeDeliveryKey(CUSTOM_NOTICE_IDS[0], id), recipient_user_id: id, status: 'provider_accepted', sent_at: sentAt(2 * DAY - 30_000) }));
  log.push({ channel: 'email', notification_key: customNoticeDeliveryKey(CUSTOM_NOTICE_IDS[0], u(5)), recipient_user_id: u(5), status: 'bounced', error_text: 'bounced' });
  const tables = { profiles: people, easer_custom_notices: notices, notification_log: log, platform_schema_state: [{ migration_number: 154 }] };
  const match = (row, [op, col, val]) => (op === 'eq' ? row[col] === val : op === 'in' ? val.includes(row[col]) : true);
  const sb = {
    from(table) {
      const q = { filters: [], one: false, order: null, limit: null };
      const b = {
        select() { return b; }, not() { return b; }, gte() { return b; }, lt() { return b; },
        eq(c, v) { q.filters.push(['eq', c, v]); return b; },
        in(c, v) { q.filters.push(['in', c, v]); return b; },
        order(c, o) { q.order = [c, o]; return b; },
        limit(n) { q.limit = n; return b; },
        maybeSingle() { q.one = true; return b; },
        single() { q.one = true; return b; },
        then(resolve, reject) {
          let rows = (tables[table] || []).filter(row => q.filters.every(f => match(row, f)));
          if (q.order) rows = [...rows].sort((a, z) => (String(a[q.order[0]]) < String(z[q.order[0]]) ? 1 : -1));
          if (q.limit != null) rows = rows.slice(0, q.limit);
          return Promise.resolve({ data: q.one ? (rows[0] || null) : rows, error: null }).then(resolve, reject);
        },
      };
      return b;
    },
  };
  const handler = createOwnerEaserCustomNoticeHandler({
    getSb: () => sb, verify: () => true, send: async () => ({ ok: true }),
    acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
    log: async () => ({ ok: true }), record: async () => ({ ok: true }), now: () => NOW,
    checkBlock: async () => ({ blocked: false }), budget: async () => ({ ceiling: 1000, remaining: 1000 }),
  });
  return async searchParams => {
    const out = { status: 200, body: null };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(body) { out.body = body; return res; } };
    await handler({ method: 'GET', headers: {}, query: Object.fromEntries(searchParams || []), body: undefined }, res);
    return out.body;
  };
}

// ── The route table ───────────────────────────────────────────────────────
/** Every GET the owner page makes, answered with full-length data. POSTs get {}, except Communications, which runs its real handler. */
export function createOwnerLayoutApi() {
  const FINANCE = finance();
  const LIVE = liveOps();
  const MARKET = marketDemand();
  const notices = noticesServer();
  const customNotices = customNoticesServer();
  // Communications runs the real engagement handler over an in-memory database (invented people).
  const engagement = engagementServer({ modes: { customer_seasonal: 'shadow', customer_care_check_in: 'live' }, tables: { engagement_runs: [shadowRun()] } });
  const fixed = {
    '/api/owner/session': { token: 'e2e-session' },
    '/api/booking/list': { bookings: BOOKINGS, count: BOOKINGS.length },
    '/api/owner/financial-dashboard': FINANCE,
    '/api/owner/live-ops': LIVE,
    '/api/owner/quote-agent': QUOTE_AGENT,
    '/api/assembler/list': { assemblers: ASSEMBLERS, stats: { pending: 2, idStepWaiting: [u(130)] }, services: [] },
    '/api/owner/waitlist': { entries: WAITLIST, stats: { pending: 15 } },
    '/api/owner/partners': PARTNER_DATA,
    '/api/owner/gift-cards': GIFT,
    '/api/owner/reviews': REVIEW_DATA,
    '/api/owner/website-photos': PHOTOS,
    '/api/owner/messages': { conversations: CONVERSATIONS, needsReply: CONVERSATIONS.filter(c => c.needsReply).map(c => `sms:${c.conversationId}`), smsAvailable: true },
    '/api/owner/promo': { settings: {}, performance: { redemptions: 7, totalDiscountCents: 17500, totalRevenueCents: 241300, recentBookings: [] }, publicPromo: null },
    '/api/owner/social-automation': { snapshot: { channels: [] } },
    '/api/owner/site-chat': SITE_CHAT,
    '/api/owner/market-demand': MARKET,
    '/api/owner/dispatch-health': { summary: {}, triggers: [], unassigned: [], cancellations: [], completedJobs: [], assignments: [], windowDays: 30, zipPrefixes: ['770'] },
    '/api/owner/expenses': EXPENSES,
    '/api/owner/tax-report': TAX,
    '/api/owner/easer-pay-in-stripe': EASER_PAY,
    '/api/owner/payouts': PAYOUTS,
    '/api/owner/tips': { available: true, tips: [], totals: { count: 1, customerPaidCents: 1000, paidToEasersCents: 1000 } },
    '/api/owner/content-kit': { articles: [
      { slug: 'ikea-pax-wardrobe-assembly', title: 'IKEA PAX wardrobe assembly: what to expect, how long it takes and what to have ready', url: '/blog/ikea-pax-wardrobe-assembly' },
      { slug: 'mounting-a-tv-above-a-fireplace', title: 'Mounting a TV above a fireplace', url: '/blog/mounting-a-tv-above-a-fireplace' },
    ], socialAutomation: { channels: [] } },
  };
  return async function answer(path, searchParams, request = {}) {
    if (path === '/api/owner/engagement') {
      return (await engagement.answer(request.method || 'GET', request.body, Object.fromEntries(searchParams || []))).body;
    }
    if (path === '/api/owner/cases') {
      const id = searchParams.get('caseId');
      if (id) return { case: CASES.find(r => r.id === id) || CASES[0], events: CASE_EVENTS };
      return casesList(searchParams);
    }
    if (path === '/api/owner/voice-calls') {
      const ref = searchParams.get('reference');
      if (ref) return { call: CALLS.find(c => c.reference === ref) };
      return { enabled: true, reviewStateAvailable: true, unreviewed: 24, calls: CALLS, nextCursor: 'more', warning: 'Caller ID is unverified for calls that come through the forwarding line.', scope: 'Last 30 days.' };
    }
    if (path === '/api/owner/sms-messages') return smsThread(searchParams.get('conversationId'));
    if (path === '/api/owner/ai-assist') return searchParams.get('caseId') ? AI_CASE : searchParams.get('smsConversationId') ? AI_SMS : { enabled: true, drafts: [], waiting: [] };
    if (path === '/api/owner/partner-outreach') return searchParams.get('partner') ? PARTNER_THREAD : PARTNER_OUTREACH;
    if (path === '/api/owner/quote-agent') return searchParams.get('view') === 'agent' ? QUOTE_AGENT : { success: true, proposals: [] };
    if (path === '/api/owner/easer-notices') return notices();
    if (path === '/api/owner/easer-custom-notice') return customNotices(searchParams);
    return fixed[path] || {};
  };
}

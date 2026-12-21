import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { normalizeAssemblerProfile } from '../_assembler-state.js';
import { resolveMarketArea, knownMarketAreas } from '../_market-area.js';
import { TERMINAL_BOOKING_STATUSES, zipLocation, easerTravelRadiusMiles } from '../_source-of-truth.js';
import { loadTravelRadii } from '../_easer-work-preferences.js';
import { loadLossCauses } from '../booking/_loss-cause.js';
import { isUnfinishedCheckout } from '../booking/_pending-payment-recovery.js';
import { QUOTE_LEAD_SOURCE } from '../booking/quote-lead.js';
import { WAIT_LEAD_SOURCE } from '../booking/_wait-lead.js';
import { bookingStage, BOOKING_STAGE, BOOKING_STAGE_INFO } from '../booking/_booking-stage.js';
import { parseServiceLocation, normalizeServiceState } from '../_booking-location.js';
import { getEaserReadiness } from '../_easer-readiness.js';
import { describeDispatchAreas, loadDispatchAreaSwitches } from '../_dispatch-areas.js';
import { EASER_READINESS_FIELDS } from '../_easer-readiness-select.js';

const ACTIVE_MARKETS = [{
  key: 'texas-statewide',
  label: 'Statewide Texas',
  city: 'Texas',
  state: 'TX',
  coverage: 'All valid Texas ZIP codes',
}];

const BOOKING_SELECT = [
  'id', 'ref', 'source', 'status', 'payment_status', 'customer_name',
  'customer_email', 'customer_phone', 'service', 'date', 'time', 'address',
  'service_city', 'service_state', 'service_zip', 'total_price', 'amount_charged',
  'needs_manual_dispatch', 'assembler_id', 'is_test_booking',
  'booking_attribution', 'created_at',
].join(', ');

const BOOKING_SELECT_WITHOUT_ATTRIBUTION = BOOKING_SELECT.replace(', booking_attribution', '');

const LEGACY_BOOKING_SELECT = [
  'id', 'ref', 'source', 'status', 'payment_status', 'customer_name',
  'customer_email', 'customer_phone', 'service', 'date', 'time', 'address',
  'total_price', 'amount_charged', 'needs_manual_dispatch', 'assembler_id', 'is_test_booking',
  'booking_attribution', 'created_at',
].join(', ');

const LEGACY_BOOKING_SELECT_WITHOUT_ATTRIBUTION = LEGACY_BOOKING_SELECT.replace(', booking_attribution', '');

export const EASER_SUPPLY_SELECT = [
  'id', 'full_name', 'city', 'state', 'zip', 'role', 'created_at',
  ...EASER_READINESS_FIELDS,
].join(', ');

export function createMarketDemandHandler(dependencies = {}) {
  const supabase = dependencies.getSupabase || getSupabase;
  const ownerAuthorized = dependencies.verifyOwner || verifyOwner;
  const readinessFor = dependencies.getEaserReadiness || getEaserReadiness;
  const lossCausesFor = dependencies.loadLossCauses || loadLossCauses;
  const loadSwitches = dependencies.loadDispatchAreaSwitches || loadDispatchAreaSwitches;
  const now = dependencies.now || (() => new Date());
  return async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!ownerAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const sb = supabase();
  const [requestsResult, bookingsResult, easersResult, waitlistResult, dispatchSwitches] = await Promise.all([
    loadMarketRequests(sb),
    loadBookingDemand(sb),
    loadSupplyRows(sb, 'profiles', EASER_SUPPLY_SELECT),
    loadSupplyRows(sb, 'assembler_waitlist', 'id, name, city, state, zip, status, created_at'),
    loadSwitches(sb),
  ]);

  if (bookingsResult.error) {
    console.error('Market demand booking load failed:', bookingsResult.error);
    return res.status(500).json({ error: 'Failed to load booking demand' });
  }

  // The owner's own test bookings are not market demand. They were inflating
  // request counts, market rows, potential revenue and the conversion rate —
  // the same gap migration 094 closed for the summary emails and nowhere else.
  const allBookings = bookingsResult.data || [];
  const bookings = allBookings.filter(booking => booking.is_test_booking !== true);
  const excludedTestBookings = allBookings.length - bookings.length;
  const requests = requestsResult.data || [];
  // Conversion still has to see a test booking as "converted", or a request
  // that became one would be counted as demand nobody served.
  const bookedIds = new Set(allBookings.map(booking => booking.id));
  const { open: unbookedRequests, booked: bookedRequests } = splitMarketRequests(requests, allBookings, bookedIds);
  // Collapse only pending unpaid retries with the same complete job coordinates.
  // Separate times/addresses and confirmed jobs are real demand, not duplicates.
  const bookingSignalsRaw = bookings.map(formatBookingSignal);
  // Why each lost booking was lost, and which Easer did what (booking/_loss-cause.js).
  let lossUnavailable = false;
  if (bookingSignalsRaw.some(signal => signal.outcome === 'closed')) {
    try {
      const causes = await lossCausesFor(sb, bookings);
      for (const signal of bookingSignalsRaw) {
        const loss = causes.get(signal.bookingId);
        if (loss) signal.loss = { cause: loss.cause, label: loss.label, detail: loss.detail, easerCaused: loss.easerCaused,
          easers: loss.easers.map(e => ({ id: e.id, name: e.name, act: e.act })) };
      }
    } catch (error) {
      lossUnavailable = true;
      console.error('Market demand loss causes failed:', error?.message || error);
    }
  }
  const seenDemandKeys = new Set();
  const bookingSignals = bookingSignalsRaw.filter(signal => {
    const emailKey = String(signal.customerEmail || '').trim().toLowerCase();
    if (!emailKey || !isUnfinishedCheckout(signal.status, signal.paymentStatus)) return true;
    const coordinates = [signal.requestedService, signal.requestedDate, signal.zip, signal.desiredTime, signal.address];
    if (coordinates.some(value => !String(value || '').trim())) return true;
    const key = JSON.stringify([emailKey, ...coordinates.map(value => String(value).trim().replace(/\s+/g, ' ').toLowerCase())]);
    if (seenDemandKeys.has(key)) return false;
    seenDemandKeys.add(key);
    return true;
  });
  const requestSignals = unbookedRequests.map(request => formatRequest({ ...request, recordType: 'request' }));
  const demandSignals = [...bookingSignals, ...requestSignals]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  // How each request ended, decided once: the tag on its row and the line it is
  // counted under in its area are the same verdict.
  for (const signal of demandSignals) signal.tag = demandRowTag(signal);
  const supplyAvailable = !easersResult.error;
  const waitlistAvailable = !waitlistResult.error;
  // Travel distance comes from the loader dispatch uses (its own query, so a
  // database without migration 132 still loads): a ring on the map is the
  // reach dispatch applies, never a second opinion.
  const radii = supplyAvailable ? await loadTravelRadii(sb, (easersResult.data || []).map(profile => profile.id)) : new Map();
  const easers = supplyAvailable ? await Promise.all((easersResult.data || []).map(async profile => {
    const easer = normalizeAssemblerProfile({ ...profile, travel_radius_miles: radii.get(profile.id) ?? null });
    // This report shows job eligibility only. Connect affects payout setup,
    // never isReady; avoid a Stripe account retrieval on every dashboard poll.
    return { ...easer, marketReadiness: await readinessFor(easer, { requireAvailability: false, stripeAccount: null }) };
  })) : [];
  const waitlist = waitlistAvailable ? (waitlistResult.data || []) : [];
  const warnings = [
    requestsResult.warning,
    bookingsResult.locationColumnsMissing
      ? 'Apply migration 054 so future bookings save normalized city, state, and ZIP. Existing full addresses are parsed as a fallback.'
      : null,
    bookingsResult.attributionColumnMissing
      ? 'Apply migration 056 so new bookings retain privacy-safe campaign attribution.'
      : null,
    easersResult.error ? 'Easer supply is unavailable. Counts and coverage are unknown; retry to refresh.' : null,
    waitlistResult.error ? 'Easer waitlist is unavailable. Waitlist counts are unknown; other Easer counts are unaffected.' : null,
  ].filter(Boolean);
  const unlocatedCount = demandSignals.filter(signal => !signal.city || !signal.state).length;
  if (unlocatedCount) warnings.push(unlocatedCount === 1
    ? '1 request has no usable city or state; it is listed under Location review.'
    : `${unlocatedCount} requests have no usable city or state; they are listed under Location review.`);

  const marketSupply = buildSupplyByMarket(easers, waitlist);
  const marketRows = buildMarketRows(demandSignals, marketSupply, { supplyAvailable, waitlistAvailable });
  // Each area's automatic-dispatch switch (owner, 2026-12-14), drawn beside
  // its ready Easers. The switch itself is saved by /api/owner/dispatch-areas.
  const switchByMarket = new Map(describeDispatchAreas(dispatchSwitches).map(area => [area.market, area]));
  for (const market of marketRows) market.automaticDispatch = switchByMarket.get(market.marketKey) || null;
  const allSupplyRows = kind => Array.from(marketSupply.values()).flatMap(market => market.rows[kind]);
  const profileCount = kind => supplyAvailable ? allSupplyRows(kind).length : null;
  const reviewRecords = [...allSupplyRows('all'), ...allSupplyRows('waitlist')].filter(row => row.locationIssue);
  if (reviewRecords.length) warnings.push(reviewRecords.length === 1
    ? '1 Easer or waitlist record needs its location checked; it is still counted.'
    : `${reviewRecords.length} Easer or waitlist records need their location checked; they are still counted.`);
  if (lossUnavailable) warnings.push('Why lost bookings were lost could not be read; they show their status only.');
  if (bookingsResult.totalCount > allBookings.length) warnings.push(`Booking demand contains the latest ${allBookings.length} of ${bookingsResult.totalCount} booking records. Easer supply is loaded in full.`);
  if (requestsResult.totalCount > requests.length) warnings.push(`Unbooked demand contains the latest ${requests.length} of ${requestsResult.totalCount} request records. Easer supply is loaded in full.`);
  const topMarkets = marketRows.slice().sort((a, b) => {
    if (b.requestCount !== a.requestCount) return b.requestCount - a.requestCount;
    return Number(b.potentialRevenue || 0) - Number(a.potentialRevenue || 0);
  });
  const pricedDemand = demandSignals.map(signal => positiveCents(signal.estimatedRevenue)).filter(value => value != null);
  const manualAssignmentRows = bookingSignals.filter(isManualAssignmentSignal);
  const manualDispatchDemand = manualAssignmentRows.length;
  const newRequestCount = requestSignals.filter(signal => !['converted', 'closed'].includes(signal.status)).length;
  const topAcquisitionSources = topSources(bookingSignals);
  // Owner console (2026-11-13): demand and bookings per month, from the same
  // signals as the totals, so the months add up to Demand Signals and Bookings.
  const trend = buildDemandTrend(demandSignals);

  return res.status(200).json({
    generatedAt: now().toISOString(),
    supplyAvailable,
    waitlistAvailable,
    sourceStatus: {
      easers: supplyAvailable ? 'available' : 'unavailable',
      waitlist: waitlistAvailable ? 'available' : 'unavailable',
      bookings: 'available',
      requests: requestsResult.warning ? 'unavailable' : 'available',
    },
    trend,
    summary: {
      activeMarkets: marketRows.filter(market => market.isActiveMarket).length,
      bookingOpenMarkets: marketRows.filter(market => market.isActiveMarket).length,
      coverageReadyMarkets: supplyAvailable ? marketRows.filter(market => market.coverageKnown && market.readyEasers > 0).length : null,
      coverageNeededMarkets: supplyAvailable ? marketRows.filter(market => market.coverageKnown && market.requestCount > 0 && market.readyEasers === 0).length : null,
      emergingMarkets: marketRows.filter(market => !market.isActiveMarket && market.requestCount > 0).length,
      demandSignals: demandSignals.length,
      marketRequests: demandSignals.length,
      bookedDemand: bookingSignals.length,
      unbookedDemand: requestSignals.length,
      manualDispatchDemand,
      ownerActionRequired: manualDispatchDemand + newRequestCount,
      excludedTestBookings,
      marketConversionRate: bookedRequests.length + unbookedRequests.length
        ? bookedRequests.length / (bookedRequests.length + unbookedRequests.length) : 0,
      totalEasers: profileCount('all'),
      easerSupplyByMarket: profileCount('approved'),
      readyEasers: profileCount('ready'),
      onlineReadyEasers: profileCount('online'),
      easerApplications: profileCount('pending'),
      waitlistEasers: waitlistAvailable ? allSupplyRows('waitlist').length : null,
      locationReviewCount: supplyAvailable && waitlistAvailable ? reviewRecords.length : null,
      totalPotentialRevenue: pricedDemand.length ? pricedDemand.reduce((sum, value) => sum + value, 0) : null,
      pricedRequestCount: pricedDemand.length,
      unlocatedCount,
    },
    activeMarkets: ACTIVE_MARKETS,
    topMarkets,
    topAcquisitionSources,
    markets: marketRows,
    dispatchSwitches: {
      saved: dispatchSwitches.saved === true,
      setUp: dispatchSwitches.tableMissing !== true,
    },
    requests: demandSignals,
    supply: Array.from(marketSupply.values()).map(market => ({
      ...market, supplyAvailable, waitlistAvailable,
      totalEasers: supplyAvailable ? market.totalEasers : null,
      approvedEasers: supplyAvailable ? market.approvedEasers : null,
      readyEasers: supplyAvailable ? market.readyEasers : null,
      onlineReadyEasers: supplyAvailable ? market.onlineReadyEasers : null,
      easerApplications: supplyAvailable ? market.easerApplications : null,
      waitlistEasers: waitlistAvailable ? market.waitlistEasers : null,
    })),
    summaryRows: {
      demand: demandSignals,
      bookings: bookingSignals,
      unbooked: requestSignals,
      manualAssignment: manualAssignmentRows,
      approved: allSupplyRows('approved'),
      ready: allSupplyRows('ready'),
      online: allSupplyRows('online'),
      pending: allSupplyRows('pending'),
      waitlist: allSupplyRows('waitlist'),
      allEasers: allSupplyRows('all'),
      reviewRecords,
      missingLocation: reviewRecords,
      priced: demandSignals.filter(signal => positiveCents(signal.estimatedRevenue) != null),
    },
    warnings,
  });
  };
}

export default createMarketDemandHandler();

// A report must not quietly stop at Supabase's default row cap. Exact count and
// stable ID order let us detect partial reads, duplicate pages and a changing
// source rather than publishing zero or incomplete supply as business truth.
export async function loadSupplyRows(sb, table, fields) {
  const rows = [];
  const seen = new Set();
  let expected = null;
  try {
    for (;;) {
      let query = sb.from(table).select(fields, { count: 'exact' });
      if (table === 'profiles') query = query.eq('role', 'assembler');
      const result = await query.order('id', { ascending: true }).range(rows.length, rows.length + 999);
      if (result.error) return { data: [], error: result.error };
      if (!Number.isInteger(result.count) || result.count < 0) throw new Error('Supply count could not be verified');
      if (expected !== null && result.count !== expected) throw new Error('Supply changed during refresh; retry');
      expected = result.count;
      const page = result.data || [];
      for (const row of page) {
        if (!row.id || seen.has(row.id)) throw new Error('Supply rows could not be reconciled');
        seen.add(row.id);
        rows.push(row);
      }
      if (rows.length === expected) return { data: rows, error: null };
      if (!page.length || rows.length > expected) throw new Error('Supply read was incomplete');
    }
  } catch (error) {
    return { data: [], error: { message: error.message || 'Supply read failed' } };
  }
}

/** A name typed by a bot: one long run of letters with random capitals. */
function isRandomLettersName(name) {
  const text = String(name || '').trim();
  return /^[A-Za-z]{14,}$/.test(text) && (text.match(/[a-z][A-Z]/g) || []).length >= 4;
}

/**
 * Which market requests are demand of their own.
 *
 * On 2026-12-11 all 11 were counted as "Not booked" and none was an open
 * request: 8 had become bookings, 1 was the owner's own test, 2 were spam.
 *
 *  booked    it became a booking, which is already counted. A started quote is
 *            marked converted when its person sends it, without the booking's
 *            id (api/booking/quote-lead.js), so its status is the evidence.
 *  excluded  an owner test (every booking on that email is marked as a test;
 *            an email with one real booking is kept), or spam the owner closed.
 *  open      everything else: a person who asked and has no booking.
 */
export function splitMarketRequests(requests = [], bookings = [], bookedIds = new Set(bookings.map(booking => booking.id))) {
  const emailOf = row => String(row?.customer_email || '').trim().toLowerCase();
  const testEmails = new Set(bookings.filter(booking => booking.is_test_booking === true).map(emailOf).filter(Boolean));
  for (const booking of bookings) if (booking.is_test_booking !== true) testEmails.delete(emailOf(booking));
  const open = [];
  const booked = [];
  const excluded = [];
  for (const request of requests) {
    if (testEmails.has(emailOf(request))) excluded.push(request);
    else if (request.status === 'closed' && isRandomLettersName(request.customer_name)) excluded.push(request);
    else if (request.converted_booking_id && bookedIds.has(request.converted_booking_id)) booked.push(request);
    else if ((request.source === QUOTE_LEAD_SOURCE || request.source === WAIT_LEAD_SOURCE) && request.status === 'converted') booked.push(request);
    else open.push(request);
  }
  return { open, booked, excluded };
}

async function loadMarketRequests(sb) {
  const result = await sb.from('market_requests').select('*', { count: 'exact' }).order('created_at', { ascending: false }).limit(1000);
  if (!result.error) return { data: result.data || [], warning: null, totalCount: result.count ?? null };
  const missing = result.error.code === '42P01' || /market_requests/i.test(result.error.message || '');
  if (missing) {
    return {
      data: [],
      warning: 'Unbooked market-request tracking is not installed. Real booking demand is still included.',
    };
  }
  console.error('Market request load failed:', result.error);
  return { data: [], warning: 'Unbooked market requests could not be loaded. Real bookings are still included.' };
}

async function loadBookingDemand(sb) {
  let result = await sb.from('bookings').select(BOOKING_SELECT, { count: 'exact' }).order('created_at', { ascending: false }).limit(2000);
  if (!result.error) return { data: result.data || [], error: null, totalCount: result.count ?? null, locationColumnsMissing: false };
  if (/booking_attribution/i.test(result.error.message || '')) {
    result = await sb.from('bookings').select(BOOKING_SELECT_WITHOUT_ATTRIBUTION, { count: 'exact' }).order('created_at', { ascending: false }).limit(2000);
    if (!result.error) return { data: result.data || [], error: null, totalCount: result.count ?? null, locationColumnsMissing: false, attributionColumnMissing: true };
  }
  if (!/service_(?:city|state|zip)/i.test(result.error?.message || '')) return { data: [], error: result.error };
  result = await sb.from('bookings').select(LEGACY_BOOKING_SELECT, { count: 'exact' }).order('created_at', { ascending: false }).limit(2000);
  if (/booking_attribution/i.test(result.error?.message || '')) {
    result = await sb.from('bookings').select(LEGACY_BOOKING_SELECT_WITHOUT_ATTRIBUTION, { count: 'exact' }).order('created_at', { ascending: false }).limit(2000);
  }
  return { data: result.data || [], error: result.error || null, totalCount: result.count ?? null, locationColumnsMissing: !result.error };
}

/** Demand signals and bookings per Central-time month; undated rows last. */
export function buildDemandTrend(signals = []) {
  const months = new Map();
  for (const signal of signals) {
    const at = new Date(signal.createdAt || '');
    const key = Number.isNaN(at.getTime()) ? 'undated' : at.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }).slice(0, 7);
    const m = months.get(key) || { month: key === 'undated' ? null : key, demandSignals: 0, bookings: 0 };
    m.demandSignals += 1;
    if (signal.recordType === 'booking') m.bookings += 1;
    months.set(key, m);
  }
  return [...months.values()].sort((a, b) => (a.month === null) - (b.month === null) || String(a.month).localeCompare(String(b.month)));
}

function formatBookingSignal(booking) {
  const location = parseServiceLocation({
    address: booking.address,
    city: booking.service_city,
    state: booking.service_state,
    zip: booking.service_zip,
  });
  return {
    id: booking.id,
    bookingId: booking.id,
    requestRef: booking.ref,
    recordType: 'booking',
    status: booking.status || 'pending',
    // What became of the booking, so a cancelled job is never labelled booked:
    // 'completed', 'closed' (cancelled, declined or refunded), 'unpaid' (the
    // customer has not finished paying) or 'open'.
    outcome: bookingOutcome(booking.status, booking.payment_status),
    paymentStatus: booking.payment_status || null,
    source: booking.booking_attribution?.utmSource
      || booking.booking_attribution?.source
      || booking.source
      || 'direct',
    customerName: booking.customer_name,
    customerEmail: booking.customer_email,
    customerPhone: booking.customer_phone,
    city: location.city,
    state: location.state,
    zip: location.zip,
    ...mapPoint(location.zip),
    marketArea: resolveMarketArea({ city: booking.service_city, state: booking.service_state, zip: booking.service_zip, address: booking.address }),
    requestedService: booking.service,
    requestedDate: booking.date,
    desiredTime: booking.time,
    address: booking.address || null,
    estimatedRevenue: positiveCents(booking.total_price),
    // A job with an Easer on it is not waiting for the owner to assign one. The
    // flag alone is not proof: expire-offers can set it while a live offer is
    // still acceptable, so a booking can carry it AND an Easer. ops-alert.js
    // has always paired the two; this count did not.
    assemblerId: booking.assembler_id || null,
    needsManualDispatch: booking.needs_manual_dispatch === true && !booking.assembler_id,
    createdAt: booking.created_at,
  };
}

function buildMarketRows(signals, supplyMap, options = {}) {
  const supplyAvailable = options.supplyAvailable !== false;
  const waitlistAvailable = options.waitlistAvailable !== false;
  const map = new Map(knownMarketAreas().map(area => [area.marketKey, emptyMarket(area)]));
  for (const rawSignal of signals) {
    const signal = normalizeDemandSignal(rawSignal);
    const area = rawSignal.marketArea || resolveMarketArea({ ...rawSignal, zip: rawSignal.zip || rawSignal.zip_code });
    const current = map.get(area.marketKey) || emptyMarket(area);
    current.requestCount += 1;
    current.demandRows.push(rawSignal);
    if (signal.recordType === 'booking') current.bookedCount += 1;
    else current.unbookedCount += 1;
    if (isManualAssignmentSignal(signal)) current.manualDispatchCount += 1;
    const verifiedEstimate = positiveCents(signal.estimatedRevenue);
    if (verifiedEstimate != null) {
      current.potentialRevenue += verifiedEstimate;
      current.pricedRequestCount += 1;
    }
    if (signal.zip) current.zips.add(signal.zip);
    if (signal.requestedService) current.services.set(signal.requestedService, (current.services.get(signal.requestedService) || 0) + 1);
    if (signal.status === 'converted' || rawSignal.converted_booking_id) current.convertedCount += 1;
    map.set(area.marketKey, current);
  }
  for (const [key, supply] of supplyMap.entries()) {
    const current = map.get(key) || emptyMarket(supply);
    current.supplyRows = supply.rows;
    map.set(key, current);
  }
  return Array.from(map.values()).map(market => {
    const active = isActiveMarket(market.city, market.state);
    const count = kind => supplyAvailable ? market.supplyRows[kind].length : null;
    const row = {
      city: market.city, state: market.state,
      marketKey: market.marketKey, marketLabel: market.marketLabel, market: market.marketLabel,
      coverageKnown: market.coverageKnown, locationIssue: market.locationIssue,
      supplyAvailable, waitlistAvailable,
      isActiveMarket: active,
      requestCount: market.requestCount, bookedCount: market.bookedCount,
      unbookedCount: market.unbookedCount, manualDispatchCount: market.manualDispatchCount,
      convertedCount: market.convertedCount,
      conversionRate: market.requestCount ? market.convertedCount / market.requestCount : 0,
      potentialRevenue: market.pricedRequestCount ? market.potentialRevenue : null,
      pricedRequestCount: market.pricedRequestCount,
      requestedZips: Array.from(market.zips).sort(),
      topServices: Array.from(market.services.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([service, count]) => ({ service, count })),
      totalEasers: count('all'), approvedEasers: count('approved'), readyEasers: count('ready'),
      onlineReadyEasers: count('online'), easerApplications: count('pending'),
      waitlistEasers: waitlistAvailable ? market.supplyRows.waitlist.length : null,
      demandRows: market.demandRows,
      outcomeGroups: groupDemandOutcomes(market.demandRows),
      bookedRows: market.demandRows.filter(signal => signal.recordType === 'booking'),
      unbookedRows: market.demandRows.filter(signal => signal.recordType !== 'booking'),
      supplyRows: market.supplyRows,
      point: marketPoint(market),
    };
    row.demandToSupplyRatio = supplyAvailable && market.coverageKnown && row.readyEasers > 0 ? row.requestCount / row.readyEasers : null;
    row.activationStatus = getActivationStatus(row, active);
    return row;
  });
}

function buildSupplyByMarket(easers, waitlist) {
  const map = new Map();
  const seenEasers = new Set();
  const seenWaitlist = new Set();
  for (const profile of easers) {
    if (!profile.id || seenEasers.has(profile.id)) continue;
    seenEasers.add(profile.id);
    const easer = normalizeAssemblerProfile(profile);
    const area = resolveMarketArea(easer);
    const current = map.get(area.marketKey) || emptySupply(area);
    const row = personRow(easer, area, 'easer');
    current.rows.all.push(row);
    if (row.locationIssue) current.rows.reviewRecords.push(row);
    if (easer.marketReadiness?.ownerApproved) current.rows.approved.push(row);
    if (easer.status === 'pending' && ['applied', 'pending', 'waitlist'].includes(String(easer.application_status || '').trim().toLowerCase())) current.rows.pending.push(row);
    if (easer.marketReadiness?.isReady) {
      current.rows.ready.push(row);
      if (easer.is_available === true) current.rows.online.push(row);
    }
    updateSupplyCounts(current);
    map.set(area.marketKey, current);
  }
  for (const entry of waitlist) {
    if (!entry.id || seenWaitlist.has(entry.id)) continue;
    seenWaitlist.add(entry.id);
    // Only actual waiting leads count, not closed/converted application history.
    if (!['pending', 'invited'].includes(String(entry.status || '').trim().toLowerCase())) continue;
    const area = resolveMarketArea(entry);
    const current = map.get(area.marketKey) || emptySupply(area);
    const row = personRow(entry, area, 'waitlist');
    current.rows.waitlist.push(row);
    if (row.locationIssue) current.rows.reviewRecords.push(row);
    updateSupplyCounts(current);
    map.set(area.marketKey, current);
  }
  return map;
}

function personRow(profile, area, recordType) {
  return {
    id: profile.id, name: profile.full_name || profile.name || (recordType === 'easer' ? 'Unnamed Easer' : 'Waitlist entry'),
    status: profile.status || null, applicationStatus: profile.application_status || null,
    city: profile.city ?? null, state: profile.state ?? null, zip: profile.zip ?? null,
    marketKey: area.marketKey, marketLabel: area.marketLabel, recordType,
    isAvailable: profile.is_available === true, eligible: profile.marketReadiness?.isReady === true,
    missingItems: profile.marketReadiness?.missingItems || [], locationIssue: area.locationIssue,
    ...mapPoint(profile.zip),
    // The distance dispatch uses for this Easer's offers; waitlist entries have none.
    radiusMiles: recordType === 'easer' ? easerTravelRadiusMiles(profile) : null,
  };
}

/**
 * Where a record sits on the owner's map: the ZIP's Census point
 * (zipLocation, the same table dispatch measures distance with). A ZIP that
 * cannot be placed gives null coordinates, so the record is listed, not drawn.
 */
function mapPoint(zip) {
  const location = zipLocation(zip);
  return location
    ? { lat: location.lat, lng: location.lng, approximateLocation: location.precision !== 'zip' }
    : { lat: null, lng: null, approximateLocation: false };
}

/**
 * The market's dot on the map: the centre of its requests, or, with no
 * requests, of its Easers and waitlist. Null when nothing in it can be placed,
 * and for a group that is not a place (records whose location needs review, or
 * an area outside the configured markets): those are listed, not drawn.
 */
function marketPoint(market) {
  if (market.locationIssue || market.coverageKnown === false) return null;
  const placed = rows => rows.filter(row => Number.isFinite(row.lat) && Number.isFinite(row.lng));
  let points = placed(market.demandRows || []);
  if (!points.length) points = placed([...(market.supplyRows?.all || []), ...(market.supplyRows?.waitlist || [])]);
  if (!points.length) return null;
  const mean = key => Math.round((points.reduce((sum, row) => sum + row[key], 0) / points.length) * 10000) / 10000;
  return { lat: mean('lat'), lng: mean('lng') };
}

function emptyRows() {
  return { all: [], approved: [], ready: [], online: [], pending: [], waitlist: [], reviewRecords: [] };
}

function emptyMarket(area) {
  return {
    ...area, locationIssue: area.marketKey === 'location-review' ? 'Location needs review' : null,
    requestCount: 0, bookedCount: 0, unbookedCount: 0, manualDispatchCount: 0,
    convertedCount: 0, potentialRevenue: 0, pricedRequestCount: 0,
    zips: new Set(), services: new Map(), demandRows: [], supplyRows: emptyRows(),
  };
}

function emptySupply(area) {
  const supply = { ...area, rows: emptyRows() };
  updateSupplyCounts(supply);
  return supply;
}

function updateSupplyCounts(supply) {
  supply.totalEasers = supply.rows.all.length;
  supply.approvedEasers = supply.rows.approved.length;
  supply.readyEasers = supply.rows.ready.length;
  supply.onlineReadyEasers = supply.rows.online.length;
  supply.easerApplications = supply.rows.pending.length;
  supply.waitlistEasers = supply.rows.waitlist.length;
}

// One rule for "the customer has not finished paying" (booking/_pending-payment-recovery.js).
export { isUnfinishedCheckout };

function statusWords(status) {
  const text = String(status || '').replace(/_/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Closed';
}

/**
 * How a request ended, in the owner's words: { key, label, kind }. The row's
 * tag and the area line it is counted under (groupDemandOutcomes). A lost
 * booking says why, from booking/_loss-cause.js.
 */
export function demandRowTag(row) {
  if (row?.recordType !== 'booking') return { key: 'not_booked', label: 'Not booked', kind: 'warn' };
  if (row.outcome === 'closed' && row.loss) {
    return { key: `lost_${row.loss.cause}`, label: row.loss.label, kind: row.loss.easerCaused ? 'bad' : 'info' };
  }
  if (row.outcome === 'closed') return { key: `closed_${row.status}`, label: statusWords(row.status), kind: 'info' };
  if (row.outcome === 'completed') return { key: 'completed', label: 'Completed', kind: 'ok' };
  if (row.outcome === 'unpaid') return { key: 'unpaid', label: BOOKING_STAGE_INFO[BOOKING_STAGE.PAYMENT_UNFINISHED].label, kind: 'warn' };
  if (row.needsManualDispatch === true) return { key: 'you_assign', label: 'You assign', kind: 'bad' };
  return { key: 'booked', label: 'Booked', kind: 'brand' };
}

function outcomeRank(group) {
  if (group.key === 'you_assign') return 0;
  if (group.key === 'unpaid') return 1;
  if (group.key === 'booked') return 2;
  if (group.key === 'completed') return 3;
  if (group.key.startsWith('lost_')) return group.kind === 'bad' ? 4 : 5;
  if (group.key.startsWith('closed_')) return 6;
  return 7;
}

/**
 * An area's requests by how they ended (owner, 2026-12-03: every request in
 * full was more than Market Demand needs). Each line's count is the length of
 * the rows it carries, so a number always opens into exactly what it counted.
 */
export function groupDemandOutcomes(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const tag = row.tag || demandRowTag(row);
    const group = groups.get(tag.key) || { key: tag.key, label: tag.label, kind: tag.kind, rows: [] };
    group.rows.push(row);
    groups.set(tag.key, group);
  }
  return [...groups.values()]
    .map(group => ({ ...group, count: group.rows.length }))
    .sort((a, b) => outcomeRank(a) - outcomeRank(b) || b.count - a.count);
}

// What became of a booking, from the one stage rule (booking/_booking-stage.js).
export function bookingOutcome(status, paymentStatus) {
  const stage = bookingStage({ status, payment_status: paymentStatus });
  if (stage === BOOKING_STAGE.COMPLETED || stage === BOOKING_STAGE.RETURN_VISIT) return 'completed';
  if (stage === BOOKING_STAGE.CLOSED) return 'closed';
  return stage === BOOKING_STAGE.PAYMENT_UNFINISHED ? 'unpaid' : 'open';
}

function normalizeDemandSignal(signal) {
  const location = parseServiceLocation({
    city: signal.city,
    state: signal.state,
    zip: signal.zip || signal.zip_code,
    address: signal.address,
  });
  return {
    recordType: signal.recordType || 'request',
    city: location.city,
    state: location.state,
    zip: location.zip,
    status: String(signal.status || 'new').toLowerCase(),
    paymentStatus: signal.paymentStatus || null,
    requestedService: signal.requestedService || signal.requested_service || null,
    estimatedRevenue: signal.estimatedRevenue ?? requestRevenueCents(signal),
    needsManualDispatch: signal.needsManualDispatch === true || signal.needs_manual_dispatch === true,
  };
}

function formatRequest(request) {
  const location = parseServiceLocation({ city: request.city, state: request.state, zip: request.zip_code, address: request.address });
  return {
    id: request.id,
    bookingId: null,
    requestRef: request.request_ref,
    recordType: request.recordType || 'request',
    status: request.status || 'new',
    source: request.source,
    customerName: request.customer_name,
    customerEmail: request.customer_email,
    customerPhone: request.customer_phone,
    city: location.city,
    state: location.state,
    zip: location.zip,
    ...mapPoint(location.zip),
    marketArea: resolveMarketArea({ city: request.city, state: request.state, zip: request.zip_code, address: request.address }),
    requestedService: request.requested_service,
    requestedDate: request.requested_date,
    desiredTime: request.desired_time,
    estimatedRevenue: requestRevenueCents(request),
    needsManualDispatch: false,
    createdAt: request.created_at || request.request_timestamp,
  };
}

function getActivationStatus(market, active) {
  if (!market.supplyAvailable) return 'SUPPLY UNAVAILABLE';
  if (market.locationIssue) return 'LOCATION REVIEW';
  if (!market.coverageKnown) return 'COVERAGE UNVERIFIED';
  if (active && market.readyEasers === 0) return 'COVERAGE NEEDED';
  if (active && market.manualDispatchCount > 0) return 'OWNER ASSIGNMENT';
  if (active && market.readyEasers < 3) return 'LIMITED COVERAGE';
  if (active) return 'READY';
  if (market.requestCount >= 10 || market.readyEasers >= 3) return 'READY TO REVIEW';
  if (market.requestCount > 0 && (market.easerApplications > 0 || market.waitlistEasers > 0)) return 'WATCH';
  return 'COLLECTING DEMAND';
}

function isActiveMarket(city, state) {
  return normalizeServiceState(state) === 'TX';
}

// Waiting for the owner to assign: never a checkout the customer has not paid,
// because assigning it is refused until the payment is authorized.
function isManualAssignmentSignal(signal) {
  return signal.needsManualDispatch === true && !TERMINAL_BOOKING_STATUSES.includes(signal.status)
    && !isUnfinishedCheckout(signal.status, signal.paymentStatus);
}

function cents(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

function positiveCents(value) {
  const amount = cents(value);
  return amount > 0 ? amount : null;
}

function requestRevenueCents(request) {
  return positiveCents(request?.verified_revenue_cents) ?? positiveCents(request?.estimated_revenue);
}

function topSources(signals) {
  const counts = new Map();
  for (const signal of signals) {
    const source = String(signal.source || 'direct').trim().toLowerCase() || 'direct';
    counts.set(source, (counts.get(source) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([source, count]) => ({ source, count }));
}

export {
  buildMarketRows,
  buildSupplyByMarket,
  formatBookingSignal,
  formatRequest,
  isActiveMarket,
  loadBookingDemand,
};

// Market Demand map in the owner console (owner, 2026-11-30: "an actual real
// map with information"). In a real browser:
//   - Leaflet draws the server's areas as bubbles, each Easer at their ZIP and
//     each ready Easer's travel distance as a ring;
//   - the panel's figures are the lengths of the server's lists and each opens
//     its list;
//   - clicking an area (on the map or in the list) opens its records and draws
//     its requests; back returns to every area;
//   - nothing runs off the side of a desktop window.
// /api/* is answered here; map tiles are blocked (no outside calls in tests).
import { test, expect } from '@playwright/test';
import { demandRowTag, groupDemandOutcomes } from '../../api/owner/market-demand.js';

const SHOTS = process.env.HYBRID_SHOTS || '';
const ready = { id: 'e1', recordType: 'easer', name: 'Alex Example', status: 'active', applicationStatus: 'approved', city: 'Austin', state: 'TX', zip: '78701', lat: 30.2711, lng: -97.7437, radiusMiles: 50, eligible: true, isAvailable: true, missingItems: [] };
const held = { id: 'e2', recordType: 'easer', name: 'Blake Pending', status: 'active', applicationStatus: 'approved', city: 'Houston', state: 'TX', zip: '77002', lat: 29.7559, lng: -95.3573, radiusMiles: 25, eligible: false, isAvailable: false, missingItems: ['Current contractor agreement'] };
const waiting = { id: 'w1', recordType: 'waitlist', name: 'Casey Waiting', status: 'pending', city: 'Lubbock', state: 'TX', zip: '79401', lat: 33.5862, lng: -101.8467, radiusMiles: null };
const booking = (ref, over) => ({ id: ref, bookingId: ref, requestRef: ref, recordType: 'booking', status: 'confirmed', outcome: 'open', customerName: 'Jordan Customer', requestedService: 'Furniture Assembly', requestedDate: '2026-12-04', estimatedRevenue: 22835, ...over });
const austinRows = [
  booking('AAE-AUS00001', { city: 'Austin', zip: '78704', lat: 30.2433, lng: -97.7659 }),
  booking('AAE-AUS00002', { city: 'Round Rock', zip: '78664', lat: 30.5148, lng: -97.6681, status: 'cancelled', outcome: 'closed' }),
  { id: 'r1', requestRef: 'MR-AUS0003', recordType: 'request', status: 'new', customerName: 'Riley Request', city: 'Austin', zip: '78745', lat: 30.2072, lng: -97.7997, requestedService: 'TV Mounting', estimatedRevenue: null },
];
const houstonRows = [
  booking('AAE-HOU00001', { city: 'Katy', zip: '77449', lat: 29.8352, lng: -95.7343, needsManualDispatch: true, requestedService: 'Outdoor & Playsets' }),
];
// Tags and outcome lines come from the server's own functions, so this proves
// the panel draws the server verdict and keeps none of its own.
for (const row of [...austinRows, ...houstonRows]) row.tag = demandRowTag(row);
const supply = (all, readyRows, extra = {}) => ({ all, approved: all, ready: readyRows, online: readyRows.filter(r => r.isAvailable), pending: [], waitlist: [], reviewRecords: [], ...extra });
const market = (key, label, status, over) => ({
  marketKey: key, marketLabel: label, city: label, state: 'TX', isActiveMarket: true, coverageKnown: true, activationStatus: status,
  requestCount: 0, bookedCount: 0, unbookedCount: 0, manualDispatchCount: 0, potentialRevenue: null, pricedRequestCount: 0,
  topServices: [], requestedZips: [], demandRows: [], totalEasers: 0, approvedEasers: 0, readyEasers: 0, waitlistEasers: 0,
  supplyRows: supply([], []), point: null, ...over,
});
const DATA = {
  generatedAt: '2026-11-30T15:00:00Z', supplyAvailable: true, waitlistAvailable: true,
  sourceStatus: { easers: 'available', waitlist: 'available', bookings: 'available', requests: 'available' },
  summary: { demandSignals: 4, bookedDemand: 3, unbookedDemand: 1, manualDispatchDemand: 1, readyEasers: 1, ownerActionRequired: 2 },
  markets: [
    market('central_texas', 'Austin / Central Texas', 'LIMITED COVERAGE', { requestCount: 3, bookedCount: 2, unbookedCount: 1, potentialRevenue: 45670, pricedRequestCount: 2,
      topServices: [{ service: 'Furniture Assembly', count: 2 }], requestedZips: ['78664', '78704', '78745'], demandRows: austinRows, outcomeGroups: groupDemandOutcomes(austinRows),
      totalEasers: 1, approvedEasers: 1, readyEasers: 1, supplyRows: supply([ready], [ready]), point: { lat: 30.3218, lng: -97.7446 } }),
    market('houston', 'Houston area', 'OWNER ASSIGNMENT', { requestCount: 1, bookedCount: 1, manualDispatchCount: 1, demandRows: houstonRows, outcomeGroups: groupDemandOutcomes(houstonRows),
      totalEasers: 1, approvedEasers: 1, readyEasers: 0, supplyRows: supply([held], []), point: { lat: 29.8352, lng: -95.7343 } }),
    market('lubbock', 'Lubbock area', 'COVERAGE NEEDED', { waitlistEasers: 1, supplyRows: supply([], [], { waitlist: [waiting] }), point: { lat: 33.5862, lng: -101.8467 } }),
    market('el_paso', 'El Paso and Far West Texas', 'COVERAGE NEEDED'),
  ],
  summaryRows: {
    demand: [...austinRows, ...houstonRows], bookings: [austinRows[0], austinRows[1], houstonRows[0]], unbooked: [austinRows[2]],
    manualAssignment: [houstonRows[0]], ready: [ready], approved: [ready, held], allEasers: [ready, held], pending: [],
    waitlist: [waiting], reviewRecords: [], priced: [],
  },
  warnings: ['1 demand signal has no usable city or state.'],
};

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

test('the map and the area panel draw the server snapshot, and every figure opens its rows', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.install({ time: new Date('2026-11-30T15:00:00Z') });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/owner/market-demand') return json(route, DATA);
    if (path === '/api/owner/dispatch-health') return json(route, { summary: {}, triggers: [], unassigned: [], cancellations: [], completedJobs: [], assignments: [], windowDays: 30, zipPrefixes: ['770'] });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="market-demand"]').first().click();
  await expect(page.locator('.topbar-title')).toHaveText('Market Demand');

  // The map: one bubble per area with requests and a position, numbered.
  expect(await page.evaluate(() => typeof window.L === 'object' && typeof window.L.map === 'function')).toBe(true);
  const bubbles = page.locator('#md-map .md-bubble');
  await expect(bubbles).toHaveCount(2);
  await expect(bubbles.first()).toHaveText('3');
  // Ready Easers only, at their ZIPs, each with its travel distance (owner, 2026-12-03).
  await expect(page.locator('#md-map path.md-easer')).toHaveCount(1);
  await expect(page.locator('#md-map path.md-easer-ready')).toHaveCount(1);
  await expect(page.locator('#md-map path.md-reach')).toHaveCount(1);
  await page.locator('#md-reach-toggle').uncheck();
  await expect(page.locator('#md-map path.md-reach')).toHaveCount(0);
  await page.locator('#md-reach-toggle').check();
  await expect(page.locator('#md-map path.md-reach')).toHaveCount(1);
  await expect(page.locator('#md-map-legend')).toContainText('Travel distance');
  await expect(page.locator('#md-map .leaflet-control-attribution')).toContainText('OpenStreetMap');

  // Figures are list lengths and open their lists.
  const panel = page.locator('#md-panel-body');
  await expect(panel.locator('.md-figure')).toHaveText(['4Requests', '3Bookings', '1You assign', '1Ready Easers']);
  await expect(panel).toContainText('no usable city or state');
  await panel.locator('[data-md-list="ready"]').click();
  await expect(panel.locator('h3')).toHaveText('Ready Easers (1)');
  await expect(panel).toContainText('Alex Example');
  await expect(panel).toContainText('Travels up to 50 mi');
  await panel.locator('[data-md-back]').click();

  // Areas with activity are listed; quiet ones fold into one line.
  await expect(panel.locator('.md-area')).toHaveCount(2);
  await expect(panel.locator('.md-area').first()).toContainText('Austin / Central Texas');
  await expect(panel.locator('.md-quiet summary')).toHaveText('2 areas with no requests or ready Easers yet');
  await expect(panel.locator('.md-records-line')).toContainText('Locations to check');
  await expect(panel.locator('.md-records-line')).not.toContainText('All Easers');

  // An area from the list: its records, and its requests drawn on the map.
  await panel.locator('[data-md-city="central_texas"]').click();
  await expect(panel.locator('h3')).toHaveText('Austin / Central Texas');
  await expect(panel.locator('.md-city-head .c-pill')).toHaveText('Limited coverage');
  await expect(panel.locator('.v2-section h4').first()).toHaveText('Requests (3)');
  // One line per outcome, closed, each count the rows it opens into (owner, 2026-12-03).
  const outcomes = panel.locator('.md-outcome');
  await expect(outcomes.locator('summary')).toHaveText(['Booked1', 'Cancelled1', 'Not booked1']);
  await expect(panel.locator('.md-outcome[open]')).toHaveCount(0);
  await expect(panel.locator('.md-row').first()).toBeHidden();
  await expect(panel.locator('.v2-section').first().locator('.md-row')).toHaveCount(3);
  await expect(panel.locator('.md-facts')).not.toContainText('You assign');
  await panel.locator('[data-md-outcome="closed_cancelled"] summary').click();
  await expect(page.locator('#md-map path.md-request')).toHaveCount(3);
  await expect(page.locator('#md-map path.md-request-booked')).toHaveCount(1);
  // A cancelled booking says Cancelled, never Booked (live, 2026-11-30).
  const cancelled = panel.locator('[data-md-outcome="closed_cancelled"]');
  await expect(cancelled.locator('summary .c-pill')).toHaveText('Cancelled');
  await expect(cancelled.locator('.md-row', { hasText: 'AAE-AUS00002' })).toBeVisible();
  await expect(cancelled.locator('.md-row .c-pill')).toHaveCount(0);
  await expect(page.locator('#md-map path.md-request-closed')).toHaveCount(1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-market-demand-area.png` });
  await panel.locator('[data-md-back]').click();
  await expect(page.locator('#md-map path.md-request')).toHaveCount(0);

  // An area from the map: the Houston bubble opens Houston with its dispatch block.
  await bubbles.nth(1).click();
  await expect(panel.locator('h3')).toHaveText('Houston area');
  // Houston's only Easer is not ready, so the area lists none (owner, 2026-12-03).
  await expect(panel).toContainText('Ready Easers (0)');
  await expect(panel).not.toContainText('Blake Pending');
  await expect(page.locator('#dh-status')).toContainText('Last 30 days');
  await panel.locator('[data-md-back]').click();

  const sizes = await page.evaluate(() => ({ w: document.scrollingElement.scrollWidth, vw: innerWidth, h: document.scrollingElement.scrollHeight, vh: innerHeight }));
  expect(sizes.w).toBeLessThanOrEqual(sizes.vw);
  expect(sizes.h).toBeLessThanOrEqual(sizes.vh + 1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-market-demand.png` });
});

test('a first load that fails says the counts are unknown, not zero', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/owner/market-demand') return json(route, { error: 'Failed to load booking demand' }, 500);
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="market-demand"]').first().click();
  await expect(page.locator('#md-panel-body')).toContainText('This is not a count of zero.');
  await expect(page.locator('#md-snapshot-status')).toContainText('Counts are unknown');
});

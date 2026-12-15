// Automatic dispatch switch on the Market Demand map (owner, 2026-12-14: "i
// feel like i should have a button or something to enable auto dispatch
// rather than waiting on you"). In a real browser:
//   - an area's panel shows whether it dispatches automatically, from the
//     server snapshot, with who set it;
//   - Turn off / Turn on asks once in the panel (no browser dialog), states what
//     happens, saves through /api/owner/dispatch-areas and redraws from the
//     reloaded snapshot;
//   - a refused save shows the server's reason and leaves the switch as it was;
//   - quiet areas open too, so any area's switch can be reached.
// /api/* is answered here; map tiles are blocked (no outside calls in tests).
import { test, expect } from '@playwright/test';

const SHOTS = process.env.HYBRID_SHOTS || '';
const readyEaser = { id: 'e1', recordType: 'easer', name: 'Phil Example', status: 'active', applicationStatus: 'approved', city: 'Houston', state: 'TX', zip: '77002', lat: 29.7559, lng: -95.3573, radiusMiles: 50, eligible: true, isAvailable: true };
const supply = (ready = []) => ({ all: ready, approved: ready, ready, online: ready, pending: [], waitlist: [], reviewRecords: [] });
const sw = (market, automatic, over = {}) => ({
  market, automatic, setBy: 'default', changedAt: null, changedBy: null,
  coverage: market === 'central_texas' ? 'Austin and the listed suburbs' : 'Every ZIP in this area', wholeArea: market !== 'central_texas', ...over,
});
const market = (key, label, over) => ({
  marketKey: key, marketLabel: label, city: label, state: 'TX', isActiveMarket: true, coverageKnown: true, activationStatus: 'LIMITED COVERAGE',
  requestCount: 0, bookedCount: 0, unbookedCount: 0, manualDispatchCount: 0, potentialRevenue: null, pricedRequestCount: 0,
  topServices: [], requestedZips: [], demandRows: [], outcomeGroups: [], totalEasers: 0, approvedEasers: 0, readyEasers: 0, waitlistEasers: 0,
  supplyRows: supply(), point: null, ...over,
});
function snapshot({ houston = true, dallas = false, setUp = true } = {}) {
  return {
    generatedAt: '2026-12-14T15:00:00Z', supplyAvailable: true, waitlistAvailable: true,
    sourceStatus: { easers: 'available', waitlist: 'available', bookings: 'available', requests: 'available' },
    summary: { demandSignals: 0, bookedDemand: 0, unbookedDemand: 0, manualDispatchDemand: 0, readyEasers: 1, ownerActionRequired: 0 },
    dispatchSwitches: { saved: setUp, setUp },
    markets: [
      market('houston', 'Houston area', { readyEasers: 1, totalEasers: 1, approvedEasers: 1, supplyRows: supply([readyEaser]), point: { lat: 29.7559, lng: -95.3573 },
        automaticDispatch: sw('houston', houston, houston === false ? { setBy: 'owner', changedAt: '2026-12-14T15:05:00Z', changedBy: 'owner' } : {}) }),
      market('dallas_fort_worth', 'Dallas-Fort Worth area', { activationStatus: 'COLLECTING DEMAND', isActiveMarket: false,
        automaticDispatch: sw('dallas_fort_worth', dallas) }),
    ],
    summaryRows: { demand: [], bookings: [], unbooked: [], manualAssignment: [], ready: [readyEaser], approved: [readyEaser], allEasers: [readyEaser], pending: [], waitlist: [], reviewRecords: [], priced: [] },
    warnings: [],
  };
}
function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openConsole(page, handlers) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.install({ time: new Date('2026-12-14T15:00:00Z') });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (handlers[path]) return handlers[path](route);
    if (path === '/api/owner/dispatch-health') return json(route, { summary: {}, triggers: [], unassigned: [], cancellations: [], completedJobs: [], assignments: [], windowDays: 30, zipPrefixes: ['770'] });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="market-demand"]').first().click();
  await expect(page.locator('.topbar-title')).toHaveText('Market Demand');
  return page.locator('#md-panel-body');
}

test('turning an area off asks once in the panel, saves, and redraws from the server', async ({ page }) => {
  let state = { houston: true };
  const posts = [];
  const panel = await openConsole(page, {
    '/api/owner/market-demand': route => json(route, snapshot(state)),
    '/api/owner/dispatch-areas': route => {
      const body = route.request().postDataJSON();
      posts.push(body);
      state = { ...state, houston: body.automatic };
      return json(route, { ok: true, area: sw('houston', body.automatic, { setBy: 'owner', changedAt: '2026-12-14T15:05:00Z' }), areas: [], saved: true, setUp: true });
    },
  });

  // The area list says who dispatches each area.
  await expect(panel.locator('[data-md-city="houston"] .md-area-sub')).toContainText('Automatic dispatch');

  await panel.locator('[data-md-city="houston"]').click();
  await expect(panel.locator('h3')).toHaveText('Houston area');
  const box = panel.locator('[data-md-switch="houston"]');
  await expect(box.locator('h4')).toHaveText('Automatic dispatch');
  await expect(box.locator('.c-pill')).toHaveText('On');
  await expect(box.locator('.md-switch-detail')).toHaveText('Every ZIP in this area. Default setting.');

  // One ask, in the panel, stating what happens. Nothing is sent yet.
  await box.locator('[data-md-switch-ask]').click();
  await expect(box.locator('.md-switch-confirm p')).toHaveText('New jobs here will wait for you to assign an Easer. A job already offered to Easers keeps going until one accepts it or it comes back to you.');
  expect(posts).toHaveLength(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-dispatch-switch-confirm.png` });

  // Cancel leaves it as it was.
  await box.locator('[data-md-switch-cancel]').click();
  await expect(box.locator('.md-switch-confirm')).toHaveCount(0);
  expect(posts).toHaveLength(0);

  await box.locator('[data-md-switch-ask]').click();
  await box.locator('[data-md-switch-confirm]').click();
  await expect(box.locator('.c-pill')).toHaveText('Off');
  expect(posts).toEqual([{ market: 'houston', automatic: false }]);
  await expect(box.locator('.md-switch-detail')).toContainText('You assign every job here. Set by you');
  await expect(box.locator('[role="status"]')).toHaveText('Saved. Automatic dispatch is off here.');
  await expect(box.locator('[data-md-switch-ask]')).toHaveText('Turn on');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/console-dispatch-switch-off.png` });

  // Turning it back on names the ready Easers before asking.
  await box.locator('[data-md-switch-ask]').click();
  await expect(box.locator('.md-switch-confirm p')).toHaveText('New jobs here will be offered to Easers within their travel distance. 1 Easer is ready here. Jobs already waiting for you stay with you.');
});

test('a quiet area opens, and a refused save shows the server reason and keeps the switch', async ({ page }) => {
  const panel = await openConsole(page, {
    '/api/owner/market-demand': route => json(route, snapshot()),
    '/api/owner/dispatch-areas': route => json(route, { error: 'Switches cannot be saved until the dispatch switch database update (migration 137) is applied.' }, 503),
  });
  await panel.locator('.md-quiet summary').click();
  await panel.locator('.md-quiet [data-md-city="dallas_fort_worth"]').click();
  await expect(panel.locator('h3')).toHaveText('Dallas-Fort Worth area');
  // Nothing recorded here, so there are no records the map could fail to place.
  await expect(panel).not.toContainText('no Texas ZIP the map can place');
  const box = panel.locator('[data-md-switch="dallas_fort_worth"]');
  await expect(box.locator('.c-pill')).toHaveText('Off');
  await box.locator('[data-md-switch-ask]').click();
  await expect(box.locator('.md-switch-confirm p')).toHaveText('New jobs here will be offered to Easers within their travel distance. No Easer here is ready yet, so jobs keep coming to you until one is. Jobs already waiting for you stay with you.');
  await box.locator('[data-md-switch-confirm]').click();
  await expect(box.locator('[role="status"]')).toHaveText('Switches cannot be saved until the dispatch switch database update (migration 137) is applied.');
  await expect(box.locator('.c-pill')).toHaveText('Off');
});

test('an area whose records cannot be placed on the map still says so', async ({ page }) => {
  const data = snapshot();
  Object.assign(data.markets[1], { requestCount: 1, unbookedCount: 1 });
  const panel = await openConsole(page, { '/api/owner/market-demand': route => json(route, data) });
  await panel.locator('[data-md-city="dallas_fort_worth"]').click();
  await expect(panel).toContainText('These records have no Texas ZIP the map can place.');
});

test('before the database update, the switch says so instead of offering a button', async ({ page }) => {
  const panel = await openConsole(page, {
    '/api/owner/market-demand': route => json(route, snapshot({ setUp: false })),
  });
  await panel.locator('[data-md-city="houston"]').click();
  const box = panel.locator('[data-md-switch="houston"]');
  await expect(box.locator('.c-pill')).toHaveText('On');
  await expect(box.locator('[data-md-switch-ask]')).toHaveCount(0);
  await expect(box.locator('.md-muted')).toHaveText('The switch can be changed once the dispatch switch database update (migration 137) is applied.');
});

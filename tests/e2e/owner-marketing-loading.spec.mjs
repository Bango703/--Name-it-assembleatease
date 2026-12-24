// Marketing loads in place (owner, 2026-12-24: "marketing has a leak, other
// things show before the actual thing show").
//
// The acquisition report is the slowest part of Marketing. It used to be empty
// while it loaded, so Social automation and Promo Control painted first, high
// on the screen, and were then pushed about 335px down when the report landed.
// In a real browser, with the report answered 800ms late:
//   1. every sidebar view shows only its own container: no other screen is
//      visible beside it once it has opened;
//   2. on a first visit the cards below the report are never pushed down by
//      more than 2px when the report arrives (with no earlier report to size
//      from, the loading frame may be taller, never shorter);
//   3. on the next page load the loading frame takes the report's exact size,
//      so nothing below it moves;
//   4. returning to Marketing keeps the report on screen while it refreshes.
// No request leaves this machine: /api/* is answered from fixtures.
import { test, expect } from '@playwright/test';
import { NOW, createOwnerLayoutApi } from './fixtures/owner-layout-fixtures.mjs';
import { buildAcquisitionReport } from '../../api/owner/_acquisition-report.js';

const ACQUISITION_DELAY_MS = 800;
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// A report built by the server's own builder: three channels, some bookings
// without a recorded source, one owner test booking left out.
function acquisitionReport() {
  const channels = [{ source: 'google', medium: 'organic', landing_page: '/tv-mounting-austin-tx' }, { source: 'google', medium: 'cpc', gclid: 'x' }, {}];
  const statuses = ['completed', 'cancelled', 'confirmed', 'completed', 'declined', 'pending'];
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: u(5000 + i), ref: `AAE-ACQ${String(i).padStart(5, '0')}`, status: statuses[i % statuses.length],
    created_at: new Date(NOW.getTime() - (i + 1) * 4 * 86400000).toISOString(),
    service_city: ['Austin', 'Houston', 'San Antonio', 'Dallas'][i % 4], service_state: 'TX', service_zip: '78701',
    customer_email: `p${i % 17}@example.test`, customer_phone: `512555${String(1000 + i).slice(-4)}`,
    booking_attribution: channels[i % channels.length], is_test_booking: i === 7,
  }));
  return buildAcquisitionReport(rows, null, { period: 'all', now: NOW, totalCount: rows.length });
}

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function routeApi(page, counts) {
  const answer = createOwnerLayoutApi();
  const report = acquisitionReport();
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' && url.pathname !== '/api/owner/session') return json(route, {});
    if (url.pathname === '/api/owner/acquisition') {
      counts.acquisition = (counts.acquisition || 0) + 1;
      await new Promise(r => setTimeout(r, ACQUISITION_DELAY_MS));
      return json(route, report);
    }
    return json(route, await answer(url.pathname, url.searchParams));
  });
}

async function signIn(page) {
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
}

async function goView(page, view) {
  // A script click: at narrow widths the sidebar sits behind the menu button.
  await page.evaluate(v => document.querySelector(`.sidebar-nav a[data-view="${v}"]`).click(), view);
}

// Runs in the page: the top of the Social automation and Promo Control cards
// on every frame until the report has rendered (or 4s), as offsets inside the
// Marketing screen.
function trackCards() {
  const view = document.getElementById('marketing-view');
  const card = title => [...view.querySelectorAll('.v2-card')].find(c => (c.querySelector('h3') || {}).textContent === title);
  const top = el => el ? Math.round((el.getBoundingClientRect().top - view.getBoundingClientRect().top) * 10) / 10 : null;
  const t0 = performance.now();
  const frames = [];
  return new Promise(resolve => {
    function frame() {
      const report = document.getElementById('acquisition-report');
      const loaded = !!report.querySelector('table, p') && !report.querySelector('[data-acq-skeleton]');
      const shown = view.offsetParent !== null || getComputedStyle(view).display !== 'none';
      if (shown) frames.push({ t: Math.round(performance.now() - t0), social: top(card('Social automation')), promo: top(card('Promo Control')), loaded, skeleton: !!report.querySelector('[data-acq-skeleton]') });
      const done = frames.length && frames[frames.length - 1].loaded;
      if (done || performance.now() - t0 > 4000) {
        // A few frames after the report lands, so a late reflow is seen too.
        let n = 0;
        const tail = () => { frames.push({ t: Math.round(performance.now() - t0), social: top(card('Social automation')), promo: top(card('Promo Control')), loaded: true, after: true }); if (++n < 5) requestAnimationFrame(tail); else resolve(frames); };
        requestAnimationFrame(tail);
        return;
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  });
}

function movement(frames) {
  const before = frames.filter(f => !f.loaded && f.social != null);
  const after = frames.filter(f => f.loaded && f.social != null);
  if (!before.length || !after.length) return null;
  const last = after[after.length - 1];
  // The first frame where every card is on screen, data or not.
  const first = before[0];
  return { socialDown: Math.max(0, ...after.map(f => f.social - first.social)), promoDown: Math.max(0, ...after.map(f => f.promo - first.promo)), socialMoved: last.social - first.social, promoMoved: last.promo - first.promo, framesBefore: before.length, sawSkeleton: before.some(f => f.skeleton) };
}

async function openMarketing(page) {
  const track = page.evaluate(trackCards);
  await goView(page, 'marketing');
  return track;
}

test('every sidebar view shows only its own screen', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install({ time: NOW });
  await routeApi(page, {});
  await signIn(page);
  const views = await page.evaluate(() => [...document.querySelectorAll('.sidebar-nav a[data-view]')].map(a => a.dataset.view));
  expect(views.length).toBeGreaterThan(10);
  const problems = [];
  for (const view of views) {
    await goView(page, view);
    await page.waitForTimeout(150);
    const shown = await page.evaluate(() => [...document.querySelectorAll('.main [id$="-view"]')]
      .filter(el => el.parentElement && el.parentElement.closest('[id$="-view"]') === null && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0)
      .map(el => el.id));
    const own = `${view}-view`;
    if (!shown.includes(own)) problems.push(`${view}: its screen #${own} is not shown`);
    const others = shown.filter(id => id !== own);
    if (others.length) problems.push(`${view}: also shows ${others.map(id => `#${id}`).join(', ')}`);
  }
  expect(problems, problems.join('\n')).toEqual([]);
});

for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
  test(`Marketing cards stay in place while the report loads at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    test.setTimeout(90_000);
    const counts = {};
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install({ time: NOW });
    await routeApi(page, counts);
    await signIn(page);
    await page.evaluate(() => document.fonts.ready);

    // 1. First visit: nothing to size the frame from.
    const first = movement(await openMarketing(page));
    expect(first, 'the report took a frame to load').not.toBeNull();
    expect(first.socialDown, `first visit: Social automation pushed down ${first.socialDown}px`).toBeLessThanOrEqual(2);
    expect(first.promoDown, `first visit: Promo Control pushed down ${first.promoDown}px`).toBeLessThanOrEqual(2);
    expect(first.sawSkeleton, 'the loading frame is shown while the report loads').toBe(true);
    await expect(page.locator('#acquisition-status')).toContainText('All available creation dates');

    // 2. Back to Marketing in the same session: the report stays while it refreshes.
    await goView(page, 'liveops');
    await page.waitForTimeout(100);
    const before = await page.evaluate(() => document.getElementById('acquisition-report').innerHTML);
    const callsBefore = counts.acquisition;
    await goView(page, 'marketing');
    await expect.poll(() => counts.acquisition).toBeGreaterThan(callsBefore);
    expect(await page.locator('#acquisition-report [data-acq-skeleton]').count(), 'a refresh never blanks the report').toBe(0);
    expect(await page.evaluate(() => document.getElementById('acquisition-report').innerHTML)).toBe(before);
    await expect(page.locator('#acquisition-status')).toContainText('All available creation dates');

    // 3. The next page load: the frame takes the report's exact size.
    await page.reload();
    await page.fill('#login-pw', 'local-e2e-only');
    await page.click('#login-btn');
    await expect(page.locator('#login-btn')).toBeHidden();
    await page.evaluate(() => document.fonts.ready);
    const next = movement(await openMarketing(page));
    expect(next, 'the report took a frame to load').not.toBeNull();
    expect(Math.abs(next.socialMoved), `next visit: Social automation moved ${next.socialMoved}px when the report arrived`).toBeLessThanOrEqual(2);
    expect(Math.abs(next.promoMoved), `next visit: Promo Control moved ${next.promoMoved}px when the report arrived`).toBeLessThanOrEqual(2);
  });
}

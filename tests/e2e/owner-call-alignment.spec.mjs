// Call at one x on every row (owner, 2026-12-24: "why the calls not align ?").
//
// A phone cell is the number in a fixed 12ch track, then Call. Call's x must
// come from that track, never from how wide the digits happen to be: DM Sans,
// the console font, has proportional digits, so "111-111-1111" is narrower than
// "000-000-0000". In a real browser, on every screen that lists phone numbers
// with Call, and across several records of each record pane:
//   1. every Call in one list (or one pane, record to record) starts at the
//      same x, within 1px;
//   2. on every row, Call starts one 12ch track plus the column gap after the
//      number's left edge (or, when the pane is too narrow and Call sits on its
//      own line, at the number's left edge). This holds in any font, so it
//      fails on a layout that sizes the number to its text even where the
//      fallback font's digits all happen to be the same width.
//
// The checks run in the page's own font. With OWNER_E2E_WEB_FONTS=1 they also
// run with DM Sans loaded from Google Fonts (a local proof; CI has no network).
// No request leaves this machine otherwise: /api/* is answered from fixtures.
import { test, expect } from '@playwright/test';
import { NOW, createOwnerLayoutApi } from './fixtures/owner-layout-fixtures.mjs';

const WEB_FONTS = process.env.OWNER_E2E_WEB_FONTS === '1';
const FONTS = WEB_FONTS ? ['page', 'dm-sans'] : ['page'];
const VIEWPORTS = [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }, { width: 1097, height: 617 }];

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openOwner(page, viewport, font) {
  const answer = createOwnerLayoutApi();
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(String(e && e.message || e).slice(0, 200)));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => {
    if (font === 'dm-sans' && /^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(route.request().url())) return route.continue();
    return route.abort();
  });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' && url.pathname !== '/api/owner/session') return json(route, {});
    return json(route, await answer(url.pathname, url.searchParams));
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  if (font === 'dm-sans') {
    const loaded = await page.evaluate(() => document.fonts.ready.then(() => document.fonts.check('14px "DM Sans"')));
    expect(loaded, 'DM Sans did not load; OWNER_E2E_WEB_FONTS=1 needs network access to Google Fonts').toBe(true);
  }
  return jsErrors;
}

async function goView(page, view) {
  // A script click: at narrow widths the sidebar sits behind the menu button.
  await page.evaluate(v => document.querySelector(`.sidebar-nav a[data-view="${v}"]`).click(), view);
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))));
}

// Runs in the page: every visible Call inside scope, with its number's box and
// the width of 12ch in the number's own font.
function measure(scope) {
  const root = document.querySelector(scope);
  if (!root) return [];
  return [...root.querySelectorAll('.c-phone')].map(wrap => {
    const btn = [...wrap.querySelectorAll('button')].find(b => /^Call\b/.test(b.textContent.trim()) && b.checkVisibility());
    const num = wrap.querySelector('.c-phone-num');
    if (!btn || !num || !num.checkVisibility()) return null;
    const ruler = document.createElement('span');
    ruler.style.cssText = 'position:absolute;visibility:hidden;width:12ch;padding:0;border:0';
    num.appendChild(ruler);
    const twelveCh = ruler.getBoundingClientRect().width;
    ruler.remove();
    const b = btn.getBoundingClientRect();
    const n = num.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(wrap).columnGap) || 0;
    return { number: num.textContent.trim(), callX: b.left, callTop: b.top, numX: n.left, numBottom: n.bottom, twelveCh, gap };
  }).filter(Boolean);
}

function trackProblems(rows, where) {
  const out = [];
  for (const r of rows) {
    const stacked = r.callTop >= r.numBottom - 1;
    const expected = stacked ? r.numX : r.numX + r.twelveCh + r.gap;
    if (Math.abs(r.callX - expected) > 1) {
      out.push(`${where}: Call for ${r.number} starts at ${r.callX.toFixed(1)}px, expected ${expected.toFixed(1)}px (${stacked ? 'its own line' : 'number + 12ch track + gap'})`);
    }
  }
  return out;
}

function spread(rows) {
  const xs = rows.map(r => r.callX);
  return xs.length ? Math.max(...xs) - Math.min(...xs) : 0;
}

const LISTS = [
  { name: 'Customers', view: 'customers', ready: '#cust-tbody tr', scope: '#cust-tbody', min: 3 },
  { name: 'Easer payout ledger', view: 'analytics', ready: '#fin-chart svg', scope: '#an-payout-body', min: 3,
    act: async page => { await page.click('.fin-tabbar [data-fin-tab="ledger"]'); await expect(page.locator('#an-payout-body .c-phone').first()).toBeVisible(); } },
];
const RECORDS = [
  { name: 'Booking record', view: 'bookings', list: '#bookings-view .booking-card', open: '#detail-panel.open', scope: '#detail-panel' },
  { name: 'Easer record', view: 'assemblers', list: '#asm-tbody [data-view-asm]', open: '#asm-detail-modal.open', scope: '#asm-detail-modal',
    close: async page => { await page.evaluate(() => document.getElementById('asm-detail-modal').classList.remove('open')); } },
  { name: 'Case', view: 'cases', list: '#cases-list .cases-row', open: '#cases-detail [data-case-pane="overview"]', scope: '#cases-detail' },
  { name: 'Partner', view: 'partners', list: '#partners-list .partners-row', open: '#partners-detail h3', scope: '#partners-detail' },
];

for (const font of FONTS) {
  for (const viewport of VIEWPORTS) {
    test(`Call lines up in lists, ${font} font at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      test.setTimeout(90_000);
      const jsErrors = await openOwner(page, viewport, font);
      const problems = [];
      for (const list of LISTS) {
        await goView(page, list.view);
        await expect(page.locator(list.ready).first(), `waiting for ${list.ready}`).toBeVisible({ timeout: 15_000 });
        if (list.act) await list.act(page);
        await settle(page);
        const rows = await page.evaluate(measure, list.scope);
        expect(rows.length, `${list.name}: Call buttons found`).toBeGreaterThanOrEqual(list.min);
        expect(new Set(rows.map(r => r.number)).size, `${list.name}: numbers of different digits`).toBeGreaterThan(1);
        const s = spread(rows);
        if (s > 1) problems.push(`${list.name}: Call x differs by ${s.toFixed(1)}px across ${rows.length} rows (${rows.map(r => `${r.number} at ${r.callX.toFixed(1)}`).slice(0, 6).join(', ')})`);
        problems.push(...trackProblems(rows, list.name));
      }
      expect(problems, problems.join('\n')).toEqual([]);
      expect(jsErrors).toEqual([]);
    });

    test(`Call lines up from record to record, ${font} font at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      test.setTimeout(120_000);
      const jsErrors = await openOwner(page, viewport, font);
      const problems = [];
      for (const rec of RECORDS) {
        await goView(page, rec.view);
        await expect(page.locator(rec.list).first(), `waiting for ${rec.list}`).toBeVisible({ timeout: 15_000 });
        const n = Math.min(4, await page.locator(rec.list).count());
        const rows = [];
        for (let i = 0; i < n; i++) {
          await page.locator(rec.list).nth(i).click();
          await expect(page.locator(rec.open).first()).toBeVisible({ timeout: 10_000 });
          await settle(page);
          rows.push(...(await page.evaluate(measure, rec.scope)).map(r => ({ ...r, record: i })));
          if (rec.close) await rec.close(page);
        }
        expect(rows.length, `${rec.name}: Call buttons found across ${n} records`).toBeGreaterThanOrEqual(1);
        // One spread per kind of Call in the pane: the records are compared
        // with each other, not one record's buttons with its own.
        const byRecord = rows.filter((r, idx) => rows.findIndex(x => x.record === r.record) === idx);
        const s = spread(byRecord);
        if (s > 1) problems.push(`${rec.name}: Call x differs by ${s.toFixed(1)}px across ${byRecord.length} records (${byRecord.map(r => `${r.number} at ${r.callX.toFixed(1)}`).join(', ')})`);
        problems.push(...trackProblems(rows, rec.name));
      }
      expect(problems, problems.join('\n')).toEqual([]);
      expect(jsErrors).toEqual([]);
    });
  }
}

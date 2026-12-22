// Owner Easer Notices panel (engagement program PR A, 2026-12-22).
//
// Every /api/owner/easer-notices answer here comes from the real handler
// (api/owner/easer-notices.js) over an in-memory database, so the page renders
// real server verdicts: the counts are the lengths of the server's lists, the
// confirmation names the number the server will send to, and a refusal shows
// the server's own reason. The email itself is rendered at 640px and 390px.
// No request leaves this machine.
import { test, expect } from '@playwright/test';
import { createOwnerEaserNoticesHandler } from '../../api/owner/easer-notices.js';

const OPEN_NOW = new Date('2026-12-22T18:00:00Z');
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const profile = (n, name, over = {}) => ({
  id: u(n), role: 'assembler', status: 'active', full_name: name, email: `easer${n}@mail.co`,
  account_closure_status: null, stripe_connect_payouts_enabled: true, is_demo_account: false, ...over,
});

function fakeSb(tables) {
  const match = (row, [op, col, val]) => (op === 'eq' ? row[col] === val : op === 'in' ? val.includes(row[col]) : op === 'gte' ? String(row[col] ?? '') >= String(val) : true);
  return {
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
}

function server({ now = OPEN_NOW } = {}) {
  const tables = {
    profiles: [
      profile(1, 'Marcus Reed'),
      profile(2, 'Ana Lopez'),
      profile(3, 'Luis Munoz'),
      profile(4, 'Test Easer', { email: 'testeaser@assembleatease.com' }),
      profile(5, 'Demo Reviewer', { is_demo_account: true }),
    ],
    bookings: [{ assembler_id: u(1), status: 'completed', completed_at: '2026-08-01T00:00:00Z', is_test_booking: false }],
    notification_log: [{ channel: 'email', notification_type: 'easer_notice_holiday_payout_dates', recipient_user_id: u(3), status: 'provider_accepted', sent_at: '2026-12-22T15:00:00Z' }],
  };
  const sent = [];
  const handler = createOwnerEaserNoticesHandler({
    getSb: () => fakeSb(tables),
    verify: () => true,
    send: async m => { sent.push(m); return { ok: true }; },
    acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
    log: async () => ({ ok: true }), record: async () => ({ ok: true }),
    now: () => now,
    audienceDeps: {
      isStripeConnectEnabled: () => true,
      loadContractorTaxYear: async () => ({ available: true, easers: [{ assemblerId: u(1), stripePaidCents: 250000, ytdPaidCents: 250000, tipCents: 0, ytdReimbursedCents: 0 }] }),
    },
  });
  async function answer(method, body) {
    const out = { status: 200, body: null };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
    await handler({ method, headers: {}, body }, res);
    return out;
  }
  return { tables, sent, answer };
}

async function openPanel(page, srv) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  const posts = [];
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/owner/session') return reply({ token: 'e2e-session' });
    if (path === '/api/owner/easer-notices') {
      const body = req.method() === 'POST' ? JSON.parse(req.postData() || '{}') : undefined;
      if (body) posts.push(body);
      const out = await srv.answer(req.method(), body);
      return reply(out.body, out.status);
    }
    if (path === '/api/booking/list') return reply({ bookings: [], count: 0 });
    return reply({});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.click('.sidebar-nav [data-view="easer-notices"]');
  await expect(page.locator('.topbar-title')).toHaveText('Easer Notices');
  return posts;
}

test('Counts are the server lists, the confirmation states the count, and a refusal shows the server reason', async ({ page }) => {
  const srv = server();
  const posts = await openPanel(page, srv);
  const card = page.locator('[data-notice="holiday-payout-dates-2026"]');
  await expect(card).toBeVisible();
  await expect(card.locator('.notices-title')).toHaveText('Holiday payout dates (Christmas and New Year)');
  // Demo and test accounts are not in the audience: 3 real Easers, 1 already sent.
  await expect(card.locator('[data-count="audience"]')).toHaveText('3');
  await expect(card.locator('[data-count="sent"]')).toHaveText('1');
  await expect(card.locator('[data-count="pending"]')).toHaveText('2');
  await expect(card.locator('[data-status]')).toHaveText('Partly sent');
  await expect(card).toContainText('Left out: 1 demo account, 1 test account, 0 without an email.');

  // Opening a number shows exactly the rows it counted.
  await card.locator('[data-list="pending"]').click();
  await expect(card.locator('.notices-names li')).toHaveCount(2);
  await expect(card.locator('.notices-names')).toContainText('Ana Lopez');
  await expect(card.locator('.notices-names')).toContainText('Marcus Reed');
  await expect(card.locator('.notices-names')).not.toContainText('Luis Munoz');

  // Send asks first, and says how many.
  await card.getByRole('button', { name: 'Send to 2 Easers' }).click();
  await expect(card.locator('.notices-confirm-text')).toHaveText('Send "Holiday payout dates and the week after Christmas" to 2 Easers now? Each Easer gets it once.');
  expect(srv.sent).toHaveLength(0);

  // Someone joined since the page loaded: the server refuses, and says why.
  srv.tables.profiles.push(profile(6, 'Kim Tran'));
  await card.locator('[data-notice-send-confirm]').click();
  await expect(card.locator('[data-message]')).toHaveText('The list changed: 3 Easers are waiting for this notice now, not 2. Review the list and press Send again.');
  await expect(card.locator('[data-count="pending"]')).toHaveText('3', { timeout: 5000 });
  expect(posts.at(-1)).toEqual({ action: 'send', key: 'holiday-payout-dates-2026', confirmCount: 2 });
  expect(srv.sent).toHaveLength(0);

  // Confirming the new number sends to exactly those Easers.
  await card.getByRole('button', { name: 'Send to 3 Easers' }).click();
  await card.locator('[data-notice-send-confirm]').click();
  await expect(card.locator('[data-message]')).toHaveText('3 sent.');
  expect(srv.sent.map(m => m.meta.recipientUserId).sort()).toEqual([u(1), u(2), u(6)]);
});

test('A closed notice keeps Send disabled and shows the reason', async ({ page }) => {
  const srv = server({ now: new Date('2026-12-26T15:00:00Z') });
  await openPanel(page, srv);
  const card = page.locator('[data-notice="holiday-payout-dates-2026"]');
  await expect(card.locator('[data-status]')).toHaveText('Closed');
  await expect(card.locator('[data-notice-send]')).toBeDisabled();
  await expect(card.locator('[data-refusal]')).toHaveText('This notice could be sent through December 24, 2026 (Central time). Its dates are now in the past, so it is closed.');
});

test('Preview opens the rendered email for one real Easer, first name only', async ({ page }) => {
  const srv = server();
  await openPanel(page, srv);
  await page.locator('[data-notice="holiday-payout-dates-2026"]').getByRole('button', { name: 'Preview' }).click();
  const modal = page.locator('#easer-notice-preview');
  await expect(modal).toBeVisible();
  await expect(page.locator('#easer-notice-preview-subject')).toHaveText('Holiday payout dates and the week after Christmas');
  const frame = page.frameLocator('#easer-notice-preview-frame');
  await expect(frame.locator('h1')).toHaveText('Holiday payout dates');
  await expect(frame.locator('body')).toContainText('Hi Ana,');
  await expect(frame.locator('body')).not.toContainText('Lopez');
  await expect(frame.locator('body')).toContainText('The AssembleAtEase Team');
  await page.getByRole('button', { name: 'Phone' }).click();
  await expect.poll(() => page.locator('#easer-notice-preview-frame').evaluate(el => el.style.width)).toBe('390px');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(modal).toBeHidden();
});

for (const key of ['holiday-payout-dates-2026', 'tax-details-2026']) {
  for (const width of [640, 390]) {
    test(`${key} email renders cleanly at ${width}px`, async ({ page }) => {
      const srv = server();
      const preview = await srv.answer('POST', { action: 'preview', key });
      expect(preview.status).toBe(200);
      await page.route(/^(?!about:)/, route => route.abort());
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(preview.body.html);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBe(0);
      const button = page.locator('a.btn-a');
      await expect(button).toHaveCount(1);
      const box = await button.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(48);
      if (width === 390) expect(box.width).toBeGreaterThan(300);
      const bodySize = await page.locator('.content-pad p.c-body').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      expect(bodySize).toBeGreaterThanOrEqual(16);
      await expect(page.getByText('This notice is sent to AssembleAtEase Easers about payouts and tax forms.')).toBeVisible();
      await expect(page.getByText(/AssembleAtEase LLC · 9169 W State St #3847, Garden City, ID 83714/)).toBeVisible();
      await expect(page.locator('body')).not.toContainText('Unsubscribe');
    });
  }
}

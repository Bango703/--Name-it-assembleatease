// Write a notice to Easers (owner, 2026-12-24: "can i write my own something
// as well that can be sent to all easers ? ... it will be to each indivual
// with names right ?").
//
// Every /api/owner/easer-custom-notice and /api/owner/easer-notices answer here
// comes from the real handlers over the in-memory database in
// tests/e2e/fixtures/easer-custom-notice-db.mjs, which refuses what migration
// 154 refuses. So the page renders the server's verdicts: the audience is the
// server's list, Send names the server's count, a refusal is the server's own
// sentence, and each email is one Easer's, greeted by first name.
// No request leaves this machine; no email is sent.
import { test, expect } from '@playwright/test';
import { createOwnerEaserCustomNoticeHandler } from '../../api/owner/easer-custom-notice.js';
import { createOwnerEaserNoticesHandler } from '../../api/owner/easer-notices.js';
import { fakeSb, fakeProvider } from './fixtures/easer-custom-notice-db.mjs';

const NOW = new Date('2026-12-24T18:00:00Z');
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const profile = (n, name, over = {}) => ({
  id: u(n), role: 'assembler', status: 'active', full_name: name, email: `easer${n}@mail.co`,
  account_closure_status: null, stripe_connect_payouts_enabled: true, is_demo_account: false, ...over,
});

function server({ migrated = true } = {}) {
  const tables = {
    profiles: [
      profile(1, 'Ana Lopez'),
      profile(2, 'Marcus Reed'),
      profile(3, 'Rafael Ibarra', { status: 'suspended' }),
      profile(4, 'Test Easer', { email: 'testeaser@assembleatease.com' }),
      profile(5, 'Demo Reviewer', { is_demo_account: true }),
    ],
    bookings: [],
    notification_log: [],
    easer_custom_notices: [],
    platform_schema_state: migrated ? [{ migration_number: 154, migration_name: 'easer_custom_notices' }] : [],
  };
  const sb = fakeSb(tables);
  const provider = fakeProvider(tables, { now: NOW });
  const deps = {
    getSb: () => sb, verify: () => true, send: provider.send,
    acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
    log: async () => ({ ok: true }), record: async () => ({ ok: true }), now: () => NOW,
    checkBlock: async () => ({ blocked: false }), budget: async () => ({ ceiling: 1000, remaining: 1000 }),
    audienceDeps: { isStripeConnectEnabled: () => true, loadContractorTaxYear: async () => ({ available: true, easers: [] }) },
  };
  const custom = createOwnerEaserCustomNoticeHandler(deps);
  const builtIn = createOwnerEaserNoticesHandler(deps);
  async function answer(handler, method, body, query) {
    const out = { status: 200, body: null };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
    await handler({ method, headers: {}, body, query }, res);
    return out;
  }
  return { tables, provider, custom: (m, b, q) => answer(custom, m, b, q), builtIn: (m, b, q) => answer(builtIn, m, b, q) };
}

async function openPanel(page, srv, viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  const posts = [];
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/owner/session') return reply({ token: 'e2e-session' });
    const body = req.method() === 'POST' ? JSON.parse(req.postData() || '{}') : undefined;
    const query = Object.fromEntries(url.searchParams);
    if (url.pathname === '/api/owner/easer-custom-notice') {
      if (body) posts.push(body);
      const out = await srv.custom(req.method(), body, query);
      return reply(out.body, out.status);
    }
    if (url.pathname === '/api/owner/easer-notices') {
      const out = await srv.builtIn(req.method(), body, query);
      return reply(out.body, out.status);
    }
    if (url.pathname === '/api/booking/list') return reply({ bookings: [], count: 0 });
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

const composer = page => page.locator('#easer-custom-notice');

test('Write, save and send a notice: one email per Easer, greeted by first name, the server count on Send', async ({ page }) => {
  const srv = server();
  const posts = await openPanel(page, srv);
  const box = composer(page);
  await expect(box.locator('h3')).toHaveText('Write a notice');
  await expect(box.locator('[data-compose-signature]')).toHaveText('Signed The AssembleAtEase Team.');
  // The audience is the server's: two active Easers; demo and test accounts left out by name.
  await expect(box.locator('#easer-compose-audience')).toHaveValue('active');
  await expect(box.locator('[data-count="audience"]')).toHaveText('2');
  await expect(box.locator('[data-left-out]')).toContainText('1 demo account');
  // Built-in notices still render under their own heading.
  await expect(page.locator('#easer-notices-body [data-notice]').first()).toBeVisible();
  await expect(page.locator('#easer-history-body [data-history-empty]')).toHaveText('No notices yet.');

  await box.locator('#easer-compose-subject').fill('Holiday hours');
  await box.locator('#easer-compose-message').fill('We are open on December 26.\n\nOffers come in as usual. <b>Thank you</b> & see you soon.');
  await expect(box.locator('[data-counter="subject"]')).toHaveText('13/120');
  // Send before saving saves first, then asks with the server's count.
  await box.getByRole('button', { name: 'Save draft' }).click();
  await expect(box.locator('[data-compose-message]')).toHaveText('Draft saved.');
  await expect(box.locator('[data-compose-status]')).toHaveText('Draft');
  await expect(box.locator('[data-compose-send]')).toHaveText('Send to 2 Easers');
  expect(srv.provider.sent).toHaveLength(0);

  await box.locator('[data-compose-send]').click();
  await expect(box.locator('.notices-confirm-text')).toContainText('Send "Holiday hours" to 2 Easers');
  expect(srv.provider.sent).toHaveLength(0);
  await box.locator('[data-compose-send-confirm]').click();
  await expect(box.locator('[data-compose-message]')).toContainText('2 sent');
  const send = posts.find(p => p.action === 'send');
  expect(send.confirmCount).toBe(2);

  // One email per Easer, each greeted by first name, every typed character escaped.
  const sent = srv.provider.sent;
  expect(sent.map(m => m.meta.recipientUserId).sort()).toEqual([u(1), u(2)]);
  for (const [id, first, last] of [[u(1), 'Ana', 'Lopez'], [u(2), 'Marcus', 'Reed']]) {
    const m = sent.find(x => x.meta.recipientUserId === id);
    expect(m.subject).toBe('Holiday hours');
    expect(m.html).toContain(`Hi ${first},`);
    expect(m.html).not.toContain(last);
    expect(m.html).toContain('&lt;b&gt;Thank you&lt;/b&gt; &amp; see you soon.');
    expect(m.html).not.toContain('<b>Thank you</b>');
  }

  // Sent: read-only, no Send, and the history row carries the server's counts.
  await expect(box.locator('[data-compose-status]')).toHaveText('Sent');
  await expect(box.locator('#easer-compose-subject')).toBeDisabled();
  await expect(box.locator('#easer-compose-message')).toBeDisabled();
  await expect(box.locator('[data-compose-send]')).toHaveCount(0);
  await expect(box.locator('[data-compose-locked]')).toHaveText('This notice was sent and cannot be changed. Write a new notice instead.');
  const row = page.locator('#easer-history-body [data-history-row]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Holiday hours');
  await expect(row).toContainText('Active Easers');
  await expect(row.locator('td').nth(4)).toHaveText('2');
});

test('The server refuses emojis and states why; the founder voice warns without blocking', async ({ page }) => {
  const srv = server();
  await openPanel(page, srv);
  const box = composer(page);
  await box.locator('#easer-compose-subject').fill('Thanks team');
  await box.locator('#easer-compose-message').fill('Great week \u{1F389}');
  await box.getByRole('button', { name: 'Save draft' }).click();
  await expect(box.locator('[data-compose-message]')).toContainText('Remove emojis before sending.');
  expect(srv.tables.easer_custom_notices).toHaveLength(0);

  await box.locator('#easer-compose-message').fill('I want to thank everyone for a great week.');
  await box.getByRole('button', { name: 'Save draft' }).click();
  await expect(box.locator('[data-compose-message]')).toHaveText('Draft saved.');
  await expect(box.locator('[data-compose-voice]')).toHaveText('Notices are sent in the team\'s voice. Use we instead of I.');
  await expect(box.locator('[data-compose-send]')).toBeEnabled();
});

test('Preview shows the email as one real Easer, first name only', async ({ page }) => {
  const srv = server();
  await openPanel(page, srv);
  const box = composer(page);
  await box.locator('#easer-compose-subject').fill('Parking on game days');
  await box.locator('#easer-compose-message').fill('Allow extra time for parking downtown.');
  await box.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('#easer-notice-preview')).toBeVisible();
  await expect(page.locator('#easer-notice-preview-subject')).toHaveText('Parking on game days');
  const frame = page.frameLocator('#easer-notice-preview-frame');
  await expect(frame.locator('body')).toContainText(/Hi (Ana|Marcus),/);
  await expect(frame.locator('body')).toContainText('Allow extra time for parking downtown.');
  await expect(frame.locator('body')).toContainText('The AssembleAtEase Team');
  await expect(frame.locator('body')).not.toContainText(/Lopez|Reed/);
  expect(srv.provider.sent).toHaveLength(0);
});

test('Before migration 154 the composer says what to run, saves nothing, and the built-in notices still work', async ({ page }) => {
  const srv = server({ migrated: false });
  await openPanel(page, srv);
  await expect(composer(page).locator('[data-compose-migration]')).toHaveText('Writing a notice needs database migration 154. Run it, then try again. Nothing was saved.');
  await expect(page.locator('#easer-notices-history')).toBeHidden();
  await expect(page.locator('#easer-notices-body [data-notice]').first()).toBeVisible();
  expect(srv.tables.easer_custom_notices).toHaveLength(0);
});

test('On a phone the composer and history fit the screen', async ({ page }) => {
  const srv = server();
  await openPanel(page, srv);
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await composer(page).boundingBox();
  const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(scroll).toBeLessThanOrEqual(0);
  expect(box.width).toBeLessThanOrEqual(390);
});

test('Your notices fits without sideways scrolling at 1280 and wider, with the widest audience and date', async ({ page }) => {
  const srv = server();
  for (const width of [1280, 1536, 1920]) {
    await openPanel(page, srv, { width, height: 720 });
    if (!srv.tables.easer_custom_notices.length) {
      const box = composer(page);
      await box.locator('#easer-compose-subject').fill('Holiday hours');
      await box.locator('#easer-compose-message').fill('We are open on December 26.');
      await box.locator('#easer-compose-audience').selectOption('active_and_suspended');
      await box.getByRole('button', { name: 'Save draft' }).click();
      await expect(box.locator('[data-compose-message]')).toHaveText('Draft saved.');
      await box.locator('[data-compose-send]').click();
      await box.locator('[data-compose-send-confirm]').click();
      await expect(box.locator('[data-compose-status]')).toHaveText('Sent');
    }
    await expect(page.locator('#easer-history-body [data-history-row]')).toHaveCount(1);
    await expect(page.locator('#easer-history-body [data-history-row]')).toContainText('Active and suspended Easers');
    const wrap = await page.evaluate(() => { const w = document.querySelector('#easer-history-body .c-table-wrap'); return { scroll: w.scrollWidth, client: w.clientWidth }; });
    expect(wrap.scroll, `Your notices at ${width}: ${wrap.scroll}px of columns in ${wrap.client}px`).toBeLessThanOrEqual(wrap.client + 1);
  }
});

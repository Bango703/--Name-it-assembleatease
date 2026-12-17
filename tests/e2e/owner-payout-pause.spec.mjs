// Pausing one Easer payout from the owner's booking screen (owner, 2026-12-17,
// AAE-JMVJPSQXFJ: a customer reported the equipment was not assembled correctly
// and the Easer's pay was due to leave automatically within hours).
// In a real browser:
//   - a completed job with unsent pay offers Pause payout; it asks what happened
//     in the panel (no browser dialog) and sends only the booking and the reason;
//   - a refusal shows the server's reason and changes nothing;
//   - a paused payout says so, with the reason, and offers Resume payout;
//   - a payout already sent offers no pause.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';

const SHOTS = process.env.PAUSE_SHOTS || '';

const DONE = {
  id: 'b-done', ref: 'AAE-PAUSE-E2E', status: 'completed', payment_status: 'captured', service: 'Fitness Equipment',
  date: '2026-12-15', time: '8:00 AM - 10:00 AM', service_city: 'Crawford', service_zip: '76638',
  customer_name: 'Sam Example', customer_email: 'sam@example.test', customer_phone: '5125550100',
  total_price: 39414, tax_amount: 3004, amount_charged: 39414, assembler_id: 'e1', assembler_name: 'Luis Example',
  assembler_accepted_at: '2026-12-11T18:00:00Z', assembler_due: 25487, easer_bonus_cents: 9750,
  payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', completed_at: '2026-12-16T22:50:53Z',
  created_at: '2026-12-10T20:57:00Z', is_test_booking: false, source: 'online',
  payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null,
};

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openBooking(page, { booking = DONE, answer } = {}) {
  const posts = [];
  let current = booking;
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, (route) => route.abort());
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/booking/list') return json(route, { bookings: [current], count: 1 });
    if (path === '/api/owner/live-ops') return json(route, { businessDate: '2026-12-17', summary: {}, alerts: [] });
    if (path === '/api/owner/payout-pause') {
      const body = JSON.parse(request.postData() || '{}');
      posts.push(body);
      const reply = answer ? answer(body) : null;
      if (reply) return json(route, reply.body, reply.status);
      current = body.action === 'pause'
        ? { ...current, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: body.reason, payout_paused_by: 'owner' }
        : { ...current, payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null };
      return json(route, { success: true, message: body.action === 'pause' ? 'Payout paused. Luis Example is not paid the $352.37 until you resume it.' : 'Payout resumed. It is sent to the Easer at the start of the next hour.' });
    }
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="bookings"]').first().click();
  await page.click('#tabs .tab[data-status="all"]');
  await page.locator('#bookings-list .bk-row').first().click();
  await expect(page.locator('#detail-actions')).toBeVisible();
  return posts;
}

test('the owner pauses a payout with a reason, in the panel', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs += 1; d.dismiss(); });
  const posts = await openBooking(page);
  const section = page.locator('#payout-pause-section');
  await expect(section).toBeVisible();
  await expect(section).toContainText("The customer's payment, tax and our fee do not change.");
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/offer.png` });
  await section.getByRole('button', { name: 'Pause payout' }).click();
  await page.fill('#payout-pause-text', 'Customer says the machine was not assembled correctly.');
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/form.png` });
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#toast')).toContainText('Payout paused. Luis Example is not paid the $352.37');
  expect(posts).toEqual([{ bookingId: 'b-done', action: 'pause', reason: 'Customer says the machine was not assembled correctly.' }]);
  await expect(section).toContainText('Paused by you');
  await expect(section).toContainText('Customer says the machine was not assembled correctly.');
  await expect(section.getByRole('button', { name: 'Resume payout' })).toBeVisible();
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/paused.png` });
  expect(dialogs).toBe(0);
});

test('a refused pause shows the server reason and changes nothing', async ({ page }) => {
  const posts = await openBooking(page, {
    answer: () => ({ status: 409, body: { error: 'This payout has already been sent, so it cannot be paused.', code: 'PAYOUT_ALREADY_SENT' } }),
  });
  const section = page.locator('#payout-pause-section');
  await section.getByRole('button', { name: 'Pause payout' }).click();
  await page.fill('#payout-pause-text', 'Customer says the machine was not assembled correctly.');
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#payout-pause-error')).toHaveText('This payout has already been sent, so it cannot be paused.');
  await expect(page.locator('#payout-pause-confirm')).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('a paused payout shows its reason and resumes', async ({ page }) => {
  const posts = await openBooking(page, {
    booking: { ...DONE, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner' },
  });
  const section = page.locator('#payout-pause-section');
  await expect(section).toContainText('Customer reported an assembly problem.');
  await expect(section).toContainText('Luis Example is not paid until you resume it.');
  await section.getByRole('button', { name: 'Resume payout' }).click();
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#toast')).toContainText('Payout resumed.');
  expect(posts).toEqual([{ bookingId: 'b-done', action: 'resume', note: '' }]);
  await expect(section.getByRole('button', { name: 'Pause payout' })).toBeVisible();
});

test('a payout already sent offers no pause', async ({ page }) => {
  await openBooking(page, { booking: { ...DONE, payout_status: 'transferred', stripe_transfer_id: 'tr_e2e' } });
  await expect(page.locator('#payout-pause-section')).toBeHidden();
});

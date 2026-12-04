// An unpaid checkout on the owner's booking screen, in a real browser.
//
// AAE-SWYEKDE7TW, 2026-12-04: the customer never finished paying with Klarna.
// The owner's Cancel dialog said 15% "may be charged" and offered to waive it;
// the server would have charged nothing. The screen also offered a Decline the
// server always refuses and a "Resend Details" that would tell the customer
// someone was coming, and the Today badge counted it as a job.
// Each test is one of those, fixed: the dialog shows the server's preview,
// one closing button, no booking-details resend, and no Today job.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';

const NOW = new Date('2026-12-04T16:30:00Z'); // 10:30 AM in Austin
const UNPAID = {
  id: 'b-unpaid', ref: 'AAE-UNPAID-E2E', status: 'pending', payment_status: 'pending', payment_method_type: 'klarna',
  stripe_payment_intent_id: 'pi_e2e', date: '2026-12-04', time: '12:00 PM – 2:00 PM', service: 'Office Assembly',
  service_city: 'Grand Prairie', service_zip: '75050', customer_name: 'Sam Example', customer_email: 'sam@example.test',
  customer_phone: '5125550100', total_price: 11258, tax_amount: 858, service_call_fee: 500,
  created_at: '2026-12-03T20:57:00Z', is_test_booking: false, source: 'online',
  // What list.js decides for this row.
  _stage: 'payment_unfinished', _stage_label: 'Payment not finished', _stage_kind: 'warn', _decline_allowed: false,
};
const PREVIEW_LINES = [
  'The customer never finished paying. Nothing is charged, and the open payment request is closed.',
  'The customer is emailed that the booking is cancelled.',
];

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openUnpaid(page, { preview = { preview: { lines: PREVIEW_LINES, waivable: false, chargeable: false } }, previewStatus = 200, booking = UNPAID } = {}) {
  const posts = [];
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/booking/list') return json(route, { bookings: [booking], count: 1 });
    if (path === '/api/owner/live-ops') return json(route, { businessDate: '2026-12-04', summary: {}, alerts: [] });
    if (path === '/api/booking/cancel' && request.method() === 'GET') {
      return json(route, previewStatus === 200 ? preview : { error: 'Database read timed out' }, previewStatus);
    }
    if (path === '/api/booking/cancel' && request.method() === 'POST') {
      posts.push(JSON.parse(request.postData() || '{}'));
      return json(route, { success: true, ownerSummary: 'Booking cancelled. Nothing was charged; the open payment request is closed. The customer was emailed.' });
    }
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  return posts;
}

async function openRecord(page) {
  await page.locator('a[data-view="bookings"]').first().click();
  await page.click('#tabs .tab[data-status="all"]');
  await page.locator('#bookings-list .bk-row').first().click();
  await expect(page.locator('#detail-actions')).toBeVisible();
}

test('the Cancel dialog shows what the server will do, with nothing to waive', async ({ page }) => {
  const posts = await openUnpaid(page);
  await openRecord(page);
  await page.locator('#detail-actions [data-action="cancel"]').click();
  await expect(page.locator('#reason-modal-desc')).toContainText('The customer never finished paying. Nothing is charged');
  await expect(page.locator('#reason-modal-desc')).toContainText('The customer is emailed');
  await expect(page.locator('#reason-modal-desc')).not.toContainText('may be charged');
  await expect(page.locator('#waive-fee-row')).toBeHidden();
  await expect(page.locator('#reason-confirm')).toBeEnabled();
  await page.click('#reason-confirm');
  await expect(page.locator('#toast')).toContainText('Nothing was charged; the open payment request is closed.');
  expect(posts).toEqual([{ bookingId: 'b-unpaid' }]);
});

test('if the preview cannot load, Confirm stays off and says why', async ({ page }) => {
  await openUnpaid(page, { previewStatus: 503 });
  await openRecord(page);
  await page.locator('#detail-actions [data-action="cancel"]').click();
  await expect(page.locator('#reason-modal-desc')).toContainText('could not be loaded: Database read timed out');
  await expect(page.locator('#reason-confirm')).toBeDisabled();
  // Another action's dialog is never left disabled behind it.
  await page.click('#reason-cancel');
  await page.locator('#detail-actions [data-action="send-payment"]').waitFor();
});

test('one closing button, no booking-details resend, and the payment link leads', async ({ page }) => {
  await openUnpaid(page);
  await openRecord(page);
  const actions = page.locator('#detail-actions');
  await expect(actions.locator('[data-action="decline"]')).toHaveCount(0);
  await expect(actions.locator('[data-action="cancel"]')).toHaveCount(1);
  await expect(actions.locator('[data-action="resend-booking-details"]')).toHaveCount(0);
  await expect(actions.locator('.owner-next-action [data-action="send-payment"]')).toHaveText('Email Secure Payment Link');
  await expect(page.locator('#bookings-list .bk-row').first()).toContainText('Payment not finished');
});

test('an unpaid checkout is not a job on Today', async ({ page }) => {
  await openUnpaid(page);
  await expect(page.locator('#nav-today')).toBeHidden();
});

test('a payment link already delivered is shown, and the button says Resend', async ({ page }) => {
  await openUnpaid(page, { booking: { ...UNPAID, _payment_link_last: { status: 'delivered', sentAt: '2026-12-03T21:28:51Z', deliveredAt: '2026-12-03T21:28:52Z' } } });
  await openRecord(page);
  const actions = page.locator('#detail-actions');
  await expect(actions).toContainText('Payment link last sent');
  await expect(actions).toContainText('delivered.');
  await expect(actions.locator('.owner-next-action [data-action="send-payment"]')).toHaveText('Resend Secure Payment Link');
});

test('an unreadable send history is said, not shown as never sent', async ({ page }) => {
  await openUnpaid(page, { booking: { ...UNPAID, _payment_link_last: { unknown: true } } });
  await openRecord(page);
  await expect(page.locator('#detail-actions')).toContainText('Earlier payment links could not be checked.');
});

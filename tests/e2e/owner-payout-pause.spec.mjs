// Pausing one Easer payout from the owner's booking screen (owner, 2026-12-17,
// AAE-JMVJPSQXFJ: a customer reported the equipment was not assembled correctly
// and the Easer's pay was due to leave automatically within hours).
// In a real browser:
//   - a completed job with unsent pay offers Pause payout; in the panel (no
//     browser dialog) it asks what the customer reported, shows the exact words
//     the Easer will be shown for it, asks what happened, and sends only the
//     booking, the ground and the note;
//   - a refusal shows the server's reason and changes nothing;
//   - a paused payout shows its ground, what the Easer sees and the owner's
//     note, and resumes only with how it was resolved;
//   - a payout already sent offers no pause.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import { PAYOUT_PAUSE_CATEGORIES, PAYOUT_PAUSE_OUTCOMES, easerPauseMessage } from '../../api/_payout-pause.js';

// What GET /api/owner/payout-pause returns, built from the module that owns it.
const OPTIONS = {
  categories: PAYOUT_PAUSE_CATEGORIES.map(c => ({ key: c.key, label: c.label, easerMessage: easerPauseMessage(c.key) })),
  outcomes: PAYOUT_PAUSE_OUTCOMES.map(o => ({ key: o.key, label: o.label })),
  reasonMin: 10,
  reasonMax: 1000,
};
const WORK_MESSAGE = easerPauseMessage('work_problem');

const SHOTS = process.env.PAUSE_SHOTS || '';

const DONE = {
  id: 'b-done', ref: 'AAE-PAUSE-E2E', status: 'completed', payment_status: 'captured', service: 'Fitness Equipment',
  date: '2026-12-15', time: '8:00 AM - 10:00 AM', service_city: 'Crawford', service_zip: '76638',
  customer_name: 'Sam Example', customer_email: 'sam@example.test', customer_phone: '5125550100',
  total_price: 39414, tax_amount: 3004, amount_charged: 39414, assembler_id: 'e1', assembler_name: 'Luis Example',
  assembler_accepted_at: '2026-12-11T18:00:00Z', assembler_due: 25487, easer_bonus_cents: 9750,
  payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', completed_at: '2026-12-16T22:50:53Z',
  created_at: '2026-12-10T20:57:00Z', is_test_booking: false, source: 'online',
  payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null, payout_pause_category: null,
};

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openBooking(page, { booking = DONE, answer, fundingLine = null } = {}) {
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
    if (path === '/api/owner/payout-pause' && request.method() === 'GET') return json(route, OPTIONS);
    // The one server line for a Connect payout (fundingStatusForOwner).
    if (path === '/api/owner/easer-pay-in-stripe') return json(route, { connectEnabled: true, line: fundingLine });
    if (path === '/api/owner/payout-pause') {
      const body = JSON.parse(request.postData() || '{}');
      posts.push(body);
      const reply = answer ? answer(body) : null;
      if (reply) return json(route, reply.body, reply.status);
      if (body.action === 'pause' && !body.category) return json(route, { error: 'Choose what the customer reported.', code: 'CATEGORY_REQUIRED' }, 400);
      if (body.action === 'resume' && !body.outcome) return json(route, { error: 'Choose how this was resolved.', code: 'OUTCOME_REQUIRED' }, 400);
      current = body.action === 'pause'
        ? { ...current, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: body.reason, payout_paused_by: 'owner', payout_pause_category: body.category }
        : { ...current, payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null, payout_pause_category: null };
      return json(route, { success: true, easerNotified: true, message: body.action === 'pause' ? 'Payout paused. Luis Example is not paid the $352.37 until you resume it. Luis Example was emailed.' : 'Payout resumed. It is sent to the Easer at the start of the next hour. Luis Example was emailed.' });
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

test('the owner pauses a payout with a ground and a note, in the panel', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs += 1; d.dismiss(); });
  const posts = await openBooking(page);
  const section = page.locator('#payout-pause-section');
  await expect(section).toBeVisible();
  await expect(section).toContainText("The customer's payment, tax and our fee do not change.");
  await expect(section).toContainText('Luis Example is shown the reason you choose and is emailed.');
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/offer.png` });
  await section.getByRole('button', { name: 'Pause payout' }).click();
  const choice = page.locator('#payout-pause-choice');
  await expect(choice.locator('option')).toHaveText(['Choose one', ...OPTIONS.categories.map(c => c.label)]);
  await expect(page.locator('#payout-pause-preview')).toBeHidden();
  await choice.selectOption('work_problem');
  await expect(page.locator('#payout-pause-preview')).toHaveText(`Luis Example's Payouts screen will say: "${WORK_MESSAGE}" Luis Example is emailed too.`);
  await page.fill('#payout-pause-text', 'Customer says the machine was not assembled correctly.');
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/form.png` });
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#toast')).toContainText('Payout paused. Luis Example is not paid the $352.37');
  expect(posts).toEqual([{ bookingId: 'b-done', action: 'pause', category: 'work_problem', reason: 'Customer says the machine was not assembled correctly.' }]);
  await expect(section).toContainText('Paused by you');
  await expect(section).toContainText(`The customer reported a problem with the work. Luis Example's Payouts screen says: "${WORK_MESSAGE}"`);
  await expect(section).toContainText('Your note: Customer says the machine was not assembled correctly.');
  await expect(section.getByRole('button', { name: 'Resume payout' })).toBeVisible();
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/paused.png` });
  expect(dialogs).toBe(0);
});

test('a pause without a ground shows the server reason', async ({ page }) => {
  const posts = await openBooking(page);
  const section = page.locator('#payout-pause-section');
  await section.getByRole('button', { name: 'Pause payout' }).click();
  await page.fill('#payout-pause-text', 'Customer says the machine was not assembled correctly.');
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#payout-pause-error')).toHaveText('Choose what the customer reported.');
  await expect(section).not.toContainText('Paused by you');
  expect(posts).toHaveLength(1);
});

test('a refused pause shows the server reason and changes nothing', async ({ page }) => {
  const posts = await openBooking(page, {
    answer: () => ({ status: 409, body: { error: 'This payout has already been sent, so it cannot be paused.', code: 'PAYOUT_ALREADY_SENT' } }),
  });
  const section = page.locator('#payout-pause-section');
  await section.getByRole('button', { name: 'Pause payout' }).click();
  await page.locator('#payout-pause-choice').selectOption('work_problem');
  await page.fill('#payout-pause-text', 'Customer says the machine was not assembled correctly.');
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#payout-pause-error')).toHaveText('This payout has already been sent, so it cannot be paused.');
  await expect(page.locator('#payout-pause-confirm')).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('a paused payout shows its ground and resumes with how it was resolved', async ({ page }) => {
  const posts = await openBooking(page, {
    booking: { ...DONE, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner', payout_pause_category: 'work_problem' },
  });
  const section = page.locator('#payout-pause-section');
  await expect(section).toContainText('Your note: Customer reported an assembly problem.');
  await expect(section).toContainText('Luis Example is not paid until you resume it.');
  await expect(section).toContainText(WORK_MESSAGE);
  await section.getByRole('button', { name: 'Resume payout' }).click();
  await expect(page.locator('#payout-pause-choice option')).toHaveText(['Choose one', ...OPTIONS.outcomes.map(o => o.label)]);
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#payout-pause-error')).toHaveText('Choose how this was resolved.');
  await page.locator('#payout-pause-choice').selectOption('not_easer_fault');
  await expect(page.locator('#payout-pause-error')).toBeHidden();
  if (SHOTS) await section.screenshot({ path: `${SHOTS}/resume.png` });
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#toast')).toContainText('Payout resumed.');
  expect(posts.at(-1)).toEqual({ bookingId: 'b-done', action: 'resume', outcome: 'not_easer_fault', note: '' });
  await expect(section.getByRole('button', { name: 'Pause payout' })).toBeVisible();
});

test('a payout already sent offers no pause', async ({ page }) => {
  await openBooking(page, { booking: { ...DONE, payout_status: 'transferred', stripe_transfer_id: 'tr_e2e' } });
  await expect(page.locator('#payout-pause-section')).toBeHidden();
});

// Held-Pay Floor (2026-12-19): a resumed payout whose money already went to the
// bank waits for Stripe funds. The owner reads that in the Resume message and
// in one server line on the booking, never "next hour" when it is not true.
const SHORT_RESUME = 'Payout resumed. Stripe has $20.00 of the $352.37. It cannot be sent until Stripe has the full amount. Live Ops shows it. Luis Example was emailed.';

test('a resume while Stripe is short shows the server message', async ({ page }) => {
  const posts = await openBooking(page, {
    booking: { ...DONE, payout_paused_at: '2026-12-17T19:46:51Z', payout_pause_reason: 'Customer reported an assembly problem.', payout_paused_by: 'owner', payout_pause_category: 'work_problem' },
    answer: (body) => (body.action === 'resume' && body.outcome
      ? { status: 200, body: { success: true, easerNotified: true, message: SHORT_RESUME } }
      : null),
  });
  const section = page.locator('#payout-pause-section');
  await section.getByRole('button', { name: 'Resume payout' }).click();
  await page.locator('#payout-pause-choice').selectOption('not_easer_fault');
  await page.click('#payout-pause-confirm');
  await expect(page.locator('#toast')).toContainText(SHORT_RESUME);
  await expect(page.locator('#toast')).not.toContainText('start of the next hour');
  expect(posts.at(-1)).toEqual({ bookingId: 'b-done', action: 'resume', outcome: 'not_easer_fault', note: '' });
});

test('a payout waiting for Stripe funds shows the server line on the booking', async ({ page }) => {
  const line = 'Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 9:00 AM.';
  await openBooking(page, { fundingLine: line });
  await expect(page.locator('#payout-funding-line')).toHaveText(line);
  await expect(page.locator('#payout-pause-section').getByRole('button', { name: 'Pause payout' })).toBeVisible();
});

test('no line is shown when the server has nothing to say', async ({ page }) => {
  await openBooking(page, { fundingLine: null });
  await expect(page.locator('#payout-pause-section')).toBeVisible();
  await expect(page.locator('#payout-funding-line')).toBeHidden();
});

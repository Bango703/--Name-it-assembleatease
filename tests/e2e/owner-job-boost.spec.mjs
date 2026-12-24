// Job boost in the owner dashboard (owner, 2026-12-10: "i dont see where i can
// add bonus pay ... adding bonus pay after the job is complete is not how its
// done"). In a real browser with fixed data:
//   - an unstaffed confirmed job shows the Easer's pay in the Assign section,
//     next to the Easer picker, with an Add bonus button;
//   - the editor shows the server's base pay and limit before anything is
//     saved, refuses more than the job can carry, and needs a reason and a kind;
//   - saving sends exactly what was typed and reports who was told.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';

const NOW = new Date('2026-12-10T16:00:00Z');
const JOB = {
  id: '00000000-0000-4000-8000-000000000501', ref: 'AAE-BOOSTE2E01', status: 'confirmed', date: '2026-12-11', time: '8:00 AM – 10:00 AM',
  service: 'Fitness Equipment', service_city: 'Crawford', service_zip: '76638', customer_name: 'Boost Customer', customer_email: 'boost@example.test',
  customer_phone: '5125550199', address: '1 Main St, Crawford, TX 76638', total_price: 39414, tax_amount: 3004, payment_status: 'authorized',
  needs_manual_dispatch: true, easer_bonus_cents: 0, created_at: '2026-12-09T12:00:00Z',
};
// What GET /api/owner/easer-bonus answers for this job: the split it pays and the cap.
const QUOTE = { ok: true, canSet: true, blockedReason: null, baseDueCents: 25487, bonusCents: 0, totalDueCents: 25487, reason: null, maxBonusCents: 9750, platformNetAfterCents: 9750, hasEaser: false, accepted: false,
  reasonKinds: [{ code: 'timing', label: 'Timing: short notice or a holiday' }, { code: 'price', label: 'Price: the job pays too little for the work' }] };

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openJob(page, sent) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/owner/easer-bonus' && req.method() === 'POST') {
      sent.push(req.postDataJSON());
      return json(route, { ok: true, bonusCents: 9750, baseDueCents: 25487, totalDueCents: 35237, platformNetAfterCents: 0, hasEaser: false, easerNotified: false, offerHoldersNotified: 1 });
    }
    if (path === '/api/owner/easer-bonus') return json(route, QUOTE);
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/booking/list') return json(route, { bookings: [JOB], count: 1 });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="bookings"]').first().click();
  await page.click('#tabs .tab[data-status="all"]');
  await page.locator('#bookings-list .bk-row', { hasText: 'Boost Customer' }).click();
  await expect(page.locator('#detail-panel')).toContainText('AAE-BOOSTE2E01');
}

test('An unstaffed job shows Easer pay and Add bonus beside the Easer picker', async ({ page }) => {
  await openJob(page, []);
  const pay = page.locator('#assign-section #assign-pay');
  await expect(pay).toBeVisible();
  await expect(pay).toContainText('Easer pay on the offer');
  await expect(pay).toContainText('$254.87');
  await expect(pay.getByRole('button', { name: 'Add bonus' })).toBeVisible();
});

test('The editor previews the offer, refuses more than the job carries, and saves what was typed', async ({ page }) => {
  const sent = [];
  await openJob(page, sent);
  await page.locator('#assign-pay').getByRole('button', { name: 'Add bonus' }).click();
  const amount = page.locator('#bonus-amount');
  const preview = page.locator('#bonus-preview');
  const save = page.locator('#bonus-save');

  await amount.fill('120');
  await expect(preview).toContainText('The most this job can carry is $97.50.');
  await expect(save).toBeDisabled();

  await amount.fill('97.50');
  await expect(preview).toContainText('The Easer who takes it sees $352.37 ($254.87 + $97.50 bonus).');
  await expect(preview).toContainText('Platform keeps about $0.00 after fees.');
  await expect(preview).toContainText('The customer price does not change.');

  await save.click();
  await expect(preview).toContainText('Add a reason. The Easer sees it.');
  expect(sent).toHaveLength(0);

  await page.fill('#bonus-reason', 'Large dual-stack machine, long drive');
  await save.click();
  await expect(preview).toContainText('Choose whether this bonus is for timing or for price.');
  expect(sent).toHaveLength(0);

  await page.selectOption('#bonus-kind', 'price');
  await save.click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ bookingId: JOB.id, amountCents: 9750, reason: 'Large dual-stack machine, long drive', reasonKind: 'price' });
  await expect(page.locator('body')).toContainText('It shows on the offer to whoever takes the job. 1 Easer holding the offer was sent the new pay.');
});

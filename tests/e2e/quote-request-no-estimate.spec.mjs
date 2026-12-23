// A quote request on /book shows no dollar total (2026-12-22). With the
// "Request a custom quote instead of instant pricing" box ticked, the page
// used to print the catalog total as "Estimated total" all the way to the
// last step. All four real quotes priced above that figure were declined
// ($437.33 shown, $899 quoted; $353.98 / $650; $512.02 / $1,895;
// $512.02 / $849). These tests walk the real page and lock:
//   - in a quote request, the phone bar, the service badge, the summary lines
//     (the sidebar, hidden by CSS today), both job-plan cards and the review
//     step show "Price sent after review" and no "$" amount;
//   - a cart with a custom-quote item is a quote request too;
//   - a bundle loaded with the quote box ticked shows no bundle price, and a
//     bundle whose items were all removed is no quote request;
//   - step 4's button says "Review quote request" and step 5 hides the
//     AssembleCash box in every quote request, a mixed cart included;
//   - an instant-priced cart still shows its dollar figures at every step;
//   - the request sent is unchanged: isQuoteRequest true, the same items.
// Nothing leaves this machine: every /api/* call is answered here and every
// other host is blocked. Set QUOTE_SHOTS to a folder to save screenshots.
import { test, expect } from '@playwright/test';

const NOW = new Date('2026-12-17T20:00:00Z'); // 2:00 PM America/Chicago
const VISIT_DATE = '2026-12-21';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const TV = 'TV 41"–55" (standard wall)';
const TV_LINK = '/book?service=Mounting+%26+Hanging';
const PHRASE = 'Price sent after review';
const SHOTS = process.env.QUOTE_SHOTS || '';
const DOLLAR = /\$\s?\d/;

async function wire(page) {
  const log = [];
  const mocks = {
    'GET /api/booking-config': () => ({ sameDay: { enabled: false, feeCents: 6900, minLeadMinutes: 180 }, klarna: { enabled: false } }),
    'GET /api/promo': () => ({ promo: null }),
    'GET /api/gift-cards/checkout': () => ({ acceptingCodes: false }),
    'GET /api/legal-config': () => ({ customerTermsVersion: 'e2e-terms', privacyNoticeVersion: 'e2e-privacy' }),
    'POST /api/booking/quote-lead': () => ({ ok: true }),
    'POST /api/booking': () => ({ success: true, ref: 'AAE-E2E-QUOTE', bookingId: 'b-e2e', guestMutationToken: 'tok-e2e' }),
  };
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => { try { localStorage.setItem('cookie-consent', 'declined'); } catch (e) {} });
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = req.postData(); }
    const key = `${req.method()} ${url.pathname}`;
    log.push({ key, body });
    const mock = mocks[key];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mock ? mock(body) : {}) });
  });
  return log;
}

async function openItems(page, link, svc) {
  await page.goto(link);
  await page.waitForFunction((s) => window.BOOK && BOOK.currentSvc === s && BOOK.itemStage === 'items', svc);
}

const text = (page, selector) => page.locator(selector).first().evaluate((el) => el.innerText.replace(/\s+/g, ' ').trim());

async function shot(page, name) {
  if (!SHOTS) return;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

// The service list's badge for the TV row, read from the "Add another
// service" screen, then back to the items.
async function serviceBadge(page) {
  await page.locator('#item-stage-secondary-btn').click();
  await expect(page.locator('#svc-screen')).toBeVisible();
  const badge = await text(page, '.svc-row[data-service="Mounting & Hanging"] .svc-row-badge');
  await page.locator('.svc-row[data-service="Mounting & Hanging"]').click();
  await page.waitForFunction(() => BOOK.currentSvc === 'Mounting & Hanging' && BOOK.itemStage === 'items');
  return badge;
}

async function toSchedule(page) {
  await page.locator('#s1-next').click();
  await expect(page.locator('#step-3')).toBeVisible();
}

async function toContact(page) {
  await page.locator(`#dt-cal-grid button[data-date="${VISIT_DATE}"]`).click();
  await page.waitForFunction((d) => BOOK.date === d && !!BOOK.time, VISIT_DATE);
  await page.locator('#s3-street').fill('100 Congress Ave');
  await page.locator('#s3-city').fill('Austin');
  await page.locator('#s3-zip').fill('78701');
  await page.locator('#step-3 button.btn-next[onclick="goToStep4Contact()"]').click();
  await expect(page.locator('#step-4')).toBeVisible();
}

async function toReview(page) {
  await page.locator('#s4-first').fill('Test');
  await page.locator('#s4-last').fill('Customer');
  await page.locator('#s4-email').fill('e2e-test@example.com');
  await page.locator('#s4-phone').fill('512-555-0123');
  await page.locator('#s4-next-btn').click();
  await expect(page.locator('#step-5')).toBeVisible();
  await page.waitForFunction(() => !!document.getElementById('s5-order-total-row'));
}

for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${label}: a quote request with a priced item shows no dollar total at any step`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize(viewport);
    const log = await wire(page);
    await openItems(page, TV_LINK, 'Mounting & Hanging');
    await page.getByText(TV, { exact: false }).first().click();
    if (label === 'phone') await expect(page.getByTestId('running-subtotal')).toHaveText('$119');
    else await expect(page.locator('#order-lines')).toContainText('$119');

    await page.locator('#s1-quote').check();
    expect(await page.evaluate(() => BOOK.wantsQuote)).toBe(true);
    expect(await serviceBadge(page)).toBe('Selected - 1 item');
    await expect(page.locator('#s1-quote')).toBeChecked();
    if (label === 'phone') {
      await expect(page.getByTestId('running-subtotal')).toHaveText(PHRASE);
      expect(await text(page, '#mobile-step-summary')).not.toMatch(DOLLAR);
      await page.locator('#s1-quote').scrollIntoViewIfNeeded();
      await shot(page, `quote-${label}-1-items`);
    } else {
      await expect(page.locator('#order-lines')).toContainText(TV);
      expect(await text(page, '#order-lines')).not.toMatch(DOLLAR);
      await page.locator('#s1-quote').scrollIntoViewIfNeeded();
      await shot(page, `quote-${label}-1-items`);
    }

    await toSchedule(page);
    await expect(page.locator('#job-plan-preview')).toContainText(PHRASE);
    expect(await text(page, '#job-plan-preview')).not.toMatch(DOLLAR);
    await page.locator('#job-plan-preview').scrollIntoViewIfNeeded();
    await shot(page, `quote-${label}-2-schedule`);

    await toContact(page);
    await expect(page.locator('#job-plan-ready')).toContainText(PHRASE);
    expect(await text(page, '#job-plan-ready')).not.toMatch(DOLLAR);
    await expect(page.locator('#s4-next-btn')).toHaveText(/^Review quote request/);
    await page.locator('#job-plan-ready').scrollIntoViewIfNeeded();
    await shot(page, `quote-${label}-3-contact`);

    await toReview(page);
    await expect(page.locator('#s5-heading')).toHaveText('Send your quote request');
    await expect(page.locator('#s5-order-total-row')).toContainText(PHRASE);
    expect(await text(page, '#booking-summary')).not.toMatch(DOLLAR);
    expect(await text(page, '#step-5')).not.toMatch(DOLLAR);
    await expect(page.locator('#s5-ac-box')).toBeHidden();
    if (label === 'desktop') expect(await text(page, '#order-lines')).not.toMatch(DOLLAR);
    await page.locator('#s5-order-total-row').scrollIntoViewIfNeeded();
    await shot(page, `quote-${label}-4-review`);

    // Display only: the request sent is the same quote request as before.
    await page.locator('#s5-submit').click();
    await expect(page.locator('#step-confirm')).toBeVisible();
    await expect(page.locator('#step-confirm .confirm-title')).toHaveText('Quote request received');
    expect(await text(page, '#step-confirm')).not.toMatch(DOLLAR);
    const sent = log.filter((e) => e.key === 'POST /api/booking').map((e) => e.body);
    expect(sent).toHaveLength(1);
    expect(sent[0].isQuoteRequest).toBe(true);
    expect(sent[0].services).toEqual(['Mounting & Hanging']);
    expect(sent[0].items['Mounting & Hanging']).toEqual([expect.objectContaining({ name: TV, qty: 1 })]);
    expect(errors).toEqual([]);
  });
}

test('a cart with a custom-quote item is a quote request: no dollar total, box unticked', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await wire(page);
  const link = new URLSearchParams();
  link.append('add', `Mounting & Hanging|${TV}|1`);
  link.append('add', 'Outdoor & Playsets|Pergola / gazebo kit assembly — custom quote|1');
  await openItems(page, `/book?${link}`, 'Mounting & Hanging');
  expect(await page.evaluate(() => BOOK.wantsQuote)).toBe(false);
  await toSchedule(page);
  await expect(page.locator('#job-plan-preview')).toContainText(PHRASE);
  expect(await text(page, '#job-plan-preview')).not.toMatch(DOLLAR);
  expect(await text(page, '#order-lines')).not.toMatch(DOLLAR);
  await expect(page.locator('#order-lines')).toContainText('Custom quote');
  await toContact(page);
  expect(await text(page, '#job-plan-ready')).not.toMatch(DOLLAR);
  // The mixed cart becomes a quote request at step 5, so step 4 says so.
  await expect(page.locator('#s4-next-btn')).toHaveText(/^Review quote request/);
  await toReview(page);
  await expect(page.locator('#s5-heading')).toHaveText('Send your quote request');
  await expect(page.locator('#s5-order-total-row')).toContainText(PHRASE);
  expect(await text(page, '#booking-summary')).not.toMatch(DOLLAR);
  await expect(page.locator('#s5-ac-box')).toBeHidden();
  expect(await page.evaluate(() => BOOK._isQuoteFlow)).toBe(true);
});

test('a bundle with the quote box ticked shows no bundle price', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await wire(page);
  await page.goto('/book?bundle=bedroom-ready');
  await page.waitForFunction(() => window.BOOK && BOOK.bundleSlug === 'bedroom-ready' && BOOK.currentSvc && BOOK.itemStage === 'items');
  await expect(page.locator('#bundle-welcome-items')).toContainText('Starts at');
  expect(await text(page, '#bundle-welcome-items')).toMatch(DOLLAR);
  await page.locator('#s1-quote').check();
  await expect(page.locator('#bundle-welcome-items')).toContainText(PHRASE);
  expect(await text(page, '#bundle-welcome-items')).not.toMatch(DOLLAR);
  await page.locator('#bundle-welcome-items').scrollIntoViewIfNeeded();
  await shot(page, 'quote-desktop-5-bundle');
  expect(await text(page, '#order-lines')).not.toMatch(DOLLAR);
  // Unticking brings the prices back.
  await page.locator('#s1-quote').uncheck();
  await expect(page.locator('#bundle-welcome-items')).toContainText('Starts at');
  expect(await text(page, '#order-lines')).toMatch(DOLLAR);
});

for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${label}: a bundle with every item removed and the box clear is no quote request`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize(viewport);
    await wire(page);
    await page.goto('/book?bundle=bedroom-ready');
    await page.waitForFunction(() => window.BOOK && BOOK.bundleSlug === 'bedroom-ready' && BOOK.currentSvc && BOOK.itemStage === 'items');
    const before = await page.evaluate(() => ['bundle-welcome-services', 'bundle-welcome-items'].map((id) => document.getElementById(id).innerHTML));
    await page.evaluate(() => {
      BOOK.selectedServices.slice().forEach((svc) => {
        (BOOK.selectedItems[svc] || []).slice().forEach((item) => removeItemFromSummary(svc, item.name));
      });
    });
    expect(await page.evaluate(() => ({ services: BOOK.selectedServices.length, wantsQuote: BOOK.wantsQuote, quote: isQuoteRequestCart() })))
      .toEqual({ services: 0, wantsQuote: false, quote: false });
    for (const id of ['#bundle-welcome-services', '#bundle-welcome-items']) {
      const banner = await page.locator(id).evaluate((el) => el.textContent.replace(/\s+/g, ' '));
      expect(banner, id).not.toContain(PHRASE);
      expect(banner, id).not.toContain('Quote request');
      expect(banner, id).toContain('Starts at');
      expect(banner, id).toMatch(DOLLAR);
    }
    // The banners read as they did with the bundle loaded: the same bundle figures.
    const after = await page.evaluate(() => ['bundle-welcome-services', 'bundle-welcome-items'].map((id) => document.getElementById(id).innerHTML));
    expect(after).toEqual(before);
    expect(errors).toEqual([]);
  });
}

for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${label}: an instant-priced cart still shows its dollar figures at every step`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize(viewport);
    await wire(page);
    await openItems(page, TV_LINK, 'Mounting & Hanging');
    await page.getByText(TV, { exact: false }).first().click();
    if (label === 'phone') await expect(page.getByTestId('running-subtotal')).toHaveText('$119');
    else await expect(page.locator('#order-lines')).toContainText('$119');
    expect(await page.evaluate(() => BOOK.wantsQuote)).toBe(false);
    expect(await serviceBadge(page)).toBe('Selected - 1 item - $119');

    await toSchedule(page);
    await expect(page.locator('#job-plan-preview .job-plan-price')).toHaveText(/^\$119\s*Items subtotal$/);
    await toContact(page);
    const ready = await text(page, '#job-plan-ready .job-plan-price');
    expect(ready).toMatch(/^\$[\d,.]+ Estimated total$/);
    await expect(page.locator('#s4-next-btn')).toHaveText(/^Continue to payment/);
    await toReview(page);
    await expect(page.locator('#s5-ac-box')).toBeVisible();
    const order = await text(page, '#s5-order-total-row');
    expect(order).toContain('Subtotal $119');
    expect(order).toMatch(/Sales tax \(8\.25%\) \$[\d,.]+/);
    expect(order).toMatch(/\$[\d,.]+ Secure checkout$/);
    expect(order).not.toContain(PHRASE);
    expect(await page.evaluate(() => BOOK._isQuoteFlow)).toBe(false);
    // The total the page shows is the one it computed, at the same address.
    const total = await page.evaluate(() => getPricingSnapshot(BOOK.zip).grandTotal);
    expect(order).toContain(new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(total));
    expect(ready.startsWith(new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(total))).toBe(true);
    expect(errors).toEqual([]);
  });
}

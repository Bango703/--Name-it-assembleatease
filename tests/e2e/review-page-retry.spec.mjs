// The review page when the failure is ours (2026-12-24, Rule 16).
//   - A 5xx from /api/review, or no answer at all, is retried once on its own;
//     the customer sees the thank-you when the second try saves.
//   - A first try that saved after all (the second answer is "already saved")
//     is a thank-you, not an error.
//   - Two failures say so in plain words, and the stars and words stay, in the
//     page and across a reload.
// Nothing leaves this machine: every /api/* call is answered here.
import { test, expect } from '@playwright/test';

const LINK = '/review.html?ref=AAE-RETRY001&email=pat.testcustomer%40example.test&token=signed-token';
const SAVED = { success: true, message: 'Thanks. Your review was sent to our team and your pro.', reward: null, rewardPending: true };
const NOT_SAVED = { error: 'We could not save your review just now. Please try again in a few minutes.', code: 'REVIEW_NOT_SAVED', retryable: true };

async function stub(page, answers) {
  const posted = [];
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/review' && route.request().method() === 'POST') {
      posted.push(route.request().postDataJSON());
      const next = answers[Math.min(posted.length - 1, answers.length - 1)];
      if (next === 'abort') return route.abort('connectionreset');
      return route.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) });
    }
    if (url.pathname === '/api/booking/tip') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ canReceive: false }) });
    if (url.pathname === '/api/booking/track') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ booking: { service: 'Furniture Assembly' } }) });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  return posted;
}

async function rateAndSubmit(page, words = 'Careful work, and on time.') {
  await page.goto(LINK);
  await page.click('#star-row button[data-val="4"]');
  await page.fill('#r-body', words);
  await page.click('#r-submit');
}

test('a server failure is retried once and the review saves', async ({ page }) => {
  const posted = await stub(page, [{ status: 500, body: NOT_SAVED }, { status: 200, body: SAVED }]);
  await rateAndSubmit(page);
  await expect(page.locator('#success-state')).toBeVisible();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toEqual(posted[0]);
  await expect(page.locator('#r-err')).toBeHidden();
});

test('no answer at all is retried once; a first try that saved after all is a thank-you', async ({ page }) => {
  const posted = await stub(page, ['abort', { status: 409, body: { error: 'A review has already been submitted for this booking.', code: 'REVIEW_EXISTS' } }]);
  await rateAndSubmit(page);
  await expect(page.locator('#success-state')).toBeVisible();
  expect(posted).toHaveLength(2);
});

test('two failures say so plainly and keep the stars and words, also across a reload', async ({ page }) => {
  const posted = await stub(page, [{ status: 503, body: NOT_SAVED }]);
  await rateAndSubmit(page, 'Assembled both dressers well.');
  await expect(page.locator('#r-err')).toHaveText('We could not save your review just now. Please try again in a few minutes.');
  expect(posted).toHaveLength(2);
  await expect(page.locator('#r-body')).toHaveValue('Assembled both dressers well.');
  await expect(page.locator('#star-row button.lit')).toHaveCount(4);
  await expect(page.locator('#r-submit')).toBeEnabled();
  await page.reload();
  await expect(page.locator('#r-body')).toHaveValue('Assembled both dressers well.');
  await expect(page.locator('#star-row button.lit')).toHaveCount(4);
});

test('a refusal that is not ours is shown at once, never retried', async ({ page }) => {
  const posted = await stub(page, [{ status: 403, body: { error: 'This secure review link is invalid or expired. Ask AssembleAtEase to send a new review link.' } }]);
  await rateAndSubmit(page);
  await expect(page.locator('#r-err')).toContainText('invalid or expired');
  expect(posted).toHaveLength(1);
});

// The review page after the 2026-12-20 review-flow audit, in a real browser.
//   - The customer is told what is true: "Thanks." and "Your review was sent
//     to our team and your pro." Nothing says the review is live or public.
//   - The $10 thank-you code shows the moment the review saves, with its
//     one-line terms, before any tip step; once the thank-you screen shows it
//     sits under the thank-you message.
//   - A code the server could not issue yet is promised by email.
//   - Google and Facebook sit in their own section, the same for every
//     rating, never directly under the code.
// Nothing leaves this machine: every /api/* call is answered here and every
// other host is blocked.
import { test, expect } from '@playwright/test';
import { reviewRewardTerms } from '../../api/_review-rewards.js';

const CODE = 'AAE10-0123456789ABCDEF01234567';
const EXPIRES = '2027-12-21T18:00:00Z';
const LINK = '/review.html?ref=AAE-REVIEW01&email=dana%40example.com&token=signed-token&rating=2';
// Set REVIEW_SHOTS to a folder to save phone screenshots of each state.
const SHOTS = process.env.REVIEW_SHOTS || '';
async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function stubApis(page, { reviewBody, tipOffer = false, holdTipSend = false } = {}) {
  const posted = [];
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const body = route.request().postDataJSON?.() || null;
    if (url.pathname === '/api/review' && route.request().method() === 'POST') {
      posted.push(body);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reviewBody) });
    }
    if (url.pathname === '/api/booking/track') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ booking: { service: 'TV Mounting', pro_first_name: 'Sam' } }) });
    }
    if (url.pathname === '/api/booking/tip' && body?.action === 'quote') {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(tipOffer ? { canReceive: true, easerFirstName: 'Sam', presets: [10, 20, 30] } : { canReceive: false }),
      });
    }
    // The tip charge itself: held open, so the page is caught mid-tip.
    if (holdTipSend && url.pathname.startsWith('/api/booking/tip')) return new Promise(() => {});
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not answered by the test' }) });
  });
  return posted;
}

const savedWithCode = {
  success: true,
  message: 'Thanks. Your review was sent to our team and your pro.',
  reward: { code: CODE, expiresAt: EXPIRES, terms: reviewRewardTerms(EXPIRES), emailSent: true },
  rewardPending: false,
};

test('a saved review says where it went, shows the code with its terms, and keeps Google apart', async ({ page }) => {
  const posted = await stubApis(page, { reviewBody: savedWithCode });
  await page.goto(LINK);
  await expect(page.locator('#form-state')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('Posted publicly');
  await page.locator('#r-submit').click();

  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('.success-title')).toHaveText('Thanks.');
  await expect(page.locator('#review-saved-message')).toHaveText('Your review was sent to our team and your pro.');
  // Said once on this screen: the hero above no longer repeats who reads it.
  await expect(page.locator('.page-desc')).toHaveText('Takes 30 seconds.');
  await expect(page.locator('body')).not.toContainText(/same email address at checkout/i);
  await expect(page.locator('body')).not.toContainText(/review is live|posted publicly/i);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ ref: 'AAE-REVIEW01', rating: 2, token: 'signed-token' });

  const reward = page.locator('#review-reward');
  await expect(reward).toBeVisible();
  await expect(page.locator('#review-reward-success-slot #review-reward')).toHaveCount(1);
  await expect(page.locator('#review-reward-code')).toHaveText(CODE);
  await expect(page.locator('#review-reward-terms')).toHaveText(reviewRewardTerms(EXPIRES));
  await expect(page.locator('#review-reward-book-link')).toHaveAttribute('href', `/book?promo=${CODE}`);

  // Google: its own section, below the code, an outline button like Facebook.
  const google = page.locator('#review-elsewhere #google-review-link');
  await expect(google).toBeVisible();
  await expect(google).toHaveClass(/btn-outline/);
  const order = await page.evaluate(() => {
    const box = document.getElementById('review-reward').getBoundingClientRect();
    const g = document.getElementById('google-review-link').getBoundingClientRect();
    return { boxBottom: box.bottom, googleTop: g.top, nextIsGoogle: document.getElementById('review-reward').nextElementSibling?.id === 'google-review-link' };
  });
  expect(order.nextIsGoogle).toBe(false);
  expect(order.googleTop).toBeGreaterThan(order.boxBottom + 16);
  await shot(page, 'review-saved');
});

test('a code that could not be issued yet is promised by email, with nothing to copy', async ({ page }) => {
  await stubApis(page, { reviewBody: { success: true, message: savedWithCode.message, reward: null, rewardPending: true } });
  await page.goto(LINK);
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#review-reward')).toBeVisible();
  await expect(page.locator('#review-reward-email-note')).toHaveText('We will email you the code.');
  await expect(page.locator('#review-reward-code-line')).toBeHidden();
  await expect(page.locator('#review-reward-book-link')).toBeHidden();
  await shot(page, 'review-code-pending');
});

test('the code shows as soon as the review saves, while a tip is still in progress', async ({ page }) => {
  await stubApis(page, { reviewBody: savedWithCode, tipOffer: true, holdTipSend: true });
  await page.goto(LINK);
  await expect(page.locator('#tip-box')).toBeVisible();
  await page.locator('#tip-chips .tip-chip').first().click();
  await page.locator('#r-submit').click();

  // The tip is still being charged, the form is still on screen, and the code
  // is already there, right under the button the customer just pressed.
  await expect(page.locator('#review-reward')).toBeVisible();
  await expect(page.locator('#form-state')).toBeVisible();
  await expect(page.locator('#success-state')).toBeHidden();
  await expect(page.locator('#review-reward-code')).toHaveText(CODE);
  expect(await page.evaluate(() => document.getElementById('r-submit').nextElementSibling?.id)).toBe('review-reward');
  await shot(page, 'review-code-during-tip');
});

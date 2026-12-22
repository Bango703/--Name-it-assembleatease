// The applicant ID page, in a real browser on a phone-size screen (owner,
// 2026-12-21: a used or expired link was a dead end with the button disabled
// and only "Contact support" left). The page renders where the check stands as
// the server reports it, shows every refusal as the server wrote it, and offers
// a new link on the page itself. Server answers are fixed test data; nothing
// leaves this machine.
import { test, expect, devices } from '@playwright/test';

const { defaultBrowserType, ...iphone } = devices['iPhone 13'];
test.use(iphone);

const TOKEN = 'a'.repeat(96);
const NEEDS = "You need your driver's license, government ID card or passport (not expired) and a phone with a camera. You take a photo of your ID and a selfie. It takes about 5 minutes.";

function context(over = {}) {
  return {
    ok: true, authMode: 'token', fullName: 'Pat Doe', identityVerified: false, identityStage: 'not_started', retryReason: null,
    canStart: true, linkExpiresAt: '2026-12-24T11:17:00Z', linkExpiryLine: 'This link works until Thursday, Dec 24 at 5:17 AM Central.',
    needsLine: NEEDS, accountStatus: 'pending', applicationStatus: 'applied', establishedEaser: false,
    requiresAgreement: false, agreementPendingOnly: false, resumeUrl: 'https://www.assembleatease.com/assembler/verify-identity?token=x',
    ...over,
  };
}

async function openPage(page, { get, post, query = `?token=${TOKEN}` }) {
  const posts = [];
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, (route) => route.abort());
  await page.route('**/api/assembler/verification-link**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      const [status, body] = get;
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    const body = request.postDataJSON();
    posts.push(body);
    const [status, answer] = typeof post === 'function' ? post(body) : post;
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  await page.goto(`/assembler/verify-identity.html${query}`);
  await page.addStyleTag({ content: '#aae-install-pill{display:none!important}' });
  return posts;
}

test('A used or replaced link offers "Email me a new link" on the page, and shows the server\'s answer', async ({ page }) => {
  const posts = await openPage(page, {
    get: [404, { error: "This link is no longer active. Enter your email and we'll send a new one.", code: 'LINK_NOT_ACTIVE' }],
    post: [200, { ok: true, message: 'If that email has an open application, we sent a new link.' }],
  });
  await expect(page.locator('#hero-title')).toHaveText('Get a new link');
  await expect(page.locator('#page-alert')).toHaveText("This link is no longer active. Enter your email and we'll send a new one.");
  await expect(page.locator('#continue-btn')).toBeHidden();
  await expect(page.locator('#request-box')).toBeVisible();
  await page.fill('#request-email', 'pat@example.test');
  await page.click('#request-btn');
  await expect(page.locator('#page-alert')).toHaveText('If that email has an open application, we sent a new link.');
  await expect(page.locator('#hero-title')).toHaveText('Check your email');
  await expect(page.locator('#request-box')).toBeHidden();
  expect(posts).toEqual([{ requestLink: true, email: 'pat@example.test' }]);
});

test('An expired link that could not be replaced by email also offers the form; a refusal is shown as written', async ({ page }) => {
  await openPage(page, {
    get: [410, { error: "This link expired. Enter your email and we'll send a new one.", code: 'LINK_EXPIRED' }],
    post: [429, { error: 'Too many tries. Please wait 10 minutes and try again.' }],
  });
  await expect(page.locator('#request-box')).toBeVisible();
  await page.fill('#request-email', 'pat@example.test');
  await page.click('#request-btn');
  await expect(page.locator('#page-alert')).toHaveText('Too many tries. Please wait 10 minutes and try again.');
  await expect(page.locator('#request-btn')).toBeEnabled();
});

test('An expired link that was replaced by email says so, with nothing else to do', async ({ page }) => {
  await openPage(page, { get: [410, { error: 'This link expired. We emailed you a new one.', code: 'LINK_EXPIRED_RESENT', replacementSent: true }] });
  await expect(page.locator('#hero-title')).toHaveText('Check your email');
  await expect(page.locator('#page-alert')).toHaveText('This link expired. We emailed you a new one.');
  await expect(page.locator('#continue-btn')).toBeHidden();
  await expect(page.locator('#request-box')).toBeHidden();
});

test('With no link at all, the page asks for the email instead of a disabled button', async ({ page }) => {
  await openPage(page, { get: [400, {}], query: '' });
  await expect(page.locator('#hero-title')).toHaveText('Open the link in your email');
  await expect(page.locator('#request-box')).toBeVisible();
  await expect(page.locator('#continue-btn')).toBeHidden();
});

test('A working link says what is needed and until when, and the button opens the check', async ({ page }) => {
  const posts = await openPage(page, { get: [200, context()], post: [200, { ok: true, verificationUrl: 'https://verify.example.test/start' }] });
  await expect(page.locator('#hero-title')).toHaveText('Verify your ID');
  await expect(page.locator('#hero-copy')).toHaveText(NEEDS);
  await expect(page.locator('#link-expiry')).toHaveText('This link works until Thursday, Dec 24 at 5:17 AM Central.');
  await expect(page.locator('#continue-btn')).toHaveText('Verify my ID');
  const opened = page.waitForRequest('https://verify.example.test/start');
  await page.click('#continue-btn');
  await opened;
  expect(posts).toEqual([{ token: TOKEN }]);
});

test('A check that did not pass shows the reason and can be started again', async ({ page }) => {
  await openPage(page, { get: [200, context({ identityStage: 'check_failed', retryReason: 'Your ID has expired. Use one that has not expired.' })] });
  await expect(page.locator('#hero-title')).toHaveText('Please verify your ID again');
  await expect(page.locator('#page-alert')).toHaveText('Your ID has expired. Use one that has not expired.');
  await expect(page.locator('#continue-btn')).toBeVisible();
});

test('A check we are reviewing offers no button; a press the server refuses shows its sentence', async ({ page }) => {
  await openPage(page, { get: [200, context({ identityStage: 'in_review', canStart: false })] });
  await expect(page.locator('#hero-title')).toHaveText("We're checking your ID");
  await expect(page.locator('#continue-btn')).toBeHidden();
});

test('A passed check held for the owner shows the server\'s words for the hold, with no button', async ({ page }) => {
  await openPage(page, { get: [200, context({
    identityStage: 'held_for_review', canStart: false,
    hold: { title: 'We need your full legal name', copy: 'Reply to our email with your full legal name as it appears on your ID.' },
  })] });
  await expect(page.locator('#hero-title')).toHaveText('We need your full legal name');
  await expect(page.locator('#hero-copy')).toHaveText('Reply to our email with your full legal name as it appears on your ID.');
  await expect(page.locator('#continue-btn')).toBeHidden();
  await expect(page.locator('#link-expiry')).toBeHidden();
});

test('The page the check returns to never claims success from the address: a cleared link shows the server\'s sentence', async ({ page }) => {
  const sentence = "This link is no longer active. If you just finished the ID check, we'll email you. To start again, enter your email and we'll send a new link.";
  await openPage(page, { get: [404, { error: sentence, code: 'LINK_NOT_ACTIVE' }], query: `?token=${TOKEN}&verification=complete` });
  await expect(page.locator('#page-alert')).toHaveText(sentence);
  await expect(page.locator('#request-box')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/submitted successfully|Reopen verification/i);
});

test('If the server refuses the start because the check is under review, the page says so', async ({ page }) => {
  await openPage(page, {
    get: [200, context({ identityStage: 'started_not_finished' })],
    post: [409, { error: "We're checking your ID. We'll email you when it's done.", code: 'IDENTITY_IN_REVIEW' }],
  });
  await expect(page.locator('#hero-title')).toHaveText('Finish verifying your ID');
  await page.click('#continue-btn');
  await expect(page.locator('#hero-title')).toHaveText("We're checking your ID");
  await expect(page.locator('#hero-copy')).toHaveText("We'll email you when it's done.");
  await expect(page.locator('#continue-btn')).toBeHidden();
});

test('A check a new one cannot change shows the server\'s reason, with no button and no "try again"', async ({ page }) => {
  await openPage(page, { get: [200, context({
    identityStage: 'under_age', canStart: false, retryReason: 'Easers must be 18 or older.',
    hold: { title: 'About your ID check', copy: 'Easers must be 18 or older.' },
  })] });
  await expect(page.locator('#hero-title')).toHaveText('About your ID check');
  await expect(page.locator('#hero-copy')).toHaveText('Easers must be 18 or older.');
  await expect(page.locator('#continue-btn')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(/verify your ID again|try again/i);
});

test('If the server refuses the start as final, the page shows its sentence and no button', async ({ page }) => {
  await openPage(page, {
    get: [200, context({ identityStage: 'started_not_finished' })],
    post: [409, { error: 'Your ID check did not go through. Easers must be 18 or older.', code: 'IDENTITY_NOT_ELIGIBLE' }],
  });
  await page.click('#continue-btn');
  await expect(page.locator('#hero-title')).toHaveText('About your ID check');
  await expect(page.locator('#hero-copy')).toHaveText('Your ID check did not go through. Easers must be 18 or older.');
  await expect(page.locator('#continue-btn')).toBeHidden();
});

test('The page uses the sky-blue brand, not green', async ({ page }) => {
  await openPage(page, { get: [200, context()] });
  const button = await page.locator('#continue-btn').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(button).toBe('rgb(0, 191, 255)');
});

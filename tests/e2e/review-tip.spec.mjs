// The tip on the review page (owner rulings, 2026-12-20; api/booking/_tips.js).
// Walks the real review.html with every /api/* call answered here and a local
// Stripe.js stand-in, and locks what the audit found broken:
//   - nothing is preselected, "No thanks" appears once, the server's one
//     sentence says where the tip goes (no "100%" claim);
//   - a declined card keeps the attempt open: the customer fixes the card and
//     confirms again, nothing is abandoned, Stripe's own words never show;
//   - the thank-you states the tip's outcome, and a tip that did not go through
//     offers "Try the tip again";
//   - the $1 minimum is checked before the review is posted;
//   - a reload keeps the secure link (the address bar is cleared), so a
//     customer who already reviewed lands on the tip, or on its outcome.
//   - with the review flow (PR #561): the thank-you code shows on save, sits
//     above the tip's outcome on the thank-you screen, and stays in view on
//     a retry; a code promised by email is still promised after a tip.
// Nothing leaves this machine: an unanswered /api/* call fails the test.
import { test, expect } from '@playwright/test';

const LINK = '/review?ref=AAE-TIPE2E01&email=pat%40example.test&token=signed-token';

const FAKE_STRIPE = `(function(){
  var calls = window.__stripeCalls = [];
  window.Stripe = function(pk, opts){
    calls.push({ fn: 'Stripe', pk: pk, opts: opts || null });
    return {
      elements: function(o){ calls.push({ fn: 'elements', clientSecret: o && o.clientSecret });
        return { create: function(type){ calls.push({ fn: 'create', type: type });
          return { mount: function(sel){ var t = document.querySelector(sel); if (t) { var d = document.createElement('div'); d.textContent = 'Card (test stub)'; t.appendChild(d); } } }; } }; },
      confirmPayment: function(o){
        calls.push({ fn: 'confirmPayment', redirect: o && o.redirect });
        var next = (window.__confirmQueue || []).shift() || { paymentIntent: { status: 'succeeded' } };
        return Promise.resolve(next);
      }
    };
  };
})();`;

function world(overrides = {}) {
  return {
    reviewed: false,
    tipped: null,
    sendStatus: 200,
    sendBody: null,
    confirmStatus: 200,
    ...overrides,
  };
}

async function setUp(page, state) {
  const log = [];
  await page.addInitScript(() => { try { localStorage.setItem('cookie-consent', 'declined'); } catch (e) {} });
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname === 'js.stripe.com') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: FAKE_STRIPE });
    }
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const key = `${req.method()} ${url.pathname}`;
    log.push({ key, body });
    const json = (status, payload) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (key === 'GET /api/config/public-key') return json(200, { publishableKey: 'pk_test_e2e' });
    if (key === 'POST /api/booking/track') return json(200, { booking: { service: 'Furniture Assembly', pro_first_name: 'Dana' } });
    if (key === 'POST /api/review') {
      // A queued answer first: 'abort' is no answer at all (the save may still land).
      const queued = (state.reviewAnswers || []).shift();
      if (queued === 'abort') { state.reviewed = true; return route.abort('connectionreset'); }
      if (queued) return json(queued.status, queued.body);
      state.reviewed = true; return json(200, state.reviewBody || { ok: true });
    }
    if (key === 'POST /api/booking/tip') {
      const action = body?.action;
      if (!body?.ref || !body?.email || !body?.token) return json(400, { error: 'This tip link is incomplete.' });
      if (action === 'quote') {
        return json(200, {
          ok: true, easerFirstName: 'Dana', crew: false, sentence: 'All of your tip goes to Dana.', canReceive: true,
          declined: false, reviewed: state.reviewed, alreadyTipped: state.tipped, processing: false,
          presets: [10, 20, 30], presetsCents: [1000, 2000, 3000], minCents: 100, maxCents: 50000, reason: null,
        });
      }
      if (action === 'send') {
        if (state.sendStatus !== 200) return json(state.sendStatus, state.sendBody);
        return json(200, { ok: true, clientSecret: 'pi_e2e_secret', stripeAccount: null, amountCents: body.amountCents, easerFirstName: 'Dana', sentence: 'All of your tip goes to Dana.', tipId: 'tip-e2e' });
      }
      if (action === 'confirm') {
        if (state.confirmAnswer) return json(state.confirmAnswer.status, state.confirmAnswer.body);
        if (state.confirmStatus !== 200) return json(state.confirmStatus, { error: 'We are still confirming your tip. We will email you a receipt when it goes through.', code: 'TIP_UNVERIFIED' });
        state.tipped = { amountCents: 2000, at: '2026-12-20T18:00:00Z' };
        return json(200, { ok: true, amountCents: 2000, easerFirstName: 'Dana', sentence: 'All of your tip goes to Dana.' });
      }
      if (action === 'fail') return state.failAnswer ? json(200, state.failAnswer) : json(200, { ok: true, closed: true });
      if (action === 'decline') return json(200, { ok: true, declined: true });
    }
    return json(501, { error: 'Not answered by the test' });
  });
  return log;
}

const tipCalls = (log, action) => log.filter(e => e.key === 'POST /api/booking/tip' && e.body?.action === action);

test('a declined card keeps the attempt open, and the thank-you says the tip was sent', async ({ page }) => {
  const state = world();
  const log = await setUp(page, state);
  await page.goto(LINK);
  await expect(page.locator('#tip-box')).toBeVisible();
  await expect(page.locator('#tip-sub')).toHaveText('All of your tip goes to Dana.');
  await expect(page.locator('#tip-box')).not.toContainText('100%');
  await expect(page.locator('.tip-chip.on')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'No thanks' })).toHaveCount(1);
  await expect(page.locator('.tip-chip')).toHaveText(['$10', '$20', '$30', 'Other']);

  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await expect(page.locator('#r-submit')).toHaveText('Submit review and send $20.00');
  await page.evaluate(() => { window.__confirmQueue = [{ error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined. (Stripe raw text)' } }]; });
  await page.locator('#r-submit').click();

  await expect(page.locator('#r-submit')).toHaveText('Confirm $20.00 tip');
  const stripeCalls = await page.evaluate(() => window.__stripeCalls);
  expect(stripeCalls.find(c => c.fn === 'Stripe').opts).toBeNull();
  await page.locator('#r-submit').click();
  await expect(page.locator('#tip-error')).toHaveText('Your card was not charged. Try again or use another card.');
  await expect(page.locator('body')).not.toContainText('Stripe raw text');
  expect(tipCalls(log, 'fail')).toHaveLength(0);
  expect(tipCalls(log, 'confirm')).toHaveLength(0);

  // The customer uses another card on the same attempt.
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome')).toHaveText(/Your \$20\.00 tip was sent to Dana\./);
  await expect(page.locator('#tip-retry')).toBeHidden();
  expect(tipCalls(log, 'send')).toHaveLength(1);
  expect(tipCalls(log, 'confirm')).toHaveLength(1);
  const posts = log.map(e => e.key);
  expect(posts.indexOf('POST /api/review')).toBeLessThan(posts.lastIndexOf('POST /api/booking/tip'));
  expect((await page.evaluate(() => window.__stripeCalls)).filter(c => c.fn === 'confirmPayment').every(c => c.redirect === 'if_required')).toBe(true);
});

test('a tip that did not start shows its outcome and can be tried again', async ({ page }) => {
  const state = world({ sendStatus: 402, sendBody: { error: 'The tip did not go through. Nothing was charged. Try again.', code: 'TIP_INTENT_FAILED' } });
  const log = await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="4"]').click();
  await page.locator('.tip-chip[data-amt="10"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome')).toContainText('The tip did not go through. Nothing was charged. Try again.');
  await expect(page.locator('#tip-retry')).toBeVisible();

  state.sendStatus = 200;
  await page.locator('#tip-retry').click();
  await expect(page.locator('#tip-only-note')).toHaveText('We have your review. Thank you.');
  await expect(page.locator('.stars-wrap')).toBeHidden();
  await expect(page.locator('#r-submit')).toHaveText('Choose an amount');
  await expect(page.locator('.tip-chip.on')).toHaveCount(0);
  await page.locator('.tip-chip[data-amt="10"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $10.00 tip');
  await page.locator('#r-submit').click();
  await expect(page.locator('#tip-outcome')).toHaveText(/tip was sent to Dana/);
  expect(log.filter(e => e.key === 'POST /api/review')).toHaveLength(1);
});

// The review flow's thank-you code (PR #561) and the tip share one thank-you
// screen: the code first, then the tip's outcome, then the optional public
// reviews. A retry puts the form back, and the code goes back under the button.
test('the thank-you code and the tip outcome share the thank-you screen; a retry keeps the code in view', async ({ page }) => {
  const state = world({
    sendStatus: 402,
    sendBody: { error: 'The tip did not go through. Nothing was charged. Try again.', code: 'TIP_INTENT_FAILED' },
    reviewBody: {
      success: true,
      reward: { code: 'AAE10-TIPE2E0001', expiresAt: '2027-12-21T18:00:00Z', terms: 'Use once on a future booking.', emailSent: true },
      rewardPending: false,
    },
  });
  const log = await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="10"]').click();
  await page.locator('#r-submit').click();

  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#review-reward-success-slot #review-reward')).toBeVisible();
  await expect(page.locator('#review-reward-code')).toHaveText('AAE10-TIPE2E0001');
  await expect(page.locator('#tip-outcome-text')).toHaveText('The tip did not go through. Nothing was charged. Try again.');
  await expect(page.locator('#tip-retry')).toBeVisible();
  const tops = await page.evaluate(() => ['review-reward', 'tip-outcome', 'review-elsewhere']
    .map(id => document.getElementById(id).getBoundingClientRect().top));
  expect(tops[0]).toBeLessThan(tops[1]);
  expect(tops[1]).toBeLessThan(tops[2]);
  await expect(page.locator('#google-review-link')).toHaveCount(1);
  await expect(page.locator('#review-elsewhere #google-review-link')).toBeVisible();

  state.sendStatus = 200;
  await page.locator('#tip-retry').click();
  await expect(page.locator('#form-state')).toBeVisible();
  await expect(page.locator('#review-reward')).toBeVisible();
  expect(await page.evaluate(() => document.getElementById('r-submit').nextElementSibling?.id)).toBe('review-reward');
  await page.locator('.tip-chip[data-amt="10"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $10.00 tip');
  await page.locator('#r-submit').click();
  await expect(page.locator('#tip-outcome-text')).toHaveText(/tip was sent to Dana/);
  await expect(page.locator('#review-reward-success-slot #review-reward')).toBeVisible();
  expect(log.filter(e => e.key === 'POST /api/review')).toHaveLength(1);
});

test('a code promised by email is still promised after the tip is sent', async ({ page }) => {
  const state = world({ reviewBody: { success: true, reward: null, rewardPending: true } });
  await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $20.00 tip');
  await expect(page.locator('#review-reward-email-note')).toHaveText('We will email you the code.');
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome-text')).toHaveText(/Your \$20\.00 tip was sent to Dana\./);
  await expect(page.locator('#review-reward-success-slot #review-reward')).toBeVisible();
  await expect(page.locator('#review-reward-email-note')).toHaveText('We will email you the code.');
  await expect(page.locator('#review-reward-code-line')).toBeHidden();
});

test('a first try that saved but never answered still sends the tip the customer chose', async ({ page }) => {
  // The review saves, the answer is lost, and the page's own retry is told it
  // is already saved: the tip must still run, never a plain thank-you.
  const state = world({ reviewAnswers: ['abort', { status: 409, body: { error: 'A review has already been submitted for this booking.', code: 'REVIEW_EXISTS' } }] });
  const log = await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $20.00 tip');
  expect(log.filter(e => e.key === 'POST /api/review')).toHaveLength(2);
  expect(tipCalls(log, 'send')).toHaveLength(1);
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome-text')).toHaveText(/Your \$20\.00 tip was sent to Dana\./);
  await expect(page.locator('#r-err')).toBeHidden();
});

test('the $1 minimum is checked before the review is posted', async ({ page }) => {
  const state = world();
  const log = await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="other"]').click();
  await page.locator('#tip-custom').fill('0.5');
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-err')).toHaveText('Choose an amount between $1.00 and $500.');
  expect(log.filter(e => e.key === 'POST /api/review')).toHaveLength(0);
  expect(tipCalls(log, 'send')).toHaveLength(0);
});

test('a reload keeps the secure link: a reviewer lands on the tip, then on its outcome', async ({ page }) => {
  const state = world({ reviewed: true });
  const log = await setUp(page, state);
  await page.goto(LINK);
  await expect(page).toHaveURL(/\/review$/);
  await expect(page.locator('#tip-only-note')).toBeVisible();

  await page.reload();
  await expect(page.locator('#tip-only-note')).toBeVisible();
  await expect(page.locator('#r-submit')).toHaveText('Choose an amount');
  const quotes = tipCalls(log, 'quote');
  expect(quotes.length).toBe(2);
  expect(quotes[1].body).toMatchObject({ ref: 'AAE-TIPE2E01', email: 'pat@example.test', token: 'signed-token' });

  state.tipped = { amountCents: 2000, at: '2026-12-20T18:00:00Z' };
  await page.reload();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome')).toHaveText(/Your \$20\.00 tip was sent to Dana\./);
  expect(tipCalls(log, 'send')).toHaveLength(0);
});

// The server's answer decides what the page says (audit 2026-12-20, Article 16):
// "not charged" only when Stripe says the attempt is unpaid; a payment that
// could not be confirmed, or is still going through, is never shown as a
// failure with a retry.
async function reachConfirm(page, state, confirmQueue) {
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await page.evaluate(q => { window.__confirmQueue = q; }, confirmQueue);
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $20.00 tip');
  await page.locator('#r-submit').click();
}

test('no answer from Stripe and an unverified confirm: not known yet, never "not charged"', async ({ page }) => {
  const state = world({ confirmAnswer: { status: 502, body: { error: 'We are still confirming your tip. We will email you a receipt when it goes through.', code: 'TIP_UNVERIFIED' } } });
  await setUp(page, state);
  await reachConfirm(page, state, [{ error: { type: 'api_connection_error', message: 'Failed to fetch (raw)' } }]);
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome-text')).toHaveText('We are still confirming your tip. We will email you a receipt when it goes through.');
  await expect(page.locator('#tip-outcome')).not.toHaveClass(/tip-outcome-fail/);
  await expect(page.locator('#tip-retry')).toBeHidden();
  await expect(page.locator('body')).not.toContainText('not charged');
  await expect(page.locator('body')).not.toContainText('Nothing was charged');
});

test('a payment still going through after a non-card error shows as processing', async ({ page }) => {
  const state = world({ confirmAnswer: { status: 409, body: { error: 'Your tip is still going through. We will email you a receipt when it is done.', code: 'NOT_SUCCEEDED', stripeStatus: 'processing' } } });
  await setUp(page, state);
  await reachConfirm(page, state, [{ error: { type: 'api_error' } }]);
  await expect(page.locator('#tip-outcome-text')).toHaveText('Your tip is still going through. We will email you a receipt when it is done.');
  await expect(page.locator('#tip-outcome')).not.toHaveClass(/tip-outcome-fail/);
  await expect(page.locator('#tip-retry')).toBeHidden();
  await expect(page.locator('#tip-error')).toBeHidden();
});

test('an earlier attempt still processing: no red box and no retry', async ({ page }) => {
  const state = world({ sendStatus: 409, sendBody: { error: 'Your tip is still going through. We will email you a receipt when it is done.', code: 'TIP_PROCESSING' } });
  await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="10"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome-text')).toHaveText('Your tip is still going through. We will email you a receipt when it is done.');
  await expect(page.locator('#tip-outcome')).not.toHaveClass(/tip-outcome-fail/);
  await expect(page.locator('#tip-retry')).toBeHidden();
});

test('"Not now" when Stripe could not be read: not known yet, never "Nothing was charged"', async ({ page }) => {
  const state = world({ failAnswer: { ok: true, open: true } });
  await setUp(page, state);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await page.locator('#r-submit').click();
  await expect(page.locator('#r-submit')).toHaveText('Confirm $20.00 tip');
  await page.locator('#tip-abandon').click();
  await expect(page.locator('#success-state')).toBeVisible();
  await expect(page.locator('#tip-outcome-text')).toHaveText('We are still confirming your tip. We will email you a receipt when it goes through.');
  await expect(page.locator('#tip-outcome')).not.toHaveClass(/tip-outcome-fail/);
  await expect(page.locator('body')).not.toContainText('Nothing was charged');

  // The server closed the attempt: then, and only then, nothing was charged.
  const closed = world();
  await setUp(page, closed);
  await page.goto(LINK);
  await page.locator('#star-row button[data-val="5"]').click();
  await page.locator('.tip-chip[data-amt="20"]').click();
  await page.locator('#r-submit').click();
  await page.locator('#tip-abandon').click();
  await expect(page.locator('#tip-outcome-text')).toHaveText(/Your tip was not sent\. Nothing was charged\./);
});

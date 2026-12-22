// Klarna on /book has its own date window (owner report, 2026-12-17). A job
// three days out said Klarna was unavailable while the page promised it
// "within six days": Klarna had been tied to the CARD rule (cards are held at
// checkout only today through today + IMMEDIATE_AUTHORIZATION_DAYS, and saved
// for later past that). Klarna is paid at checkout and has its own window,
// sent to the page as /api/booking-config klarna.windowDays. These tests walk
// the real page with the clock fixed at 2:00 PM Chicago on Thursday
// 2026-12-17 and lock:
//   - Klarna is offered today through today + windowDays, and past that the
//     note names the last date instead of a day count;
//   - a Klarna booking three days out is paid at checkout and needs no saved
//     card; switching to card there saves the card (SetupIntent) as before;
//   - the copy, card setup and setup errors follow the selected method;
//   - an older config without windowDays falls back to the card window;
//   - a refused or abandoned Klarna payment never shows a "payment
//     authorized" screen: the same booking continues on its secure page;
//   - a card retry whose booking's own payment went through meanwhile
//     confirms that booking through /api/booking-confirmed and ends on the
//     confirmation, and pays nothing twice.
// Nothing leaves this machine: every /api/* call is answered here (an
// unanswered one fails the test), Stripe.js is a local stand-in, and every
// other host is blocked. The /api/booking stand-in decides with the real
// server rules imported below, at the same fixed time.
import { test, expect } from '@playwright/test';
import { needsScheduledAuthorization, KLARNA_IMMEDIATE_AUTHORIZATION_DAYS } from '../../api/booking/_booking-window.js';
import * as paymentMethodRules from '../../api/booking/_payment-method.js';
import { bookingRequestProblem } from '../../api/booking/_checkout.js';
import { openBookingSlots } from '../../api/booking/_booking-slots.js';

const NOW = new Date('2026-12-17T20:00:00Z'); // 2:00 PM America/Chicago, Thursday
const AT_1250 = new Date('2026-12-17T18:50:00Z'); // 12:50 PM: 4 PM is 3h10m away
const AT_102 = new Date('2026-12-17T19:02:00Z');  // 1:02 PM: 4 PM is inside the lead time, 6 PM is not
const AT_301 = new Date('2026-12-17T21:01:00Z');  // 3:01 PM: no window left today
const TODAY = '2026-12-17';
const WINDOW_DAYS = 6;
const TV = 'TV 41"–55" (standard wall)';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const LAST_KLARNA_DAY_NOTE = 'Klarna is available for appointments through Wednesday, December 23. Pay by card for this date.';
const SETUP_FAILURE = 'Secure card entry is unavailable right now. Try again in a moment.';
// Set KLARNA_SHOTS to a folder to save step-5 screenshots for review.
const SHOTS = process.env.KLARNA_SHOTS || '';

function isoPlus(days) {
  const d = new Date(`${TODAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Stripe.js stand-in. Records every call. Elements render a visible box so the
// screenshots show where the card field sits. retrievePaymentIntent answers
// from window.__e2eReturnedIntent, set per test before the page loads.
const FAKE_STRIPE = `(function(){
  var calls = window.__stripeCalls = [];
  var els = window.__stripeEls = [];
  function makeEl(type){
    var handlers = {};
    var el = {
      type: type,
      mount: function(sel){
        calls.push({ fn: 'mount', type: type });
        var t = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (t) { var d = document.createElement('div'); d.className = 'fake-stripe-' + type;
          d.textContent = type === 'card' ? 'Card number   MM / YY   CVC   ZIP   (test stub)' : 'Klarna payment options (test stub)';
          d.style.cssText = 'padding:10px;font:14px sans-serif;color:#555'; t.appendChild(d); }
      },
      on: function(evt, cb){ (handlers[evt] = handlers[evt] || []).push(cb); },
      destroy: function(){ calls.push({ fn: 'destroy', type: type }); },
      update: function(){},
      _fire: function(evt, payload){ (handlers[evt] || []).forEach(function(cb){ cb(payload); }); }
    };
    els.push(el);
    return el;
  }
  window.Stripe = function(pk){
    calls.push({ fn: 'Stripe', pk: pk });
    return {
      elements: function(){ return { create: function(type){ calls.push({ fn: 'elements.create', type: type }); return makeEl(type); } }; },
      confirmCardSetup: function(secret){ calls.push({ fn: 'confirmCardSetup', secret: secret }); return Promise.resolve({ setupIntent: { id: 'seti_test_e2e', status: 'succeeded' } }); },
      confirmCardPayment: function(secret){ calls.push({ fn: 'confirmCardPayment', secret: secret }); return Promise.resolve({ paymentIntent: { id: 'pi_test_e2e', status: 'requires_capture' } }); },
      confirmKlarnaPayment: function(secret, data){ calls.push({ fn: 'confirmKlarnaPayment', secret: secret, returnUrl: data && data.return_url }); return Promise.resolve({ paymentIntent: { id: 'pi_test_e2e', status: 'requires_capture' } }); },
      retrievePaymentIntent: function(secret){ calls.push({ fn: 'retrievePaymentIntent', secret: secret }); return Promise.resolve({ paymentIntent: window.__e2eReturnedIntent || null }); }
    };
  };
})();`;

function klarnaRefusal(verdict) {
  if (typeof paymentMethodRules.klarnaUnavailableMessage === 'function') return paymentMethodRules.klarnaUnavailableMessage(verdict);
  return 'Klarna is not available for this booking. Choose card to continue.';
}

// /api/booking answered with the server's own rules at the fixed time: a card
// past the card window must arrive with a saved card; Klarna is checked by its
// own window, never by the card rule.
// The saved-card guard's answer when the unfinished booking's own payment went
// through while it held the booking (api/booking/_duplicate-booking-guard.js
// alreadyAuthorizedRetryBody). `alreadyPaid: 'bare'` is the older shape, with
// no booking id or token.
const ALREADY_PAID = {
  error: 'Your payment for this booking is already in place. We are confirming your booking and will email you shortly.',
  code: 'BOOKING_ALREADY_AUTHORIZED',
  ref: 'AAE-E2E-PAID',
  bookingId: 'b-e2e-paid',
  paymentIntentId: 'pi_e2e_paid',
  paymentMethodType: 'klarna',
  guestMutationToken: 'tok-e2e-paid',
};

function bookingResponse(body, opts) {
  if (opts.alreadyPaid) {
    if (opts.alreadyPaid === 'bare') {
      const { error, code, ref } = ALREADY_PAID;
      return { status: 409, json: { error, code, ref } };
    }
    return { status: 409, json: ALREADY_PAID };
  }
  // The window gates api/booking.js applies (started; today inside the
  // same-day lead time, with the fee off as in the mock config), at NOW.
  // opts.now moves the server clock with the page's in the tests that need it.
  const timeProblem = bookingRequestProblem({ pricing: null, date: body.date, time: body.time, isQuoteRequest: !!body.isQuoteRequest, now: (opts.now || NOW).getTime() });
  if (timeProblem) return { status: 400, json: { error: timeProblem.error, code: timeProblem.code } };
  const isCard = (body.paymentMethod || 'card') === 'card';
  if (!isCard) {
    const verdict = opts.refuseKlarna
      ? { eligible: false, reason: 'disabled', lastDate: isoPlus(WINDOW_DAYS) }
      : paymentMethodRules.getKlarnaEligibility({ enabled: true, quoteRequested: !!body.isQuoteRequest, date: body.date, now: NOW, accountMode: body.accountMode, amountCents: body.totalCents });
    if (!verdict.eligible) {
      return { status: 409, json: { error: klarnaRefusal(verdict), code: 'KLARNA_NOT_AVAILABLE', reason: verdict.reason, lastDate: verdict.lastDate } };
    }
  }
  const scheduledAuthorization = isCard && !body.isQuoteRequest && needsScheduledAuthorization(body.date, NOW);
  const base = { success: true, ref: 'AAE-E2E', bookingId: 'b-e2e', guestMutationToken: 'tok-e2e', conversionValueCents: 4000 };
  if (scheduledAuthorization) {
    if (!body.setupIntentId) return { status: 409, json: { error: 'Secure card setup must be completed before confirming this future appointment.', code: 'FUTURE_BOOKING_CARD_SETUP_REQUIRED' } };
    return { status: 200, json: { ...base, clientSecret: null, paymentMethodType: 'card', scheduledAuthorization: true } };
  }
  return { status: 200, json: { ...base, clientSecret: 'pi_test_e2e_secret_x', paymentMethodType: body.paymentMethod || 'card', scheduledAuthorization: false } };
}

// Wires every request for one page. Returns the request log.
async function wire(page, opts = {}) {
  const log = [];
  let setupCalls = 0;
  const config = opts.config || { sameDay: { enabled: false, feeCents: 6900, minLeadMinutes: 180 }, klarna: { enabled: true, windowDays: WINDOW_DAYS } };
  const mocks = {
    'GET /api/booking-config': () => ({ status: 200, json: config }),
    'GET /api/config/public-key': () => ({ status: 200, json: { publishableKey: 'pk_test_e2e_stub' } }),
    'POST /api/booking/setup-intent': () => {
      setupCalls += 1;
      if (opts.setupFailures && setupCalls <= opts.setupFailures) return { status: 503, json: { error: SETUP_FAILURE } };
      return { status: 200, json: { clientSecret: `seti_test_e2e_secret_${setupCalls}`, customerId: 'cus_test_e2e' } };
    },
    'GET /api/legal-config': () => ({ status: 200, json: { customerTermsVersion: 'e2e-terms', privacyNoticeVersion: 'e2e-privacy' } }),
    'POST /api/booking': (body) => bookingResponse(body, opts),
    'POST /api/booking-confirmed': () => (opts.confirmFails
      ? { status: 409, json: { error: 'Payment was verified, but booking state changed before confirmation. Please retry or review the booking.', code: 'CONFIRMATION_STATE_RACE' } }
      : { status: 200, json: { success: true } }),
    'GET /api/promo': () => ({ status: 200, json: { promo: null } }),
    'GET /api/gift-cards/checkout': () => ({ status: 200, json: { acceptingCodes: false } }),
    'POST /api/booking/promo-preview': () => ({ status: 200, json: {} }),
    'GET /api/address/autocomplete': () => ({ status: 200, json: { suggestions: [] } }),
    'GET /api/booking/payment-recovery': () => ({ status: 200, html: '<!DOCTYPE html><html><body><h1>Secure payment (test page)</h1></body></html>' }),
  };
  await page.clock.setFixedTime(opts.now || NOW);
  await page.addInitScript(() => { try { localStorage.setItem('cookie-consent', 'declined'); } catch (e) {} });
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname === 'js.stripe.com' && url.pathname === '/v3/') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: FAKE_STRIPE });
    }
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = req.postData(); }
    const key = `${req.method()} ${url.pathname}`;
    const mock = mocks[key];
    log.push({ key: mock ? key : `UNMOCKED ${key}`, body, url: url.pathname + url.search });
    if (!mock) return route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ error: 'Not answered by the test' }) });
    const r = mock(body);
    if (r.html) return route.fulfill({ status: r.status, contentType: 'text/html; charset=utf-8', body: r.html });
    return route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.json) });
  });
  return log;
}

async function walkToPayment(page, date) {
  await page.goto('/book?service=Mounting+%26+Hanging');
  await page.waitForFunction(() => window.BOOK && BOOK.currentSvc === 'Mounting & Hanging' && BOOK.itemStage === 'items');
  await page.waitForFunction(() => window.AAE_BOOKING_SOURCE && AAE_BOOKING_SOURCE.klarna && AAE_BOOKING_SOURCE.klarna.enabled === true);
  await page.getByText(TV, { exact: false }).first().click();
  await page.locator('#s1-next').click();
  await expect(page.locator('#step-3')).toBeVisible();
  await page.locator(`#dt-cal-grid button[data-date="${date}"]`).click();
  await page.waitForFunction((d) => BOOK.date === d && !!BOOK.time, date);
  await page.locator('#s3-street').fill('100 Congress Ave');
  await page.locator('#s3-city').fill('Austin');
  await page.locator('#s3-zip').fill('78701');
  await page.locator('#step-3 button.btn-next[onclick="goToStep4Contact()"]').click();
  await expect(page.locator('#step-4')).toBeVisible();
  await page.locator('#s4-first').fill('Test');
  await page.locator('#s4-last').fill('Customer');
  await page.locator('#s4-email').fill('e2e-test@example.com');
  await page.locator('#s4-phone').fill('512-555-0123');
  await page.locator('#s4-next-btn').click();
  await expect(page.locator('#step-5')).toBeVisible();
  await settle(page);
}

// Step 5 is asynchronous: Stripe mounted, the path decided, and any card
// setup request answered (with a secret or an error).
async function settle(page) {
  // A renamed flag must fail here with its name, not as a 30-second timeout.
  const missing = await page.evaluate(() => ['_checkoutPathReady', '_cardNeedsScheduledAuthorization', '_setupIntentRequest', '_setupIntentSecret', '_setupIntentError']
    .filter((flag) => !(flag in BOOK)));
  expect(missing, 'book.html no longer exposes the checkout-path flags this test waits on').toEqual([]);
  await page.waitForFunction(() => BOOK._checkoutPathReady && !!BOOK._stripe && !!BOOK._cardEl && !BOOK._setupIntentRequest
    && (!BOOK._cardNeedsScheduledAuthorization || !!BOOK._setupIntentSecret || !!BOOK._setupIntentError), null, { timeout: 10_000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function readStep5(page) {
  return page.evaluate(() => {
    const vis = (el) => !!el && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && el.offsetParent !== null;
    const txt = (id) => { const el = document.getElementById(id); return el ? el.innerText.replace(/\s+/g, ' ').trim() : null; };
    const err = document.getElementById('s5-err');
    return {
      pickerShown: vis(document.getElementById('payment-method-picker')),
      klarnaButtonShown: vis(document.querySelector('[data-payment-method="klarna"]')),
      noteShown: vis(document.getElementById('klarna-eligibility-note')),
      note: txt('klarna-eligibility-note'),
      banner: txt('s5-banner'),
      heading: txt('s5-heading'),
      sub: txt('s5-sub'),
      submit: txt('s5-submit'),
      progLabel: ((document.querySelector('#prog-4 .progress-label') || {}).textContent || '').trim(),
      cardShown: vis(document.getElementById('stripe-card-wrap')),
      error: err && err.classList.contains('show') ? err.textContent.trim() : '',
      paymentMethod: BOOK.paymentMethod,
    };
  });
}

async function completeCard(page) {
  await page.evaluate(() => { const el = window.__stripeEls.filter((e) => e.type === 'card').pop(); el._fire('change', { complete: true }); });
}

async function submitAndWait(page) {
  await page.locator('#s5-submit').click();
  await page.waitForFunction(() => {
    const c = document.getElementById('step-confirm');
    const err = document.getElementById('s5-err');
    return (c && !c.classList.contains('hidden')) || (err && err.classList.contains('show'));
  }, null, { timeout: 15_000 });
}

const stripeConfirms = (page) => page.evaluate(() => window.__stripeCalls.filter((c) => c.fn.startsWith('confirm')).map((c) => c.fn));
const unmocked = (log) => log.filter((e) => e.key.startsWith('UNMOCKED')).map((e) => e.key);

test('the mock config mirrors the server: the Klarna window is the server constant', () => {
  expect(KLARNA_IMMEDIATE_AUTHORIZATION_DAYS, 'update WINDOW_DAYS and LAST_KLARNA_DAY_NOTE with the server constant').toBe(WINDOW_DAYS);
  expect(paymentMethodRules.getKlarnaEligibility({ enabled: true, date: isoPlus(WINDOW_DAYS), now: NOW, amountCents: 100 }).eligible).toBe(true);
  expect(paymentMethodRules.getKlarnaEligibility({ enabled: true, date: isoPlus(WINDOW_DAYS + 1), now: NOW, amountCents: 100 }).reason).toBe('future_booking');
});

// AAE-CVWDAVDADY (2026-12-22) was booked at 1:51 PM for 2:00 PM the same day
// with the same-day fee off. The page now offers today only the windows the
// server would accept (lead time, fee or no fee), and the first one it picks
// for today+0 below is one of them.
test('today: the windows offered are the server\'s open windows, with the same-day fee off', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await wire(page);
  await page.goto('/book?service=Mounting+%26+Hanging');
  await page.waitForFunction(() => window.BOOK && BOOK.currentSvc === 'Mounting & Hanging' && BOOK.itemStage === 'items');
  await page.waitForFunction(() => window.AAE_BOOKING_SOURCE && AAE_BOOKING_SOURCE.klarna && AAE_BOOKING_SOURCE.klarna.enabled === true);
  expect(await page.evaluate(() => AAE_BOOKING_SOURCE.sameDay)).toEqual({ enabled: false, feeCents: 6900, minLeadMinutes: 180 });
  await page.getByText(TV, { exact: false }).first().click();
  await page.locator('#s1-next').click();
  await expect(page.locator('#step-3')).toBeVisible();
  await page.locator(`#dt-cal-grid button[data-date="${TODAY}"]`).click();
  await page.waitForFunction((d) => BOOK.date === d && !!BOOK.time, TODAY);
  const offered = await page.locator('#dt-times .dt-time-btn:not([disabled])').evaluateAll((els) => els.map((el) => el.dataset.time));
  const serverOpen = openBookingSlots(TODAY, NOW);
  expect(serverOpen, '2:00 PM: only 6-8 PM starts 3 hours or more from now').toEqual(['6:00 PM – 8:00 PM']);
  expect(offered).toEqual(serverOpen);
  expect(await page.evaluate(() => BOOK.time)).toBe(serverOpen[0]);
  // The 4-6 PM window has not started but is inside the lead time: left out,
  // not struck through (a crossed-out window reads as sold out).
  await expect(page.locator('#dt-times .dt-time-btn')).toHaveCount(1);
  await expect(page.locator('#dt-times .dt-time-btn[data-time="4:00 PM – 6:00 PM"]')).toHaveCount(0);
  await expect(page.locator('#dt-times .dt-times-empty')).toHaveCount(0);
  expect(bookingRequestProblem({ pricing: null, date: TODAY, time: '4:00 PM – 6:00 PM', now: NOW.getTime() })?.code).toBe('SAME_DAY_LEAD_TIME');
});

// From 3:00 PM no window today starts 3 hours out. Today closes in the
// calendar, and a page left open past that says so in the app's words instead
// of six crossed-out windows and "Please select a time slot."
test('today after 3 PM: the calendar closes today and the times say no window is left', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await wire(page);
  await page.goto('/book?service=Mounting+%26+Hanging');
  await page.waitForFunction(() => window.BOOK && BOOK.currentSvc === 'Mounting & Hanging' && BOOK.itemStage === 'items');
  await page.waitForFunction(() => window.AAE_BOOKING_SOURCE && AAE_BOOKING_SOURCE.klarna && AAE_BOOKING_SOURCE.klarna.enabled === true);
  await page.getByText(TV, { exact: false }).first().click();
  await page.locator('#s1-next').click();
  await expect(page.locator('#step-3')).toBeVisible();
  await page.locator(`#dt-cal-grid button[data-date="${TODAY}"]`).click();
  await page.waitForFunction((d) => BOOK.date === d && !!BOOK.time, TODAY);
  // The page sits open until 3:01 PM.
  await page.clock.setFixedTime(AT_301);
  expect(openBookingSlots(TODAY, AT_301), 'the server has no window left today').toEqual([]);
  await page.locator(`#dt-cal-grid button[data-date="${TODAY}"]`).click();
  await expect(page.locator('#dt-times .dt-time-btn')).toHaveCount(0);
  await expect(page.locator('#dt-times .dt-times-empty')).toHaveText('No windows left on this day. Pick another day.');
  expect(await page.evaluate(() => BOOK.time)).toBe('');
  await expect(page.locator(`#dt-cal-grid button[data-date="${TODAY}"]`)).toBeDisabled();
  await expect(page.locator(`#dt-cal-grid button[data-date="${isoPlus(1)}"]`)).toBeEnabled();
  // Opened fresh at 3:01 PM, today is closed from the start.
  await page.reload();
  await page.waitForFunction(() => window.BOOK && BOOK.currentSvc === 'Mounting & Hanging' && BOOK.itemStage === 'items');
  await page.waitForFunction(() => window.AAE_BOOKING_SOURCE && AAE_BOOKING_SOURCE.klarna && AAE_BOOKING_SOURCE.klarna.enabled === true);
  await page.getByText(TV, { exact: false }).first().click();
  await page.locator('#s1-next').click();
  await expect(page.locator('#step-3')).toBeVisible();
  await expect(page.locator(`#dt-cal-grid button[data-date="${TODAY}"]`)).toBeDisabled();
});

// The review step drew its time buttons when it opened. A customer who waits
// there past the lead time is refused at Book now: the server's sentence shows,
// the date and time editor opens with only the windows still open, and picking
// one books.
test('a window refused at Book now opens the date and time editor with the windows still open', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const opts = { now: AT_1250 };
  const log = await wire(page, opts);
  await walkToPayment(page, TODAY);
  expect(await page.evaluate(() => BOOK.time), '12:50 PM: 4 PM is the earliest window').toBe('4:00 PM – 6:00 PM');
  await completeCard(page);
  opts.now = AT_102;
  await page.clock.setFixedTime(AT_102);
  await page.locator('#s5-submit').click();
  const refusal = bookingRequestProblem({ pricing: null, date: TODAY, time: '4:00 PM – 6:00 PM', now: AT_102.getTime() });
  expect(refusal?.code).toBe('SAME_DAY_LEAD_TIME');
  await expect(page.locator('#s5-err')).toHaveText(refusal.error);
  await expect(page.locator('#s5-dt-form')).toBeVisible();
  const offered = await page.locator('#s5-dt-times .s5-time-btn').evaluateAll((els) => els.map((el) => el.dataset.time));
  expect(offered, 'only the windows the server still takes').toEqual(openBookingSlots(TODAY, AT_102));
  expect(offered).toEqual(['6:00 PM – 8:00 PM']);
  expect(await stripeConfirms(page), 'nothing was held').toEqual([]);
  // Save with nothing picked says what to do.
  await page.locator('#s5-dt-form button.summary-addr-save').click();
  await expect(page.locator('#s5-err')).toHaveText('Choose an arrival window.');
  await page.locator('#s5-dt-times .s5-time-btn[data-time="6:00 PM – 8:00 PM"]').click();
  await page.locator('#s5-dt-form button.summary-addr-save').click();
  expect(await page.evaluate(() => BOOK.time)).toBe('6:00 PM – 8:00 PM');
  await submitAndWait(page);
  await expect(page.locator('#step-confirm')).toBeVisible();
  const bookings = log.filter((e) => e.key === 'POST /api/booking').map((e) => e.body.time);
  expect(bookings).toEqual(['4:00 PM – 6:00 PM', '6:00 PM – 8:00 PM']);
  expect(unmocked(log)).toEqual([]);
});

for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test.describe(label, () => {
    test.beforeEach(async ({ page }) => { await page.setViewportSize(viewport); });

    for (const offset of [0, 1, 2, 3, 5, 6]) {
      test(`today+${offset}: Klarna is offered; the card path follows the card rule`, async ({ page }) => {
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const log = await wire(page);
        await walkToPayment(page, isoPlus(offset));
        const shown = await readStep5(page);
        expect(shown.pickerShown).toBe(true);
        expect(shown.klarnaButtonShown).toBe(true);
        expect(shown.noteShown).toBe(false);
        // Card stays selected by default; past the card window it is saved, not held.
        expect(shown.paymentMethod).toBe('card');
        expect(shown.heading).toBe(offset > 2 ? 'Add your card' : 'Secure your booking');
        expect(shown.progLabel).toBe(offset > 2 ? 'Card' : 'Payment');
        expect(log.some((e) => e.key === 'POST /api/booking/setup-intent'), 'a card is saved only past the card window').toBe(offset > 2);
        expect(unmocked(log)).toEqual([]);
        expect(errors).toEqual([]);
      });
    }

    test('today+7: Klarna is not offered and the note names the last Klarna day', async ({ page }) => {
      const log = await wire(page);
      await walkToPayment(page, isoPlus(7));
      const shown = await readStep5(page);
      expect(shown.pickerShown).toBe(false);
      expect(shown.noteShown).toBe(true);
      expect(shown.note).toBe(LAST_KLARNA_DAY_NOTE);
      expect(shown.heading).toBe('Add your card');
      expect(shown.sub).toContain('We will verify it two days before your visit');
      expect(unmocked(log)).toEqual([]);
    });

    test('today+3 with Klarna: paid at checkout, no saved card needed, Klarna copy throughout', async ({ page }) => {
      // The card setup fails here on purpose: Klarna must not need it.
      const log = await wire(page, { setupFailures: 99 });
      await walkToPayment(page, isoPlus(3));
      await page.locator('[data-payment-method="klarna"]').click();
      const shown = await readStep5(page);
      expect(shown.paymentMethod).toBe('klarna');
      expect(shown.banner).toBe('You’re almost done — just 1 step left');
      expect(shown.heading).toBe('Secure your booking');
      expect(shown.sub).toBe('Review the total, then continue.');
      expect(shown.submit).toContain('Continue with Klarna');
      expect(shown.progLabel).toBe('Payment');
      expect(shown.cardShown).toBe(false);
      expect(shown.error, 'a card-setup error is not shown on Klarna').toBe('');
      if (SHOTS) await page.locator('#step-5').screenshot({ path: `${SHOTS}/step5-plus3-klarna-${label}.png` });

      await submitAndWait(page);
      const booking = log.find((e) => e.key === 'POST /api/booking');
      expect(booking.body.paymentMethod).toBe('klarna');
      expect(booking.body.setupIntentId).toBeNull();
      expect(booking.body.date).toBe(isoPlus(3));
      expect(await stripeConfirms(page)).toEqual(['confirmKlarnaPayment']);
      await expect(page.locator('#step-confirm')).toBeVisible();
      await expect(page.locator('#confirm-payment-timing')).toHaveText('Klarna starts your payment schedule once the work is done.');
      const recovery = await page.evaluate(() => JSON.parse(sessionStorage.getItem('aaePaymentRecovery') || 'null'));
      expect(recovery, 'the recovery record is cleared once the booking is confirmed').toBeNull();
      expect(unmocked(log)).toEqual([]);
    });

    test('today+3: card saves the card, Klarna drops the card-setup error, card again saves the card', async ({ page }) => {
      const log = await wire(page, { setupFailures: 1 });
      await walkToPayment(page, isoPlus(3));

      // Card (the default): the saved-card path, and its setup failed once.
      let shown = await readStep5(page);
      expect(shown.paymentMethod).toBe('card');
      expect(shown.banner).toBe('Almost done');
      expect(shown.heading).toBe('Add your card');
      expect(shown.sub).toContain('We will verify it two days before your visit');
      expect(shown.progLabel).toBe('Card');
      expect(shown.error).toBe(SETUP_FAILURE);

      // Klarna: the card-setup error is gone and the Klarna copy is drawn.
      await page.locator('[data-payment-method="klarna"]').click();
      shown = await readStep5(page);
      expect(shown.error).toBe('');
      expect(shown.heading).toBe('Secure your booking');
      expect(shown.sub).toBe('Review the total, then continue.');
      expect(shown.submit).toContain('Continue with Klarna');

      // Card again: the card setup is asked for again, and this time it is ready.
      await page.locator('[data-payment-method="card"]').click();
      await settle(page);
      shown = await readStep5(page);
      expect(log.filter((e) => e.key === 'POST /api/booking/setup-intent').length).toBe(2);
      expect(shown.error).toBe('');
      expect(shown.heading).toBe('Add your card');
      expect(shown.progLabel).toBe('Card');
      await completeCard(page);
      await expect(page.locator('#s5-submit')).toContainText('Book now');
      if (SHOTS) await page.locator('#step-5').screenshot({ path: `${SHOTS}/step5-plus3-card-${label}.png` });

      await submitAndWait(page);
      const booking = log.find((e) => e.key === 'POST /api/booking');
      expect(booking.body.paymentMethod).toBe('card');
      expect(booking.body.setupIntentId).toBe('seti_test_e2e');
      expect(await stripeConfirms(page)).toEqual(['confirmCardSetup']);
      await expect(page.locator('#step-confirm .confirm-title')).toHaveText("You're booked");
      expect(unmocked(log)).toEqual([]);
    });

    // An older cached /api/booking-config has no windowDays: Klarna falls back
    // to the card window, which the server also accepts.
    const OLD_CONFIG = { sameDay: { enabled: false, feeCents: 6900, minLeadMinutes: 180 }, klarna: { enabled: true } };

    test('a config without windowDays still offers Klarna inside the card window (today+2)', async ({ page }) => {
      const log = await wire(page, { config: OLD_CONFIG });
      await walkToPayment(page, isoPlus(2));
      const shown = await readStep5(page);
      expect(shown.pickerShown).toBe(true);
      expect(shown.noteShown).toBe(false);
      expect(unmocked(log)).toEqual([]);
    });

    test('a config without windowDays does not offer Klarna past the card window (today+3)', async ({ page }) => {
      const log = await wire(page, { config: OLD_CONFIG });
      await walkToPayment(page, isoPlus(3));
      const shown = await readStep5(page);
      expect(shown.pickerShown).toBe(false);
      expect(shown.note).toBe('Klarna is not available for this date. Pay by card.');
      expect(shown.note, 'no date is named that the server did not send').not.toMatch(/December/);
      expect(shown.heading).toBe('Add your card');
      expect(unmocked(log)).toEqual([]);
    });

    test('a Klarna refusal from the server switches to card and shows its sentence', async ({ page }) => {
      const log = await wire(page, { refuseKlarna: true });
      await walkToPayment(page, isoPlus(1));
      await page.locator('[data-payment-method="klarna"]').click();
      await page.locator('#s5-submit').click();
      await expect(page.locator('#klarna-eligibility-note')).toBeVisible();
      const shown = await readStep5(page);
      const refusal = klarnaRefusal({ eligible: false, reason: 'disabled', lastDate: isoPlus(WINDOW_DAYS) });
      // The server's sentence sits in the note under the payment methods, once.
      expect(shown.note).toBe(refusal);
      expect(shown.error, 'not repeated in the error line').toBe('');
      expect(shown.paymentMethod).toBe('card');
      expect(shown.pickerShown).toBe(false);
      expect(shown.cardShown).toBe(true);
      expect(log.filter((e) => e.key === 'POST /api/booking').length).toBe(1);
      expect(unmocked(log)).toEqual([]);
    });

    test('a Klarna refusal at today+3 stays on screen while the card setup that follows fails', async ({ page }) => {
      // Review repro: the card setup started by the switch to card failed, and
      // its error used to overwrite the only place the refusal was written.
      const log = await wire(page, { refuseKlarna: true, setupFailures: 99 });
      await walkToPayment(page, isoPlus(3));
      await page.locator('[data-payment-method="klarna"]').click();
      await page.locator('#s5-submit').click();
      await expect(page.locator('#klarna-eligibility-note')).toBeVisible();
      await settle(page);
      const shown = await readStep5(page);
      expect(shown.note).toBe(klarnaRefusal({ eligible: false, reason: 'disabled', lastDate: isoPlus(WINDOW_DAYS) }));
      expect(shown.error, 'the card setup error has its own line').toBe(SETUP_FAILURE);
      expect(shown.paymentMethod).toBe('card');
      expect(shown.heading).toBe('Add your card');
      expect(unmocked(log)).toEqual([]);
    });

    // Klarna finished in the Klarna app (or a card in another tab) while this
    // tab's card retry held the booking. The Stripe webhook leaves a held
    // booking alone, so this page confirms it, as a return from Klarna does.
    test('a booking whose payment went through during a card retry is confirmed here, with nothing paid twice', async ({ page }) => {
      const log = await wire(page, { alreadyPaid: true });
      await walkToPayment(page, isoPlus(4));
      await completeCard(page);
      await page.locator('#s5-submit').click();
      await expect(page.locator('#step-confirm')).toBeVisible();
      await expect(page.locator('#step-confirm .confirm-title')).toHaveText("You're booked");
      await expect(page.locator('#confirm-ref')).toHaveText('Ref: AAE-E2E-PAID');
      await expect(page.locator('#confirm-payment-timing'), 'the confirmation describes the Klarna payment that went through').toHaveText('Klarna starts your payment schedule once the work is done.');
      await expect(page.locator('#step-5')).toBeHidden();
      const confirms = log.filter((e) => e.key === 'POST /api/booking-confirmed');
      expect(confirms.map((e) => e.body), 'the same body a return from the payment page sends').toEqual([{ bookingId: 'b-e2e-paid', guestMutationToken: 'tok-e2e-paid' }]);
      expect(log.filter((e) => e.key === 'POST /api/booking').length).toBe(1);
      expect(await stripeConfirms(page), 'the card was only saved (no charge, no hold); nothing is paid twice').toEqual(['confirmCardSetup']);
      const portal = await page.locator('#confirm-portal-link').getAttribute('href');
      expect(portal).toContain('token=tok-e2e-paid');
      expect(unmocked(log)).toEqual([]);
    });

    test('a payment that went through but cannot be confirmed from here shows the pending screen', async ({ page }) => {
      const log = await wire(page, { alreadyPaid: true, confirmFails: true });
      await walkToPayment(page, isoPlus(4));
      await completeCard(page);
      await page.locator('#s5-submit').click();
      await expect(page.locator('#step-confirm .confirm-title')).toHaveText('Confirming your booking');
      await expect(page.locator('#confirm-next-steps')).toHaveText('Your payment is in place. We are confirming your booking and will email you shortly. Do not submit another booking.');
      await expect(page.locator('#step-5')).toBeHidden();
      expect(log.filter((e) => e.key === 'POST /api/booking-confirmed').length).toBe(1);
      expect(await stripeConfirms(page)).toEqual(['confirmCardSetup']);
      expect(unmocked(log)).toEqual([]);
    });

    test('an already-paid answer without the booking token is final: the pending screen, no second payment', async ({ page }) => {
      const log = await wire(page, { alreadyPaid: 'bare' });
      await walkToPayment(page, isoPlus(4));
      await completeCard(page);
      await page.locator('#s5-submit').click();
      await expect(page.locator('#step-confirm')).toBeVisible();
      await expect(page.locator('#step-confirm .confirm-title')).toHaveText('Confirming your booking');
      await expect(page.locator('#confirm-next-steps')).toHaveText('Your payment is in place. We are confirming your booking and will email you shortly. Do not submit another booking.');
      await expect(page.locator('#step-5')).toBeHidden();
      expect(log.filter((e) => e.key === 'POST /api/booking').length).toBe(1);
      expect(log.some((e) => e.key === 'POST /api/booking-confirmed')).toBe(false);
      expect(unmocked(log)).toEqual([]);
    });
  });
}

// Back from Klarna with a payment that was not approved (Stripe's status
// requires_payment_method). The "payment authorized" screen must never show.
async function watchConfirmPanel(page) {
  await page.addInitScript(() => {
    window.__confirmSeen = [];
    document.addEventListener('DOMContentLoaded', () => {
      const panel = document.getElementById('step-confirm');
      if (!panel) return;
      new MutationObserver(() => {
        if (!panel.classList.contains('hidden')) window.__confirmSeen.push(panel.innerText.replace(/\s+/g, ' ').trim());
      }).observe(panel, { attributes: true, childList: true, subtree: true, characterData: true });
    });
  });
}

const RETURN_URL = '/book?payment_return=1&payment_method=klarna&payment_intent=pi_test_e2e&payment_intent_client_secret=pi_test_e2e_secret_x';
const DECLINED_INTENT = { id: 'pi_test_e2e', status: 'requires_payment_method', payment_method_types: ['klarna'], last_payment_error: { code: 'payment_method_provider_decline' } };

for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${label}: a declined Klarna return continues the same booking on its secure payment page`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const log = await wire(page);
    await watchConfirmPanel(page);
    await page.addInitScript((intent) => {
      window.__e2eReturnedIntent = intent;
      sessionStorage.setItem('aaePaymentRecovery', JSON.stringify({ bookingId: 'b-e2e', ref: 'AAE-E2E', guestMutationToken: 'tok-e2e', email: 'e2e-test@example.com', date: '2026-12-20', time: '8:00 AM – 10:00 AM', paymentMethod: 'klarna', isQuote: false }));
    }, DECLINED_INTENT);
    await page.goto(RETURN_URL);
    await page.waitForURL('**/api/booking/payment-recovery?bookingId=b-e2e&token=tok-e2e');
    await expect(page.locator('h1')).toHaveText('Secure payment (test page)');
    expect(log.some((e) => e.key === 'POST /api/booking-confirmed'), 'nothing is confirmed for an unpaid booking').toBe(false);
    expect(log.find((e) => e.key === 'GET /api/booking/payment-recovery').url).toBe('/api/booking/payment-recovery?bookingId=b-e2e&token=tok-e2e');
    expect(unmocked(log)).toEqual([]);
  });

  test(`${label}: a declined Klarna return with no booking details says so plainly`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const log = await wire(page);
    await watchConfirmPanel(page);
    await page.addInitScript((intent) => { window.__e2eReturnedIntent = intent; }, DECLINED_INTENT);
    await page.goto(RETURN_URL);
    await expect(page.locator('#step-confirm')).toBeVisible();
    await expect(page.locator('#step-confirm .confirm-title')).toHaveText('Your booking is not finished');
    await expect(page.locator('#confirm-next-steps')).toHaveText('Klarna did not approve this payment. Try Klarna again or pay by card. Nothing was charged.');
    await expect(page.locator('#confirm-portal-link')).toHaveText('Start again');
    await expect(page.locator('#confirm-portal-link')).toHaveAttribute('href', '/book');
    await expect(page.locator('#confirm-email-line')).toBeHidden();
    const seen = await page.evaluate(() => window.__confirmSeen.join(' | '));
    expect(seen).not.toMatch(/authoriz|confirmation pending|went through|all set/i);
    expect(log.some((e) => e.key === 'POST /api/booking-confirmed')).toBe(false);
    expect(unmocked(log)).toEqual([]);
  });
}

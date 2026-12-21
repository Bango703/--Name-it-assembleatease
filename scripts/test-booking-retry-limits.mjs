#!/usr/bin/env node
// Owner, 2026-12-20, from the iPhone app (test booking AAE-BCDQDBD1VB): one
// booking mistake, then "Too many requests. Please wait a moment." and booking
// would not go through for minutes. Closing the card screen twice had used up a
// card-setup limit of 2 per 10 minutes, counted before anything was checked,
// shared by everyone behind one connection, and answered with no real wait.
//
// This holds the fix:
//   1. A card setup is handed back, free, to the page or app that holds it
//      (its client secret), never to someone who only knows the email.
//   2. A request that fails our own checks costs no limit.
//   3. Every customer refusal comes from one helper: the real wait in minutes,
//      Retry-After, { error } as written, one owner record per window.
//   4. Ordinary customer journeys (wrong card, closed card screen, edited order,
//      double tap, slow retry, two people in one household) never meet a 429.
//   5. Abuse limits stay, sized for abuse, and a limiter outage lets people book.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

let clockMs = Date.parse('2026-12-20T17:00:00Z');
const records = [];
const rl = await import('../api/_ratelimit.js');
rl._useMemoryRateLimitsForTests({ now: () => clockMs, record: async (row) => { records.push(row); } });
const { RATE_LIMITS, checkLimit, checkLimits, sendRateLimited, limitCodeSend, limitCodeVerify, rateLimitMessage, checkCodeGuess, settleCodeGuess } = rl;
const { openCardSetup } = await import('../api/_card-setup.js');
const setupIntentHandler = (await import('../api/booking/setup-intent.js')).default;

function response() {
  return {
    statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

// A Stripe double: customers by email, setup intents by customer. Ids are
// unique across doubles, as Stripe's are.
let n = 0;
function fakeStripe() {
  const customers = [];
  const intents = [];
  const calls = [];
  const replies = new Map(); // idempotency key -> the setup it created, as Stripe keeps it for 24 hours
  return {
    calls, intents, replies,
    customers: {
      list: async ({ email }) => ({ data: customers.filter(c => c.email === email).slice(0, 1) }),
      create: async (q) => { calls.push('customers.create'); const c = { id: `cus_${++n}`, email: q.email }; customers.push(c); return c; },
    },
    setupIntents: {
      // Newest first, as Stripe lists them.
      list: async ({ customer }) => ({ data: intents.filter(i => i.customer === customer).reverse() }),
      retrieve: async (id) => {
        const i = intents.find(x => x.id === id);
        if (!i) throw Object.assign(new Error('No such setupintent'), { statusCode: 404, code: 'resource_missing' });
        return i;
      },
      update: async (id, { metadata }) => { const i = intents.find(x => x.id === id); Object.assign(i.metadata, metadata); calls.push('setupIntents.update'); return i; },
      create: async (q, opts = {}) => {
        if (opts.idempotencyKey && replies.has(opts.idempotencyKey)) { calls.push('setupIntents.replay'); return replies.get(opts.idempotencyKey); }
        calls.push('setupIntents.create');
        const i = { id: `seti_${++n}`, client_secret: `seti_${n}_secret_x`, status: 'requires_payment_method', usage: q.usage || 'off_session', customer: q.customer, created: Math.floor(clockMs / 1000), metadata: { ...(q.metadata || {}) } };
        intents.push(i);
        if (opts.idempotencyKey) replies.set(opts.idempotencyKey, i);
        return i;
      },
    },
  };
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name}\n       ${error.message}`); }
}
const far = new Date(clockMs + 20 * 86400000).toISOString().slice(0, 10);
const farther = new Date(clockMs + 21 * 86400000).toISOString().slice(0, 10);
const req = (body, ip = '203.0.113.9') => ({ method: 'POST', url: '/api/booking/setup-intent', body, headers: { 'x-forwarded-for': ip } });

// ── 1. Card setups are handed back only to whoever holds them ──────────────
await check('a closed card screen hands back the same setup, without spending a limit', async () => {
  const stripe = fakeStripe();
  const first = await openCardSetup({ stripe, ip: '198.51.100.1', email: 'ann@example.test', source: 'future_booking', appointmentDate: far });
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  const held = first.setupIntent.client_secret;
  for (let i = 0; i < 25; i++) {
    const again = await openCardSetup({ stripe, ip: '198.51.100.1', email: 'ANN@example.test ', source: 'future_booking', appointmentDate: far, heldClientSecret: held });
    assert.equal(again.ok, true, `try ${i + 2}`);
    assert.equal(again.reused, true);
    assert.equal(again.setupIntent.id, first.setupIntent.id);
  }
  assert.equal(stripe.calls.filter(c => c === 'setupIntents.create').length, 1, 'one setup for 26 taps');
  assert.equal((await checkLimit('card_setup_customer', first.customer.id)).ok, true, 'the per-customer allowance is untouched');
});

await check('someone who only knows the email never receives, or re-dates, the open setup', async () => {
  const stripe = fakeStripe();
  const owner = await openCardSetup({ stripe, ip: '198.51.100.40', email: 'ivy@example.test', source: 'future_booking', appointmentDate: far });
  const secret = owner.setupIntent.client_secret;
  // The review's attack: same email, another address, a later date, no secret.
  const stranger = await openCardSetup({ stripe, ip: '192.0.2.40', email: 'ivy@example.test', source: 'future_booking', appointmentDate: farther });
  assert.equal(stranger.ok, true);
  assert.equal(stranger.reused, false, 'a stranger gets a setup of their own');
  assert.notEqual(stranger.setupIntent.id, owner.setupIntent.id);
  assert.notEqual(stranger.setupIntent.client_secret, secret, 'and never the owner\'s secret');
  assert.equal(owner.setupIntent.metadata.appointmentDate, far, 'the owner\'s setup keeps its date');
  assert.equal(stripe.calls.filter(c => c === 'setupIntents.update').length, 0, 'nothing is re-dated without proof');
  // A guessed or borrowed secret proves nothing.
  for (const forged of [`${owner.setupIntent.id}_secret_guess`, 'seti_999_secret_x', 'not a secret', '']) {
    const r = await openCardSetup({ stripe, ip: '192.0.2.40', email: 'ivy@example.test', source: 'future_booking', appointmentDate: far, heldClientSecret: forged });
    assert.notEqual(r.setupIntent.id, owner.setupIntent.id, `forged "${forged}" is not handed the owner's setup`);
  }
  // The real secret under another email is not the owner's request either.
  const other = await openCardSetup({ stripe, ip: '192.0.2.40', email: 'mallory@example.test', source: 'future_booking', appointmentDate: far, heldClientSecret: secret });
  assert.notEqual(other.setupIntent.id, owner.setupIntent.id);
  // Signed in (Account > Add card) the email is proven, and the newest open account setup comes back.
  const account = await openCardSetup({ stripe, ip: '198.51.100.40', email: 'ivy@example.test', source: 'account_add_card' });
  const again = await openCardSetup({ stripe, ip: '198.51.100.41', email: 'ivy@example.test', source: 'account_add_card', signedIn: true });
  assert.equal(again.setupIntent.id, account.setupIntent.id);
  assert.match(read('api/customer/payment-methods.js'), /openCardSetup\(\{[\s\S]*?signedIn: true/, 'only the signed-in route asks for that');
  assert.doesNotMatch(read('api/booking/setup-intent.js'), /signedIn:\s*true/, 'the booking route never does');
});

await check('a new date moves the open setup instead of creating another', async () => {
  const stripe = fakeStripe();
  const first = await openCardSetup({ stripe, ip: '198.51.100.2', email: 'bo@example.test', source: 'future_booking', appointmentDate: far });
  const moved = await openCardSetup({ stripe, ip: '198.51.100.2', email: 'bo@example.test', source: 'future_booking', appointmentDate: farther, heldClientSecret: first.setupIntent.client_secret });
  assert.equal(moved.setupIntent.id, first.setupIntent.id);
  assert.equal(moved.setupIntent.metadata.appointmentDate, farther, 'api/booking.js checks this date');
  assert.equal(stripe.calls.filter(c => c === 'setupIntents.create').length, 1);
});

await check('a finished setup is never handed back; a quote setup never stands in for a booking', async () => {
  const stripe = fakeStripe();
  const first = await openCardSetup({ stripe, ip: '198.51.100.3', email: 'cy@example.test', source: 'future_booking', appointmentDate: far });
  first.setupIntent.status = 'succeeded';
  const next = await openCardSetup({ stripe, ip: '198.51.100.3', email: 'cy@example.test', source: 'future_booking', appointmentDate: far, heldClientSecret: first.setupIntent.client_secret });
  assert.notEqual(next.setupIntent.id, first.setupIntent.id);
  assert.equal(stripe.calls.includes('setupIntents.replay'), false, 'Stripe is never asked with a key that would replay the finished one');
  const quote = await openCardSetup({ stripe, ip: '198.51.100.3', email: 'cy@example.test', source: 'quote_booking', heldClientSecret: next.setupIntent.client_secret });
  assert.notEqual(quote.setupIntent.id, next.setupIntent.id);
});

await check('two taps at once share one setup; a later request never gets an old reply', async () => {
  const stripe = fakeStripe();
  const email = 'jo@example.test';
  const seed = await openCardSetup({ stripe, ip: '198.51.100.50', email, source: 'future_booking', appointmentDate: far, now: () => clockMs });
  seed.setupIntent.status = 'succeeded';
  // Same moment: both see the same newest setup, send one key, get one setup.
  const [a, b] = await Promise.all([1, 2].map(() => openCardSetup({ stripe, ip: '198.51.100.50', email, source: 'future_booking', appointmentDate: far, now: () => clockMs })));
  assert.equal(a.setupIntent.id, b.setupIntent.id);
  assert.notEqual(a.setupIntent.id, seed.setupIntent.id);
  // The card is confirmed on it, then the same person books again the same day.
  a.setupIntent.status = 'succeeded';
  const later = await openCardSetup({ stripe, ip: '198.51.100.50', email, source: 'future_booking', appointmentDate: far, now: () => clockMs + 1000 });
  assert.notEqual(later.setupIntent.id, a.setupIntent.id, 'a finished setup is never the answer');
  assert.equal(later.setupIntent.status, 'requires_payment_method');
  // Past the ten-minute bucket the key changes even with nothing newer.
  later.setupIntent.status = 'succeeded';
  stripe.intents.length = 0; // as if the list had not caught up
  const after = await openCardSetup({ stripe, ip: '198.51.100.50', email, source: 'future_booking', appointmentDate: far, now: () => clockMs + 11 * 60000 });
  assert.notEqual(after.setupIntent.id, later.setupIntent.id);
});

// ── 2. Our own checks cost nothing ──────────────────────────────────────────
await check('a typo in the email is answered plainly and spends no limit', async () => {
  const stripe = fakeStripe();
  for (let i = 0; i < 40; i++) {
    const res = response();
    await setupIntentHandler(req({ email: 'ann@example', purpose: 'future_booking', date: far }, '198.51.100.4'), res, { stripe });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Enter a valid email address.');
  }
  const res = response();
  await setupIntentHandler(req({ email: 'ann@example.test', name: 'Ann', purpose: 'future_booking', date: far }, '198.51.100.4'), res, { stripe });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.match(res.body.clientSecret, /^seti_\d+_secret_/);
});

await check('the booking counts a new booking only after every check, and gives the token back on a retry', () => {
  const booking = read('api/booking.js');
  const validated = booking.indexOf('const timeProblem = bookingRequestProblem(');
  const counted = booking.indexOf("[{ type: 'booking_create', key: personKey }]");
  assert.ok(validated > 0 && counted > validated, 'booking_create is spent after the request is checked');
  assert.match(booking, /if \(!reusedScheduledBooking\) \{\n\s+const personKey = /, 'a reused booking costs nothing');
  assert.ok((booking.match(/await refundCreate\(\);/g) || []).length >= 10, 'every later refusal gives the token back');
  assert.doesNotMatch(booking, /rateLimit\(ip, 'booking'\)/, 'the old 5-a-minute address limit is gone from booking');
});

// ── 3. One refusal, said one way ────────────────────────────────────────────
await check('a refusal says the real wait in minutes, with Retry-After, in the { error } shape', async () => {
  const res = response();
  await sendRateLimited({ method: 'POST', url: '/api/booking' }, res, { retryAfterSeconds: 241, type: 'booking_create', key: '203.0.113.5:dee@example.test', note: 'Nothing was charged.' });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['retry-after'], '241');
  assert.deepEqual(res.body, { error: 'Please try again in 5 minutes. Nothing was charged.', code: 'RATE_LIMITED', retryAfterSeconds: 241 });
  assert.equal(rateLimitMessage(30), 'Please try again in 1 minute.');
  assert.equal(rateLimitMessage(3600), 'Please try again in 60 minutes.');
  assert.equal(rateLimitMessage(3601), 'Please try again in 2 hours.', 'never shorter than the real wait');
  assert.equal(rateLimitMessage(86400), 'Please try again in 24 hours.', 'a daily ceiling is said in hours, never 1440 minutes');
  assert.doesNotMatch(JSON.stringify(res.body), /too many|a moment/i);
});

await check('the owner sees one record per person per window, with no address or email in it', async () => {
  records.length = 0;
  let leads = 0;
  for (let i = 0; i < 5; i++) {
    await sendRateLimited({ method: 'POST', url: '/api/booking' }, response(), { retryAfterSeconds: 300, type: 'booking_attempt', key: '203.0.113.77', onRefused: () => { leads++; } });
  }
  assert.equal(records.length, 1, 'refused five times, recorded once');
  assert.equal(leads, 1, 'and one lead');
  const row = JSON.stringify(records[0]);
  assert.equal(records[0].event_type, 'customer_rate_limited');
  assert.equal(records[0].reason_code, 'rate_limited');
  assert.doesNotMatch(row, /203\.0\.113\.77|@/, 'no address and no email');
  assert.match(read('api/_observability.js'), /'rate_limited',/, 'the reason code is one the event table keeps');
});

await check('an email code refused per inbox says a code was sent; a busy address does not claim one was', async () => {
  const sends = [];
  for (let i = 0; i < 6; i++) {
    const res = response();
    sends.push([await limitCodeSend({ headers: { 'x-forwarded-for': '198.51.100.20' }, method: 'POST' }, res, { scope: 'test', email: 'eve@example.test', route: '/t' }), res]);
  }
  const [result, res] = sends[5];
  assert.equal(result, null);
  assert.match(res.body.error, /^We already sent a code to eve@example\.test\. Check your inbox and spam folder, or request a new one in \d+ minutes?\.$/);
});

await check('past an inbox\'s hourly allowance nothing more is emailed while a code that works is there', async () => {
  let quiet = 0;
  for (let i = 0; i < RATE_LIMITS.code_send_email.count + 3; i++) {
    const ip = `198.51.100.${100 + i}`;
    const result = await limitCodeSend({ headers: { 'x-forwarded-for': ip }, method: 'POST' }, response(), { scope: 'quiet', email: 'fay@example.test', route: '/t', hasOpenCode: async () => true });
    assert.notEqual(result, null, 'never a 429 for someone else\'s address');
    if (result === 'quiet') quiet++;
  }
  assert.equal(quiet, 3);
});

await check('a stranger flooding someone\'s sign-in never locks its owner out', async () => {
  const email = 'gil@example.test';
  // Strangers on many addresses use up the inbox allowance and burn every code.
  for (let i = 0; i < RATE_LIMITS.code_send_email.count + 5; i++) {
    await limitCodeSend({ headers: { 'x-forwarded-for': `192.0.2.${100 + i}` }, method: 'POST' }, response(), { scope: 'app', email, route: '/t', hasOpenCode: async () => false });
    for (let k = 0; k < RATE_LIMITS.code_verify.count + 2; k++) {
      await limitCodeVerify({ headers: { 'x-forwarded-for': `192.0.2.${100 + i}` }, method: 'POST' }, response(), { scope: 'app', email, route: '/t' });
    }
  }
  // The owner of the inbox, from home: with no live code one is sent, never "quiet" over nothing.
  const own = { headers: { 'x-forwarded-for': '198.51.100.77' }, method: 'POST' };
  assert.equal(await limitCodeSend(own, response(), { scope: 'app', email, route: '/t', hasOpenCode: async () => false }), 'send');
  // A broken open-code check sends rather than claim a code is there.
  assert.equal(await limitCodeSend(own, response(), { scope: 'app', email, route: '/t', hasOpenCode: async () => { throw new Error('db down'); } }), 'send');
  // And their own code is checked: no per-inbox verify ceiling a stranger could spend.
  const res = response();
  assert.equal(await limitCodeVerify(own, res, { scope: 'app', email, route: '/t' }), true, JSON.stringify(res.body));
  assert.equal(RATE_LIMITS.code_verify_email, undefined, 'the per-inbox verify limit is gone');
  for (const route of ['api/customer/sign-in.js', 'api/track/request-code.js', 'api/assemblecash/request-code.js']) {
    assert.match(read(route), /hasOpenCode: \(\) => hasOpenCode\(sb, /, `${route} tells the limiter whether a live code exists`);
  }
  assert.doesNotMatch(read('api/booking/request-track-link.js'), /'quiet'/, 'a track link has no code, so it is never quiet');
});

await check('a promo or gift card code never blocks the price, and the same code again is free', async () => {
  const ip = '198.51.100.88';
  for (let i = 0; i < 60; i++) {
    const g = await checkCodeGuess(ip, 'SPRING10', { kind: 'promo' });
    assert.equal(g.ok, true, `refresh ${i + 1} with one code`);
    await settleCodeGuess(g, { matched: false });
  }
  let refused = null;
  for (let i = 0; i < 40 && !refused; i++) {
    const g = await checkCodeGuess(ip, `WRONG${i}`, { kind: 'promo' });
    if (!g.ok) refused = g; else await settleCodeGuess(g, { matched: false });
  }
  assert.ok(refused, 'guessing new codes still stops');
  assert.equal((await checkCodeGuess(ip, 'SPRING10', { kind: 'promo' })).ok, true, 'a code already tried still refreshes');
  const preview = read('api/booking/promo-preview.js');
  assert.doesNotMatch(preview, /sendRateLimited|status\(429\)/, 'the price box answers 200 with the price');
  assert.match(preview, /promoCode: '', email, pricing/, 'past the limit the code is not looked up at all');
  assert.match(read('api/_promotions.js'), /case 'try_later': return wait \? `Try this code again in \$\{wait\}\.`/);
});

// ── 4. Ordinary journeys never meet a limit ─────────────────────────────────
await check('two people in one household, each fumbling checkout, book without a 429', async () => {
  const ip = '203.0.113.200';
  const stripe = fakeStripe();
  for (const email of ['gus@example.test', 'hal@example.test']) {
    // The price box refreshes as items, dates and codes change.
    for (let i = 0; i < 25; i++) assert.equal((await checkLimit('price_preview', ip)).ok, true, 'preview');
    // Wrong card, closed card screen, edited order, double tap: 12 card screens.
    // The booking page sends back the setup it holds (book.html setupClientSecret).
    let held = '';
    for (let i = 0; i < 12; i++) {
      const res = response();
      await setupIntentHandler(req({ email, name: 'Pat', purpose: 'future_booking', date: i % 2 ? far : farther, setupClientSecret: held || undefined }, ip), res, { stripe });
      assert.equal(res.statusCode, 200, `${email} card screen ${i + 1}: ${JSON.stringify(res.body)}`);
      held = res.body.clientSecret;
    }
    // Four tries at Book now, one of them a double tap.
    for (let i = 0; i < 4; i++) {
      const r = await checkLimits([{ type: 'booking_attempt', key: ip }, { type: 'booking_create', key: `${ip}:${email}` }]);
      assert.equal(r.ok, true, `${email} booking try ${i + 1}`);
    }
    for (let i = 0; i < 4; i++) assert.equal((await checkLimit('booking_confirm', `booking-${email}`)).ok, true);
  }
  assert.equal(stripe.calls.filter(c => c === 'setupIntents.create').length, 2, 'one card setup per person');
  assert.match(read('book.html'), /setupClientSecret: heldSecret \|\| undefined/, 'the page sends the setup it holds');
  assert.match(read('mobile/ios/Customer/Customer/CustomerBooking.swift'), /reuse: openCardSecret/, 'the next app build does too');
});

await check('the shipped app, which sends nothing back, books through a fumbled checkout', async () => {
  const stripe = fakeStripe();
  const ip = '203.0.113.210';
  for (let i = 0; i < 8; i++) {
    const res = response();
    await setupIntentHandler(req({ email: 'kim@example.test', name: 'Kim', purpose: 'future_booking', date: far }, ip), res, { stripe });
    assert.equal(res.statusCode, 200, `card screen ${i + 1}: ${JSON.stringify(res.body)}`);
  }
});

await check('one shared connection (an office, a campus) is never shut out for the day', async () => {
  const stripe = fakeStripe();
  const ip = '203.0.113.220';
  for (let i = 0; i < RATE_LIMITS.card_setup_new_customer.count; i++) {
    const r = await openCardSetup({ stripe, ip, email: `office${i}@example.test`, source: 'future_booking', appointmentDate: far });
    assert.equal(r.ok, true, `customer ${i + 1}`);
  }
  const refused = await openCardSetup({ stripe, ip, email: 'office-late@example.test', source: 'future_booking', appointmentDate: far });
  assert.equal(refused.ok, false, 'a burst past the hourly limit waits');
  assert.ok(refused.limit.retryAfterSeconds <= 3600, `the wait is under an hour, not a day: ${refused.limit.retryAfterSeconds}s`);
  assert.match(rateLimitMessage(refused.limit.retryAfterSeconds), /^Please try again in \d+ minutes?\.$/);
  clockMs += 2 * 3600 * 1000;
  const later = await openCardSetup({ stripe, ip, email: 'office-late@example.test', source: 'future_booking', appointmentDate: far });
  assert.equal(later.ok, true, 'two hours later the next customer books');
});

await check('a tracking page left open for an hour, with messages and photos, never meets a limit', async () => {
  const ip = '203.0.113.201';
  for (let minute = 0; minute < 60; minute++) {
    clockMs += 60000;
    // Refresh every 25 seconds: booking, messages, photos.
    for (let i = 0; i < 3 * 3; i++) assert.equal((await checkLimit('booking_read', ip)).ok, true, `minute ${minute}`);
  }
  for (let i = 0; i < 15; i++) assert.equal((await checkLimit('booking_change', `${ip}:AAE-TEST1`)).ok, true, 'fifteen messages');
});

// ── 5. Abuse limits stay ────────────────────────────────────────────────────
await check('card testing from one address still stops: new card setups and new customers are capped', async () => {
  const stripe = fakeStripe();
  let created = 0;
  let refused = null;
  for (let i = 0; i < 40 && !refused; i++) {
    const r = await openCardSetup({ stripe, ip: '192.0.2.66', email: `bot${i}@example.test`, source: 'future_booking', appointmentDate: far });
    if (r.ok) created++; else refused = r.limit;
  }
  assert.ok(refused, 'a bot is refused');
  assert.ok(created <= RATE_LIMITS.card_setup_new_customer.count, `at most ${RATE_LIMITS.card_setup_new_customer.count} new customers an hour from one address`);
  assert.ok(RATE_LIMITS.card_setup_new_customer_day.count <= 4 * RATE_LIMITS.card_setup_new_customer.count, 'under a daily ceiling');
  assert.equal(stripe.calls.filter(c => c === 'customers.create').length, created, 'the customer limit is checked before a customer is created');
});

await check('a refusal by a later limit gives back the tokens the earlier ones spent', async () => {
  const key = 'refund-check';
  for (let i = 0; i < RATE_LIMITS.code_send_ip.count; i++) await checkLimit('code_send_ip', key);
  const before = await checkLimits([{ type: 'code_verify', key }, { type: 'code_send_ip', key }]);
  assert.equal(before.ok, false);
  for (let i = 0; i < RATE_LIMITS.code_verify.count; i++) assert.equal((await checkLimit('code_verify', key)).ok, true, `token ${i + 1} still there`);
});

await check('a limiter that cannot be reached lets the customer book; owner sign-in stays closed', async () => {
  for (const timeout of [false, true]) {
    const seen = [];
    rl._useMemoryRateLimitsForTests({ now: () => clockMs, record: async (row) => { seen.push(row); } });
    rl._useFailingRateLimitsForTests(new Error('limiter down'), { timeout });
    const mode = timeout ? 'timed out' : 'down';
    assert.equal((await checkLimit('booking_create', 'x')).ok, true, `${mode}: booking goes through`);
    // Card testing is still held, by the function itself.
    let held = 0;
    for (let i = 0; i < RATE_LIMITS.card_setup_create.count + 5; i++) if ((await checkLimit('card_setup_create', 'bot')).ok) held++;
    assert.equal(held, RATE_LIMITS.card_setup_create.count, `${mode}: card setups still capped`);
    await assert.rejects(() => checkLimit('owner_auth', 'x'), `${mode}: owner sign-in refused`);
    await new Promise(r => setTimeout(r, 0));
    const failures = seen.filter(r => r.event_type === 'rate_limiter_failure');
    assert.deepEqual(failures.map(r => r.stage).sort(), ['booking_create', 'card_setup_create', 'owner_auth'], `${mode}: one owner-visible record per limit`);
    assert.doesNotMatch(JSON.stringify(failures), /bot|@/, 'no key in the record');
  }
  rl._useMemoryRateLimitsForTests({ now: () => clockMs, record: async () => {} });
});

await check('confirming a booking spends its limit only after the token proves the booking', () => {
  const confirmed = read('api/booking-confirmed.js');
  const tokenChecked = confirmed.indexOf('if (!validGuestToken && !validRecoveryToken)');
  const limited = confirmed.indexOf("type: 'booking_confirm'");
  assert.ok(tokenChecked > 0 && limited > tokenChecked, 'a forged confirm cannot spend a real booking\'s allowance');
});

await check('the limits table: abuse-sized, keyed on the person, documented', () => {
  assert.ok(RATE_LIMITS.card_setup_customer.count >= 10 && RATE_LIMITS.card_setup_create.count >= 20);
  for (const name of ['card_setup_lookup', 'card_setup_create', 'card_setup_customer', 'card_setup_new_customer', 'card_setup_new_customer_day']) {
    assert.equal(RATE_LIMITS[name].fallback, 'memory', `${name} holds during a limiter outage`);
  }
  assert.ok(RATE_LIMITS.quote_request_ip_day && RATE_LIMITS.quote_request_ip.seconds <= 3600, 'quotes: a burst limit under a daily ceiling');
  assert.ok(RATE_LIMITS.booking_create.count >= 10);
  for (const [name, spec] of Object.entries(RATE_LIMITS)) {
    assert.ok(spec.count > 0 && spec.seconds > 0 && spec.keyedBy && spec.counted, `${name} is documented`);
  }
  assert.equal(RATE_LIMITS.setup_intent, undefined, 'the 3-per-10-minute card limit is gone');
  assert.equal(RATE_LIMITS.setup_intent_email, undefined, 'the 2-per-10-minute card limit is gone');
});

await check('the app keeps a saved card across retries and words a 429 from Retry-After', () => {
  const booking = read('mobile/ios/Customer/Customer/CustomerBooking.swift');
  assert.match(booking, /let cardKey = email\.lowercased\(\) \+ "\|" \+ dayISO/, 'a saved card is keyed on email and date');
  assert.match(booking, /if let setupID \{ pendingCard = \(cardKey, setupID\) \}/);
  assert.match(booking, /hasSuffix\("CARD_SETUP_MISMATCH"\) == true \{ pendingCard = nil \}/, 'a card setup the server refused is dropped');
  const client = read('mobile/ios/Shared/APIClient.swift');
  assert.match(client, /retryAfter: response\.value\(forHTTPHeaderField: "Retry-After"\)/);
  assert.match(client, /String\(localized: "Please try again in \\\(minutes\) minutes\."\)/);
  assert.match(client, /String\(localized: "Please try again in \\\(hours\) hours\."\)/, 'past an hour the app says hours, as the server does');
  assert.doesNotMatch(client, /Too many tries/);
});

if (failed) {
  console.error(`\n${failed} booking retry-limit check(s) failed`);
  process.exit(1);
}
console.log('PASS booking retry limits: card setups handed back only to whoever holds them, our checks cost nothing, one honest refusal, ordinary journeys never meet a 429, abuse limits kept');

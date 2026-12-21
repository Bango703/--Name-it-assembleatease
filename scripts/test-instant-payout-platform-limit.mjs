#!/usr/bin/env node

/**
 * Instant payout, 2026-12-21 (owner screenshot, Easer app, Earnings > Get paid
 * now). The card read "Available now $96.21, Instant fee (1.5%) -$1.44, You
 * receive $94.77". The tap showed Stripe's own words: "You have exceeded your
 * daily volume limit of $0.00 usd for Instant Payouts across your connected
 * accounts. Please contact us at https://support.stripe.com/contact/email for
 * assistance." Instant payout had never once worked.
 *
 * This runs the real endpoint (api/assembler/instant-payout.js) and the real
 * rules (api/_instant-payout.js) against a stand-in Stripe and database, and
 * holds:
 *   1. Stripe's words never reach an Easer; the Easer reads one plain sentence.
 *   2. After a platform refusal nobody is offered what Stripe will refuse,
 *      until the limit resets (daily) or the owner turns it back on ($0 limit),
 *      or a payout succeeds.
 *   3. The fee and what the Easer receives are Stripe's numbers
 *      (net_available), and the payout asks for exactly that amount.
 *   4. The owner is told once a day, in plain words, with the one action.
 *   5. INSTANT_PAYOUTS_ENABLED=false withdraws the offer with the same words.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInstantPayoutHandler } from '../api/assembler/instant-payout.js';
import { createOwnerInstantPayoutsHandler } from '../api/owner/instant-payouts.js';
import {
  EASER_INSTANT_WORDS,
  INSTANT_PAYOUT_CODE,
  REFUSAL_KIND,
  STRIPE_SUPPORT_URL,
  classifyInstantPayoutRefusal,
  loadInstantPayoutAlerts,
  nextCentralMidnight,
} from '../api/_instant-payout.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const INCIDENT_MESSAGE = 'You have exceeded your daily volume limit of $0.00 usd for Instant Payouts across your connected accounts. Please contact us at https://support.stripe.com/contact/email for assistance.';
// Pieces of Stripe's own sentence, which never reach an Easer or the owner.
// (The owner is given Stripe's support link on purpose: it is where they ask.)
const RAW_FRAGMENTS = [/daily volume limit of/i, /across your connected accounts/i, /contact us at/i, /usd for Instant Payouts/i];
const EASER_FORBIDDEN = [...RAW_FRAGMENTS, /support\.stripe\.com/i, /stripe/i, /\bbank (?:declined|refused)/i, /contact (?:us|support)/i, /platform/i];

const TRAVIS = { id: 'e0000000-0000-4000-8000-000000000001', full_name: 'Travis Gibson', stripe_connect_account_id: 'acct_travis', stripe_connect_payouts_enabled: true };
const PHIL = { id: 'e0000000-0000-4000-8000-000000000002', full_name: 'Phil Harris', stripe_connect_account_id: 'acct_phil', stripe_connect_payouts_enabled: true };
const EMPTY = { id: 'e0000000-0000-4000-8000-000000000003', full_name: 'Carlos Cruz', stripe_connect_account_id: 'acct_empty', stripe_connect_payouts_enabled: true };

// ── Stand-ins ───────────────────────────────────────────────────────────────

function fakeDb(profiles) {
  const tables = { profiles: [...profiles], operational_events: [], financial_event_audit: [], activity_logs: [] };
  let seq = 0;
  function from(name) {
    tables[name] ||= [];
    const filters = [];
    let orderBy = null;
    let limitN = null;
    const run = () => {
      let rows = tables[name].filter(r => filters.every(f => f(r)));
      if (orderBy) rows = rows.slice().sort((a, b) => (orderBy.ascending ? 1 : -1) * (a[orderBy.col] > b[orderBy.col] ? 1 : a[orderBy.col] < b[orderBy.col] ? -1 : a._seq - b._seq));
      if (limitN != null) rows = rows.slice(0, limitN);
      return rows;
    };
    const stamp = row => ({ created_at: new Date(Date.UTC(2026, 0, 1) + (++seq) * 1000).toISOString(), _seq: seq, ...row });
    const q = {
      select() { return q; },
      eq(col, value) { filters.push(r => r[col] === value); return q; },
      in(col, values) { filters.push(r => values.includes(r[col])); return q; },
      order(col, { ascending = true } = {}) { orderBy = { col, ascending }; return q; },
      limit(n) { limitN = n; return q; },
      async maybeSingle() { return { data: run()[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve({ data: run(), error: null }).then(resolve, reject); },
      async insert(input) { for (const row of [].concat(input)) tables[name].push(stamp(row)); return { error: null }; },
      async upsert(input, { onConflict } = {}) {
        const keys = String(onConflict || 'id').split(',');
        for (const row of [].concat(input)) {
          const existing = tables[name].find(e => keys.every(k => e[k] === row[k]));
          if (existing) Object.assign(existing, row); else tables[name].push(stamp(row));
        }
        return { error: null };
      },
    };
    return q;
  }
  return { from, tables };
}

function stripeError(message, { code, type = 'invalid_request_error' } = {}) {
  const err = new Error(message);
  err.type = 'StripeInvalidRequestError';
  err.rawType = type;
  if (code) err.code = code;
  err.requestId = 'req_test';
  return err;
}

// One Stripe for every Easer, keyed by connected account.
function fakeStripe(accounts) {
  const calls = { payouts: [], balance: [] };
  let refuseWith = null;
  let onPayout = null;
  return {
    calls,
    refuse(err) { refuseWith = err; },
    accept() { refuseWith = null; },
    duringPayout(fn) { onPayout = fn; },
    client: {
      balance: {
        async retrieve(params, options) {
          calls.balance.push({ params, options });
          return accounts[options.stripeAccount].balance;
        },
      },
      accounts: {
        async listExternalAccounts(accountId) { return { data: accounts[accountId].externals }; },
      },
      payouts: {
        async create(params, options) {
          calls.payouts.push({ params, options });
          if (onPayout) await onPayout();
          if (refuseWith) throw refuseWith;
          return { id: `po_${calls.payouts.length}`, status: 'in_transit', arrival_date: 1766300000 };
        },
      },
    },
  };
}

const balanceOf = (gross, { net = gross, destination = 'ba_1', available = 0 } = {}) => ({
  available: [{ currency: 'usd', amount: available }],
  pending: [{ currency: 'usd', amount: gross }],
  instant_available: gross > 0 || net > 0
    ? [{ currency: 'usd', amount: gross, net_available: destination ? [{ amount: net, destination }] : [] }]
    : [{ currency: 'usd', amount: 0, net_available: [] }],
});
const bank = (id, instant = true) => ({ id, object: 'bank_account', default_for_currency: true, available_payout_methods: instant ? ['standard', 'instant'] : ['standard'] });

function harness({ env = { STRIPE_SECRET_KEY: 'sk_test_x' }, accounts } = {}) {
  const db = fakeDb([TRAVIS, PHIL, EMPTY]);
  const stripe = fakeStripe(accounts || {
    acct_travis: { balance: balanceOf(9621), externals: [bank('ba_1')] },
    acct_phil: { balance: balanceOf(12000, { destination: 'ba_p' }), externals: [bank('ba_p')] },
    acct_empty: { balance: balanceOf(0, { destination: null }), externals: [bank('ba_e')] },
  });
  const emails = [];
  const sentKeys = new Set();
  const state = { now: new Date('2026-12-21T20:00:00Z') };
  const responses = [];
  // The real sendEmail sends once per notificationKey (notification_log); so does this.
  const send = async (message) => {
    emails.push(message);
    if (sentKeys.has(message.meta.notificationKey)) return { ok: true, suppressed: true };
    sentKeys.add(message.meta.notificationKey);
    return { ok: true };
  };
  const handlerFor = (user) => createInstantPayoutHandler({
    authenticate: async () => ({ ok: true, user: { id: user.id } }),
    makeStripe: () => stripe.client,
    getSb: () => db,
    env,
    clock: () => state.now,
    sendOwnerEmail: send,
  });
  async function call(user, body) {
    let status = 200; let json;
    const res = { status(code) { status = code; return res; }, json(payload) { json = payload; return res; }, setHeader() {} };
    const quiet = console.error;
    console.error = () => {};
    try { await handlerFor(user)({ method: 'POST', body, headers: {} }, res); } finally { console.error = quiet; }
    responses.push(JSON.stringify(json));
    return { status, json };
  }
  async function owner(method, body) {
    let status = 200; let json;
    const res = { status(code) { status = code; return res; }, json(payload) { json = payload; return res; }, setHeader() {} };
    await createOwnerInstantPayoutsHandler({ verify: () => true, getSb: () => db, env, clock: () => state.now })({ method, body, headers: {} }, res);
    return { status, json };
  }
  return { db, stripe, emails, sentKeys, state, responses, call, owner, quote: user => call(user, { action: 'quote' }) };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

// ── 1. The incident: plain words, no raw text, the refusal remembered ───────
await check('the incident refusal reaches the Easer as one plain sentence, never Stripe\'s text', async () => {
  const h = harness();
  const quote = await h.quote(TRAVIS);
  assert.equal(quote.status, 200);
  assert.equal(quote.json.instantAvailable, true);
  assert.equal(quote.json.eligible, true);
  // Stripe's own numbers: no platform fee set, so the Easer receives all of it.
  assert.equal(quote.json.feeCents, 0, 'no invented 1.5%');
  assert.equal(quote.json.netCents, 9621, 'You receive $96.21, not $94.77');
  assert.deepEqual(h.stripe.calls.balance[0].params, { expand: ['instant_available.net_available'] }, 'net_available is expanded');
  assert.deepEqual(h.stripe.calls.balance[0].options, { stripeAccount: 'acct_travis' });

  h.stripe.refuse(stripeError(INCIDENT_MESSAGE));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0, acknowledgedNetCents: 9621 });
  assert.equal(paid.status, 402);
  assert.equal(paid.json.error, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
  assert.equal(paid.json.error, 'Instant payout is not available right now. Your earnings still go to your bank on the standard schedule at no charge.');
  assert.equal(paid.json.code, INSTANT_PAYOUT_CODE.UNAVAILABLE, 'a machine code for the apps');
  assert.equal(paid.json.instantAvailable, false);
  for (const fragment of EASER_FORBIDDEN) assert.doesNotMatch(JSON.stringify(paid.json), fragment, `Easer response must not contain ${fragment}`);

  // The payout asked for Stripe's net amount, to the destination Stripe priced.
  const sent = h.stripe.calls.payouts[0].params;
  assert.deepEqual([sent.amount, sent.destination, sent.method, sent.currency], [9621, 'ba_1', 'instant', 'usd']);

  // Remembered: the platform is paused, with no end of its own ($0 limit).
  const paused = h.db.tables.operational_events.filter(r => r.event_type === 'instant_payout_paused');
  assert.equal(paused.length, 1);
  assert.equal(paused[0].reason_detail, 'platform');
  assert.equal(paused[0].reason_code, REFUSAL_KIND.PLATFORM_NOT_ACTIVATED);
  assert.equal(paused[0].payload.until, null, 'a $0 limit never resets on its own');
  assert.ok(paused[0].request_id, 'operational_events.request_id is set');

  // Audited with Stripe's code and words for the record, a plain line for the owner.
  const audit = h.db.tables.financial_event_audit.filter(r => r.event_type === 'easer_instant_payout_refused');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].status, 'refused', 'a known refusal is its own Live Ops alert, not a recorded failure');
  assert.equal(audit[0].metadata.stripeMessage, INCIDENT_MESSAGE, 'Stripe\'s words are kept server-side');
  assert.equal(audit[0].metadata.kind, REFUSAL_KIND.PLATFORM_NOT_ACTIVATED);
  for (const fragment of RAW_FRAGMENTS) assert.doesNotMatch(audit[0].error, fragment, 'the audit line the owner can see is plain');
  assert.match(audit[0].error, /Travis G\./);
});

await check('the incident tells the owner once a day, in plain words, with the one action', async () => {
  const h = harness();
  h.stripe.refuse(stripeError(INCIDENT_MESSAGE));
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(h.emails.length, 1);
  const email = h.emails[0];
  assert.equal(email.meta.recipientType, 'owner');
  assert.equal(email.meta.notificationType, 'instant_payout_paused_owner');
  assert.equal(email.meta.notificationKey, 'instant-payout-paused:2026-12-21', 'one key per Central day');
  assert.match(email.html, /Travis G\./, 'first name and last initial');
  assert.doesNotMatch(email.html, /Gibson/);
  assert.match(email.html, /\$96\.21/, 'the amount');
  assert.match(email.html, /activate a daily Instant Payouts volume limit/, 'the one action');
  assert.ok(email.html.includes(STRIPE_SUPPORT_URL), 'where to ask');
  assert.doesNotMatch(email.html, /daily volume limit of \$0\.00 usd/i, 'never Stripe\'s raw text');
  assert.doesNotMatch(email.html, /across your connected accounts/i);

  // The owner turns it back on, Stripe refuses again the same day: no second email goes out.
  assert.equal((await h.owner('POST', { action: 'resume' })).status, 200);
  h.state.now = new Date('2026-12-21T20:05:00Z');
  await h.call(PHIL, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(h.emails.length, 2, 'a second refusal asks to send');
  assert.equal(h.emails[1].meta.notificationKey, h.emails[0].meta.notificationKey, 'with the same key, so notification_log suppresses it');
  assert.equal(h.sentKeys.size, 1, 'one email reached the owner that day');
  assert.equal((await h.quote(TRAVIS)).json.instantAvailable, false, 'Turn back on before Stripe acts: the next refusal withdraws the offer again');

  // Next Central day: a new key.
  h.state.now = new Date('2026-12-22T15:00:00Z');
  await h.owner('POST', { action: 'resume' });
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(h.sentKeys.size, 2);
});

// ── 2. Nobody is offered what Stripe will refuse ────────────────────────────
await check('after a platform refusal every Easer is shown the reason instead of the offer, and nobody can tap into Stripe', async () => {
  const h = harness();
  h.stripe.refuse(stripeError(INCIDENT_MESSAGE));
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });

  for (const user of [TRAVIS, PHIL]) {
    const q = await h.quote(user);
    assert.equal(q.json.instantAvailable, false, `${user.full_name}: no offer`);
    assert.equal(q.json.code, INSTANT_PAYOUT_CODE.UNAVAILABLE);
    assert.equal(q.json.reason, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
    assert.equal(q.json.showReason, true, 'an Easer with money waiting sees why the button is gone');
  }
  const none = await h.quote(EMPTY);
  assert.equal(none.json.instantAvailable, false);
  assert.equal(none.json.showReason, false, 'an Easer with nothing to send sees nothing');

  const before = h.stripe.calls.payouts.length;
  const stale = await h.call(PHIL, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(stale.status, 409, 'an old screen is refused here');
  assert.equal(stale.json.error, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
  assert.equal(h.stripe.calls.payouts.length, before, 'Stripe is not asked again');

  // Midnight passes: a $0 limit does not reset on its own.
  h.state.now = new Date('2026-12-23T07:00:00Z');
  assert.equal((await h.quote(PHIL)).json.instantAvailable, false, 'still off the next day');
});

await check('Live Ops shows one plain alert with Turn back on, and Turn back on restores the offer', async () => {
  const h = harness();
  h.stripe.refuse(stripeError(INCIDENT_MESSAGE));
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });

  const live = await loadInstantPayoutAlerts(h.db, { now: h.state.now });
  assert.equal(live.ok, true);
  assert.equal(live.alerts.length, 1);
  const [alert] = live.alerts;
  assert.equal(alert.type, 'instant_payouts_paused');
  assert.equal(alert.action, 'resume_instant_payouts');
  assert.match(alert.message, /Stripe refused Travis G\.'s instant payout of \$96\.21\./);
  assert.match(alert.message, /instant payout is off for every Easer/);
  assert.match(alert.message, /then press Turn back on/);
  for (const fragment of [/daily volume limit of/i, /across your connected accounts/i, /contact us at/i]) assert.doesNotMatch(alert.message, fragment);

  const status = await h.owner('GET');
  assert.equal(status.json.pauses.length, 1);
  assert.equal(status.json.pauses[0].scope, 'every Easer');

  const resumed = await h.owner('POST', { action: 'resume' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.success, true);
  assert.equal((await h.owner('GET')).json.pauses.length, 0);
  assert.equal((await loadInstantPayoutAlerts(h.db, { now: h.state.now })).alerts.length, 0, 'the alert clears');
  const back = await h.quote(PHIL);
  assert.equal(back.json.instantAvailable, true, 'offered again');
  assert.equal(h.db.tables.activity_logs.filter(r => r.event_type === 'instant_payouts_resumed').length, 1, 'who turned it back on is on record');
});

await check('a daily limit Stripe reached ends at midnight Central on its own', async () => {
  const h = harness();
  h.stripe.refuse(stripeError('You have exceeded your daily volume limit of $500.00 usd for Instant Payouts across your connected accounts.', { code: 'instant_payouts_limit_exceeded' }));
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  const paused = h.db.tables.operational_events.find(r => r.event_type === 'instant_payout_paused');
  assert.equal(paused.reason_code, REFUSAL_KIND.PLATFORM_DAILY_LIMIT);
  assert.equal(paused.payload.until, '2026-12-22T06:00:00.000Z', 'midnight Central (CST)');
  h.state.now = new Date('2026-12-22T05:59:00Z');
  assert.equal((await h.quote(PHIL)).json.instantAvailable, false, '11:59 PM Central: still off');
  h.state.now = new Date('2026-12-22T06:00:00Z');
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true, 'midnight Central: offered again');
  const alerts = await loadInstantPayoutAlerts(h.db, { now: new Date('2026-12-21T21:00:00Z') });
  assert.match(alerts.alerts[0].message, /until midnight Central/);
});

await check('a payout Stripe accepts lifts a pause recorded while it was in flight', async () => {
  const h = harness();
  // Another Easer's refusal lands while Travis's payout is being sent.
  h.stripe.duringPayout(async () => {
    await h.db.from('operational_events').upsert({
      request_id: 'race', event_type: 'instant_payout_paused', route: '/x', method: 'POST', actor_role: 'easer',
      reason_code: REFUSAL_KIND.PLATFORM_NOT_ACTIVATED, reason_detail: 'platform',
      payload: { kind: REFUSAL_KIND.PLATFORM_NOT_ACTIVATED, until: null, lastRefusedAt: h.state.now.toISOString(), amountCents: 100 },
    }, { onConflict: 'request_id,event_type' });
  });
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0, acknowledgedNetCents: 9621 });
  assert.equal(paid.status, 200);
  assert.equal(paid.json.message, '$96.21 is on its way to your bank. It usually arrives within 30 minutes.');
  const resumes = h.db.tables.operational_events.filter(r => r.event_type === 'instant_payout_resumed');
  assert.deepEqual(resumes.map(r => r.reason_detail).sort(), ['easer:' + TRAVIS.id, 'platform']);
  assert.equal(resumes[0].reason_code, 'payout_succeeded');
  h.stripe.duringPayout(null);
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true, 'a payout that worked proves the limit is not $0');
});

await check('a success with nothing paused writes nothing', async () => {
  const h = harness();
  assert.equal((await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 })).status, 200);
  assert.equal(h.db.tables.operational_events.length, 0);
  assert.equal(h.db.tables.financial_event_audit.filter(r => r.event_type === 'easer_instant_payout').length, 1);
});

// ── 3. Account-level refusals stay with that Easer ──────────────────────────
await check('a card Stripe will not pay to is that Easer\'s to fix, and only for that card', async () => {
  const h = harness();
  h.stripe.refuse(stripeError("The card provided as an external account isn't supported for payouts. Provide a non-prepaid debit card instead.", { code: 'invalid_card_type' }));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.json.error, 'Instant payout cannot go to this card. Add a debit card that is not prepaid in your payout settings.');
  assert.equal(paid.json.code, INSTANT_PAYOUT_CODE.CARD_NOT_SUPPORTED);
  assert.equal(h.emails.length, 0, 'not the owner\'s to fix');
  const q = await h.quote(TRAVIS);
  assert.equal(q.json.instantAvailable, false);
  assert.equal(q.json.reason, paid.json.error, 'the card says the same thing, once');
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true, 'other Easers are unaffected');
  // Travis adds a different card: offered again.
  h.stripe.client.accounts.listExternalAccounts = async id => ({ data: id === 'acct_travis' ? [bank('ba_new')] : [bank('ba_p')] });
  h.stripe.client.balance.retrieve = async (params, options) => (options.stripeAccount === 'acct_travis' ? balanceOf(9621, { destination: 'ba_new' }) : balanceOf(12000, { destination: 'ba_p' }));
  assert.equal((await h.quote(TRAVIS)).json.instantAvailable, true);
});

await check('instant payouts not turned on for one account: that Easer waits, the owner is told', async () => {
  const h = harness();
  h.stripe.refuse(stripeError("This connected account isn't eligible for Instant Payouts. Ask the platform to enable Instant Payouts.", { code: 'instant_payouts_config_disabled' }));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.json.error, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
  assert.doesNotMatch(paid.json.error, /platform|ask/i);
  assert.equal(h.emails.length, 1);
  assert.match(h.emails[0].html, /Instant Payouts are not turned on for Travis G\.'s payout account/);
  assert.equal((await h.quote(TRAVIS)).json.instantAvailable, false);
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true);
});

await check('payouts Stripe turned off on one account: no promise of the standard schedule, and the owner sees it', async () => {
  const h = harness();
  h.stripe.refuse(stripeError('Payouts have been disabled on the connected account.', { code: 'payouts_not_allowed' }));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.json.code, INSTANT_PAYOUT_CODE.ACCOUNT_PAYOUTS_OFF);
  assert.equal(paid.json.error, 'Instant payout is not available right now.');
  assert.doesNotMatch(paid.json.error, /standard schedule/, 'standard payouts are stopped too: never promised');
  assert.equal(h.emails.length, 0);
  const audit = h.db.tables.financial_event_audit.find(r => r.event_type === 'easer_instant_payout_refused');
  assert.equal(audit.status, 'failed', 'in Live Ops recorded failures: our record said payouts were on');
  assert.match(audit.error, /standard payouts to Travis G\. are stopped too/);
  assert.doesNotMatch(audit.error, /Payouts have been disabled on the connected account/);
  assert.equal((await h.quote(TRAVIS)).json.instantAvailable, false);
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true, 'one account, one Easer');
});

await check('a changed balance asks the Easer to check the new amount, and pauses nothing', async () => {
  const h = harness();
  h.stripe.refuse(stripeError('Insufficient funds in Stripe account.', { code: 'balance_insufficient' }));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.status, 409);
  assert.equal(paid.json.code, 'QUOTE_STALE', 'the web page reloads its quote on this code');
  assert.equal(paid.json.error, 'Your available amount changed. Check the new amount and try again.');
  assert.equal(h.db.tables.operational_events.length, 0);
  h.stripe.accept();
  assert.equal((await h.quote(TRAVIS)).json.instantAvailable, true);
});

await check('a refusal we do not recognise: plain words, recorded as a failure for the owner, Stripe\'s words kept server-side', async () => {
  const h = harness();
  h.stripe.refuse(stripeError('Something new Stripe says.', { code: 'brand_new_code' }));
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.json.error, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
  const audit = h.db.tables.financial_event_audit.find(r => r.event_type === 'easer_instant_payout_refused');
  assert.equal(audit.status, 'failed', 'shown in Live Ops recorded failures');
  assert.equal(audit.metadata.stripeCode, 'brand_new_code');
  assert.equal(audit.metadata.stripeMessage, 'Something new Stripe says.', 'Stripe\'s words kept for the record');
  assert.doesNotMatch(audit.error, /Something new Stripe says/);
  assert.match(audit.error, /does not recognise\. Travis G\. was told instant payout is not available right now\. Instant payout is off for Travis G\. until midnight Central\./);
  assert.equal((await h.quote(PHIL)).json.instantAvailable, true, 'one unknown refusal never stops everyone');
  // Stripe unreachable: nothing is remembered, the next tap may work.
  const h2 = harness();
  h2.stripe.refuse(stripeError('Connection reset', { type: 'api_error' }));
  await h2.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(h2.db.tables.operational_events.length, 0);
  h2.stripe.accept();
  assert.equal((await h2.quote(TRAVIS)).json.instantAvailable, true);
});

// ── 4. Fee and amount from Stripe ───────────────────────────────────────────
await check('a fee the platform sets in Stripe is shown from net_available and the payout asks for the net amount', async () => {
  const h = harness({ accounts: {
    acct_travis: { balance: balanceOf(10000, { net: 9850 }), externals: [bank('ba_1')] },
    acct_phil: { balance: balanceOf(0, { destination: null }), externals: [bank('ba_p')] },
    acct_empty: { balance: balanceOf(0, { destination: null }), externals: [bank('ba_e')] },
  } });
  const q = await h.quote(TRAVIS);
  assert.deepEqual([q.json.grossCents, q.json.feeCents, q.json.netCents, q.json.feePct], [10000, 150, 9850, 1.5]);
  // A posted fee or amount never decides money.
  const wrongFee = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(wrongFee.json.code, 'QUOTE_STALE');
  const wrongNet = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 150, acknowledgedNetCents: 10000 });
  assert.equal(wrongNet.json.code, 'QUOTE_STALE');
  assert.equal(h.stripe.calls.payouts.length, 0, 'Stripe is never asked on a stale quote');
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 150, acknowledgedNetCents: 9850 });
  assert.equal(paid.status, 200);
  assert.equal(h.stripe.calls.payouts[0].params.amount, 9850, 'Stripe: request net_available, never the gross, when a fee is set');
  assert.equal(paid.json.message, '$98.50 is on its way to your bank. It usually arrives within 30 minutes.');
});

await check('an installed app that sends only the fee still pays exactly what Stripe priced', async () => {
  const h = harness();
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.status, 200);
  assert.equal(h.stripe.calls.payouts[0].params.amount, 9621);
});

await check('a bank Stripe cannot pay instantly: no offer, and no request to add a card while instant payout is unproven', async () => {
  const h = harness({ accounts: {
    acct_travis: { balance: balanceOf(9621, { destination: null }), externals: [bank('ba_1', false)] },
    acct_phil: { balance: balanceOf(0, { destination: null }), externals: [bank('ba_p', false)] },
    acct_empty: { balance: balanceOf(0, { destination: null }), externals: [bank('ba_e', true)] },
  } });
  const q = await h.quote(TRAVIS);
  assert.equal(q.json.instantAvailable, false);
  assert.equal(q.json.code, INSTANT_PAYOUT_CODE.NEEDS_DEBIT_CARD);
  assert.equal(q.json.reason, 'To get paid instantly, add a debit card in your payout settings.', 'the reason a payout action would get');
  assert.equal(q.json.showReason, false, 'not on the card: adding a card cannot help while Stripe refuses every instant payout');
  assert.equal((await h.quote(PHIL)).json.showReason, false);
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.status, 409);
  assert.equal(h.stripe.calls.payouts.length, 0, 'Stripe is not asked');
  // An instant-capable bank with nothing in it is not told its bank is the problem (Article 16).
  const empty = await h.quote(EMPTY);
  assert.equal(empty.json.code, INSTANT_PAYOUT_CODE.NOTHING_AVAILABLE);
  assert.doesNotMatch(empty.json.reason, /bank|card/i);
});

// ── 5. The switch ───────────────────────────────────────────────────────────
await check('INSTANT_PAYOUTS_ENABLED=false withdraws the offer with the same plain words and never reaches Stripe', async () => {
  const h = harness({ env: { STRIPE_SECRET_KEY: 'sk_test_x', INSTANT_PAYOUTS_ENABLED: 'false' } });
  const q = await h.quote(TRAVIS);
  assert.equal(q.json.instantAvailable, false);
  assert.equal(q.json.reason, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE]);
  assert.equal(q.json.showReason, true);
  const paid = await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  assert.equal(paid.status, 409);
  assert.equal(h.stripe.calls.payouts.length, 0);
  const resumed = await h.owner('POST', { action: 'resume' });
  assert.match(resumed.json.message, /INSTANT_PAYOUTS_ENABLED is set to false/, 'the owner is told why it stays off');
  // Default (unset) is on.
  assert.equal((await harness().quote(TRAVIS)).json.instantAvailable, true);
});

// ── 6. Classification and time ──────────────────────────────────────────────
await check('refusals are read by Stripe\'s documented codes', async () => {
  const kind = (message, opts) => classifyInstantPayoutRefusal(stripeError(message, opts)).kind;
  assert.equal(kind(INCIDENT_MESSAGE), REFUSAL_KIND.PLATFORM_NOT_ACTIVATED, 'the incident, whatever code it carried');
  assert.equal(kind(INCIDENT_MESSAGE, { code: 'instant_payouts_limit_exceeded' }), REFUSAL_KIND.PLATFORM_NOT_ACTIVATED);
  assert.equal(kind("You've reached your daily processing limits for Instant Payouts.", { code: 'instant_payouts_limit_exceeded' }), REFUSAL_KIND.PLATFORM_DAILY_LIMIT);
  // Only a zero limit is "not activated": $0.50 or $500.00 is a real limit that resets.
  assert.equal(kind('You have exceeded your daily volume limit of $0.50 usd for Instant Payouts across your connected accounts.'), REFUSAL_KIND.PLATFORM_DAILY_LIMIT);
  assert.equal(kind('You have exceeded your daily volume limit of $500.00 usd for Instant Payouts across your connected accounts.'), REFUSAL_KIND.PLATFORM_DAILY_LIMIT);
  assert.equal(kind('You have exceeded your daily volume limit of $0 usd for Instant Payouts across your connected accounts.'), REFUSAL_KIND.PLATFORM_NOT_ACTIVATED);
  assert.equal(kind('x', { code: 'instant_payouts_config_disabled' }), REFUSAL_KIND.ACCOUNT_NOT_ENABLED);
  assert.equal(kind('x', { code: 'payouts_not_allowed' }), REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF);
  assert.equal(kind('x', { code: 'payouts_limit_exceeded' }), REFUSAL_KIND.ACCOUNT_DAILY_LIMIT);
  assert.equal(kind('x', { code: 'instant_payouts_unsupported' }), REFUSAL_KIND.DESTINATION_UNSUPPORTED);
  assert.equal(kind('x', { code: 'invalid_card_type' }), REFUSAL_KIND.CARD_NOT_SUPPORTED);
  for (const code of ['balance_insufficient', 'amount_too_large', 'amount_too_small']) assert.equal(kind('x', { code }), REFUSAL_KIND.AMOUNT_CHANGED);
  // Not on Stripe's error-codes page: the generic case.
  assert.equal(kind('x', { code: 'instant_payouts_currency_disabled' }), REFUSAL_KIND.UNKNOWN_REQUEST);
  assert.equal(kind('x', { type: 'api_error' }), REFUSAL_KIND.UNKNOWN);
  assert.equal(classifyInstantPayoutRefusal(stripeError('x', { code: 'payouts_limit_exceeded' })).easerMessage, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.NOT_TODAY]);
  for (const code of Object.values(INSTANT_PAYOUT_CODE)) {
    for (const fragment of EASER_FORBIDDEN) assert.doesNotMatch(EASER_INSTANT_WORDS[code], fragment, `${code}: ${fragment}`);
    assert.doesNotMatch(EASER_INSTANT_WORDS[code], /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');
  }
});

await check('midnight Central is found on ordinary and clock-change days', async () => {
  assert.equal(nextCentralMidnight(new Date('2026-12-21T20:00:00Z')).toISOString(), '2026-12-22T06:00:00.000Z');
  assert.equal(nextCentralMidnight(new Date('2026-12-22T05:59:59Z')).toISOString(), '2026-12-22T06:00:00.000Z');
  assert.equal(nextCentralMidnight(new Date('2026-07-01T12:00:00Z')).toISOString(), '2026-07-02T05:00:00.000Z', 'CDT');
  assert.equal(nextCentralMidnight(new Date('2026-03-07T20:00:00Z')).toISOString(), '2026-03-08T06:00:00.000Z', 'spring forward: midnight is still CST');
  assert.equal(nextCentralMidnight(new Date('2026-10-31T20:00:00Z')).toISOString(), '2026-11-01T05:00:00.000Z', 'fall back: midnight is still CDT');
});

// ── 7. Raw text never reached an Easer in any response above ───────────────
await check('no Easer response in this run carried Stripe\'s words', async () => {
  const h = harness();
  h.stripe.refuse(stripeError(INCIDENT_MESSAGE));
  await h.call(TRAVIS, { action: 'payout', acknowledgedFeeCents: 0 });
  await h.quote(TRAVIS);
  await h.call(PHIL, { action: 'payout', acknowledgedFeeCents: 0 });
  for (const body of h.responses) for (const fragment of EASER_FORBIDDEN) assert.doesNotMatch(body, fragment);
});

// ── 8. Every reader shows the server's reason and offers no button it refuses ──
await check('the web page, the iPhone app and Live Ops render the server\'s verdict', async () => {
  const page = read('assembler/payouts.html');
  assert.match(page, /if \(d\.showReason && d\.reason\) \{ showInstantReason\(d\.reason\); return true; \}/, 'web: the reason in place of the button');
  assert.match(page, /acknowledgedNetCents: instantQuote\.netCents/, 'web: confirms the amount it showed');
  assert.doesNotMatch(page, /Stripe charges|The fee is charged by Stripe|Instant fee \(/, 'web: no invented fee words');
  assert.match(page, /var shownOnCard = await loadInstantPayout\(\);/, 'web: a refusal reloads the card');
  const models = read('mobile/ios/App/App/EaserModels.swift');
  assert.match(models, /reason = !available && \(c\.bool\("showReason"\) \?\? false\) \? c\.string\("reason"\) : nil/);
  const views = read('mobile/ios/App/App/EaserAccountViews.swift');
  assert.match(views, /\} else if let reason = store\.instantQuote\?\.reason \{/, 'app: the reason in place of the button');
  assert.doesNotMatch(views, /Instant fee \(\\\(/, 'app: no percentage of our own');
  const store = read('mobile/ios/App/App/EaserStore.swift');
  assert.match(store, /"acknowledgedNetCents": Int\(quote\.netCents\.rounded\(\)\)/);
  assert.match(store, /if let refusal, instantQuote\?\.reason != refusal \{/, 'app: said once');
  const liveOps = read('api/owner/live-ops.js');
  assert.match(liveOps, /loadInstantPayoutAlerts\(sb, \{ now \}\)/);
  const dash = read('owner/index.html');
  assert.match(dash, /resume_instant_payouts:'Turn back on'/);
  assert.match(dash, /fetch\('\/api\/owner\/instant-payouts', \{/);
  const es = JSON.parse(read('mobile/ios/Localization/es.json')).strings;
  for (const key of ['Instant fee', 'No fee. Usually arrives within 30 minutes.', 'Usually arrives within 30 minutes. Standard payouts are free.']) assert.ok(es[key], `Spanish for "${key}"`);
});

console.log(`\nInstant payout platform-limit tests passed (${passed}).`);

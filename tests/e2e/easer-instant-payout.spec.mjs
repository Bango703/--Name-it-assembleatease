// Get paid now on the Easer's Payouts page (owner screenshot, 2026-12-21).
// The card offered "Instant fee (1.5%) -$1.44, You receive $94.77" and the tap
// showed Stripe's own refusal: "You have exceeded your daily volume limit of
// $0.00 usd for Instant Payouts across your connected accounts. Please contact
// us at https://support.stripe.com/contact/email for assistance."
// On a phone, in a real browser:
//   - with no fee set in Stripe the card shows one line, the full amount;
//   - a refusal is said once, in our words, and the button is gone;
//   - the refusal is remembered: opening the page again offers nothing to tap;
//   - a fee the platform sets in Stripe is shown as Stripe's own numbers.
// /api/assembler/instant-payout is answered by the real endpoint
// (createInstantPayoutHandler) with a stand-in Stripe and database, so this
// tests what the server sends. Sign-in is a local stand-in for Supabase.
import { test, expect, devices } from '@playwright/test';
import { createInstantPayoutHandler } from '../../api/assembler/instant-payout.js';
import { EASER_INSTANT_WORDS, INSTANT_PAYOUT_CODE } from '../../api/_instant-payout.js';

const { defaultBrowserType, ...iphone } = devices['iPhone 13'];
test.use(iphone);
const EASER_ID = 'e0000000-0000-4000-8000-000000000001';
const INCIDENT = 'You have exceeded your daily volume limit of $0.00 usd for Instant Payouts across your connected accounts. Please contact us at https://support.stripe.com/contact/email for assistance.';
const UNAVAILABLE = EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE];

const SUPABASE_STUB = `
window.supabase = { createClient: function () {
  var session = { access_token: 'e2e-token', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: '${EASER_ID}' } };
  var profile = { id: '${EASER_ID}', role: 'assembler', full_name: 'Travis Example', status: 'active', tier: 'starter', identity_verified: true };
  function query() { var q = { select: function () { return q; }, eq: function () { return q; }, single: async function () { return { data: profile, error: null }; }, maybeSingle: async function () { return { data: profile, error: null }; } }; return q; }
  return {
    auth: {
      getSession: async function () { return { data: { session: session }, error: null }; },
      refreshSession: async function () { return { data: { session: session }, error: null }; },
      onAuthStateChange: function () { return { data: { subscription: { unsubscribe: function () {} } } }; },
      signOut: async function () { return { error: null }; },
    },
    from: function () { return query(); },
  };
} };`;

// The tables the endpoint reads and writes, kept in memory.
function memoryDb() {
  const tables = {
    profiles: [{ id: EASER_ID, full_name: 'Travis Example', stripe_connect_account_id: 'acct_e2e', stripe_connect_payouts_enabled: true }],
    operational_events: [], financial_event_audit: [], activity_logs: [],
  };
  let seq = 0;
  return {
    tables,
    from(name) {
      tables[name] ||= [];
      const filters = [];
      let limitN = null;
      const rows = () => tables[name].filter(r => filters.every(f => f(r))).slice(0, limitN ?? undefined);
      const q = {
        select() { return q; },
        eq(col, value) { filters.push(r => r[col] === value); return q; },
        in(col, values) { filters.push(r => values.includes(r[col])); return q; },
        order() { return q; },
        limit(n) { limitN = n; return q; },
        async maybeSingle() { return { data: rows()[0] || null, error: null }; },
        then(resolve, reject) { return Promise.resolve({ data: rows(), error: null }).then(resolve, reject); },
        async insert(input) { for (const row of [].concat(input)) tables[name].push({ created_at: new Date(Date.UTC(2026, 11, 21, 20, 0, ++seq)).toISOString(), ...row }); return { error: null }; },
        async upsert(input, { onConflict = 'id' } = {}) {
          const keys = onConflict.split(',');
          for (const row of [].concat(input)) {
            const found = tables[name].find(e => keys.every(k => e[k] === row[k]));
            if (found) Object.assign(found, row); else tables[name].push({ created_at: new Date(Date.UTC(2026, 11, 21, 20, 0, ++seq)).toISOString(), ...row });
          }
          return { error: null };
        },
      };
      return q;
    },
  };
}

function server({ grossCents, netCents, refuse = false }) {
  const db = memoryDb();
  const payouts = [];
  const stripe = {
    balance: {
      async retrieve() {
        return {
          available: [{ currency: 'usd', amount: 0 }],
          instant_available: [{ currency: 'usd', amount: grossCents, net_available: [{ amount: netCents, destination: 'ba_e2e' }] }],
        };
      },
    },
    accounts: { async listExternalAccounts() { return { data: [{ id: 'ba_e2e', default_for_currency: true, available_payout_methods: ['standard', 'instant'] }] }; } },
    payouts: {
      async create(params) {
        payouts.push(params);
        if (refuse) {
          const err = new Error(INCIDENT);
          err.type = 'StripeInvalidRequestError';
          err.rawType = 'invalid_request_error';
          throw err;
        }
        return { id: 'po_e2e', status: 'in_transit', arrival_date: 1766350000 };
      },
    },
  };
  const handler = createInstantPayoutHandler({
    authenticate: async () => ({ ok: true, user: { id: EASER_ID } }),
    makeStripe: () => stripe,
    getSb: () => db,
    env: { STRIPE_SECRET_KEY: 'sk_test_e2e' },
    clock: () => new Date('2026-12-21T20:00:00Z'),
    sendOwnerEmail: async () => ({ ok: true }),
  });
  async function answer(body) {
    let status = 200;
    let json = null;
    const res = { status(code) { status = code; return res; }, json(payload) { json = payload; return res; }, setHeader() {} };
    const quiet = console.error;
    console.error = () => {};
    try { await handler({ method: 'POST', body, headers: {} }, res); } finally { console.error = quiet; }
    return { status, json };
  }
  return { answer, payouts, db };
}

async function openPayouts(page, srv) {
  await page.addInitScript(SUPABASE_STUB);
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/assembler/instant-payout') {
      const { status, json } = await srv.answer(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) });
    }
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });
  await page.goto('/assembler/payouts.html');
}

test('the incident: the full amount with no fee line, then one plain refusal and no button', async ({ page }) => {
  const srv = server({ grossCents: 9621, netCents: 9621, refuse: true });
  await openPayouts(page, srv);
  const card = page.locator('#instant-card');
  await expect(card).toBeVisible();
  await expect(page.locator('#instant-net')).toHaveText('$96.21');
  await expect(page.locator('#instant-fee-row')).toBeHidden();
  await expect(page.locator('#instant-gross-row')).toBeHidden();
  await expect(card).not.toContainText('1.5%');
  await expect(card).not.toContainText('$94.77');

  page.once('dialog', dialog => {
    expect(dialog.message()).toBe('Send $96.21 to your bank now?');
    dialog.accept();
  });
  await page.locator('#instant-btn').click();

  await expect(page.locator('#instant-copy')).toHaveText(UNAVAILABLE);
  await expect(page.locator('#instant-btn')).toBeHidden();
  // Said once: the card states it, so no banner repeats it.
  await expect(page.locator('#page-alert')).not.toContainText(UNAVAILABLE);
  for (const raw of ['daily volume limit', 'connected accounts', 'support.stripe.com', 'contact us']) {
    await expect(page.locator('body')).not.toContainText(raw);
  }
  // The payout setup section names Stripe; the instant card never does.
  await expect(card).not.toContainText('Stripe');
  expect(srv.payouts).toHaveLength(1);
  expect(srv.payouts[0]).toMatchObject({ amount: 9621, destination: 'ba_e2e', method: 'instant' });

  // Opened again: the refusal is remembered, so there is nothing to tap.
  await page.reload();
  await expect(page.locator('#instant-copy')).toHaveText(UNAVAILABLE);
  await expect(page.locator('#instant-btn')).toBeHidden();
  expect(srv.payouts).toHaveLength(1);
});

test("a fee the platform sets in Stripe is shown as Stripe's own numbers", async ({ page }) => {
  const srv = server({ grossCents: 10000, netCents: 9850 });
  await openPayouts(page, srv);
  await expect(page.locator('#instant-card')).toBeVisible();
  await expect(page.locator('#instant-gross')).toHaveText('$100.00');
  await expect(page.locator('#instant-fee')).toHaveText('−$1.50');
  await expect(page.locator('#instant-net')).toHaveText('$98.50');
  await expect(page.locator('#instant-free-note')).toHaveText('Standard payouts are free.');

  page.once('dialog', dialog => {
    expect(dialog.message()).toBe('Send $98.50 to your bank now?\n\nA $1.50 instant fee applies.');
    dialog.accept();
  });
  await page.locator('#instant-btn').click();
  await expect(page.locator('#page-alert')).toContainText('$98.50 is on its way to your bank. It usually arrives within 30 minutes.');
  expect(srv.payouts[0]).toMatchObject({ amount: 9850, destination: 'ba_e2e' });
});

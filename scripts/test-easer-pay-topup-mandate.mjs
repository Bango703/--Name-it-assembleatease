#!/usr/bin/env node
// The bank automatic Easer-pay top-ups pull from, and the owner's OK for it
// (api/_topup-bank-mandate.js, api/_easer-pay-in-stripe.js allowBankPulls,
// migration 146).
//
// Why. 2026-12-21, AAE-JMVJPSQXFJ: the owner verified the bank and pressed Try
// again now; Stripe refused the top-up for Luis's $352.37: "BankAccount ba_...
// must have an active mandate ... passing mandate_data to SetupIntents". Live
// Ops showed that raw text and promised "We ask Stripe again at 9:30 AM CT on
// Dec 22", a retry that could not succeed. Every block below locks one rule:
//   M1  without the owner's OK nothing is asked: no row, no Stripe call, and
//       the owner reads one sentence and one button (no time promised)
//   M2  Allow bank pulls: the SetupIntent Stripe's guide describes, the OK
//       recorded, and the waiting payouts asked for at once, with the bank named
//   M3  Stripe sends small deposits: Enter deposits; a mismatch keeps waiting
//   M4  US bank account off in Stripe: the one setting, in plain words
//   M5  no answer, or a refusal we do not know: nothing invented, the key
//       stable until Stripe answers
//   M6  refusals: the four reasons only the owner fixes stop the clock;
//       anything else stays on it; the OK clears them
//   M7  a key that reached Stripe never changes what it sends
//   M8  before migration 146: read from Stripe, still works, says so
//   M9  the OK is withdrawn (a top-up refused with it): nothing more is asked
//   M10 Stripe's text, ids and links never reach the owner
//   M11 only the owner's press creates the OK: never a cron, never a deploy
//   M12 the route and the page
// Review findings on the build (2026-12-21), one block each, every one shown
// to fail on the code it was found in:
//   R1  Allow bank pulls never pulls from the bank while the floor is not active
//   R2  a Stripe read that failed is never "no OK", "no bank" or "confirming"
//       (with F5 and F6): unchecked, nothing created, the step is press again
//   R3  the press never pulls again for a payout whose bank returned a pull
//       (with F3): every planner skip names its booking; Try again now is named
//   R4  with bank pulls allowed no screen names Allow bank pulls (with F2)
//   R5  the consent record's address is a keyed hash that cannot be read back
//   F1  a folded payout keeps its bank return alert and its own next button
//   F4  a refused OK shows Stripe's showable words and the step that changes it
//   F7  a press Stripe is still confirming promises nothing
//   F8  a bank state that could not be read never says it holds a payout
// 2026-12-21, the 20:30 run: the bank was read before the coverage, so a
// payout the owner's Add funds already covered was logged as waiting on bank
// pulls. One block each:
//   BG1 covered by money on its way, no bank OK: covered, the run ok, Live
//       Ops names nothing, every screen says what covers it and when
//   BG2 the same, still short: waits on bank pulls, and every screen says so
//   BG3 Approve with no bank OK: covered says covered, short says the step
//   BG4 a refusal only the owner fixes never names a covered payout
//   BG5 Stripe unread: fail closed, and no screen says the bank holds it
// Review of that fix (2026-12-21): the balance is now read with no bank OK
// too, and a read that failed reached the owner as Stripe's own text. One block:
//   BG6 Stripe's balance unread: nothing asked, no payout covered or held by
//       the bank, the owner reads our words, the cron and the press name it
// Every block runs; the file fails if any did, naming them.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import * as pay from '../api/_easer-pay-in-stripe.js';
import * as bank from '../api/_topup-bank-mandate.js';
import { resumeTiming } from '../api/_payout-pause.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = p => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.now();
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
const sec = ms => Math.floor(ms / 1000);
// The keys the consent record's address hash may use (api/_legal-consent.js
// consentHashSecret), in its order.
const CONSENT_SECRET_KEYS = ['LEGAL_CONSENT_HASH_SECRET', 'GUEST_ACCESS_TOKEN_SECRET', 'OWNER_SESSION_SECRET', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY'];
for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'EASER_PAY_AUTO_TOPUP_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_AFTER_HOURS', 'EASER_PAY_TOPUP_RETRY_HOURS', 'STRIPE_CONNECT_ENABLED', ...CONSENT_SECRET_KEYS]) delete process.env[k];
// The owner's rulings: automatic top-ups on, the floor on, Connect live.
process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
process.env.HELD_PAY_FLOOR_ENABLED = 'true';
process.env.STRIPE_CONNECT_ENABLED = 'true';
// The fixtures replay Dec 19 (Luis owed $352.37 with a $20 cushion: $372.37 kept), so pin that cushion.
process.env.HELD_PAY_FLOOR_BASE_CENTS = '2000';
// Production always has one of the consent keys (STRIPE_SECRET_KEY at least).
const CONSENT_SECRET = 'test-consent-secret';
process.env.LEGAL_CONSENT_HASH_SECRET = CONSENT_SECRET;

// Production's two refusals for AAE-JMVJPSQXFJ, verbatim.
const BA = 'ba_1ThYOJFofFuw3QLK6rlSuR7M';
const UNVERIFIED = 'Your default usd bank account has not been verified. Please follow https://stripe.com/docs/connect/top-ups to verify your bank account before retrying.';
const MANDATE = `BankAccount ${BA} must have an active mandate to be valid. Please associate a mandate with this BankAccount by passing mandate_data to SetupIntents. See https://docs.stripe.com/payments/ach-direct-debit/set-up-payment for more details.`;
const RETRYABLE = 'Top-ups are temporarily unavailable for this account.';
const refusal = (message, extra = {}) => Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode: 400, ...extra });

// Every sentence an owner screen or toast received in this file (M10).
const ownerSaid = [];
const said = (...texts) => { for (const t of texts) if (t) ownerSaid.push(String(t)); return texts[0]; };

const IN_FLIGHT = ['requested', 'needs_owner_ok', 'pending'];
const UNIQUE = { easer_pay_funding: [['idempotency_key'], ['stripe_topup_id'], ['booking_id', 'seq'], { cols: ['booking_id'], where: r => IN_FLIGHT.includes(r.status) }] };

let n = 0;
function waiting(over = {}) {
  n++;
  return {
    id: `mb${n}`, ref: `AAE-M${n}`, status: 'completed', assembler_id: `e-${n}`, assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', payout_review_status: null,
    stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
    evidence_requested_at: null, job_started_at: null, completed_at: iso(NOW - 80 * H), cancelled_at: null,
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
    stripe_payment_intent_id: `pi_${n}`, stripe_source_charge_id: `ch_${n}`, stripe_funds_available_at: iso(NOW - 48 * H),
    connect_transfer_waiting_since: iso(NOW - 60 * H + n * 60000),
    connect_transfer_last_error: 'Stripe available $20.00 of $352.37', connect_transfer_revision: 0,
    ...over,
  };
}
// AAE-JMVJPSQXFJ as production holds it on 2026-12-21: seq 1 refused (bank
// not verified), seq 2 refused (no mandate), both under keys that named no bank.
function luisCase() {
  const luis = waiting({ id: 'b-luis', ref: 'AAE-JMVJPSQXFJ' });
  const refused = (seq, message, at) => ({
    id: `f-luis-${seq}`, booking_id: luis.id, seq, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
    status: 'refused', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${luis.id}-${seq}`,
    failure_code: 'StripeInvalidRequestError', failure_message: message,
    created_at: iso(at), updated_at: iso(at), resolved_at: iso(at),
  });
  return { luis, funding: [refused(1, UNVERIFIED, NOW - 36 * H), refused(2, MANDATE, NOW - 3 * H)] };
}
const floorOn = () => [{ id: 'fl-on', created_at: iso(Date.now() - 0.5 * H), status: 'applied', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [] }];
const activeRow = (over = {}) => ({ currency: 'usd', status: 'active', reason: null, payment_method_id: BA, bank_account_id: BA, setup_intent_id: 'seti_old', mandate_id: 'mandate_old', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 24 * H), ...over });
// Any booking's refused and returned bank transfers (the review blocks).
const refusedRowFor = (b, seq, message, at) => ({
  id: `f-${b.id}-${seq}`, booking_id: b.id, seq, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
  status: 'refused', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-${seq}`,
  failure_code: 'StripeInvalidRequestError', failure_message: message, created_at: iso(at), updated_at: iso(at), resolved_at: iso(at),
});
const returnedRowFor = (b, seq, { amount = 10000, askedAt, returnedAt }) => ({
  id: `f-${b.id}-${seq}`, booking_id: b.id, seq, due_cents: 35237, amount_cents: amount, available_cents_at_request: 0,
  status: 'reversed', stripe_topup_id: `tu_${b.id}_${seq}`, idempotency_key: `easer-pay-topup-${b.id}-${seq}`,
  failure_code: null, failure_message: null, created_at: iso(askedAt), updated_at: iso(returnedAt), resolved_at: iso(returnedAt),
});
// Stripe gave no answer (a timeout, a dropped connection).
const noAnswer = (message = 'An error occurred with our connection to Stripe.') => Object.assign(new Error(message), { type: 'StripeConnectionError' });
// Production today: migration 146 is not applied.
const TABLE_MISSING = { code: 'PGRST205', message: "Could not find the table 'public.platform_topup_funding_source' in the schema cache" };
const NO_TABLE = { platform_topup_funding_source: { select: TABLE_MISSING, update: TABLE_MISSING, insert: TABLE_MISSING } };
// The OK the owner already gave, as Stripe keeps it.
const okInStripe = () => [{ id: 'seti_ok', status: 'succeeded', attach_to_self: true, flow_directions: ['inbound'], payment_method: BA, mandate: 'mandate_old', created: sec(NOW - 5 * H) }];

// The Stripe fake: balance, top-ups, the platform's bank (its newest USD
// payout went to BA), SetupIntents and mandates as Stripe keeps them.
// siCreate(params, opts, n) answers a SetupIntent create (or throws);
// verify(id, params) answers verifyMicrodeposits (or throws);
// stripeTopups: the top-ups Stripe already lists (the owner's Add funds).
function setup({ bookings = [], funding = [], source = [], available = 2000, siCreate, verify, failOn = {}, tables = {}, siSeed = [], topupCreate, stripeTopups = [] } = {}) {
  const calls = { topups: [], siCreate: [], siList: [], siRetrieve: [], verify: [], payouts: 0 };
  const sb = createFakeSupabase({
    tables: { bookings, easer_pay_funding: funding, financial_event_audit: [], profiles: [], booking_evidence: [], platform_held_pay_floor: floorOn(), platform_topup_funding_source: source, ...tables },
    unique: UNIQUE, failOn,
  });
  const topups = stripeTopups.map(x => ({ ...x }));
  const intents = siSeed.map(s => ({ ...s }));
  const mandates = new Map([['mandate_old', { id: 'mandate_old', status: 'active' }]]);
  const stripe = {
    calls, intents, mandateStore: mandates,
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: available }], pending: [{ currency: 'usd', amount: 0 }] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: 37237 } } } }; } },
    payouts: { async list() { calls.payouts++; return { data: [{ id: 'po_1', currency: 'usd', type: 'bank_account', destination: BA }] }; } },
    paymentMethods: { async retrieve(id) { if (id !== BA) throw refusal(`No such PaymentMethod: '${id}'`); return { id: BA, object: 'payment_method', type: 'us_bank_account', customer: null }; } },
    mandates: { async retrieve(id) { const m = mandates.get(id); if (!m) throw refusal(`No such mandate: '${id}'`); return { ...m }; } },
    setupIntents: {
      async create(params, opts) {
        calls.siCreate.push({ params, opts });
        const made = siCreate ? siCreate(params, opts, calls.siCreate.length) : { status: 'succeeded' };
        const si = { id: `seti_${calls.siCreate.length}`, object: 'setup_intent', attach_to_self: true, flow_directions: ['inbound'], payment_method: params.payment_method, created: sec(NOW), mandate: null, ...made };
        if (si.status === 'succeeded' && !si.mandate) { si.mandate = `mandate_${calls.siCreate.length}`; }
        if (si.mandate && !mandates.has(si.mandate)) mandates.set(si.mandate, { id: si.mandate, status: 'active' });
        intents.push(si);
        return { ...si };
      },
      async list(params = {}) {
        calls.siList.push(params);
        const data = intents.filter(si => (!params.payment_method || si.payment_method === params.payment_method)
          && (params.attach_to_self == null || Boolean(si.attach_to_self) === params.attach_to_self))
          .sort((a, b) => b.created - a.created);
        return { object: 'list', data: data.map(s => ({ ...s })), has_more: false };
      },
      async retrieve(id) { calls.siRetrieve.push(id); const si = intents.find(s => s.id === id); if (!si) throw refusal(`No such setupintent: '${id}'`); return { ...si }; },
      async verifyMicrodeposits(id, params, opts) {
        calls.verify.push({ id, params, opts });
        const si = intents.find(s => s.id === id);
        const out = verify(id, params);
        Object.assign(si, out);
        if (si.mandate && !mandates.has(si.mandate)) mandates.set(si.mandate, { id: si.mandate, status: 'active' });
        return { ...si };
      },
    },
    topups: {
      async create(params, opts) {
        calls.topups.push({ params, opts, rowsAtCall: sb.db.easer_pay_funding.map(r => ({ ...r })) });
        if (topupCreate) topupCreate(params, opts);
        const made = { id: `tu_${params.metadata.bookingId}_${params.metadata.seq}`, object: 'topup', status: 'pending', amount: params.amount, currency: 'usd', metadata: params.metadata, created: sec(NOW), expected_availability_date: sec(NOW + 4 * 24 * H) };
        topups.push(made);
        return { ...made };
      },
      async retrieve(id) { const t = topups.find(x => x.id === id); if (!t) throw refusal('no such top-up'); return { ...t }; },
      async list() { return { object: 'list', data: topups.map(t => ({ ...t })), has_more: false }; },
    },
  };
  return { sb, stripe, calls, rows: () => sb.db.easer_pay_funding, source: () => sb.db.platform_topup_funding_source };
}

const results = [];
async function rule(id, title, fn) {
  try {
    await fn();
    results.push({ id, ok: true });
    console.log(`PASS ${id} ${title}`);
  } catch (err) {
    results.push({ id, ok: false });
    console.log(`FAIL ${id} ${title}`);
    console.log(String(err?.stack || err).split('\n').slice(0, 8).map(l => `     ${l}`).join('\n'));
  }
}

// ── M1 ──────────────────────────────────────────────────────────────────────
await rule('M1', 'without the owner\'s OK nothing is asked, and the owner reads one sentence and one button', async () => {
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding });
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(out.ok, true, out.error);
  assert.equal(t.calls.topups.length, 0, 'Stripe is not asked for a top-up');
  assert.equal(t.calls.siCreate.length, 0, 'and the planner never creates the OK itself');
  assert.equal(t.rows().length, 2, 'no row is written');
  assert.deepEqual(out.skipped.map(s => [s.ref, s.why]), [[luis.ref, 'bank_pulls_needed']]);
  assert.equal(out.bankPulls.state, 'none');

  // Live Ops: one alert, one button, the payout named, no time.
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  assert.equal(loaded.ok, true, loaded.error);
  const alerts = loaded.alerts.filter(a => a.ref.includes(luis.ref));
  assert.equal(alerts.length, 1, 'AAE-JMVJPSQXFJ is in Needs you now once');
  const [alert] = alerts;
  said(alert.message, alert.consent);
  assert.equal(alert.type, 'easer_pay_bank_pulls');
  assert.equal(alert.action, 'allow_bank_pulls');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.message, 'Stripe does not have your OK to pull money from your bank. This holds Luis\'s $352.37 for AAE-JMVJPSQXFJ. Press Allow bank pulls.');
  assert.equal(alert.consent, 'Allow Stripe to pull money from your bank account into your Stripe balance to pay Easers? Up to $1000.00 a transfer and $2000.00 a week move without asking you; more waits for your OK in Live Ops.');
  assert.doesNotMatch(alert.message, /We ask Stripe again|Try again now|\d:\d\d/, 'no automatic retry time is promised');

  // The booking line and the Finance card say the same thing.
  const line = await pay.loadBookingFundingLine(t.sb, t.stripe, luis.id);
  said(line.line);
  assert.match(line.line, /^Waiting for Stripe funds: \$20\.00 of \$352\.37 since .*\. Stripe did not move \$332\.37 from your bank\. Stripe does not have your OK to pull money from your bank\. Press Allow bank pulls in Live Ops\.$/);
  const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
  said(card.bankPulls.sentence, card.bankPulls.step, card.bankPulls.value);
  assert.deepEqual([card.bankPulls.state, card.bankPulls.value, card.bankPulls.action, card.bankPulls.needsMigration], ['needed', 'Needs your OK', 'allow_bank_pulls', false]);

  // Try again now and Approve are refused with the same step, before Stripe.
  const retried = await pay.retryTopup(t.sb, t.stripe, luis.id, 'owner', { now: NOW });
  said(retried.error);
  assert.equal(retried.ok, false);
  assert.equal(retried.error, 'Nothing was moved. Stripe does not have your OK to pull money from your bank. Press Allow bank pulls in Live Ops.');
  assert.equal(t.calls.topups.length, 0);
  assert.equal(t.rows().length, 2);

  // The Resume preview: the bank route, no promise.
  const preview = await pay.previewReleaseFunding(t.sb, t.stripe, luis, { now: NOW });
  said(preview.topupNext);
  assert.equal(preview.topup, 'bank');
  assert.match(preview.topupNext, /^Stripe does not have your OK to pull money from your bank\. Press Allow bank pulls in Live Ops\./);

  // The hourly run says why in its log, and stays partial.
  const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
  const run = await runHeldPayFloor({ sb: t.sb, stripe: t.stripe, now: NOW });
  assert.equal(run.status, 'partial');
  assert.match(run.summary, /top-up not made, Stripe may not pull from the bank until the owner presses Allow bank pulls \(none\): AAE-JMVJPSQXFJ/);
  assert.equal(t.calls.siCreate.length, 0, 'the cron never creates the OK');
  assert.equal(t.calls.topups.length, 0);
});

// ── M2 ──────────────────────────────────────────────────────────────────────
await rule('M2', 'Allow bank pulls creates the OK Stripe describes, records it, and asks for the waiting payouts at once', async () => {
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW, consent: { ip: '203.0.113.9', userAgent: 'Owner browser' } });
  said(out.message, out.error);
  assert.equal(out.ok, true, out.error);
  assert.equal(out.status, 'active');
  assert.equal(out.message, 'Bank pulls are allowed. Stripe is moving $332.37 from your bank for AAE-JMVJPSQXFJ.');

  assert.equal(t.calls.siCreate.length, 1, 'one SetupIntent');
  const { params, opts } = t.calls.siCreate[0];
  assert.deepEqual(params, {
    attach_to_self: true,
    flow_directions: ['inbound'],
    payment_method: BA,
    mandate_data: { customer_acceptance: { type: 'offline' } },
    confirm: true,
    description: 'Easer pay top-ups',
    metadata: { source: 'topup_mandate' },
    payment_method_types: ['us_bank_account'],
  }, 'the default bank, attached to the platform itself, inbound, accepted offline, confirmed');
  assert.equal(opts.idempotencyKey, `aae-topup-mandate-${BA}-1`, 'one key per press, counted in the table');

  const [row] = t.source();
  assert.deepEqual([row.status, row.payment_method_id, row.mandate_id, row.mandate_status, row.attempt, row.set_by], ['active', BA, 'mandate_1', 'active', 1, 'owner']);
  assert.ok(row.consented_at && row.activated_at);
  const audit = t.sb.db.financial_event_audit.find(a => a.event_type === 'easer_pay_topup_mandate_requested');
  assert.equal(audit.status, 'processed');
  assert.equal(audit.metadata.actor, 'owner');
  assert.equal(audit.metadata.userAgent, 'Owner browser');
  assert.equal(audit.metadata.ipHash, createHmac('sha256', CONSENT_SECRET).update('topup-mandate:203.0.113.9').digest('hex').slice(0, 32), 'the address is kept as a keyed hash (R5)');
  assert.ok(!JSON.stringify(audit).includes('203.0.113.9'), 'never in the clear');
  assert.match(audit.metadata.terms.text, /^Allow Stripe to pull money from your bank account/);
  assert.deepEqual([audit.metadata.terms.maxCents, audit.metadata.terms.weeklyMaxCents], [100000, 200000]);

  // The waiting payout: asked for at once, naming the bank, under a new key.
  assert.equal(t.calls.topups.length, 1);
  const top = t.calls.topups[0];
  assert.equal(top.params.payment_method, BA, 'the top-up names the bank');
  assert.equal(top.params.amount, 33237);
  assert.equal(top.opts.apiVersion, bank.TOPUP_PAYMENT_METHOD_API_VERSION, 'sent at the API version that accepts payment_method');
  assert.equal(top.opts.idempotencyKey, `easer-pay-topup-${luis.id}-3-${BA}`);
  assert.equal(t.rows().find(r => r.seq === 3).status, 'pending');

  // Pressed again: nothing new is created and nothing is asked twice.
  const again = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW + 60000 });
  said(again.message);
  assert.equal(again.message, 'Bank pulls were already allowed.');
  assert.equal(t.calls.siCreate.length, 1);
  assert.equal(t.calls.topups.length, 1);

  // Live Ops no longer asks for the OK.
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW + 60000, stripe: t.stripe });
  assert.ok(!loaded.alerts.some(a => a.type === 'easer_pay_bank_pulls'));
  for (const a of loaded.alerts) said(a.message);
  const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
  assert.deepEqual([card.bankPulls.state, card.bankPulls.value, card.bankPulls.action], ['active', 'Allowed', null]);

  // An Easer whose account is not ready is not reached by the hourly run:
  // Try again now's path asks for it, within the caps.
  const ana = waiting({ ref: 'AAE-ANA', assembler_name: 'Ana', connect_transfer_last_error: pay.CONNECT_NOT_READY_TEXT, connect_transfer_waiting_since: null });
  const anaRow = { id: 'f-ana-1', booking_id: ana.id, seq: 1, due_cents: 35237, amount_cents: 35237, available_cents_at_request: 0, status: 'refused', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${ana.id}-1`, failure_code: 'StripeInvalidRequestError', failure_message: MANDATE, created_at: iso(NOW - 2 * H), updated_at: iso(NOW - 2 * H), resolved_at: iso(NOW - 2 * H) };
  const t2 = setup({ bookings: [ana], funding: [anaRow], available: 0 });
  const out2 = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  said(out2.message);
  assert.equal(out2.ok, true, out2.error);
  assert.equal(t2.calls.topups.length, 1, 'the not-ready payout is asked for too');
  assert.equal(t2.calls.topups[0].params.payment_method, BA);
  assert.equal(t2.rows().find(r => r.seq === 2).approved_by, 'owner', 'the press is the owner\'s OK within the caps');
});

// ── M3 ──────────────────────────────────────────────────────────────────────
await rule('M3', 'small deposits: Enter deposits, a mismatch keeps waiting, the right amounts allow it', async () => {
  const { luis, funding } = luisCase();
  const arrival = NOW + 2 * 24 * H;
  const t = setup({
    bookings: [luis], funding,
    siCreate: () => ({ status: 'requires_action', mandate: 'mandate_md', next_action: { type: 'verify_with_microdeposits', verify_with_microdeposits: { arrival_date: sec(arrival), hosted_verification_url: 'https://payments.stripe.com/microdeposit/sacs_test_123', microdeposit_type: 'amounts' } } }),
    verify: (id, params) => {
      if (JSON.stringify(params.amounts) !== JSON.stringify([32, 45])) throw refusal('The amounts provided do not match the amounts that were sent to the bank account.', { code: 'payment_method_microdeposit_verification_amounts_mismatch' });
      return { status: 'succeeded', next_action: null };
    },
  });
  t.stripe.mandateStore.set('mandate_md', { id: 'mandate_md', status: 'pending' });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.message);
  assert.equal(out.ok, true);
  assert.equal(out.status, 'requires_action');
  assert.match(out.message, /^Stripe sent two small deposits to your bank, expected by [A-Z][a-z]{2} \d{1,2}\. When they arrive, press Enter deposits and type both amounts\.$/);
  assert.equal(t.source()[0].status, 'requires_action');
  assert.equal(t.calls.topups.length, 0, 'nothing is pulled before Stripe allows it');

  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  const alert = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  said(alert.message);
  assert.deepEqual([alert.action, alert.microdepositType], ['verify_bank_pulls', 'amounts']);
  assert.match(alert.message, /^Stripe sent two small deposits to your bank, expected by .*\. This holds Luis's \$352\.37 for AAE-JMVJPSQXFJ\. When they arrive, press Enter deposits and type both amounts\.$/);

  const typo = await pay.verifyBankPulls(t.sb, t.stripe, { now: NOW, amounts: 'abc' });
  said(typo.error);
  assert.deepEqual([typo.ok, typo.status], [false, 'invalid']);
  assert.equal(t.calls.verify.length, 0, 'a value that is not a deposit is never sent');
  const wrong = await pay.verifyBankPulls(t.sb, t.stripe, { now: NOW, amounts: '0.31, 0.45' });
  said(wrong.error);
  assert.deepEqual([wrong.ok, wrong.status], [false, 'mismatch']);
  assert.equal(wrong.error, 'Those amounts do not match the deposits Stripe sent. Check your bank statement and press Enter deposits again.');
  assert.equal(t.source()[0].status, 'requires_action', 'a mismatch keeps the check open');

  t.stripe.mandateStore.set('mandate_md', { id: 'mandate_md', status: 'active' });
  const right = await pay.verifyBankPulls(t.sb, t.stripe, { now: NOW, amounts: '$0.32 $0.45' });
  said(right.message);
  assert.equal(right.ok, true, right.error);
  assert.deepEqual(t.calls.verify.at(-1).params, { amounts: [32, 45] }, 'in cents, as Stripe takes them');
  assert.equal(right.message, 'Your bank is verified and bank pulls are allowed. Stripe is moving $332.37 from your bank for AAE-JMVJPSQXFJ.');
  assert.equal(t.source()[0].status, 'active');
  assert.equal(t.calls.topups.length, 1);
  assert.equal(t.calls.topups[0].params.payment_method, BA);

  // The code variant, parsed before anything is sent.
  assert.deepEqual(bank.parseMicrodeposits({ microdepositType: 'descriptor_code', code: ' sm11aa ' }), { ok: true, params: { descriptor_code: 'SM11AA' } });
  assert.equal(bank.parseMicrodeposits({ microdepositType: 'descriptor_code', code: '1234' }).ok, false);
  assert.deepEqual(bank.parseMicrodeposits({ amounts: '32 45' }), { ok: true, params: { amounts: [32, 45] } });
  assert.equal(bank.parseMicrodeposits({ amounts: '1.32 0.45' }).ok, false, 'each deposit is under $1.00');
  const v = pay.bankPullsVerdict({ state: 'requires_action', microdepositType: 'descriptor_code', microdepositArrivalAt: null });
  said(v.sentence, v.step, v.stepLine);
  assert.equal(`${v.sentence} ${v.step}`, 'Stripe sent a small deposit to your bank. When it arrives, press Enter deposits and type the 6-character code on it that starts with SM.');
});

// ── M4 ──────────────────────────────────────────────────────────────────────
await rule('M4', 'US bank account off in Stripe: the one setting, in plain words, then Allow bank pulls', async () => {
  const { luis, funding } = luisCase();
  const t = setup({
    bookings: [luis], funding,
    siCreate: () => { throw refusal('The payment method type `us_bank_account` is not activated for your account. You can only create testmode us_bank_account payment methods. See https://dashboard.stripe.com/settings/payment_methods.', { code: 'payment_method_unactivated' }); },
  });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.error);
  assert.deepEqual([out.ok, out.status], [false, 'needs_owner']);
  assert.equal(out.error, 'US bank account is turned off in your Stripe payment methods. Turn it on in Stripe under Settings > Payments > Payment methods, then press Allow bank pulls.');
  assert.equal(t.calls.siCreate.length, 1, 'a reason the owner fixes is the answer: no second form is tried');
  assert.deepEqual([t.source()[0].status, t.source()[0].reason, t.source()[0].attempt], ['needs_owner', 'payment_method_not_enabled', 1]);
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  const alert = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  said(alert.message);
  assert.equal(alert.action, 'allow_bank_pulls');
  assert.equal(alert.message, 'US bank account is turned off in your Stripe payment methods. This holds Luis\'s $352.37 for AAE-JMVJPSQXFJ. Turn it on in Stripe under Settings > Payments > Payment methods, then press Allow bank pulls.');
  const audit = t.sb.db.financial_event_audit.find(a => a.event_type === 'easer_pay_topup_mandate_requested');
  assert.equal(audit.status, 'failed');
  assert.match(audit.metadata.stripeMessage, /not activated/, 'Stripe\'s own words stay in the audit metadata');
});

// ── M5 ──────────────────────────────────────────────────────────────────────
await rule('M5', 'no answer, or a refusal we do not know: nothing invented, the key stable until Stripe answers', async () => {
  const { luis, funding } = luisCase();
  let mode = 'silent';
  const t = setup({
    bookings: [luis], funding,
    siCreate: (params) => {
      if (mode === 'silent') throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
      throw refusal('Something unexpected happened with req_Ab12Cd34Ef56 (see https://stripe.com/docs).');
    },
  });
  const first = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(first.error);
  assert.deepEqual([first.ok, first.status, first.error], [false, 'unanswered', 'Stripe did not answer. Press Allow bank pulls again in a minute.']);
  const second = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW + 60000 });
  said(second.error);
  assert.equal(t.calls.siCreate[1].opts.idempotencyKey, t.calls.siCreate[0].opts.idempotencyKey, 'the same request, so Stripe answers it once');
  assert.deepEqual(t.calls.siCreate[1].params, t.calls.siCreate[0].params, 'with the same parameters');

  mode = 'unknown';
  const third = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW + 120000 });
  said(third.error);
  // Stripe's text names an id and a link: nothing of it is shown (F4 shows
  // the part that can be), and the step is the one that changes the answer.
  assert.equal(third.error, 'Stripe did not accept your OK to pull from your bank. Ask Stripe support what it needs, then press Allow bank pulls.');
  const [, , a, b] = t.calls.siCreate;
  assert.equal(a.opts.idempotencyKey, t.calls.siCreate[0].opts.idempotencyKey, 'still the unanswered key: it never got an answer');
  assert.equal(b.opts.idempotencyKey, `${a.opts.idempotencyKey}-apm`, 'the guide\'s own form, under its own key');
  assert.deepEqual(b.params.automatic_payment_methods, { enabled: true });
  assert.equal(b.params.payment_method_types, undefined);
  assert.deepEqual([t.source()[0].status, t.source()[0].reason, t.source()[0].attempt], ['needs_owner', 'refused', 1]);
  // Answered: the next press is a new request.
  await pay.allowBankPulls(t.sb, t.stripe, { now: NOW + 180000 });
  assert.equal(t.calls.siCreate.at(-2).opts.idempotencyKey, `aae-topup-mandate-${BA}-2`);
  assert.equal(t.calls.topups.length, 0);

  // No bank to pull from at all.
  const t2 = setup({ bookings: [luis], funding: [] });
  t2.stripe.payouts.list = async () => ({ data: [] });
  const none = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  said(none.error);
  assert.deepEqual([none.ok, none.status, none.error], [false, 'no_bank', 'Nothing was changed. No bank account to pull from was found in Stripe.']);
  assert.equal(t2.calls.siCreate.length, 0);

  // Automatic bank transfers off: refused before Stripe.
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'false';
  const off = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  said(off.error);
  assert.equal(off.ok, false);
  assert.equal(t2.calls.siCreate.length, 0);
});

// ── M6 ──────────────────────────────────────────────────────────────────────
await rule('M6', 'the four reasons only the owner fixes stop the clock; anything else stays on it; the OK clears them', async () => {
  assert.equal(bank.classifyTopupRefusal({ message: UNVERIFIED }), 'bank_unverified');
  assert.equal(bank.classifyTopupRefusal({ code: 'StripeInvalidRequestError', message: MANDATE }), 'mandate_missing');
  assert.equal(bank.classifyTopupRefusal({ code: 'payment_method_unactivated' }), 'payment_method_not_enabled');
  assert.equal(bank.classifyTopupRefusal({ code: 'setup_intent_mandate_invalid' }), 'mandate_missing');
  assert.equal(bank.classifyTopupRefusal({ code: 'payment_method_unsupported_type' }), 'invalid_payment_method');
  assert.equal(bank.classifyTopupRefusal({ message: `No such PaymentMethod: '${BA}'` }), 'invalid_payment_method');
  assert.equal(bank.classifyTopupRefusal({ message: RETRYABLE }), null);
  assert.equal(bank.classifyTopupRefusal({ message: 'Top-ups are not enabled for this account.' }), null);
  assert.equal(bank.classifyTopupRefusal({ message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' }), null);
  assert.deepEqual([...bank.BANK_PULL_REASONS], ['bank_unverified', 'mandate_missing', 'payment_method_not_enabled', 'invalid_payment_method']);

  const { funding } = luisCase();
  const active = { ok: true, state: 'active', paymentMethodId: BA, activatedAt: iso(NOW - H) };
  const st = (history, source, at = NOW) => pay.topupRetryState(history, { now: at, retryHours: 24, source });
  assert.deepEqual([st(funding, null).state, st(funding, null).reason, st(funding, null).retryAt], ['bank', 'mandate_missing', null], 'no clock while the owner has not allowed it');
  assert.equal(st(funding, null, NOW + 30 * 24 * H).state, 'bank', 'not even a month later');
  assert.equal(st(funding, { state: 'none' }).state, 'bank');
  assert.equal(st(funding, active).state, 'due', 'the OK clears a refusal given to a request that named no bank');
  // Refused with the bank the owner allowed: stands until allowed again after it.
  const withBank = [{ ...funding[1], idempotency_key: `easer-pay-topup-b-luis-2-${BA}`, resolved_at: iso(NOW - 0.5 * H) }];
  assert.equal(st(withBank, active).state, 'bank');
  assert.equal(st(withBank, { ...active, activatedAt: iso(NOW) }).state, 'due');
  // Any other refusal: the usual clock.
  const other = [{ ...funding[1], failure_message: RETRYABLE }];
  assert.equal(st(other, null).state, 'wait');
  assert.equal(st(other, active, NOW + 30 * H).state, 'due');

  // The owner's words for each reason, past tense for the refused request.
  assert.equal(pay.topupRefusalCause(UNVERIFIED), 'Stripe had not verified your bank for bank pulls');
  assert.equal(pay.topupRefusalCause(MANDATE), 'Stripe did not have your OK to pull from your bank');
  assert.equal(pay.topupRefusalNextStep(MANDATE), 'Press Allow bank pulls in Live Ops.');
  assert.equal(pay.topupRefusalNextStep(RETRYABLE), null, 'no invented step');
  said(pay.topupRefusalCause(UNVERIFIED), pay.topupRefusalCause(MANDATE), pay.topupRefusalNextStep(MANDATE));
});

// ── M7 ──────────────────────────────────────────────────────────────────────
await rule('M7', 'a key that reached Stripe never changes what it sends', async () => {
  assert.equal(bank.topupIdempotencyKey('b1', 3, BA), `easer-pay-topup-b1-3-${BA}`);
  assert.equal(bank.topupIdempotencyKey('b1', 3), 'easer-pay-topup-b1-3', 'no bank: the key as it always was');
  assert.equal(bank.topupKeyPaymentMethod(`easer-pay-topup-b1-3-${BA}`), BA);
  assert.equal(bank.topupKeyPaymentMethod('easer-pay-topup-00000000-0000-4000-8000-000000000001-2'), null);
  assert.equal(bank.topupKeyPaymentMethod('easer-pay-topup-b1-3-pm_1AbC'), 'pm_1AbC');

  // An unanswered request is sent again exactly as first sent: a key written
  // before bank pulls names no bank and goes without one.
  const a = waiting();
  const legacy = { id: 'f-a1', booking_id: a.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'requested', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${a.id}-1`, created_at: iso(NOW - 2 * H), updated_at: iso(NOW - 2 * H) };
  const t = setup({ bookings: [a], funding: [legacy], source: [activeRow()] });
  await pay.syncTopups(t.sb, t.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(t.calls.topups.length, 1);
  assert.equal(t.calls.topups[0].params.payment_method, undefined, 'the legacy key is sent with no bank, as before');
  assert.equal(t.calls.topups[0].opts.apiVersion, undefined);
  assert.equal(t.calls.topups[0].opts.idempotencyKey, legacy.idempotency_key);
  // One that named the bank is sent with it again.
  const b = waiting();
  const named = { ...legacy, id: 'f-b1', booking_id: b.id, idempotency_key: `easer-pay-topup-${b.id}-1-${BA}` };
  const t2 = setup({ bookings: [b], funding: [named], source: [activeRow()] });
  await pay.syncTopups(t2.sb, t2.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.deepEqual([t2.calls.topups[0].params.payment_method, t2.calls.topups[0].opts.apiVersion, t2.calls.topups[0].opts.idempotencyKey], [BA, bank.TOPUP_PAYMENT_METHOD_API_VERSION, named.idempotency_key]);

  // A row waiting for the owner's OK has never reached Stripe: its key is set
  // to name the bank before its first send (and only then).
  const big = waiting({ assembler_due: 150000 });
  const waitingOk = { id: 'f-big1', booking_id: big.id, seq: 1, due_cents: 150000, amount_cents: 148000, available_cents_at_request: 2000, status: 'needs_owner_ok', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${big.id}-1`, created_at: iso(NOW - 3 * H), updated_at: iso(NOW - 3 * H) };
  const t3 = setup({ bookings: [big], funding: [waitingOk], source: [activeRow()] });
  const approved = await pay.approveTopup(t3.sb, t3.stripe, big.id, 'owner', { now: NOW });
  said(approved.message, approved.error);
  assert.equal(approved.ok, true, approved.error);
  const sent = t3.calls.topups[0];
  assert.equal(sent.opts.idempotencyKey, `easer-pay-topup-${big.id}-1-${BA}`);
  assert.equal(sent.params.payment_method, BA);
  assert.equal(sent.rowsAtCall[0].idempotency_key, sent.opts.idempotencyKey, 'the row holds the new key before Stripe is asked');
  // Approve while bank pulls are not allowed: nothing sent, the key untouched.
  const t4 = setup({ bookings: [big], funding: [{ ...waitingOk }] });
  const blocked = await pay.approveTopup(t4.sb, t4.stripe, big.id, 'owner', { now: NOW });
  said(blocked.error);
  assert.equal(blocked.error, 'Nothing was moved. Stripe does not have your OK to pull money from your bank. Press Allow bank pulls in Live Ops.');
  assert.equal(t4.calls.topups.length, 0);
  assert.equal(t4.rows()[0].idempotency_key, waitingOk.idempotency_key);
  assert.equal(t4.rows()[0].status, 'needs_owner_ok');
});

// ── M8 ──────────────────────────────────────────────────────────────────────
await rule('M8', 'before migration 146: read from Stripe, still works, and says so', async () => {
  for (const missing of [
    { code: '42P01', message: 'relation "public.platform_topup_funding_source" does not exist' },
    { code: 'PGRST205', message: "Could not find the table 'public.platform_topup_funding_source' in the schema cache" },
  ]) {
    const { luis, funding } = luisCase();
    const failOn = { platform_topup_funding_source: { select: missing, update: missing, insert: missing } };
    const t = setup({ bookings: [luis], funding, failOn });
    const before = await bank.readTopupFundingSource(t.sb, t.stripe, { now: NOW });
    assert.deepEqual([before.ok, before.state, before.needsMigration], [true, 'none', true], `${missing.code}: read from Stripe`);
    const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
    assert.equal(card.bankPulls.needsMigration, true);

    const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
    said(out.message);
    assert.equal(out.ok, true, out.error);
    assert.match(t.calls.siCreate[0].opts.idempotencyKey, new RegExp(`^aae-topup-mandate-${BA}-m\\d{12}$`), 'no table: the key is the minute of the press');
    assert.equal(t.calls.topups.length, 1, 'the waiting payout is asked for');
    assert.equal(t.calls.topups[0].params.payment_method, BA);

    // The next read finds the OK in Stripe itself.
    const after = await bank.readTopupFundingSource(t.sb, t.stripe, { now: NOW + H });
    assert.deepEqual([after.state, after.paymentMethodId, after.needsMigration, after.from], ['active', BA, true, 'stripe']);
    const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
    const run = await runHeldPayFloor({ sb: t.sb, stripe: t.stripe, now: NOW + H });
    assert.match(run.summary || '', /migration 146 is not applied/);
  }
  // Any other read error: unchecked, nothing asked, no button.
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding, failOn: { platform_topup_funding_source: { select: { code: '08006', message: 'connection reset' } } } });
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.deepEqual(out.skipped.map(s => s.why), ['bank_pulls_unchecked']);
  assert.equal(t.calls.topups.length, 0);
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  const alert = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  said(alert.message);
  // Not known whether the bank state holds it, so that is not said (F8).
  assert.equal(alert.message, 'Whether Stripe may pull from your bank could not be checked just now. Luis\'s $352.37 for AAE-JMVJPSQXFJ waits for money from your bank.');
  assert.equal(alert.action, 'review_timeline', 'no button that could not work; the booking opens');
  assert.equal(alert.severity, 'medium');

  // The migration holds the same lists the module writes (Article 7).
  const sql = read('api/migrations/146_topup_bank_mandate.sql');
  const inList = (col) => [...new RegExp(`CHECK \\(${col} IN \\(([^)]*)\\)\\)`).exec(sql)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(inList('status'), [...bank.FUNDING_SOURCE_STATUSES]);
  assert.deepEqual(inList('reason'), [...bank.FUNDING_SOURCE_REASONS]);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.platform_topup_funding_source FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /VALUES \(146, 'topup_bank_mandate'\)/);
});

// ── M9 ──────────────────────────────────────────────────────────────────────
await rule('M9', 'the OK withdrawn (a top-up refused with it): nothing more is asked until it is given again', async () => {
  const a = waiting({ ref: 'AAE-REV' });
  const t = setup({ bookings: [a], source: [activeRow()], topupCreate: () => { throw refusal(MANDATE); } });
  const first = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(first.refused.length, 1);
  assert.equal(first.refused[0].bankReason, 'mandate_missing');
  assert.deepEqual([t.source()[0].status, t.source()[0].reason], ['needs_owner', 'mandate_missing']);
  const audit = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_refused');
  said(audit.error);
  assert.equal(audit.error, 'Stripe did not move $332.37 from your bank for AAE-REV.', 'the audit error is in the owner\'s words');
  assert.equal(audit.metadata.stripeMessage, MANDATE);
  const second = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW + 2 * H });
  assert.equal(t.calls.topups.length, 1, 'no second request');
  assert.deepEqual(second.skipped.map(s => s.why), ['bank_pulls_needed']);
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW + 2 * H, stripe: t.stripe });
  const alert = loaded.alerts.find(x => x.type === 'easer_pay_bank_pulls');
  said(alert.message);
  assert.equal(alert.message, 'Stripe does not have your OK to pull money from your bank. This holds Luis\'s $352.37 for AAE-REV. Press Allow bank pulls.');
  // Without migration 146 the refused row itself says so.
  const t2 = setup({ bookings: [a], funding: t.rows().map(r => ({ ...r })), failOn: { platform_topup_funding_source: { select: { code: '42P01', message: 'relation does not exist' } } },
    siSeed: [{ id: 'seti_pre', status: 'succeeded', attach_to_self: true, flow_directions: ['inbound'], payment_method: BA, mandate: 'mandate_old', created: sec(NOW - 5 * H) }] });
  const src = await bank.readTopupFundingSource(t2.sb, t2.stripe, { now: NOW + 2 * H });
  assert.deepEqual([src.state, src.reason, src.paymentMethodId], ['needs_owner', 'mandate_missing', null]);
});

// ── M10 ─────────────────────────────────────────────────────────────────────
await rule('M10', 'Stripe\'s text, ids and links never reach the owner', async () => {
  // Every refusal we know of, and an unknown one with an id and a link.
  const unknown = `Request req_9z8y7x failed: see https://stripe.com/docs/error-codes. The bank ${BA} cannot be used.`;
  assert.equal(pay.ownerSafeStripeText(unknown), null, 'nothing safe to show: no cause is named');
  assert.equal(pay.ownerSafeStripeText('Top-ups are not enabled for this account.'), 'Top-ups are not enabled for this account');
  assert.equal(pay.ownerSafeStripeText(UNVERIFIED), 'Your default usd bank account has not been verified', 'the sentence with the link is dropped');
  assert.equal(pay.ownerSafeStripeText('payment_method_unactivated'), null);
  const b = waiting({ ref: 'AAE-RAW' });
  const row = { booking_id: b.id, seq: 1, status: 'refused', amount_cents: 33237, failure_message: unknown, idempotency_key: `easer-pay-topup-${b.id}-1`, created_at: iso(NOW - H), updated_at: iso(NOW - H), resolved_at: iso(NOW - H) };
  const alerts = pay.buildEaserPayAlerts({ now: NOW, bookings: [b], funding: [row], availableCents: 2000, topupEnabled: true, floorActive: true, topupRetryHours: 24, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0, bankPulls: { ok: true, state: 'active', paymentMethodId: BA, activatedAt: iso(NOW - 48 * H) } });
  for (const a of alerts) said(a.message);
  assert.match(alerts[0].message, /^Stripe did not move \$332\.37 from your bank for AAE-RAW\./, 'the fact, without Stripe\'s text');
  assert.doesNotMatch(alerts[0].message, /req_|cannot be used|error-codes/);
  for (const reason of [...bank.FUNDING_SOURCE_REASONS, null]) {
    const v = pay.bankPullsVerdict({ state: reason ? 'needs_owner' : 'none', reason });
    said(v.sentence, v.step, v.stepLine, v.consent);
  }
  for (const state of ['active', 'confirming', 'unchecked', 'requires_action']) {
    const v = pay.bankPullsVerdict({ state, microdepositType: 'amounts', microdepositArrivalAt: iso(NOW + 24 * H) });
    said(v.sentence, v.step, v.stepLine);
  }
  assert.ok(ownerSaid.length > 40, `sanity: the owner copy was collected (${ownerSaid.length})`);
  scanOwnerSaid();
});

// Stripe's text, ids, links and API words never reach the owner; no emoji.
// Run in M10 and again after the review blocks, over everything collected.
function scanOwnerSaid() {
  const BANNED = [/ba_/, /pm_/, /seti_/, /mandate_/, /req_/, /https?:/i, /mandate_data/, /SetupIntent/, /PaymentMethod/, /BankAccount/, /StripeInvalidRequestError/, /StripeConnectionError/, /\bundefined\b|\bnull\b|NaN/];
  for (const text of ownerSaid) for (const re of BANNED) assert.doesNotMatch(text, re, `owner copy: ${text.slice(0, 120)}`);
  for (const text of ownerSaid) assert.ok(!/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(text), 'no emoji');
}

// ── M11 ─────────────────────────────────────────────────────────────────────
await rule('M11', 'only the owner\'s press creates the OK: never a cron, never a deploy', async () => {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${e}`;
      if (statSync(join(ROOT, rel)).isDirectory()) { if (e !== 'node_modules' && e !== 'migrations') walk(rel); } else if (e.endsWith('.js')) files.push(rel);
    }
  };
  walk('api');
  const callers = (re) => files.filter(f => re.test(read(f)));
  assert.deepEqual(callers(/attach_to_self:\s*true/), ['api/_topup-bank-mandate.js'], 'the only SetupIntent for the platform\'s own bank');
  const mod = read('api/_topup-bank-mandate.js');
  assert.equal((mod.match(/setupIntents\.create\(/g) || []).length, 1);
  const create = mod.indexOf('setupIntents.create(');
  assert.ok(create > mod.indexOf('export async function requestTopupMandate') && create < mod.indexOf('export function parseMicrodeposits'), 'inside requestTopupMandate');
  assert.deepEqual(callers(/requestTopupMandate\(/).sort(), ['api/_easer-pay-in-stripe.js', 'api/_topup-bank-mandate.js']);
  assert.deepEqual(callers(/allowBankPulls\(|verifyBankPulls\(/).sort(), ['api/_easer-pay-in-stripe.js', 'api/owner/easer-pay-in-stripe.js']);
  for (const f of files.filter(x => x.startsWith('api/cron/'))) assert.doesNotMatch(read(f), /allowBankPulls|verifyBankPulls|requestTopupMandate|verifyTopupMandateDeposits/, `${f} never creates or verifies the OK`);
  // The planner and the sync only read it.
  const easer = read('api/_easer-pay-in-stripe.js');
  const planner = easer.slice(easer.indexOf('async function runTopupPlanner'), easer.indexOf('export function approvedSendCents'));
  assert.doesNotMatch(planner, /requestTopupMandate|setupIntents/);
  assert.match(planner, /readTopupFundingSource\(sb, stripe, \{ now: nowMs \}\)/);
});

// ── M12 ─────────────────────────────────────────────────────────────────────
await rule('M12', 'the route (owner only, rate limited, the server\'s words) and the page (one button, the terms confirmed)', async () => {
  const { bankPullsActionResponse } = await import('../api/owner/easer-pay-in-stripe.js');
  assert.deepEqual(bankPullsActionResponse({ ok: true, status: 'active', message: 'Bank pulls are allowed.' }), { code: 200, body: { success: true, status: 'active', message: 'Bank pulls are allowed.' } });
  assert.equal(bankPullsActionResponse({ ok: true, status: 'requires_action', message: 'x' }).code, 200);
  assert.equal(bankPullsActionResponse({ ok: false, status: 'unanswered', error: 'Stripe did not answer.' }).code, 202);
  assert.equal(bankPullsActionResponse({ ok: false, status: 'mismatch', error: 'x' }).code, 422);
  assert.equal(bankPullsActionResponse({ ok: false, status: 'invalid', error: 'x' }).code, 422);
  assert.equal(bankPullsActionResponse({ ok: false, status: 'needs_owner', error: 'x' }).code, 502);
  assert.equal(bankPullsActionResponse({ ok: false, status: 'no_bank', error: 'x' }).code, 409);
  assert.equal(bankPullsActionResponse(null).body.error, 'Nothing was changed. The server gave no reason.');
  const route = read('api/owner/easer-pay-in-stripe.js');
  assert.ok(route.indexOf('if (!verifyOwner(req))') < route.indexOf("action === 'allow_bank_pulls'"), 'owner only');
  assert.match(route, /limitOrRespond\(req, res, \[\{ type: 'booking', key: `owner-bank-pulls:\$\{clientIp\(req\)\}` \}\]/, 'rate limited per address');
  assert.ok(route.indexOf('limitOrRespond(') < route.indexOf('await allowBankPulls('), 'before anything reaches Stripe');
  assert.doesNotMatch(route.slice(0, route.indexOf("const action = String(req.body?.action")), /allowBankPulls\(/, 'GET never creates it');

  const ui = read('owner/index.html');
  assert.match(ui, /allow_bank_pulls:'Allow bank pulls', verify_bank_pulls:'Enter deposits'/, 'Live Ops renders the buttons');
  const fn = ui.slice(ui.indexOf('async function ownerBankPulls'), ui.indexOf('async function opsAction'));
  assert.match(fn, /if \(!confirm\(info\.consent\)\) return false;/, 'the owner confirms the server\'s terms');
  assert.match(fn, /body = \{ action: 'allow_bank_pulls' \};/);
  assert.match(fn, /fetch\('\/api\/owner\/easer-pay-in-stripe'/);
  assert.match(fn, /toast\(said \|\| 'No answer from the server\. Live Ops shows whether Stripe may pull from your bank\.', 'error'\)/, 'a lost answer claims no outcome');
  assert.match(ui, /data-easer-pay-bank="' \+ bank\.action \+ '"/, 'the Finance card offers the same button');
  assert.match(ui, /bankEl\.innerHTML = esc\(bank\.sentence\)/, 'with the server\'s sentence, which says why when there is no button');
});

// ── R1 ──────────────────────────────────────────────────────────────────────
await rule('R1', 'Allow bank pulls and Enter deposits never pull from the bank while the floor is not active', async () => {
  for (const variant of ['last floor write refused', 'floor flag off']) {
    const floor = variant === 'last floor write refused' ? [{ ...floorOn()[0], status: 'refused' }] : floorOn();
    if (variant === 'floor flag off') process.env.HELD_PAY_FLOOR_ENABLED = 'false';
    try {
      // An Easer whose account is not ready (outside the hourly run's list),
      // alone (the hourly run's list is empty) and with one it reaches.
      const ana = waiting({ ref: 'AAE-ANA', assembler_name: 'Ana', connect_transfer_last_error: pay.CONNECT_NOT_READY_TEXT, connect_transfer_waiting_since: null });
      const luis = waiting({ ref: 'AAE-LUIS' });
      for (const bookings of [[ana], [ana, luis]]) {
        const t = setup({
          bookings, funding: bookings.map(b => refusedRowFor(b, 1, MANDATE, NOW - 2 * H)), available: 0,
          tables: { platform_held_pay_floor: floor.map(r => ({ ...r })) },
        });
        assert.equal(await pay.heldPayFloorActive(t.sb), false, `${variant}: the floor is not active`);
        const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
        said(out.message);
        assert.equal(out.ok, true, out.error);
        assert.equal(t.calls.siCreate.length, 1, 'the OK itself is recorded');
        assert.equal(t.calls.topups.length, 0, `${variant}, ${bookings.length} payout(s): nothing is pulled from the bank`);
        assert.equal(out.message, 'Bank pulls are allowed. The bank transfer waits until Stripe keeps Easer pay back from your bank deposits.');
        assert.equal(t.rows().length, bookings.length, 'no row is written');
      }
      // Enter deposits takes the same path once Stripe accepts the deposits.
      const t = setup({
        bookings: [ana], funding: [refusedRowFor(ana, 1, MANDATE, NOW - 2 * H)], available: 0,
        tables: { platform_held_pay_floor: floor.map(r => ({ ...r })) },
        siCreate: () => ({ status: 'requires_action', mandate: 'mandate_md1', next_action: { type: 'verify_with_microdeposits', verify_with_microdeposits: { arrival_date: sec(NOW + 24 * H), microdeposit_type: 'amounts' } } }),
        verify: () => ({ status: 'succeeded', next_action: null }),
      });
      await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
      const verified = await pay.verifyBankPulls(t.sb, t.stripe, { now: NOW, amounts: '0.32 0.45' });
      said(verified.message);
      assert.equal(verified.status, 'active', verified.error);
      assert.equal(t.calls.topups.length, 0, `${variant}: Enter deposits pulls nothing either`);
    } finally {
      process.env.HELD_PAY_FLOOR_ENABLED = 'true';
    }
  }
  // The floor is read in the press and handed on, never a literal true.
  const easer = read('api/_easer-pay-in-stripe.js');
  const fn = easer.slice(easer.indexOf('async function fundAfterBankPulls'), easer.indexOf('export async function allowBankPulls'));
  assert.match(fn, /const floorActive = await heldPayFloorActive\(sb\);/);
  assert.doesNotMatch(fn, /floorActive:\s*true/, 'retryTopup\'s own floor check is never skipped');
});

// ── R2 (with F5, F6) ────────────────────────────────────────────────────────
await rule('R2', 'a Stripe read that failed is never "no OK", "no bank" or "confirming": unchecked, nothing created, press again', async () => {
  // (a) F6: before migration 146, the OK exists in Stripe and the payouts list fails once.
  {
    const { luis, funding } = luisCase();
    const t = setup({ bookings: [luis], funding, siSeed: okInStripe(), failOn: NO_TABLE });
    const control = await bank.readTopupFundingSource(t.sb, t.stripe, { now: NOW });
    assert.equal(control.state, 'active', 'control: a readable Stripe finds the OK');
    t.stripe.payouts.list = async () => { throw noAnswer(); };
    const src = await bank.readTopupFundingSource(t.sb, t.stripe, { now: NOW });
    assert.deepEqual([src.ok, src.state, src.unanswered, src.needsMigration], [false, 'unchecked', true, true], 'not "none"');
    const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
    assert.equal(loaded.ok, true, loaded.error);
    for (const a of loaded.alerts) said(a.message);
    assert.ok(!loaded.alerts.some(a => a.action === 'allow_bank_pulls'), 'no Allow bank pulls button for an OK that exists');
    assert.ok(!loaded.alerts.some(a => /does not have your OK|Allow bank pulls/.test(a.message)));
    const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
    said(card.bankPulls.sentence, card.bankPulls.value);
    assert.deepEqual([card.bankPulls.state, card.bankPulls.value, card.bankPulls.action], ['unchecked', 'Unknown', null]);
    const top = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
    assert.deepEqual(top.skipped.map(s => s.why), ['bank_pulls_unchecked'], 'the hourly run logs "could not be read", never "none"');
    // Pressed anyway: nothing is created while it is not known whether one exists.
    const press = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
    said(press.error);
    assert.deepEqual([press.ok, press.status, press.error], [false, 'unanswered', 'Stripe did not answer. Press Allow bank pulls again in a minute.']);
    assert.equal(t.calls.siCreate.length, 0, 'no second mandate for the same bank');
  }
  // (b) Migration 146 applied, no row yet, the payouts list times out and no
  // refusal names a bank: Stripe did not answer, never "no bank".
  {
    const b = waiting({ ref: 'AAE-NB' });
    const t = setup({ bookings: [b], funding: [refusedRowFor(b, 1, UNVERIFIED, NOW - 3 * H)] });
    t.stripe.payouts.list = async () => { throw noAnswer(); };
    const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
    said(out.error);
    assert.deepEqual([out.ok, out.status, out.error], [false, 'unanswered', 'Stripe did not answer. Press Allow bank pulls again in a minute.']);
    const audit = t.sb.db.financial_event_audit.find(a => a.event_type === 'easer_pay_topup_mandate_requested');
    assert.deepEqual([audit.status, audit.metadata.outcome], ['failed', 'unanswered']);
    assert.doesNotMatch(audit.error, /No bank account/, 'the audit invents no cause either');
    assert.equal(t.calls.siCreate.length, 0);
  }
  // (c) F5: the bank is found, then its PaymentMethod read gets no answer.
  {
    const { luis, funding } = luisCase();
    const t = setup({ bookings: [luis], funding });
    t.stripe.paymentMethods.retrieve = async () => { throw noAnswer('socket hang up'); };
    const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
    said(out.error);
    assert.deepEqual([out.status, out.error], ['unanswered', 'Stripe did not answer. Press Allow bank pulls again in a minute.']);
    assert.equal(t.calls.siCreate.length, 0);
  }
  // (d) The mandate cannot be read: unchecked, never "confirming".
  {
    const { luis, funding } = luisCase();
    const t = setup({ bookings: [luis], funding, siSeed: okInStripe(), failOn: NO_TABLE });
    t.stripe.mandates.retrieve = async () => { throw noAnswer(); };
    const src = await bank.readTopupFundingSource(t.sb, t.stripe, { now: NOW });
    assert.deepEqual([src.ok, src.state], [false, 'unchecked']);
    const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
    for (const a of loaded.alerts) said(a.message);
    assert.ok(!loaded.alerts.some(a => /confirming/i.test(a.message)), 'Stripe never said it was confirming');
    // A stored "confirming" that Stripe cannot be asked about is unchecked too.
    const t2 = setup({ bookings: [luis], funding, source: [activeRow({ status: 'confirming', mandate_status: 'pending', activated_at: null })] });
    t2.stripe.setupIntents.retrieve = async () => { throw noAnswer(); };
    const stored = await bank.readTopupFundingSource(t2.sb, t2.stripe, { now: NOW });
    assert.deepEqual([stored.ok, stored.state], [false, 'unchecked']);
  }
  // Control: Stripe answered and has no USD bank payout: "no bank" stands.
  {
    const t = setup({ bookings: [waiting({ ref: 'AAE-NB2' })], funding: [] });
    t.stripe.payouts.list = async () => ({ data: [] });
    assert.equal((await pay.allowBankPulls(t.sb, t.stripe, { now: NOW })).status, 'no_bank');
  }
});

// ── R3 (with F3) ────────────────────────────────────────────────────────────
await rule('R3', 'the press never pulls again for a payout whose bank returned a pull; it names Try again now', async () => {
  // seq 1 arrived and the bank returned it (T-2h) after seq 2 was asked
  // (T-30h) and refused for "no mandate".
  const history = (b) => [returnedRowFor(b, 1, { askedAt: NOW - 100 * H, returnedAt: NOW - 2 * H }), refusedRowFor(b, 2, MANDATE, NOW - 30 * H)];
  const ret = waiting({ ref: 'AAE-RET3' });
  // Control: with bank pulls allowed, the hourly run asks nothing.
  const a = setup({ bookings: [ret], funding: history(ret), source: [activeRow({ activated_at: iso(NOW - H) })] });
  const plan = await pay.planAndCreateTopups(a.sb, a.stripe, { now: NOW });
  assert.deepEqual(plan.skipped.map(s => [s.ref, s.bookingId, s.why]), [['AAE-RET3', ret.id, 'not_retried']], 'the skip names its booking');
  assert.equal(a.calls.topups.length, 0);

  const t = setup({ bookings: [ret], funding: history(ret) });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.message);
  assert.equal(out.message, 'Bank pulls are allowed. Press Try again now in Live Ops for AAE-RET3.');
  assert.equal(t.calls.topups.length, 0, 'no pull the owner did not ask for');
  assert.ok(!t.sb.db.financial_event_audit.some(x => x.event_type === 'easer_pay_topup_retry_requested'), 'Try again now was not run for it');
  // Pressed again with bank pulls already allowed: the same.
  const again = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW + 60000 });
  said(again.message);
  assert.equal(again.message, 'Bank pulls were already allowed. Press Try again now in Live Ops for AAE-RET3.');
  assert.equal(t.calls.topups.length, 0);

  // Outside the hourly run (account not ready): the same rule.
  const ana = waiting({ ref: 'AAE-ANA3', assembler_name: 'Ana', connect_transfer_last_error: pay.CONNECT_NOT_READY_TEXT, connect_transfer_waiting_since: null });
  const t2 = setup({ bookings: [ana], funding: history(ana), available: 0 });
  const out2 = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  said(out2.message);
  assert.equal(out2.message, 'Bank pulls are allowed. Press Try again now in Live Ops for AAE-ANA3.');
  assert.equal(t2.calls.topups.length, 0);

  // Every skip the planner writes names its booking, so the press can tell
  // which payouts the hourly run's pass already answered for.
  const easer = read('api/_easer-pay-in-stripe.js');
  const planner = easer.slice(easer.indexOf('async function runTopupPlanner'), easer.indexOf('export function approvedSendCents'));
  const pushes = [...planner.matchAll(/out\.skipped\.push\(\{([^}]*)\}/g)].map(m => m[1]);
  assert.ok(pushes.length >= 8, `sanity: the planner's skips were found (${pushes.length})`);
  for (const p of pushes) assert.match(p, /bookingId|\.\.\.entry/, `a skip without its booking: ${p.slice(0, 80)}`);
  const maps = [...planner.matchAll(/out\.skipped = planned\.map\(b => \(\{([^}]*)\}/g)].map(m => m[1]);
  assert.ok(maps.length >= 3);
  for (const m of maps) assert.match(m, /bookingId: b\.id/);
});

// ── R4 (with F2) ────────────────────────────────────────────────────────────
await rule('R4', 'with bank pulls allowed no screen names Allow bank pulls; a payout the bank returned names Try again now', async () => {
  const ret = waiting({ ref: 'AAE-RB', assembler_name: 'Bo' });
  const returned = returnedRowFor(ret, 1, { askedAt: NOW - 100 * H, returnedAt: NOW - 2 * H });
  for (const reason of [MANDATE, UNVERIFIED]) {
    const funding = [{ ...returned }, refusedRowFor(ret, 2, reason, NOW - 30 * H)];
    const t = setup({ bookings: [ret], funding, source: [activeRow({ activated_at: iso(NOW - H) })] });
    const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
    assert.equal(loaded.ok, true, loaded.error);
    for (const a of loaded.alerts) said(a.message);
    assert.ok(!loaded.alerts.some(a => a.action === 'allow_bank_pulls'));
    assert.ok(!loaded.alerts.some(a => /Allow bank pulls/.test(a.message)), 'the step names a button that exists');
    const refused = loaded.alerts.find(a => a.type === 'easer_pay_topup_refused');
    assert.equal(refused.action, 'retry_easer_pay_topup');
    assert.match(refused.message, /Your bank returned the \$100\.00 moved earlier, so nothing is asked again by itself\. Try again now in Live Ops asks Stripe again\./);
    const line = await pay.loadBookingFundingLine(t.sb, t.stripe, ret.id);
    said(line.line);
    assert.doesNotMatch(line.line, /Allow bank pulls/);
    assert.match(line.line, /Try again now in Live Ops asks Stripe again\./);
    const preview = await pay.previewReleaseFunding(t.sb, t.stripe, ret, { now: NOW });
    said(preview.topupNext);
    assert.equal(preview.topup, 'try_again');
    assert.doesNotMatch(preview.topupNext, /Allow bank pulls/);
    assert.match(preview.topupNext, /Try again now in Live Ops asks Stripe again\./);
    const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
    assert.deepEqual([card.bankPulls.value, card.bankPulls.action], ['Allowed', null]);
  }
  // The rule itself: the refusal's step is named only while it still stands.
  const history = [returned, refusedRowFor(ret, 2, MANDATE, NOW - 30 * H)];
  const ctx = { now: NOW, topupEnabled: true, floorActive: true, retryHours: 24, history };
  assert.equal(pay.topupNextSentence(history[1], { ...ctx, bankPulls: { ok: true, state: 'active', paymentMethodId: BA, activatedAt: iso(NOW - H) } }),
    'Your bank returned the $100.00 moved earlier, so nothing is asked again by itself. Try again now in Live Ops asks Stripe again.');
  assert.match(pay.topupNextSentence(history[1], { ...ctx, bankPulls: { ok: true, state: 'none' } }), /Press Allow bank pulls in Live Ops\./, 'control: not allowed yet, the step stands');
});

// ── R5 ──────────────────────────────────────────────────────────────────────
await rule('R5', 'the consent record\'s address is a keyed hash: hashing every address does not read it back', async () => {
  const ip = '203.0.113.9';
  const press = async () => {
    const { luis, funding } = luisCase();
    const t = setup({ bookings: [luis], funding });
    await pay.allowBankPulls(t.sb, t.stripe, { now: NOW, consent: { ip, userAgent: 'Owner browser' } });
    return t.sb.db.financial_event_audit.find(a => a.event_type === 'easer_pay_topup_mandate_requested').metadata.ipHash;
  };
  const stored = await press();
  assert.equal(stored, createHmac('sha256', CONSENT_SECRET).update(`topup-mandate:${ip}`).digest('hex').slice(0, 32), 'an HMAC under the server\'s consent key');
  // The reviewer's attack: an unkeyed sha256 of every address in the /24,
  // with and without a prefix, never matches.
  for (let d = 0; d < 256; d++) {
    for (const prefix of ['', 'topup-mandate:', 'aae-topup-mandate:']) {
      const h = createHash('sha256').update(`${prefix}203.0.113.${d}`).digest('hex');
      assert.ok(!h.startsWith(String(stored).slice(0, 16)), `an unkeyed hash of 203.0.113.${d} matched`);
    }
  }
  // No key anywhere: nothing is stored, never an unkeyed hash.
  const saved = Object.fromEntries(CONSENT_SECRET_KEYS.map(k => [k, process.env[k]]));
  for (const k of CONSENT_SECRET_KEYS) delete process.env[k];
  try {
    assert.equal(await press(), null);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  }
  const mod = read('api/_topup-bank-mandate.js');
  const fn = mod.slice(mod.indexOf('function consentHash('), mod.indexOf('function minuteKey('));
  assert.match(fn, /createHmac\('sha256', String\(secret\)\)/);
  assert.doesNotMatch(fn, /createHash\(/);
});

// ── F1 ──────────────────────────────────────────────────────────────────────
await rule('F1', 'while bank pulls are not allowed, a bank return keeps its own alert and each folded payout keeps its own next button', async () => {
  // AAE-RET: seq 1 returned by the bank after seq 2 was asked; seq 2 arrived;
  // Stripe is still short. AAE-BIG: over the cap, waiting for Approve.
  const ret = waiting({ ref: 'AAE-RET', assembler_name: 'Ana', assembler_due: 60000 });
  const returned = returnedRowFor(ret, 1, { amount: 20000, askedAt: NOW - 100 * H, returnedAt: NOW - 2 * H });
  const arrived = {
    id: `f-${ret.id}-2`, booking_id: ret.id, seq: 2, due_cents: 60000, amount_cents: 20000, available_cents_at_request: 0,
    status: 'succeeded', stripe_topup_id: `tu_${ret.id}_2`, idempotency_key: `easer-pay-topup-${ret.id}-2`, failure_code: null, failure_message: null,
    created_at: iso(NOW - 50 * H), updated_at: iso(NOW - 40 * H), resolved_at: null,
  };
  const big = waiting({ ref: 'AAE-BIG', assembler_name: 'Bo', assembler_due: 150000 });
  const waitsOk = (b) => ({
    id: `f-${b.id}-1`, booking_id: b.id, seq: 1, due_cents: 150000, amount_cents: 148000, available_cents_at_request: 2000,
    status: 'needs_owner_ok', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-1`, created_at: iso(NOW - 3 * H), updated_at: iso(NOW - 3 * H),
  });
  const t = setup({ bookings: [ret, big], funding: [returned, arrived, waitsOk(big)] });
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  assert.equal(loaded.ok, true, loaded.error);
  for (const a of loaded.alerts) said(a.message);
  const folded = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  assert.equal(folded.action, 'allow_bank_pulls');
  assert.equal(folded.message, 'Stripe does not have your OK to pull money from your bank. This holds $2100.00 of Easer pay for AAE-BIG and AAE-RET. Press Allow bank pulls. After that, press Try again now for AAE-RET and Approve bank transfer for AAE-BIG.');
  const back = loaded.alerts.filter(a => a.type === 'easer_pay_topup_reversed');
  assert.deepEqual(back.map(a => [a.ref, a.message]), [['AAE-RET', 'Your bank returned the $200.00 moved for AAE-RET. Stripe will take it from your bank account.']], 'the return is not lost in the fold');

  // The press: the OK, nothing pulled for either, both buttons named.
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.message);
  assert.equal(out.message, 'Bank pulls are allowed. Press Approve bank transfer in Live Ops for AAE-BIG. Press Try again now in Live Ops for AAE-RET.');
  assert.equal(t.calls.topups.length, 0);
  const after = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  for (const a of after.alerts) said(a.message);
  assert.deepEqual(after.alerts.filter(a => a.ref === 'AAE-BIG').map(a => a.action), ['approve_easer_pay_topup'], 'then each payout shows its own button');
  assert.ok(after.alerts.some(a => a.ref === 'AAE-RET' && a.action === 'retry_easer_pay_topup'));

  // Outside the hourly run (account not ready), a transfer waiting for Approve is named too.
  const ana = waiting({ ref: 'AAE-ANAOK', assembler_name: 'Ana', connect_transfer_last_error: pay.CONNECT_NOT_READY_TEXT, connect_transfer_waiting_since: null, assembler_due: 150000 });
  const t2 = setup({ bookings: [ana], funding: [waitsOk(ana)], available: 0 });
  const out2 = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  said(out2.message);
  assert.equal(out2.message, 'Bank pulls are allowed. Press Approve bank transfer in Live Ops for AAE-ANAOK.');
  assert.equal(t2.calls.topups.length, 0);
});

// ── F4 ──────────────────────────────────────────────────────────────────────
await rule('F4', 'a refused OK shows the part of Stripe\'s answer that can be shown, and the step that changes the answer', async () => {
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding, siCreate: () => { throw refusal('Your account cannot currently make live charges.'); } });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.error);
  const WORDS = 'Stripe did not accept your OK to pull from your bank. Stripe said: Your account cannot currently make live charges.';
  const STEP = 'Ask Stripe support what it needs, then press Allow bank pulls.';
  assert.equal(out.error, `${WORDS} ${STEP}`);
  assert.equal(t.calls.siCreate.length, 2, 'the explicit form and the guide\'s own form, once each');
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  const alert = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  said(alert.message);
  assert.equal(alert.message, `${WORDS} This holds Luis's $352.37 for AAE-JMVJPSQXFJ. ${STEP}`);
  const card = await pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
  said(card.bankPulls.sentence, card.bankPulls.step);
  assert.equal(card.bankPulls.sentence, WORDS);
  // Nothing showable: the fact alone, never a cause made up.
  const v = pay.bankPullsVerdict({ state: 'needs_owner', reason: 'refused', lastError: `Request req_9z8y7x failed for ${BA}. See https://stripe.com/docs.` });
  said(v.sentence, v.step);
  assert.equal(v.sentence, 'Stripe did not accept your OK to pull from your bank.');
  // The bare step that gets the same answer again is never the one offered.
  for (const text of [out.error, alert.message, v.step]) assert.doesNotMatch(text, /(?:^|\. )Press Allow bank pulls\.$/);
});

// ── F7 ──────────────────────────────────────────────────────────────────────
await rule('F7', 'a press Stripe is still confirming promises nothing it cannot keep', async () => {
  const ana = waiting({ ref: 'AAE-ANA7', assembler_name: 'Ana', connect_transfer_last_error: pay.CONNECT_NOT_READY_TEXT, connect_transfer_waiting_since: null });
  const t = setup({ bookings: [ana], funding: [refusedRowFor(ana, 1, MANDATE, NOW - 2 * H)], available: 0, siCreate: () => ({ status: 'succeeded', mandate: 'mandate_pend' }) });
  t.stripe.mandateStore.set('mandate_pend', { id: 'mandate_pend', status: 'pending' });
  const out = await pay.allowBankPulls(t.sb, t.stripe, { now: NOW });
  said(out.message);
  assert.deepEqual([out.ok, out.status, out.message], [true, 'confirming', 'Stripe is confirming your OK to pull from your bank.']);
  assert.equal(t.calls.topups.length, 0);
  // Stripe finishes. The hourly run does not reach Ana; Live Ops names her own button.
  t.stripe.mandateStore.set('mandate_pend', { id: 'mandate_pend', status: 'active' });
  await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW + H });
  assert.equal(t.calls.topups.length, 0);
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW + H, stripe: t.stripe });
  for (const a of loaded.alerts) said(a.message);
  assert.equal(loaded.alerts.find(a => a.ref === 'AAE-ANA7')?.action, 'retry_easer_pay_topup');

  // Accepted, and the mandate could not be read back: no promise either.
  const t2 = setup({ bookings: [ana], funding: [refusedRowFor(ana, 1, MANDATE, NOW - 2 * H)], available: 0 });
  t2.stripe.mandates.retrieve = async () => { throw noAnswer(); };
  const out2 = await pay.allowBankPulls(t2.sb, t2.stripe, { now: NOW });
  said(out2.message);
  assert.deepEqual([out2.ok, out2.status, out2.message], [true, 'confirming', 'Stripe accepted your OK. Whether it may pull from your bank yet could not be checked just now. Refresh Live Ops in a minute.']);
  assert.equal(t2.source()[0].status, 'confirming', 'read again next time');
  const next = await bank.readTopupFundingSource(t2.sb, t2.stripe, { now: NOW + 60000 });
  assert.equal(next.state, 'unchecked', 'still unread: not known, never "confirming"');
  for (const text of [out.message, out2.message]) assert.doesNotMatch(text, /once Stripe is done|is asked for/);
});

// ── F8 ──────────────────────────────────────────────────────────────────────
await rule('F8', 'a bank state that could not be read never says it holds a payout', async () => {
  const a = waiting({ ref: 'AAE-U1' });
  const b = waiting({ ref: 'AAE-U2', assembler_name: null });
  const unreadable = { platform_topup_funding_source: { select: { code: '08006', message: 'connection reset' } } };
  for (const [bookings, words] of [
    [[a], 'Luis\'s $352.37 for AAE-U1 waits for money from your bank.'],
    [[b], 'The Easer\'s $352.37 for AAE-U2 waits for money from your bank.'],
    [[a, b], '$704.74 of Easer pay for AAE-U1 and AAE-U2 waits for money from your bank.'],
  ]) {
    const t = setup({ bookings, funding: bookings.map(x => refusedRowFor(x, 1, MANDATE, NOW - 3 * H)), source: [activeRow()], failOn: unreadable });
    const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
    assert.equal(loaded.ok, true, loaded.error);
    const alert = loaded.alerts.find(x => x.type === 'easer_pay_bank_pulls');
    said(alert.message);
    assert.equal(alert.message, `Whether Stripe may pull from your bank could not be checked just now. ${words}`);
    assert.doesNotMatch(alert.message, /\bholds\b/);
    assert.equal(alert.severity, 'medium');
    assert.notEqual(alert.action, 'allow_bank_pulls');
  }
});

// ── BG: a covered payout is never reported as waiting on bank pulls ─────────
// 2026-12-21, AAE-JMVJPSQXFJ: Stripe had $20.00 of Luis's $352.37, and the
// owner's Add funds of $332.37 (14:54 UTC) was pending, expected Dec 29, with
// no balance transaction yet. Bank pulls were never allowed. The 20:30 run
// read the bank first and logged "top-up not made, Stripe may not pull from
// the bank until the owner presses Allow bank pulls (none): AAE-JMVJPSQXFJ",
// for a payout the money on its way already covered. Coverage is read first;
// the bank gate holds only a payout that still needs a pull.
const addFunds = (amount = 33237) => ({
  id: 'tu_owner_add_funds', object: 'topup', status: 'pending', amount, currency: 'usd', metadata: {},
  balance_transaction: null, created: sec(NOW - 6 * H), expected_availability_date: sec(NOW + 8 * 24 * H),
});
const ownerDay = ms => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }).format(new Date(ms));
const EXPECTED = ownerDay(NOW + 8 * 24 * H);
const COVERED_BY_ADD_FUNDS = `Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest, expected ${EXPECTED}.`;
const NO_BANK_OK = 'Stripe does not have your OK to pull money from your bank.';

await rule('BG1', 'the incident: covered by money on its way, no bank OK: reported covered, the run is ok, Live Ops names nothing', async () => {
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding, stripeTopups: [addFunds()] });
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.bankPulls.state, 'none', 'the bank is still read');
  assert.deepEqual(out.skipped.map(s => [s.ref, s.why]), [[luis.ref, 'covered']], 'covered, never bank_pulls_needed');
  assert.deepEqual(out.skipped[0].need, { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 });
  assert.equal(t.calls.topups.length, 0, 'nothing is asked');
  assert.equal(t.calls.siCreate.length, 0);
  assert.equal(t.rows().length, 2, 'nothing is written');

  // The hourly run: no bank line, so ok.
  const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
  const run = await runHeldPayFloor({ sb: t.sb, stripe: t.stripe, now: NOW });
  assert.equal(run.status, 'ok', run.summary);
  assert.equal(run.summary, null);

  // Live Ops: no bank-pull alert, and no alert at all: money on its way pays
  // it, so it is listed under Waiting on the bank with what covers it and
  // when, and the stale refusal is history (2026-12-21, COVERED-PAYOUT-NOT-AN-ALARM).
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  assert.equal(loaded.ok, true, loaded.error);
  for (const a of [...loaded.alerts, ...loaded.waitingOnBank]) said(a.message);
  assert.deepEqual(loaded.alerts.filter(a => a.type === 'easer_pay_bank_pulls'), [], 'no alert names a payout the bank does not hold');
  assert.deepEqual(loaded.alerts.filter(a => String(a.ref).split(', ').includes(luis.ref)), [], 'nothing waits on the owner');
  const mine = loaded.waitingOnBank.filter(a => a.ref === luis.ref);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].message, `Luis's $352.37 for AAE-JMVJPSQXFJ is approved. ${COVERED_BY_ADD_FUNDS} Luis is paid when the money on its way arrives.`);
  assert.equal(mine[0].action, 'review_timeline', 'no Allow bank pulls button on it');
  assert.doesNotMatch(mine[0].message, /Allow bank pulls|does not have your OK|did not move/);

  // The booking line says what covers it too.
  const line = await pay.loadBookingFundingLine(t.sb, t.stripe, luis.id);
  said(line.line);
  assert.match(line.line, new RegExp(`\\. ${COVERED_BY_ADD_FUNDS.replace(/[$.]/g, m => `\\${m}`)} Nothing else is asked\\.$`));
  assert.doesNotMatch(line.line, /Allow bank pulls|did not move/);

  // Try again now: covered is an answer, never "press Allow bank pulls" and
  // never an error (TOPUP-RETRY-COVERED-ANSWER).
  const retried = await pay.retryTopup(t.sb, t.stripe, luis.id, 'owner', { now: NOW });
  said(retried.message, retried.error);
  assert.deepEqual([retried.ok, retried.status], [true, 'covered']);
  assert.notEqual(retried.bankPulls, true);
  assert.equal(retried.message, `Nothing was moved. ${COVERED_BY_ADD_FUNDS} Luis is paid when the money on its way arrives.`);

  // The Resume preview.
  const preview = await pay.previewReleaseFunding(t.sb, t.stripe, luis, { now: NOW });
  said(preview.topupNext);
  assert.deepEqual([preview.topup, preview.topupNext], ['covered', `${COVERED_BY_ADD_FUNDS} Nothing else is asked. Luis is paid when the money on its way arrives.`]);
  // The Resume message (api/_payout-pause.js) reads that route.
  const resumed = resumeTiming(luis, { now: NOW, funding: preview });
  said(resumed);
  assert.equal(resumed, `Stripe has $20.00 of the $352.37. ${preview.topupNext}`);
  assert.doesNotMatch(resumed, /Allow bank pulls/);
  assert.equal(t.calls.topups.length, 0);
  assert.equal(t.rows().length, 2);

  // The same payout with no bank transfer of its own yet.
  const fresh = waiting({ ref: 'AAE-FRESH' });
  const t2 = setup({ bookings: [fresh], stripeTopups: [addFunds()] });
  const out2 = await pay.planAndCreateTopups(t2.sb, t2.stripe, { now: NOW });
  assert.deepEqual(out2.skipped.map(s => [s.ref, s.why]), [[fresh.ref, 'covered']]);
  const run2 = await runHeldPayFloor({ sb: t2.sb, stripe: t2.stripe, now: NOW });
  assert.equal(run2.status, 'ok', run2.summary);
  const loaded2 = await pay.loadEaserPayAlerts(t2.sb, { now: NOW, stripe: t2.stripe });
  for (const a of [...loaded2.alerts, ...loaded2.waitingOnBank]) said(a.message);
  assert.deepEqual(loaded2.alerts, [], 'never an alert that turns critical with age');
  assert.deepEqual(loaded2.waitingOnBank.map(a => [a.type, a.action, a.message]), [['easer_payout_waiting_on_bank', 'review_timeline',
    `Luis's $352.37 for AAE-FRESH is approved. ${COVERED_BY_ADD_FUNDS} Luis is paid when the money on its way arrives.`]]);
  const line2 = await pay.loadBookingFundingLine(t2.sb, t2.stripe, fresh.id);
  said(line2.line);
  assert.doesNotMatch(line2.line, /Allow bank pulls|does not have your OK/);
});

await rule('BG2', 'the same, short by $100.00: the payout waits on bank pulls and every screen names it', async () => {
  const { luis, funding } = luisCase();
  luis.assembler_due = 45237;
  const t = setup({ bookings: [luis], funding, stripeTopups: [addFunds()] });
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.skipped.map(s => [s.ref, s.why]), [[luis.ref, 'bank_pulls_needed']]);
  assert.equal(t.calls.topups.length, 0);
  assert.equal(t.rows().length, 2);

  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  assert.equal(loaded.ok, true, loaded.error);
  const alert = loaded.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  said(alert.message);
  assert.equal(alert.message, `${NO_BANK_OK} This holds Luis's $452.37 for AAE-JMVJPSQXFJ. Press Allow bank pulls.`);
  assert.deepEqual([alert.severity, alert.action, alert.rows.map(r => r.ref)], ['critical', 'allow_bank_pulls', [luis.ref]]);

  const retried = await pay.retryTopup(t.sb, t.stripe, luis.id, 'owner', { now: NOW });
  said(retried.error);
  assert.equal(retried.bankPulls, true);
  assert.equal(retried.error, `Nothing was moved. ${NO_BANK_OK} Press Allow bank pulls in Live Ops.`);
  assert.equal(t.calls.topups.length, 0);

  // The hourly run names it (last: it also sets the minimum balance, which
  // this fake refuses above $372.37).
  const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
  const run = await runHeldPayFloor({ sb: t.sb, stripe: t.stripe, now: NOW });
  assert.equal(run.status, 'partial');
  assert.match(run.summary, /top-up not made, Stripe may not pull from the bank until the owner presses Allow bank pulls \(none\): AAE-JMVJPSQXFJ/);
  assert.equal(t.calls.topups.length, 0);
});

await rule('BG3', 'Approve with no bank OK: covered says covered; short says what to press', async () => {
  const okRowFor = (b, amount) => ({
    id: `f-${b.id}-1`, booking_id: b.id, seq: 1, due_cents: Number(b.assembler_due), amount_cents: amount, available_cents_at_request: 2000,
    status: 'needs_owner_ok', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-1`,
    failure_code: null, failure_message: null, created_at: iso(NOW - 5 * H), updated_at: iso(NOW - 5 * H), resolved_at: null,
  });
  const covered = waiting({ ref: 'AAE-OKC' });
  const t = setup({ bookings: [covered], funding: [okRowFor(covered, 33237)], stripeTopups: [addFunds()] });
  const approved = await pay.approveTopup(t.sb, t.stripe, covered.id, 'owner', { now: NOW });
  said(approved.message, approved.error);
  assert.equal(approved.ok, true, approved.error);
  assert.equal(approved.status, 'covered');
  assert.equal(approved.message, `Nothing was moved. ${COVERED_BY_ADD_FUNDS} Luis is paid when the money on its way arrives.`);
  assert.equal(t.calls.topups.length, 0);
  assert.equal(t.rows()[0].status, 'needs_owner_ok', 'nothing is written without the bank OK');
  const loaded = await pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
  for (const a of [...loaded.alerts, ...loaded.waitingOnBank]) said(a.message);
  assert.deepEqual(loaded.alerts.filter(a => a.type === 'easer_pay_bank_pulls'), []);
  // Money on its way pays it: no question for the owner, listed apart.
  assert.equal(loaded.alerts.find(a => a.ref === covered.ref), undefined);
  const own = loaded.waitingOnBank.find(a => a.ref === covered.ref);
  assert.deepEqual([own.type, own.action], ['easer_payout_waiting_on_bank', 'review_timeline']);
  assert.equal(own.message, `Luis's $352.37 for AAE-OKC is approved. ${COVERED_BY_ADD_FUNDS} Luis is paid when the money on its way arrives.`);

  const short = waiting({ ref: 'AAE-OKS', assembler_due: 45237 });
  const t2 = setup({ bookings: [short], funding: [okRowFor(short, 43237)], stripeTopups: [addFunds()] });
  const refusedOk = await pay.approveTopup(t2.sb, t2.stripe, short.id, 'owner', { now: NOW });
  said(refusedOk.error);
  assert.deepEqual([refusedOk.ok, refusedOk.bankPulls], [false, true]);
  assert.equal(refusedOk.error, `Nothing was moved. ${NO_BANK_OK} Press Allow bank pulls in Live Ops.`);
  assert.equal(t2.calls.topups.length, 0);
});

await rule('BG4', 'with bank pulls allowed, a refusal only the owner fixes never names a covered payout', async () => {
  // The OK came first; Stripe then refused a pull with it (topupRetryState
  // 'bank'). The owner's Add funds covers the payout since.
  const b = waiting({ ref: 'AAE-AFTER' });
  const refused = { ...refusedRowFor(b, 1, MANDATE, NOW - 3 * H), idempotency_key: `easer-pay-topup-${b.id}-1-${BA}` };
  const source = { ok: true, state: 'active', paymentMethodId: BA, activatedAt: iso(NOW - 24 * H) };
  assert.equal(pay.topupRetryState([refused], { now: NOW, retryHours: 24, source }).state, 'bank');
  const t = setup({ bookings: [b], funding: [refused], stripeTopups: [addFunds()] });
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW, source });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.skipped.map(s => [s.ref, s.why]), [[b.ref, 'covered']]);
  assert.equal(t.calls.topups.length, 0);
  // Short: the refusal still holds it.
  const s = waiting({ ref: 'AAE-AFTER2', assembler_due: 45237 });
  const t2 = setup({ bookings: [s], funding: [{ ...refusedRowFor(s, 1, MANDATE, NOW - 3 * H), idempotency_key: `easer-pay-topup-${s.id}-1-${BA}` }], stripeTopups: [addFunds()] });
  const out2 = await pay.planAndCreateTopups(t2.sb, t2.stripe, { now: NOW, source });
  assert.deepEqual(out2.skipped.map(x => [x.ref, x.why, x.reason]), [[s.ref, 'bank_pulls_needed', 'mandate_missing']]);
  assert.equal(t2.calls.topups.length, 0);
});

await rule('BG5', 'Stripe unread or a top-up Stripe did not place: still fail closed, never covered', async () => {
  const { luis, funding } = luisCase();
  const t = setup({ bookings: [luis], funding, stripeTopups: [addFunds()] });
  t.stripe.topups.list = async () => { throw new Error('connection reset'); };
  const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.deepEqual(out.skipped.map(s => [s.why, s.error]), [['stripe_unreadable', 'connection reset']]);
  const unsaid = { ...addFunds(), id: 'tu_unsaid', status: 'succeeded', expected_availability_date: null };
  const t2 = setup({ bookings: [luis], funding, stripeTopups: [unsaid] });
  const out2 = await pay.planAndCreateTopups(t2.sb, t2.stripe, { now: NOW });
  assert.deepEqual(out2.skipped.map(s => [s.why, s.error]), [['stripe_unreadable', 'Stripe did not say whether top-up tu_unsaid has reached the balance']]);
  // Live Ops agrees: whether a pull is still needed is not known, so no
  // payout is named as held by the bank, with or without a transfer of its own.
  const okRow = { id: 'f-okw-1', booking_id: 'okw', seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'needs_owner_ok',
    stripe_topup_id: null, idempotency_key: 'easer-pay-topup-okw-1', failure_code: null, failure_message: null, created_at: iso(NOW - 5 * H), updated_at: iso(NOW - 5 * H), resolved_at: null };
  for (const [bookings, rows] of [[[luis], funding], [[waiting({ ref: 'AAE-NOROW' })], []], [[waiting({ id: 'okw', ref: 'AAE-OKW' })], [okRow]]]) {
    const t4 = setup({ bookings, funding: rows, stripeTopups: [addFunds()] });
    t4.stripe.topups.list = async () => { throw new Error('connection reset'); };
    const loaded = await pay.loadEaserPayAlerts(t4.sb, { now: NOW, stripe: t4.stripe });
    assert.equal(loaded.ok, true, loaded.error);
    for (const a of loaded.alerts) said(a.message);
    assert.deepEqual(loaded.alerts.filter(a => a.type === 'easer_pay_bank_pulls'), [], bookings[0].ref);
    const own = loaded.alerts.find(a => a.ref === bookings[0].ref);
    assert.match(own.message, /Stripe could not be checked just now\./, bookings[0].ref);
    assert.doesNotMatch(own.message, /Allow bank pulls|does not have your OK|covers/);
    assert.notEqual(own.action, 'allow_bank_pulls');
  }
  // The bank is read once per run, whatever the coverage says.
  let reads = 0;
  const t3 = setup({ bookings: [luis, waiting({ ref: 'AAE-ONE' })], funding, stripeTopups: [addFunds()] });
  const realFrom = t3.sb.from.bind(t3.sb);
  t3.sb.from = (table) => { if (table === 'platform_topup_funding_source') reads++; return realFrom(table); };
  await pay.planAndCreateTopups(t3.sb, t3.stripe, { now: NOW });
  assert.equal(reads, 1, 'one read of the bank OK per run');
});

await rule('BG6', 'Stripe\'s balance unread: nothing asked, never covered or held by the bank, the owner reads our words', async () => {
  const STRIPE_TEXT = 'An error occurred with our connection to Stripe. Request was retried 2 times.';
  const BALANCE_UNREAD = 'Nothing was moved. Stripe\'s balance could not be read. Try again in a minute.';
  const unread = (t) => { t.stripe.balance.retrieve = async () => { throw noAnswer(STRIPE_TEXT); }; return t; };
  const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
  const active = { ok: true, state: 'active', paymentMethodId: BA, activatedAt: iso(NOW - 24 * H) };
  // No bank OK (production today) and bank pulls allowed; covered by the Add
  // funds and short: one answer, since without the balance neither is known.
  for (const [label, source, due] of [['no OK, covered', undefined, 35237], ['no OK, short', undefined, 45237], ['allowed, covered', active, 35237], ['allowed, short', active, 45237]]) {
    const { luis, funding } = luisCase();
    luis.assembler_due = due;
    const t = unread(setup({ bookings: [luis], funding, stripeTopups: [addFunds()] }));
    const out = await pay.planAndCreateTopups(t.sb, t.stripe, { now: NOW, source });
    assert.equal(out.ok, true, `${label}: ${out.error}`);
    assert.deepEqual(out.skipped.map(s => [s.ref, s.why, s.error]), [[luis.ref, 'balance_unreadable', STRIPE_TEXT]], label);
    const retried = await pay.retryTopup(t.sb, t.stripe, luis.id, 'owner', { now: NOW, source });
    said(retried.error);
    assert.deepEqual([retried.ok, retried.bankPulls, retried.error], [false, undefined, BALANCE_UNREAD], label);
    assert.equal(t.calls.topups.length, 0, `${label}: nothing is asked`);
    assert.equal(t.rows().length, 2, `${label}: nothing is written`);
  }

  // Approve: the same words; the row keeps waiting for the OK.
  const b = waiting({ ref: 'AAE-OKU' });
  const okRow = {
    id: `f-${b.id}-1`, booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
    status: 'needs_owner_ok', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-1`,
    failure_code: null, failure_message: null, created_at: iso(NOW - 5 * H), updated_at: iso(NOW - 5 * H), resolved_at: null,
  };
  const ta = unread(setup({ bookings: [b], funding: [okRow], stripeTopups: [addFunds()] }));
  const approved = await pay.approveTopup(ta.sb, ta.stripe, b.id, 'owner', { now: NOW });
  said(approved.error);
  assert.deepEqual([approved.ok, approved.bankPulls, approved.error], [false, undefined, BALANCE_UNREAD]);
  assert.equal(ta.calls.topups.length, 0);
  assert.equal(ta.rows()[0].status, 'needs_owner_ok');

  // The hourly run names what could not be read, never the bank.
  const { luis, funding } = luisCase();
  const tc = unread(setup({ bookings: [luis], funding, stripeTopups: [addFunds()] }));
  const run = await runHeldPayFloor({ sb: tc.sb, stripe: tc.stripe, now: NOW });
  assert.equal(run.status, 'partial');
  assert.ok(run.summary.includes(`top-up not made, Stripe's balance could not be read (${STRIPE_TEXT}): AAE-JMVJPSQXFJ`), run.summary);
  assert.doesNotMatch(run.summary, /Allow bank pulls|top-ups: /);
  assert.equal(tc.calls.topups.length, 0);

  // Live Ops: no payout is named as held by the bank or as covered.
  const loaded = await pay.loadEaserPayAlerts(tc.sb, { now: NOW, stripe: tc.stripe });
  assert.equal(loaded.ok, true, loaded.error);
  for (const a of loaded.alerts) said(a.message);
  assert.deepEqual(loaded.alerts.filter(a => a.type === 'easer_pay_bank_pulls'), []);
  const own = loaded.alerts.find(a => a.ref === luis.ref);
  assert.doesNotMatch(own.message, /Allow bank pulls|does not have your OK|covers/);
  assert.notEqual(own.action, 'allow_bank_pulls');

  // Allow bank pulls: the press says the waiting pay was not asked for, and
  // when it is, whichever Stripe read failed (the balance or the list).
  for (const [label, fail] of [['balance', t => unread(t)], ['list', (t) => { t.stripe.topups.list = async () => { throw noAnswer(STRIPE_TEXT); }; return t; }]]) {
    const c = luisCase();
    const tp = fail(setup({ bookings: [c.luis], funding: c.funding }));
    const pressed = await pay.allowBankPulls(tp.sb, tp.stripe, { now: NOW });
    said(pressed.message, pressed.error);
    assert.equal(pressed.ok, true, `${label}: ${pressed.error}`);
    assert.match(pressed.message, /^Bank pulls are allowed\. Waiting Easer pay could not be asked for just now; we ask at [^.]+\.$/, label);
    assert.equal(tp.calls.topups.length, 0, label);
  }
  for (const text of ownerSaid) assert.ok(!text.includes(STRIPE_TEXT), `Stripe's text reached the owner: ${text}`);
});

// The review blocks' owner sentences pass the same scan as M10's.
await rule('M10+', 'every owner sentence from the review blocks passes M10\'s scan', async () => {
  scanOwnerSaid();
});

const failed = results.filter(r => !r.ok);
if (failed.length) {
  console.log(`\nTop-up bank mandate tests FAILED: ${failed.map(r => r.id).join(', ')}`);
  process.exit(1);
}
console.log('\nTop-up bank mandate tests passed.');

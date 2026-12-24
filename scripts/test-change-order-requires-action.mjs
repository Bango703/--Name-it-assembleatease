#!/usr/bin/env node
// A card that does not authorize extra work never strands the change order
// (P1 CHANGE-ORDER-REQUIRES-ACTION-EXIT, Chairman A7; Rule 16).
//
// Before: approval cleared the email link's token first. When Stripe answered
// that the bank needed to confirm, the code stored the PaymentIntent, kept the
// token cleared and told the customer to contact us. The link was dead, the
// owner's Withdraw refused because a PaymentIntent existed, and a new change
// order was refused while that one was pending. Nobody could move the job.
//
// Holds, through the real handlers (api/booking/change-order-approve.js and
// api/owner/change-order.js) against an in-memory database and a fake Stripe:
//   1. a bank confirmation or a decline puts the link's token back, keeps the
//      attempt on the row for Withdraw, and tells the customer what happened
//      without asking them to contact us; the owner is emailed the reason;
//   2. the link opens again and a second approval authorizes, under a new
//      idempotency key, after closing the old attempt;
//   3. Withdraw cancels the attempt in Stripe, then withdraws, with a financial
//      audit row; a second Withdraw changes nothing; a Stripe refusal leaves
//      the change order pending and says Stripe's reason;
//   4. a failure of ours (no PaymentIntent made) puts the row back as it was;
//   5. an approval in flight is neither withdrawn nor approved twice;
//   6. a hold made after the change order was withdrawn is released;
//   7. the owner dashboard, Live Ops and the request path read the state.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withCrewStandIn } from './lib/owner-crew-harness.mjs';

process.env.STRIPE_SECRET_KEY = 'sk_test_fake_never_used';

const { sha256 } = await import('../api/_payment-security.js');
const { createChangeOrderApproveHandler } = await import('../api/booking/change-order-approve.js');
const { createOwnerChangeOrderHandler } = await import('../api/owner/change-order.js');
const {
  summarizeChangeOrders, changeOrderCardNotConfirmed, loadChangeOrdersCardNotConfirmed, CHANGE_ORDER_STATUS,
} = await import('../api/booking/_change-orders.js');
const { findCustomerLanguageViolations } = await import('../api/_customer-language.js');
const { getSupabase } = await import('../api/_supabase.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const BOOKING_ID = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
const CO_ID = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';
const TOKEN = 'approval-token-for-tests';

function state(overrides = {}) {
  return {
    bookings: [{
      id: BOOKING_ID, ref: 'AAE-COEXIT', service: 'Outdoor & Playsets', status: 'confirmed', assembler_id: null,
      customer_id: null, customer_name: 'Pat Customer', customer_email: 'pat@example.test', total_price: 60404,
      payment_method_type: 'card', stripe_customer_id: 'cus_test', stripe_payment_method_id: 'pm_test',
      stripe_dispute_id: null, financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    }],
    booking_change_orders: [{
      id: CO_ID, booking_id: BOOKING_ID, description: 'Larger playset size', subtotal_cents: 30000, tax_cents: 2475, total_cents: 32475,
      status: CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL, approval_expires_at: new Date(Date.now() + 86400000).toISOString(),
      approved_at: null, stripe_payment_intent_id: null, approval_token_hash: sha256(TOKEN), booking_status_at_creation: 'confirmed',
      created_by: 'owner', created_at: '2026-12-24T10:00:00Z', ...overrides,
    }],
  };
}
const row = s => s.booking_change_orders[0];

/**
 * A Stripe stand-in. `script` is the answer to each create, in order:
 *   'requires_action' | 'requires_capture' | 'auth_error' | 'declined' | 'connection'
 * A key Stripe has answered replays that answer, as Stripe does for 24 hours.
 */
function fakeStripe(script = [], { cancelFails = false, onCreate = null } = {}) {
  const calls = { create: [], retrieve: [], cancel: [] };
  const intents = new Map();
  const answered = new Map();
  let n = 0;
  const intent = (status, params, extra = {}) => {
    n += 1;
    const pi = { id: `pi_${n}`, status, amount: params.amount, metadata: { ...params.metadata }, last_payment_error: null, ...extra };
    intents.set(pi.id, pi);
    return pi;
  };
  const stripe = {
    calls, intents,
    paymentIntents: {
      async create(params, opts = {}) {
        calls.create.push({ params, key: opts.idempotencyKey });
        if (answered.has(opts.idempotencyKey)) {
          const prior = answered.get(opts.idempotencyKey);
          if (prior.error) throw prior.error;
          return prior.pi;
        }
        if (onCreate) await onCreate();
        const step = script.shift() || 'requires_capture';
        if (step === 'connection') {
          throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' });
        }
        if (step === 'auth_error' || step === 'declined') {
          const code = step === 'auth_error' ? 'authentication_required' : 'card_declined';
          const lastError = { code, decline_code: step === 'declined' ? 'insufficient_funds' : undefined, message: 'Your card was declined.', type: 'card_error' };
          const pi = intent('requires_payment_method', params, { last_payment_error: lastError });
          const error = Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', rawType: 'card_error', code, payment_intent: pi });
          answered.set(opts.idempotencyKey, { error });
          throw error;
        }
        const pi = intent(step, params);
        answered.set(opts.idempotencyKey, { pi });
        return pi;
      },
      async retrieve(id) {
        calls.retrieve.push(id);
        const pi = intents.get(id);
        if (!pi) throw Object.assign(new Error(`No such payment_intent: '${id}'`), { type: 'StripeInvalidRequestError' });
        return { ...pi };
      },
      async cancel(id, _params, opts = {}) {
        calls.cancel.push({ id, key: opts.idempotencyKey });
        if (cancelFails) throw Object.assign(new Error('Stripe is unavailable right now.'), { type: 'StripeAPIError' });
        const pi = intents.get(id);
        if (pi.status === 'canceled') throw Object.assign(new Error('This PaymentIntent is already canceled.'), { type: 'StripeInvalidRequestError', code: 'payment_intent_unexpected_state' });
        pi.status = 'canceled';
        return { ...pi };
      },
    },
  };
  return stripe;
}

function pageResponse() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.body = payload; return res; };
  res.send = payload => { res.body = payload; return res; };
  return res;
}
const pageText = html => String(html || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');

async function approve(s, stripe, { method = 'POST', decision = 'approve', token = TOKEN } = {}) {
  const handler = createChangeOrderApproveHandler({ stripeClient: () => stripe });
  const res = pageResponse();
  const req = { method, headers: {}, query: method === 'GET' ? { token } : {}, body: method === 'POST' ? { token, decision } : {} };
  const { seen } = await withCrewStandIn(s, {}, () => handler(req, res));
  return { res, seen, text: pageText(res.body) };
}
async function withdraw(s, stripe) {
  const handler = createOwnerChangeOrderHandler({ stripeClient: () => stripe });
  const res = pageResponse();
  const req = { method: 'POST', headers: { 'x-owner-password': process.env.OWNER_PASSWORD }, body: { action: 'void', changeOrderId: CO_ID } };
  const { seen } = await withCrewStandIn(s, {}, () => handler(req, res));
  return { res, seen };
}
const audits = (seen, type) => seen.writes.filter(w => w.table === 'financial_event_audit' && w.method === 'POST')
  .map(w => (Array.isArray(w.body) ? w.body[0] : w.body)).filter(b => !type || b.event_type === type);
const ownerNotices = seen => seen.notifications.filter(n => n.recipient_type === 'owner');

function assertCustomerCopy(text) {
  assert.doesNotMatch(text, /contact us|call us|email us|reach out/i, 'the customer is never told to contact us about this');
  for (const hit of findCustomerLanguageViolations(text)) assert.fail(`customer copy says "${hit.term}"`);
}

// ── 1. The bank asks to confirm ─────────────────────────────────────────────
for (const [label, step] of [['requires_action answer', 'requires_action'], ['authentication_required card error', 'auth_error']]) {
  await check(`bank confirmation (${label}): link restored, attempt kept, customer not sent to us, owner told`, async () => {
    const s = state();
    const stripe = fakeStripe([step]);
    const { res, seen, text } = await approve(s, stripe);
    assert.equal(res.statusCode, 402);
    assert.match(text, /Your bank asked to confirm/);
    assert.match(text, /Nothing has been charged/);
    assertCustomerCopy(text);
    const r = row(s);
    assert.equal(r.status, CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL, 'still pending');
    assert.equal(r.approval_token_hash, sha256(TOKEN), 'the email link works again');
    assert.equal(r.stripe_payment_intent_id, 'pi_1', 'the attempt is kept so Withdraw can cancel it');
    assert.ok(r.approved_at, 'migration 075: a stored PaymentIntent keeps approved_at');
    assert.equal(changeOrderCardNotConfirmed(r), true);
    const failed = audits(seen, 'change_order_authorize').filter(a => a.status === 'failed');
    assert.equal(failed.length, 1, 'one failed financial audit row');
    assert.equal(failed[0].payment_intent_id, 'pi_1');
    assert.match(failed[0].error, /authentication/i, "Stripe's reason, not a guess");
    assert.ok(ownerNotices(seen).some(n => n.notification_type === 'change_order_card_not_confirmed'), 'the owner is emailed');
    assert.ok(seen.writes.some(w => w.table === 'activity_logs' && (w.body?.event_type || w.body?.[0]?.event_type) === 'change_order_card_not_confirmed'), 'and it is on the timeline');
  });
}

await check('a decline: same exit, the customer reads that the bank declined', async () => {
  const s = state();
  const { res, text } = await approve(s, fakeStripe(['declined']));
  assert.equal(res.statusCode, 402);
  assert.match(text, /Your bank declined this amount/);
  assertCustomerCopy(text);
  assert.equal(row(s).approval_token_hash, sha256(TOKEN));
  assert.equal(changeOrderCardNotConfirmed(row(s)), true);
});

// ── 2. The link opens again and a retry can authorize ───────────────────────
await check('after a bank confirmation the link opens the approval page again', async () => {
  const s = state();
  await approve(s, fakeStripe(['requires_action']));
  const { res, text } = await approve(s, fakeStripe([]), { method: 'GET' });
  assert.equal(res.statusCode, 200);
  assert.match(text, /Approve \$324\.75/);
});

await check('a second approval closes the old attempt and authorizes under a new key', async () => {
  const s = state();
  const stripe = fakeStripe(['requires_action', 'requires_capture']);
  await approve(s, stripe);
  const { res, text } = await approve(s, stripe);
  assert.equal(res.statusCode, 200, text);
  assert.match(text, /approved/i);
  assertCustomerCopy(text);
  assert.equal(stripe.calls.create.length, 2);
  assert.notEqual(stripe.calls.create[0].key, stripe.calls.create[1].key, 'the first answer is not replayed');
  assert.equal(stripe.calls.create[1].key, `change-order-authorize-${CO_ID}-after-pi_1`);
  assert.deepEqual(stripe.calls.cancel.map(c => c.id), ['pi_1'], 'the old attempt is cancelled first');
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.AUTHORIZED);
  assert.equal(row(s).stripe_payment_intent_id, 'pi_2');
});

await check('a second approval with the same key would replay the failure (the fake behaves like Stripe)', async () => {
  const stripe = fakeStripe(['requires_action']);
  const params = { amount: 1, metadata: {} };
  const first = await stripe.paymentIntents.create(params, { idempotencyKey: 'k' });
  const again = await stripe.paymentIntents.create(params, { idempotencyKey: 'k' });
  assert.equal(again.id, first.id);
  assert.equal(again.status, 'requires_action');
});

await check('a decline from the approval page closes the open attempt', async () => {
  const s = state();
  const stripe = fakeStripe(['auth_error']);
  await approve(s, stripe);
  const { res } = await approve(s, stripe, { decision: 'decline' });
  assert.equal(res.statusCode, 200);
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.DECLINED);
  assert.deepEqual(stripe.calls.cancel.map(c => c.id), ['pi_1']);
});

// ── 3. Withdraw ─────────────────────────────────────────────────────────────
await check('Withdraw cancels the attempt in Stripe, then withdraws, with an audit row', async () => {
  const s = state();
  const stripe = fakeStripe(['requires_action']);
  await approve(s, stripe);
  assert.equal(summarizeChangeOrders(s.booking_change_orders).pendingCount, 1, 'a new change order waits for this one');
  const { res, seen } = await withdraw(s, stripe);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.voided, true);
  assert.equal(res.body.paymentAttemptCancelled, true);
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.VOIDED);
  assert.deepEqual(stripe.calls.cancel.map(c => c.id), ['pi_1']);
  assert.equal(stripe.intents.get('pi_1').status, 'canceled');
  const voids = audits(seen, 'change_order_void');
  assert.deepEqual(voids.map(a => a.status), ['processing', 'processed']);
  assert.equal(voids[1].payment_intent_id, 'pi_1');
  assert.equal(voids[1].idempotency_key, `change-order-void-${CO_ID}`);
  assert.equal(summarizeChangeOrders(s.booking_change_orders).pendingCount, 0, 'and a new change order can be sent');
  const { text } = await approve(s, fakeStripe([]), { method: 'GET' });
  assert.match(text, /withdrawn/i, 'the link says it was withdrawn');
});

await check('a second Withdraw changes nothing and says so', async () => {
  const s = state();
  const stripe = fakeStripe(['requires_action']);
  await approve(s, stripe);
  await withdraw(s, stripe);
  const { res, seen } = await withdraw(s, stripe);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.alreadyVoided, true);
  assert.equal(stripe.calls.cancel.length, 1, 'Stripe is not asked again');
  assert.equal(audits(seen).length, 0, 'no second audit row');
});

await check('Withdraw that Stripe refuses leaves the change order pending and says Stripe\'s reason', async () => {
  const s = state();
  await approve(s, fakeStripe(['requires_action']));
  const failing = fakeStripe([], { cancelFails: true });
  failing.intents.set('pi_1', { id: 'pi_1', status: 'requires_action', amount: 32475, metadata: { changeOrderId: CO_ID, bookingId: BOOKING_ID, type: 'customer_change_order' } });
  const { res, seen } = await withdraw(s, failing);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /Stripe is unavailable right now/);
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL, 'nothing changed');
  assert.deepEqual(audits(seen, 'change_order_void').map(a => a.status), ['processing', 'failed']);
  failing.intents.get('pi_1').status = 'requires_action';
  const ok = fakeStripe([]);
  ok.intents.set('pi_1', failing.intents.get('pi_1'));
  const retried = await withdraw(s, ok);
  assert.equal(retried.res.statusCode, 200, 'and Withdraw works once Stripe answers');
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.VOIDED);
});

await check('Withdraw of a change order nobody approved still works, without calling Stripe', async () => {
  const s = state();
  const stripe = fakeStripe([]);
  const { res, seen } = await withdraw(s, stripe);
  assert.equal(res.statusCode, 200);
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.VOIDED);
  assert.equal(stripe.calls.retrieve.length + stripe.calls.cancel.length, 0);
  assert.deepEqual(audits(seen, 'change_order_void').map(a => a.status), ['processed']);
});

// ── 4. A failure of ours ────────────────────────────────────────────────────
await check('no PaymentIntent made (our side): the row goes back as it was and the customer is not sent to us', async () => {
  const s = state();
  const stripe = fakeStripe(['connection', 'requires_capture']);
  const { res, text, seen } = await approve(s, stripe);
  assert.equal(res.statusCode, 402);
  assertCustomerCopy(text);
  assert.doesNotMatch(text, /bank|card was declined/i, 'never blames the bank for our failure');
  assert.equal(row(s).approved_at, null);
  assert.equal(row(s).stripe_payment_intent_id, null);
  assert.equal(row(s).approval_token_hash, sha256(TOKEN));
  assert.match(audits(seen, 'change_order_authorize').find(a => a.status === 'failed').error, /platform fault/);
  const second = await approve(s, stripe);
  assert.equal(second.res.statusCode, 200, 'the link works on the next try');
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.AUTHORIZED);
});

// ── 5. An approval in flight ────────────────────────────────────────────────
await check('an approval in flight is neither withdrawn nor sent to Stripe twice', async () => {
  const s = state({ approved_at: new Date().toISOString(), approval_token_hash: sha256(TOKEN) });
  const stripe = fakeStripe([]);
  const { res, text } = await approve(s, stripe);
  assert.equal(res.statusCode, 202);
  assert.match(text, /already being processed/);
  assert.equal(stripe.calls.create.length, 0);
  const owner = await withdraw(s, stripe);
  assert.equal(owner.res.statusCode, 409);
  assert.equal(owner.res.body.code, 'CHANGE_ORDER_APPROVAL_IN_PROGRESS');
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);
});

// ── 6. Withdrawn while Stripe answered ──────────────────────────────────────
await check('a hold made after the change order was withdrawn is released', async () => {
  const s = state();
  const stripe = fakeStripe(['requires_capture'], { onCreate: async () => { row(s).status = CHANGE_ORDER_STATUS.VOIDED; } });
  const { text, seen } = await approve(s, stripe);
  assert.match(text, /withdrawn/i);
  assert.deepEqual(stripe.calls.cancel.map(c => c.id), ['pi_1'], 'the hold is released');
  assert.equal(row(s).status, CHANGE_ORDER_STATUS.VOIDED, 'and the row stays withdrawn');
  assert.ok(audits(seen, 'change_order_authorize').some(a => a.status === 'failed' && /released/.test(a.error)));
});

// ── 7. Readers ──────────────────────────────────────────────────────────────
await check('readers: owner summary, Live Ops loader and dashboard show the state and the next step', async () => {
  const s = state();
  await approve(s, fakeStripe(['requires_action']));
  const summary = summarizeChangeOrders(s.booking_change_orders);
  assert.equal(summary.cardNotConfirmedCount, 1);
  assert.equal(summary.rows[0].card_not_confirmed, true);
  assert.equal(summary.billableTotalCents, 0, 'never counted as owed');
  const { result } = await withCrewStandIn(s, {}, () => loadChangeOrdersCardNotConfirmed(getSupabase()));
  assert.equal(result.error, null);
  assert.deepEqual(result.rows.map(r => r.id), [CO_ID]);
  const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const liveOps = read('api/owner/live-ops.js');
  assert.match(liveOps, /loadChangeOrdersCardNotConfirmed\(sb\)/);
  assert.match(liveOps, /type: 'change_order_card_not_confirmed'/);
  const dash = read('owner/index.html');
  assert.match(dash, /o\.card_not_confirmed/, 'the dashboard renders the server verdict');
  assert.match(dash, /Card not confirmed &mdash; nothing held/);
  assert.match(dash, /o\.status === 'pending_customer_approval' \? '<div><button class="btn"[^\n]*data-void-change-order/, 'Withdraw stays on a pending row');
  // The customer's app and track page list only rows waiting on a first answer.
  assert.match(read('api/booking/track.js'), /\.eq\('status', CHANGE_ORDER_STATUS\.PENDING_CUSTOMER_APPROVAL\)\s*\n\s*\.is\('approved_at', null\)/);
});

if (failures.length) {
  console.log(`\n${failures.length} change-order exit check(s) failed.`);
  process.exit(1);
}
console.log('\nChange-order exit tests passed.');

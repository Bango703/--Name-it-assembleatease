#!/usr/bin/env node
// Bank transfers (top-ups) for Easer pay kept in Stripe: review rounds 3 and 4.
//
// Locks the round-3 rules in api/_easer-pay-in-stripe.js, one block each, so a
// regression names the rule it broke:
//   H1 one coverage formula: Stripe's available balance plus the top-ups
//      Stripe lists whose money is still on its way, each counted once. A
//      funding row that arrived is never added on top of the balance.
//   H2 only a request in flight blocks a new one: a payout still short after
//      its top-up arrived is asked for the rest under the next seq.
//   H3 Approve sends what the payout needs (within the caps), and says what
//      was sent and what is still needed.
//   H4 no top-up while release-payouts holds its transfer lock: one predicate,
//      read by the planner and by release-payouts.
//   H5 one "when the Easer is paid" clause, the not-ready account included.
//   H6 the Resume preview never promises a step the planner will not take.
//   H7 a row waiting for the owner's OK is closed once its payout is gone.
//   H8 the owner is told which money covers a payout, and "Stripe could not be
//      checked" only when Stripe could not be read.
// Review round 4 (one block per finding; each was shown to fail on the code
// that review read, the round-3 module, sha256 d3f18730...):
//   I1 the weekly cap counts a bank transfer from when its key first went to
//      Stripe (the approval, else the row), and one closed as not needed after
//      its money moved.
//   I2 Approve raises past the approved amount only after its claim, with the
//      7-day total read again (two presses, or the hourly run, in between).
//   I3 Try again now, Approve and the hourly run read the booking again right
//      before asking: a payout paid or locked since is never funded.
//   I4 a bank return after the money arrived is recorded whatever the row
//      says (used, or not needed), audited, and never answered by a new pull.
//   I5 the needs-your-OK alert names the amount Approve sends; without the
//      coverage, no amount and no button.
//   I6 an account not ready: money in Stripe pays other waiting payouts first.
//   I7 a bank return after the latest request: no time, Try again now named.
//   I8 the cap after a refusal is read on what the payout needs now.
//   I9 one balance, one promise: the release order decides who is paid next.
//   I10 the Resume preview offers Try again now only where Live Ops does.
//   I11 an earlier return is named once, as what it is.
//   I12 a covered row waiting for the OK is closed by the run, and not urgent.
//   I13 a top-up not in Stripe's balance yet is "accepted", not "received".
//   I14 the :30 run is not "ok" after no answer or a refused resend.
// Every block runs; the file fails if any did, naming them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import * as pay from '../api/_easer-pay-in-stripe.js';
import { resumeTiming } from '../api/_payout-pause.js';
import { classifyConnectPayoutLock } from '../api/cron/release-payouts.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.parse('2026-12-19T15:00:00Z');
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
const sec = ms => Math.floor(ms / 1000);
for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'EASER_PAY_AUTO_TOPUP_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_AFTER_HOURS', 'EASER_PAY_TOPUP_RETRY_HOURS', 'STRIPE_CONNECT_ENABLED']) delete process.env[k];

// One request in flight per booking (migration 142); 141 also counted an
// arrived one.
const IN_FLIGHT = ['requested', 'needs_owner_ok', 'pending'];
const UNIQUE_142 = { easer_pay_funding: [['idempotency_key'], ['stripe_topup_id'], ['booking_id', 'seq'], { cols: ['booking_id'], where: r => IN_FLIGHT.includes(r.status) }] };
const UNIQUE_141 = { easer_pay_funding: [['idempotency_key'], ['stripe_topup_id'], ['booking_id', 'seq'], { cols: ['booking_id'], where: r => [...IN_FLIGHT, 'succeeded'].includes(r.status) }] };

let n = 0;
function waiting(over = {}) {
  n++;
  return {
    id: `cb${n}`, ref: `AAE-C${n}`, status: 'completed', assembler_id: `e-${n}`, assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', payout_review_status: null,
    stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
    evidence_requested_at: null, job_started_at: null, completed_at: iso(NOW - 80 * H), cancelled_at: null,
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
    stripe_payment_intent_id: `pi_${n}`, stripe_source_charge_id: `ch_${n}`, stripe_funds_available_at: iso(NOW - 48 * H),
    connect_transfer_waiting_since: iso(NOW - 100 * H + n * 60000),
    connect_transfer_last_error: 'Stripe available $20.00 of $352.37', connect_transfer_revision: 0,
    ...over,
  };
}
const fundingRow = (b, seq, status, over = {}) => ({
  id: `f-${b.id}-${seq}`, booking_id: b.id, seq, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
  status, stripe_topup_id: ['needs_owner_ok', 'refused'].includes(status) ? null : `tu_${b.id}_${seq}`,
  idempotency_key: `easer-pay-topup-${b.id}-${seq}`, failure_message: status === 'failed' ? 'The bank declined.' : null,
  created_at: iso(NOW - 30 * H), updated_at: iso(NOW - 30 * H), resolved_at: ['failed', 'refused', 'canceled', 'reversed'].includes(status) ? iso(NOW - 30 * H) : null,
  ...over,
});
// A top-up as Stripe lists it. money: 'available' or 'pending' (its balance
// transaction), or undefined for none.
const stripeTopup = (b, seq, amount, status, money, over = {}) => ({
  id: `tu_${b.id}_${seq}`, object: 'topup', amount, currency: 'usd', status, created: sec(NOW - 30 * H),
  metadata: { type: 'easer_pay_funding', bookingId: b.id, bookingRef: b.ref, seq: String(seq) },
  ...(money ? { balance_transaction: { id: `txn_${b.id}_${seq}`, status: money, available_on: sec(money === 'available' ? NOW - H : NOW + 48 * H) } } : {}),
  ...over,
});

// The owner allowed bank pulls a month ago (migration 146): every new top-up
// names that bank. scripts/test-easer-pay-topup-mandate.mjs covers the rest.
const BANK = 'ba_test';
const ACTIVE_BANK = { currency: 'usd', status: 'active', reason: null, payment_method_id: BANK, bank_account_id: BANK, setup_intent_id: 'seti_test', mandate_id: 'mandate_test', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 30 * 24 * H) };
const keyFor = (bookingId, seq) => `easer-pay-topup-${bookingId}-${seq}-${BANK}`;
function setup({ bookings = [], funding = [], available = 2000, stripeTopups = [], unique = UNIQUE_142, tables = {}, failOn = {} } = {}) {
  const calls = { create: [], list: [] };
  const sb = createFakeSupabase({ tables: { bookings, easer_pay_funding: funding, financial_event_audit: [], profiles: [], platform_held_pay_floor: [], platform_topup_funding_source: [{ ...ACTIVE_BANK }], ...tables }, unique, failOn });
  const store = stripeTopups.map(t => ({ ...t }));
  const stripe = {
    calls, store, available,
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: stripe.available }], pending: [] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: 2000 } } } }; } },
    topups: {
      async create(params, opts) {
        calls.create.push({ params, opts, rowsAtCall: sb.db.easer_pay_funding.map(r => ({ ...r })) });
        const made = { id: `tu_${params.metadata.bookingId}_${params.metadata.seq}`, object: 'topup', status: 'pending', amount: params.amount, currency: 'usd', metadata: params.metadata, created: sec(NOW), expected_availability_date: sec(NOW + 4 * 24 * H) };
        store.push(made);
        return { ...made };
      },
      async retrieve(id) { const t = store.find(x => x.id === id); if (!t) throw new Error('no such top-up'); return { ...t }; },
      async list(params = {}) {
        calls.list.push(params);
        const gte = params.created?.gte ?? -Infinity;
        const all = store.filter(t => Number(t.created) >= gte).sort((a, b) => Number(b.created) - Number(a.created));
        return { object: 'list', data: all.map(t => ({ ...t })), has_more: false };
      },
    },
  };
  return { sb, stripe, calls, rows: () => sb.db.easer_pay_funding };
}
const plan = (t, over = {}) => pay.planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW, ...over });
const ON = { enabled: true, floorActive: true, now: NOW };

const results = [];
async function rule(id, title, fn) {
  try {
    await fn();
    results.push({ id, ok: true });
    console.log(`PASS ${id} ${title}`);
  } catch (err) {
    results.push({ id, ok: false });
    console.error(`FAIL ${id} ${title}\n  ${String(err?.message || err).split('\n').join('\n  ')}`);
  }
}

// ── H1 ──────────────────────────────────────────────────────────────────────
await rule('H1', 'one coverage formula: the balance plus money on its way, each counted once', async () => {
  // AAE double count: payout A's top-up arrived and its money is in the
  // balance. The arrived row must not be counted a second time, or payout B
  // is never funded.
  const a = waiting();
  const bb = waiting({ assembler_due: 10000 });
  const t = setup({
    bookings: [a, bb], available: 35237,
    funding: [fundingRow(a, 1, 'succeeded')],
    stripeTopups: [stripeTopup(a, 1, 33237, 'succeeded', 'available')],
  });
  const out = await plan(t);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(t.calls.create.map(c => [c.params.metadata.bookingId, c.params.amount]), [[bb.id, 10000]],
    'A takes the whole $352.37 balance; B needs its $100.00');
  // The same top-up still on its way is counted once, as money on its way.
  const t2 = setup({
    bookings: [a, bb], available: 2000,
    funding: [fundingRow(a, 1, 'succeeded')],
    stripeTopups: [stripeTopup(a, 1, 33237, 'succeeded', 'pending')],
  });
  await plan(t2);
  assert.deepEqual(t2.calls.create.map(c => [c.params.metadata.bookingId, c.params.amount]), [[bb.id, 10000]]);

  // The rule itself.
  assert.equal(typeof pay.topupOnItsWay, 'function', 'topupOnItsWay is the one rule for "on its way"');
  const b = waiting();
  const way = (x) => pay.topupOnItsWay(x, { now: NOW });
  assert.equal(way(stripeTopup(b, 1, 100, 'pending')), true, 'pending: on its way');
  assert.equal(way(stripeTopup(b, 1, 100, 'succeeded', 'pending')), true, 'succeeded while its money is still pending in the balance: on its way');
  assert.equal(way(stripeTopup(b, 1, 100, 'succeeded', 'available')), false, 'succeeded and available: in the balance, never on its way too');
  assert.equal(way({ ...stripeTopup(b, 1, 100, 'succeeded'), balance_transaction: { id: 'txn', available_on: sec(NOW + H) } }), true, 'no status: available_on decides');
  assert.equal(way({ ...stripeTopup(b, 1, 100, 'succeeded'), expected_availability_date: sec(NOW + H) }), true, 'no balance transaction: the expected date decides');
  assert.equal(way({ ...stripeTopup(b, 1, 100, 'succeeded'), expected_availability_date: sec(NOW - H) }), false);
  for (const status of ['failed', 'canceled', 'reversed']) assert.equal(way(stripeTopup(b, 1, 100, status)), false, `${status}: nothing coming`);
  assert.equal(way({ ...stripeTopup(b, 1, 100, 'pending'), currency: 'eur' }), false, 'only USD');
  // Money added to another balance than payments (the Dashboard's Refunds and
  // disputes balance) never pays a transfer.
  for (const status of ['pending', 'succeeded']) {
    assert.equal(way({ ...stripeTopup(b, 1, 100, status, 'pending'), balance_transaction: { id: 'txn_r', status: 'pending', balance_type: 'refund_and_dispute_prefunding', available_on: sec(NOW + H) } }), false, `${status}: not for the payments balance`);
  }
  assert.equal(way({ ...stripeTopup(b, 1, 100, 'succeeded'), balance_transaction: { id: 'txn_p', status: 'pending', balance_type: 'payments' } }), true);
  assert.deepEqual(pay.topupCoverage([stripeTopup(b, 1, 100, 'pending'), stripeTopup(b, 2, 50, 'succeeded', 'available')], { availableCents: 2000, now: NOW }),
    { availableCents: 2000, onItsWayCents: 100, unknownIds: [] });
  // Stripe did not say where the money is: not established, so nothing new
  // is asked and nothing is promised (it may be coming already).
  const unsaid = { ...stripeTopup(b, 3, 30000, 'succeeded'), balance_transaction: 'txn_unexpanded' };
  assert.equal(way(unsaid), null);
  assert.deepEqual(pay.topupCoverage([unsaid], { availableCents: 0, now: NOW }).unknownIds, [unsaid.id]);
  const t3 = setup({ bookings: [bb], available: 0, stripeTopups: [unsaid] });
  const closed = await plan(t3);
  assert.equal(t3.calls.create.length, 0, 'fails closed: never asked twice');
  assert.deepEqual(closed.skipped.map(r => [r.why, r.error]), [['stripe_unreadable', `Stripe did not say whether top-up ${unsaid.id} has reached the balance`]]);
  assert.equal(pay.topupCoveredCents, undefined, 'the old formula that added funding rows is gone');
  const src = read('api/_easer-pay-in-stripe.js');
  assert.doesNotMatch(src, /readOpenTopupCents/, 'no reader adds the table\'s own rows to Stripe\'s balance');
  assert.match(src, /expand: \['data\.balance_transaction'\]/, 'the list reads each top-up\'s balance transaction');
});

// ── H2 ──────────────────────────────────────────────────────────────────────
await rule('H2', 'after a top-up arrives, a payout still short is asked for the rest', async () => {
  const a = waiting();
  const arrived = fundingRow(a, 1, 'succeeded', { amount_cents: 20000 });
  assert.equal(pay.topupRetryState([arrived], { now: NOW }).state, 'new', 'an arrived row does not block');
  assert.equal(pay.topupRetryState([fundingRow(a, 1, 'pending')], { now: NOW }).state, 'open', 'one on its way does');
  const make = (over = {}) => setup({
    bookings: [a], available: 22000, funding: [{ ...arrived }],
    stripeTopups: [stripeTopup(a, 1, 20000, 'succeeded', 'available')], ...over,
  });
  // Within the caps: automatic, seq 2, its own key.
  const t = make();
  const out = await plan(t);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(t.calls.create.map(c => [c.params.amount, c.opts.idempotencyKey]), [[13237, keyFor(a.id, 2)]]);
  // Over a cap: the rest waits for the owner's OK, and Stripe is not asked.
  const t2 = make();
  const capped = await plan(t2, { config: { maxCents: 10000 } });
  assert.equal(t2.calls.create.length, 0);
  assert.deepEqual(capped.needsOk.map(r => [r.seq, r.amountCents]), [[2, 13237]]);
  assert.equal(t2.rows().find(r => r.seq === 2).status, 'needs_owner_ok');
  // Try again now follows the same rule.
  const t3 = make();
  const again = await pay.retryTopup(t3.sb, t3.stripe, a.id, 'owner', ON);
  assert.equal(again.ok, true, again.error);
  assert.deepEqual(t3.calls.create.map(c => c.params.amount), [13237]);
  // Without migration 142 the second row is refused by the old index: nothing
  // is asked, and the reason reaches the cron log.
  const t4 = make({ unique: UNIQUE_141 });
  const blocked = await plan(t4);
  assert.equal(t4.calls.create.length, 0);
  assert.deepEqual(blocked.skipped.map(r => [r.why, r.error]), [['needs_migration_142', 'Migration 142 is not applied']]);
  assert.match(read('api/cron/held-pay-floor.js'), /needs_migration_142[\s\S]{0,200}migration 142 is not applied/);
  const sql = read('api/migrations/142_easer_pay_funding_in_flight_unique.sql');
  assert.match(sql, /DROP INDEX IF EXISTS public\.easer_pay_funding_one_open_per_booking/);
  assert.match(sql, /WHERE status IN \('requested','needs_owner_ok','pending'\)/);
  assert.deepEqual([...pay.IN_FLIGHT_FUNDING_STATUSES], IN_FLIGHT, 'the code and the index name the same statuses');

  // The bank returned an earlier top-up after the rest was asked: a return is
  // never answered by a pull the owner did not ask for, and the words say so.
  const r = waiting({ id: 'ret-r', ref: 'AAE-RET' });
  const returnedRow = fundingRow(r, 1, 'reversed', { amount_cents: 20000, resolved_at: iso(NOW - H) });
  const restRow = fundingRow(r, 2, 'succeeded', { amount_cents: 13237, created_at: iso(NOW - 10 * H) });
  assert.equal(pay.topupRetryState([returnedRow, restRow], { now: NOW }).state, 'owner');
  assert.equal(pay.topupRetryState([returnedRow, restRow], { now: NOW }).latest.seq, 1, 'the returned row is what the owner is shown');
  assert.equal(pay.topupRetryState([{ ...returnedRow, resolved_at: iso(NOW - 20 * H) }, restRow], { now: NOW }).state, 'new', 'a return the latest request already answered does not');
  const tr = setup({
    bookings: [r], available: 2000, funding: [{ ...returnedRow }, { ...restRow }],
    stripeTopups: [stripeTopup(r, 1, 20000, 'reversed'), stripeTopup(r, 2, 13237, 'succeeded', 'available')],
  });
  const held = await plan(tr);
  assert.equal(tr.calls.create.length, 0, 'no automatic pull after a bank return');
  assert.deepEqual(held.skipped.map(x => x.why), ['not_retried']);
  const cov = { ok: true, failed: null, tagged: new Map(), needs: new Map([[r.id, { dueCents: 35237, needCents: 33237, fromAvailableCents: 2000, fromOnItsWayCents: 0 }]]) };
  const waitAlert = pay.buildEaserPayAlerts({ now: NOW, bookings: [r], funding: [returnedRow, restRow], availableCents: 2000, topupEnabled: true, floorActive: true, topupRetryHours: 24, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 13237, coverage: cov })
    .find(x => x.type === 'easer_payout_waiting_funds');
  assert.equal(waitAlert.message, "Luis's $352.37 for AAE-RET is approved. Stripe has $20.00. Stripe received $132.37 from your bank. Stripe is still short $332.37. Your bank returned the $200.00 moved earlier, so nothing is asked again by itself. Try again now in Live Ops asks Stripe for the rest. Luis is paid when Stripe has the full amount.");
  assert.equal(waitAlert.action, 'retry_easer_pay_topup', 'the button is where the words point');
  const pressed = await pay.retryTopup(tr.sb, tr.stripe, r.id, 'owner', ON);
  assert.equal(pressed.ok, true, pressed.error);
  assert.deepEqual(tr.calls.create.map(c => [c.params.amount, c.opts.idempotencyKey]), [[33237, keyFor(r.id, 3)]]);
});

// ── H3 ──────────────────────────────────────────────────────────────────────
await rule('H3', 'Approve sends what the payout needs and says what was sent and what remains', async () => {
  // The need grew past the approved amount and is within the caps: all of it.
  const a = waiting({ assembler_due: 62000 });
  const t = setup({ bookings: [a], available: 2000, funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 50000 })] });
  const out = await pay.approveTopup(t.sb, t.stripe, a.id, 'owner', ON);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(t.calls.create.map(c => c.params.amount), [60000]);
  assert.equal(t.calls.create[0].rowsAtCall[0].amount_cents, 60000, 'the row holds the amount before Stripe is asked');
  assert.equal(out.message, 'Stripe is moving $600.00 from your bank (first asked as $500.00). Luis is paid when the money on its way arrives.');
  // Grown past it and over a cap: the approved amount, and the rest is named.
  const big = waiting({ assembler_due: 150000 });
  const t2 = setup({ bookings: [big], available: 0, funding: [fundingRow(big, 1, 'needs_owner_ok', { amount_cents: 148000 })] });
  const out2 = await pay.approveTopup(t2.sb, t2.stripe, big.id, 'owner', ON);
  assert.equal(out2.ok, true, out2.error);
  assert.deepEqual(t2.calls.create.map(c => c.params.amount), [148000]);
  assert.equal(out2.message, 'Stripe is moving $1480.00 from your bank. That leaves $20.00 still needed. Once this arrives, we ask your bank for the rest. Luis is paid when Stripe has the full amount.');
  assert.doesNotMatch(out2.message, /paid when it arrives|money on its way arrives/, 'never "paid when it arrives" when it does not cover the payout');
  // The rest over a cap comes back for the owner's OK.
  const t3 = setup({ bookings: [big], available: 0, funding: [fundingRow(big, 1, 'needs_owner_ok', { amount_cents: 148000 })] });
  const out3 = await pay.approveTopup(t3.sb, t3.stripe, big.id, 'owner', { ...ON, config: { weeklyMaxCents: 149000 } });
  assert.match(out3.message, /That leaves \$20\.00 still needed\. Once this arrives, the rest comes to Live Ops for your OK\./);
  // Pure rule.
  assert.equal(pay.approvedSendCents(30000, 50000, 0, { maxCents: 100000, weeklyMaxCents: 200000 }), 30000, 'at or below: the need');
  assert.equal(pay.approvedSendCents(60000, 50000, 0, { maxCents: 100000, weeklyMaxCents: 200000 }), 60000, 'grown, within the caps: the need');
  assert.equal(pay.approvedSendCents(60000, 50000, 150000, { maxCents: 100000, weeklyMaxCents: 200000 }), 50000, 'grown past the weekly cap: what was approved');
});

// ── H4 ──────────────────────────────────────────────────────────────────────
await rule('H4', 'no top-up while release-payouts holds its transfer lock', async () => {
  const lock = { financial_operation_key: 'payout:connect:x', financial_operation_type: 'payout_connect', financial_operation_started_at: iso(NOW - 2 * H) };
  const a = waiting(lock);
  const t = setup({ bookings: [a], available: 2000 });
  const out = await plan(t);
  assert.equal(out.ok, true, out.error);
  assert.equal(t.calls.create.length, 0, 'the transfer may already exist: nothing is pulled from the bank');
  const t2 = setup({ bookings: [a], available: 2000, funding: [fundingRow(a, 1, 'failed')] });
  const retried = await pay.retryTopup(t2.sb, t2.stripe, a.id, 'owner', ON);
  assert.deepEqual([retried.ok, retried.error], [false, 'Nothing was moved. This payout is on hold: Transfer sent, Stripe has not confirmed it yet.']);
  assert.equal(t2.calls.create.length, 0);
  const t3 = setup({ bookings: [a], available: 2000, funding: [fundingRow(a, 1, 'needs_owner_ok')] });
  const approved = await pay.approveTopup(t3.sb, t3.stripe, a.id, 'owner', ON);
  assert.equal(approved.ok, false);
  assert.equal(t3.rows()[0].status, 'needs_owner_ok', 'a lock that passes by itself never closes the row');
  const other = waiting({ financial_operation_key: 'refund:x', financial_operation_type: 'refund', financial_operation_started_at: iso(NOW - H) });
  const t4 = setup({ bookings: [other], available: 2000 });
  await plan(t4);
  assert.equal(t4.calls.create.length, 0, 'another operation\'s lock holds it too');
  // One predicate for both readers.
  assert.equal(typeof pay.payoutOperationLocked, 'function', 'one exported predicate');
  const release = read('api/cron/release-payouts.js');
  const classify = release.slice(release.indexOf('export function classifyConnectPayoutLock'), release.indexOf('async function holdStaleConnectPayoutLock'));
  assert.match(classify, /if \(!payoutOperationLocked\(booking\)\) return 'unlocked';/);
  assert.doesNotMatch(classify, /booking\?\.financial_operation_key\s*\|\|/, 'no second copy of the predicate');
  for (const b of [{}, lock, { financial_operation_type: 'refund' }, { financial_operation_started_at: iso(NOW) }]) {
    assert.equal(classifyConnectPayoutLock(b, 'payout:connect:x', NOW) === 'unlocked', !pay.payoutOperationLocked(b));
  }
  const src = read('api/_easer-pay-in-stripe.js');
  const select = /const TOPUP_BOOKING_SELECT = '([^']*)'/.exec(src)[1];
  for (const col of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at']) assert.ok(select.includes(col), `the planner reads ${col}`);
});

// ── H5 ──────────────────────────────────────────────────────────────────────
await rule('H5', 'one clause says when the Easer is paid, the account not ready included', async () => {
  const notReady = { connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'Easer Stripe account not ready' };
  const WAITS = "Luis's payout waits until their payout account is ready. Until then, money in Stripe pays other waiting payouts first.";
  // Try again now on a payout whose Easer cannot receive it yet.
  const a = waiting(notReady);
  const t = setup({ bookings: [a], available: 2000, funding: [fundingRow(a, 1, 'failed')] });
  const out = await pay.retryTopup(t.sb, t.stripe, a.id, 'owner', ON);
  assert.equal(out.ok, true, out.error);
  assert.equal(out.message, `Stripe is moving $332.37 from your bank. ${WAITS}`);
  // A top-up Stripe already had, adopted for the same payout.
  const b = waiting(notReady);
  const ghost = stripeTopup(b, 1, 33237, 'pending');
  const t2 = setup({ bookings: [b], available: 2000, funding: [fundingRow(b, 1, 'failed', { stripe_topup_id: null, failure_message: 'Stripe did not answer the request within 23 hours' })], stripeTopups: [ghost] });
  const adopted = await pay.retryTopup(t2.sb, t2.stripe, b.id, 'owner', ON);
  assert.equal(adopted.message, `Stripe is already moving $332.37 from your bank for this payout. It is recorded now and nothing new was asked. ${WAITS}`);
  // The booking line and the alert for a top-up that arrived, still short.
  const c = waiting({ id: 'line-c', ref: 'AAE-LINE' });
  const arrived = fundingRow(c, 1, 'succeeded', { amount_cents: 20000 });
  const coverage = { ok: true, failed: null, tagged: new Map(), needs: new Map([[c.id, { dueCents: 35237, needCents: 13237, fromAvailableCents: 22000, fromOnItsWayCents: 0 }]]) };
  const ctx = { availableCents: 22000, now: NOW, topupEnabled: true, floorActive: true, retryHours: 24, maxCents: 100000, weeklyMaxCents: 200000, weekCents: 20000, coverage };
  const SHORT = 'Stripe received $200.00 from your bank. Stripe is still short $132.37. We ask your bank for the rest at 9:30 AM CT on Dec 19. Luis is paid when Stripe has the full amount.';
  assert.ok(pay.fundingStatusForOwner(c, arrived, ctx).endsWith(SHORT), pay.fundingStatusForOwner(c, arrived, ctx));
  const alert = pay.buildEaserPayAlerts({ now: NOW, bookings: [c], funding: [arrived], availableCents: 22000, topupEnabled: true, floorActive: true, topupRetryHours: 24, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 20000, coverage })[0];
  assert.equal(alert.message, `Luis's $352.37 for AAE-LINE is approved. Stripe has $220.00. ${SHORT}`);
  // Covered once it arrived: paid at the next hour.
  const done = { ...coverage, needs: new Map([[c.id, { dueCents: 35237, needCents: 0, fromAvailableCents: 35237, fromOnItsWayCents: 0 }]]) };
  assert.ok(pay.fundingStatusForOwner(c, arrived, { ...ctx, coverage: done }).endsWith('Stripe received $200.00 from your bank. Luis is paid at the start of the next hour.'));
  // Every "is paid" sentence comes from the one clause.
  const src = read('api/_easer-pay-in-stripe.js');
  const start = src.indexOf('function easerPaidClause');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const elsewhere = (src.slice(0, start) + src.slice(start + body.length)).split('\n')
    .filter(l => !/^\s*(\/\/|\*)/.test(l) && /is paid (at|when)|payout waits until/.test(l));
  assert.deepEqual(elsewhere, [], 'no second wording of when the Easer is paid');
});

// ── H6 ──────────────────────────────────────────────────────────────────────
await rule('H6', 'the Resume preview states the real next step', async () => {
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  try {
    const floor = [{ id: 'fl', created_at: iso(NOW - H), status: 'applied', floor_cents: 37237 }];
    const past = { completed_at: iso(NOW - 80 * H) };
    const preview = (b, over = {}) => {
      const t = setup({ bookings: [b], available: 2000, tables: { platform_held_pay_floor: floor, ...(over.tables || {}) }, funding: over.funding || [], failOn: over.failOn || {} });
      return pay.previewReleaseFunding(t.sb, t.stripe, b, { now: NOW });
    };
    // The Easer's account is not ready: the hourly run never asks.
    const nr = waiting({ connect_transfer_waiting_since: null, connect_transfer_last_error: 'Easer Stripe account not ready', ...past });
    const nrOut = await preview(nr);
    assert.deepEqual([nrOut.topup, nrOut.topupNext], ['not_ready', "Nothing is moved from your bank until Luis's Stripe account is ready."]);
    assert.equal(resumeTiming(nr, { now: NOW, funding: nrOut }), "Stripe has $20.00 of the $352.37. Nothing is moved from your bank until Luis's Stripe account is ready.");
    // The profile says so even before release-payouts recorded it.
    const nrProfile = waiting({ ...past });
    const profileOut = await preview(nrProfile, { tables: { profiles: [{ id: nrProfile.assembler_id, stripe_connect_account_id: 'acct_1', stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: false }] } });
    assert.equal(profileOut.topup, 'not_ready');
    // Not ready, and the last transfer moved no money: the owner's step, real.
    const nrFailed = await preview(nr, { funding: [fundingRow(nr, 1, 'failed')] });
    assert.equal(nrFailed.topupNext, "Nothing is asked again by itself while Luis's Stripe account is not ready; Try again now in Live Ops asks Stripe for $332.37. Luis's payout waits until their payout account is ready. Until then, money in Stripe pays other waiting payouts first.");
    // Another hold keeps it: named, nothing promised.
    const locked = waiting({ financial_operation_key: 'payout:connect:x', financial_operation_type: 'payout_connect', financial_operation_started_at: iso(NOW - H), ...past });
    const lockedOut = await preview(locked);
    assert.deepEqual([lockedOut.topup, lockedOut.topupNext], ['held', 'No bank transfer is asked while this hold lasts: Transfer sent, Stripe has not confirmed it yet.']);
    // Not yet marked waiting: the :00 run marks it, so the planner reaches it.
    assert.equal((await preview(waiting({ connect_transfer_waiting_since: null, connect_transfer_last_error: null, ...past }))).topup, 'auto');
    // A read of ours that failed: no step, no invented cause.
    const errs = [];
    const realError = console.error;
    console.error = (...args) => errs.push(args.join(' '));
    let broken;
    try {
      broken = await preview(waiting({ ...past }), { failOn: { easer_pay_funding: { select: { message: 'connection reset' } } } });
    } finally {
      console.error = realError;
    }
    assert.deepEqual([broken.topup, broken.topupNext], ['unchecked', 'What happens next could not be worked out just now. Live Ops shows what happens next within the hour.']);
    assert.ok(errs.some(e => /connection reset/.test(e)), 'our own error is logged');
    for (const route of ['held', 'not_ready', 'in_flight']) {
      assert.equal(resumeTiming(nr, { now: NOW, funding: { state: 'short', availableCents: 2000, dueCents: 35237, floorActive: true, topup: route, topupNext: 'X.' } }), 'Stripe has $20.00 of the $352.37. X.');
    }
  } finally {
    delete process.env.HELD_PAY_FLOOR_ENABLED;
    delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  }
});

// ── H7 ──────────────────────────────────────────────────────────────────────
await rule('H7', 'a row waiting for the owner\'s OK is closed once its payout no longer needs it', async () => {
  const paid = waiting({ payout_status: 'transferred', stripe_transfer_id: 'tr_1' });
  // A cancellation payout whose fee was never captured.
  const cancelled = waiting({ status: 'cancelled', payment_status: 'canceled', cancellation_easer_due_cents: 5000, cancelled_at: iso(NOW - 5 * H) });
  const refunded = waiting({ payment_status: 'refunded', payout_review_status: 'review_required' });
  const zero = waiting({ assembler_due: 0 });
  const disputed = waiting({ stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' });
  const owed = waiting();
  const bookings = [paid, cancelled, refunded, zero, disputed, owed];
  const funding = [...bookings.map(b => fundingRow(b, 1, 'needs_owner_ok')), { ...fundingRow({ id: 'gone' }, 1, 'needs_owner_ok') }];
  const t = setup({ bookings, funding, available: 2000 });
  const card = () => pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW });
  assert.equal((await card()).topups.count, 7);
  const out = await pay.syncTopups(t.sb, t.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(out.ok, true, out.error);
  const status = Object.fromEntries(t.rows().map(r => [r.booking_id, r.status]));
  assert.deepEqual([paid, cancelled, refunded, zero].map(b => status[b.id]), ['not_needed', 'not_needed', 'not_needed', 'not_needed']);
  assert.equal(status.gone, 'not_needed', 'a booking that is gone');
  assert.equal(status[disputed.id], 'needs_owner_ok', 'a hold keeps the row; the owner sees the hold');
  assert.equal(status[owed.id], 'needs_owner_ok');
  const why = Object.fromEntries(t.sb.db.financial_event_audit.filter(r => r.event_type === 'easer_pay_topup_not_needed').map(r => [r.booking_id, r.metadata.why]));
  assert.deepEqual(why, { [paid.id]: 'paid', [cancelled.id]: 'cancelled', [refunded.id]: 'refunded', [zero.id]: 'not_owed', gone: 'booking_missing' });
  const after = await card();
  assert.equal(after.topups.count, 2, 'the card\'s count is the rows still waiting');
  assert.equal(after.topups.count, after.topups.open.length);
  assert.equal(t.calls.create.length, 0, 'nothing is sent');
});

// ── H8 ──────────────────────────────────────────────────────────────────────
await rule('H8', 'the owner is told which money covers a payout, and only an established cause', async () => {
  // The FIFO allocation names its sources; money on its way first makes up a
  // balance below zero.
  const a = waiting();
  const b = waiting({ assembler_due: 10000 });
  const needs = pay.fifoTopupNeeds([a, b], { availableCents: 30000, onItsWayCents: 10000 });
  assert.deepEqual(needs.get(a.id), { dueCents: 35237, needCents: 0, fromAvailableCents: 30000, fromOnItsWayCents: 5237 });
  assert.deepEqual(needs.get(b.id), { dueCents: 10000, needCents: 5237, fromAvailableCents: 0, fromOnItsWayCents: 4763 });
  assert.deepEqual(pay.fifoTopupNeeds([a], { availableCents: -5000, onItsWayCents: 40000 }).get(a.id), { dueCents: 35237, needCents: 237, fromAvailableCents: 0, fromOnItsWayCents: 35000 });
  // The words follow the allocation.
  const ed = waiting({ id: 'h8-ed', ref: 'AAE-ED', assembler_name: 'Ed' });
  const refused = fundingRow(ed, 1, 'refused', { failure_message: 'Top-ups are not enabled for this account.' });
  const LIVE = { now: NOW, bookings: [ed], funding: [refused], topupEnabled: true, floorActive: true, topupRetryHours: 24, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0 };
  // Covered by money on its way: the line under Waiting on the bank, never an
  // alert (2026-12-21); every other state: the booking's own alert.
  const view = (need) => pay.buildEaserPayLiveOps({ ...LIVE, coverage: { ok: true, failed: null, tagged: new Map(), needs: new Map([[ed.id, need]]) } });
  const said = (need) => { const v = view(need); return (v.alerts[0] || v.waitingOnBank[0]).message; };
  // An alert names what happened, then the money that pays it (2026-12-22).
  assert.match(said({ dueCents: 35237, needCents: 0, fromAvailableCents: 35237, fromOnItsWayCents: 0 }), /^Stripe did not move \$332\.37 from your bank for AAE-ED: Top-ups are not enabled for this account\. Stripe already has enough to pay this\. Nothing else is asked\. Ed is paid at the start of the next hour\.$/);
  for (const onItsWay of [{ dueCents: 35237, needCents: 0, fromAvailableCents: 0, fromOnItsWayCents: 35237 }, { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 }]) {
    assert.deepEqual([view(onItsWay).alerts.length, view(onItsWay).waitingOnBank.length], [0, 1], 'money on its way: listed, not an alert');
  }
  assert.equal(said({ dueCents: 35237, needCents: 0, fromAvailableCents: 0, fromOnItsWayCents: 35237 }), "Ed's $352.37 for AAE-ED is approved. $352.37 on its way to Stripe from your bank covers this. Ed is paid when the money on its way arrives.");
  assert.match(said({ dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 }), /Stripe has \$20\.00 of it, and \$332\.37 on its way from your bank covers the rest\./);
  // Short by less than the smallest bank transfer: the cents are named, never
  // "Stripe already has enough".
  const cents = said({ dueCents: 35237, needCents: 37, fromAvailableCents: 35200, fromOnItsWayCents: 0 });
  assert.match(cents, /Stripe is short \$0\.37, less than the \$1\.00 smallest bank transfer we ask for\. Nothing else is asked\. Ed is paid when Stripe has the full amount\.$/);
  assert.doesNotMatch(cents, /already has enough/);
  // Stripe could not be read, or our own read failed: different words.
  const unread = (failed) => pay.buildEaserPayAlerts({ ...LIVE, coverage: { ok: false, failed, error: 'x' } })[0].message;
  assert.match(unread('stripe'), /Stripe could not be checked just now\./);
  assert.match(unread('other'), /What happens next could not be worked out just now\./);
  assert.doesNotMatch(unread('other'), /Stripe could not be checked/, 'our error is never called Stripe\'s');
  // End to end: a database read that fails inside the coverage is ours.
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
  const errs = [];
  const realError = console.error;
  console.error = (...args) => errs.push(args.join(' '));
  try {
    const c = waiting({ completed_at: iso(NOW - 80 * H) });
    const t = setup({ bookings: [c], available: 2000, tables: { platform_held_pay_floor: [{ id: 'fl', created_at: iso(NOW - H), status: 'applied', floor_cents: 37237 }] }, failOn: { bookings: { select: { message: 'statement timeout' } } } });
    const out = await pay.previewReleaseFunding(t.sb, t.stripe, c, { now: NOW });
    assert.deepEqual([out.topup, out.topupNext], ['unchecked', 'What happens next could not be worked out just now. Live Ops shows what happens next within the hour.']);
    assert.ok(errs.some(e => /statement timeout/.test(e)), 'logged');
  } finally {
    console.error = realError;
    delete process.env.HELD_PAY_FLOOR_ENABLED;
    delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  }
});

// ── Review round 4: helpers ─────────────────────────────────────────────────
// The owner's screens read the planner's own coverage only while Connect, bank
// transfers and the floor are on (loadEaserPayAlerts, loadBookingFundingLine).
const LIVE_ENV = ['STRIPE_CONNECT_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'HELD_PAY_FLOOR_ENABLED'];
async function withLive(fn) {
  for (const k of LIVE_ENV) process.env[k] = 'true';
  try { return await fn(); } finally { for (const k of LIVE_ENV) delete process.env[k]; }
}
const FLOOR_ON = { platform_held_pay_floor: [{ id: 'fl-on', created_at: iso(NOW - 0.5 * H), status: 'applied', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [] }] };
const liveAlerts = t => withLive(() => pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe }));
const asked = t => t.calls.create.reduce((s, c) => s + c.params.amount, 0);
const audits = (t, type) => t.sb.db.financial_event_audit.filter(r => (r.event_type || r.eventType) === type);
// A bank transfer for another booking that already moved this week.
const movedElsewhere = (amount, status = 'used', over = {}) => ({
  id: 'f-gone-1', booking_id: 'gone', seq: 1, due_cents: amount, amount_cents: amount, status, stripe_topup_id: 'tu_gone_1',
  idempotency_key: 'easer-pay-topup-gone-1', failure_message: null, created_at: iso(NOW - 2 * 24 * H), updated_at: iso(NOW - 2 * 24 * H), resolved_at: iso(NOW - 2 * 24 * H), ...over,
});
const CAPS = { topupEnabled: true, floorActive: true, topupRetryHours: 24, topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0 };

// ── I1 ──────────────────────────────────────────────────────────────────────
await rule('I1', 'the weekly cap counts a bank transfer from when it was first sent, and one closed after its money moved', async () => {
  // The row was written 8 days ago; the owner approves it now. Its money moves
  // now, so the week counts it from the approval.
  const a = waiting({ assembler_due: 90000, completed_at: iso(NOW - 90 * H) });
  const b = waiting({ assembler_due: 100000, completed_at: iso(NOW - 89 * H) });
  const c = waiting({ assembler_due: 100000, completed_at: iso(NOW - 88 * H) });
  const t = setup({
    bookings: [a, b, c], available: 0,
    funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 50000, due_cents: 90000, created_at: iso(NOW - 8 * 24 * H), updated_at: iso(NOW - 8 * 24 * H) })],
  });
  const approved = await pay.approveTopup(t.sb, t.stripe, a.id, 'owner', ON);
  assert.equal(approved.ok, true, approved.error);
  const run = await plan(t, { now: NOW + 60000 });
  assert.equal(run.ok, true, run.error);
  assert.ok(asked(t) - 50000 <= 200000, `the owner approved $500.00; the rest moved by itself is ${asked(t) - 50000}, over the $2,000.00 week`);
  assert.deepEqual(run.needsOk.map(r => r.bookingId), [c.id], 'the payout past the cap waits for the owner');
  // Closed as not needed after its money moved (its payout was paid another
  // way): the money still left the bank this week.
  const d = waiting({ assembler_due: 100000 });
  const t2 = setup({ bookings: [d], available: 0, funding: [movedElsewhere(150000, 'not_needed')] });
  const out = await plan(t2);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual([out.created.length, out.needsOk.length], [0, 1], '$1,500.00 moved this week: $1,000.00 more waits for the OK');
});

// ── I2 ──────────────────────────────────────────────────────────────────────
await rule('I2', 'Approve raises past the approved amount only within the caps, read after its claim', async () => {
  const counted = t => t.rows().filter(r => ['requested', 'pending', 'succeeded', 'used'].includes(r.status)).reduce((s, r) => s + r.amount_cents, 0);
  // Every cent past the week's cap is an amount the owner approved and that
  // was not raised: a raise never takes the week past it.
  const unraised = (t, stored) => t.rows().filter(r => r.approved_by === 'owner' && r.amount_cents === stored).reduce((s, r) => s + r.amount_cents, 0);
  // Two presses at the same moment.
  {
    const a = waiting({ assembler_due: 70000, completed_at: iso(NOW - 90 * H) });
    const b = waiting({ assembler_due: 70000, completed_at: iso(NOW - 89 * H) });
    const t = setup({
      bookings: [a, b], available: 0,
      funding: [movedElsewhere(100000),
        fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 40000, due_cents: 70000, created_at: iso(NOW - 24 * H) }),
        fundingRow(b, 1, 'needs_owner_ok', { amount_cents: 40000, due_cents: 70000, created_at: iso(NOW - 24 * H) })],
    });
    const out = await Promise.all([a, b].map(x => pay.approveTopup(t.sb, t.stripe, x.id, 'owner', ON)));
    for (const o of out) assert.equal(o.ok, true, o.error);
    assert.equal(t.calls.create.length, 2);
    assert.ok(counted(t) - unraised(t, 40000) <= 200000, `7-day total ${counted(t)}: a raise took it past the cap`);
    for (const call of t.calls.create) {
      const row = t.rows().find(r => r.idempotency_key === call.opts.idempotencyKey);
      assert.equal(row.amount_cents, call.params.amount, 'the row holds the amount its key asked for');
    }
  }
  // The hourly run sends another payout's bank transfer while Approve is
  // between its read and its claim.
  {
    const a = waiting({ assembler_due: 70000, completed_at: iso(NOW - 90 * H) });
    const b = waiting({ assembler_due: 60000, completed_at: iso(NOW - 89 * H) });
    const t = setup({
      bookings: [a, b], available: 0,
      funding: [movedElsewhere(120000), fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 50000, due_cents: 70000, created_at: iso(NOW - 24 * H) })],
    });
    let claimIssued; const claimGate = new Promise(r => { claimIssued = r; });
    let bSent; const sentGate = new Promise(r => { bSent = r; });
    const hold = (q, gate) => { const then = q.then.bind(q); q.then = (res, rej) => gate.then(() => then(res, rej)); return q; };
    const from = t.sb.from.bind(t.sb);
    t.sb.from = (table) => {
      const q = from(table);
      if (table !== 'easer_pay_funding') return q;
      const update = q.update.bind(q);
      q.update = (patch) => {
        const r = update(patch);
        if (patch?.status === 'requested' && patch.approved_by) { claimIssued(); return hold(r, sentGate); }
        return r;
      };
      const insert = q.insert.bind(q);
      q.insert = (row) => (row?.booking_id === b.id ? hold(insert(row), claimGate) : insert(row));
      return q;
    };
    const create = t.stripe.topups.create;
    t.stripe.topups.create = async (params, opts) => {
      const made = await create(params, opts);
      if (params.metadata.bookingId === b.id) bSent();
      return made;
    };
    const [approved] = await Promise.all([pay.approveTopup(t.sb, t.stripe, a.id, 'owner', ON), plan(t)]);
    assert.equal(approved.ok, true, approved.error);
    const sent = Object.fromEntries(t.calls.create.map(c => [c.params.metadata.bookingId, c.params.amount]));
    assert.equal(sent[b.id], 60000, 'the hourly run sent B within the cap');
    assert.equal(sent[a.id], 50000, 'Approve sends what the owner approved: the raise would pass the cap');
    assert.ok(counted(t) - unraised(t, 50000) <= 200000, `7-day total ${counted(t)}`);
  }
  // Between the claim and the send the row's amount may still change: the
  // :30 sync leaves a row written minutes ago to its writer, so one key never
  // goes to Stripe with two amounts.
  {
    const a = waiting();
    const claimed = fundingRow(a, 1, 'requested', { stripe_topup_id: null, approved_by: 'owner', approved_at: iso(NOW), created_at: iso(NOW - 24 * H), updated_at: iso(NOW) });
    const t = setup({ bookings: [a], available: 2000, funding: [claimed] });
    const now = await pay.syncTopups(t.sb, t.stripe, { now: NOW + 30000, enabled: true, floorActive: true });
    assert.equal(now.ok, true, now.error);
    assert.equal(t.calls.create.length, 0, 'not resent while Approve may still be sending it');
    assert.deepEqual([t.rows()[0].status, t.rows()[0].amount_cents], ['requested', 33237], 'nor closed or changed');
    await pay.syncTopups(t.sb, t.stripe, { now: NOW + H, enabled: true, floorActive: true });
    assert.deepEqual(t.calls.create.map(c => [c.opts.idempotencyKey, c.params.amount]), [[claimed.idempotency_key, 33237]], 'the next run sends its own key');
    // The owner is told the run that does: the next one, or the one after
    // when the row was written less than five minutes before it.
    const said = (row, now) => pay.fundingStatusForOwner(a, row, { now, topupEnabled: true, floorActive: true }) || '';
    assert.match(said(claimed, NOW + 60000), /We send the same request again at 9:30 AM CT on Dec 19;/);
    const late = { ...claimed, approved_at: iso(NOW + 27 * 60000), updated_at: iso(NOW + 27 * 60000) };
    assert.match(said(late, NOW + 28 * 60000), /We send the same request again at 10:30 AM CT on Dec 19;/);
    const t2 = setup({ bookings: [a], available: 2000, funding: [late] });
    await pay.syncTopups(t2.sb, t2.stripe, { now: NOW + 30 * 60000, enabled: true, floorActive: true });
    assert.equal(t2.calls.create.length, 0, 'the 9:30 run leaves it');
    await pay.syncTopups(t2.sb, t2.stripe, { now: NOW + 90 * 60000, enabled: true, floorActive: true });
    assert.equal(t2.calls.create.length, 1, 'the 10:30 run sends it, as the owner was told');
  }
});

// ── I3 ──────────────────────────────────────────────────────────────────────
await rule('I3', 'Try again now, Approve and the hourly run read the booking again: one paid or locked since is never funded', async () => {
  // The :00 release run lands between the owner's check and the planner's read.
  const atPlannerRead = (t, mutate) => {
    let fired = false;
    const from = t.sb.from.bind(t.sb);
    t.sb.from = (table) => {
      const q = from(table);
      if (table === 'bookings' && !fired) {
        const not = q.not.bind(q);
        q.not = (...args) => {
          if (!fired && args[0] === 'connect_transfer_waiting_since') { fired = true; mutate(); }
          return not(...args);
        };
      }
      return q;
    };
  };
  const live = (t, b) => t.sb.db.bookings.find(x => x.id === b.id);
  const paid = (t, b) => () => Object.assign(live(t, b), { stripe_transfer_id: 'tr_paid', payout_status: 'transferred', connect_transfer_waiting_since: null, connect_transfer_last_error: null });
  const locked = (t, b) => () => Object.assign(live(t, b), { financial_operation_key: `payout:connect:${b.id}`, financial_operation_type: 'payout_connect', financial_operation_started_at: iso(NOW) });
  for (const [name, change] of [['paid', paid], ['locked', locked]]) {
    const a = waiting();
    const t = setup({
      bookings: [a], available: 30000,
      funding: [fundingRow(a, 1, 'succeeded', { amount_cents: 25237 })],
      stripeTopups: [stripeTopup(a, 1, 25237, 'succeeded', 'available')],
    });
    atPlannerRead(t, change(t, a));
    const out = await pay.retryTopup(t.sb, t.stripe, a.id, 'owner', ON);
    assert.equal(out.ok, false, `Try again now, ${name} since: ${out.message || out.error}`);
    assert.equal(t.calls.create.length, 0, `Try again now, ${name} since: Stripe is not asked`);
    assert.equal(t.rows().length, 1, `Try again now, ${name} since: no row is written`);
  }
  {
    const a = waiting();
    const t = setup({ bookings: [a], available: 30000, funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 30000 })] });
    atPlannerRead(t, paid(t, a));
    const out = await pay.approveTopup(t.sb, t.stripe, a.id, 'owner', ON);
    assert.equal(out.ok, false, out.message || out.error);
    assert.equal(t.calls.create.length, 0, 'Approve, paid since: Stripe is not asked');
    assert.equal(t.rows()[0].status, 'not_needed', 'and the row waiting for the OK is closed');
  }
  // The hourly run: release-payouts takes its transfer lock after the run's
  // read and before it asks Stripe.
  {
    const a = waiting();
    const t = setup({ bookings: [a], available: 2000 });
    const list = t.stripe.topups.list;
    let fired = false;
    t.stripe.topups.list = async (params) => { if (!fired) { fired = true; locked(t, a)(); } return list(params); };
    const out = await plan(t);
    assert.equal(out.ok, true, out.error);
    assert.equal(t.calls.create.length, 0, 'the last look before asking sees the lock');
    assert.equal(t.rows().length, 0, 'nothing written');
  }
});

// ── I4 ──────────────────────────────────────────────────────────────────────
await rule('I4', 'a bank return after the money arrived is recorded whatever the row says, and nothing is pulled again by itself', async () => {
  for (const pausedWhenArrived of [false, true]) {
    const a = waiting();
    const t = setup({ bookings: [a], available: 2000, funding: [fundingRow(a, 1, 'pending')], stripeTopups: [stripeTopup(a, 1, 33237, 'pending', 'pending')] });
    const book = t.sb.db.bookings.find(b => b.id === a.id);
    const topup = t.stripe.store.find(x => x.id === `tu_${a.id}_1`);
    // The owner pauses the payout; the top-up arrives.
    if (pausedWhenArrived) book.payout_paused_at = iso(NOW);
    Object.assign(topup, { status: 'succeeded', balance_transaction: { id: 'txn1', status: 'available', available_on: sec(NOW) } });
    t.stripe.available += 33237;
    await pay.syncTopups(t.sb, t.stripe, { now: NOW + H, enabled: true, floorActive: true });
    assert.equal(t.rows()[0].status, pausedWhenArrived ? 'not_needed' : 'succeeded');
    // Resumed; the bank returns the top-up before the payout is sent.
    book.payout_paused_at = null;
    topup.status = 'reversed';
    t.stripe.available -= 33237;
    const sync = await pay.syncTopups(t.sb, t.stripe, { now: NOW + 26 * H, enabled: true, floorActive: true });
    const run = await plan(t, { now: NOW + 26 * H });
    const label = pausedWhenArrived ? 'closed as not needed' : 'arrived';
    assert.equal(t.rows()[0].status, 'reversed', `${label}: the return is recorded`);
    assert.equal(sync.reversed.length, 1, `${label}: the run reports it`);
    assert.equal(audits(t, 'easer_pay_topup_reversed').length, 1, `${label}: audited`);
    assert.equal(run.created.length, 0, `${label}: only the owner's Try again now asks again`);
  }
});

// ── I5 ──────────────────────────────────────────────────────────────────────
await rule('I5', 'the needs-your-OK alert names the amount Approve sends', async () => {
  const a = waiting();
  const t = setup({
    bookings: [a], available: 0, tables: FLOOR_ON,
    funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 25237, created_at: iso(NOW - 8 * 24 * H), updated_at: iso(NOW - 8 * 24 * H) })],
  });
  const loaded = await liveAlerts(t);
  assert.equal(loaded.ok, true, loaded.error);
  const ok = loaded.alerts.find(x => x.type === 'easer_pay_topup_needs_ok');
  assert.deepEqual([ok.action, ok.message], ['approve_easer_pay_topup', `Move $352.37 (first asked as $252.37) from your bank to pay Luis for ${a.ref}?`]);
  const out = await pay.approveTopup(t.sb, t.stripe, a.id, 'owner', ON);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(t.calls.create.map(c => c.params.amount), [35237], 'Approve sends the amount the alert named');
  // Without the planner's coverage: no amount, no button.
  const bare = pay.buildEaserPayAlerts({ now: NOW, bookings: [a], funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 25237 })], ...CAPS })[0];
  assert.equal(bare.action, 'review_timeline');
  assert.doesNotMatch(bare.message, /\$/, 'no amount is named');
});

// ── I6 ──────────────────────────────────────────────────────────────────────
await rule('I6', 'an account not ready: the words say money in Stripe pays other waiting payouts first, as it does', async () => {
  const a = waiting({ connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'Easer Stripe account not ready' });
  const b = waiting();
  const t = setup({ bookings: [a, b], available: 2000, funding: [fundingRow(a, 1, 'failed')] });
  const out = await pay.retryTopup(t.sb, t.stripe, a.id, 'owner', ON);
  assert.equal(out.ok, true, out.error);
  assert.match(out.message, /Luis's payout waits until their payout account is ready\. Until then, money in Stripe pays other waiting payouts first\./);
  assert.doesNotMatch(out.message, /waits in Stripe until/, 'never "the money waits in Stripe" for this Easer');
  // And so it does: the next run counts that money for the waiting payout.
  const run = await plan(t);
  assert.equal(run.ok, true, run.error);
  assert.equal(run.created.length, 0, 'the waiting payout is covered by the money just asked for');
  assert.deepEqual(run.skipped.filter(s => s.bookingId === b.id).map(s => s.why), ['covered']);
});

// ── I7 ──────────────────────────────────────────────────────────────────────
await rule('I7', 'a bank return after the latest request stops the automatic ask, and the words say so', async () => {
  const a = waiting();
  const t = setup({
    bookings: [a], available: 2000, tables: FLOOR_ON,
    funding: [
      fundingRow(a, 1, 'reversed', { resolved_at: iso(NOW - H), updated_at: iso(NOW - H) }),
      fundingRow(a, 2, 'refused', { failure_message: 'Top-ups are not enabled for this account.' }),
    ],
  });
  const loaded = await liveAlerts(t);
  assert.equal(loaded.ok, true, loaded.error);
  const mine = loaded.alerts.filter(x => x.bookingId === a.id);
  const refusedAlert = mine.find(x => x.type === 'easer_pay_topup_refused');
  assert.doesNotMatch(refusedAlert.message, /We ask Stripe again/, 'no time is promised');
  assert.match(refusedAlert.message, /Your bank returned the \$332\.37 moved earlier, so nothing is asked again by itself\. Try again now in Live Ops asks Stripe again\./);
  assert.equal(refusedAlert.action, 'retry_easer_pay_topup');
  assert.equal(mine.length, 1, 'the return is named in that one alert');
  const line = await withLive(() => pay.loadBookingFundingLine(t.sb, t.stripe, a.id));
  assert.match(line.line, /Your bank returned the \$332\.37 moved earlier, so nothing is asked again by itself\./);
  assert.doesNotMatch(line.line, /We ask Stripe again/);
  const run = await plan(t);
  assert.equal(run.created.length, 0, 'and the hourly run does not ask');
});

// ── I8 ──────────────────────────────────────────────────────────────────────
await rule('I8', 'what happens after a refusal is read on what the payout needs now, not the refused amount', async () => {
  const refused = (b, amount) => fundingRow(b, 1, 'refused', { amount_cents: amount, failure_message: 'Top-ups are not enabled for this account.' });
  // Refused over the limit; the payout needs less now: asked again by itself.
  {
    const a = waiting();
    const t = setup({ bookings: [a], available: 2000, tables: FLOOR_ON, funding: [refused(a, 150000)] });
    const alert = (await liveAlerts(t)).alerts.find(x => x.bookingId === a.id);
    assert.match(alert.message, /We ask Stripe again at 9:30 AM CT on Dec 19\./);
    assert.doesNotMatch(alert.message, /over the bank-transfer limit/);
    const run = await plan(t);
    assert.deepEqual([run.created.map(c => c.amountCents), run.needsOk.length], [[33237], 0], 'and the run asks by itself');
  }
  // Refused within the limit; the payout needs more now: back for the OK.
  {
    const a = waiting({ assembler_due: 152000 });
    const t = setup({ bookings: [a], available: 2000, tables: FLOOR_ON, funding: [refused(a, 33237)] });
    const alert = (await liveAlerts(t)).alerts.find(x => x.bookingId === a.id);
    assert.match(alert.message, /\$1500\.00 is over the bank-transfer limit, so at 9:30 AM CT on Dec 19 it comes back to Live Ops for your OK\./);
    assert.doesNotMatch(alert.message, /We ask Stripe again/);
    const run = await plan(t);
    assert.deepEqual([run.created.length, run.needsOk.map(c => c.amountCents)], [0, [150000]], 'and the run waits for the OK');
  }
  // What the payout needs is not known: no time is promised.
  const a = waiting();
  const said = pay.buildEaserPayAlerts({ now: NOW, bookings: [a], funding: [refused(a, 33237)], ...CAPS })[0];
  assert.doesNotMatch(said.message, /We ask Stripe again|comes back/);
});

// ── I9 ──────────────────────────────────────────────────────────────────────
await rule('I9', 'one balance is promised to one payout: the release order decides', async () => {
  // x completed first (release-payouts pays it first) but started waiting later.
  const x = waiting({ completed_at: iso(NOW - 90 * H), connect_transfer_waiting_since: iso(NOW - 50 * H) });
  const y = waiting({ completed_at: iso(NOW - 80 * H), connect_transfer_waiting_since: iso(NOW - 100 * H) });
  // Stripe has one payout's worth.
  const waitingAlerts = pay.buildEaserPayAlerts({ now: NOW, bookings: [y, x], funding: [], availableCents: 35237 })
    .filter(al => al.type === 'easer_payout_waiting_funds');
  const promised = waitingAlerts.filter(al => /is paid at the start of the next hour/.test(al.message));
  assert.deepEqual(promised.map(al => al.bookingId), [x.id], 'only the payout release-payouts pays first');
  assert.equal(waitingAlerts.find(al => al.bookingId === y.id).message,
    `Luis's $352.37 for ${y.ref} is approved. Stripe has $352.37. Older waiting payouts are paid from it first. Luis is paid when Stripe has the full amount.`);
  // The planner asks for the one release-payouts pays second.
  const t = setup({ bookings: [x, y], available: 35237 });
  const run = await plan(t);
  assert.equal(run.ok, true, run.error);
  assert.deepEqual(run.created.map(c => c.bookingId), [y.id]);
  // The Resume preview: covered only for the first.
  const t2 = setup({ bookings: [x, y], available: 35237 });
  assert.equal((await pay.previewReleaseFunding(t2.sb, t2.stripe, x, { now: NOW })).state, 'covered');
  const py = await pay.previewReleaseFunding(t2.sb, t2.stripe, y, { now: NOW });
  assert.deepEqual([py.state, py.aheadCents], ['short', 35237]);
  assert.ok(resumeTiming(y, { now: NOW, funding: py }).startsWith('Stripe has $0.00 of the $352.37 after older waiting payouts.'), resumeTiming(y, { now: NOW, funding: py }));
  // release-payouts pays in that one order.
  // Both reads (pending, then crew jobs part-way paid) go through the one order.
  const release = read('api/cron/release-payouts.js');
  assert.match(release, /const selectPayouts = \(columns, payoutStatus, limit\) => inReleaseOrder\(sb/);
  assert.match(release, /const pending = await selectPayouts\(columns, 'pending', 100\);[\s\S]*const partial = await selectPayouts\(columns, 'partial', 25\);/);
  assert.match(release, /data: \[\.\.\.\(pending\.data \|\| \[\]\), \.\.\.\(partial\.data \|\| \[\]\)\]/, 'one-pro payouts keep their place ahead of crew jobs');
});

// ── I10 ─────────────────────────────────────────────────────────────────────
await rule('I10', 'the Resume preview offers Try again now only where Live Ops shows it', async () => {
  const nr = waiting({ connect_transfer_waiting_since: null, connect_transfer_revision: 1, connect_transfer_last_error: 'Easer Stripe account not ready' });
  const t = setup({
    bookings: [nr], available: 22000, tables: FLOOR_ON,
    funding: [fundingRow(nr, 1, 'succeeded', { amount_cents: 20000 })],
    stripeTopups: [stripeTopup(nr, 1, 20000, 'succeeded', 'available')],
  });
  const out = await withLive(() => pay.previewReleaseFunding(t.sb, t.stripe, nr, { now: NOW }));
  assert.equal(out.topup, 'not_ready');
  assert.doesNotMatch(out.topupNext, /Try again now/);
  assert.equal(out.topupNext, "The rest is asked for once Luis's payout account is ready. Luis's payout waits until their payout account is ready. Until then, money in Stripe pays other waiting payouts first.");
  const loaded = await liveAlerts(t);
  assert.ok(loaded.alerts.every(al => al.action !== 'retry_easer_pay_topup'), 'Live Ops has no Try again now for it either');
});

// ── I11 ─────────────────────────────────────────────────────────────────────
await rule('I11', 'an earlier bank return is named once, as what it is', async () => {
  const a = waiting();
  const t = setup({
    bookings: [a], available: 22000, tables: FLOOR_ON,
    funding: [
      fundingRow(a, 1, 'reversed', { amount_cents: 15000, resolved_at: iso(NOW - H), updated_at: iso(NOW - H) }),
      fundingRow(a, 2, 'succeeded', { amount_cents: 20000 }),
    ],
    stripeTopups: [stripeTopup(a, 2, 20000, 'succeeded', 'available')],
  });
  const out = await withLive(() => pay.previewReleaseFunding(t.sb, t.stripe, a, { now: NOW }));
  assert.equal(out.topup, 'try_again');
  assert.equal(out.topupNext, 'Your bank returned the $150.00 moved earlier, so nothing is asked again by itself. Try again now in Live Ops asks Stripe for the rest.');
  const loaded = await liveAlerts(t);
  assert.equal(loaded.ok, true, loaded.error);
  const mine = loaded.alerts.filter(al => al.bookingId === a.id);
  assert.deepEqual(mine.map(al => al.type), ['easer_payout_waiting_funds'], 'one alert names the booking and the return');
  assert.match(mine[0].message, /Your bank returned the \$150\.00 moved earlier, so nothing is asked again by itself\./);
  assert.equal(mine[0].action, 'retry_easer_pay_topup');
});

// ── I12 ─────────────────────────────────────────────────────────────────────
await rule('I12', 'a row waiting for the OK that Stripe\'s money now covers is closed, and is not urgent meanwhile', async () => {
  const a = waiting();
  const t = setup({ bookings: [a], available: 35237, funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 33237 })] });
  const run = await plan(t);
  assert.equal(run.ok, true, run.error);
  assert.equal(t.rows()[0].status, 'not_needed', 'the :30 run closes it');
  assert.equal(audits(t, 'easer_pay_topup_not_needed').length, 1, 'audited');
  assert.equal(t.calls.create.length, 0);
  // The need comes back: a new row under a new key.
  t.stripe.available = 2000;
  await plan(t, { now: NOW + H });
  assert.deepEqual(t.rows().map(r => [r.seq, r.status, r.amount_cents]), [[1, 'not_needed', 33237], [2, 'pending', 33237]]);
  // Until the run closes it, Live Ops does not rank it with what needs the owner.
  const covered = { ok: true, failed: null, tagged: new Map(), onItsWay: new Map(), needs: new Map([[a.id, { dueCents: 35237, needCents: 0, fromAvailableCents: 35237, fromOnItsWayCents: 0 }]]) };
  const alert = pay.buildEaserPayAlerts({ now: NOW, bookings: [a], funding: [fundingRow(a, 1, 'needs_owner_ok', { amount_cents: 33237 })], ...CAPS, coverage: covered })[0];
  assert.deepEqual([alert.severity, alert.action], ['low', 'review_timeline']);
});

// ── I13 ─────────────────────────────────────────────────────────────────────
await rule('I13', 'a top-up Stripe accepted whose money is not in the balance yet is not called received', async () => {
  const a = waiting();
  const t = setup({
    bookings: [a], available: 2000, tables: FLOOR_ON,
    funding: [fundingRow(a, 1, 'succeeded', { amount_cents: 20000 })],
    stripeTopups: [stripeTopup(a, 1, 20000, 'succeeded', 'pending')],
  });
  const said = (await liveAlerts(t)).alerts.find(al => al.bookingId === a.id).message;
  assert.match(said, /Stripe accepted \$200\.00 from your bank; it is not in Stripe's balance yet, expected Dec 21\./);
  assert.doesNotMatch(said, /Stripe received/);
  const card = await withLive(() => pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW }));
  assert.equal(card.topups.open.find(r => r.bookingId === a.id).statusLabel, 'Accepted by Stripe, not in the balance yet');
  // In the balance: received.
  Object.assign(t.stripe.store[0].balance_transaction, { status: 'available', available_on: sec(NOW - H) });
  t.stripe.available += 20000;
  assert.match((await liveAlerts(t)).alerts.find(al => al.bookingId === a.id).message, /Stripe received \$200\.00 from your bank\./);
  const after = await withLive(() => pay.loadOwnerEaserPaySummary(t.sb, t.stripe, { now: NOW }));
  assert.equal(after.topups.open.find(r => r.bookingId === a.id).statusLabel, 'Received by Stripe');
});

// ── I14 ─────────────────────────────────────────────────────────────────────
await rule('I14', 'the :30 run is not "ok" when Stripe did not answer a request or refused a resend', async () => {
  const { runHeldPayFloor } = await import('../api/cron/held-pay-floor.js');
  const floorAnswers = t => {
    const settings = { payments: { payouts: { minimum_balance_by_currency: { usd: 37237 }, schedule: { interval: 'daily' } } } };
    t.stripe.balanceSettings.update = async () => settings;
    t.stripe.balanceSettings.retrieve = async () => settings;
  };
  await withLive(async () => {
    // A new request Stripe did not answer.
    const a = waiting();
    const t = setup({ bookings: [a], available: 2000, tables: FLOOR_ON });
    floorAnswers(t);
    t.stripe.topups.create = async () => { const e = new Error('Request timed out'); e.type = 'StripeConnectionError'; throw e; };
    const r = await runHeldPayFloor({ sb: t.sb, stripe: t.stripe, now: NOW });
    assert.equal(r.status, 'partial');
    assert.match(String(r.summary), new RegExp(`top-up request not answered by Stripe, so whether money moved is not known yet .*${a.ref}`));
    // A resend Stripe refused.
    const b = waiting();
    const t2 = setup({ bookings: [b], available: 2000, tables: FLOOR_ON, funding: [fundingRow(b, 1, 'requested', { stripe_topup_id: null, created_at: iso(NOW - 2 * H) })] });
    floorAnswers(t2);
    t2.stripe.topups.create = async () => { const e = new Error('Your bank account has not been verified.'); e.type = 'StripeInvalidRequestError'; e.statusCode = 400; throw e; };
    const r2 = await runHeldPayFloor({ sb: t2.sb, stripe: t2.stripe, now: NOW });
    assert.equal(r2.status, 'partial');
    assert.match(String(r2.summary), new RegExp(`top-up resend refused: ${b.ref} \\(Your bank account has not been verified\\.\\)`));
  });
});

const failed = results.filter(r => !r.ok).map(r => r.id);
if (failed.length) {
  console.error(`\nEaser pay top-up coverage tests FAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log('\nEaser pay top-up coverage tests passed.');

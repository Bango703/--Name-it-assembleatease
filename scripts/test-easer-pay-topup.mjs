#!/usr/bin/env node
// Automatic top-ups for Easer pay already paid out to the bank
// (api/_easer-pay-in-stripe.js planAndCreateTopups / syncTopups / approveTopup).
//
// When a resumed payout's charge was already sent to the bank, the release
// cron marks it waiting for funds. With EASER_PAY_AUTO_TOPUP_ENABLED=true the
// floor cron pulls the shortfall back from the bank with a Stripe top-up,
// within caps, and mirrors Stripe's answer. Off by default.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import {
  approveTopup,
  OPEN_FUNDING_STATUSES,
  planAndCreateTopups,
  syncTopups,
  TOPUP_STATEMENT_DESCRIPTOR,
} from '../api/_easer-pay-in-stripe.js';

const NOW = Date.now();
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'EASER_PAY_AUTO_TOPUP_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_AFTER_HOURS']) delete process.env[k];

let n = 0;
function waiting(over = {}) {
  n++;
  return {
    id: `wb${n}`, ref: `AAE-W${n}`, status: 'completed', assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    payment_status: 'captured', payout_status: 'pending', payout_review_status: null,
    stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
    financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
    connect_transfer_waiting_since: iso(NOW - 100 * H + n * 60000),
    ...over,
  };
}
const UNIQUE = {
  easer_pay_funding: [['idempotency_key'], ['booking_id', 'seq'], { cols: ['booking_id'], where: r => OPEN_FUNDING_STATUSES.includes(r.status) }],
};

function setup({ bookings = [], funding = [], available = 2000, create, topups = {} } = {}) {
  const calls = { create: [], retrieve: [] };
  const sb = createFakeSupabase({ tables: { bookings, easer_pay_funding: funding, financial_event_audit: [] }, unique: UNIQUE });
  const stripe = {
    calls,
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: available }], pending: [{ currency: 'usd', amount: 0 }] }; } },
    topups: {
      async create(params, opts) {
        calls.create.push({ params, opts, rowsAtCall: sb.db.easer_pay_funding.map(r => ({ ...r })) });
        if (create) return create(params, opts);
        return { id: `tu_${params.metadata.bookingId}_${params.metadata.seq}`, status: 'pending', expected_availability_date: Math.floor((NOW + 5 * 24 * H) / 1000) };
      },
      async retrieve(id) {
        calls.retrieve.push(id);
        if (!topups[id]) throw new Error('no such top-up');
        return topups[id];
      },
    },
  };
  const rows = () => sb.db.easer_pay_funding;
  return { sb, stripe, calls, rows };
}

// ── Off by default ──────────────────────────────────────────────────────────
{
  const t = setup({ bookings: [waiting()] });
  const out = await planAndCreateTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(out.enabled, false);
  assert.equal(t.calls.create.length, 0, 'with the flag off, no top-up is ever created');
  assert.equal(t.rows().length, 0);
  console.log('PASS the flag is off by default and nothing moves');
}

// ── Paused rows never funded; FIFO cumulative amounts ───────────────────────
{
  const a = waiting();
  const paused = waiting({ payout_paused_at: iso(NOW - H) });
  const b = waiting({ assembler_due: 10000 });
  const disputed = waiting({ stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' });
  const t = setup({ bookings: [a, paused, b, disputed], available: 2000 });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(out.ok, true, out.error);
  const amounts = Object.fromEntries(t.rows().map(r => [r.booking_id, r.amount_cents]));
  assert.ok(!(paused.id in amounts), 'a paused payout is never funded');
  assert.ok(!(disputed.id in amounts), 'nor one under a dispute');
  assert.equal(amounts[a.id], 35237 - 2000, 'the first waiting payout is funded net of available');
  assert.equal(amounts[b.id], 10000, 'the next one in full, because available is already spoken for');
  assert.deepEqual(t.calls.create.map(c => c.params.metadata.bookingId), [a.id, b.id], 'oldest wait first');
  console.log('PASS paused and held payouts are never funded; amounts follow FIFO cumulative need');
}

// Money already on its way counts as covered, in order.
{
  const a = waiting();
  const b = waiting({ assembler_due: 10000 });
  const open = { id: 'f-open', booking_id: a.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'pending', stripe_topup_id: 'tu_open', idempotency_key: `easer-pay-topup-${a.id}-1`, created_at: iso(NOW - H) };
  const t = setup({ bookings: [a, b], funding: [open], available: 2000 });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 1);
  assert.equal(t.calls.create[0].params.metadata.bookingId, b.id);
  assert.equal(t.calls.create[0].params.amount, 10000, 'an open top-up covers its own payout, not the next one');
  console.log('PASS an open top-up is counted once, for the payout it funds');
}

// ── Caps: owner OK, no Stripe call ──────────────────────────────────────────
{
  const big = waiting({ assembler_due: 150000 });
  const t = setup({ bookings: [big], available: 0 });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 0, 'over the per-top-up limit: no Stripe call');
  assert.equal(t.rows()[0].status, 'needs_owner_ok');
  assert.deepEqual(out.needsOk.map(r => r.ref), [big.ref]);

  const weekly = { id: 'f-week', booking_id: 'other', seq: 1, due_cents: 190000, amount_cents: 190000, available_cents_at_request: 0, status: 'used', idempotency_key: 'easer-pay-topup-other-1', created_at: iso(NOW - 2 * 24 * H) };
  const small = waiting({ assembler_due: 20000 });
  const t2 = setup({ bookings: [small], funding: [weekly], available: 0 });
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t2.calls.create.length, 0, 'over the rolling 7-day limit: no Stripe call');
  assert.equal(t2.rows().find(r => r.booking_id === small.id).status, 'needs_owner_ok');

  // The owner's OK runs the same create path.
  const approved = await approveTopup(t.sb, t.stripe, big.id, 'owner', { now: NOW, floorActive: true });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(t.calls.create.length, 1);
  const row = t.rows()[0];
  assert.equal(row.approved_by, 'owner');
  assert.ok(row.approved_at);
  assert.equal(row.status, 'pending');
  assert.equal((await approveTopup(t.sb, t.stripe, big.id, 'owner', { now: NOW, floorActive: true })).ok, false, 'an approval is used once');
  console.log('PASS a top-up over a cap waits for the owner, and the owner\'s OK creates it once');
}

// ── Row first, then Stripe; key format; descriptor ──────────────────────────
{
  const a = waiting();
  const t = setup({ bookings: [a], available: 0 });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  const call = t.calls.create[0];
  assert.equal(call.opts.idempotencyKey, `easer-pay-topup-${a.id}-1`, 'key easer-pay-topup-<id>-<seq>');
  const atCall = call.rowsAtCall.find(r => r.idempotency_key === call.opts.idempotencyKey);
  assert.ok(atCall && atCall.status === 'requested', 'the row is written before Stripe is called');
  assert.equal(call.params.statement_descriptor, TOPUP_STATEMENT_DESCRIPTOR);
  assert.ok(call.params.statement_descriptor.length <= 15 && /^[\x20-\x7e]+$/.test(call.params.statement_descriptor), 'Stripe allows 15 ASCII characters');
  assert.equal(call.params.currency, 'usd');
  assert.deepEqual(call.params.metadata, { type: 'easer_pay_funding', bookingId: a.id, bookingRef: a.ref, seq: '1' });
  const row = t.rows()[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.stripe_topup_id, `tu_${a.id}_1`);
  assert.ok(row.expected_available_at, 'the date comes from Stripe');
  console.log('PASS the row is written first, keyed per booking and sequence, with a valid descriptor');
}

// ── A refused top-up is not retried ─────────────────────────────────────────
{
  const a = waiting();
  const refusal = Object.assign(new Error('Top-ups are not enabled for this account.'), { type: 'StripeInvalidRequestError', statusCode: 400, code: 'topups_not_enabled' });
  const t = setup({ bookings: [a], available: 0, create: () => { throw refusal; } });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(out.refused.length, 1);
  assert.equal(t.rows()[0].status, 'refused');
  assert.equal(t.rows()[0].failure_code, 'topups_not_enabled');
  assert.match(t.rows()[0].failure_message, /not enabled/);
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 1, 'a refused top-up is not retried automatically');
  assert.ok(t.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_refused' && r.status === 'failed'), 'the refusal is visible');

  // No answer at all: the same key is asked again, never a new one.
  const b = waiting();
  let tries = 0;
  const t2 = setup({ bookings: [b], available: 0, create: () => { tries++; if (tries === 1) throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); return { id: 'tu_late', status: 'pending' }; } });
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t2.rows()[0].status, 'requested');
  await syncTopups(t2.sb, t2.stripe, { now: NOW });
  assert.equal(t2.calls.create.length, 2);
  assert.equal(t2.calls.create[1].opts.idempotencyKey, t2.calls.create[0].opts.idempotencyKey, 'same key on retry');
  assert.equal(t2.rows()[0].stripe_topup_id, 'tu_late');
  console.log('PASS a refusal is final and visible; an unanswered request is retried under the same key');
}

// ── Sync mirrors Stripe ─────────────────────────────────────────────────────
{
  const paid = waiting({ stripe_transfer_id: 'tr_paid', payout_status: 'transferred' });
  const arriving = waiting();
  const repaused = waiting({ payout_paused_at: iso(NOW - H) });
  const failing = waiting();
  const reversedAfterUse = waiting({ stripe_transfer_id: 'tr_x', payout_status: 'transferred' });
  const row = (b, status, topupId) => ({ id: `f-${b.id}`, booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status, stripe_topup_id: topupId, idempotency_key: `easer-pay-topup-${b.id}-1`, created_at: iso(NOW - 3 * H), updated_at: iso(NOW - 3 * H) });
  const t = setup({
    bookings: [paid, arriving, repaused, failing, reversedAfterUse],
    funding: [row(paid, 'pending', 'tu_paid'), row(arriving, 'pending', 'tu_arriving'), row(repaused, 'pending', 'tu_repaused'), row(failing, 'pending', 'tu_failing'), row(reversedAfterUse, 'used', 'tu_rev')],
    topups: {
      tu_paid: { id: 'tu_paid', status: 'succeeded' },
      tu_arriving: { id: 'tu_arriving', status: 'succeeded' },
      tu_repaused: { id: 'tu_repaused', status: 'pending' },
      tu_failing: { id: 'tu_failing', status: 'failed', failure_code: 'account_closed', failure_message: 'The bank account is closed.' },
      tu_rev: { id: 'tu_rev', status: 'reversed' },
    },
  });
  const out = await syncTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(out.ok, true, out.error);
  const status = id => t.rows().find(r => r.booking_id === id).status;
  assert.equal(status(paid.id), 'used', 'succeeded and the Easer was paid: used');
  assert.equal(status(arriving.id), 'succeeded', 'succeeded and not yet sent: succeeded');
  assert.equal(status(repaused.id), 'pending', 're-paused while Stripe still says pending: stays pending, the state Stripe gives');
  assert.equal(status(failing.id), 'failed');
  assert.equal(t.rows().find(r => r.booking_id === failing.id).failure_code, 'account_closed', 'Stripe\'s reason is kept');
  assert.equal(status(reversedAfterUse.id), 'reversed');
  assert.deepEqual(out.reversed.map(r => r.afterUse), [true]);
  assert.ok(t.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_reversed' && r.status === 'failed'), 'a reversal after use is raised');
  assert.ok(t.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_failed'));
  console.log('PASS sync mirrors Stripe and marks used and not_needed from the booking');
}

// ── Re-paused during a pending top-up, then resumed: one bank debit ─────────
// The pending top-up stays open while Stripe says pending, so the planner sees
// it, counts it as covered, and never pulls the same shortfall twice.
{
  const a = waiting();
  const t = setup({ bookings: [a], available: 2000 });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 1);
  const topupId = t.rows()[0].stripe_topup_id;
  t.stripe.topups.retrieve = async id => ({ id, status: 'pending' });
  t.sb.db.bookings[0].payout_paused_at = iso(NOW);
  await syncTopups(t.sb, t.stripe, { now: NOW });
  assert.equal(t.rows()[0].status, 'pending', 'still pending at Stripe: still open here');
  t.sb.db.bookings[0].payout_paused_at = null;
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW + H });
  assert.equal(t.calls.create.length, 1, 'no second top-up for the same shortfall');
  // Stripe later fails it: the row follows Stripe.
  t.stripe.topups.retrieve = async id => ({ id, status: 'failed', failure_code: 'insufficient_funds', failure_message: 'The bank declined.' });
  await syncTopups(t.sb, t.stripe, { now: NOW + 2 * H });
  assert.equal(t.rows()[0].status, 'failed', 'Stripe\'s later answer is mirrored');
  assert.equal(t.rows()[0].stripe_topup_id, topupId);
  // Succeeded while re-paused: now it is closed as not needed.
  const b = waiting({ payout_paused_at: iso(NOW) });
  const t2 = setup({
    bookings: [b],
    funding: [{ id: 'f-b', booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'pending', stripe_topup_id: 'tu_b', idempotency_key: `easer-pay-topup-${b.id}-1`, created_at: iso(NOW - H), updated_at: iso(NOW - H) }],
    topups: { tu_b: { id: 'tu_b', status: 'succeeded' } },
  });
  await syncTopups(t2.sb, t2.stripe, { now: NOW });
  assert.equal(t2.rows()[0].status, 'not_needed');
  console.log('PASS a re-pause during a pending top-up never leads to a second bank debit');
}

// ── No top-up unless Stripe is keeping Easer pay back ───────────────────────
// Without the floor, money moved from the bank can go straight back in the
// next automatic payout, and the booking would then wait forever.
{
  const a = waiting();
  const t = setup({ bookings: [a], available: 0 });
  process.env.HELD_PAY_FLOOR_ENABLED = 'false';
  const off = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, now: NOW });
  assert.equal(off.floorActive, false);
  assert.equal(t.calls.create.length, 0, 'floor flag off: no top-up');
  assert.deepEqual(off.skipped, [{ ref: a.ref, why: 'floor_not_active' }], 'and the cron can say which payout waits for it');

  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  t.sb.db.platform_held_pay_floor = [
    { id: 'p1', created_at: iso(NOW - 3 * H), status: 'applied', floor_cents: 37237 },
    { id: 'p2', created_at: iso(NOW - H), status: 'refused', floor_cents: 37237, error: 'no' },
  ];
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, now: NOW });
  assert.equal(t.calls.create.length, 0, 'floor on but its last write was refused: no top-up');
  const approve = await approveTopup(t.sb, t.stripe, a.id, 'owner', { now: NOW });
  assert.equal(approve.ok, false);
  assert.match(approve.error, /^Nothing was moved\./, 'the owner\'s OK is refused with the reason, not silently made');

  t.sb.db.platform_held_pay_floor.push({ id: 'p3', created_at: iso(NOW - 0.5 * H), status: 'unchanged', floor_cents: 37237 });
  const on = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, now: NOW });
  assert.equal(on.floorActive, true);
  assert.equal(t.calls.create.length, 1, 'floor on and confirmed: the top-up is made');
  delete process.env.HELD_PAY_FLOOR_ENABLED;

  const cron = readFileSync(new URL('../api/cron/held-pay-floor.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(cron, /why === 'floor_not_active'/, 'the cron logs partial when a top-up waits for the floor');
  console.log('PASS no top-up is made, automatically or on the owner\'s OK, unless the floor keeps it in Stripe');
}

console.log('\nEaser pay top-up tests passed.');

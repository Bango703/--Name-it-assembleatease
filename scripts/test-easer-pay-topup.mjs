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
  autoTopupConfig,
  listRecentStripeTopups,
  IN_FLIGHT_FUNDING_STATUSES,
  planAndCreateTopups,
  retryTopup,
  syncTopups,
  topupRetryState,
  TOPUP_STATEMENT_DESCRIPTOR,
} from '../api/_easer-pay-in-stripe.js';
import { topupActionResponse } from '../api/owner/easer-pay-in-stripe.js';
import { topupIdempotencyKey } from '../api/_topup-bank-mandate.js';
import { evidenceHoldActive } from '../api/booking/_completion-evidence.js';

const NOW = Date.now();
const FIXTURE_CLOCK_FLOOR = Date.parse('2026-12-20T00:30:07Z');
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'EASER_PAY_AUTO_TOPUP_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_AFTER_HOURS', 'EASER_PAY_TOPUP_RETRY_HOURS']) delete process.env[k];

let n = 0;
function waiting(over = {}) {
  n++;
  return {
    id: `wb${n}`, ref: `AAE-W${n}`, status: 'completed', assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    payment_status: 'captured', payout_status: 'pending', payout_review_status: null,
    stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
    financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
    // Anchored to the earlier of the real clock and the test's own fixed
    // clocks (the earliest is 2026-12-20 00:30 UTC), so a payout is always
    // already waiting when a fixed-clock section plans at that time. Anchored
    // to the real clock alone, it started after that moment on 2026-12-24
    // and every fixed-clock section saw nothing waiting.
    connect_transfer_waiting_since: iso(Math.min(NOW, FIXTURE_CLOCK_FLOOR) - 100 * H + n * 60000),
    ...over,
  };
}
// The table's unique rules, as migrations 141 and 142 write them: one request
// in flight per booking (an arrived one no longer counts).
const UNIQUE = {
  easer_pay_funding: [['idempotency_key'], ['stripe_topup_id'], ['booking_id', 'seq'], { cols: ['booking_id'], where: r => IN_FLIGHT_FUNDING_STATUSES.includes(r.status) }],
};

// The Stripe fake: balance, and top-ups as Stripe keeps them. Every top-up the
// fake makes is kept in `stripe.store`, so a later list shows it the way
// Stripe would. list() answers newest first, filters created.gte, and pages
// with limit / starting_after / has_more. stripeTopups seeds the store (a
// top-up we never heard about, the owner's Dashboard Add funds); listFails
// makes every list call throw it.
// tables, rpc and failOn reach the fake Supabase (completion photos, the
// photo-count RPC, a read that fails).
// The owner allowed bank pulls a month ago (migration 146's row): every new
// top-up names that bank (api/_topup-bank-mandate.js). The mandate test
// (scripts/test-easer-pay-topup-mandate.mjs) covers the bank not allowed.
const BANK = 'ba_test';
const ACTIVE_BANK = { currency: 'usd', status: 'active', reason: null, payment_method_id: BANK, bank_account_id: BANK, setup_intent_id: 'seti_test', mandate_id: 'mandate_test', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 30 * 24 * H) };
const keyFor = (bookingId, seq) => topupIdempotencyKey(bookingId, seq, BANK);
function setup({ bookings = [], funding = [], available = 2000, create, topups = {}, stripeTopups = [], listFails = null, tables = {}, rpc = {}, failOn = {} } = {}) {
  const calls = { create: [], retrieve: [], list: [] };
  const sb = createFakeSupabase({ tables: { bookings, easer_pay_funding: funding, financial_event_audit: [], platform_topup_funding_source: [{ ...ACTIVE_BANK }], ...tables }, unique: UNIQUE, rpc, failOn });
  const store = stripeTopups.map(t => ({ ...t }));
  const stripe = {
    calls,
    store,
    // When the fake stamps a top-up it makes (seconds); tests may set it.
    clockSec: null,
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: available }], pending: [{ currency: 'usd', amount: 0 }] }; } },
    topups: {
      async create(params, opts) {
        calls.create.push({ params, opts, rowsAtCall: sb.db.easer_pay_funding.map(r => ({ ...r })) });
        const made = create
          ? create(params, opts)
          : { id: `tu_${params.metadata.bookingId}_${params.metadata.seq}`, status: 'pending', expected_availability_date: Math.floor((NOW + 5 * 24 * H) / 1000) };
        if (made?.id && !store.some(t => t.id === made.id)) {
          store.push({ amount: params.amount, currency: 'usd', metadata: params.metadata, created: stripe.clockSec ?? Math.floor(Date.now() / 1000), ...made });
        }
        return made;
      },
      async retrieve(id) {
        calls.retrieve.push(id);
        if (!topups[id]) throw new Error('no such top-up');
        return topups[id];
      },
      async list(params = {}) {
        calls.list.push(params);
        if (listFails) throw listFails;
        const gte = params.created?.gte ?? -Infinity;
        const all = store.filter(t => Number(t.created) >= gte).sort((a, b) => Number(b.created) - Number(a.created));
        const from = params.starting_after ? all.findIndex(t => t.id === params.starting_after) + 1 : 0;
        const limit = Math.min(100, params.limit || 10);
        return { object: 'list', data: all.slice(from, from + limit).map(t => ({ ...t })), has_more: from + limit < all.length };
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
  assert.deepEqual(t.calls.create.map(c => c.params.metadata.bookingId), [a.id, b.id], 'in release order (oldest completion first)');
  console.log('PASS paused and held payouts are never funded; amounts follow FIFO cumulative need');
}

// Money already on its way counts as covered, in order.
{
  const a = waiting();
  const b = waiting({ assembler_due: 10000 });
  const open = { id: 'f-open', booking_id: a.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'pending', stripe_topup_id: 'tu_open', idempotency_key: `easer-pay-topup-${a.id}-1`, created_at: iso(NOW - H) };
  // Stripe lists it too: coverage is read from Stripe, never from the table.
  const listed = { id: 'tu_open', amount: 33237, currency: 'usd', status: 'pending', created: Math.floor((NOW - H) / 1000), metadata: { bookingId: a.id, seq: '1' } };
  const t = setup({ bookings: [a, b], funding: [open], available: 2000, stripeTopups: [listed] });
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
  const approved = await approveTopup(t.sb, t.stripe, big.id, 'owner', { now: NOW, floorActive: true, enabled: true });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(t.calls.create.length, 1);
  const row = t.rows()[0];
  assert.equal(row.approved_by, 'owner');
  assert.ok(row.approved_at);
  assert.equal(row.status, 'pending');
  assert.equal((await approveTopup(t.sb, t.stripe, big.id, 'owner', { now: NOW, floorActive: true, enabled: true })).ok, false, 'an approval is used once');
  console.log('PASS a top-up over a cap waits for the owner, and the owner\'s OK creates it once');
}

// ── Row first, then Stripe; key format; descriptor ──────────────────────────
{
  const a = waiting();
  const t = setup({ bookings: [a], available: 0 });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  const call = t.calls.create[0];
  assert.equal(call.opts.idempotencyKey, keyFor(a.id, 1), 'key easer-pay-topup-<id>-<seq>-<bank>');
  assert.equal(call.params.payment_method, BANK, 'the top-up names the bank the owner allowed');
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

// ── A refused top-up is not asked again inside its window ──────────────────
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
  assert.equal(t.calls.create.length, 1, 'a refused top-up is not asked again before its retry time');
  assert.ok(t.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_refused' && r.status === 'failed'), 'the refusal is visible');

  // No answer at all: the same key is asked again, never a new one.
  const b = waiting();
  let tries = 0;
  const t2 = setup({ bookings: [b], available: 0, create: () => { tries++; if (tries === 1) throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); return { id: 'tu_late', status: 'pending' }; } });
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t2.rows()[0].status, 'requested');
  // A sync in the same moment leaves it to the run still sending it.
  await syncTopups(t2.sb, t2.stripe, { now: NOW + 60000, enabled: true, floorActive: true });
  assert.equal(t2.calls.create.length, 1, 'a row just written is not resent under its writer');
  // The next :30 run sends the same key again.
  await syncTopups(t2.sb, t2.stripe, { now: NOW + H, enabled: true, floorActive: true });
  assert.equal(t2.calls.create.length, 2);
  assert.equal(t2.calls.create[1].opts.idempotencyKey, t2.calls.create[0].opts.idempotencyKey, 'same key on retry');
  assert.equal(t2.rows()[0].stripe_topup_id, 'tu_late');
  console.log('PASS a refusal waits for its retry time and is visible; an unanswered request is retried under the same key');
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
  assert.deepEqual(off.skipped, [{ ref: a.ref, bookingId: a.id, why: 'floor_not_active' }], 'and the cron can say which payout waits for it');

  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  t.sb.db.platform_held_pay_floor = [
    { id: 'p1', created_at: iso(NOW - 3 * H), status: 'applied', floor_cents: 37237 },
    { id: 'p2', created_at: iso(NOW - H), status: 'refused', floor_cents: 37237, error: 'no' },
  ];
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, now: NOW });
  assert.equal(t.calls.create.length, 0, 'floor on but its last write was refused: no top-up');
  const approve = await approveTopup(t.sb, t.stripe, a.id, 'owner', { now: NOW, enabled: true });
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

// ── A refused top-up is asked again automatically, after its window ────────
// AAE-JMVJPSQXFJ, 2026-12-20 00:30 UTC: Stripe refused the $332.37 top-up.
// Nothing moved, so the planner asks again by itself, under a new key. A
// refusal only the owner can fix (the bank not verified, no mandate) is not
// on this clock: it waits for Allow bank pulls
// (scripts/test-easer-pay-topup-mandate.mjs). This clock is for the rest.
const BANK_UNVERIFIED = 'Your default usd bank account has not been verified. Please follow https://stripe.com/docs/connect/top-ups to verify your bank account before retrying.';
const RETRYABLE_REFUSAL = 'Top-ups are temporarily unavailable for this account.';
const stripeRefusal = (message = RETRYABLE_REFUSAL) => Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode: 400 });
const REFUSED_AT = Date.parse('2026-12-20T00:30:07Z');
const closedRow = (b, status, over = {}) => ({
  id: `f-${b.id}-${over.seq || 1}`, booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
  status, stripe_topup_id: status === 'refused' ? null : `tu_${b.id}`, idempotency_key: `easer-pay-topup-${b.id}-${over.seq || 1}`,
  failure_message: status === 'refused' ? RETRYABLE_REFUSAL : 'The bank declined.',
  created_at: iso(REFUSED_AT), updated_at: iso(REFUSED_AT), resolved_at: iso(REFUSED_AT), ...over,
});
{
  assert.equal(autoTopupConfig().retryHours, 24, 'EASER_PAY_TOPUP_RETRY_HOURS defaults to 24');
  for (const [raw, hours] of [['6', 6], ['0', 1], ['-3', 1], ['abc', 24], ['', 24]]) {
    process.env.EASER_PAY_TOPUP_RETRY_HOURS = raw;
    assert.equal(autoTopupConfig().retryHours, hours, `EASER_PAY_TOPUP_RETRY_HOURS=${JSON.stringify(raw)} reads ${hours} (minimum 1)`);
  }
  delete process.env.EASER_PAY_TOPUP_RETRY_HOURS;

  const a = waiting();
  let refuse = true;
  const t = setup({ bookings: [a], available: 2000, create: (params) => {
    if (refuse) throw stripeRefusal();
    return { id: `tu_${params.metadata.bookingId}_${params.metadata.seq}`, status: 'pending' };
  } });
  const first = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(first.refused.length, 1);
  assert.equal(t.rows()[0].status, 'refused');
  assert.equal(t.rows()[0].resolved_at, iso(REFUSED_AT));

  // Every hourly run up to and including the same :30 run the next day waits.
  // The retry run is on the floor-run grid, so the time the owner is told is
  // the run that asks: 01:30 UTC Dec 21 (7:30 PM CT Dec 20).
  for (const at of ['2026-12-20T01:30:02Z', '2026-12-20T12:30:05Z', '2026-12-21T00:29:00Z', '2026-12-21T00:30:03Z']) {
    const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: Date.parse(at) });
    assert.deepEqual(out.skipped, [{ ref: a.ref, bookingId: a.id, why: 'retry_later', retryAt: '2026-12-21T01:30:00.000Z' }], `not asked again at ${at}`);
  }
  assert.equal(t.calls.create.length, 1, 'no Stripe call inside the window');
  assert.deepEqual(topupRetryState(t.rows(), { now: Date.parse('2026-12-21T00:30:03Z'), retryHours: 24 }).state, 'wait');

  refuse = false;
  const retried = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: Date.parse('2026-12-21T01:30:04Z') });
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.created.length, 1, 'asked again after the window');
  assert.equal(t.calls.create.length, 2);
  const second = t.calls.create[1];
  assert.equal(second.opts.idempotencyKey, keyFor(a.id, 2), 'a new key, seq 2');
  assert.notEqual(second.opts.idempotencyKey, t.calls.create[0].opts.idempotencyKey);
  assert.equal(second.params.amount, 35237 - 2000, 'the same amount rule: the shortfall net of available');
  assert.equal(second.params.metadata.seq, '2');
  const seq2 = t.rows().find(r => r.seq === 2);
  assert.equal(seq2.status, 'pending');
  assert.equal(seq2.approved_by, undefined, 'an automatic retry is not recorded as an owner approval');
  assert.equal(t.rows().find(r => r.seq === 1).status, 'refused', 'the refused row stays as it was');
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: Date.parse('2026-12-21T02:30:04Z') });
  assert.equal(t.calls.create.length, 2, 'the open retry is not doubled');

  // A shorter window from the env, and a refusal again restarts the clock.
  process.env.EASER_PAY_TOPUP_RETRY_HOURS = '2';
  const b = waiting();
  const t2 = setup({ bookings: [b], available: 0, create: () => { throw stripeRefusal('Top-ups are not enabled for this account.'); } });
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: REFUSED_AT });
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: Date.parse('2026-12-20T02:30:05Z') });
  assert.equal(t2.calls.create.length, 1, 'two hours after a refusal at 00:30:07 is the 03:30 run, not 02:30');
  await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: Date.parse('2026-12-20T03:30:05Z') });
  assert.equal(t2.calls.create.length, 2);
  assert.deepEqual(t2.rows().map(r => [r.seq, r.status]), [[1, 'refused'], [2, 'refused']]);
  const again = await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: Date.parse('2026-12-20T04:30:05Z') });
  assert.deepEqual(again.skipped.map(s => [s.why, s.retryAt]), [['retry_later', '2026-12-20T06:30:00.000Z']], 'the clock restarts from the latest refusal');
  delete process.env.EASER_PAY_TOPUP_RETRY_HOURS;

  // Every existing gate still applies: over a cap, the retry waits for the owner.
  const big = waiting({ assembler_due: 150000 });
  const t3 = setup({ bookings: [big], funding: [closedRow(big, 'refused')], available: 0 });
  const capped = await planAndCreateTopups(t3.sb, t3.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 26 * H });
  assert.equal(t3.calls.create.length, 0, 'over the per-top-up cap: no Stripe call');
  assert.deepEqual(capped.needsOk.map(r => [r.ref, r.seq]), [[big.ref, 2]]);
  assert.equal(t3.rows().find(r => r.seq === 2).status, 'needs_owner_ok');
  // Floor off: no retry either.
  const t4 = setup({ bookings: [waiting()], funding: [], available: 0 });
  t4.sb.db.easer_pay_funding.push(closedRow(t4.sb.db.bookings[0], 'refused'));
  const noFloor = await planAndCreateTopups(t4.sb, t4.stripe, { enabled: true, floorActive: false, now: REFUSED_AT + 26 * H });
  assert.equal(t4.calls.create.length, 0);
  assert.equal(noFloor.skipped[0].why, 'floor_not_active');
  // Covered by then: nothing is asked.
  const t5 = setup({ bookings: [waiting()], funding: [], available: 50000 });
  t5.sb.db.easer_pay_funding.push(closedRow(t5.sb.db.bookings[0], 'refused'));
  const covered = await planAndCreateTopups(t5.sb, t5.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 26 * H });
  assert.equal(t5.calls.create.length, 0);
  assert.equal(covered.skipped[0].why, 'covered');
  console.log('PASS a refused top-up is asked again after EASER_PAY_TOPUP_RETRY_HOURS, as seq 2 under a new key, inside every cap');
}

// ── Failed, canceled or returned top-ups are never asked again automatically
{
  for (const status of ['failed', 'canceled', 'reversed']) {
    const a = waiting();
    const t = setup({ bookings: [a], funding: [closedRow(a, status, { resolved_at: iso(REFUSED_AT - 30 * 24 * H) })], available: 0 });
    const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 60 * 24 * H });
    assert.equal(t.calls.create.length, 0, `${status}: the bank was reached, so no automatic repeat`);
    assert.deepEqual(out.skipped, [{ ref: a.ref, bookingId: a.id, why: 'not_retried' }]);
    assert.equal(topupRetryState(t.rows(), { now: REFUSED_AT + 60 * 24 * H }).state, 'owner');
  }
  // A refusal for a reused key may sit on a top-up Stripe already made: a new
  // key could pull the money twice, so it is never repeated automatically.
  const idem = waiting();
  const ti = setup({ bookings: [idem], funding: [closedRow(idem, 'refused', { failure_code: 'StripeIdempotencyError', failure_message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' })], available: 0 });
  const idemOut = await planAndCreateTopups(ti.sb, ti.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 30 * 24 * H });
  assert.equal(ti.calls.create.length, 0, 'an idempotency refusal is not repeated under a new key');
  assert.deepEqual(idemOut.skipped, [{ ref: idem.ref, bookingId: idem.id, why: 'not_retried' }]);
  // The latest row decides: a refusal of the owner's own Try again is asked again.
  const a = waiting();
  const t = setup({ bookings: [a], funding: [closedRow(a, 'failed'), closedRow(a, 'refused', { seq: 2, id: 'f-2', idempotency_key: `easer-pay-topup-${a.id}-2` })], available: 0 });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 26 * H });
  assert.equal(t.calls.create.length, 1);
  assert.equal(t.calls.create[0].opts.idempotencyKey, keyFor(a.id, 3));
  console.log('PASS failed, canceled and returned top-ups wait for the owner; the latest row decides');
}

// ── A lost insert race is skipped, never an error ──────────────────────────
function raceOnInsert(t) {
  const realFrom = t.sb.from;
  t.sb.from = (table) => {
    const q = realFrom(table);
    if (table !== 'easer_pay_funding') return q;
    const realInsert = q.insert;
    q.insert = (payload) => {
      // Another run inserted the same seq between our read and our write.
      t.sb.db.easer_pay_funding.push({ ...payload, id: 'f-racer', status: 'requested' });
      return realInsert(payload);
    };
    return q;
  };
}
{
  const a = waiting();
  const t = setup({ bookings: [a], funding: [closedRow(a, 'refused')], available: 0 });
  raceOnInsert(t);
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 26 * H });
  assert.equal(out.ok, true, 'the run does not fail');
  assert.deepEqual(out.skipped.map(s => s.why), ['raced']);
  assert.equal(t.calls.create.length, 0, 'the loser never calls Stripe');

  const b = waiting();
  const t2 = setup({ bookings: [b], funding: [closedRow(b, 'failed')], available: 0 });
  raceOnInsert(t2);
  const owner = await retryTopup(t2.sb, t2.stripe, b.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(owner.ok, false);
  assert.equal(owner.status, 'skipped');
  assert.equal(owner.error, 'Another bank transfer for this payout was just requested. Nothing else was moved.');
  assert.equal(t2.calls.create.length, 0);
  console.log('PASS a lost insert race is skipped by the hourly run and by Try again now');
}

// ── The owner's Try again now ───────────────────────────────────────────────
{
  const NOW_T = REFUSED_AT + 2 * H;
  for (const status of ['refused', 'failed', 'canceled', 'reversed']) {
    const a = waiting();
    const t = setup({ bookings: [a], funding: [closedRow(a, status)], available: 2000 });
    const out = await retryTopup(t.sb, t.stripe, a.id, 'owner', { enabled: true, floorActive: true, now: NOW_T });
    assert.equal(out.ok, true, `${status}: ${out.error}`);
    assert.equal(out.status, 'pending');
    assert.equal(out.message, 'Stripe is moving $332.37 from your bank. Luis is paid when the money on its way arrives.');
    assert.equal(t.calls.create.length, 1);
    assert.equal(t.calls.create[0].opts.idempotencyKey, keyFor(a.id, 2), 'a new row, seq 2, new key');
    assert.equal(t.calls.create[0].params.amount, 33237, 'the planner\'s amount');
    const row = t.rows().find(r => r.seq === 2);
    assert.equal(row.approved_by, 'owner', 'the press is recorded on the row');
    assert.equal(row.approved_at, iso(NOW_T));
    const audit = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested');
    assert.ok(audit, `${status}: the press is audited`);
    assert.equal(audit.event_source, 'owner_dashboard');
    assert.equal(audit.idempotency_key, `${keyFor(a.id, 2)}-retry-requested`);
    assert.deepEqual([audit.metadata.previousStatus, audit.metadata.previousSeq, audit.metadata.seq, audit.metadata.outcome, audit.metadata.amount], [status, 1, 2, 'pending', 33237]);
  }

  // The amount is the planner's: FIFO coverage counts an older waiting payout first.
  const older = waiting();
  const target = waiting({ assembler_due: 10000 });
  const fifo = setup({ bookings: [older, target], funding: [closedRow(older, 'failed'), closedRow(target, 'failed')], available: 2000 });
  const fifoOut = await retryTopup(fifo.sb, fifo.stripe, target.id, 'owner', { enabled: true, floorActive: true, now: NOW_T });
  assert.equal(fifoOut.ok, true, fifoOut.error);
  assert.equal(fifo.calls.create.length, 1, 'only the booking the owner pressed');
  assert.equal(fifo.calls.create[0].params.metadata.bookingId, target.id);
  assert.equal(fifo.calls.create[0].params.amount, 10000, 'available is spoken for by the older payout');

  // Over a cap: the new row waits for Approve bank transfer, no Stripe call.
  const big = waiting({ assembler_due: 150000 });
  const t = setup({ bookings: [big], funding: [closedRow(big, 'refused')], available: 0 });
  const capped = await retryTopup(t.sb, t.stripe, big.id, 'owner', { enabled: true, floorActive: true, now: NOW_T });
  assert.equal(capped.ok, true, capped.error);
  assert.equal(capped.status, 'needs_owner_ok');
  assert.equal(capped.message, '$1500.00 is over the bank-transfer limit, so it now waits for your OK. Press Approve bank transfer in Live Ops.');
  assert.equal(t.calls.create.length, 0);
  const waitingRow = t.rows().find(r => r.seq === 2);
  assert.equal(waitingRow.status, 'needs_owner_ok');
  assert.equal(waitingRow.approved_by, undefined, 'not approved until Approve bank transfer');
  assert.equal(t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested').metadata.outcome, 'needs_owner_ok');
  const approved = await approveTopup(t.sb, t.stripe, big.id, 'owner', { now: NOW_T, floorActive: true, enabled: true });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(t.calls.create.length, 1, 'the existing Approve action moves it');

  // Stripe refuses the owner's retry for a reason Stripe gives again: the
  // short reason, the next ask.
  const c0 = waiting();
  const t0 = setup({ bookings: [c0], funding: [closedRow(c0, 'refused')], available: 2000, create: () => { throw stripeRefusal(); } });
  const refused0 = await retryTopup(t0.sb, t0.stripe, c0.id, 'owner', { enabled: true, floorActive: true, now: Date.parse('2026-12-20T15:47:00Z') });
  assert.equal(refused0.error, 'Stripe did not move $332.37 from your bank: Top-ups are temporarily unavailable for this account. We ask Stripe again at 10:30 AM CT on Dec 21.');

  // Refused for a reason only the owner fixes (the bank they allowed is not
  // verified): the fact and the one step, no time (nothing is asked until
  // they allow it again); Stripe's text stays in the row and the audit
  // metadata, never in the owner's words or the audit's error.
  const c = waiting();
  const t2 = setup({ bookings: [c], funding: [closedRow(c, 'refused')], available: 2000, create: () => { throw stripeRefusal(BANK_UNVERIFIED); } });
  const refused = await retryTopup(t2.sb, t2.stripe, c.id, 'owner', { enabled: true, floorActive: true, now: Date.parse('2026-12-20T15:47:00Z') });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.error, 'Stripe did not move $332.37 from your bank. Stripe has not verified your bank for bank pulls. Press Allow bank pulls in Live Ops.');
  assert.deepEqual(t2.rows().map(r => [r.seq, r.status]), [[1, 'refused'], [2, 'refused']]);
  assert.match(t2.rows()[1].failure_message, /Your default usd bank account has not been verified/, 'Stripe\'s own text stays in the row');
  const refusedAudit = t2.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_refused');
  assert.match(refusedAudit.metadata.stripeMessage, /Your default usd bank account has not been verified/, 'and in the audit metadata');
  assert.equal(refusedAudit.error, `Stripe did not move $332.37 from your bank for ${c.ref}.`, 'the audit error is in the owner\'s words');
  assert.equal(t2.sb.db.platform_topup_funding_source[0].status, 'needs_owner', 'the bank needs the owner again');
  assert.equal(t2.sb.db.platform_topup_funding_source[0].reason, 'bank_unverified');
  console.log('PASS Try again now makes a new row from the planner, records the press, and respects every cap');
}

// ── Try again now is refused, with the reason, when it cannot help ─────────
{
  const run = async (booking, funding, opts = {}) => {
    const t = setup({ bookings: [booking], funding, available: 0 });
    const out = await retryTopup(t.sb, t.stripe, booking.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + H, ...opts });
    assert.equal(t.calls.create.length, 0, 'nothing reaches Stripe');
    assert.equal(t.rows().length, funding.length, 'no row is written');
    assert.equal(out.ok, false);
    return out.error;
  };
  const a = waiting();
  assert.equal(await run(a, [closedRow(a, 'refused')], { enabled: false }), 'Nothing was moved. Automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED).');
  const floorText = await run(a, [closedRow(a, 'refused')], { floorActive: false });
  const t0 = setup({ bookings: [a], funding: [{ ...closedRow(a, 'needs_owner_ok'), status: 'needs_owner_ok' }], available: 0 });
  assert.equal(floorText, (await approveTopup(t0.sb, t0.stripe, a.id, 'owner', { floorActive: false, enabled: true })).error, 'the same refusal as Approve when the floor is off');
  assert.match(floorText, /^Nothing was moved\. Stripe is not keeping Easer pay back/);
  const paused = waiting({ payout_paused_at: iso(REFUSED_AT) });
  assert.equal(await run(paused, [closedRow(paused, 'refused')]), 'Nothing was moved. This payout is paused; resume it from the booking first.');
  const open = waiting();
  assert.equal(await run(open, [closedRow(open, 'refused'), { ...closedRow(open, 'pending', { seq: 2, id: 'f-o2', idempotency_key: 'k-o2' }) }]),
    'A bank transfer for this payout is already open (On its way from your bank). Nothing else was moved.');
  const needs = waiting();
  assert.equal(await run(needs, [closedRow(needs, 'refused'), { ...closedRow(needs, 'needs_owner_ok', { seq: 2, id: 'f-n2', idempotency_key: 'k-n2' }) }]),
    'A bank transfer for this payout already waits for your OK. Press Approve bank transfer in Live Ops.');
  const paid = waiting({ payout_status: 'transferred', stripe_transfer_id: 'tr_paid' });
  assert.equal(await run(paid, [closedRow(paid, 'refused')]), 'This payout no longer needs a bank transfer.');
  const disputed = waiting({ stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' });
  assert.equal(await run(disputed, [closedRow(disputed, 'failed')]), 'Nothing was moved. This payout is on hold: Customer dispute open.', 'another hold is named, not called "no longer needed"');
  const notWaiting = waiting({ connect_transfer_waiting_since: null });
  assert.equal(await run(notWaiting, [closedRow(notWaiting, 'refused')]), 'This payout no longer needs a bank transfer.');
  const fresh = waiting();
  assert.equal(await run(fresh, []), 'There is no refused, failed or arrived bank transfer to try again on this booking.');
  const done = waiting();
  assert.equal(await run(done, [{ ...closedRow(done, 'not_needed') }]), 'There is no refused, failed or arrived bank transfer to try again on this booking.');
  const t = setup({ bookings: [], funding: [] });
  assert.equal((await retryTopup(t.sb, t.stripe, 'missing', 'owner', { enabled: true, floorActive: true })).error, 'Booking not found');
  console.log('PASS Try again now is refused with the server\'s reason when the floor is off, the payout is paused, open, paid or never refused');
}

// ── F1. Stripe's own list is read before any new key ──────────────────────
// A request Stripe never answered is marked failed after 23 hours without a
// top-up id, yet Stripe may have made it. Try again now, or the hourly run,
// must find it in Stripe's list and record it, never pull the money twice.
const UNANSWERED = 'Stripe did not answer the request within 23 hours';
const ghostTopup = (b, over = {}) => ({
  id: `tu_ghost_${b.id}`, object: 'topup', amount: 33237, currency: 'usd', status: 'pending',
  created: Math.floor((REFUSED_AT - 30 * H) / 1000),
  expected_availability_date: Math.floor((REFUSED_AT + 4 * 24 * H) / 1000),
  metadata: { type: 'easer_pay_funding', bookingId: b.id, bookingRef: b.ref, seq: '1' },
  ...over,
});
const unansweredRow = (b, over = {}) => closedRow(b, 'failed', { stripe_topup_id: null, failure_message: UNANSWERED, ...over });
{
  // Try again now adopts it: no new key, no second bank pull.
  const a = waiting();
  const t = setup({ bookings: [a], funding: [unansweredRow(a)], available: 2000, stripeTopups: [ghostTopup(a)] });
  const out = await retryTopup(t.sb, t.stripe, a.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + 2 * H });
  assert.equal(t.calls.create.length, 0, 'Stripe already has it: nothing new is asked');
  assert.equal(t.calls.list.length, 1, 'Stripe\'s list is read once');
  assert.ok(t.calls.list[0].created.gte <= Math.floor((REFUSED_AT + 2 * H - 30 * 24 * H) / 1000) + 1, 'the last 30 days');
  assert.equal(out.ok, true, out.error);
  assert.equal(out.adopted, true);
  assert.equal(out.status, 'pending');
  assert.equal(out.message, 'Stripe is already moving $332.37 from your bank for this payout. It is recorded now and nothing new was asked. Luis is paid when the money on its way arrives.');
  assert.deepEqual(topupActionResponse(out), { code: 200, body: { success: true, status: 'pending', message: out.message } }, 'the route answers 200');
  assert.equal(t.rows().length, 1, 'no new row');
  const row = t.rows()[0];
  assert.deepEqual([row.stripe_topup_id, row.status, row.failure_message, row.failure_code, row.resolved_at], [`tu_ghost_${a.id}`, 'pending', null, null, null], 'adopted onto its own row, failure cleared');
  assert.ok(row.expected_available_at, 'Stripe\'s date is kept');
  const audit = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_adopted');
  assert.ok(audit, 'the adoption is audited');
  assert.deepEqual([audit.status, audit.event_source, audit.metadata.topupId, audit.metadata.previousStatus], ['processed', 'owner_dashboard', `tu_ghost_${a.id}`, 'failed']);
  assert.ok(!t.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_retry_requested'), 'no retry row was made, so no retry is recorded');
  // Pressed again: the row is open now, refused with the reason.
  const again = await retryTopup(t.sb, t.stripe, a.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + 3 * H });
  assert.equal(again.ok, false);
  assert.match(again.error, /already open \(On its way from your bank\)/);
  assert.equal(t.calls.create.length, 0);

  // The hourly run adopts it too, and records itself as the caller.
  const b = waiting();
  const t2 = setup({ bookings: [b], funding: [unansweredRow(b)], available: 2000, stripeTopups: [ghostTopup(b, { status: 'succeeded' })] });
  const hourly = await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + 2 * H });
  assert.equal(hourly.ok, true, hourly.error);
  assert.equal(t2.calls.create.length, 0, 'the hourly run never asks under a new key either');
  assert.deepEqual(hourly.adopted.map(r => [r.ref, r.seq, r.topupId, r.status]), [[b.ref, 1, `tu_ghost_${b.id}`, 'succeeded']]);
  assert.deepEqual(hourly.skipped.map(r => r.why), ['adopted']);
  assert.equal(t2.rows()[0].status, 'succeeded', 'Stripe\'s status is the row\'s status');
  assert.equal(t2.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_adopted').event_source, 'cron_held_pay_floor');
  const cron = readFileSync(new URL('../api/cron/held-pay-floor.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(cron, /topups\.adopted\?\.length\) problems\.push\(`top-up found in Stripe and recorded/, 'the cron says so in its log');
  assert.match(cron, /r\.why === 'stripe_unreadable'/, 'and when Stripe could not be read');

  // No row with its seq: adopted onto the booking's latest row.
  const c = waiting();
  const t3 = setup({ bookings: [c], funding: [closedRow(c, 'refused'), unansweredRow(c, { seq: 2, id: 'f-c2', idempotency_key: `easer-pay-topup-${c.id}-2` })], available: 0, stripeTopups: [ghostTopup(c, { metadata: { type: 'easer_pay_funding', bookingId: c.id, seq: '9' } })] });
  await retryTopup(t3.sb, t3.stripe, c.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + 2 * H });
  assert.equal(t3.calls.create.length, 0);
  assert.deepEqual(t3.rows().map(r => [r.seq, r.status, r.stripe_topup_id]), [[1, 'refused', null], [2, 'pending', `tu_ghost_${c.id}`]]);

  // Two runs: the other one recorded it first (the id is unique), so this one
  // skips. It never adopts into a second row and never asks for a new one.
  const d = waiting();
  const t4 = setup({ bookings: [d], funding: [unansweredRow(d), unansweredRow(d, { seq: 2, id: 'f-d2', idempotency_key: `easer-pay-topup-${d.id}-2` })], available: 0, stripeTopups: [ghostTopup(d)] });
  const realFrom = t4.sb.from;
  t4.sb.from = (table) => {
    const q = realFrom(table);
    if (table !== 'easer_pay_funding') return q;
    const realUpdate = q.update;
    q.update = (patch) => {
      if (patch.stripe_topup_id) t4.sb.db.easer_pay_funding.find(r => r.seq === 2).stripe_topup_id = patch.stripe_topup_id;
      return realUpdate(patch);
    };
    return q;
  };
  const raced = await retryTopup(t4.sb, t4.stripe, d.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + 2 * H });
  assert.equal(t4.calls.create.length, 0, 'the loser never asks Stripe');
  assert.equal(raced.ok, false);
  assert.equal(raced.error, `Nothing new was asked. Stripe already has a bank transfer for this booking (tu_ghost_${d.id}).`);
  assert.equal(t4.rows().find(r => r.seq === 1).stripe_topup_id, null, 'nothing written over');
  assert.ok(!t4.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_adopted'), 'only the winner audits it');

  // Stripe's list is paged: a top-up three pages back is still found.
  const e = waiting();
  const dashboard = Array.from({ length: 250 }, (_, i) => ({ id: `tu_dash_${i}`, amount: 1000, status: 'succeeded', created: Math.floor((REFUSED_AT - i * 60000) / 1000), metadata: {} }));
  const t5 = setup({ bookings: [e], funding: [unansweredRow(e)], available: 0, stripeTopups: [...dashboard, ghostTopup(e, { created: Math.floor((REFUSED_AT - 20 * 24 * H) / 1000) })] });
  const paged = await planAndCreateTopups(t5.sb, t5.stripe, { enabled: true, floorActive: true, now: REFUSED_AT + H });
  assert.equal(t5.calls.list.length, 3, 'three pages of 100');
  assert.equal(t5.calls.list[1].starting_after, 'tu_dash_99', 'each page starts after the last one read');
  assert.deepEqual(paged.adopted.map(r => r.topupId), [`tu_ghost_${e.id}`]);
  assert.equal(t5.calls.create.length, 0);
  // Older than 30 days is not read, so not adopted.
  const f = waiting();
  const t6 = setup({ bookings: [f], funding: [], available: 0, stripeTopups: [ghostTopup(f, { created: Math.floor((REFUSED_AT - 40 * 24 * H) / 1000) })] });
  await planAndCreateTopups(t6.sb, t6.stripe, { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(t6.calls.create.length, 1, 'outside the 30-day window the list does not reach it');
  console.log('PASS a top-up Stripe made but we never recorded is adopted, by Try again now or the hourly run, never asked for twice');
}

// A pending top-up the owner made in the Dashboard (Balance > Add funds) is
// money on its way: the planner counts it once, like one of its own.
{
  const a = waiting();
  const dashboardPending = { id: 'tu_dash_p', amount: 20000, status: 'pending', created: Math.floor((NOW - H) / 1000), metadata: {} };
  const dashboardDone = { id: 'tu_dash_s', amount: 50000, status: 'succeeded', created: Math.floor((NOW - 50 * H) / 1000), balance_transaction: { id: 'txn_dash_s', status: 'available' }, metadata: {} };
  const dashboardFailed = { id: 'tu_dash_f', amount: 50000, status: 'failed', created: Math.floor((NOW - 2 * H) / 1000), metadata: {} };
  const t = setup({ bookings: [a], available: 2000, stripeTopups: [dashboardPending, dashboardDone, dashboardFailed] });
  await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 1);
  assert.equal(t.calls.create[0].params.amount, 35237 - 2000 - 20000, 'the pending Dashboard top-up is covered; a succeeded one is already in the balance, a failed one moved nothing');
  // Covered in full by it: nothing is pulled.
  const b = waiting();
  const t2 = setup({ bookings: [b], available: 2000, stripeTopups: [{ ...dashboardPending, amount: 40000 }] });
  const out = await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t2.calls.create.length, 0);
  assert.deepEqual(out.skipped.map(r => r.why), ['covered']);
  // One of ours, recorded and still pending in Stripe, is counted once.
  const c = waiting();
  const d = waiting({ assembler_due: 10000 });
  const open = { id: 'f-open-c', booking_id: c.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000, status: 'pending', stripe_topup_id: 'tu_open_c', idempotency_key: `easer-pay-topup-${c.id}-1`, created_at: iso(NOW - H) };
  const t3 = setup({ bookings: [c, d], funding: [open], available: 2000, stripeTopups: [{ id: 'tu_open_c', amount: 33237, status: 'pending', created: Math.floor((NOW - H) / 1000), metadata: { bookingId: c.id, seq: '1' } }] });
  await planAndCreateTopups(t3.sb, t3.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.deepEqual(t3.calls.create.map(x => [x.params.metadata.bookingId, x.params.amount]), [[d.id, 10000]], 'a recorded top-up is not counted a second time from Stripe\'s list');
  assert.ok(!t3.sb.db.financial_event_audit.some(r => r.event_type === 'easer_pay_topup_adopted'), 'and not adopted again');
  console.log('PASS a pending Dashboard top-up counts as money on its way, once');
}

// Stripe's list cannot be read: no new key is used this run. A row already
// asked keeps its own key, which cannot pull twice.
{
  const listDown = Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' });
  const a = waiting();
  const t = setup({ bookings: [a, waiting()], available: 0, listFails: listDown });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(out.ok, true);
  assert.equal(t.calls.create.length, 0, 'fails closed: no new top-up');
  assert.equal(t.rows().length, 0, 'and no row');
  assert.deepEqual(out.skipped.map(r => r.why), ['stripe_unreadable', 'stripe_unreadable']);
  assert.equal(out.skipped[0].error, listDown.message, 'the reason is kept for the cron log');

  const b = waiting();
  const t2 = setup({ bookings: [b], funding: [closedRow(b, 'failed')], available: 0, listFails: listDown });
  const refused = await retryTopup(t2.sb, t2.stripe, b.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'Nothing was moved. Stripe could not be checked for an earlier bank transfer for this booking. Try again in a minute.');
  assert.equal(topupActionResponse(refused).code, 409);
  assert.equal(t2.calls.create.length, 0);
  assert.equal(t2.rows().length, 1, 'no row is written');

  // The same-key resend of a row already asked is unaffected.
  const c = waiting();
  const requested = { id: 'f-req', booking_id: c.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 0, status: 'requested', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${c.id}-1`, created_at: iso(NOW - 2 * H), updated_at: iso(NOW - 2 * H) };
  const t3 = setup({ bookings: [c], funding: [requested], available: 0, listFails: listDown });
  await syncTopups(t3.sb, t3.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.deepEqual(t3.calls.create.map(x => x.opts.idempotencyKey), [`easer-pay-topup-${c.id}-1`], 'asked again under its own key');
  assert.equal(t3.rows()[0].status, 'pending');
  console.log('PASS an unreadable Stripe list makes no new top-up, refuses Try again now with the reason, and leaves same-key resends alone');
}

// The 23-hour same-key window starts when the key was first sent: the owner's
// approval of a row that waited for it, else when the row was made.
{
  const a = waiting();
  const row = (over) => ({ id: 'f-a', booking_id: a.id, seq: 1, due_cents: 150000, amount_cents: 150000, available_cents_at_request: 0, status: 'requested', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${a.id}-1`, created_at: iso(NOW - 5 * 24 * H), updated_at: iso(NOW - 2 * H), ...over });
  const t = setup({ bookings: [a], funding: [row({ approved_at: iso(NOW - 2 * H), approved_by: 'owner' })], available: 0, create: () => { throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); } });
  const out = await syncTopups(t.sb, t.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(t.calls.create.length, 1, 'approved two hours ago: still inside the window, so the same key is sent again');
  assert.equal(t.calls.create[0].opts.idempotencyKey, `easer-pay-topup-${a.id}-1`);
  assert.equal(t.rows()[0].status, 'requested', 'not marked failed though the row is five days old');
  assert.deepEqual(out.updated.map(u => u.status), ['requested']);
  const t2 = setup({ bookings: [a], funding: [row({ approved_at: iso(NOW - 24 * H), approved_by: 'owner' })], available: 0 });
  await syncTopups(t2.sb, t2.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(t2.calls.create.length, 0, 'past 23 hours from the approval: never resent');
  assert.deepEqual([t2.rows()[0].status, t2.rows()[0].failure_message], ['failed', UNANSWERED]);
  const t3 = setup({ bookings: [a], funding: [row({ created_at: iso(NOW - 2 * H) })], available: 0 });
  await syncTopups(t3.sb, t3.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(t3.calls.create.length, 1, 'no approval: the window starts at the row');
  console.log('PASS the same-key window is measured from the approval when there is one');
}

// ── F3. A payout something else holds is never funded ──────────────────────
// The completion-photo hold blocks release-payouts and owedReason; the
// planner, Try again now and Approve agree.
{
  const held = waiting({ evidence_requested_at: iso(NOW - 3 * H) });
  const t = setup({ bookings: [held], available: 0 });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(out.ok, true, out.error);
  assert.equal(t.calls.create.length, 0, 'no bank pull for a payout that will not be sent');
  assert.equal(t.rows().length, 0);

  const t2 = setup({ bookings: [held], funding: [closedRow(held, 'refused')], available: 0 });
  const retried = await retryTopup(t2.sb, t2.stripe, held.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT + 30 * H });
  assert.equal(retried.error, 'Nothing was moved. This payout is on hold: Completion photo requested.');
  assert.equal(t2.calls.create.length, 0);
  assert.equal(t2.calls.list.length, 0, 'refused before Stripe is read');

  const t3 = setup({ bookings: [held], funding: [{ ...closedRow(held, 'needs_owner_ok'), status: 'needs_owner_ok', stripe_topup_id: null }], available: 0 });
  const approved = await approveTopup(t3.sb, t3.stripe, held.id, 'owner', { enabled: true, floorActive: true, now: NOW });
  assert.equal(approved.error, 'Nothing was moved. This payout is on hold: Completion photo requested.');
  assert.equal(t3.calls.create.length, 0);
  // A cancellation payout has no completion photo: the request does not hold it.
  const cancelled = waiting({ status: 'cancelled', payment_status: 'cancellation_fee_captured', cancellation_easer_due_cents: 5000, evidence_requested_at: iso(NOW - 3 * H) });
  const t4 = setup({ bookings: [cancelled], available: 0 });
  await planAndCreateTopups(t4.sb, t4.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t4.calls.create.length, 1, 'the same rule as owedReason for a cancellation');
  console.log('PASS a completion-photo hold stops the planner, Try again now and Approve, as it stops the payout');
}

// ── F5 / F7. Audit truth, and the rollback flag ─────────────────────────────
{
  // Try again now: the refusal and the press are audited as the owner's, and
  // the press is "failed" when nothing moved or Stripe did not answer.
  const a = waiting();
  const t = setup({ bookings: [a], funding: [closedRow(a, 'failed')], available: 2000, create: () => { throw stripeRefusal('Top-ups are not enabled for this account.'); } });
  await retryTopup(t.sb, t.stripe, a.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  const refusedAudit = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_refused');
  assert.equal(refusedAudit.event_source, 'owner_dashboard', 'the owner asked, not the cron');
  const press = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested');
  assert.deepEqual([press.status, press.metadata.outcome], ['failed', 'refused']);

  const b = waiting();
  const t2 = setup({ bookings: [b], funding: [closedRow(b, 'failed')], available: 2000, create: () => { throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); } });
  const noAnswer = await retryTopup(t2.sb, t2.stripe, b.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(topupActionResponse(noAnswer).code, 202, 'no answer: 202, asked again under the same key');
  // G4: what the owner reads right after a Try again that timed out. No
  // "on its way": Stripe has not said money moved.
  assert.deepEqual(topupActionResponse(noAnswer).body, { success: false, status: 'requested', message: 'Stripe has not answered the request to move $332.37 from your bank yet. We send the same request again at 7:30 PM CT on Dec 19; nothing new is asked.' });
  const pressNo = t2.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested');
  assert.deepEqual([pressNo.status, pressNo.metadata.outcome], ['failed', 'no_answer']);

  const c = waiting();
  const t3 = setup({ bookings: [c], funding: [closedRow(c, 'failed')], available: 2000 });
  await retryTopup(t3.sb, t3.stripe, c.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(t3.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested').status, 'processed', 'Stripe is moving it: processed');

  // Stripe answers failed at once: nothing moved, so it is not a success.
  const d = waiting();
  const t4 = setup({ bookings: [d], funding: [closedRow(d, 'failed')], available: 2000, create: () => ({ id: 'tu_fail_now', status: 'failed', failure_message: 'The bank declined.' }) });
  const failedNow = await retryTopup(t4.sb, t4.stripe, d.id, 'owner', { enabled: true, floorActive: true, now: REFUSED_AT });
  assert.equal(failedNow.ok, false);
  assert.equal(failedNow.error, 'Stripe did not move $332.37 from your bank. Stripe\'s answer: Failed. Live Ops shows it.');
  assert.equal(topupActionResponse(failedNow).code, 409);
  assert.equal(t4.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_retry_requested').status, 'failed');

  // Approve bank transfer: the owner's, and refused while transfers are off.
  const big = waiting({ assembler_due: 150000 });
  const t5 = setup({ bookings: [big], available: 0, create: () => { throw stripeRefusal('Top-ups are not enabled for this account.'); } });
  await planAndCreateTopups(t5.sb, t5.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t5.rows()[0].status, 'needs_owner_ok');
  const off = await approveTopup(t5.sb, t5.stripe, big.id, 'owner', { now: NOW, floorActive: true, enabled: false });
  assert.deepEqual(off, { ok: false, error: 'Nothing was moved. Automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED).' });
  assert.equal(t5.calls.create.length, 0, 'the documented rollback holds: no top-up while the flag is off');
  assert.equal(t5.rows()[0].status, 'needs_owner_ok', 'and the row still waits');
  delete process.env.EASER_PAY_AUTO_TOPUP_ENABLED;
  assert.equal((await approveTopup(t5.sb, t5.stripe, big.id, 'owner', { now: NOW, floorActive: true })).error, off.error, 'the env flag is read when no override is given');
  const viaRoute = topupActionResponse(off);
  assert.deepEqual(viaRoute, { code: 409, body: { success: false, status: null, error: off.error } });
  const on = await approveTopup(t5.sb, t5.stripe, big.id, 'owner', { now: NOW, floorActive: true, enabled: true });
  assert.equal(on.ok, false);
  assert.equal(t5.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_refused').event_source, 'owner_dashboard', 'Approve is audited as the owner\'s');
  assert.equal(topupActionResponse(on).code, 502, 'Stripe refused: 502');
  // The hourly run is still the cron.
  const e = waiting();
  const t6 = setup({ bookings: [e], available: 0, create: () => { throw stripeRefusal('Top-ups are not enabled for this account.'); } });
  await planAndCreateTopups(t6.sb, t6.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t6.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_refused').event_source, 'cron_held_pay_floor');
  console.log('PASS the audit names who asked and what happened; Approve is refused while bank transfers are off');
}

// ── G1. Approve runs the planner's pre-pass: Stripe's list, then the need ──
// The row waiting for the owner's OK was priced when it was written. Before
// it is sent, Stripe's list is read and the need worked out again, so money
// the owner added in Stripe meanwhile is never pulled a second time.
{
  const STORED = 148000;
  const dash = (amount) => ({ id: `tu_dash_${amount}`, object: 'topup', amount, currency: 'usd', status: 'pending', created: Math.floor((NOW - H) / 1000), metadata: {} });
  const waitingForOk = async () => {
    const big = waiting({ assembler_due: 150000 });
    const t = setup({ bookings: [big], available: 2000 });
    await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
    assert.deepEqual([t.rows()[0].status, t.rows()[0].amount_cents], ['needs_owner_ok', STORED]);
    return { big, t };
  };
  const approve = (t, b) => approveTopup(t.sb, t.stripe, b.id, 'owner', { now: NOW, floorActive: true, enabled: true });

  // Nothing added since, still over a cap: Approve is the owner's OK.
  {
    const { big, t } = await waitingForOk();
    const listsBefore = t.calls.list.length;
    const out = await approve(t, big);
    assert.equal(out.ok, true, out.error);
    assert.equal(t.calls.list.length, listsBefore + 1, 'Approve reads Stripe\'s list first');
    assert.deepEqual(t.calls.create.map(c => [c.params.amount, c.opts.idempotencyKey]), [[STORED, keyFor(big.id, 1)]], 'over a cap, the owner\'s OK sends it under its own key');
  }
  // The owner added enough in Stripe: nothing moves and the row closes.
  {
    const { big, t } = await waitingForOk();
    t.stripe.store.push(dash(200000));
    const out = await approve(t, big);
    assert.deepEqual([out.ok, out.status, out.message], [true, 'not_needed', 'Nothing was moved. Stripe has $20.00 of it, and $1480.00 on its way from your bank covers the rest. Luis is paid when the money on its way arrives.']);
    assert.equal(t.calls.create.length, 0, 'no second pull');
    assert.equal(t.rows()[0].status, 'not_needed');
    const audit = t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_not_needed');
    assert.deepEqual([audit?.event_source, audit?.metadata?.why, audit?.metadata?.previousStatus], ['owner_dashboard', 'covered', 'needs_owner_ok']);
    assert.deepEqual(topupActionResponse(out), { code: 200, body: { success: true, status: 'not_needed', message: out.message } });
  }
  // Less is needed now: the amount is lowered before its first send.
  {
    const { big, t } = await waitingForOk();
    t.stripe.store.push(dash(50000));
    const out = await approve(t, big);
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(t.calls.create.map(c => [c.params.amount, c.opts.idempotencyKey]), [[98000, keyFor(big.id, 1)]], '$1500.00 due - $20.00 available - $500.00 on its way');
    assert.equal(t.calls.create[0].rowsAtCall[0].amount_cents, 98000, 'the row holds the lower amount before Stripe is asked');
    assert.equal(t.rows()[0].amount_cents, 98000);
    assert.equal(out.message, 'Stripe is moving $980.00 from your bank (first asked as $1480.00). Luis is paid when the money on its way arrives.');
  }
  // Stripe's list cannot be read: nothing moves and the row still waits.
  {
    const { big, t } = await waitingForOk();
    t.stripe.topups.list = async () => { throw new Error('connection reset'); };
    const out = await approve(t, big);
    assert.deepEqual([out.ok, out.error], [false, 'Nothing was moved. Stripe could not be checked for an earlier bank transfer for this booking. Try again in a minute.']);
    assert.equal(t.calls.create.length, 0);
    assert.equal(t.rows()[0].status, 'needs_owner_ok');
  }
  // Stripe already has a top-up tagged for this row: recorded, nothing new asked.
  {
    const { big, t } = await waitingForOk();
    t.stripe.store.push({ ...dash(STORED), id: 'tu_tagged', metadata: { type: 'easer_pay_funding', bookingId: big.id, bookingRef: big.ref, seq: '1' } });
    const out = await approve(t, big);
    assert.deepEqual([out.ok, out.adopted, out.status], [true, true, 'pending'], out.error);
    assert.equal(t.calls.create.length, 0);
    assert.deepEqual([t.rows()[0].stripe_topup_id, t.rows()[0].status], ['tu_tagged', 'pending']);
  }
  // An amount changes only on a row that waits for the OK and never reached Stripe.
  const src = readFileSync(new URL('../api/_easer-pay-in-stripe.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const guard = src.slice(src.indexOf('function setUnsentAmount'), src.indexOf('// The owedReason answers'));
  assert.match(guard, /if \(row\?\.status !== 'needs_owner_ok' \|\| row\?\.stripe_topup_id\) \{\s*throw new Error/, 'the guard throws for any other row');
  const send = src.slice(src.indexOf('async function sendApprovedRow'), src.indexOf('export async function syncTopups'));
  assert.match(send, /setUnsentAmount\(waitingOk, claimCents\)[\s\S]*?\.eq\('status', 'needs_owner_ok'\)\s*\.is\('stripe_topup_id', null\)[\s\S]*?raiseApprovedRow\([\s\S]*?createTopupForRow/, 'set in the conditional write that claims the row, raised after it, before the first send');
  // The raise past the approved amount writes only the untouched claim (never a key that reached Stripe).
  const raise = src.slice(src.indexOf('async function raiseApprovedRow'), src.indexOf('async function sendApprovedRow'));
  assert.match(raise, /\.eq\('status', 'requested'\)\.is\('stripe_topup_id', null\)\.is\('failure_message', null\)\s*\.eq\('approved_at', row\.approved_at\)/, 'the raise is conditional on the untouched claim');
  console.log('PASS Approve reads Stripe first: covered closes the row, less needed lowers it before its first send, unreadable moves nothing');
}

// ── G2. One completion-photo rule for the release, the planner and the owner
{
  const photoBooking = (over = {}) => waiting({ assembler_id: 'e-1', job_started_at: iso(NOW - 20 * H), evidence_requested_at: iso(NOW - 10 * H), ...over });
  const photo = (b, over = {}) => ({ id: `ev-${b.id}`, booking_id: b.id, evidence_type: 'completion_photo', uploaded_by: 'e-1', uploaded_on_behalf_of: null, created_at: iso(NOW - 5 * H), ...over });
  const rpc = { booking_required_completion_photo_counts: ({ p_booking_ids }) => ({ data: p_booking_ids.map(id => ({ booking_id: id, required_photo_count: 1 })), error: null }) };
  const withPhotos = (b, photos, extra = {}) => setup({ bookings: [b], available: 0, tables: { booking_evidence: photos }, rpc, ...extra });
  const plan = t => planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });

  // Requested and supplied: funded, as the release would send it.
  const supplied = photoBooking();
  const t1 = withPhotos(supplied, [photo(supplied)]);
  assert.deepEqual(await evidenceHoldActive(t1.sb, supplied), { held: false, reason: null, error: null });
  await plan(t1);
  assert.equal(t1.calls.create.length, 1, 'the requested photo is on file: the bank transfer is made');
  // Supplied by the owner for this Easer: the same rule counts it.
  const onBehalf = photoBooking();
  const t2 = withPhotos(onBehalf, [photo(onBehalf, { uploaded_by: 'owner-1', uploaded_on_behalf_of: 'e-1' })]);
  assert.equal((await evidenceHoldActive(t2.sb, onBehalf)).held, false);
  await plan(t2);
  assert.equal(t2.calls.create.length, 1);

  // Requested and missing: held, with the hold's own words.
  const missing = photoBooking();
  const t3 = withPhotos(missing, [], { funding: [closedRow(missing, 'refused')] });
  const v3 = await evidenceHoldActive(t3.sb, missing);
  assert.deepEqual([v3.held, v3.error], [true, null], 'held, and the check itself worked');
  await plan(t3);
  assert.equal(t3.calls.create.length, 0, 'a missing photo holds the bank transfer, as it holds the payout');
  const r3 = await retryTopup(t3.sb, t3.stripe, missing.id, 'owner', { enabled: true, floorActive: true, now: NOW });
  assert.equal(r3.error, 'Nothing was moved. This payout is on hold: Completion photo requested.');

  // The photo check cannot be read: held, and the owner is told the check failed.
  const unread = photoBooking();
  const waitingOk = { ...closedRow(unread, 'needs_owner_ok'), stripe_topup_id: null, failure_message: null, resolved_at: null };
  const t4 = withPhotos(unread, [photo(unread)], { funding: [waitingOk], failOn: { booking_evidence: { select: { message: 'connection reset' } } } });
  const v4 = await evidenceHoldActive(t4.sb, unread);
  assert.deepEqual([v4.held, v4.reason, v4.error?.message], [true, 'evidence_lookup_failed', 'connection reset']);
  await plan(t4);
  assert.equal(t4.calls.create.length, 0, 'an unknown never moves money');
  const a4 = await approveTopup(t4.sb, t4.stripe, unread.id, 'owner', { enabled: true, floorActive: true, now: NOW });
  assert.equal(a4.error, 'Nothing was moved. This payout is on hold: Completion photos could not be checked.');
  assert.equal(t4.rows()[0].status, 'needs_owner_ok', 'a failed check does not close the transfer waiting for the owner');
  const r4 = await retryTopup(t4.sb, t4.stripe, unread.id, 'owner', { enabled: true, floorActive: true, now: NOW });
  assert.equal(r4.error, 'Nothing was moved. This payout is on hold: Completion photos could not be checked.');
  // A cancellation payout pays for no job: no photo holds it.
  assert.equal((await evidenceHoldActive(t4.sb, { ...unread, status: 'cancelled' })).held, false);
  console.log('PASS one photo rule: supplied photos fund the payout, a missing one holds it, a failed check holds it and says so');
}

// ── G5. Two presses in the same moment cannot pass the weekly limit together
{
  const used = { id: 'f-used', booking_id: 'other', seq: 1, due_cents: 150000, amount_cents: 150000, available_cents_at_request: 0, status: 'used', idempotency_key: 'easer-pay-topup-other-1', created_at: iso(NOW - 24 * H) };
  const a = waiting();
  const b = waiting();
  const t = setup({ bookings: [a, b], funding: [used, closedRow(a, 'failed'), closedRow(b, 'failed')], available: 2000 });
  // $1500.00 used this week: $332.37 fits under $2000.00, and so does $352.37, but not both.
  const results = await Promise.all([a, b].map(x => retryTopup(t.sb, t.stripe, x.id, 'owner', { enabled: true, floorActive: true, now: NOW })));
  const sent = t.calls.create.reduce((sum, c) => sum + c.params.amount, 0);
  assert.ok(150000 + sent <= 200000, `the 7-day limit holds across both presses (Stripe was asked for ${sent} cents)`);
  assert.ok(t.rows().some(r => r.seq === 2 && r.status === 'needs_owner_ok'), 'the press that would pass it waits for the owner');
  assert.ok(results.some(r => r.status === 'needs_owner_ok'), 'and says so');
  for (const r of t.rows().filter(x => x.seq === 2 && x.status === 'needs_owner_ok')) {
    assert.deepEqual([r.approved_by ?? null, r.approved_at ?? null], [null, null], 'not approved: Approve bank transfer records the OK');
  }

  // No answer from Stripe: it may exist, so it counts toward the limit in the same run.
  const c = waiting();
  const d = waiting();
  const t2 = setup({ bookings: [c, d], available: 2000, create: () => { throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); } });
  const out = await planAndCreateTopups(t2.sb, t2.stripe, { enabled: true, floorActive: true, now: NOW, config: { weeklyMaxCents: 50000 } });
  assert.equal(t2.calls.create.length, 1, 'only the first is asked');
  assert.deepEqual(out.needsOk.map(r => [r.ref, r.weeklyCapRecheck]), [[d.ref, undefined]], 'the second is over the limit with the unanswered one counted');
  console.log('PASS the weekly limit is read again after the row is written, and an unanswered request counts toward it');
}

// ── G6. Stripe's list is complete, or it is not read at all ────────────────
{
  const page = (n, from) => Array.from({ length: n }, (_, i) => ({ id: `tu_${from + i}`, status: 'succeeded', amount: 100, created: 1 }));
  let served = 0;
  const endless = { topups: { async list(p) { const data = page(p.limit, served); served += data.length; return { data, has_more: true }; } } };
  const bounded = await listRecentStripeTopups(endless, { now: NOW });
  assert.deepEqual([bounded.ok, bounded.topups], [false, []], 'stopped at its bound with more to read: not a list');
  assert.match(bounded.error, /not read to the end/);
  const empty = await listRecentStripeTopups({ topups: { async list() { return { data: [], has_more: true }; } } }, { now: NOW });
  assert.deepEqual([empty.ok, empty.topups], [false, []], 'an empty page that says more follow is not a complete list');
  let pages = 0;
  const exact = await listRecentStripeTopups({ topups: { async list(p) { pages++; return { data: page(p.limit, pages * 1000), has_more: pages < 3 }; } } }, { now: NOW });
  assert.deepEqual([exact.ok, exact.topups.length], [true, 300], 'read to its end at exactly the bound: complete');
  const a = waiting();
  const t = setup({ bookings: [a], available: 0 });
  t.stripe.topups.list = async () => ({ data: [], has_more: true });
  const out = await planAndCreateTopups(t.sb, t.stripe, { enabled: true, floorActive: true, now: NOW });
  assert.equal(t.calls.create.length, 0, 'the planner makes no new key from part of a list');
  assert.deepEqual(out.skipped.map(r => r.why), ['stripe_unreadable']);
  console.log('PASS a Stripe list cut short by its bound or an empty page is treated as unreadable');
}

// ── G7. A request Stripe never answered is resent only while it qualifies ──
{
  const reqRow = (b, over = {}) => ({ id: `f-req-${b.id}`, booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 0, status: 'requested', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-1`, created_at: iso(NOW - 2 * H), updated_at: iso(NOW - 2 * H), ...over });
  const notNeeded = t => t.sb.db.financial_event_audit.find(r => r.event_type === 'easer_pay_topup_not_needed');

  // Bank transfers turned off since: not resent; Stripe's list has none, so it closes.
  const a = waiting();
  const t1 = setup({ bookings: [a], funding: [reqRow(a)] });
  const o1 = await syncTopups(t1.sb, t1.stripe, { now: NOW, enabled: false });
  assert.equal(t1.calls.create.length, 0, 'the rollback flag stops a resend too');
  assert.equal(t1.calls.list.length, 1, 'Stripe\'s own list is read instead');
  assert.equal(t1.rows()[0].status, 'not_needed');
  assert.deepEqual([notNeeded(t1)?.metadata?.why, notNeeded(t1)?.metadata?.previousStatus], ['topups_off', 'requested']);
  assert.deepEqual(o1.updated.map(u => [u.status, u.why]), [['not_needed', 'topups_off']]);
  // The floor not active: the same.
  const t1b = setup({ bookings: [a], funding: [reqRow(a)] });
  await syncTopups(t1b.sb, t1b.stripe, { now: NOW, enabled: true, floorActive: false });
  assert.deepEqual([t1b.calls.create.length, t1b.rows()[0].status, notNeeded(t1b)?.metadata?.why], [0, 'not_needed', 'floor_not_active']);

  // A dispute opened since, and Stripe made it under the key: Stripe's own status.
  const d = waiting({ stripe_dispute_id: 'dp_7', stripe_dispute_status: 'needs_response' });
  const made = { id: 'tu_made', object: 'topup', amount: 33237, currency: 'usd', status: 'succeeded', created: Math.floor((NOW - 2 * H) / 1000), metadata: { type: 'easer_pay_funding', bookingId: d.id, bookingRef: d.ref, seq: '1' } };
  const t2 = setup({ bookings: [d], funding: [reqRow(d)], stripeTopups: [made] });
  await syncTopups(t2.sb, t2.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.equal(t2.calls.create.length, 0, 'a held payout is not asked for again');
  assert.deepEqual([t2.rows()[0].stripe_topup_id, t2.rows()[0].status], ['tu_made', 'succeeded'], 'the top-up Stripe made is recorded with Stripe\'s status');
  assert.equal(notNeeded(t2), undefined);

  // A missing completion photo: the planner's own rule, so not resent.
  const p = waiting({ assembler_id: 'e-1', job_started_at: iso(NOW - 20 * H), evidence_requested_at: iso(NOW - 10 * H) });
  const rpc = { booking_required_completion_photo_counts: ({ p_booking_ids }) => ({ data: p_booking_ids.map(id => ({ booking_id: id, required_photo_count: 1 })), error: null }) };
  const t3 = setup({ bookings: [p], funding: [reqRow(p)], tables: { booking_evidence: [] }, rpc });
  await syncTopups(t3.sb, t3.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.deepEqual([t3.calls.create.length, t3.rows()[0].status, notNeeded(t3)?.metadata?.why], [0, 'not_needed', 'evidence']);

  // Stripe's list cannot be read: the row is left for the next run, and the run says so.
  const u = waiting();
  const t4 = setup({ bookings: [u], funding: [reqRow(u)], listFails: new Error('connection reset') });
  const o4 = await syncTopups(t4.sb, t4.stripe, { now: NOW, enabled: false });
  assert.equal(t4.rows()[0].status, 'requested');
  assert.deepEqual(o4.unchecked.map(x => [x.ref, x.error]), [[u.ref, 'connection reset']]);
  const cron = readFileSync(new URL('../api/cron/held-pay-floor.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(cron, /if \(sync\.unchecked\?\.length\) problems\.push\(`top-up request not resent, Stripe top-ups could not be read/, 'the cron log names it');

  // Still qualifying: the same key goes again.
  const q = waiting();
  const t5 = setup({ bookings: [q], funding: [reqRow(q)] });
  await syncTopups(t5.sb, t5.stripe, { now: NOW, enabled: true, floorActive: true });
  assert.deepEqual(t5.calls.create.map(x => x.opts.idempotencyKey), [`easer-pay-topup-${q.id}-1`]);
  assert.equal(t5.calls.list.length, 0, 'no list read is needed for a resend');
  console.log('PASS an unanswered request is resent only while it qualifies; otherwise Stripe\'s list decides, and an unreadable list leaves it');
}

// ── The owner route: one status mapping, every branch ──────────────────────
{
  const route = readFileSync(new URL('../api/owner/easer-pay-in-stripe.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(route, /if \(!verifyOwner\(req\)\) return res\.status\(401\)/, 'owner only');
  assert.match(route, /\['approve_topup', 'retry_topup', 'allow_bank_pulls', 'verify_bank_pulls'\]\.includes\(action\)/, 'the route accepts retry_topup');
  assert.match(route, /\? await retryTopup\(sb, stripe, bookingId, 'owner'\)\s*: await approveTopup\(sb, stripe, bookingId, 'owner'\);/);
  assert.match(route, /const answer = topupActionResponse\(result\);\s*return res\.status\(answer\.code\)\.json\(answer\.body\);/, 'both actions answer through the one mapping');
  assert.deepEqual(topupActionResponse({ ok: true, status: 'pending', message: 'Stripe is moving $1.00 from your bank.' }),
    { code: 200, body: { success: true, status: 'pending', message: 'Stripe is moving $1.00 from your bank.' } }, '200: the server\'s sentence');
  assert.equal(topupActionResponse({ ok: true, status: 'needs_owner_ok', message: 'waits' }).code, 200);
  assert.deepEqual(topupActionResponse({ ok: false, status: 'requested', error: 'socket hang up', ambiguous: true }),
    { code: 202, body: { success: false, status: 'requested', message: 'Stripe did not answer. It is asked again within the hour.' } }, '202: no answer');
  assert.deepEqual(topupActionResponse({ ok: false, status: 'refused', error: 'Stripe did not move $1.00 from your bank: no.' }),
    { code: 502, body: { success: false, status: 'refused', error: 'Stripe did not move $1.00 from your bank: no.' } }, '502: Stripe refused');
  assert.deepEqual(topupActionResponse({ ok: false, status: 'skipped', error: 'Nothing was moved. X.' }),
    { code: 409, body: { success: false, status: 'skipped', error: 'Nothing was moved. X.' } }, '409: refused here');
  assert.deepEqual(topupActionResponse({ ok: false, error: 'Booking not found' }), { code: 409, body: { success: false, status: null, error: 'Booking not found' } });
  assert.equal(topupActionResponse({ ok: false }).body.error, 'Nothing was moved. The server gave no reason.', 'no reason given: none is invented');
  assert.equal(topupActionResponse(null).code, 409);
  console.log('PASS the owner route answers 200, 202, 409 and 502 from one mapping, with the server\'s reason');
}

console.log('\nEaser pay top-up tests passed.');

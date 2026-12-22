#!/usr/bin/env node
// Held-Pay Floor: owed Easer pay stays in Stripe (api/_easer-pay-in-stripe.js).
//
// AAE-JMVJPSQXFJ, 2026-12: a paused Easer payout of $352.37 outlived its
// charge's settlement. Stripe's automatic daily payout sent the settled money
// to the bank, and the resumed transfer was refused (balance_insufficient).
// The floor sets the platform's own Stripe minimum balance to the Easer pay
// that is owed and settled, so the daily payout leaves it behind.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import {
  applyHeldPayFloor,
  computeHeldPayFloor,
  connectPaymentReceived,
  heldPayFloorConfig,
  loadEaserPayInStripe,
  utcHourKey,
} from '../api/_easer-pay-in-stripe.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.now();
const iso = ms => new Date(ms).toISOString();
const H = 3600000;

for (const k of ['HELD_PAY_FLOOR_ENABLED', 'HELD_PAY_FLOOR_BASE_CENTS', 'HELD_PAY_FLOOR_LOOKAHEAD_HOURS', 'HELD_PAY_FLOOR_MAX_CENTS']) delete process.env[k];

// The default cushion is $500 (owner, 2026-12-22: "lets up stripe balance to be 500 anything over that gets deposit").
assert.equal(heldPayFloorConfig().baseCents, 50000, 'with no override Stripe keeps $500 on top of owed Easer pay');
assert.deepEqual(computeHeldPayFloor({ owedCents: 35237, baseCents: heldPayFloorConfig().baseCents, maxCents: heldPayFloorConfig().maxCents }), { floorCents: 85237, capped: false },
  'Luis owed $352.37 with the $500 cushion keeps $852.37 in Stripe');
console.log('PASS the default cushion is $500');
// The scenarios below replay Dec 19 (Luis owed $352.37, a $20 cushion), so they pin that cushion.
process.env.HELD_PAY_FLOOR_BASE_CENTS = '2000';

let n = 0;
function booking(over = {}) {
  n++;
  return {
    id: `b${n}`, ref: `AAE-T${n}`, status: 'completed', assembler_id: 'easer-ready', assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0,
    cancellation_easer_due_cents: null, cancellation_easer_payout_status: null,
    completed_at: iso(NOW - 72 * H), cancelled_at: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
    payout_review_status: null, stripe_dispute_id: null, stripe_dispute_status: null,
    damage_review_status: 'not_required', evidence_requested_at: null,
    financial_operation_key: null, financial_reconciliation_required_at: null,
    payout_paused_at: null, stripe_payment_intent_id: `pi_${n}`, stripe_transfer_id: null,
    stripe_source_charge_id: `ch_${n}`, stripe_funds_available_at: iso(NOW - 24 * H),
    connect_transfer_waiting_since: null, connect_transfer_last_error: null,
    ...over,
  };
}
const PROFILES = [
  { id: 'easer-ready', stripe_connect_account_id: 'acct_ready1', stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true },
  { id: 'easer-new', stripe_connect_account_id: 'acct_new1', stripe_connect_onboarding_complete: false, stripe_connect_charges_enabled: false, stripe_connect_payouts_enabled: false },
];

function fakeStripe({ floor = 2000, answer = null, updateError = null, replay = false, intents = {}, available = 2000, pending = 13004 } = {}) {
  const calls = { update: [], retrieveSettings: 0, intents: [] };
  const settings = () => ({
    payments: { payouts: { minimum_balance_by_currency: floor == null ? null : { usd: floor }, schedule: { interval: 'daily' } }, settlement_timing: { delay_days: 2 } },
  });
  return {
    calls,
    get floor() { return floor; },
    balanceSettings: {
      async retrieve() { calls.retrieveSettings++; return settings(); },
      async update(params, opts) {
        calls.update.push({ params, opts });
        if (updateError) throw updateError;
        const v = params.payments.payouts.minimum_balance_by_currency.usd;
        if (replay) {
          // A replayed idempotency key: Stripe answers its first response and changes nothing.
          return { payments: { payouts: { minimum_balance_by_currency: { usd: v }, schedule: { interval: 'daily' } } } };
        }
        floor = v === '' ? null : v;
        const resp = settings();
        if (answer != null) resp.payments.payouts.minimum_balance_by_currency = { usd: answer };
        return resp;
      },
    },
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: available }], pending: [{ currency: 'usd', amount: pending }] }; } },
    paymentIntents: {
      async retrieve(id) {
        calls.intents.push(id);
        if (intents[id] instanceof Error) throw intents[id];
        if (intents[id]) return intents[id];
        throw new Error('no such intent');
      },
    },
  };
}

// ── computeHeldPayFloor ─────────────────────────────────────────────────────
{
  assert.deepEqual(computeHeldPayFloor({ owedCents: 35237, baseCents: 2000, maxCents: 500000 }), { floorCents: 37237, capped: false },
    'Luis: $352.37 owed on a $20 base keeps $372.37 in Stripe');
  assert.deepEqual(computeHeldPayFloor({ owedCents: 600000, baseCents: 2000, maxCents: 500000 }), { floorCents: 500000, capped: true },
    'never above the limit, and the excess is reported as capped');
  assert.deepEqual(computeHeldPayFloor({ owedCents: 0, baseCents: -5, maxCents: 500000 }), { floorCents: 0, capped: false }, 'the base is never below 0');
  console.log('PASS the floor is owed pay plus the base, capped at the limit');
}

// ── Who is owed ─────────────────────────────────────────────────────────────
{
  const paused = booking({ payout_paused_at: iso(NOW - 50 * H) });
  const later = booking({ stripe_funds_available_at: iso(NOW + 40 * H) });
  const soon = booking({ stripe_funds_available_at: iso(NOW + 10 * H) });
  const unknown = booking({ stripe_source_charge_id: null, stripe_funds_available_at: null });
  const transferred = booking({ stripe_transfer_id: 'tr_1' });
  const manual = booking({ payout_mode_snapshot: 'manual' });
  const refundedUnapproved = booking({ payment_status: 'refunded' });
  const refundedApproved = booking({ payment_status: 'refunded', payout_review_status: 'approved_full' });
  const zero = booking({ assembler_due: 0 });
  const recon = booking({ financial_reconciliation_required_at: iso(NOW - H), financial_operation_key: 'payout:connect:x' });
  const dispute = booking({ stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' });
  const damage = booking({ damage_review_status: 'review_required' });
  const evidence = booking({ evidence_requested_at: iso(NOW - 30 * H) });
  const notReady = booking({ assembler_id: 'easer-new' });
  const review = booking({ payout_review_status: 'review_required' });
  const waiting = booking({ connect_transfer_waiting_since: iso(NOW - 2 * H) });
  const all = [paused, later, soon, unknown, transferred, manual, refundedUnapproved, refundedApproved, zero, recon, dispute, damage, evidence, notReady, review, waiting];
  const sb = createFakeSupabase({ tables: { bookings: all, profiles: PROFILES } });
  const stripe = fakeStripe();
  const out = await loadEaserPayInStripe(sb, stripe, { now: NOW, lookaheadHours: 26 });
  assert.equal(out.ok, true);
  const by = Object.fromEntries(out.rows.map(r => [r.bookingId, r]));
  assert.ok(by[paused.id], 'a paused, settled payout is owed');
  assert.equal(by[paused.id].reason, 'paused');
  assert.ok(!by[later.id], 'an unheld payout whose charge settles in 40h is not yet held back');
  assert.ok(by[soon.id], 'a charge settling inside the 26h lookahead is held back');
  assert.ok(by[unknown.id], 'an unknown settlement counts as settled');
  for (const excluded of [transferred, manual, refundedUnapproved, zero]) {
    assert.ok(!by[excluded.id], `${excluded.ref} is not owed in Stripe`);
  }
  assert.ok(by[refundedApproved.id], 'a refunded job approved for full pay is owed');
  assert.equal(by[recon.id]?.reason, 'reconciliation');
  assert.equal(by[dispute.id]?.reason, 'dispute');
  assert.equal(by[damage.id]?.reason, 'damage');
  assert.equal(by[evidence.id]?.reason, 'evidence');
  assert.equal(by[notReady.id]?.reason, 'connect_not_ready');
  assert.equal(by[review.id]?.reason, 'review');
  assert.equal(by[waiting.id]?.reason, 'waiting_funds');
  assert.equal(out.owedCents, out.rows.reduce((t, r) => t + r.dueCents, 0), 'the total is the sum of the rows it lists');
  assert.equal(connectPaymentReceived({ status: 'cancelled', payment_status: 'cancellation_fee_captured' }), true);
  assert.equal(connectPaymentReceived({ status: 'completed', payment_status: 'authorized' }), false);

  // A fresh lookup fills the cache.
  const fresh = booking({ stripe_source_charge_id: null, stripe_funds_available_at: null, stripe_payment_intent_id: 'pi_fresh' });
  const sb2 = createFakeSupabase({ tables: { bookings: [fresh], profiles: PROFILES } });
  const stripe2 = fakeStripe({ intents: { pi_fresh: { latest_charge: { id: 'ch_fresh', balance_transaction: { status: 'available', available_on: Math.floor((NOW - 3 * H) / 1000) } } } } });
  const out2 = await loadEaserPayInStripe(sb2, stripe2, { now: NOW, lookaheadHours: 26 });
  assert.equal(out2.rows.length, 1);
  assert.equal(sb2.db.bookings[0].stripe_source_charge_id, 'ch_fresh', 'the charge id is cached on the booking');
  assert.ok(sb2.db.bookings[0].stripe_funds_available_at, 'and its settlement time');
  console.log('PASS owed pay counts every hold, and excludes what is paid, manual, unapproved, zero, or not yet settling');
}

// ── applyHeldPayFloor ───────────────────────────────────────────────────────
const owedBooking = () => booking({ payout_paused_at: iso(NOW - 50 * H) });
const floorRows = sb => sb.db.platform_held_pay_floor || [];

// A read error never lowers the floor.
{
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES }, failOn: { bookings: { select: { code: 'XX000', message: 'connection reset' } } } });
  const stripe = fakeStripe({ floor: 37237 });
  const out = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(out.status, 'skipped_read_error');
  assert.equal(stripe.calls.update.length, 0, 'an unreadable owed amount leaves the floor where it is');
  assert.ok(floorRows(sb).some(r => r.status === 'skipped_read_error'));
  assert.ok(floorRows(sb).some(r => r.status === 'baseline' && r.previous_floor_cents === 37237), 'the first run saves the rollback value');
  console.log('PASS a read error records skipped_read_error and writes nothing to Stripe');
}

// Disabled: compute only; restore once after an earlier write.
{
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const stripe = fakeStripe({ floor: 2000 });
  const first = await applyHeldPayFloor(sb, stripe, { now: NOW });
  assert.equal(first.status, 'computed_only', 'the flag defaults off');
  assert.equal(first.floorCents, 37237);
  assert.equal(stripe.calls.update.length, 0, 'off means no Stripe write');
  await applyHeldPayFloor(sb, stripe, { now: NOW });
  assert.equal(floorRows(sb).filter(r => r.status === 'computed_only').length, 1, 'computed_only at most once an hour');

  // Turned on: one write, verified.
  const on = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(on.status, 'applied');
  assert.equal(stripe.calls.update.length, 1);
  const call = stripe.calls.update[0];
  assert.equal(call.params.payments.payouts.minimum_balance_by_currency.usd, 37237);
  assert.equal(call.opts.idempotencyKey, `held-pay-floor-37237-${utcHourKey(NOW)}`);
  assert.match(call.opts.idempotencyKey, /^held-pay-floor-\d+-\d{10}$/, 'key is held-pay-floor-<cents>-<YYYYMMDDHH>');
  assert.equal(floorRows(sb).find(r => r.status === 'applied').stripe_confirmed_floor_cents, 37237, 'Stripe\'s own answer is recorded');

  // Same value: no write.
  const again = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(again.status, 'unchanged');
  assert.equal(stripe.calls.update.length, 1, 'a write happens only when the value differs');

  // Turned off again: restore the baseline once.
  const off = await applyHeldPayFloor(sb, stripe, { enabled: false, now: NOW });
  assert.equal(off.status, 'restored');
  assert.equal(stripe.calls.update.length, 2);
  assert.equal(stripe.floor, 2000, 'the saved baseline is written back');
  const offAgain = await applyHeldPayFloor(sb, stripe, { enabled: false, now: NOW });
  assert.equal(offAgain.status, 'computed_only');
  assert.equal(stripe.calls.update.length, 2, 'the restore happens once');
  console.log('PASS off computes only, on writes only a changed value, and turning off restores the baseline once');
}

// A baseline of "no minimum balance" is restored as null, not 0.
{
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const stripe = fakeStripe({ floor: null });
  await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(stripe.floor, 37237);
  const off = await applyHeldPayFloor(sb, stripe, { enabled: false, now: NOW });
  assert.equal(off.status, 'restored');
  assert.equal(stripe.calls.update[1].params.payments.payouts.minimum_balance_by_currency.usd, '', 'an unset floor is unset again');
  assert.equal(stripe.floor, null);
  console.log('PASS an unset baseline is restored to unset');
}

// Verified: a mismatch or a Stripe error is refused, never applied.
{
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const stripe = fakeStripe({ floor: 2000, answer: 2000 });
  const out = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(out.status, 'refused', 'Stripe answering another value is a refusal');
  assert.ok(!floorRows(sb).some(r => r.status === 'applied'));
  assert.equal(floorRows(sb).find(r => r.status === 'refused').stripe_confirmed_floor_cents, 2000);

  const sbReplay = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const replayed = await applyHeldPayFloor(sbReplay, fakeStripe({ floor: 2000, replay: true }), { enabled: true, now: NOW });
  assert.equal(replayed.status, 'refused', 'a replayed answer is checked against a fresh read of the account');

  const sb2 = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const err = Object.assign(new Error('This account cannot set a minimum balance.'), { type: 'StripeInvalidRequestError', statusCode: 400 });
  const stripe2 = fakeStripe({ floor: 2000, updateError: err });
  const out2 = await applyHeldPayFloor(sb2, stripe2, { enabled: true, now: NOW });
  assert.equal(out2.status, 'refused');
  assert.equal(out2.ok, false, 'the cron logs partial');
  assert.match(floorRows(sb2).find(r => r.status === 'refused').error, /cannot set a minimum balance/, 'Stripe\'s reason is kept');
  console.log('PASS the floor write is verified against Stripe\'s answer; a mismatch or error is refused');
}

// Set by hand after a refusal: the next run records "no change" at once, so
// the refusal is no longer the latest decision and its alert clears.
{
  const seeded = [
    { id: 'base', created_at: iso(NOW - 48 * H), status: 'baseline', floor_cents: 2000, previous_floor_cents: 2000, base_cents: 2000, owed_cents: 0, owed_booking_ids: [] },
    { id: 'u1', created_at: iso(NOW - 2 * H), status: 'unchanged', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [] },
    { id: 'r1', created_at: iso(NOW - H), status: 'refused', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [], error: 'refused' },
  ];
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES, platform_held_pay_floor: seeded } });
  const stripe = fakeStripe({ floor: 37237 });
  const out = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(out.status, 'unchanged');
  assert.equal(stripe.calls.update.length, 0);
  const rows = floorRows(sb).filter(r => r.status === 'unchanged');
  assert.equal(rows.length, 2, 'a new "no change" row follows the refusal');
  // And with no refusal since, still at most one per day.
  await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(floorRows(sb).filter(r => r.status === 'unchanged').length, 2);
  console.log('PASS a floor set by hand after a refusal is recorded at once');
}

// Capped.
{
  process.env.HELD_PAY_FLOOR_MAX_CENTS = '30000';
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES } });
  const stripe = fakeStripe({ floor: 2000 });
  const out = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  delete process.env.HELD_PAY_FLOOR_MAX_CENTS;
  assert.equal(out.status, 'capped');
  assert.equal(stripe.floor, 30000, 'never written above the limit');
  assert.equal(out.ok, false, 'capped is reported');
  console.log('PASS a floor over the limit is written at the limit and reported as capped');
}

// Migration 141 missing: nothing is written to Stripe.
{
  const sb = createFakeSupabase({ tables: { bookings: [owedBooking()], profiles: PROFILES }, failOn: { platform_held_pay_floor: { select: { code: '42P01', message: 'relation "platform_held_pay_floor" does not exist' } } } });
  const stripe = fakeStripe({ floor: 2000 });
  const out = await applyHeldPayFloor(sb, stripe, { enabled: true, now: NOW });
  assert.equal(out.status, 'error');
  assert.match(out.error, /141/);
  assert.equal(stripe.calls.update.length, 0, 'no baseline, no write');
  console.log('PASS without migration 141 the floor never writes to Stripe');
}

// ── Guards ──────────────────────────────────────────────────────────────────
{
  const offenders = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!p.endsWith('.js')) continue;
      if (/balanceSettings\.update\(/.test(readFileSync(p, 'utf8'))) offenders.push(p.replace(/\\/g, '/'));
    }
  };
  walk(new URL('../api', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.deepEqual(offenders.map(p => p.slice(p.indexOf('api/'))), ['api/_easer-pay-in-stripe.js'],
    'balanceSettings.update has one call site');

  const vercel = JSON.parse(read('vercel.json'));
  assert.equal(vercel.crons.find(c => c.path === '/api/cron/held-pay-floor')?.schedule, '30 * * * *', 'the floor cron runs at :30');
  assert.ok(vercel.crons.length <= 100, 'Vercel allows 100 cron jobs per project');

  const cron = read('api/cron/held-pay-floor.js');
  assert.match(cron, /CRON_SECRET/);
  assert.ok(cron.indexOf('syncTopups(sb') < cron.indexOf('planAndCreateTopups(sb') && cron.indexOf('planAndCreateTopups(sb') < cron.indexOf('applyHeldPayFloor(sb'),
    'sync, then top-ups, then the floor');

  const sql = read('api/migrations/141_held_pay_floor.sql');
  assert.match(sql, /CHECK \(status IN \('baseline','applied','unchanged','computed_only','capped','refused','restored','skipped_read_error'\)\)/);
  assert.match(sql, /VALUES \(141, 'held_pay_floor'\)/);
  console.log('PASS one call site for the Stripe floor write; the cron is scheduled at :30');
}

console.log('\nHeld-pay floor tests passed.');

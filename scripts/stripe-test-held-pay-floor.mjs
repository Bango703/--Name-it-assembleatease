#!/usr/bin/env node
// Manual TEST-MODE proof of the Held-Pay Floor (not run in CI).
//
//   node scripts/stripe-test-held-pay-floor.mjs --env <path to an env file with STRIPE_SECRET_KEY>
//   (or STRIPE_SECRET_KEY in the environment)
//
// Refuses to run unless the key starts with sk_test_. Never prints the key.
// Uses the real module functions against Stripe test mode, with an in-memory
// database (no Supabase). Replays the experiments behind the design:
//   1. a charge whose funds are available at once (bypassPending), not transferred;
//   2. the floor run sets the platform minimum balance to due + base;
//   3. available is spent below the due (a bank payout, simulated by a transfer
//      to the sandbox account); the release waits and makes no transfer;
//   4. a top-up succeeds and the release transfers with source_transaction;
//   5. the floor drops back to base, and turning the flag off restores the
//      baseline. The minimum balance is set back to null at the end.
//
// Every Stripe object carries metadata purpose=held-pay-floor-proof.
import { readFileSync } from 'node:fs';
import Stripe from 'stripe';
import { createFakeSupabase, financialLockRpc } from './lib/fake-supabase.mjs';
import {
  applyHeldPayFloor,
  planAndCreateTopups,
  readPlatformBalance,
  syncTopups,
} from '../api/_easer-pay-in-stripe.js';
import { releaseOneConnectPayout } from '../api/cron/release-payouts.js';

function keyFromArgs() {
  const at = process.argv.indexOf('--env');
  if (at > 0 && process.argv[at + 1]) {
    let val = null;
    for (const raw of readFileSync(process.argv[at + 1], 'utf8').split(/\r?\n/)) {
      const m = raw.trim().match(/^(?:export\s+)?STRIPE_SECRET_KEY\s*=\s*(.*)$/);
      if (m) val = m[1].trim().replace(/^['"]|['"]$/g, '').trim();
    }
    return val;
  }
  return process.env.STRIPE_SECRET_KEY || null;
}

const key = keyFromArgs();
if (!key || !key.startsWith('sk_test_')) {
  console.error('ABORT: STRIPE_SECRET_KEY is not a test key (sk_test_). Nothing was called.');
  process.exit(2);
}
const stripe = new Stripe(key);
const META = { purpose: 'held-pay-floor-proof' };
const DUE = 3500;
// A base that differs per run, so no floor value repeats an earlier run's
// idempotency key within the same hour.
const BASE = 2000 + (Date.now() % 89) + 1;
const log = (...a) => console.log(...a);
const fail = (msg) => { throw new Error(`PROOF FAILED: ${msg}`); };
const floorNow = async () => (await stripe.balanceSettings.retrieve())?.payments?.payouts?.minimum_balance_by_currency?.usd ?? null;

// A connected sandbox account that can receive transfers.
async function pickDestination() {
  const preferred = process.env.PROOF_DESTINATION_ACCOUNT;
  if (preferred) return preferred;
  const list = await stripe.accounts.list({ limit: 20 });
  const ok = list.data.find(a => a.capabilities?.transfers === 'active' && a.payouts_enabled && a.metadata?.userId == null);
  if (!ok) fail('no test-mode connected account with active transfers');
  return ok.id;
}

const startFloor = await floorNow();
log(`start: platform minimum balance usd=${startFloor}`);
let exitCode = 0;
try {
  const destination = await pickDestination();
  log(`destination sandbox account: ${destination}`);

  // 1. A charge whose funds are available at once.
  const pi = await stripe.paymentIntents.create({
    amount: 5000, currency: 'usd', payment_method: 'pm_card_bypassPending', payment_method_types: ['card'],
    capture_method: 'manual', confirm: true, metadata: META, description: 'held-pay-floor proof',
  });
  const captured = await stripe.paymentIntents.capture(pi.id);
  const chargeId = typeof captured.latest_charge === 'string' ? captured.latest_charge : captured.latest_charge?.id;
  log(`1. charge ${chargeId} captured (pi ${pi.id}); balance ${JSON.stringify(await readPlatformBalance(stripe))}`);

  const bookingId = `proof-${Date.now()}`;
  const booking = {
    id: bookingId, ref: 'AAE-PROOF', status: 'completed', assembler_id: 'proof-easer', assembler_name: 'Proof Easer',
    assembler_due: DUE, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    cancellation_easer_payout_status: null, completed_at: new Date(Date.now() - 72 * 3600000).toISOString(), cancelled_at: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
    payout_review_status: null, payout_reviewed_at: null, payout_reviewed_by: null, payout_review_notes: null,
    stripe_dispute_id: null, stripe_dispute_status: null, paid_out_at: null,
    damage_review_status: 'not_required', evidence_requested_at: null, job_started_at: null,
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null,
    payout_paused_at: new Date(Date.now() - 50 * 3600000).toISOString(),
    stripe_payment_intent_id: pi.id, stripe_transfer_id: null,
    stripe_source_charge_id: null, stripe_funds_available_at: null,
    connect_transfer_waiting_since: null, connect_transfer_last_error: null, connect_transfer_last_attempt_at: null, connect_transfer_revision: 0,
  };
  const sb = createFakeSupabase({
    tables: {
      bookings: [booking],
      profiles: [{ id: 'proof-easer', email: null, full_name: 'Proof Easer', stripe_connect_account_id: destination, stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true }],
      financial_event_audit: [], platform_held_pay_floor: [], easer_pay_funding: [],
    },
    rpc: financialLockRpc,
  });
  const row = () => sb.db.bookings[0];
  const config = { baseCents: BASE, lookaheadHours: 26, maxCents: 500000 };

  // 2. The floor run holds the paused pay in Stripe.
  const applied = await applyHeldPayFloor(sb, stripe, { enabled: true, config });
  log(`2. floor run: status=${applied.status} owed=${applied.owedCents} floor=${applied.floorCents}; Stripe now usd=${await floorNow()}`);
  if (applied.status !== 'applied' || applied.floorCents !== DUE + BASE) fail('floor was not set to due + base');
  if (await floorNow() !== DUE + BASE) fail('Stripe does not show the floor');
  if (row().stripe_source_charge_id !== chargeId) fail('settlement cache not filled');

  // 3. The money leaves (simulated bank payout), then the owner resumes.
  const before = await readPlatformBalance(stripe);
  const spend = before.availableCents - 1000;
  if (spend > 0) {
    const sweep = await stripe.transfers.create({ amount: spend, currency: 'usd', destination, metadata: META, description: 'held-pay-floor proof: simulated bank payout' });
    log(`3. simulated payout ${sweep.id} for ${spend}; floor does not block transfers`);
  }
  const short = await readPlatformBalance(stripe);
  log(`   balance now ${JSON.stringify(short)}`);
  if (short.availableCents >= DUE) fail('available is not below the due');
  row().payout_paused_at = null;
  const run1 = { runBalance: short, fundingFeatures: true, released: [], waited: [], failed: [], skipped: [] };
  const outcome1 = await releaseOneConnectPayout({ sb, stripe, booking: { ...row() }, run: run1 });
  const transfersAfterWait = await stripe.transfers.list({ transfer_group: `booking_${bookingId}`, limit: 10 });
  log(`   release: ${outcome1}; transfers in group: ${transfersAfterWait.data.length}; waiting_since=${Boolean(row().connect_transfer_waiting_since)}; lock=${row().financial_operation_key}`);
  if (outcome1 !== 'waiting_funds' || transfersAfterWait.data.length !== 0) fail('release did not wait');
  if (row().financial_operation_key) fail('lock was kept');

  // 4. The top-up brings the shortfall back; the release transfers. Top-ups
  // are made only while the floor is on and its last decision held (step 2).
  process.env.HELD_PAY_FLOOR_ENABLED = 'true';
  const topups = await planAndCreateTopups(sb, stripe, { enabled: true, config: { maxCents: 100000, weeklyMaxCents: 200000, afterHours: 0 } });
  log(`4. top-ups: created=${JSON.stringify(topups.created)} refused=${JSON.stringify(topups.refused)} error=${topups.error}`);
  if (topups.created.length !== 1) fail('no top-up created');
  const funding = sb.db.easer_pay_funding[0];
  log(`   funding row: status=${funding.status} amount=${funding.amount_cents} key=${funding.idempotency_key} expected=${funding.expected_available_at}`);
  const t0 = Date.now();
  while (sb.db.easer_pay_funding[0].status !== 'succeeded' && Date.now() - t0 < 180000) {
    await new Promise(r => setTimeout(r, 10000));
    await syncTopups(sb, stripe);
  }
  log(`   top-up status after ${Math.round((Date.now() - t0) / 1000)}s: ${sb.db.easer_pay_funding[0].status}`);
  if (sb.db.easer_pay_funding[0].status !== 'succeeded') fail('top-up did not succeed in time');
  const funded = await readPlatformBalance(stripe);
  const run2 = { runBalance: funded, fundingFeatures: true, released: [], waited: [], failed: [], skipped: [] };
  const outcome2 = await releaseOneConnectPayout({ sb, stripe, booking: { ...row() }, run: run2 });
  const tr = (await stripe.transfers.list({ transfer_group: `booking_${bookingId}`, limit: 10 })).data;
  log(`   release: ${outcome2}; transfer ${tr[0]?.id} amount=${tr[0]?.amount} source_transaction=${tr[0]?.source_transaction}; booking payout_status=${row().payout_status}; waiting_since=${row().connect_transfer_waiting_since}`);
  if (outcome2 !== 'released' || tr.length !== 1 || tr[0].source_transaction !== chargeId) fail('release did not transfer against the charge');
  await syncTopups(sb, stripe);
  log(`   funding row after sync: ${sb.db.easer_pay_funding[0].status}`);
  if (sb.db.easer_pay_funding[0].status !== 'used') fail('funding row not marked used');

  // 5. Owed is now zero: the floor drops to base; turning off restores the baseline.
  const dropped = await applyHeldPayFloor(sb, stripe, { enabled: true, config });
  log(`5. floor run: status=${dropped.status} owed=${dropped.owedCents} floor=${dropped.floorCents}; Stripe now usd=${await floorNow()}`);
  if (dropped.floorCents !== BASE || await floorNow() !== BASE) fail('floor did not drop to base');
  const restored = await applyHeldPayFloor(sb, stripe, { enabled: false, config });
  log(`   flag off: status=${restored.status}; Stripe now usd=${await floorNow()} (baseline was ${startFloor})`);
  if (restored.status !== 'restored' || await floorNow() !== startFloor) fail('baseline not restored');
  log(`   floor history: ${sb.db.platform_held_pay_floor.map(r => r.status).join(' > ')}`);
  log(`   audits: ${sb.db.financial_event_audit.map(r => `${r.event_type}:${r.status}`).join(', ')}`);
  log('\nPROOF PASSED');
} catch (err) {
  exitCode = 1;
  console.error(err?.message || err);
} finally {
  // Leave test mode as instructed: no minimum balance.
  try {
    await stripe.balanceSettings.update({ payments: { payouts: { minimum_balance_by_currency: { usd: '' } } } });
    log(`end: platform minimum balance usd=${await floorNow()}`);
  } catch (restoreErr) {
    exitCode = 1;
    console.error('RESTORE FAILED:', restoreErr?.message || restoreErr);
  }
}
process.exit(exitCode);

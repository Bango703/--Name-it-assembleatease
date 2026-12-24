#!/usr/bin/env node
// No Connect transfer is drawn on money a charge does not hold
// (P0 CREW-PAYOUT-ROUTE, migration 151).
//
// A transfer names the card charge it is paid from (source_transaction). Pay
// that includes approved extra work can be larger than the booking's own
// charge, because the extra work was charged separately as a change order.
// The per-pro route draws each pro's pay from the base charge first, then each
// captured change order's charge, and splits one pro's pay across two charges
// only when no single charge has room. This guard holds, through the real
// planner and the real hourly run:
//
//   1. no transfer is larger than the room left on its charge, and the sum of
//      every transfer from one charge (including transfers Stripe already
//      holds) stays at or under that charge, net of refunds;
//   2. a pro is paid from one charge whenever one charge has room, and split
//      only when none does;
//   3. a one-pro job whose pay is larger than its own charge is paid from the
//      change order's charge, or split across charges, with one ledger row;
//   4. a refund on a charge shrinks its room;
//   5. when the charges together hold less than the pay, nothing is sent and
//      the owner is told why.
//
// No network: Stripe is scripts/lib/fake-stripe.mjs, the database is
// scripts/lib/fake-supabase.mjs and the PostgREST stand-in.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { withCrewStandIn, captureResponse, IDS } from './lib/owner-crew-harness.mjs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import { createFakeStripe } from './lib/fake-stripe.mjs';
import { crewRouteRpc, crewRouteStandInRpcs } from './lib/crew-payout-fakes.mjs';

process.env.STRIPE_CONNECT_ENABLED = 'true';
process.env.STRIPE_SECRET_KEY = 'sk_test_co_capacity_fake';
process.env.CRON_SECRET = 'co-capacity-cron';

const { planCrewTransfers, orderCharges } = await import('../api/booking/_crew-payout-route.js');
const { default: releaseHandler, releaseCrewConnectPayout } = await import('../api/cron/release-payouts.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.stack || error?.message || error).split('\n').slice(0, 3).join('\n      ')}`); }
}

// ── 1-2. The planner, over many generated jobs ──────────────────────────────
// A small deterministic generator, so a failure is reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** Every rule the planner must keep, checked against one plan. */
function assertPlanSafe({ pros, charges, existing }, plan, label) {
  const ordered = orderCharges(charges);
  const net = new Map(ordered.map(c => [c.chargeId, Math.max(0, c.amountCents - (c.refundedCents || 0))]));
  if (plan.mismatch) {
    // A mismatch sends nothing.
    assert.equal(plan.parts.length, 0, `${label}: a mismatch plans no transfer`);
    return;
  }
  const drawn = new Map(ordered.map(c => [c.chargeId, 0]));
  for (const t of existing) if (drawn.has(t.sourceChargeId)) drawn.set(t.sourceChargeId, drawn.get(t.sourceChargeId) + t.amountCents);
  const fresh = plan.parts.filter(p => !p.existing);
  for (const p of fresh) {
    assert.ok(net.has(p.chargeId), `${label}: a transfer names a charge the job has`);
    assert.ok(p.amountCents > 0, `${label}: no empty transfer`);
    drawn.set(p.chargeId, drawn.get(p.chargeId) + p.amountCents);
    assert.match(p.key, new RegExp(`^crew-payout-B-${p.easerId}-${p.chargeId}(-r\\d+)?$`), `${label}: the key names the pro and the charge`);
  }
  for (const [chargeId, total] of drawn) {
    assert.ok(total <= net.get(chargeId), `${label}: ${chargeId} draws ${total} of ${net.get(chargeId)}`);
  }
  // Each pro is planned exactly what is owed, less any shortfall.
  let short = 0;
  for (const pro of pros) {
    const mine = plan.parts.filter(p => p.easerId === pro.easerId).reduce((s, p) => s + p.amountCents, 0);
    assert.ok(mine <= pro.amountCents, `${label}: never more than owed`);
    short += pro.amountCents - mine;
  }
  assert.equal(short, plan.shortfallCents, `${label}: the shortfall is what was not planned`);
  // One charge whenever one has room.
  const room = new Map(net);
  for (const t of existing) if (room.has(t.sourceChargeId)) room.set(t.sourceChargeId, room.get(t.sourceChargeId) - t.amountCents);
  for (const pro of pros) {
    const already = existing.filter(t => t.type === 'crew_payout' && t.easerId === pro.easerId).reduce((s, t) => s + t.amountCents, 0);
    const left = pro.amountCents - already;
    const mine = fresh.filter(p => p.easerId === pro.easerId);
    const fits = ordered.find(c => room.get(c.chargeId) >= left);
    if (left > 0 && fits) {
      assert.equal(mine.length, 1, `${label}: one charge had room, so one transfer`);
      assert.equal(mine[0].chargeId, fits.chargeId, `${label}: the first charge with room`);
    }
    for (const p of mine) room.set(p.chargeId, room.get(p.chargeId) - p.amountCents);
  }
}

await check('no planned transfer passes its charge, net of refunds and of transfers Stripe already holds (2,000 generated jobs)', async () => {
  const next = rng(151);
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  let split = 0;
  let short = 0;
  for (let i = 0; i < 2000; i++) {
    const charges = [{ chargeId: 'ch_base', kind: 'base', amountCents: int(1000, 40000), order: '' }];
    const coCount = int(0, 3);
    for (let c = 0; c < coCount; c++) charges.push({ chargeId: `ch_co${c}`, kind: 'change_order', amountCents: int(500, 30000), order: `2026-12-2${c}` });
    for (const c of charges) c.refundedCents = next() < 0.25 ? int(0, c.amountCents) : 0;
    const pros = [{ easerId: 'lead', amountCents: int(1000, 40000), revision: 0 }];
    for (let h = 0; h < int(0, 2); h++) pros.push({ easerId: `helper${h}`, amountCents: int(500, 20000), revision: int(0, 2) });
    const existing = [];
    if (next() < 0.3) {
      const c = charges[int(0, charges.length - 1)];
      const p = pros[int(0, pros.length - 1)];
      existing.push({ id: `tr_e${i}`, amountCents: int(1, Math.max(1, Math.min(p.amountCents, c.amountCents - (c.refundedCents || 0)))), sourceChargeId: c.chargeId, easerId: p.easerId, type: 'crew_payout' });
    }
    const input = { pros, charges, existing };
    const plan = planCrewTransfers({ bookingId: 'B', ...input });
    assertPlanSafe(input, plan, `job ${i}`);
    if (pros.some(p => plan.parts.filter(x => x.easerId === p.easerId && !x.existing).length > 1)) split++;
    if (plan.shortfallCents > 0) short++;
  }
  assert.ok(split > 20, `the generator reached split payouts (${split})`);
  assert.ok(short > 20, `the generator reached shortfalls (${short})`);
});

await check('the planner draws the base charge first, splits only when no charge has room, and adopts what Stripe holds', async () => {
  const charges = [
    { chargeId: 'ch_co1', kind: 'change_order', amountCents: 50000, order: '2026-12-21' },
    { chargeId: 'ch_base', kind: 'base', amountCents: 5000, order: '' },
  ];
  const one = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 34000 }], charges });
  assert.deepEqual(one.parts.map(p => [p.chargeId, p.amountCents]), [['ch_co1', 34000]], 'whole from the change order, never split for nothing');
  const small = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 4000 }], charges });
  assert.deepEqual(small.parts.map(p => p.chargeId), ['ch_base'], 'the base charge first');
  const two = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 30000 }], charges: [
    { chargeId: 'ch_base', kind: 'base', amountCents: 20000 }, { chargeId: 'ch_co1', kind: 'change_order', amountCents: 20000, order: 'a' }] });
  assert.deepEqual(two.parts.map(p => [p.chargeId, p.amountCents]), [['ch_base', 20000], ['ch_co1', 10000]]);
  const refunded = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 9000 }], charges: [{ chargeId: 'ch_base', kind: 'base', amountCents: 28000, refundedCents: 20000 }] });
  assert.equal(refunded.shortfallCents, 1000, 'a refund shrinks the room');
  const adopted = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 30000 }], charges: [
    { chargeId: 'ch_base', kind: 'base', amountCents: 20000 }, { chargeId: 'ch_co1', kind: 'change_order', amountCents: 20000, order: 'a' }],
  existing: [{ id: 'tr_1', amountCents: 20000, sourceChargeId: 'ch_base', easerId: 'lead', type: 'crew_payout' }] });
  assert.deepEqual(adopted.parts.map(p => [p.chargeId, p.amountCents, p.existing?.id || null]), [['ch_base', 20000, 'tr_1'], ['ch_co1', 10000, null]]);
  const over = planCrewTransfers({ bookingId: 'B', pros: [{ easerId: 'lead', amountCents: 9000 }], charges: [{ chargeId: 'ch_base', kind: 'base', amountCents: 5000 }],
    existing: [{ id: 'tr_x', amountCents: 6000, sourceChargeId: 'ch_base', easerId: 'other', type: 'assembler_payout' }] });
  assert.ok(over.mismatch, 'transfers already larger than their charge are the owner\'s to reconcile');
  assert.equal(over.parts.length, 0);
});

// ── 3-5. The hourly run ──────────────────────────────────────────────────────
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
const BOOKING = IDS.booking;
const LEAD = IDS.lead;
const HELPER = IDS.helper;

function booking(extra = {}) {
  return {
    id: BOOKING, ref: 'AAE-CAP001', status: 'completed', service: 'TV mounting',
    assembler_id: LEAD, assembler_name: 'Lead Pro',
    amount_charged: 55000, total_price: 5000, tax_amount: 0, refund_amount: 0,
    assembler_due: 34000, easer_bonus_cents: 0, easer_reimbursement_cents: 0,
    completed_at: iso(Date.now() - 72 * H), cancelled_at: null, cancellation_easer_due_cents: null, cancellation_easer_payout_status: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
    payout_review_status: null, payout_reviewed_at: null, payout_reviewed_by: null, payout_review_notes: null,
    stripe_dispute_id: null, stripe_dispute_status: null, paid_out_at: null,
    damage_review_status: 'not_required', damage_claim_opened_at: null, damage_reviewed_at: null, damage_reviewed_by: null, damage_review_notes: null,
    evidence_requested_at: null, job_started_at: iso(Date.now() - 74 * H),
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null,
    stripe_payment_intent_id: 'pi_base', stripe_balance_payment_intent_id: null, stripe_transfer_id: null,
    connect_transfer_revision: 0,
    ...extra,
  };
}
const crewRow = (easerId, role, due) => ({
  id: `crew-${role}`, booking_id: BOOKING, easer_id: easerId, role, due_cents: due, payout_status: 'owed',
  added_at: role === 'lead' ? '2026-12-20T00:00:00Z' : '2026-12-20T01:00:00Z', removed_at: null,
  stripe_transfer_id: null, transfer_status: null, transfer_revision: 0,
});
const co = (n, cents) => ({ id: `co${n}`, booking_id: BOOKING, status: 'captured', stripe_payment_intent_id: `pi_co${n}`, total_cents: cents, captured_amount_cents: cents, refunded_cents: 0, captured_at: `2026-12-2${n}T00:00:00Z`, created_at: `2026-12-2${n}T00:00:00Z` });
const profile = (id, name, acct) => ({ id, full_name: name, email: `${name.split(' ')[0].toLowerCase()}@example.test`, stripe_connect_account_id: acct, stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true });
const PROFILES = [profile(LEAD, 'Lead Pro', 'acct_lead0001'), profile(HELPER, 'Helper Pro', 'acct_help0001')];

async function runCrew({ b, crew, changeOrders, charges }) {
  const sb = createFakeSupabase({
    tables: { bookings: [b], booking_crew: crew, booking_change_orders: changeOrders, payout_ledger: [], profiles: PROFILES.map(p => ({ ...p })), financial_event_audit: [] },
    unique: { payout_ledger: [['booking_id', 'assembler_id']] },
    rpc: crewRouteRpc,
  });
  const stripe = createFakeStripe({ charges });
  const run = { runBalance: { availableCents: 10_000_000, pendingCents: 0 }, fundingFeatures: true, released: [], waited: [], waitedUnmarked: [], failed: [], skipped: [], held: [] };
  const { result } = await withCrewStandIn({ bookings: [{ ...b }], profiles: PROFILES.map(p => ({ ...p })), contact_blocks: [] }, {},
    () => releaseCrewConnectPayout({ sb, stripe: stripe.client, booking: { ...b }, run }));
  // Every transfer against Stripe's own view of its charge.
  const byCharge = new Map();
  for (const t of stripe.state.transfers) byCharge.set(t.source_transaction, (byCharge.get(t.source_transaction) || 0) + t.amount);
  for (const [pi, c] of Object.entries(charges)) {
    const net = (c.amountCaptured ?? c.amount) - (c.amountRefunded || 0);
    assert.ok((byCharge.get(c.id) || 0) <= net, `${c.id} (${pi}) sent ${byCharge.get(c.id)} of ${net}`);
  }
  return { outcome: result, run, sb, stripe };
}

await check('a one-pro job whose pay is larger than its own charge is paid from the change order\'s charge', async () => {
  const { outcome, sb, stripe } = await runCrew({
    b: booking(), crew: [crewRow(LEAD, 'lead', 34000)], changeOrders: [co(1, 50000)],
    charges: { pi_base: { id: 'ch_base', amount: 5000 }, pi_co1: { id: 'ch_co1', amount: 50000 } },
  });
  assert.equal(outcome, 'released');
  assert.deepEqual(stripe.state.creates.map(c => [c.key, c.params.amount, c.params.source_transaction]), [[`crew-payout-${BOOKING}-${LEAD}-ch_co1`, 34000, 'ch_co1']]);
  assert.equal(sb.db.payout_ledger.length, 1);
  assert.equal(sb.db.bookings[0].payout_status, 'paid');
});

await check('one pro\'s pay is split across two charges only when neither holds all of it, with one ledger row', async () => {
  const { outcome, sb, stripe } = await runCrew({
    b: booking({ amount_charged: 40000, assembler_due: 30000 }), crew: [crewRow(LEAD, 'lead', 30000)], changeOrders: [co(1, 20000)],
    charges: { pi_base: { id: 'ch_base', amount: 20000 }, pi_co1: { id: 'ch_co1', amount: 20000 } },
  });
  assert.equal(outcome, 'released');
  assert.deepEqual(stripe.state.creates.map(c => [c.key, c.params.amount]), [
    [`crew-payout-${BOOKING}-${LEAD}-ch_base`, 20000],
    [`crew-payout-${BOOKING}-${LEAD}-ch_co1`, 10000],
  ]);
  assert.equal(sb.db.payout_ledger.length, 1);
  assert.equal(sb.db.payout_ledger[0].payout_amount, 30000);
  assert.equal(sb.db.booking_crew[0].stripe_transfer_id, stripe.state.transfers.map(t => t.id).join(','));
  assert.equal(sb.db.booking_crew[0].source_charge_id, 'ch_base,ch_co1');
});

await check('a refund on the base charge sends the crew to the change order\'s charge', async () => {
  const { outcome, stripe } = await runCrew({
    b: booking({ amount_charged: 48000, assembler_due: 9106, payment_status: 'partially_refunded', refund_amount: 20000, payout_review_status: 'approved_full', payout_reviewed_at: iso(Date.now() - H), payout_reviewed_by: 'owner', payout_review_notes: 'Refund was for a cancelled item only' }),
    crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], changeOrders: [co(1, 20000)],
    charges: { pi_base: { id: 'ch_base', amount: 28000, amountRefunded: 20000 }, pi_co1: { id: 'ch_co1', amount: 20000 } },
  });
  assert.equal(outcome, 'released');
  assert.deepEqual(stripe.state.creates.map(c => [c.params.destination, c.params.amount, c.params.source_transaction]), [
    ['acct_lead0001', 9106, 'ch_co1'],
    ['acct_help0001', 9000, 'ch_co1'],
  ], 'the 8000 left on the base charge holds neither pro');
});

await check('when the charges hold less than the pay, nothing is sent and the owner is told why', async () => {
  const { outcome, run, sb, stripe } = await runCrew({
    b: booking({ amount_charged: 25000, assembler_due: 30000 }), crew: [crewRow(LEAD, 'lead', 30000)], changeOrders: [co(1, 20000)],
    charges: { pi_base: { id: 'ch_base', amount: 5000 }, pi_co1: { id: 'ch_co1', amount: 20000 } },
  });
  assert.equal(outcome, 'held');
  assert.equal(stripe.state.creates.length, 0);
  assert.equal(sb.db.booking_crew[0].transfer_status, 'held');
  assert.match(sb.db.booking_crew[0].transfer_last_error, /hold \$50\.00 less than the pay owed\. Nothing was sent\. Pay each pro by hand, then record it here\./);
  assert.doesNotMatch(sb.db.booking_crew[0].transfer_last_error, /the rest/, 'nothing was sent, so there is no rest to pay');
  assert.match(run.held[0], /AAE-CAP001/);
  assert.equal(sb.db.bookings[0].financial_operation_key, null);
});

await check('the hourly run routes an oversize one-pro job: held before 151, paid from its change order after', async () => {
  for (const with151 of [false, true]) {
    const state = {
      bookings: [booking()], booking_crew: [crewRow(LEAD, 'lead', 34000)], booking_change_orders: [co(1, 50000)], payout_ledger: [],
      profiles: PROFILES.map(p => ({ ...p })), platform_schema_state: with151 ? [{ migration_number: 151 }] : [],
      financial_event_audit: [], contact_blocks: [], email_suppressions: [], booking_evidence: [],
    };
    const stripe = createFakeStripe({ charges: { pi_base: { id: 'ch_base', amount: 5000 }, pi_co1: { id: 'ch_co1', amount: 50000 } } });
    stripe.install();
    try {
      const res = captureResponse();
      await withCrewStandIn(state, crewRouteStandInRpcs, () => releaseHandler({ headers: { authorization: 'Bearer co-capacity-cron' } }, res));
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      if (!with151) {
        assert.match(res.body.held[0], /Pay is larger than the charge it would be paid from/);
        assert.equal(res.body.routeRefused.code, 'MIGRATION_151_REQUIRED');
        assert.equal(stripe.state.creates.length, 0, 'never drawn on the $50 base charge');
      } else {
        assert.deepEqual(stripe.state.creates.map(c => [c.params.amount, c.params.source_transaction]), [[34000, 'ch_co1']]);
        assert.deepEqual(res.body.refs, ['AAE-CAP001/lead']);
      }
    } finally {
      stripe.uninstall();
    }
  }
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll change-order payout source capacity checks passed.');

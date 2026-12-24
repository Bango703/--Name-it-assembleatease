#!/usr/bin/env node
// Each pro on a job is paid on their own (P0 CREW-PAYOUT-ROUTE, migration 151).
//
// PR-0a held every job with a helper, and every one-pro job whose pay was
// larger than its own charge, because both payout paths paid ONE person. This
// guard holds the route that replaced the hold, through the real code:
//
//   1. the crew rows add up: every pro's amount together is the booking's
//      easerPayoutDueCents plus each helper's due, and the lead's amount never
//      contains a helper's share (with and without a Job Boost);
//   2. the hourly run sends one transfer per pro under
//      crew-payout-{booking}-{easer}-{charge}, one ledger row per pro, and
//      tells each pro once, with their own amount, never the customer total;
//   3. a retry never pays twice: a finished job, a pro already recorded, a
//      transfer Stripe made whose answer never came back, and a transfer whose
//      database record failed are all adopted or skipped, never re-sent;
//   4. one pro's Stripe account not being ready stops only that pro;
//   5. before migration 151 is recorded nothing changes: the PR-0a hold
//      stands, the run reports MIGRATION_151_REQUIRED, nothing is reserved or
//      sent, and the crew is read without the new columns;
//   6. a one-pro job whose pay fits its own charge is paid exactly as before
//      (one transfer, key transfer-booking-{id}, no crew or ledger write),
//      with migration 151 recorded and without it;
//   7. the owner's Pay action never pays a pro the hourly run will send or
//      already sent;
//   8. migration 151's SQL, run in PGlite: the reservation, record_crew_payout
//      and the lead-row backfill.
//
// No network: Stripe is scripts/lib/fake-stripe.mjs, the database is
// scripts/lib/fake-supabase.mjs, the PostgREST stand-in or PGlite.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { withCrewStandIn, captureResponse, ownerRequest, IDS } from './lib/owner-crew-harness.mjs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import { createFakeStripe } from './lib/fake-stripe.mjs';
import { crewRouteRpc, crewRouteStandInRpcs } from './lib/crew-payout-fakes.mjs';
import { crewDb, ids as sqlIds } from './lib/crew-sql-fixture.mjs';

process.env.STRIPE_CONNECT_ENABLED = 'true';
process.env.STRIPE_SECRET_KEY = 'sk_test_crew_route_fake';
process.env.CRON_SECRET = 'crew-route-cron';

const { easerPayoutDueCents } = await import('../api/_source-of-truth.js');
const { loadCrew } = await import('../api/booking/_crew.js');
const route = await import('../api/booking/_crew-payout-route.js');
const { default: releaseHandler, releaseCrewConnectPayout, releaseRunLog } = await import('../api/cron/release-payouts.js');
const { crewPayoutGate } = await import('../api/owner/_crew-payout.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.stack || error?.message || error).split('\n').slice(0, 3).join('\n      ')}`); }
}

const H = 3600000;
const iso = ms => new Date(ms).toISOString();
const BOOKING = IDS.booking;
const LEAD = IDS.lead;
const HELPER = IDS.helper;

function booking(extra = {}) {
  return {
    id: BOOKING, ref: 'AAE-ROUTE1', status: 'completed', service: 'Furniture assembly',
    assembler_id: LEAD, assembler_name: 'Lead Pro',
    amount_charged: 28000, total_price: 28000, tax_amount: 2134, refund_amount: 0,
    assembler_due: 9106, easer_bonus_cents: 0, easer_reimbursement_cents: 0,
    cancellation_easer_due_cents: null, cancellation_easer_payout_status: null,
    completed_at: iso(Date.now() - 72 * H), cancelled_at: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
    payout_review_status: null, payout_reviewed_at: null, payout_reviewed_by: null, payout_review_notes: null,
    stripe_dispute_id: null, stripe_dispute_status: null, paid_out_at: null,
    damage_review_status: 'not_required', damage_claim_opened_at: null, damage_reviewed_at: null, damage_reviewed_by: null, damage_review_notes: null,
    evidence_requested_at: null, job_started_at: iso(Date.now() - 74 * H),
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null,
    stripe_payment_intent_id: 'pi_base', stripe_balance_payment_intent_id: null, stripe_transfer_id: null,
    stripe_source_charge_id: null, stripe_funds_available_at: null,
    connect_transfer_waiting_since: null, connect_transfer_last_error: null,
    connect_transfer_last_attempt_at: null, connect_transfer_revision: 0,
    ...extra,
  };
}
const crewRow = (easerId, role, due, extra = {}) => ({
  id: `crew-${role}`, booking_id: BOOKING, easer_id: easerId, role, due_cents: due, fee_pct_snapshot: 30,
  funded_from: 'labor_pool', payout_status: 'owed', added_by: 'owner', added_reason: null,
  added_at: role === 'lead' ? '2026-12-20T00:00:00Z' : '2026-12-20T01:00:00Z', removed_at: null, removed_reason: null,
  stripe_transfer_id: null, transfer_status: null, transfer_created_at: null, source_charge_id: null,
  paid_at: null, transfer_last_error: null, transfer_revision: 0,
  ...extra,
});
const profile = (id, name, acct, ready = true) => ({
  id, full_name: name, email: `${name.split(' ')[0].toLowerCase()}@example.test`, role: 'assembler', status: 'active',
  stripe_connect_account_id: acct, stripe_connect_onboarding_complete: ready,
  stripe_connect_charges_enabled: ready, stripe_connect_payouts_enabled: ready,
});
const BASE_CHARGE = { pi_base: { id: 'ch_base', amount: 28000 } };

function world({ b = booking(), crew = [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], changeOrders = [], helperReady = true, charges = BASE_CHARGE, onCreate, recordFailOnce = false } = {}) {
  const profiles = [profile(LEAD, 'Lead Pro', 'acct_lead0001'), profile(HELPER, 'Helper Pro', 'acct_help0001', helperReady)];
  const rpc = { ...crewRouteRpc };
  let recordFails = recordFailOnce ? 1 : 0;
  rpc.record_crew_payout = (args, db) => {
    if (recordFails > 0) { recordFails--; return { data: null, error: { code: '57014', message: 'statement timeout' } }; }
    return crewRouteRpc.record_crew_payout(args, db);
  };
  const sb = createFakeSupabase({
    tables: { bookings: [b], booking_crew: crew, booking_change_orders: changeOrders, payout_ledger: [], profiles, financial_event_audit: [], booking_evidence: [] },
    unique: { payout_ledger: [['booking_id', 'assembler_id']] },
    rpc,
  });
  const stripe = createFakeStripe({ charges, onCreate });
  const runState = () => ({ runBalance: { availableCents: 10_000_000, pendingCents: 0 }, fundingFeatures: true, released: [], waited: [], waitedUnmarked: [], failed: [], skipped: [], held: [] });
  const notified = [];
  async function release() {
    const run = runState();
    const current = { ...sb.db.bookings[0] };
    const standIn = { bookings: [{ ...current }], profiles: profiles.map(p => ({ ...p })), contact_blocks: [], email_suppressions: [] };
    const { result, seen } = await withCrewStandIn(standIn, {}, () => releaseCrewConnectPayout({ sb, stripe: stripe.client, booking: current, run }));
    notified.push(...seen.notifications.filter(n => n.notification_type === 'easer_payout_transferred'));
    return { outcome: result, run };
  }
  const creates = () => stripe.state.creates;
  const transfersTo = acct => stripe.state.transfers.filter(t => t.destination === acct);
  const row = id => sb.db.booking_crew.find(r => r.easer_id === id);
  return { sb, stripe, release, notified, creates, transfersTo, row, b: () => sb.db.bookings[0], ledger: () => sb.db.payout_ledger };
}

// ── 1. The crew rows add up ──────────────────────────────────────────────────
await check('every pro together is the booking due plus each helper; one pro alone is exactly the booking due', async () => {
  const crew = [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)];
  for (const extra of [{}, { easer_bonus_cents: 3000 }, { easer_bonus_cents: 1, easer_reimbursement_cents: 2500, assembler_due: 9106 }]) {
    const b = booking(extra);
    for (const splitBoost of [false, true]) {
      const pros = route.crewProPayouts(b, crew, { splitBoost });
      const sum = pros.reduce((s, p) => s + p.amountCents, 0);
      assert.equal(sum, easerPayoutDueCents(b) + 9000, `sum for ${JSON.stringify(extra)} splitBoost=${splitBoost}`);
      const lead = pros.find(p => p.role === 'lead');
      const helper = pros.find(p => p.role === 'helper');
      assert.equal(lead.amountCents, b.assembler_due + lead.bonusCents + lead.reimbursementCents, 'the lead is paid their own share, boost part and reimbursement');
      assert.equal(helper.amountCents, 9000 + helper.bonusCents, 'the helper is paid their own share and their boost part');
      assert.equal(lead.bonusCents + helper.bonusCents, Number(b.easer_bonus_cents || 0), 'the boost is paid once, in full');
      assert.equal(helper.reimbursementCents, 0, 'an expense is repaid to the pro who had it, the lead');
    }
  }
  const solo = route.crewProPayouts(booking({ easer_bonus_cents: 1200 }), [crewRow(LEAD, 'lead', 9106)], { splitBoost: true });
  assert.equal(solo.length, 1);
  assert.equal(solo[0].amountCents, easerPayoutDueCents(booking({ easer_bonus_cents: 1200 })));
  const split = route.crewProPayouts(booking({ easer_bonus_cents: 3000 }), crew, { splitBoost: true });
  assert.deepEqual(split.map(p => p.bonusCents), [1509, 1491], 'the boost follows the pay: 9106 to 9000');
});

// ── 2. The hourly run pays each pro ──────────────────────────────────────────
await check('the hourly run sends one transfer per pro, records one ledger row each, and tells each pro once', async () => {
  const w = world();
  const { outcome, run } = await w.release();
  assert.equal(outcome, 'released', JSON.stringify(run));
  assert.equal(w.creates().length, 2);
  const [lead, helper] = w.creates();
  assert.equal(lead.key, `crew-payout-${BOOKING}-${LEAD}-ch_base`);
  assert.equal(helper.key, `crew-payout-${BOOKING}-${HELPER}-ch_base`);
  assert.equal(lead.params.amount, 9106);
  assert.equal(lead.params.destination, 'acct_lead0001');
  assert.equal(helper.params.amount, 9000, 'the helper is sent their own share');
  assert.equal(helper.params.destination, 'acct_help0001');
  for (const c of w.creates()) {
    assert.equal(c.params.source_transaction, 'ch_base');
    assert.equal(c.params.transfer_group, `booking_${BOOKING}`);
    assert.equal(c.params.metadata.type, 'crew_payout');
    assert.equal(c.params.metadata.bookingId, BOOKING);
  }
  assert.deepEqual(w.ledger().map(l => [l.assembler_id, l.payout_amount, l.payout_method]).sort(), [[LEAD, 9106, 'stripe_connect'], [HELPER, 9000, 'stripe_connect']].sort());
  assert.equal(w.b().payout_status, 'paid', 'every pro recorded: the booking is paid');
  assert.equal(w.b().stripe_transfer_id, null, 'the one-payee column is never written by the per-pro route');
  assert.equal(w.row(LEAD).stripe_transfer_id, w.transfersTo('acct_lead0001')[0].id);
  assert.equal(w.row(HELPER).transfer_status, 'transferred');
  assert.equal(w.row(HELPER).source_charge_id, 'ch_base');
  assert.ok(w.row(HELPER).paid_at);
  assert.equal(w.b().financial_operation_key, null, 'the lock is released');
  assert.equal(w.notified.length, 2, 'each pro is told once');
  const subjects = Object.fromEntries(w.notified.map(n => [n.recipient_user_id, n.subject]));
  assert.match(subjects[LEAD], /\$91\.06/);
  assert.match(subjects[HELPER], /\$90\.00/);
  assert.ok(!w.notified.some(n => /\$280\.00/.test(n.subject)), 'never the customer total');
  assert.deepEqual(run.released.sort(), ['AAE-ROUTE1/helper', 'AAE-ROUTE1/lead']);
});

await check('the lead never receives the helper\'s share, with a Job Boost split by pay', async () => {
  const w = world({ b: booking({ easer_bonus_cents: 3000 }) });
  assert.equal((await w.release()).outcome, 'released');
  const lead = w.transfersTo('acct_lead0001');
  const helper = w.transfersTo('acct_help0001');
  assert.equal(lead.reduce((s, t) => s + t.amount, 0), 9106 + 1509);
  assert.equal(helper.reduce((s, t) => s + t.amount, 0), 9000 + 1491);
  assert.equal(lead.reduce((s, t) => s + t.amount, 0) + helper.reduce((s, t) => s + t.amount, 0), easerPayoutDueCents(booking({ easer_bonus_cents: 3000 })) + 9000);
  assert.equal(w.ledger().reduce((s, l) => s + l.payout_amount, 0), 9106 + 9000 + 3000);
});

// ── 3. A retry never pays twice ──────────────────────────────────────────────
await check('a second run after every pro is paid sends nothing', async () => {
  const w = world();
  await w.release();
  const before = w.creates().length;
  const again = await w.release();
  assert.notEqual(again.outcome, 'released');
  assert.equal(w.creates().length, before, 'no new transfer request');
  assert.equal(w.notified.length, 2, 'no second notice');
});

await check('one pro\'s Stripe account not ready stops only that pro, and the next run pays only them', async () => {
  const w = world({ helperReady: false });
  const first = await w.release();
  assert.equal(first.outcome, 'partial');
  assert.equal(w.creates().length, 1);
  assert.equal(w.creates()[0].params.destination, 'acct_lead0001');
  assert.equal(w.row(HELPER).transfer_status, 'waiting_connect');
  assert.equal(w.row(HELPER).payout_status, 'owed');
  assert.equal(w.b().payout_status, 'partial');
  assert.deepEqual(first.run.skipped, ['AAE-ROUTE1/helper']);
  assert.equal(route.crewProState({ row: w.row(HELPER), paid: false }, { routeReady: true, connectMode: true }).label, 'Their Stripe account is not ready',
    'the owner is never told it sends automatically');
  // The helper finishes Stripe onboarding.
  Object.assign(w.sb.db.profiles.find(p => p.id === HELPER), { stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true });
  const second = await w.release();
  assert.equal(second.outcome, 'released');
  assert.equal(w.creates().length, 2, 'only the helper is sent');
  assert.equal(w.transfersTo('acct_lead0001').length, 1, 'the lead is never sent twice');
  assert.equal(w.b().payout_status, 'paid');
  assert.equal(w.notified.length, 2);
});

await check('a transfer Stripe made whose answer never came back is adopted, not sent again', async () => {
  let n = 0;
  const w = world({ onCreate: params => (params.destination === 'acct_help0001' && n++ === 0 ? { ambiguousAfterCreate: true } : undefined) });
  const first = await w.release();
  assert.equal(first.outcome, 'failed');
  assert.equal(w.transfersTo('acct_help0001').length, 1, 'Stripe holds the helper transfer');
  assert.equal(w.row(HELPER).payout_status, 'owed', 'not recorded without an answer');
  assert.equal(w.b().financial_operation_key, null, 'the lock is let go; the next run reads Stripe first');
  const createsBefore = w.creates().length;
  const second = await w.release();
  assert.equal(second.outcome, 'released');
  assert.equal(w.creates().length, createsBefore, 'the existing transfer is adopted from the transfer group, no new request');
  assert.equal(w.transfersTo('acct_help0001').length, 1);
  assert.equal(w.row(HELPER).stripe_transfer_id, w.transfersTo('acct_help0001')[0].id);
  assert.equal(w.ledger().length, 2);
});

await check('a transfer whose database record failed is recorded by the next run, never re-sent', async () => {
  const w = world({ recordFailOnce: true });
  const first = await w.release();
  assert.equal(first.outcome, 'failed');
  assert.equal(w.creates().length, 1, 'the run stops at the first pro whose record failed');
  assert.equal(w.ledger().length, 0);
  const second = await w.release();
  assert.equal(second.outcome, 'released');
  assert.equal(w.transfersTo('acct_lead0001').length, 1, 'the lead transfer is adopted');
  assert.equal(w.transfersTo('acct_help0001').length, 1);
  assert.equal(w.ledger().length, 2);
});

await check('a pro the owner already recorded is never sent by the run', async () => {
  const w = world({ crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000, { payout_status: 'paid', transfer_status: 'manual', paid_at: iso(Date.now() - H) })] });
  w.sb.db.bookings[0].payout_status = 'partial';
  w.sb.db.payout_ledger.push({ id: 'l-h', booking_id: BOOKING, assembler_id: HELPER, payout_amount: 9000, payout_method: 'zelle' });
  assert.equal((await w.release()).outcome, 'released');
  assert.equal(w.transfersTo('acct_help0001').length, 0);
  assert.equal(w.transfersTo('acct_lead0001').length, 1);
  assert.equal(w.b().payout_status, 'paid');
});

await check('a one-payee transfer already in the group holds the job instead of paying on top of it', async () => {
  const w = world();
  w.stripe.state.transfers.push({ id: 'tr_single1', amount: 9106, destination: 'acct_lead0001', transfer_group: `booking_${BOOKING}`, source_transaction: 'ch_base', metadata: { bookingId: BOOKING, type: 'assembler_payout' }, reversed: false, created: 1 });
  assert.equal((await w.release()).outcome, 'held');
  assert.equal(w.creates().length, 0);
  assert.ok(w.b().financial_reconciliation_required_at, 'the owner reconciles it');
});

await check('a definitive refusal moves that pro to a new key, the next run checks Stripe first', async () => {
  let n = 0;
  const w = world({ onCreate: params => (params.destination === 'acct_help0001' && n++ === 0 ? { error: { code: 'account_invalid', statusCode: 400 } } : undefined) });
  const first = await w.release();
  assert.equal(first.outcome, 'partial');
  assert.equal(w.row(HELPER).transfer_status, 'refused');
  assert.equal(w.row(HELPER).transfer_revision, 1);
  await w.release();
  const helperKeys = w.creates().filter(c => c.params.destination === 'acct_help0001').map(c => c.key);
  assert.deepEqual(helperKeys, [`crew-payout-${BOOKING}-${HELPER}-ch_base`, `crew-payout-${BOOKING}-${HELPER}-ch_base-r1`]);
  assert.equal(w.transfersTo('acct_help0001').length, 1);
  assert.equal(w.b().payout_status, 'paid');
});

await check('a crew job whose lead has no crew row is held for the owner, never sent', async () => {
  const w = world({ crew: [crewRow(HELPER, 'helper', 9000)] });
  const { outcome, run } = await w.release();
  assert.equal(outcome, 'held');
  assert.equal(w.creates().length, 0);
  assert.equal(w.row(HELPER).transfer_status, 'held');
  assert.equal(w.row(HELPER).transfer_last_error, route.LEAD_ROW_REVIEW_TEXT);
  assert.match(run.held[0], /AAE-ROUTE1 \(The lead has no crew row on this job\./);
  const pros = route.crewProPayouts(booking(), [crewRow(HELPER, 'helper', 9000)], { splitBoost: true });
  for (const p of pros) {
    const state = route.crewProState(p, { routeReady: true, connectMode: true });
    assert.equal(state.ownerMayRecord, true, `${p.role}: the owner can pay`);
    assert.notEqual(state.label, 'Sends automatically');
  }
  const gate = crewPayoutGate({ booking: booking(), crew: [crewRow(HELPER, 'helper', 9000)], easerId: LEAD, method: 'manual', notes: 'ACH 77', hasCurrentCompletionEvidence: true, routeHolds: [{ code: 'crew_payout_route_pending' }], migrationReady: true, routeReady: true });
  assert.equal(gate.ok, true, JSON.stringify(gate));
});

// ── 5. Before migration 151 ──────────────────────────────────────────────────
function standInState({ with151, crew = [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], b = booking() } = {}) {
  return {
    bookings: [b], booking_crew: crew, booking_change_orders: [], payout_ledger: [], booking_evidence: [],
    profiles: [profile(LEAD, 'Lead Pro', 'acct_lead0001'), profile(HELPER, 'Helper Pro', 'acct_help0001')],
    platform_schema_state: with151 ? [{ migration_number: 151, migration_name: 'crew_payout_route' }] : [],
    financial_event_audit: [], contact_blocks: [], email_suppressions: [], cron_log: [],
  };
}
async function runHandler(state, charges = BASE_CHARGE) {
  const stripe = createFakeStripe({ charges });
  stripe.install();
  try {
    const res = captureResponse();
    const { seen } = await withCrewStandIn(state, crewRouteStandInRpcs, () => releaseHandler({ headers: { authorization: 'Bearer crew-route-cron' } }, res));
    return { res, seen, stripe };
  } finally {
    stripe.uninstall();
  }
}

await check('before migration 151 the hold stands, the run says MIGRATION_151_REQUIRED, and nothing is reserved or sent', async () => {
  const { res, seen, stripe } = await runHandler(standInState({ with151: false }));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.released, 0);
  assert.match(res.body.held[0], /AAE-ROUTE1 \(Pay each pro separately\)/);
  assert.deepEqual(res.body.routeRefused, { code: 'MIGRATION_151_REQUIRED', reason: route.MIGRATION_151_REQUIRED.reason, refs: ['AAE-ROUTE1'] });
  assert.equal(seen.rpcs.filter(r => r.name === 'reserve_booking_financial_operation').length, 0);
  assert.equal(stripe.state.creates.length, 0);
  assert.equal(seen.writes.filter(w => ['bookings', 'booking_crew', 'payout_ledger'].includes(w.table)).length, 0);
  assert.match(releaseRunLog({ routeRefused: ['AAE-ROUTE1'] }).note, /per-pro transfers need migration 151 \(MIGRATION_151_REQUIRED\): AAE-ROUTE1/);
});

await check('with migration 151 recorded the hourly run pays the crew job end to end', async () => {
  const { res, seen, stripe } = await runHandler(standInState({ with151: true }));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([...res.body.refs].sort(), ['AAE-ROUTE1/helper', 'AAE-ROUTE1/lead']);
  assert.equal(res.body.routeRefused, undefined);
  assert.deepEqual(stripe.state.creates.map(c => [c.key, c.params.amount, c.params.destination]), [
    [`crew-payout-${BOOKING}-${LEAD}-ch_base`, 9106, 'acct_lead0001'],
    [`crew-payout-${BOOKING}-${HELPER}-ch_base`, 9000, 'acct_help0001'],
  ]);
  assert.equal(seen.rpcs.filter(r => r.name === 'reserve_booking_financial_operation')[0].body.p_operation_key, `payout:crew:${BOOKING}`);
  assert.equal(seen.rpcs.filter(r => r.name === 'record_crew_payout').length, 2);
  assert.equal(seen.notifications.filter(n => n.notification_type === 'easer_payout_transferred').length, 2);
});

await check('before migration 151 the crew is read without the new columns', async () => {
  const sb = createFakeSupabase({ tables: { booking_crew: [crewRow(LEAD, 'lead', 9106)] }, missingColumns: { booking_crew: ['transfer_status'] } });
  const crew = (await loadCrew([BOOKING], { sb, strict: true })).get(BOOKING);
  assert.equal(crew.length, 1);
  assert.equal(sb.log.filter(l => l.table === 'booking_crew' && l.op === 'select').length, 1, 'the second, plain read succeeded');
  // PostgREST's answer for a column its schema cache does not have.
  const selects = [];
  const pgrst = { from: () => ({ select(cols) { selects.push(cols); const q = { in: () => q, is: () => q, then: (ok, bad) => Promise.resolve(selects.length === 1 ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'transfer_status' column of 'booking_crew' in the schema cache" } } : { data: [crewRow(LEAD, 'lead', 9106)], error: null }).then(ok, bad) }; return q; } }) };
  const viaPostgrest = (await loadCrew([BOOKING], { sb: pgrst, strict: true })).get(BOOKING);
  assert.equal(viaPostgrest.length, 1, 'PGRST204 falls back to the plain read');
  assert.match(selects[0], /transfer_status/);
  assert.doesNotMatch(selects[1], /transfer_status/);
  assert.equal(await route.crewPayoutRouteReady(createFakeSupabase({ tables: { platform_schema_state: [] } })), false);
  assert.equal(await route.crewPayoutRouteReady(createFakeSupabase({ tables: { platform_schema_state: [{ migration_number: 151 }] } })), true);
  assert.equal(await route.crewPayoutRouteReady(createFakeSupabase({ failOn: { platform_schema_state: { select: { code: '42P01', message: 'missing' } } } })), null,
    'unreadable is not ready');
  assert.equal(route.perProRouteApplies([{ code: 'payout_route_unchecked' }]), false, 'an unread crew is held, never routed');
});

// ── 6. The one-pro path is unchanged ─────────────────────────────────────────
await check('a one-pro job that fits its own charge is paid exactly as before, with 151 recorded and without', async () => {
  const outcomes = [];
  for (const with151 of [false, true]) {
    const state = standInState({ with151, crew: [] });
    const { res, seen, stripe } = await runHandler(state);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.refs, ['AAE-ROUTE1']);
    assert.equal(stripe.state.creates.length, 1);
    const [c] = stripe.state.creates;
    assert.equal(c.key, `transfer-booking-${BOOKING}`, 'the original key');
    assert.deepEqual(c.params, {
      amount: 9106, currency: 'usd', destination: 'acct_lead0001', transfer_group: `booking_${BOOKING}`,
      source_transaction: 'ch_base',
      metadata: { bookingId: BOOKING, bookingRef: 'AAE-ROUTE1', type: 'assembler_payout', sourceCharge: 'ch_base', reimbursementCents: '0' },
    });
    assert.equal(seen.rpcs.filter(r => r.name === 'reserve_booking_financial_operation')[0].body.p_operation_key, `payout:connect:${BOOKING}`);
    assert.equal(seen.rpcs.filter(r => r.name === 'record_crew_payout').length, 0);
    assert.equal(seen.writes.filter(w => ['booking_crew', 'payout_ledger'].includes(w.table)).length, 0, 'no crew or ledger write');
    assert.equal(state.bookings[0].payout_status, 'transferred');
    assert.equal(state.bookings[0].stripe_transfer_id, stripe.state.transfers[0].id);
    outcomes.push({
      params: c.params, key: c.key,
      reads: seen.rpcs.map(r => r.name).filter(n => n !== 'reserve_notification_send_v1'),
      writes: seen.writes.filter(w => w.table === 'bookings').map(w => Object.keys(w.body || {}).sort().join(',')),
      final: (({ payout_status, stripe_transfer_id, financial_operation_key }) => ({ payout_status, stripe_transfer_id, financial_operation_key }))(state.bookings[0]),
    });
  }
  assert.deepEqual(outcomes[1], outcomes[0], 'migration 151 changes nothing about a one-pro job');
});

// ── 7. The owner's Pay action ────────────────────────────────────────────────
await check('the owner never pays a pro the hourly run will send or already sent', async () => {
  const base = { booking: booking(), easerId: HELPER, method: 'stripe_dashboard', notes: 'tr_owner12345', hasCurrentCompletionEvidence: true, routeHolds: [{ code: 'crew_payout_route_pending', reason: 'Pay each pro separately' }], migrationReady: true };
  const sends = crewPayoutGate({ ...base, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], routeReady: true });
  assert.equal(sends.code, 'SENDS_AUTOMATICALLY');
  assert.match(sends.error, /Nothing was recorded\.$/);
  const sent = crewPayoutGate({ ...base, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000, { stripe_transfer_id: 'tr_cron1234567' })], routeReady: true });
  assert.equal(sent.code, 'ALREADY_SENT');
  const waiting = crewPayoutGate({ ...base, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000, { transfer_status: 'waiting_connect' })], routeReady: true });
  assert.equal(waiting.ok, true, 'a pro the run stopped for can be paid by hand');
  assert.equal(waiting.amountCents, 9000);
  const funds = crewPayoutGate({ ...base, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000, { transfer_status: 'waiting_funds' })], routeReady: true });
  assert.equal(funds.code, 'SENDS_AUTOMATICALLY', 'waiting for Stripe funds still sends by itself');
  const pre151 = crewPayoutGate({ ...base, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], routeReady: false });
  assert.equal(pre151.ok, true, 'before 151 the owner records each pro, as PR-0a built');
});

// ── 8. Migration 151 in PGlite ───────────────────────────────────────────────
const B1 = sqlIds.booking(1);
const insertBooking = (id, extra = '') => `INSERT INTO bookings (id, ref, status, assembler_id, payout_status, payout_mode_snapshot, amount_charged, total_price, tax_amount, assembler_due, damage_review_status ${extra ? ',' + extra.split('|')[0] : ''})
  VALUES ('${id}', 'AAE-SQL', 'completed', '${sqlIds.lead}', 'pending', 'stripe_connect', 28000, 28000, 2134, 9106, 'not_required' ${extra ? ',' + extra.split('|')[1] : ''});`;

await check('migration 151: record_crew_payout pays each pro under the run\'s lock, with their transfer', async () => {
  const db = await crewDb({ with151: true });
  await db.exec(`${insertBooking(B1)}
    INSERT INTO profiles (id, full_name) VALUES ('${sqlIds.lead}', 'Lead'), ('${sqlIds.helper}', 'Helper');
    INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ('${B1}', '${sqlIds.lead}', 'lead', 9106), ('${B1}', '${sqlIds.helper}', 'helper', 9000);
    UPDATE bookings SET easer_bonus_cents = 3000 WHERE id = '${B1}';`);
  const call = (easer, amount, { key = null, method = 'stripe_connect', transfer = 'tr_x', bonus = null } = {}) => db.query(
    'SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [B1, easer, amount, 'note', 'cron_release_payouts', method, bonus, key, transfer, 'ch_base', null]);
  await assert.rejects(call(sqlIds.helper, 10491, { key: null }), /recorded only by the hourly run/);
  await assert.rejects(call(sqlIds.helper, 10491, { key: `payout:crew:${B1}`, bonus: 1491 }), /payout lock on this booking changed/, 'the key must hold the lock');
  await db.exec(`UPDATE bookings SET financial_operation_key = 'payout:crew:${B1}', financial_operation_type = 'payout_connect', financial_operation_started_at = NOW() WHERE id = '${B1}'`);
  await assert.rejects(call(sqlIds.helper, 10491, { key: `payout:crew:${B1}`, bonus: 3001 }), /outside the boost/);
  await assert.rejects(call(sqlIds.helper, 12000, { key: `payout:crew:${B1}`, bonus: 1491 }), /must equal their crew row plus their part/);
  const helper = await call(sqlIds.helper, 10491, { key: `payout:crew:${B1}`, bonus: 1491, transfer: 'tr_helper1' });
  assert.equal(helper.rows[0].out_booking_state, 'partial');
  await assert.rejects(call(sqlIds.helper, 10491, { key: `payout:crew:${B1}`, bonus: 1491, transfer: 'tr_helper2' }), /already recorded/, 'a retry raises, never pays twice');
  const lead = await call(sqlIds.lead, 10615, { key: `payout:crew:${B1}`, bonus: 1509, transfer: 'tr_lead1,tr_lead2' });
  assert.equal(lead.rows[0].out_booking_state, 'paid');
  const { rows } = await db.query(`SELECT easer_id, payout_status, transfer_status, stripe_transfer_id, source_charge_id, paid_at IS NOT NULL AS has_paid_at FROM booking_crew WHERE booking_id = $1 ORDER BY role`, [B1]);
  assert.deepEqual(rows.map(r => [r.payout_status, r.transfer_status, r.stripe_transfer_id, r.source_charge_id, r.has_paid_at]), [
    ['paid', 'transferred', 'tr_helper1', 'ch_base', true],
    ['paid', 'transferred', 'tr_lead1,tr_lead2', 'ch_base', true],
  ]);
  const ledger = await db.query('SELECT SUM(payout_amount)::int AS total, COUNT(*)::int AS n FROM payout_ledger WHERE booking_id = $1', [B1]);
  assert.deepEqual(ledger.rows[0], { total: 9106 + 9000 + 3000, n: 2 });
  await assert.rejects(db.query(`UPDATE booking_crew SET transfer_status = 'sent' WHERE booking_id = $1`, [B1]), /booking_crew_transfer_status_check/);
  // Every status the code writes is one the CHECK allows (the code writes
  // them through CREW_TRANSFER_STATUS, which the drift guard cannot follow).
  for (const status of Object.values(route.CREW_TRANSFER_STATUS)) {
    await db.query('UPDATE booking_crew SET transfer_status = $2 WHERE booking_id = $1', [B1, status]);
  }
});

await check('migration 151: the ledger total can never pass what the job owes', async () => {
  const db = await crewDb({ with151: true });
  await db.exec(`${insertBooking(B1)}
    INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ('${B1}', '${sqlIds.lead}', 'lead', 9106), ('${B1}', '${sqlIds.helper}', 'helper', 9000);
    UPDATE bookings SET easer_bonus_cents = 3000 WHERE id = '${B1}';`);
  // Both pros claim the whole boost: the second is refused.
  await db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6, $7)', [B1, sqlIds.helper, 12000, 'ACH 1', 'owner', 'ach', 3000]);
  await assert.rejects(db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6, $7)', [B1, sqlIds.lead, 12106, 'ACH 2', 'owner', 'ach', 3000]), /more than the job owes/);
  // The six-argument call 150 made still works: without a boost part the lead
  // takes the whole boost, as before 151, and here that is more than is left.
  await assert.rejects(db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6)', [B1, sqlIds.lead, 12106, 'ACH 3', 'owner', 'ach']), /more than the job owes/);
  const old = await db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6, $7)', [B1, sqlIds.lead, 9106, 'ACH 4', 'owner', 'ach', 0]);
  assert.equal(old.rows[0].out_booking_state, 'paid');
  const B2 = sqlIds.booking(2);
  await db.exec(`${insertBooking(B2)} INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ('${B2}', '${sqlIds.lead}', 'lead', 9106), ('${B2}', '${sqlIds.helper}', 'helper', 9000);`);
  const six = await db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6)', [B2, sqlIds.helper, 9000, 'ACH 5', 'owner', 'ach']);
  assert.equal(six.rows[0].out_booking_state, 'partial', 'the six-argument call 150 made still works');
  const { rows } = await db.query(`SELECT transfer_status FROM booking_crew WHERE booking_id = $1 AND role = 'helper'`, [B2]);
  assert.equal(rows[0].transfer_status, 'manual', 'a payment outside Stripe is recorded as manual, never as a transfer');
});

await check('migration 151: only the per-pro key may reserve a partly paid job', async () => {
  const db = await crewDb({ with151: true });
  await db.exec(`${insertBooking(B1)} UPDATE bookings SET payout_status = 'partial', payment_status = 'captured' WHERE id = '${B1}';`);
  const reserve = (key, type = 'payout_connect') => db.query(
    'SELECT * FROM public.reserve_booking_financial_operation($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [B1, key, type, ['completed'], sqlIds.lead, true, null, null, false, null]);
  await assert.rejects(reserve(`payout:connect:${B1}`), /payout state changed/, 'the one-payee key never takes a partial job');
  await assert.rejects(reserve(`payout:crew:${B1}`, 'payout_manual'), /payout state changed/);
  await reserve(`payout:crew:${B1}`);
  const { rows } = await db.query('SELECT financial_operation_key FROM bookings WHERE id = $1', [B1]);
  assert.equal(rows[0].financial_operation_key, `payout:crew:${B1}`);
  await db.exec(`UPDATE bookings SET payout_status = 'pending', financial_operation_key = NULL, financial_operation_type = NULL, financial_operation_started_at = NULL WHERE id = '${B1}'`);
  await reserve(`payout:connect:${B1}`);
});

await check('migration 151: lead rows for settled jobs and oversize one-pro jobs only, never open jobs', async () => {
  const [paid, oversize, fits, open] = [1, 2, 3, 4].map(n => sqlIds.booking(n));
  const db = await crewDb({
    with151: true,
    beforeMigration151: `
      INSERT INTO bookings (id, ref, status, assembler_id, payout_status, payout_mode_snapshot, amount_charged, assembler_due, stripe_transfer_id)
        VALUES ('${paid}', 'P', 'completed', '${sqlIds.lead}', 'transferred', 'stripe_connect', 20000, 9000, 'tr_old');
      INSERT INTO bookings (id, ref, status, assembler_id, payout_status, payout_mode_snapshot, amount_charged, assembler_due)
        VALUES ('${oversize}', 'O', 'completed', '${sqlIds.lead}', 'pending', 'stripe_connect', 5000 + 50000, 34000),
               ('${fits}', 'F', 'completed', '${sqlIds.lead}', 'pending', 'stripe_connect', 38825, 25106),
               ('${open}', 'X', 'confirmed', '${sqlIds.lead}', 'pending', 'stripe_connect', 20000, 9000);
      INSERT INTO booking_change_orders (booking_id, status, stripe_payment_intent_id, captured_amount_cents, captured_at)
        VALUES ('${oversize}', 'captured', 'pi_co1', 50000, NOW()), ('${fits}', 'captured', 'pi_co2', 10825, NOW());`,
  });
  const { rows } = await db.query(`SELECT b.ref, c.payout_status, c.transfer_status, c.stripe_transfer_id FROM booking_crew c JOIN bookings b ON b.id = c.booking_id WHERE c.added_by = 'migration_151' ORDER BY b.ref`);
  assert.deepEqual(rows.map(r => [r.ref, r.payout_status, r.transfer_status, r.stripe_transfer_id]), [
    ['O', 'owed', null, null],
    ['P', 'paid', 'transferred', 'tr_old'],
  ]);
  const state = await db.query('SELECT migration_number FROM platform_schema_state WHERE migration_number = 151');
  assert.equal(state.rows.length, 1);
});

// ── 9. The boost, the ceiling and the lead row (review of PR-0b) ─────────────
const { PAYOUT_ROUTE_HOLD } = await import('../api/booking/_payout-route-hold.js');
const { recordCrewPayout } = await import('../api/owner/_crew-payout.js');
const { default: crewHandler } = await import('../api/owner/crew.js');
const { toEaserEarningDto } = await import('../api/assembler/_earnings.js');
const { readFileSync } = await import('node:fs');
const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const paidRow = (easerId, role, due) => crewRow(easerId, role, due, { payout_status: 'paid', transfer_status: 'manual', paid_at: iso(Date.now() - H) });
const ledgerTotal = w => w.ledger().reduce((s, l) => s + l.payout_amount, 0);

await check('a lead recorded with the whole boost before 151 leaves the helper their share only; the job is paid what it owes', async () => {
  const w = world({ b: booking({ easer_bonus_cents: 3000, payout_status: 'partial' }), crew: [paidRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)] });
  w.sb.db.payout_ledger.push({ id: 'l-l', booking_id: BOOKING, assembler_id: LEAD, payout_amount: 9106 + 3000, payout_method: 'zelle' });
  const { outcome } = await w.release();
  assert.equal(outcome, 'released');
  assert.deepEqual(w.transfersTo('acct_help0001').map(t => t.amount), [9000], 'the boost was already paid to the lead');
  assert.equal(w.transfersTo('acct_lead0001').length, 0);
  assert.equal(w.b().payout_status, 'paid');
  assert.equal(ledgerTotal(w), 9106 + 9000 + 3000);
});

await check('a helper recorded with no boost before 151 leaves the whole boost to the lead; the job is paid what it owes', async () => {
  const w = world({ b: booking({ easer_bonus_cents: 3000, payout_status: 'partial' }), crew: [crewRow(LEAD, 'lead', 9106), paidRow(HELPER, 'helper', 9000)] });
  w.sb.db.payout_ledger.push({ id: 'l-h', booking_id: BOOKING, assembler_id: HELPER, payout_amount: 9000, payout_method: 'zelle' });
  assert.equal((await w.release()).outcome, 'released');
  assert.deepEqual(w.transfersTo('acct_lead0001').map(t => t.amount), [9106 + 3000]);
  assert.equal(w.b().payout_status, 'paid');
  assert.equal(ledgerTotal(w), 9106 + 9000 + 3000, 'the lead is not short the boost they were told of');
  // The same figure the owner's Pay would record.
  const gate = crewPayoutGate({ booking: booking({ easer_bonus_cents: 3000, payout_status: 'partial', payout_mode_snapshot: 'manual' }), crew: [crewRow(LEAD, 'lead', 9106), paidRow(HELPER, 'helper', 9000)], easerId: LEAD, method: 'manual', notes: 'ACH 1', hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.CREW], migrationReady: true, routeReady: true, ledger: [{ assembler_id: HELPER, payout_amount: 9000 }] });
  assert.equal(gate.ok, true, JSON.stringify(gate));
  assert.equal(gate.amountCents, 12106);
  assert.equal(gate.bonusCents, 3000);
});

await check('recorded pay plus pay still owed that passes what the job owes is held before any transfer', async () => {
  const w = world({ b: booking({ easer_bonus_cents: 3000, payout_status: 'partial' }), crew: [crewRow(LEAD, 'lead', 9106), paidRow(HELPER, 'helper', 9000)] });
  w.sb.db.payout_ledger.push({ id: 'l-h', booking_id: BOOKING, assembler_id: HELPER, payout_amount: 15000, payout_method: 'zelle' });
  const { outcome, run } = await w.release();
  assert.equal(outcome, 'held');
  assert.equal(w.creates().length, 0, 'nothing is sent');
  assert.equal(w.row(LEAD).transfer_status, 'held');
  assert.match(w.row(LEAD).transfer_last_error, /is more than the job owes its pros \(\$211\.06\)\. Nothing was sent\./);
  assert.match(run.held[0], /AAE-ROUTE1/);
  assert.equal(w.b().financial_operation_key, null, 'the lock is let go');
  const gate = crewPayoutGate({ booking: booking({ easer_bonus_cents: 3000, payout_status: 'partial', payout_mode_snapshot: 'manual' }), crew: [crewRow(LEAD, 'lead', 9106), paidRow(HELPER, 'helper', 9000)], easerId: LEAD, method: 'manual', notes: 'ACH 1', hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.CREW], migrationReady: true, routeReady: true, ledger: [{ assembler_id: HELPER, payout_amount: 15000 }] });
  assert.equal(gate.code, 'PAYOUT_CEILING');
  assert.match(gate.error, /Nothing was recorded\./);
  // A lead row that disagrees with the booking is never sent either.
  const m = world({ crew: [crewRow(LEAD, 'lead', 9500), crewRow(HELPER, 'helper', 9000)] });
  assert.equal((await m.release()).outcome, 'held');
  assert.equal(m.creates().length, 0);
  assert.match(m.row(HELPER).transfer_last_error, /\$91\.06 on the booking and \$95\.00 on the crew/);
});

await check('a boost set before a helper joined stays with the lead; one set after is split by pay', async () => {
  const before = booking({ easer_bonus_cents: 3000, easer_bonus_added_at: '2026-12-20T00:30:00Z' });
  const after = booking({ easer_bonus_cents: 3000, easer_bonus_added_at: '2026-12-20T02:00:00Z' });
  const crew = [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)];
  assert.deepEqual(route.crewProPayouts(before, crew, { splitBoost: true }).map(p => p.bonusCents), [3000, 0], 'the helper joined at 01:00, after the boost');
  assert.deepEqual(route.crewProPayouts(after, crew, { splitBoost: true }).map(p => p.bonusCents), [1509, 1491]);
  const w = world({ b: before });
  assert.equal((await w.release()).outcome, 'released');
  assert.deepEqual(w.transfersTo('acct_lead0001').map(t => t.amount), [12106], 'the lead is paid the boost they were told of');
  assert.deepEqual(w.transfersTo('acct_help0001').map(t => t.amount), [9000]);
});

await check('a one-pro job paid per pro gets its lead row, so waiting, refusal and the key revision are kept between runs', async () => {
  const co1 = { id: 'co1', booking_id: BOOKING, status: 'captured', stripe_payment_intent_id: 'pi_co1', total_cents: 50000, captured_amount_cents: 50000, refunded_cents: 0, captured_at: '2026-12-21T00:00:00Z', created_at: '2026-12-21T00:00:00Z' };
  let refuseNext = false;
  const w = world({
    b: booking({ amount_charged: 55000, total_price: 55000, assembler_due: 34000 }), crew: [], changeOrders: [co1],
    charges: { pi_base: { id: 'ch_base', amount: 5000 }, pi_co1: { id: 'ch_co1', amount: 50000 } },
    onCreate: () => (refuseNext ? (refuseNext = false, { error: { code: 'account_invalid', statusCode: 400 } }) : undefined),
  });
  const lead = w.sb.db.profiles.find(p => p.id === LEAD);
  Object.assign(lead, { stripe_connect_payouts_enabled: false });
  const first = await w.release();
  assert.equal(first.outcome, 'waiting');
  assert.equal(w.creates().length, 0);
  const row = w.row(LEAD);
  assert.ok(row, 'the lead row was written');
  assert.deepEqual([row.role, row.due_cents, row.payout_status, row.added_by, row.transfer_status], ['lead', 34000, 'owed', 'cron_release_payouts', 'waiting_connect']);
  // The owner can pay them by hand; the panel never says it sends itself.
  const ownerView = route.crewProPayouts(w.b(), w.sb.db.booking_crew, { splitBoost: true, ledger: [] });
  assert.equal(route.crewProState(ownerView[0], { routeReady: true, connectMode: true, connectReady: false }).label, 'Their Stripe account is not ready');
  const gate = crewPayoutGate({ booking: w.b(), crew: w.sb.db.booking_crew, easerId: LEAD, method: 'manual', notes: 'ACH 9', hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.SOURCE_CHARGE], migrationReady: true, routeReady: true, ledger: [], connectReady: false });
  assert.equal(gate.ok, true, JSON.stringify(gate));
  assert.equal(gate.amountCents, 34000);
  // Before the first run marks a row, an account that is not ready still lets the owner pay.
  const noRow = crewPayoutGate({ booking: w.b(), crew: [], easerId: LEAD, method: 'manual', notes: 'ACH 9', hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.SOURCE_CHARGE], migrationReady: true, routeReady: true, ledger: [], connectReady: false });
  assert.equal(noRow.ok, true, JSON.stringify(noRow));
  // Ready, then refused for certain once: the revision is kept on the row.
  Object.assign(lead, { stripe_connect_payouts_enabled: true });
  refuseNext = true;
  assert.equal((await w.release()).outcome, 'waiting');
  assert.equal(w.row(LEAD).transfer_status, 'refused');
  assert.equal(w.row(LEAD).transfer_revision, 1);
  assert.equal((await w.release()).outcome, 'released');
  assert.deepEqual(w.creates().map(c => c.key), [`crew-payout-${BOOKING}-${LEAD}-ch_co1`, `crew-payout-${BOOKING}-${LEAD}-ch_co1-r1`], 'a new key after a refusal, never the refused one again');
  assert.equal(w.b().payout_status, 'paid');
  assert.equal(w.sb.db.booking_crew.length, 1, 'one lead row, never a second');
});

await check('the owner record refuses, never guesses, when migration 151 cannot be read', async () => {
  const base = createFakeSupabase({ tables: { bookings: [booking()], booking_crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], booking_change_orders: [], payout_ledger: [], booking_evidence: [] } });
  const schema = { v: null, select() { return this; }, eq(_c, v) { this.v = v; return this; }, async maybeSingle() { return this.v === 150 ? { data: { migration_number: 150 }, error: null } : { data: null, error: { code: '57014', message: 'timeout' } }; } };
  const sb = new Proxy(base, { get: (t, k) => (k === 'from' ? name => (name === 'platform_schema_state' ? Object.create(schema) : t.from(name)) : t[k]) });
  const out = await recordCrewPayout(sb, { booking: booking(), crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], easerId: HELPER, method: 'manual', notes: 'ACH 4' });
  assert.equal(out.ok, false);
  assert.equal(out.status, 503);
  assert.equal(out.code, 'SCHEMA_STATE_UNAVAILABLE');
  assert.equal(base.log.filter(l => l.rpc === 'record_crew_payout').length, 0, 'nothing recorded under 150 rules');
});

await check('a Stripe transfer id the owner enters is stored only once Stripe confirms it', async () => {
  const run = async (notes, seed = []) => {
    const s = standInState({ with151: true, crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000, { transfer_status: 'refused' })] });
    s.platform_schema_state.push({ migration_number: 150 });
    const stripe = createFakeStripe({ charges: BASE_CHARGE });
    stripe.state.transfers.push(...seed);
    stripe.install();
    try {
      const res = captureResponse();
      await withCrewStandIn(s, crewRouteStandInRpcs, () => crewHandler(ownerRequest({ bookingId: BOOKING, action: 'pay', easerId: HELPER, method: 'stripe_dashboard', notes }), res));
      return { res, s };
    } finally {
      stripe.uninstall();
    }
  };
  const dash = (id, amount, destination = 'acct_help0001') => ({ id, amount, destination, transfer_group: null, source_transaction: null, metadata: {}, reversed: false, amount_reversed: 0, created: 1 });
  const missing = await run('tr_typo12345');
  assert.equal(missing.res.statusCode, 409);
  assert.equal(missing.res.body.code, 'TRANSFER_NOT_FOUND');
  assert.equal(missing.s.payout_ledger.length, 0, 'nothing recorded');
  const wrong = await run('tr_other12345', [dash('tr_other12345', 9000, 'acct_lead0001')]);
  assert.equal(wrong.res.body.code, 'TRANSFER_NOT_THIS_PRO');
  const short = await run('tr_short12345', [dash('tr_short12345', 8000)]);
  assert.equal(short.res.body.code, 'TRANSFER_AMOUNT_MISMATCH');
  const ok = await run('Sent from the dashboard, tr_good12345', [dash('tr_good12345', 9000)]);
  assert.equal(ok.res.statusCode, 200, JSON.stringify(ok.res.body));
  const helperRow = ok.s.booking_crew.find(r => r.easer_id === HELPER);
  assert.deepEqual([helperRow.stripe_transfer_id, helperRow.transfer_status], ['tr_good12345', 'transferred']);
  const plain = await run('Sent from the dashboard on Monday');
  assert.equal(plain.res.statusCode, 200, JSON.stringify(plain.res.body));
  const plainRow = plain.s.booking_crew.find(r => r.easer_id === HELPER);
  assert.deepEqual([plainRow.stripe_transfer_id, plainRow.transfer_status], [null, 'manual'], 'without a confirmed transfer it is a manual record');
  assert.equal(route.crewProState({ row: plainRow, paid: true }, {}).label, 'Recorded as paid');
});

await check('the shortfall and the hourly-run refusal say what happened and what to do', async () => {
  assert.equal(route.shortfallText(5000), 'The card charges on this job hold $50.00 less than the pay owed. Nothing was sent. Pay each pro by hand, then record it here.');
  const sends = crewPayoutGate({ booking: booking(), crew: [crewRow(LEAD, 'lead', 9106), crewRow(HELPER, 'helper', 9000)], easerId: HELPER, method: 'manual', notes: 'ACH 1', hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.CREW], migrationReady: true, routeReady: true, ledger: [], connectReady: true });
  assert.equal(sends.error, "The hourly run sends this pro's pay. Nothing was recorded.");
  assert.doesNotMatch(sends.error, /None\./);
});

await check('pay that has left the platform on a part-paid crew job is sized for recovery; the refund and dispute paths read it', async () => {
  const sb = createFakeSupabase({ tables: { payout_ledger: [{ booking_id: BOOKING, assembler_id: LEAD, payout_amount: 9106 }, { booking_id: 'other', assembler_id: HELPER, payout_amount: 5 }] } });
  assert.deepEqual(await route.easerPayMovedOut(sb, booking({ payout_status: 'partial' })), { moved: true, movedCents: 9106 });
  assert.deepEqual(await route.easerPayMovedOut(sb, booking({ payout_status: 'pending' })), { moved: false, movedCents: 0 });
  assert.deepEqual(await route.easerPayMovedOut(sb, booking({ payout_status: 'transferred', payout_amount: 9106 })), { moved: true, movedCents: 9106 });
  const broken = createFakeSupabase({ failOn: { payout_ledger: { select: { code: '57014', message: 'timeout' } } } });
  assert.deepEqual(await route.easerPayMovedOut(broken, booking({ payout_status: 'partial' })), { moved: true, movedCents: null }, 'unreadable still counts as moved');
  const refund = source('api/booking/refund.js');
  assert.equal((refund.match(/easerPayMovedOut\(sb, booking\)/g) || []).length, 3, 'all three refund clawback paths');
  assert.doesNotMatch(refund, /\['paid', 'transferred'\]\.includes\(booking\.payout_status\)/);
  const webhook = source('api/assembler/stripe-webhook.js');
  assert.match(webhook, /const movedOut = await easerPayMovedOut\(sb, booking\);/);
  assert.match(webhook, /payoutAlreadyReleased: payoutStatusMeansPayMoved\(/);
  assert.match(webhook, /\$\{payoutStatusMeansPayMoved\(hold\.payout_status \|\| disputeBk\.payout_status\) \? 'Funds may already have left the platform/);
});

await check('a per-pro Connect transfer reads as processing to the Easer, never as complete', async () => {
  const row = { bookingId: BOOKING, ref: 'AAE-ROUTE1', paidOut: true, payoutStatus: 'paid', payoutDisposition: 'paid', ledgerPayoutMethod: 'stripe_connect' };
  const dto = toEaserEarningDto(row);
  assert.equal(dto.payout.status_code, 'processing');
  assert.equal(dto.payout.status_label, 'Processing');
  assert.doesNotMatch(dto.payout.status_message, /payout is complete/);
  assert.equal(dto.expected_bank_arrival_at, null, 'no bank day is promised for a transfer nobody tracks yet');
  assert.equal(toEaserEarningDto({ ...row, ledgerPayoutMethod: 'zelle' }).payout.status_code, 'paid', 'a payment the owner made by hand is complete');
});

await check('every transfer in the group is read, and a partly reversed transfer counts only what stayed', async () => {
  const pages = [
    { data: [{ id: 'tr_a', amount: 5000, amount_reversed: 0, reversed: false, metadata: { bookingId: BOOKING, type: 'crew_payout', easerId: LEAD } }], has_more: true },
    { data: [{ id: 'tr_b', amount: 9000, amount_reversed: 4000, reversed: false, metadata: { bookingId: BOOKING, type: 'crew_payout', easerId: HELPER } }], has_more: false },
  ];
  const seen = [];
  const stripe = { transfers: { async list(params) { seen.push(params); return pages[seen.length - 1]; } } };
  const list = await route.listBookingTransfers(stripe, BOOKING);
  assert.deepEqual(list.map(t => [t.id, t.amountCents]), [['tr_a', 5000], ['tr_b', 5000]]);
  assert.equal(seen[1].starting_after, 'tr_a');
});

await check('the owner panels pass each pro\'s Stripe readiness and the ledger to the one split', async () => {
  for (const rel of ['api/booking/list.js', 'api/owner/_finance-ledger.js']) {
    const text = source(rel);
    assert.match(text, /crewProState\(p, \{[^}]*connectReady:/, `${rel}: connectReady`);
    assert.match(text, /splitBoost: routeReady, ledger/, `${rel}: ledger`);
  }
  assert.match(source('api/_easer-pay-in-stripe.js'), /splitBoost: routeReady, ledger: perProLedger/);
  assert.match(source('api/_easer-pay-in-stripe.js'), /'easer_bonus_added_at'/);
  assert.match(source('api/owner/_finance-ledger.js'), /easer_bonus_added_at/);
});

await check('migration 151: the lead row of a one-pro job is written only under the run\'s lock, once, and never beside a helper', async () => {
  const db = await crewDb({ with151: true });
  await db.exec(`${insertBooking(B1)}`);
  const ensure = key => db.query('SELECT * FROM public.ensure_crew_payout_lead_row($1, $2)', [B1, key]);
  await assert.rejects(ensure(`payout:crew:${B1}`), /payout lock on this booking changed/);
  await db.exec(`UPDATE bookings SET financial_operation_key = 'payout:crew:${B1}' WHERE id = '${B1}'`);
  const first = await ensure(`payout:crew:${B1}`);
  assert.deepEqual([first.rows[0].role, first.rows[0].due_cents, first.rows[0].payout_status, first.rows[0].added_by], ['lead', 9106, 'owed', 'cron_release_payouts']);
  const again = await ensure(`payout:crew:${B1}`);
  assert.equal(again.rows[0].id, first.rows[0].id, 'a second call returns the same row');
  const B3 = sqlIds.booking(3);
  await db.exec(`${insertBooking(B3)} UPDATE bookings SET financial_operation_key = 'payout:crew:${B3}' WHERE id = '${B3}';
    INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ('${B3}', '${sqlIds.helper}', 'helper', 9000);`);
  await assert.rejects(db.query('SELECT * FROM public.ensure_crew_payout_lead_row($1, $2)', [B3, `payout:crew:${B3}`]), /This job has a helper/);
  // A Stripe Dashboard record without a transfer id is a manual record.
  const B4 = sqlIds.booking(4);
  await db.exec(`${insertBooking(B4)} INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ('${B4}', '${sqlIds.lead}', 'lead', 9106), ('${B4}', '${sqlIds.helper}', 'helper', 9000);`);
  await db.query('SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6, $7)', [B4, sqlIds.helper, 9000, 'Dashboard', 'owner', 'stripe_dashboard', 0]);
  const { rows } = await db.query(`SELECT transfer_status, stripe_transfer_id FROM booking_crew WHERE booking_id = $1 AND role = 'helper'`, [B4]);
  assert.deepEqual([rows[0].transfer_status, rows[0].stripe_transfer_id], ['manual', null]);
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll crew payout route checks passed.');

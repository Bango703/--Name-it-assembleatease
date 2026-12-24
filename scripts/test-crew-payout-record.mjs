#!/usr/bin/env node
// "Record payout for this pro" (P0 CREW-PAYOUT-RECORD-ACTION).
//
// A crew job is held from both one-payee payout paths. The owner pays each pro
// outside the app and records it here; record_crew_payout (migration 077) had
// no caller until now.
//
// Holds, through the real api/owner/crew.js handler:
//   1. a helper is recorded for their crew row, the lead for what the booking
//      owes them, by the method the owner names (manual or Stripe Dashboard),
//      with the reference in the notes;
//   2. it is idempotent by the ledger key: a second click, or a retry after the
//      RPC raised a duplicate, reports the existing record and pays nothing;
//   3. every manual payout gate still applies (dispute, owner pause, uncaptured
//      funds), and each refusal states its reason;
//   4. the amount is the server's, never the request's;
//   5. the owner panel offers it on a completed crew job, and on a one-pro
//      job held because its pay is larger than its card charge, showing the
//      amount that will be recorded;
//   6. a lead with no crew row can still be paid: record_crew_payout
//      (migration 150) writes the row, and a job completed before helpers
//      were subtracted never pays the lead and the helpers more than the pool;
//   7. nothing is recorded before migration 150, and the owner is told to
//      run it;
//   8. record_crew_payout itself (migration 150, in a local PostgreSQL
//      engine): the reimbursement is stored on the ledger row, platform
//      revenue nets out tax and the Stripe fee, the booking's payout totals
//      are written once every pro is recorded, and it refuses any amount
//      other than the booking's.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withCrewStandIn, ownerRequest, captureResponse, IDS } from './lib/owner-crew-harness.mjs';
import { crewDb, ids as sqlIds, recordCrewPayoutSql, crewRows } from './lib/crew-sql-fixture.mjs';
import { laborPoolCents } from '../api/booking/_crew.js';

const { default: handler } = await import('../api/owner/crew.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

function state(bookingExtra = {}, { ledger = [], lead = {} } = {}) {
  return {
    bookings: [{
      id: IDS.booking, ref: 'AAE-PAYREC', status: 'completed', assembler_id: IDS.lead, assembler_name: 'Lead Pro',
      service: 'Outdoor & Playsets', amount_charged: 28000, total_price: 28000, tax_amount: 2134,
      assembler_due: 9106, easer_bonus_cents: 0, easer_reimbursement_cents: 0,
      payout_status: 'pending', payout_mode_snapshot: 'manual', payment_status: 'captured',
      financial_operation_key: null, financial_reconciliation_required_at: null, stripe_transfer_id: null,
      ...bookingExtra,
    }],
    profiles: [
      { id: IDS.helper, full_name: 'Helper Pro', email: 'helper@example.test' },
      { id: IDS.lead, full_name: 'Lead Pro', email: 'lead@example.test' },
    ],
    booking_crew: [
      { id: 'crew-l', booking_id: IDS.booking, easer_id: IDS.lead, role: 'lead', due_cents: 9106, payout_status: 'owed', removed_at: null, added_at: '2026-12-20T00:00:00Z', ...lead },
      { id: 'crew-h', booking_id: IDS.booking, easer_id: IDS.helper, role: 'helper', due_cents: 9000, payout_status: 'owed', removed_at: null, added_at: '2026-12-20T00:01:00Z' },
    ],
    payout_ledger: ledger,
    booking_evidence: [],
    booking_change_orders: [],
    platform_schema_state: [{ migration_number: 150 }],
  };
}

function recorder(s, { fail = null } = {}) {
  return {
    record_crew_payout: (body) => {
      if (fail) {
        if (fail.thenLedger) s.payout_ledger.push({ booking_id: body.p_booking_id, assembler_id: body.p_easer_id, payout_amount: body.p_amount_cents });
        return new Response(JSON.stringify({ code: fail.code, message: fail.message }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      s.payout_ledger.push({ booking_id: body.p_booking_id, assembler_id: body.p_easer_id, payout_amount: body.p_amount_cents, payout_method: body.p_payout_method, payout_notes: body.p_notes });
      return [{ out_booking_id: body.p_booking_id, out_easer_id: body.p_easer_id, out_payout_amount: body.p_amount_cents, out_booking_state: 'partial' }];
    },
  };
}

async function record(s, body, opts) {
  const res = captureResponse();
  const { seen } = await withCrewStandIn(s, recorder(s, opts), () => handler(ownerRequest({ bookingId: IDS.booking, action: 'record_payout', ...body }), res));
  return { res, seen, rpc: seen.rpcs.filter(r => r.name === 'record_crew_payout') };
}

await check('a helper is recorded for their crew row, by the method named', async () => {
  const s = state();
  const { res, rpc, seen } = await record(s, { easerId: IDS.helper, method: 'manual', notes: 'ACH 555', amountCents: 99999 });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.amountCents, 9000);
  assert.equal(res.body.role, 'helper');
  assert.equal(rpc.length, 1);
  assert.equal(rpc[0].body.p_amount_cents, 9000, 'the amount is the crew row, never the request');
  assert.equal(rpc[0].body.p_payout_method, 'manual');
  assert.equal(rpc[0].body.p_notes, 'ACH 555');
  assert.ok(seen.notifications.some(n => n.recipient_type === 'easer' && n.notification_type === 'easer_payout_recorded'), 'the pro is told');
  assert.equal(seen.notifications.filter(n => n.recipient_type === 'customer').length, 0, 'the customer is not');
});

await check('the lead is recorded for what the booking owes them, Stripe Dashboard transfer id in the notes', async () => {
  const s = state({ payout_mode_snapshot: 'stripe_connect', easer_bonus_cents: 1500 }, { lead: { due_cents: 9106 } });
  const { res, rpc } = await record(s, { easerId: IDS.lead, method: 'stripe_dashboard', notes: 'tr_1Q2w3E' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rpc[0].body.p_amount_cents, 9106 + 1500, 'share plus the job boost');
  assert.equal(rpc[0].body.p_payout_method, 'stripe_dashboard');
});

await check('a second click reports the existing record and pays nothing', async () => {
  const s = state({}, { ledger: [{ booking_id: IDS.booking, assembler_id: IDS.helper, payout_amount: 9000 }] });
  const { res, rpc } = await record(s, { easerId: IDS.helper, method: 'manual', notes: 'ACH 555' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.alreadyRecorded, true);
  assert.equal(rpc.length, 0, 'the RPC is not called again');
});

await check('a retry that lost the race to its own first attempt finds the record', async () => {
  const s = state();
  const { res } = await record(s, { easerId: IDS.helper, method: 'manual', notes: 'ACH 555' }, { fail: { code: '23505', message: 'Payout already recorded for this Easer on this booking.', thenLedger: true } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.alreadyRecorded, true);
});

await check('method and reference are required', async () => {
  const bad = await record(state(), { easerId: IDS.helper, method: 'venmo', notes: 'x123' });
  assert.equal(bad.res.statusCode, 400);
  assert.equal(bad.res.body.code, 'PAYOUT_METHOD_INVALID');
  const noRef = await record(state(), { easerId: IDS.helper, method: 'manual', notes: ' ' });
  assert.equal(noRef.res.body.code, 'PAYOUT_REFERENCE_REQUIRED');
  assert.equal(noRef.rpc.length, 0);
});

await check('the manual payout gates still apply, each with its reason', async () => {
  const dispute = await record(state({ stripe_dispute_id: 'dp_1', stripe_dispute_status: 'needs_response' }), { easerId: IDS.helper, method: 'manual', notes: 'ACH 1' });
  assert.equal(dispute.res.body.code, 'customer_dispute_open');
  assert.ok(dispute.res.body.error.length > 10);
  const paused = await record(state({ payout_paused_at: '2026-12-22T00:00:00Z', payout_pause_reason: 'Checking the work' }), { easerId: IDS.helper, method: 'manual', notes: 'ACH 1' });
  assert.equal(paused.res.body.code, 'owner_payout_paused');
  const uncaptured = await record(state({ payment_status: 'authorized' }), { easerId: IDS.helper, method: 'manual', notes: 'ACH 1' });
  assert.equal(uncaptured.res.body.code, 'customer_payment_uncaptured');
  for (const r of [dispute, paused, uncaptured]) assert.equal(r.rpc.length, 0, 'nothing is recorded');
});

await check('a crew job mid-payment can still pay the next pro', async () => {
  const s = state({ payout_status: 'partial' });
  s.booking_crew[0].payout_status = 'paid';
  const { res } = await record(s, { easerId: IDS.helper, method: 'manual', notes: 'ACH 2' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
});

await check('refusals that protect the money', async () => {
  const solo = state();
  solo.booking_crew = [solo.booking_crew[0]];
  assert.equal((await record(solo, { easerId: IDS.lead, method: 'manual', notes: 'ACH 1' })).res.body.code, 'NOT_A_CREW_JOB');
  assert.equal((await record(state({ status: 'in_progress' }), { easerId: IDS.helper, method: 'manual', notes: 'ACH 1' })).res.body.code, 'NOT_COMPLETED');
  const mismatch = await record(state({}, { lead: { due_cents: 18106 } }), { easerId: IDS.lead, method: 'manual', notes: 'ACH 1' });
  assert.equal(mismatch.res.body.code, 'LEAD_DUE_MISMATCH', 'a lead whose booking and crew pay disagree is not guessed at');
  assert.equal((await record(state(), { easerId: '99999999-9999-4999-8999-999999999999', method: 'manual', notes: 'ACH 1' })).res.body.code, 'NOT_ON_JOB');
});

await check('nothing is recorded before migration 150, and the owner is told to run it', async () => {
  const s = state();
  s.platform_schema_state = [];
  const { res, rpc } = await record(s, { easerId: IDS.helper, method: 'manual', notes: 'ACH 1' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'MIGRATION_150_REQUIRED');
  assert.match(res.body.error, /migration 150\. Run it/);
  assert.equal(rpc.length, 0);
});

// A one-pro Connect job whose approved extra work makes the pay larger than the
// base card charge: 70% of ($280 + $250) = $371.00 against a $303.10 charge.
function oversizeSolo(extra = {}) {
  const s = state({
    payout_mode_snapshot: 'stripe_connect', total_price: 30310, tax_amount: 2310,
    amount_charged: 30310 + 27063, assembler_due: 37100, ...extra,
  });
  s.booking_crew = [];
  s.booking_change_orders = [{ booking_id: IDS.booking, status: 'captured', subtotal_cents: 25000, tax_cents: 2063, total_cents: 27063, captured_amount_cents: 27063 }];
  return s;
}

await check('a one-pro job held because its pay is larger than its charge can be recorded', async () => {
  const s = oversizeSolo({ easer_reimbursement_cents: 1200 });
  const { res, rpc } = await record(s, { easerId: IDS.lead, method: 'stripe_dashboard', notes: 'tr_9Z8y7X' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rpc.length, 1);
  assert.equal(rpc[0].body.p_amount_cents, 37100 + 1200, 'the booking\'s whole payout, reimbursement included');
  assert.equal(rpc[0].body.p_payout_method, 'stripe_dashboard');
});

await check('a one-pro job with no route hold is still paid from Payouts', async () => {
  const s = oversizeSolo();
  s.booking_change_orders = [];
  s.bookings[0].amount_charged = 30310;
  s.bookings[0].assembler_due = 19600;
  const { res, rpc } = await record(s, { easerId: IDS.lead, method: 'stripe_dashboard', notes: 'tr_1' });
  assert.equal(res.body.code, 'NOT_A_CREW_JOB');
  assert.equal(rpc.length, 0);
});

await check('a crew job whose lead has no crew row pays the lead what the booking owes them', async () => {
  const s = state();
  s.booking_crew = [s.booking_crew[1]];
  const { res, rpc } = await record(s, { easerId: IDS.lead, method: 'manual', notes: 'ACH 7' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rpc[0].body.p_amount_cents, 9106, 'assembler_due, which completion wrote as the pool less the helper');
  assert.equal(res.body.shareCapped, false);
});

await check('a job completed before helpers were subtracted never pays more than the pool', async () => {
  const s = state();
  s.booking_crew = [s.booking_crew[1]];
  const pool = laborPoolCents(s.bookings[0]);
  s.bookings[0].assembler_due = pool; // the old completion paid the lead the whole pool
  const { res, rpc } = await record(s, { easerId: IDS.lead, method: 'manual', notes: 'ACH 8' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rpc[0].body.p_amount_cents, pool - 9000, 'the pool less the helper');
  assert.equal(res.body.shareCapped, true);
});

await check('the owner panel offers it, with the amount that will be recorded', async () => {
  const page = readFileSync(new URL('../owner/index.html', import.meta.url), 'utf8');
  assert.match(page, /b\.status === 'completed' && \(hasHelper \|\| oversizeSolo\)/);
  assert.match(page, /crewMoney\(c\.payable_cents\)/, 'the row shows the server\'s payable amount, not the crew row');
  // PR-0b: the panel's per-pro button is Pay; the server takes 'pay' as the same record.
  assert.match(page, /action: 'pay'/);
  assert.match(readFileSync(new URL('../api/owner/crew.js', import.meta.url), 'utf8'), /action === 'record_payout' \|\| action === 'pay'/);
  assert.match(page, /<option value="manual">Manual<\/option><option value="stripe_dashboard">Stripe Dashboard<\/option>/);
  assert.match(page, /Transfer ID or payment reference/);
  const list = readFileSync(new URL('../api/booking/list.js', import.meta.url), 'utf8');
  assert.match(list, /booking\._crew_payable = /);
  // PR-0b: the holds are the same verdict, less the ones the per-pro route takes (migration 151).
  assert.match(list, /const rawHolds = payoutRouteHolds\(/);
  assert.match(list, /booking\._payout_route_holds = effectiveRouteHolds\(booking, rawHolds, \{ routeReady \}\)/);
});

// ── record_crew_payout itself (migration 150) ──────────────────────────────
async function sqlBooking(db, n, extra = {}) {
  const b = {
    id: sqlIds.booking(n), status: 'completed', assembler_id: sqlIds.lead, ref: `AAE-SQL${n}`, service: 'Outdoor & Playsets',
    date: '2026-12-20', amount_charged: 30310, total_price: 30310, refund_amount: 0, tax_amount: 2310, stripe_fee: 909,
    assembler_due: 19600, easer_bonus_cents: 0, easer_reimbursement_cents: 0, payout_status: 'pending', easer_fee_pct_snapshot: 30,
    ...extra,
  };
  const cols = Object.keys(b);
  await db.query(`INSERT INTO bookings (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map(c => b[c]));
  await db.query('INSERT INTO profiles (id, full_name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sqlIds.lead, 'Lead Pro']);
  await db.query('INSERT INTO profiles (id, full_name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sqlIds.helper, 'Helper Pro']);
  return b;
}
const sqlError = async promise => { try { await promise; return null; } catch (e) { return e; } };

await check('SQL: a one-pro lead is written, paid, and the booking totals match the manual payout', async () => {
  const db = await crewDb();
  const b = await sqlBooking(db, 1, { easer_bonus_cents: 1500, easer_reimbursement_cents: 1200 });
  const out = await recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.lead, amountCents: 19600 + 1500 + 1200, method: 'stripe_dashboard', notes: 'tr_1' });
  assert.equal(out.out_booking_state, 'paid');
  const [lead] = await crewRows(db, b.id);
  assert.equal(lead.role, 'lead');
  assert.equal(lead.due_cents, 19600, 'the row is the share, without the boost and reimbursement');
  assert.equal(lead.payout_status, 'paid');
  const { rows: [ledger] } = await db.query('SELECT * FROM payout_ledger WHERE booking_id = $1', [b.id]);
  assert.equal(ledger.reimbursement_cents, 1200, 'the reimbursement is stored, so it is never 1099 pay');
  assert.equal(ledger.payout_method, 'stripe_dashboard');
  // record_booking_payout's formula: net captured - tax - Stripe fee - everything paid to the Easer.
  assert.equal(ledger.platform_revenue, 30310 - 2310 - 909 - (19600 + 1500 + 1200));
  const { rows: [after] } = await db.query('SELECT payout_status, payout_amount, platform_revenue FROM bookings WHERE id = $1', [b.id]);
  assert.equal(after.payout_status, 'paid');
  assert.equal(after.payout_amount, 19600 + 1500 + 1200);
  assert.equal(after.platform_revenue, ledger.platform_revenue);
});

await check('SQL: a crew job is paid one pro at a time, in either order, with one platform revenue', async () => {
  const db = await crewDb();
  const b = await sqlBooking(db, 2, { amount_charged: 28000, total_price: 28000, tax_amount: 2134, stripe_fee: 842, assembler_due: 9106 });
  await db.query(`INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ($1, $2, 'lead', 9106), ($1, $3, 'helper', 9000)`, [b.id, sqlIds.lead, sqlIds.helper]);
  const first = await recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.helper, amountCents: 9000 });
  assert.equal(first.out_booking_state, 'partial');
  let { rows: [mid] } = await db.query('SELECT payout_amount FROM bookings WHERE id = $1', [b.id]);
  assert.equal(mid.payout_amount, null, 'the booking total waits for the last pro');
  const second = await recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.lead, amountCents: 9106 });
  assert.equal(second.out_booking_state, 'paid');
  const { rows } = await db.query('SELECT assembler_id, payout_amount, platform_revenue FROM payout_ledger WHERE booking_id = $1', [b.id]);
  const helperRow = rows.find(r => r.assembler_id === sqlIds.helper);
  const leadRow = rows.find(r => r.assembler_id === sqlIds.lead);
  assert.equal(helperRow.platform_revenue, 0, 'a helper row never claims platform revenue');
  assert.equal(leadRow.platform_revenue, 28000 - 2134 - 842 - (9106 + 9000), 'tax and the Stripe fee are not revenue');
  const { rows: [after] } = await db.query('SELECT payout_amount, platform_revenue FROM bookings WHERE id = $1', [b.id]);
  assert.equal(after.payout_amount, 18106);
  assert.equal(after.platform_revenue, leadRow.platform_revenue);
});

await check('SQL: it refuses any amount other than the booking\'s, a second record, and a held booking', async () => {
  const db = await crewDb();
  const b = await sqlBooking(db, 3, { assembler_due: 9106 });
  await db.query(`INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES ($1, $2, 'helper', 9000)`, [b.id, sqlIds.helper]);
  assert.match(String((await sqlError(recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.helper, amountCents: 9500 })))?.message), /must equal their crew row/);
  assert.match(String((await sqlError(recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.lead, amountCents: 20000 })))?.message), /more than the booking owes them/);
  await recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.helper, amountCents: 9000 });
  const again = await sqlError(recordCrewPayoutSql(db, { bookingId: b.id, easerId: sqlIds.helper, amountCents: 9000 }));
  assert.equal(again?.code, '23505', 'a second record is refused by the ledger key');
  const held = await sqlBooking(db, 4, { financial_operation_key: 'payout:connect:x' });
  assert.equal((await sqlError(recordCrewPayoutSql(db, { bookingId: held.id, easerId: sqlIds.lead, amountCents: 19600 })))?.code, '55P03');
  const sent = await sqlBooking(db, 5, { stripe_transfer_id: 'tr_existing' });
  assert.match(String((await sqlError(recordCrewPayoutSql(db, { bookingId: sent.id, easerId: sqlIds.lead, amountCents: 19600 })))?.message), /Stripe transfer already exists/);
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM payout_ledger WHERE booking_id = ANY($1)', [[held.id, sent.id]]);
  assert.equal(rows[0].n, 0, 'nothing is recorded on a refusal');
});

if (failures.length) {
  console.log(`\n${failures.length} crew payout record check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew payout record tests passed.');

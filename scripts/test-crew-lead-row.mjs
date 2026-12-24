#!/usr/bin/env node
// The lead always has a crew row once a crew forms, and the lead plus the
// helpers never exceed the pool (P0 CREW-LEAD-ROW-AND-COMPLETION-DUE).
//
// A lead row existed only where migration 077 had backfilled one. On every
// later booking the first helper found zero crew rows, the RPC's count check
// accepted one allocation, and the lead was never named: the helper's pay was
// recorded and the lead's was not. The proposal made it worse by counting only
// existing rows, so the first helper was offered the entire pool.
//
// Holds, through the real code (migration 150 in a local PostgreSQL engine and
// the real JS modules):
//   1. the proposal counts the lead when there is no lead row;
//   2. the RPC writes the lead row, from the lead's allocation, which it
//      requires, and reopens an earlier unpaid row rather than duplicating it;
//   3. removing the last helper closes the lead row, so a reassignment is no
//      longer blocked;
//   4. completion pays the lead the pool less the helpers and writes the lead
//      row to match; lead plus helpers is exactly the pool;
//   5. open jobs that already had a helper get a lead row from the migration;
//   6. the migration can be applied twice.
import assert from 'node:assert/strict';
import { crewDb, ids, addCrew, crewRows } from './lib/crew-sql-fixture.mjs';
import { laborPoolCents, proposeEvenSplit, CREW_ROLE } from '../api/booking/_crew.js';
import { computeCompletionSplit, syncLeadCrewDue } from '../api/booking/_completion-split.js';
import { readFileSync } from 'node:fs';

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const booking = {
  id: ids.booking(1), status: 'in_progress', assembler_id: ids.lead,
  total_price: 28000, amount_charged: null, tax_amount: 2134, easer_fee_pct_snapshot: 30,
};
const pool = laborPoolCents(booking);

await check('the proposal counts the lead when the booking has no lead row', async () => {
  const proposal = proposeEvenSplit({ booking, crew: [], addingCount: 1 });
  assert.equal(proposal.headcount, 2, 'lead plus the new helper');
  const lead = proposal.allocations.find(a => a.role === CREW_ROLE.LEAD);
  assert.ok(lead, 'the lead is named');
  assert.equal(lead.easerId, ids.lead);
  assert.equal(proposal.allocations.reduce((s, a) => s + a.dueCents, 0), pool, 'and the pool divides exactly');
  assert.equal(proposal.leadReductionCents, pool - lead.dueCents, 'the lead\'s cut is named');
});

async function freshBooking(db, n = 1, { status = 'in_progress', est = pool } = {}) {
  await db.query('INSERT INTO bookings (id, status, assembler_id, easer_fee_pct_snapshot, easer_estimated_due_snapshot, payout_status) VALUES ($1, $2, $3, 30, $4, NULL)',
    [ids.booking(n), status, ids.lead, est]);
  return ids.booking(n);
}

await check('the RPC writes the lead row from the lead\'s allocation', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  const proposal = proposeEvenSplit({ booking, crew: [], addingCount: 1 });
  const allocations = proposal.allocations.map(a => ({ easer_id: a.easerId || ids.helper, due_cents: a.dueCents }));
  const result = await addCrew(db, { bookingId, easerId: ids.helper, allocations, poolCents: pool });
  assert.equal(result.out_headcount, 2);
  const rows = await crewRows(db, bookingId);
  const lead = rows.find(r => r.role === 'lead');
  const helper = rows.find(r => r.role === 'helper');
  assert.ok(lead, 'a lead row exists');
  assert.equal(lead.easer_id, ids.lead);
  assert.equal(lead.due_cents + helper.due_cents, pool, 'lead plus helper is exactly the pool');
  assert.equal(result.out_total_due, pool);
});

await check('the lead\'s allocation is required', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  await assert.rejects(addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.helper, due_cents: 9000 }], poolCents: pool }),
    /Allocations must include the lead Easer/);
  assert.equal((await crewRows(db, bookingId)).length, 0, 'nothing was written');
});

await check('a second helper keeps one lead row and the pool ceiling', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  await addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.lead, due_cents: 9053 }, { easer_id: ids.helper, due_cents: 9053 }], poolCents: pool });
  await addCrew(db, { bookingId, easerId: ids.helper2, allocations: [{ easer_id: ids.lead, due_cents: 6036 }, { easer_id: ids.helper, due_cents: 6035 }, { easer_id: ids.helper2, due_cents: 6035 }], poolCents: pool });
  const rows = await crewRows(db, bookingId);
  assert.equal(rows.filter(r => r.role === 'lead').length, 1);
  assert.equal(rows.reduce((s, r) => s + r.due_cents, 0), pool);
});

await check('an earlier unpaid row for the lead is reopened, never duplicated', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  await db.query("INSERT INTO booking_crew (booking_id, easer_id, role, due_cents, removed_at, removed_reason) VALUES ($1, $2, 'lead', 18106, NOW(), 'old')", [bookingId, ids.lead]);
  await addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.lead, due_cents: 9053 }, { easer_id: ids.helper, due_cents: 9053 }], poolCents: pool });
  const all = await crewRows(db, bookingId, { includeRemoved: true });
  assert.equal(all.filter(r => r.easer_id === ids.lead).length, 1, 'one row per person per booking');
  const lead = all.find(r => r.easer_id === ids.lead);
  assert.equal(lead.removed_at, null);
  assert.equal(lead.due_cents, 9053);
});

await check('removing the last helper closes the lead row, so the lead can be reassigned', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  await addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.lead, due_cents: 9053 }, { easer_id: ids.helper, due_cents: 9053 }], poolCents: pool });
  await assert.rejects(db.query('UPDATE bookings SET assembler_id = $2 WHERE id = $1', [bookingId, ids.helper2]),
    /Active crew allocations require review/, 'a crew blocks reassignment (trigger 101)');
  await db.query("SELECT * FROM public.remove_booking_crew_member($1, $2, 'not needed')", [bookingId, ids.helper]);
  assert.equal((await crewRows(db, bookingId)).length, 0, 'no active rows remain');
  await db.query('UPDATE bookings SET assembler_id = $2 WHERE id = $1', [bookingId, ids.helper2]);
});

await check('crew changes are refused on a completed job and during a financial operation', async () => {
  const db = await crewDb();
  const bookingId = await freshBooking(db);
  await addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.lead, due_cents: 9053 }, { easer_id: ids.helper, due_cents: 9053 }], poolCents: pool });
  await db.query("UPDATE bookings SET financial_operation_key = 'complete:x' WHERE id = $1", [bookingId]);
  await assert.rejects(addCrew(db, { bookingId, easerId: ids.helper2, allocations: [{ easer_id: ids.lead, due_cents: 6036 }, { easer_id: ids.helper, due_cents: 6035 }, { easer_id: ids.helper2, due_cents: 6035 }], poolCents: pool }),
    /in progress on this booking/);
  await assert.rejects(db.query("SELECT * FROM public.remove_booking_crew_member($1, $2, 'x y z')", [bookingId, ids.helper]), /in progress on this booking/);
  await db.query("UPDATE bookings SET financial_operation_key = NULL, status = 'completed' WHERE id = $1", [bookingId]);
  await assert.rejects(addCrew(db, { bookingId, easerId: ids.helper2, allocations: [{ easer_id: ids.lead, due_cents: 6036 }, { easer_id: ids.helper, due_cents: 6035 }, { easer_id: ids.helper2, due_cents: 6035 }], poolCents: pool }),
    /completed/);
  await assert.rejects(db.query("SELECT * FROM public.remove_booking_crew_member($1, $2, 'x y z')", [bookingId, ids.helper]), /completed/);
});

await check('completion pays the lead the pool less the helpers, and writes the lead row to match', async () => {
  const crew = [
    { easer_id: ids.lead, role: 'lead', due_cents: 9053, payout_status: 'owed', removed_at: null },
    { easer_id: ids.helper, role: 'helper', due_cents: 8000, payout_status: 'owed', removed_at: null },
  ];
  const result = computeCompletionSplit({ booking: { ...booking, amount_charged: 28000 }, amountChargedCents: 28000, feePct: 30, crew });
  assert.equal(result.poolCents, pool);
  assert.equal(result.assemblerDueCents, pool - 8000, 'assembler_due is the lead\'s share');
  assert.equal(result.assemblerDueCents + result.helperDueCents, pool, 'lead plus helpers is exactly the pool');
  const writes = [];
  const sb2 = { from: table => { const filters = []; const q = { update(v) { writes.push({ table, v, filters }); return q; }, eq(c, val) { filters.push([c, val]); return q; }, is(c, val) { filters.push([c, val]); return q; }, then(r) { return r({ error: null }); } }; return q; } };
  const sync = await syncLeadCrewDue(sb2, { booking, result });
  assert.equal(sync.ok, true);
  const w = writes.at(-1);
  assert.equal(w.table, 'booking_crew');
  assert.deepEqual(w.v, { due_cents: pool - 8000 });
  assert.deepEqual(w.filters.find(f => f[0] === 'role'), ['role', 'lead']);
  assert.deepEqual(w.filters.find(f => f[0] === 'payout_status'), ['payout_status', 'owed'], 'a paid row is never rewritten');
  // No helper: nothing is written and the lead is owed the whole pool.
  const solo = computeCompletionSplit({ booking, amountChargedCents: 28000, feePct: 30, crew: [crew[0]] });
  assert.equal(solo.assemblerDueCents, pool);
  assert.equal((await syncLeadCrewDue(sb2, { booking, result: solo })).skipped, true);
});

await check('helpers promised more than the pool leave the lead at zero, never negative', async () => {
  const result = computeCompletionSplit({ booking, amountChargedCents: 28000, feePct: 30, crew: [{ role: 'helper', due_cents: pool + 500, payout_status: 'owed' }] });
  assert.equal(result.assemblerDueCents, 0);
  assert.equal(result.helperOverPoolCents, 500, 'the shortfall is surfaced');
});

await check('open jobs that already had a helper get a lead row from the migration; completed ones are not touched', async () => {
  const seed = `
    INSERT INTO bookings (id, status, assembler_id, easer_fee_pct_snapshot, easer_estimated_due_snapshot) VALUES
      ('${ids.booking(7)}', 'confirmed', '${ids.lead}', 30, 18106),
      ('${ids.booking(8)}', 'completed', '${ids.lead}', 30, 18106);
    INSERT INTO booking_crew (booking_id, easer_id, role, due_cents) VALUES
      ('${ids.booking(7)}', '${ids.helper}', 'helper', 6000),
      ('${ids.booking(8)}', '${ids.helper}', 'helper', 6000);`;
  const db = await crewDb({ beforeMigration: seed });
  const open = await crewRows(db, ids.booking(7));
  const lead = open.find(r => r.role === 'lead');
  assert.ok(lead, 'the open job has a lead row');
  assert.equal(lead.due_cents, 18106 - 6000);
  assert.equal(lead.added_by, 'migration_150');
  assert.equal((await crewRows(db, ids.booking(8))).filter(r => r.role === 'lead').length, 0, 'a completed job is left for review');
});

await check('migration 150 can be applied twice', async () => {
  const db = await crewDb();
  const sql = readFileSync(new URL('../api/migrations/150_crew_pool_ceiling_and_lead_row.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  await db.exec(sql);
  const bookingId = await freshBooking(db);
  await addCrew(db, { bookingId, easerId: ids.helper, allocations: [{ easer_id: ids.lead, due_cents: 9053 }, { easer_id: ids.helper, due_cents: 9053 }], poolCents: pool });
  assert.equal((await crewRows(db, bookingId)).length, 2);
});

if (failures.length) {
  console.log(`\n${failures.length} crew lead-row check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew lead-row tests passed.');

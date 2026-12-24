#!/usr/bin/env node
// Crew pay can never exceed the pool, whatever funds it (P0 CREW-POOL-CEILING).
//
// add_booking_crew_member checked the ceiling only when funded_from was
// 'labor_pool'. A helper recorded as funded by a change order could be given
// any amount, with nothing comparing it to the money the customer approved.
// The handler had the same gap.
//
// Holds:
//   1. migration 150 (local PostgreSQL engine) refuses an over-pool split for
//      every funding source, and accepts exactly the pool;
//   2. the real api/owner/crew.js handler refuses an over-pool split whatever
//      funding the request names, counts approved extra work in the pool, and
//      decides the funding itself: change_order only when the split is larger
//      than the base booking's pool;
//   3. platform margin is still never allowed.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { crewDb, ids, addCrew } from './lib/crew-sql-fixture.mjs';
import { withCrewStandIn, ownerRequest, captureResponse, IDS, readyEaser } from './lib/owner-crew-harness.mjs';

const { CONTRACTOR_AGREEMENT_VERSION } = await import('../api/_assembler-onboarding.js');
const { default: handler } = await import('../api/owner/crew.js');
const { laborPoolCents } = await import('../api/booking/_crew.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const POOL = 18106;

for (const funding of ['labor_pool', 'change_order', 'platform_margin']) {
  await check(`the RPC refuses a split over the pool funded by ${funding}`, async () => {
    const db = await crewDb();
    await db.query("INSERT INTO bookings (id, status, assembler_id, easer_fee_pct_snapshot) VALUES ($1, 'in_progress', $2, 30)", [ids.booking(1), ids.lead]);
    await assert.rejects(addCrew(db, { bookingId: ids.booking(1), easerId: ids.helper, funding, allocations: [{ easer_id: ids.lead, due_cents: POOL }, { easer_id: ids.helper, due_cents: 1 }], poolCents: POOL }),
      /exceed the labor pool/);
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM booking_crew');
    assert.equal(rows[0].n, 0, 'nothing was written');
  });
}

await check('the RPC accepts a split of exactly the pool', async () => {
  const db = await crewDb();
  await db.query("INSERT INTO bookings (id, status, assembler_id, easer_fee_pct_snapshot) VALUES ($1, 'in_progress', $2, 30)", [ids.booking(1), ids.lead]);
  const r = await addCrew(db, { bookingId: ids.booking(1), easerId: ids.helper, funding: 'change_order', allocations: [{ easer_id: ids.lead, due_cents: POOL - 5000 }, { easer_id: ids.helper, due_cents: 5000 }], poolCents: POOL });
  assert.equal(r.out_total_due, POOL);
});

// ── The handler ─────────────────────────────────────────────────────────────
const extra = { id: 'co-1', booking_id: IDS.booking, subtotal_cents: 10000, tax_cents: 825, total_cents: 10825, status: 'authorized', created_at: '2026-12-21T00:00:00Z' };
function state(changeOrders = []) {
  return {
    bookings: [{
      id: IDS.booking, ref: 'AAE-CEILING', status: 'confirmed', assembler_id: IDS.lead, assembler_name: 'Lead Pro',
      assembler_accepted_at: '2026-12-20T00:00:00Z', total_price: 28000, amount_charged: null, tax_amount: 2134,
      easer_fee_pct_snapshot: 30, payout_status: null, financial_operation_key: null, service: 'Outdoor & Playsets',
      date: '2026-12-30', time: '9:00 AM', customer_name: 'Pat Customer', customer_email: 'pat@example.test',
    }],
    profiles: [readyEaser(IDS.helper, { contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION })],
    booking_crew: [],
    booking_change_orders: changeOrders,
  };
}
async function add(s, { funding, lead, helper }) {
  const res = captureResponse();
  const { seen } = await withCrewStandIn(s, {
    add_booking_crew_member: body => [{ out_crew_id: 'c1', out_headcount: 2, out_total_due: body.p_allocations.reduce((t, a) => t + a.due_cents, 0), out_pool_cents: body.p_pool_cents }],
  }, () => handler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, action: 'add', funding, notifyCustomer: false, allocations: [{ easerId: IDS.lead, dueCents: lead }, { easerId: IDS.helper, dueCents: helper }] }), res));
  return { res, rpc: seen.rpcs.find(r => r.name === 'add_booking_crew_member') };
}

const base = laborPoolCents(state().bookings[0]);
const full = laborPoolCents(state([extra]).bookings[0], [extra]);

await check('the pool counts approved extra work at the booking\'s Easer share, and never its tax', async () => {
  assert.equal(base, POOL);
  assert.ok(full > base);
  // 70% of the $100 subtotal, from the split itself: tax never enters.
  assert.equal(full - base, 7000);
});

for (const funding of ['labor_pool', 'change_order']) {
  await check(`the handler refuses a split over the pool when the request says ${funding}`, async () => {
    const { res, rpc } = await add(state([extra]), { funding, lead: full, helper: 1 });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'EXCEEDS_POOL');
    assert.equal(rpc, undefined, 'the RPC is never called');
  });
}

await check('the handler decides the funding from the amounts', async () => {
  const within = await add(state([extra]), { funding: 'change_order', lead: base - 6000, helper: 6000 });
  assert.equal(within.res.statusCode, 200, JSON.stringify(within.res.body));
  assert.equal(within.rpc.body.p_funded_from, 'labor_pool', 'a split inside the base pool is labor_pool, whatever the request said');
  assert.equal(within.rpc.body.p_pool_cents, full, 'the ceiling sent to the RPC includes the extra work');
  const beyond = await add(state([extra]), { funding: 'labor_pool', lead: base - 2000, helper: 9000 });
  assert.equal(beyond.res.statusCode, 200, JSON.stringify(beyond.res.body));
  assert.equal(beyond.rpc.body.p_funded_from, 'change_order', 'pay beyond the base pool is funded by the extra work');
  const noExtra = await add(state(), { funding: 'labor_pool', lead: base - 2000, helper: 9000 });
  assert.equal(noExtra.res.body.code, 'EXCEEDS_POOL', 'without extra work the same split is over the pool');
});

await check('platform margin is never allowed', async () => {
  const { res, rpc } = await add(state([extra]), { funding: 'platform_margin', lead: 1000, helper: 1000 });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'FUNDING_NOT_ALLOWED');
  assert.equal(rpc, undefined);
});

await check('before migration 150 the refusal is stated, not raw', async () => {
  const res = captureResponse();
  await withCrewStandIn(state(), {
    add_booking_crew_member: () => new Response(JSON.stringify({ code: '22000', message: 'Allocations must cover all 0 existing crew member(s) plus the new one; got 2' }), { status: 400, headers: { 'content-type': 'application/json' } }),
  }, () => handler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, action: 'add', notifyCustomer: false, allocations: [{ easerId: IDS.lead, dueCents: 9053 }, { easerId: IDS.helper, dueCents: 9053 }] }), res));
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'MIGRATION_150_REQUIRED');
});

await check('a split is refused while a payment, cancellation or payout holds the booking', async () => {
  const s = state();
  s.bookings[0].financial_operation_key = 'complete:x';
  const { res, rpc } = await add(s, { funding: 'labor_pool', lead: 9053, helper: 9053 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'FINANCIAL_OPERATION_IN_PROGRESS');
  assert.equal(rpc, undefined);
});

await check('a split that leaves out the lead is refused before the RPC', async () => {
  const res = captureResponse();
  const { seen } = await withCrewStandIn(state(), {
    add_booking_crew_member: () => [{ out_crew_id: 'c1', out_headcount: 1 }],
  }, () => handler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, action: 'add', notifyCustomer: false, allocations: [{ easerId: IDS.helper, dueCents: 9000 }] }), res));
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'LEAD_ALLOCATION_REQUIRED');
  assert.equal(seen.rpcs.filter(r => r.name === 'add_booking_crew_member').length, 0, 'a helper with nobody recording the lead is never written');
});

// Removal, refused in the handler too, so a database without migration 150
// cannot change who is paid on a finished job or one whose money is moving.
for (const [label, patch, code] of [
  ['completed', { status: 'completed' }, 'BOOKING_COMPLETED'],
  ['held by a financial operation', { financial_operation_key: 'payout:connect:x' }, 'FINANCIAL_OPERATION_IN_PROGRESS'],
]) {
  await check(`removing a helper from a booking that is ${label} is refused before the RPC`, async () => {
    const s = state();
    Object.assign(s.bookings[0], patch);
    s.booking_crew = [{ id: 'crew-h', booking_id: IDS.booking, easer_id: IDS.helper, role: 'helper', due_cents: 9000, payout_status: 'owed', removed_at: null }];
    const res = captureResponse();
    const { seen } = await withCrewStandIn(s, {
      remove_booking_crew_member: () => [{ out_freed_cents: 9000, out_headcount: 1 }],
    }, () => handler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, action: 'remove', reason: 'Not needed' }), res));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, code);
    assert.ok(res.body.error.length > 10, 'the refusal states its reason');
    assert.equal(seen.rpcs.filter(r => r.name === 'remove_booking_crew_member').length, 0);
  });
}

if (failures.length) {
  console.log(`\n${failures.length} crew funding ceiling check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew funding ceiling tests passed.');

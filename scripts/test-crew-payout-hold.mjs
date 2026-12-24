#!/usr/bin/env node
// Automatic payout holds for crew jobs and for pay larger than its source
// charge (P0 PAYOUT-HOLD-CREW-AND-SOURCE-CHARGE).
//
// Both payout paths pay ONE person, assembler_id. On a job with a helper the
// hourly Connect release would have sent the lead's share and marked the job
// paid with the helper still owed; the manual record would have done the same.
// And a Connect transfer is drawn on the booking's own charge, so pay that
// includes separately charged extra work could be larger than that charge.
//
// Holds, through the real code:
//   1. the rule: crew_payout_route_pending ("Pay each pro separately") on any
//      completed job with an active helper; payout_exceeds_source_charge ("Pay
//      is larger than the charge it would be paid from") on the Connect rail
//      only; an unreadable crew holds rather than guesses; a job with neither
//      is never held;
//   2. the hourly release skips a held job before reserving anything, names it
//      in the run note, and never calls Stripe for it;
//   3. the manual payout record refuses with the hold's code and reason;
//   4. the owner's finance views carry the reason (Article 14), and the
//      Stripe pay planner and Live Ops say the hold, never "Sends
//      automatically", while still keeping the pay in the Stripe floor;
//   5. it is not the owner's Payout Pause;
//   6. every select that feeds the rule carries the columns it reads.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withCrewStandIn, ownerRequest, captureResponse, IDS } from './lib/owner-crew-harness.mjs';

process.env.STRIPE_CONNECT_ENABLED = 'true';
process.env.STRIPE_SECRET_KEY = 'sk_test_harness';
process.env.CRON_SECRET = 'crew-hold-cron';

const { payoutRouteHolds, loadPayoutRouteFacts, PAYOUT_ROUTE_HOLD, sourceChargeCents } = await import('../api/booking/_payout-route-hold.js');
const { deriveManualPayoutReadiness } = await import('../api/owner/_finance-ledger.js');
const { default: releaseHandler } = await import('../api/cron/release-payouts.js');
const { default: payoutHandler } = await import('../api/booking/payout.js');
const { loadEaserPayInStripe, OWED_REASON_LABELS, EASER_PAY_IN_STRIPE_SELECT } = await import('../api/_easer-pay-in-stripe.js');
const { getSupabase } = await import('../api/_supabase.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const completed = (extra = {}) => ({
  id: IDS.booking, ref: 'AAE-HOLD01', status: 'completed', assembler_id: IDS.lead,
  amount_charged: 28000, total_price: 28000, tax_amount: 2134, assembler_due: 9106,
  payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', payment_status: 'captured',
  completed_at: new Date(Date.now() - 5 * 86400000).toISOString(), stripe_payment_intent_id: 'pi_base',
  ...extra,
});
const helperRow = { id: 'crew-h', booking_id: IDS.booking, easer_id: IDS.helper, role: 'helper', due_cents: 9000, payout_status: 'owed', removed_at: null, added_at: '2026-12-20T00:00:00Z' };
const leadRow = { id: 'crew-l', booking_id: IDS.booking, easer_id: IDS.lead, role: 'lead', due_cents: 9106, payout_status: 'owed', removed_at: null, added_at: '2026-12-20T00:00:00Z' };

await check('the rule names each hold with its reason', async () => {
  assert.deepEqual(PAYOUT_ROUTE_HOLD.CREW, { code: 'crew_payout_route_pending', reason: 'Pay each pro separately' });
  assert.deepEqual(PAYOUT_ROUTE_HOLD.SOURCE_CHARGE, { code: 'payout_exceeds_source_charge', reason: 'Pay is larger than the charge it would be paid from' });
  assert.deepEqual(payoutRouteHolds(completed(), { helperCount: 1, changeOrderCapturedCents: 0 }), [PAYOUT_ROUTE_HOLD.CREW]);
  assert.deepEqual(payoutRouteHolds(completed(), { helperCount: 0, changeOrderCapturedCents: 0 }), [], 'one pro, no extra work: never held');
  assert.deepEqual(payoutRouteHolds(completed(), null), [PAYOUT_ROUTE_HOLD.UNCHECKED], 'unread facts hold');
  assert.deepEqual(payoutRouteHolds(completed({ status: 'confirmed' }), { helperCount: 1 }), [], 'only a completed job is held');
});

await check('pay larger than its source charge is held on the Connect rail only', async () => {
  // $50 base charge, $500 of extra work charged separately: the Easer's pay
  // (which includes the extra work) is larger than the $50 charge.
  const b = completed({ amount_charged: 5000 + 50000, assembler_due: 34000 });
  assert.equal(sourceChargeCents(b, 50000), 5000);
  assert.deepEqual(payoutRouteHolds(b, { helperCount: 0, changeOrderCapturedCents: 50000 }), [PAYOUT_ROUTE_HOLD.SOURCE_CHARGE]);
  assert.deepEqual(payoutRouteHolds({ ...b, payout_mode_snapshot: 'manual' }, { helperCount: 0, changeOrderCapturedCents: 50000 }), [],
    'a manual payout is not drawn on a charge');
  assert.deepEqual(payoutRouteHolds(completed({ amount_charged: 38825, assembler_due: 25106 }), { helperCount: 0, changeOrderCapturedCents: 10825 }), [],
    'pay within the source charge is not held');
});

await check('a failed crew read holds every booking it covers', async () => {
  const sb = { from: () => ({ select() { return this; }, in() { return this; }, is() { return this; }, then(r) { return r({ data: null, error: { code: '57014', message: 'timeout' } }); } }) };
  const facts = await loadPayoutRouteFacts(sb, [completed()]);
  assert.equal(facts.get(IDS.booking).unchecked, true);
});

const stripeCalls = [];
const stripeStub = (url) => { stripeCalls.push(url.pathname); return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'stub' } }), { status: 400, headers: { 'content-type': 'application/json' } }); };

await check('the hourly release holds a crew job before reserving anything', async () => {
  const state = { bookings: [completed()], booking_crew: [leadRow, helperRow], booking_change_orders: [] };
  const res = captureResponse();
  const { seen } = await withCrewStandIn(state, {}, () => releaseHandler({ headers: { authorization: 'Bearer crew-hold-cron' } }, res), { external: stripeStub });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.released, 0);
  assert.equal(res.body.held.length, 1);
  assert.match(res.body.held[0], /AAE-HOLD01 \(Pay each pro separately\)/);
  assert.equal(seen.rpcs.filter(r => r.name === 'reserve_booking_financial_operation').length, 0, 'nothing reserved');
  assert.equal(seen.writes.filter(w => w.table === 'bookings').length, 0, 'the booking is not touched');
  const cron = seen.writes.find(w => w.table === 'cron_log');
  assert.match(JSON.stringify(cron?.body || {}), /held for the owner: AAE-HOLD01 \(Pay each pro separately\)/, 'the run note names it');
  assert.ok(!stripeCalls.some(p => /transfers/.test(p)), 'no transfer is attempted');
});

await check('the manual payout record refuses a crew job with the hold\'s reason', async () => {
  const b = completed({ payout_mode_snapshot: 'manual' });
  const state = { bookings: [b], booking_crew: [leadRow, helperRow], booking_change_orders: [], booking_evidence: [] };
  const res = captureResponse();
  await withCrewStandIn(state, {}, () => payoutHandler(ownerRequest({ bookingId: IDS.booking, notes: 'ACH 123', method: 'ach' }), res));
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'crew_payout_route_pending');
  assert.equal(res.body.error, 'Pay each pro separately');
});

await check('the finance views carry the hold and its reason', async () => {
  const r = deriveManualPayoutReadiness(completed({ payout_mode_snapshot: 'manual' }), { owed: 9106, hasCurrentCompletionEvidence: true, routeHolds: [PAYOUT_ROUTE_HOLD.CREW] });
  assert.equal(r.disposition, 'on_hold');
  assert.deepEqual(r.holdCodes, ['crew_payout_route_pending']);
  assert.deepEqual(r.holdReasons, ['Pay each pro separately']);
  const plain = deriveManualPayoutReadiness(completed({ payout_mode_snapshot: 'manual' }), { owed: 9106, hasCurrentCompletionEvidence: true });
  assert.equal(plain.disposition, 'pending', 'without a route hold nothing changes');
  const ledger = readFileSync(new URL('../api/owner/_finance-ledger.js', import.meta.url), 'utf8');
  // PR-0b: the same holds, less the ones the per-pro route takes once 151 is applied.
  assert.match(ledger, /const rawRouteHolds = routeHoldsByBooking\.get\(b\.id\) \|\| \[\]/, 'the ledger rows read the same holds');
  assert.match(ledger, /routeHolds: effectiveRouteHolds\(b, rawRouteHolds, \{ routeReady \}\)/);
});

await check('the Stripe pay planner says the hold, not "Sends automatically", and keeps the pay in the floor', async () => {
  const settled = { stripe_source_charge_id: 'ch_base', stripe_funds_available_at: new Date(Date.now() - 86400000).toISOString(), stripe_transfer_id: null };
  const crewJob = completed({ ...settled, id: IDS.booking, ref: 'AAE-HOLDCREW' });
  const soloJob = completed({ ...settled, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ref: 'AAE-SOLO', assembler_due: 19600 });
  const state = { bookings: [crewJob, soloJob], booking_crew: [leadRow, helperRow], booking_change_orders: [], profiles: [] };
  const { result } = await withCrewStandIn(state, {}, () => loadEaserPayInStripe(getSupabase(), null, { now: Date.now() }));
  assert.equal(result.ok, true, result.error);
  const crew = result.rows.find(r => r.ref === 'AAE-HOLDCREW');
  const solo = result.rows.find(r => r.ref === 'AAE-SOLO');
  assert.equal(crew.reason, 'route_hold');
  assert.equal(crew.routeHoldReason, 'Pay each pro separately');
  assert.equal(solo.reason, 'in_hold_window', 'a one-pro job still sends automatically');
  assert.equal(OWED_REASON_LABELS.in_hold_window, 'Sends automatically');
  // PR-0b: a job paid one pro at a time is one row per pro, so the helper's
  // pay is in the floor too (it was left out before, though it is paid from
  // the same Stripe balance).
  const crewRows = result.rows.filter(r => r.ref === 'AAE-HOLDCREW');
  assert.deepEqual(crewRows.map(r => [r.role, r.dueCents, r.reason]), [['lead', 9106, 'route_hold'], ['helper', 9000, 'route_hold']]);
  assert.equal(result.owedCents, 9106 + 9000 + 19600, 'held pay still counts toward the floor: the owner pays it from the Stripe balance');
  const src = readFileSync(new URL('../api/_easer-pay-in-stripe.js', import.meta.url), 'utf8');
  assert.match(src, /r\.reason === 'route_hold' && r\.routeHoldReason \? r\.routeHoldReason/, 'the owner summary shows the hold in its own words');
});

await check('every select that feeds the rule carries the columns it reads', async () => {
  const norm = t => t.replace(/\r\n/g, '\n');
  const rule = norm(readFileSync(new URL('../api/booking/_payout-route-hold.js', import.meta.url), 'utf8'));
  const read = [...new Set([...rule.matchAll(/\bbooking\??\.([a-z_]+)\b/g)].map(m => m[1]))]
    .concat(['assembler_due', 'easer_bonus_cents', 'easer_reimbursement_cents']); // easerPayoutDueCents
  const release = norm(readFileSync(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8'));
  const releaseSelect = /const PENDING_PAYOUT_SELECT = '([^']+)'/.exec(release)[1];
  const ledger = norm(readFileSync(new URL('../api/owner/_finance-ledger.js', import.meta.url), 'utf8'));
  const ledgerSelect = /from\('bookings'\)\s*\.select\('([^']+)'\)/.exec(ledger)[1];
  for (const [name, select] of [['release-payouts', releaseSelect], ['finance ledger', ledgerSelect], ['Stripe pay planner', EASER_PAY_IN_STRIPE_SELECT]]) {
    const cols = new Set(select.split(',').map(c => c.trim()));
    for (const col of read) assert.ok(cols.has(col), `${name} selects ${col}`);
  }
});

await check('it is never the owner\'s Payout Pause', async () => {
  for (const file of ['api/booking/_payout-route-hold.js', 'api/cron/release-payouts.js']) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src.slice(src.indexOf('loadPayoutRouteHolds')), /payout_paused_at:\s*new Date|setPayoutPause\(/, `${file} never writes a pause`);
  }
});

if (failures.length) {
  console.log(`\n${failures.length} payout hold check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew payout hold tests passed.');

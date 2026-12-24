#!/usr/bin/env node
// A job sold for two pros is never offered to one pro (backlog
// PLAYSET-SIZE-TIERS, 2026-12-24).
//
// A fourteen-hour playset was booked at the one-pro price, offered to single
// Easers, accepted by one, and stranded. The catalog now says how many pros each
// line needs (`crew`); api/booking.js snapshots the largest into
// bookings.required_crew_size (migration 149). This guard runs the real
// dispatchBooking against a small PostgREST stand-in and holds shut:
//
//   1. a booking needing two pros gets no offer, from the automatic round or the
//      owner's Dispatch Now, and is handed to the owner once with
//      CREW_ASSIGNMENT_REQUIRED, "2-person job: assign both pros";
//   2. a one-pro booking dispatches exactly as before;
//   3. before migration 149 (no column) the crew comes from the booking's lines,
//      read twice; if both reads fail, a booking for a service that sells a
//      two-pro line is held for the owner ("Crew size could not be read"),
//      and any other booking dispatches as before;
//   3b. a booking saved before migration 149 is applied retries its insert
//      without required_crew_size on PGRST204 / 42703, and only then;
//   4. approving a quote does not clear the hold, and the owner endpoints pass
//      the code through.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
delete process.env.RESEND_API_KEY;
const { dispatchBooking, CREW_ASSIGNMENT_REQUIRED, CREW_SIZE_UNREADABLE, crewAssignmentMessage } = await import('../api/booking/_dispatch-internal.js');
const { requiredCrewSizeForLines } = await import('../api/_pricing.js');

const TWO_PRO = 'Playset, two pros (manual says 9 hours or more): custom quote';
const ONE_PRO = 'Swing set or playset (manual says 4 to 8 hours)';
const JOB = {
  id: '44444444-4444-4444-8444-444444444444', ref: 'AAE-CREW1', service: 'Outdoor & Playsets', status: 'confirmed',
  payment_status: 'authorized', total_price: 59971, stripe_payment_intent_id: 'pi_test', address: '1 Test St, Austin, TX 78701', service_zip: '78701',
  date: '2027-01-12', time: '8:00 AM - 10:00 AM', assembler_id: null, dispatch_paused: false, needs_manual_dispatch: false,
  dispatch_attempt: 0, dispatch_offered_at: null, dispatch_status: null, required_crew_size: 1,
};

async function runEngine(job, { items = [], itemsError = null } = {}, options) {
  const booking = { ...JOB, ...job };
  for (const [key, value] of Object.entries(job)) if (value === undefined) delete booking[key];
  const seen = { activity: [], tables: [], bookingWrites: [] };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    const table = url.pathname.split('/').pop();
    const method = String(init.method || 'GET').toUpperCase();
    seen.tables.push(`${method} ${table}`);
    if (table === 'booking_items' && method === 'GET') {
      seen.itemReads = (seen.itemReads || 0) + 1;
      const failNow = typeof itemsError === 'function' ? itemsError(seen.itemReads) : itemsError;
      return failNow ? json(failNow, 400) : json(items);
    }
    if (table === 'bookings' && method === 'GET') {
      const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
      return json(single ? booking : [booking]);
    }
    if (table === 'bookings' && method === 'PATCH') {
      const patch = JSON.parse(init.body);
      if (url.searchParams.get('needs_manual_dispatch') === 'not.is.true' && booking.needs_manual_dispatch === true) return json([]);
      Object.assign(booking, patch); seen.bookingWrites.push(patch);
      return json([{ id: booking.id }]);
    }
    if (table === 'activity_logs' && method === 'POST') { seen.activity.push(JSON.parse(init.body)); return json([], 201); }
    return json([]);
  };
  console.log = console.warn = console.error = () => {};
  try { return { result: await dispatchBooking(booking.id, options), booking, seen }; }
  finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
}
const ALLOWED = /No eligible Easers in system/;
const noOffer = (run, label) => {
  assert.equal(run.result.dispatched, 0, `${label}: nothing dispatched`);
  assert.equal(run.seen.tables.includes('POST dispatch_offers'), false, `${label}: no offer is written`);
  assert.equal(run.seen.tables.includes('GET profiles'), false, `${label}: no Easer is looked up`);
};

await check('crew: the catalog says 9 hours or more is two pros, and a cart needs its largest crew', async () => {
  assert.equal(requiredCrewSizeForLines([{ service: 'Outdoor & Playsets', name: TWO_PRO }]), 2);
  assert.equal(requiredCrewSizeForLines([{ service: 'Outdoor & Playsets', name: ONE_PRO }, { service: 'Outdoor & Playsets', name: TWO_PRO }]), 2);
  assert.equal(requiredCrewSizeForLines([{ service: 'Outdoor & Playsets', name: ONE_PRO }]), 1);
  assert.equal(requiredCrewSizeForLines([{ service: 'Furniture Assembly', name: 'Not a catalog item' }]), 1);
  assert.equal(requiredCrewSizeForLines([]), 1);
  assert.equal(crewAssignmentMessage(2), '2-person job: assign both pros');
});

await check('engine: a two-pro booking gets no automatic offer and goes to the owner once', async () => {
  const first = await runEngine({ required_crew_size: 2 });
  noOffer(first, 'automatic');
  assert.equal(first.result.code, CREW_ASSIGNMENT_REQUIRED);
  assert.equal(first.result.code, 'CREW_ASSIGNMENT_REQUIRED');
  assert.equal(first.result.message, '2-person job: assign both pros');
  assert.deepEqual(first.seen.bookingWrites, [{ needs_manual_dispatch: true }], 'flagged for the owner and nothing else changed');
  assert.notEqual(first.booking.dispatch_status, 'manual_required', 'dispatch never ran, so nothing may say it gave up');
  assert.equal(first.seen.activity.filter(a => a.event_type === 'dispatch_crew_required').length, 1, 'the timeline says why');

  const again = await runEngine({ required_crew_size: 2, needs_manual_dispatch: true });
  noOffer(again, 'already flagged');
  assert.deepEqual(again.seen.bookingWrites, [], 'no second write');
  assert.deepEqual(again.seen.activity, [], 'no second entry or alert for the same job');
});

await check('engine: the owner\'s Dispatch Now and Retry are refused the same way', async () => {
  const owner = await runEngine({ required_crew_size: 2 }, {}, { ownerRequested: true });
  noOffer(owner, 'owner');
  assert.equal(owner.result.code, CREW_ASSIGNMENT_REQUIRED);
  assert.equal(owner.result.message, '2-person job: assign both pros');
  const dry = await runEngine({ required_crew_size: 2 }, {}, { dryRun: true, ownerRequested: true });
  noOffer(dry, 'dry run');
  assert.equal(dry.result.code, CREW_ASSIGNMENT_REQUIRED);
  assert.deepEqual(dry.seen.bookingWrites, [], 'a dry run writes nothing');
  assert.deepEqual(dry.seen.activity, []);
});

await check('engine: approving a quote does not clear the hold', async () => {
  // The owner priced the two-pro size as a quote with one crew seat on the
  // offer; the booking was still sold as a two-pro job.
  const quoted = await runEngine({ required_crew_size: 2, selected_quote_offer_id: 'qo_1', quote_offer_crew_size: 1 });
  noOffer(quoted, 'quote approved');
  assert.equal(quoted.result.code, CREW_ASSIGNMENT_REQUIRED);
  const approve = read('api/owner/quote-approve.js');
  assert.match(approve, /dispatchBooking\(/, 'quote approval dispatches through the engine');
  assert.doesNotMatch(approve, /needs_manual_dispatch:\s*false/, 'quote approval never clears the owner hold');
  assert.doesNotMatch(approve, /required_crew_size/, 'quote approval never rewrites the crew the booking was sold as');
});

await check('engine: a one-pro booking dispatches exactly as before', async () => {
  for (const job of [{ required_crew_size: 1 }, { required_crew_size: 1, service: 'Furniture Assembly' }]) {
    const round = await runEngine(job);
    assert.match(round.result.message, ALLOWED);
    assert.deepEqual(round.seen.bookingWrites, []);
    assert.equal(round.seen.tables.includes('GET booking_items'), false, 'a stored crew needs no item read');
  }
});

await check('engine: before migration 149 the crew comes from the booking\'s lines', async () => {
  const missing = { required_crew_size: undefined };
  const twoPro = await runEngine(missing, { items: [{ booking_id: JOB.id, service_category: 'Outdoor & Playsets', item_name: TWO_PRO }] });
  noOffer(twoPro, 'no column, two-pro line');
  assert.equal(twoPro.result.code, CREW_ASSIGNMENT_REQUIRED);
  const onePro = await runEngine(missing, { items: [{ booking_id: JOB.id, service_category: 'Outdoor & Playsets', item_name: ONE_PRO }] });
  assert.match(onePro.result.message, ALLOWED, 'no column, one-pro line: dispatches');
  const readError = { code: 'XX000', message: 'read failed' };
  const once = await runEngine(missing, { items: [{ booking_id: JOB.id, service_category: 'Outdoor & Playsets', item_name: TWO_PRO }], itemsError: (n) => (n === 1 ? readError : null) });
  assert.equal(once.seen.itemReads, 2, 'a failed read is tried again');
  assert.equal(once.result.code, CREW_ASSIGNMENT_REQUIRED, 'the second read decides');
  const failed = await runEngine(missing, { itemsError: readError });
  noOffer(failed, 'no column, unreadable outdoor lines');
  assert.equal(failed.seen.itemReads, 2);
  assert.equal(failed.result.code, CREW_SIZE_UNREADABLE, 'an outdoor booking whose lines cannot be read is never offered to one pro');
  assert.equal(failed.result.message, 'Crew size could not be read: assign by hand');
  assert.deepEqual(failed.booking.needs_manual_dispatch, true, 'and goes to the owner');
  assert.equal(failed.seen.activity.filter(a => a.event_type === 'dispatch_crew_required').length, 1, 'the timeline says why');
  const ordinary = await runEngine({ ...missing, service: 'Furniture Assembly' }, { itemsError: readError });
  assert.match(ordinary.result.message, ALLOWED, 'a failed item read never holds a booking for a service with no two-pro line');
});

await check('booking: before migration 149 the insert is retried without the crew column, and only for that error', async () => {
  const src = read('api/booking.js').replace(/^\uFEFF/, '');
  const start = src.indexOf('  const retryWithoutCrewSize = async () => {');
  const end = src.indexOf('\n  };\n', start);
  assert.ok(start > 0 && end > start, 'api/booking.js has the crew-column retry');
  const retrySrc = src.slice(start, end + 5);
  const fnStart = src.indexOf('function isMissingCrewSizeColumn(error) {');
  const fnSrc = src.slice(fnStart, src.indexOf('\n}\n', fnStart) + 2);
  assert.ok(fnStart > 0, 'api/booking.js recognises the missing column');
  const insertAt = src.indexOf(".insert(activeBookingInsertPayload).select('id').single();");
  assert.ok(insertAt > 0 && insertAt < start, 'the retry follows the first insert');
  assert.equal(src.split('await retryWithoutCrewSize();').length - 1, 2, 'it runs after the first insert and after the other column fallbacks');
  const run = async (firstError) => {
    const inserts = [];
    const sb = { from: () => ({ insert: (payload) => ({ select: () => ({ single: async () => {
      inserts.push(payload);
      return 'required_crew_size' in payload ? { data: null, error: firstError } : { data: { id: 'b-1' }, error: null };
    } }) }) }) };
    const make = new Function('sb', 'state', `${fnSrc}
let { insertErr, savedBooking, activeBookingInsertPayload } = state;
${retrySrc}
return async () => { await retryWithoutCrewSize(); return { insertErr, savedBooking, activeBookingInsertPayload }; };`);
    const payload = { ref: 'AAE-X', required_crew_size: 2 };
    const out = await make(sb, { insertErr: firstError, savedBooking: null, activeBookingInsertPayload: payload })();
    return { out, inserts };
  };
  const pgrst = await run({ code: 'PGRST204', message: "Could not find the 'required_crew_size' column of 'bookings' in the schema cache" });
  assert.equal(pgrst.out.insertErr, null, 'PGRST204: saved on the second insert');
  assert.deepEqual(pgrst.out.savedBooking, { id: 'b-1' });
  assert.deepEqual(pgrst.inserts, [{ ref: 'AAE-X' }], 'the retry drops only required_crew_size');
  const pg = await run({ code: '42703', message: 'column "required_crew_size" of relation "bookings" does not exist' });
  assert.equal(pg.out.insertErr, null, '42703: saved on the second insert');
  const check = { code: '23514', message: 'new row for relation "bookings" violates check constraint "bookings_required_crew_size_check"' };
  const refused = await run(check);
  assert.equal(refused.out.insertErr, check, 'a crew value the database refuses is not silently dropped');
  assert.deepEqual(refused.inserts, [], 'and nothing is inserted again');
  const other = await run({ code: 'PGRST204', message: "Could not find the 'service_city' column of 'bookings' in the schema cache" });
  assert.deepEqual(other.inserts, [], 'another missing column is left to its own fallback');
});

await check('owner endpoints: the refusal code reaches the owner', async () => {
  for (const rel of ['api/booking/dispatch.js', 'api/booking/dispatch-control.js']) {
    assert.match(read(rel), /\.\.\.\(result\.code \? \{ code: result\.code \} : \{\}\)/, `${rel} passes the engine's code through`);
  }
  const engine = read('api/booking/_dispatch-internal.js');
  const hold = engine.indexOf('const crew = await readBookingCrew(sb, booking);');
  assert.ok(hold > 0, 'the engine reads the crew');
  assert.ok(hold < engine.indexOf("from('dispatch_offers')"), 'the crew is checked before any offer is read or written');
  assert.match(read('api/booking.js'), /required_crew_size: pricingWithPromo\.requiredCrewSize \|\| 1/, 'a booking snapshots its crew');
  const control = read('api/booking/dispatch-control.js');
  const retry = control.slice(control.indexOf("if (action === 'retry')"));
  assert.ok(retry.indexOf('crewHoldFor(await readBookingCrew(sb, crewRow || booking))') > 0, 'Retry reads the crew');
  assert.ok(retry.indexOf('crewHoldFor(') < retry.indexOf('needs_manual_dispatch: false'), 'Retry refuses a crew job before it clears the owner hold');
  assert.match(retry, /if \(crewHold\) return res\.status\(409\)\.json\(\{ error: crewHold\.message, code: crewHold\.code \}\);/, 'and says why');
  const owner = read('owner/index.html');
  const control2 = owner.slice(owner.indexOf('window.dispatchControl = async function'), owner.indexOf('async function loadTimeline'));
  assert.match(control2, /else if \(d\.code && !\(Number\(d\.dispatched\) > 0\)\) \{ toast\(d\.message, 'error'\); \}/, 'the owner page shows a refusal as a refusal, never "Retrying dispatch"');
  assert.match(read('api/migrations/149_required_crew_size.sql'), /CHECK \(required_crew_size BETWEEN 1 AND 4\)/);
});

console.log(`Crew size dispatch hold: ${passed} checks passed.`);

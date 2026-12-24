#!/usr/bin/env node
// Owner switches for automatic dispatch, one per service area (owner,
// 2026-12-14: "i feel like i should have a button or something to enable auto
// dispatch rather than waiting on you or letting you do it").
//
// Holds shut:
//   1. With no switch saved, every Texas ZIP dispatches exactly as it did before
//      the switch existed (the listed area: Austin + suburbs, San Antonio 782 +
//      towns, Greater Houston), and the fee zone never follows the switch.
//   2. A switch turns a whole area on or off; Central Texas and San Antonio stay
//      partial, so Laredo never dispatches automatically.
//   3. Switches load with defaults when the table is missing or unreadable, save
//      only known areas and booleans, and are read back before "saved".
//   4. Every server reader passes the loaded switches; none falls back to the
//      defaults by forgetting them.
//   5. The real dispatch engine holds a job not offered yet in an area the OWNER
//      switched off and hands it to the owner once. Everything else dispatches as
//      before: areas off by default, jobs already offered, the owner's buttons.
//   6. The owner endpoint and the Market Demand panel draw the server's switch.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUTOMATIC_DISPATCH_ZIP_PREFIXES, AUTOMATIC_DISPATCH_ZIPS, DEFAULT_AUTOMATIC_DISPATCH_MARKETS,
  SERVICE_MARKETS, getServiceCallZone, isAutomaticDispatchZip, automaticDispatchCoverage,
} from '../api/_source-of-truth.js';
import {
  AREA_AUTOMATIC_DISPATCH_OFF, automaticMarketsFrom, automaticRoundRefusal, describeDispatchAreas,
  loadDispatchAreaSwitches, setDispatchAreaSwitch,
} from '../api/_dispatch-areas.js';
import { createDispatchAreasHandler } from '../api/owner/dispatch-areas.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`PASS  ${name}`); }

// The rule as it stood before the switch (api/_source-of-truth.js @ 2026-12-13).
function listedRule(zip) {
  const z = String(zip || '').trim();
  if (!/^\d{5}$/.test(z)) return false;
  return AUTOMATIC_DISPATCH_ZIP_PREFIXES.includes(z.slice(0, 3)) || AUTOMATIC_DISPATCH_ZIPS.includes(z);
}
const allTexasZips = [];
for (const prefixes of Object.values(SERVICE_MARKETS)) {
  for (const prefix of prefixes) for (let n = 0; n < 100; n++) allTexasZips.push(prefix + String(n).padStart(2, '0'));
}

// ── 1. Defaults are today's behaviour ───────────────────────────────────────
await check('defaults: every Texas ZIP dispatches exactly as before the switch existed', () => {
  assert.deepEqual([...DEFAULT_AUTOMATIC_DISPATCH_MARKETS].sort(), ['central_texas', 'houston', 'san_antonio']);
  let compared = 0;
  for (const zip of allTexasZips) {
    assert.equal(isAutomaticDispatchZip(zip, DEFAULT_AUTOMATIC_DISPATCH_MARKETS), listedRule(zip), `${zip} keeps its pre-switch answer`);
    compared++;
  }
  for (const zip of AUTOMATIC_DISPATCH_ZIPS) assert.equal(isAutomaticDispatchZip(zip, DEFAULT_AUTOMATIC_DISPATCH_MARKETS), true, `${zip} listed suburb`);
  assert.ok(compared >= 5000, `compared ${compared} ZIPs (every ZIP in every service area)`);
});

await check('fee zone: the service-call zone never follows the dispatch switch', () => {
  const expected = { '78701': 'austin_core', '78660': 'near_suburb', '78205': 'near_suburb', '78006': 'near_suburb', '77002': 'houston_metro', '75201': 'texas_statewide', '78040': 'texas_statewide', '76638': 'texas_statewide' };
  for (const [zip, zone] of Object.entries(expected)) assert.equal(getServiceCallZone(zip), zone, `${zip} zone`);
  const source = read('api/_source-of-truth.js');
  const zoneFn = source.slice(source.indexOf('export function getServiceCallZone'), source.indexOf('export function getServiceCallFeeCents'));
  assert.doesNotMatch(zoneFn, /isAutomaticDispatchZip\(/, 'the fee zone reads the fixed list, not the switch');
});

// ── 2. Switch semantics ─────────────────────────────────────────────────────
await check('switch: turning an area on covers every ZIP in it; off covers none', () => {
  const withDallas = [...DEFAULT_AUTOMATIC_DISPATCH_MARKETS, 'dallas_fort_worth'];
  for (const zip of ['75201', '75227', '76102', '75001', '76010']) assert.equal(isAutomaticDispatchZip(zip, withDallas), true, `${zip} on with Dallas-Fort Worth`);
  assert.equal(isAutomaticDispatchZip('75201', DEFAULT_AUTOMATIC_DISPATCH_MARKETS), false, 'Dallas off by default');
  const noHouston = DEFAULT_AUTOMATIC_DISPATCH_MARKETS.filter(m => m !== 'houston');
  for (const zip of ['77002', '77494', '77573']) assert.equal(isAutomaticDispatchZip(zip, noHouston), false, `${zip} off with Houston off`);
  assert.equal(isAutomaticDispatchZip('78701', noHouston), true, 'Austin unaffected by the Houston switch');
  assert.equal(isAutomaticDispatchZip('78701', []), false, 'every area off: nothing dispatches on its own');
  assert.equal(isAutomaticDispatchZip('78701', undefined), true, 'no list given: the defaults');
  assert.equal(isAutomaticDispatchZip('abcde', withDallas), false);
  assert.equal(isAutomaticDispatchZip('90210', Object.keys(SERVICE_MARKETS)), false, 'outside Texas never');
});

await check('switch: Central Texas and San Antonio stay partial, so Laredo and Fredericksburg never dispatch on their own', () => {
  const all = Object.keys(SERVICE_MARKETS);
  for (const zip of ['78040', '78041', '78624', '78621']) assert.equal(isAutomaticDispatchZip(zip, all), false, `${zip} outside the partial area`);
  assert.equal(automaticDispatchCoverage('central_texas').whole, false);
  assert.equal(automaticDispatchCoverage('san_antonio').whole, false);
  assert.equal(automaticDispatchCoverage('houston').whole, true);
  assert.equal(automaticDispatchCoverage('dallas_fort_worth').whole, true);
});

// ── 3. Loading and saving ───────────────────────────────────────────────────
function fakeDb({ rows = [], readError = null, writeError = null, afterWrite = null } = {}) {
  const writes = [];
  const db = {
    writes,
    rows,
    from(table) {
      assert.equal(table, 'dispatch_area_switches');
      return {
        select: async () => (readError ? { data: null, error: readError } : { data: db.rows.slice(), error: null }),
        upsert: async (row, opts) => {
          writes.push({ row, opts });
          if (writeError) return { error: writeError };
          db.rows = db.rows.filter(r => r.market !== row.market).concat(afterWrite ? afterWrite(row) : row);
          return { error: null };
        },
      };
    },
  };
  return db;
}
const quiet = { warn() {} };

await check('load: saved switches override the defaults; unknown areas and non-booleans are ignored', async () => {
  const markets = automaticMarketsFrom([
    { market: 'houston', automatic_dispatch: false },
    { market: 'dallas_fort_worth', automatic_dispatch: true },
    { market: 'atlantis', automatic_dispatch: true },
    { market: 'lubbock', automatic_dispatch: 'yes' },
  ]);
  assert.deepEqual([...markets].sort(), ['central_texas', 'dallas_fort_worth', 'san_antonio']);
  const state = await loadDispatchAreaSwitches(fakeDb({ rows: [{ market: 'houston', automatic_dispatch: false, changed_at: '2026-12-14T20:00:00Z', changed_by: 'owner' }] }), { logger: quiet });
  assert.equal(state.saved, true);
  assert.equal(state.markets.includes('houston'), false);
  const houston = describeDispatchAreas(state).find(a => a.market === 'houston');
  assert.deepEqual({ automatic: houston.automatic, setBy: houston.setBy, changedAt: houston.changedAt }, { automatic: false, setBy: 'owner', changedAt: '2026-12-14T20:00:00Z' });
  assert.equal(describeDispatchAreas(state).find(a => a.market === 'central_texas').setBy, 'default');
  assert.equal(describeDispatchAreas(state).length, Object.keys(SERVICE_MARKETS).length, 'one row per area');
});

await check('load: a missing or unreadable table gives the defaults, never a wider or empty area', async () => {
  const missing = await loadDispatchAreaSwitches(fakeDb({ readError: { code: 'PGRST205', message: "Could not find the table 'public.dispatch_area_switches'" } }), { logger: quiet });
  assert.deepEqual([...missing.markets], [...DEFAULT_AUTOMATIC_DISPATCH_MARKETS]);
  assert.equal(missing.tableMissing, true);
  assert.equal(missing.saved, false);
  const broken = await loadDispatchAreaSwitches(fakeDb({ readError: { code: '57014', message: 'canceling statement due to statement timeout' } }), { logger: quiet });
  assert.deepEqual([...broken.markets], [...DEFAULT_AUTOMATIC_DISPATCH_MARKETS]);
  assert.equal(broken.tableMissing, false);
  const thrown = await loadDispatchAreaSwitches({ from() { throw new Error('network down'); } }, { logger: quiet });
  assert.deepEqual([...thrown.markets], [...DEFAULT_AUTOMATIC_DISPATCH_MARKETS]);
});

await check('save: only a known area and a true/false value are written, then read back before "saved"', async () => {
  const db = fakeDb();
  assert.equal((await setDispatchAreaSwitch(db, { market: 'atlantis', automatic: true })).status, 400);
  assert.equal((await setDispatchAreaSwitch(db, { market: 'houston', automatic: 'on' })).status, 400);
  assert.equal(db.writes.length, 0, 'nothing written for a refused request');
  const ok = await setDispatchAreaSwitch(db, { market: ' Dallas_Fort_Worth ', automatic: true, now: () => new Date('2026-12-14T21:00:00Z') });
  assert.equal(ok.ok, true);
  assert.deepEqual(db.writes[0].row, { market: 'dallas_fort_worth', automatic_dispatch: true, changed_at: '2026-12-14T21:00:00.000Z', changed_by: 'owner' });
  assert.deepEqual(db.writes[0].opts, { onConflict: 'market' });
  assert.equal(ok.state.markets.includes('dallas_fort_worth'), true);
  const missing = await setDispatchAreaSwitch(fakeDb({ writeError: { code: '42P01', message: 'relation "dispatch_area_switches" does not exist' } }), { market: 'houston', automatic: false });
  assert.equal(missing.status, 503);
  assert.match(missing.error, /migration 137/);
  const disagree = await setDispatchAreaSwitch(fakeDb({ afterWrite: row => ({ ...row, automatic_dispatch: !row.automatic_dispatch }) }), { market: 'houston', automatic: false });
  assert.equal(disagree.ok, false, 'a read-back that disagrees is never reported as saved');
});

// ── 4. Every reader passes the switches ─────────────────────────────────────
function serverFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== 'migrations') out.push(...serverFiles(full)); }
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}
function callArgs(source, fn) {
  const calls = [];
  let i = source.indexOf(fn + '(');
  while (i !== -1) {
    const before = source.slice(Math.max(0, i - 16), i);
    let depth = 0; let j = i + fn.length; let top = 0;
    for (; j < source.length; j++) {
      const c = source[j];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) break; }
      else if (c === ',' && depth === 1) top++;
    }
    if (!/function\s*$/.test(before)) calls.push({ text: source.slice(i, j + 1), args: top + 1 });
    i = source.indexOf(fn + '(', j);
  }
  return calls;
}

await check('readers: every server call of isAutomaticDispatchZip passes the loaded switches', () => {
  const apiDir = new URL('api/', root);
  let counted = 0;
  for (const file of serverFiles(apiDir.pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    if (/_source-of-truth\.js$/.test(file)) continue;
    const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/^\s*\/\/.*$/gm, '');
    for (const call of callArgs(source, 'isAutomaticDispatchZip')) {
      counted++;
      assert.equal(call.args, 2, `${file}: ${call.text} must pass the area switches`);
    }
  }
  assert.ok(counted >= 12, `found ${counted} calls`);
  const webhook = read('api/assembler/stripe-webhook.js');
  assert.doesNotMatch(webhook, /call_zone === 'texas_statewide'\s*\|\|/, 'the fee zone no longer forces owner assignment');
});

// ── 5. The dispatch engine ──────────────────────────────────────────────────
// Runs the real dispatchBooking against a small PostgREST stand-in. No Easers
// exist in it, so a round that is allowed to run stops at "No eligible Easers in
// system": reaching that message proves the area switch let it through.
process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
delete process.env.RESEND_API_KEY;
const { dispatchBooking } = await import('../api/booking/_dispatch-internal.js');

const JOB = {
  id: '33333333-3333-4333-8333-333333333333', ref: 'AAE-SWITCH1', service: 'Furniture Assembly', status: 'confirmed',
  payment_status: 'authorized', total_price: 21650, stripe_payment_intent_id: 'pi_test', address: '1 Test St, Houston, TX 77018', service_zip: '77018',
  date: '2027-01-12', time: '9:00 AM - 11:00 AM', assembler_id: null, dispatch_paused: false, needs_manual_dispatch: false,
  dispatch_attempt: 0, dispatch_offered_at: null, dispatch_status: null,
};
async function runEngine(job, { switches = [], switchError = null } = {}, options) {
  const booking = { ...JOB, ...job };
  const seen = { activity: [], tables: [], bookingWrites: [] };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    const table = url.pathname.split('/').pop();
    const method = String(init.method || 'GET').toUpperCase();
    seen.tables.push(`${method} ${table}`);
    if (table === 'dispatch_area_switches') return switchError ? json(switchError, 404) : json(switches);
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
const HOUSTON_OFF = [{ market: 'houston', automatic_dispatch: false }];
const DALLAS = { service_zip: '75201', address: '1 Test St, Dallas, TX 75201' };

await check('engine: a job not offered yet in an area the owner switched off is held and handed over once', async () => {
  const first = await runEngine({}, { switches: HOUSTON_OFF });
  assert.equal(first.result.dispatched, 0);
  assert.equal(first.result.code, AREA_AUTOMATIC_DISPATCH_OFF);
  assert.equal(first.result.message, "You turned automatic dispatch off in this job's area (Houston area). Assign an Easer, or press Retry Dispatch on the booking to offer it anyway.");
  assert.deepEqual(first.seen.bookingWrites, [{ needs_manual_dispatch: true }], 'flagged for the owner and nothing else changed');
  assert.notEqual(first.booking.dispatch_status, 'manual_required', 'dispatch never ran, so nothing may say it gave up');
  assert.equal(first.seen.activity.filter(a => a.event_type === 'dispatch_area_off').length, 1, 'the timeline says why');
  assert.equal(first.seen.tables.includes('GET profiles'), false, 'no Easer is looked up');

  const again = await runEngine({ needs_manual_dispatch: true }, { switches: HOUSTON_OFF });
  assert.match(again.result.message, /Flagged for manual dispatch/);
  assert.deepEqual(again.seen.bookingWrites, []);
  assert.deepEqual(again.seen.activity, [], 'no second entry or alert for the same job');
});

await check('engine: later rounds of a job already offered always run, in every area and every switch state', async () => {
  const offered = { dispatch_offered_at: '2026-12-15T16:00:00Z', dispatch_attempt: 1, dispatch_status: 'offered' };
  // The regression this holds shut (2026-12-15, caught before merge): the owner
  // presses Dispatch on a Dallas job; expire-offers and decline-dispatch then run
  // rounds 2 and 3 without an owner flag, and those must not be refused.
  for (const [label, job, config] of [
    ['Dallas, off by default, no switch saved', { ...DALLAS, ...offered }, {}],
    ['Dallas, switched off by the owner', { ...DALLAS, ...offered }, { switches: [{ market: 'dallas_fort_worth', automatic_dispatch: false }] }],
    ['Houston, switched off after the first offers', offered, { switches: HOUSTON_OFF }],
    ['switch table not created yet', { ...DALLAS, ...offered }, { switchError: { code: 'PGRST205', message: "Could not find the table 'public.dispatch_area_switches'" } }],
  ]) {
    const round = await runEngine(job, config);
    assert.match(round.result.message, ALLOWED, label);
    assert.deepEqual(round.seen.bookingWrites, [], `${label}: not handed back`);
  }
});

await check('engine: with no switch saved it refuses nothing it did not refuse before', async () => {
  const missing = { switchError: { code: 'PGRST205', message: "Could not find the table 'public.dispatch_area_switches'" } };
  for (const job of [{}, DALLAS, { service_zip: '78040', address: 'Laredo, TX 78040' }, { service_zip: '76701', address: 'Waco, TX 76701' }, { service_zip: null, address: 'no zip' }]) {
    for (const config of [{}, missing]) {
      const round = await runEngine(job, config);
      assert.match(round.result.message, ALLOWED, `${job.service_zip}: allowed`);
      assert.deepEqual(round.seen.bookingWrites, []);
    }
  }
  const otherArea = await runEngine({}, { switches: [{ market: 'dallas_fort_worth', automatic_dispatch: false }] });
  assert.match(otherArea.result.message, ALLOWED, 'another area being off does not touch Houston');
  const on = await runEngine(DALLAS, { switches: [{ market: 'dallas_fort_worth', automatic_dispatch: true }] });
  assert.match(on.result.message, ALLOWED);
});

await check('engine: the owner\'s own buttons dispatch in a switched-off area; a dry run never writes', async () => {
  const owner = await runEngine({}, { switches: HOUSTON_OFF }, { ownerRequested: true });
  assert.match(owner.result.message, ALLOWED);
  const dry = await runEngine({}, { switches: HOUSTON_OFF }, { dryRun: true });
  assert.equal(dry.result.code, AREA_AUTOMATIC_DISPATCH_OFF);
  assert.deepEqual(dry.seen.bookingWrites, []);
  assert.deepEqual(dry.seen.activity, []);

  // An Easer dropping the job clears dispatch_offered_at, so in a switched-off
  // area it comes back to the owner instead of going out again.
  assert.match(read('api/booking/drop-job.js'), /dispatch_offered_at:\s+null/);
  assert.equal(automaticRoundRefusal({ zip: '77018', offeredAt: null, rows: HOUSTON_OFF }).code, AREA_AUTOMATIC_DISPATCH_OFF);
  assert.equal(automaticRoundRefusal({ zip: '77018', offeredAt: '2026-12-15T16:00:00Z', rows: HOUSTON_OFF }), null);

  assert.match(read('api/booking/dispatch.js'), /dispatchBooking\(bookingId, \{ ownerRequested: true \}\)/, 'owner Dispatch overrides');
  const control = read('api/booking/dispatch-control.js');
  assert.match(control, /dispatchBooking\(bookingId, \{ dryRun: true, ownerRequested: true \}\)/, 'owner Preview overrides');
  assert.match(control, /dispatchBooking\(bookingId, \{ ownerRequested: true \}\)/, 'owner Retry overrides');
  const ownerRequestedCallers = [];
  for (const file of serverFiles(new URL('api/', root).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    if (/ownerRequested: true/.test(readFileSync(file, 'utf8'))) ownerRequestedCallers.push(file.replace(/\\/g, '/').replace(/^.*\/api\//, 'api/'));
  }
  assert.deepEqual(ownerRequestedCallers.sort(), ['api/booking/dispatch-control.js', 'api/booking/dispatch.js'], 'no automatic path claims to be the owner');
});

// ── 5b. A dropped job keeps the owner's hold (owner, 2026-12-23) ───────────
// The real drop-job handler. A job the owner was holding goes back to the
// owner, not out to other Easers: the owner's own pause on it, an area where
// automatic dispatch is off (by default or switched off), or an open size
// report. A job in an automatic area with nothing held goes out again, as
// before, and so does one the owner assigned: every assignment sets
// dispatch_paused, which on its own is not the owner holding the job.
const { default: dropJob } = await import('../api/booking/drop-job.js');
async function runDrop(job, { switches = [], openReport = null, timeline = [] } = {}) {
  const booking = {
    ...JOB, assembler_id: 'dropper', assembler_name: 'Drew Dropper', assembler_accepted_at: new Date(Date.now() - 3 * 86400000).toISOString(),
    date: '2027-03-12', time: '9:00 AM', source: 'online', financial_operation_key: null, ...job,
  };
  const seen = { bookingWrites: [], tables: [] };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    if (url.pathname.endsWith('/auth/v1/user')) return json({ id: 'dropper', aud: 'authenticated', role: 'authenticated' });
    const table = url.pathname.split('/').pop();
    const method = String(init.method || 'GET').toUpperCase();
    const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
    seen.tables.push(`${method} ${table}`);
    if (table === 'dispatch_area_switches') return json(switches);
    if (table === 'activity_logs' && method === 'POST') return json(single ? { id: 'log-1' } : [{ id: 'log-1' }], 201);
    if (table === 'activity_logs' && method === 'GET') {
      // The newest of the events asked for, as PostgREST would answer.
      const wanted = String(url.searchParams.get('event_type') || '').replace(/^in\.\(|\)$/g, '').split(',').map(s => s.replace(/"/g, ''));
      return json(timeline.filter(e => wanted.includes(e.event_type)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 1));
    }
    if (table === 'easer_scope_reports') return json(openReport ? [openReport] : []);
    if (table === 'profiles' && method === 'GET') {
      if (url.searchParams.get('select')?.includes('contractor_agreement_version')) return json([]);
      const me = { id: 'dropper', role: 'assembler', full_name: 'Drew Dropper', is_owner: false };
      return json(single ? me : [me]);
    }
    if (table === 'bookings' && method === 'GET') return json(single ? booking : [booking]);
    if (table === 'bookings' && method === 'PATCH') {
      const patch = JSON.parse(init.body); seen.bookingWrites.push(patch);
      if (patch.assembler_id === null) Object.assign(booking, patch);
      return json([{ id: booking.id }]);
    }
    return json(single ? null : []);
  };
  console.log = console.warn = console.error = () => {};
  const res = { status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; }, setHeader() {} };
  try {
    await dropJob({ method: 'POST', headers: { authorization: 'Bearer easer-jwt' }, body: { bookingId: booking.id, reason: 'Vehicle issue' } }, res);
  } finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
  const release = seen.bookingWrites.find(p => p.assembler_id === null) || {};
  return { res, release, redispatched: seen.tables.filter(t => t === 'GET bookings').length > 1, seen };
}

await check('drop: a Houston job with nothing held is offered again, exactly as before', async () => {
  const { res, release, redispatched } = await runDrop({});
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(release.needs_manual_dispatch, false);
  assert.equal(release.dispatch_paused, false);
  assert.equal(redispatched, true, 'dispatch ran for the other Easers');
});

for (const [label, job, config] of [
  ['Dallas, automatic dispatch off by default', DALLAS, {}],
  ['Dallas, switched off by the owner', DALLAS, { switches: [{ market: 'dallas_fort_worth', automatic_dispatch: false }] }],
  ['Houston, switched off by the owner', {}, { switches: HOUSTON_OFF }],
  ['Houston, the owner paused dispatch on the job', { dispatch_paused: true }, { timeline: [{ event_type: 'dispatch_paused', created_at: '2026-12-20T10:00:00Z' }] }],
  ['Houston, the owner marked it for manual dispatch, then assigned it', { dispatch_paused: true }, { timeline: [{ event_type: 'dispatch_marked_manual', created_at: '2026-12-20T10:00:00Z' }, { event_type: 'assigned', created_at: '2026-12-20T11:00:00Z' }] }],
  ['Houston, a size report open on the job', {}, { openReport: { id: 'r1', booking_id: JOB.id, reporter_id: 'someone-else', status: 'open' } }],
]) {
  await check(`drop: ${label} goes back to the owner, not out to other Easers`, async () => {
    const { res, release, redispatched } = await runDrop(job, config);
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(release.needs_manual_dispatch, true, 'waits for the owner');
    assert.equal(release.dispatch_paused, true, 'and cannot be accepted from a stale offer');
    assert.equal(redispatched, false, 'no round ran');
  });
}

for (const [label, timeline] of [
  ['assigned by the owner (the pause every assignment sets)', [{ event_type: 'assigned', created_at: '2026-12-20T11:00:00Z' }]],
  ['paused by the owner, then resumed', [{ event_type: 'dispatch_paused', created_at: '2026-12-20T10:00:00Z' }, { event_type: 'dispatch_unpaused', created_at: '2026-12-20T10:30:00Z' }]],
  ['paused by the owner, then sent out with Dispatch', [{ event_type: 'dispatch_paused', created_at: '2026-12-20T10:00:00Z' }, { event_type: 'dispatched', created_at: '2026-12-20T10:30:00Z' }]],
]) {
  await check(`drop: a Houston job ${label} is offered again, exactly as before`, async () => {
    const { res, release, redispatched } = await runDrop({ dispatch_paused: true }, { timeline });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(release.needs_manual_dispatch, false);
    assert.equal(release.dispatch_paused, false);
    assert.equal(redispatched, true, 'dispatch ran for the other Easers');
  });
}

await check('drop: the owner-pause signal is the owner\'s own event, not the column assign.js sets', () => {
  const src = read('api/booking/drop-job.js');
  assert.doesNotMatch(src, /if \(booking\.dispatch_paused === true\) holdReasons\.push/, 'the column alone never holds the job');
  assert.match(src, /OWNER_PAUSE_EVENTS = \['dispatch_paused', 'dispatch_marked_manual'\]/);
  for (const ended of ['dispatch_unpaused', 'dispatched', 'dispatch_retried', 'assignment_released', 'assignment_declined']) {
    assert.ok(src.includes(`'${ended}'`), `${ended} ends the owner's pause`);
  }
  for (const [file, event] of [['api/booking/dispatch-control.js', 'dispatch_paused'], ['api/booking/dispatch-control.js', 'dispatch_unpaused'], ['api/booking/dispatch-control.js', 'dispatch_marked_manual'], ['api/booking/dispatch-control.js', 'dispatch_retried'], ['api/booking/dispatch.js', 'dispatched'], ['api/booking/release-assignment.js', 'assignment_released'], ['api/booking/decline-dispatch.js', 'assignment_declined']]) {
    assert.ok(read(file).includes(`eventType: '${event}'`), `${file} still logs ${event}`);
  }
});

await check('drop: automaticRoundRefusal is unchanged by the hold', () => {
  assert.equal(automaticRoundRefusal({ zip: '75201', offeredAt: null, rows: [] }), null, 'an area off by default is not refused by the engine');
  assert.equal(automaticRoundRefusal({ zip: '77018', offeredAt: null, rows: HOUSTON_OFF }).code, AREA_AUTOMATIC_DISPATCH_OFF);
});

await check('wording: no owner surface says a waiting job is outside the dispatch ZIPs, which the switch made false', () => {
  for (const file of ['api/_stranded-bookings-core.js', 'api/cron/ops-alert.js', 'api/owner/dispatch-all.js', 'api/owner/waitlist.js', 'api/booking-confirmed.js', 'owner/index.html', 'owner/assets/market-demand-map.js']) {
    const text = read(file).replace(/^\s*\/\/.*$/gm, '');
    const stale = text.match(/outside the auto(matic)?[- ]dispatch (area|ZIPs)|auto-dispatch ZIP list|statewide booking requires owner/i);
    assert.equal(stale?.[0], undefined, file);
  }
  assert.match(read('owner/assets/market-demand-map.js'), /A job already offered to Easers keeps going until one accepts it or it comes back to you\./);
  assert.match(read('api/cron/auto-dispatch.js'), /AREA_AUTOMATIC_DISPATCH_OFF\]\.includes\(result\.code\)/, 'a switched-off area is not reported as "no Easers available"');
});

// ── 6. Owner endpoint and panel ─────────────────────────────────────────────
function response() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

await check('endpoint: owner-only; GET lists every area; POST saves, records the change and returns the read-back', async () => {
  const db = fakeDb();
  const events = [];
  const handler = createDispatchAreasHandler({
    getSupabase: () => db,
    verifyOwner: req => req.headers.authorization === 'owner',
    insertOperationalEventFailOpen: async (_sb, event) => { events.push(event); return true; },
  });
  let res = response();
  await handler({ method: 'POST', headers: {}, body: { market: 'houston', automatic: false } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(db.writes.length, 0);

  res = response();
  await handler({ method: 'GET', headers: { authorization: 'owner' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.areas.length, Object.keys(SERVICE_MARKETS).length);
  assert.equal(res.body.areas.find(a => a.market === 'houston').automatic, true);

  res = response();
  await handler({ method: 'POST', headers: { authorization: 'owner' }, body: { market: 'houston', automatic: false } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.area.automatic, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, 'dispatch_area_switched');
  assert.deepEqual(events[0].payload, { market: 'houston', automatic: false });

  res = response();
  await handler({ method: 'POST', headers: { authorization: 'owner' }, body: { market: 'houston' } }, res);
  assert.equal(res.statusCode, 400, 'no value, no write');
});

await check('panel: the switch is drawn from the server snapshot and saved through the owner endpoint', () => {
  const map = read('owner/assets/market-demand-map.js');
  assert.match(map, /var sw = market\.automaticDispatch;/);
  assert.match(map, /window\.ownerSaveDispatchSwitch\(key, automatic\)/);
  assert.doesNotMatch(map, /confirm\(|alert\(|prompt\(/, 'no browser dialogs');
  const dash = read('owner/index.html');
  assert.match(dash, /window\.ownerSaveDispatchSwitch = async function\(market, automatic\)/);
  assert.match(dash, /fetch\('\/api\/owner\/dispatch-areas', \{\s*method: 'POST'/);
  assert.match(dash, /await loadMarketDemand\(\);\s*return \{ ok: true/, 'the panel redraws from the reloaded snapshot');
  const demand = read('api/owner/market-demand.js');
  assert.match(demand, /market\.automaticDispatch = switchByMarket\.get\(market\.marketKey\) \|\| null;/);
  const migration = read('api/migrations/137_dispatch_area_switches.sql');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.dispatch_area_switches/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
});

console.log(`\nPASS dispatch area switches: ${passed} checks`);

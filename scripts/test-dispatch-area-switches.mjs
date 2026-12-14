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
//   5. The dispatch engine refuses an automatic round in a switched-off area
//      and flags the job for the owner; only the owner's buttons override it.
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

// ── 5. The dispatch engine and the owner override ───────────────────────────
await check('engine: an automatic round in a switched-off area is refused and the job goes to the owner', () => {
  const noHouston = DEFAULT_AUTOMATIC_DISPATCH_MARKETS.filter(m => m !== 'houston');
  const refusal = automaticRoundRefusal('77002', noHouston);
  assert.equal(refusal.code, AREA_AUTOMATIC_DISPATCH_OFF);
  assert.match(refusal.message, /Automatic dispatch is off for the Houston area\. Assign an Easer, or turn it on in Market Demand\./);
  assert.equal(automaticRoundRefusal('77002', DEFAULT_AUTOMATIC_DISPATCH_MARKETS), null);
  assert.match(automaticRoundRefusal('', DEFAULT_AUTOMATIC_DISPATCH_MARKETS).message, /outside every service area/);

  const engine = read('api/booking/_dispatch-internal.js');
  const entry = engine.slice(engine.indexOf('export async function dispatchBooking'), engine.indexOf('// Deduplication via dispatch_offers'));
  assert.match(entry, /ownerRequested = false/);
  assert.match(entry, /if \(!ownerRequested\) \{[\s\S]*automaticRoundRefusal\(jobZip, await loadAutomaticDispatchMarkets\(sb\)\)/);
  assert.match(entry, /\.update\(\{ needs_manual_dispatch: true \}\)[\s\S]*\.is\('assembler_id', null\)[\s\S]*\.not\('needs_manual_dispatch', 'is', true\)/, 'flag only an unassigned, unflagged job (one owner alert)');
  assert.match(entry, /notifyOwnerManualDispatch\(sb, \{ booking, reason: message, source: 'dispatch-area-switch' \}\)/);
  assert.ok(entry.indexOf('automaticRoundRefusal') < entry.length, 'checked before any offer is written');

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

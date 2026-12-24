#!/usr/bin/env node

/**
 * Arrival verification and the nudge that makes it possible.
 *
 * THE PROBLEM
 * Easers arrive at jobs and never tap "Arrived", so the owner cannot tell whether
 * anyone showed up. Nothing ever asked them to: reminders go to the customer, and
 * no-show-check alerts the OWNER sixty minutes late. The one person who can
 * update the status got an assignment email and then silence.
 *
 * So the nudge is the fix and the location is the evidence — in that order. These
 * tests hold both to the line that matters: it must never punish an honest Easer
 * for a bad GPS fix, and it must never become a location trail.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
// Run on a Windows (CRLF) checkout as well as CI.
const readText = async url => (await fs.readFile(url, 'utf8')).replace(/\r\n/g, '\n');
import {
  distanceMetres,
  describeArrival,
  arrivalVerdict,
  attachArrivalVerdict,
  normalizeAccuracyM,
  locationConsentOk,
  ARRIVAL_CONFIRMED_M,
  ARRIVAL_NEARBY_M,
  ARRIVAL_VERDICT_FIELDS,
  ARRIVAL_COORDINATE_FIELDS,
  ARRIVAL_FIX_RESET,
  LOCATION_CONSENT_FIELDS,
} from '../api/_geocode.js';

const FIX_COLUMNS = ['arrived_lat', 'arrived_lng', 'arrived_accuracy_m', 'arrived_distance_m', 'arrived_location_source'];

/** The columns a rule reads off the row it is handed. */
function columnsRead(rule, row) {
  const read = new Set();
  rule(new Proxy(row, { get(target, key) { if (typeof key === 'string') read.add(key); return target[key]; } }));
  return [...read];
}

async function apiSources(dir = new URL('../api/', import.meta.url)) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) out.push(...await apiSources(url));
    else if (entry.name.endsWith('.js')) out.push({ url, src: await readText(url) });
  }
  return out;
}

// ── Distance ────────────────────────────────────────────────────────────────
{
  const lat = 30.42281, lng = -97.58646;   // a real Pflugerville address
  assert.equal(distanceMetres(lat, lng, lat, lng), 0);
  assert.equal(distanceMetres(lat, lng, lat + 0.00072, lng), 80, '~80m north');
  assert.ok(Math.abs(distanceMetres(lat, lng, lat + 0.027, lng) - 3000) < 20, '~3km north');
  // Number(null) is 0, and 0 is a VALID latitude. Without an explicit guard a
  // missing coordinate becomes 0N 0E in the Gulf of Guinea and returns a
  // confident ~3,400km instead of "unknown". This assertion caught exactly that.
  for (const bad of [null, undefined, '']) {
    assert.equal(distanceMetres(bad, lng, lat, lng), null, `${String(bad)} must yield null, never a distance from 0,0`);
  }
  assert.equal(distanceMetres('x', lng, lat, lng), null, 'garbage yields null, never a false match');
  assert.equal(distanceMetres(999, lng, lat, lng), null, 'an impossible latitude is bad data, not a far-away place');
  console.log('PASS distance is accurate, and missing coordinates never read as "here"');
}

// ── The verdict is descriptive, never pass/fail ─────────────────────────────
{
  assert.equal(describeArrival({ distanceM: 18, accuracyM: 12 }).state, 'confirmed');
  assert.equal(describeArrival({ distanceM: 300, accuracyM: 20 }).state, 'nearby');
  assert.equal(describeArrival({ distanceM: 3200, accuracyM: 30 }).state, 'far');

  // No location at all is UNKNOWN, not a failure. An Easer who declined, or whose
  // phone could not get a fix in a garage, has not done anything wrong, and the
  // site's own Permissions-Policy blocked every web check-in until 2026-12-22.
  // So the label names no cause (Article 16).
  const none = describeArrival({ distanceM: null });
  assert.equal(none.state, 'unknown');
  assert.equal(none.label, 'No location received');
  assert.ok(!/fail|invalid|refus|declin|not shared/i.test(none.label), 'a missing fix must not read as an accusation or name a cause');

  // The phone sent a fix but the address could not be placed on the map (the
  // Census lookup timed out, errored or found no match), so there is no
  // distance. That is not "no location": the owner was told the Easer shared
  // nothing when they had.
  const located = {
    checked_in_at: '2026-12-22T15:00:00Z', arrived_lat: 30.2, arrived_lng: -97.7,
    arrived_accuracy_m: 10, arrived_distance_m: null, arrived_location_source: 'browser_geolocation',
  };
  assert.deepEqual(arrivalVerdict(located),
    { state: 'unplaced', label: 'Address not found on the map', detail: 'Location received (±10m)' });
  assert.equal(arrivalVerdict({ ...located, arrived_accuracy_m: null }).detail, 'Location received');
  assert.equal(arrivalVerdict({ ...located, arrived_location_source: null, arrived_lat: null, arrived_lng: null }).label,
    'No location received', 'no fix on record is still no location');

  // A vague fix cannot confirm anything, however close it claims to be. Treating
  // it as proof is how a verification feature starts lying.
  const vague = describeArrival({ distanceM: 120, accuracyM: 2400 });
  assert.equal(vague.state, 'imprecise');
  assert.notEqual(vague.state, 'confirmed', 'a 2.4km-accurate fix must never confirm a 120m distance');

  // A precision the phone never reported is never printed. Number(null) is 0,
  // which read "±0m"; CoreLocation's invalid fix is -1, which read "±-1m".
  for (const missing of [null, undefined, '', -1, 'x', Infinity]) {
    assert.equal(normalizeAccuracyM(missing), null, `accuracy ${String(missing)} is unknown`);
    assert.equal(describeArrival({ distanceM: 18, accuracyM: missing }).detail, '18m away', `no ± for accuracy ${String(missing)}`);
  }
  assert.equal(normalizeAccuracyM(0), 0);
  assert.equal(normalizeAccuracyM('12.6'), 13);
  assert.equal(describeArrival({ distanceM: 18, accuracyM: 12 }).detail, '18m away (±12m)');
  console.log('PASS a missing, unmapped or imprecise fix is reported as what it is, never a failure or a match');
}

// ── Every rule reads only columns its queries select ────────────────────────
// 2026-09-22 and again here: a rule that reads a column its query never
// selected is wrong for every row. Record what each rule actually reads.
{
  const row = {
    checked_in_at: 'x', arrived_distance_m: null, arrived_accuracy_m: 9, arrived_location_source: 'browser_geolocation',
    arrived_lat: 1, arrived_lng: 2,
  };
  const verdictReads = columnsRead(arrivalVerdict, row);
  assert.deepEqual(verdictReads.filter(column => !ARRIVAL_VERDICT_FIELDS.includes(column)), [],
    'arrivalVerdict reads only ARRIVAL_VERDICT_FIELDS');
  for (const column of ARRIVAL_COORDINATE_FIELDS) {
    assert.ok(!ARRIVAL_VERDICT_FIELDS.includes(column), `the verdict never needs ${column}`);
  }
  const consentReads = columnsRead(locationConsentOk, { location_consent_at: 'x', location_declined_at: null });
  assert.deepEqual(consentReads.filter(column => !LOCATION_CONSENT_FIELDS.includes(column)), [],
    'locationConsentOk reads only LOCATION_CONSENT_FIELDS');
  assert.deepEqual([...LOCATION_CONSENT_FIELDS].sort(), consentReads.sort());
  console.log('PASS the verdict and the consent rule read only the columns their queries select');
}

// ── The owner's booking list never ships where the Easer stood ──────────────
{
  const booking = { id: 'b', checked_in_at: 'x', arrived_lat: 30.2, arrived_lng: -97.7, arrived_distance_m: 18, arrived_accuracy_m: 12, arrived_location_source: 'browser_geolocation' };
  attachArrivalVerdict(booking);
  assert.equal(booking._arrival.label, 'At the address', 'the verdict is computed before the coordinates go');
  for (const column of ARRIVAL_COORDINATE_FIELDS) assert.ok(!(column in booking), `${column} is removed`);
  assert.equal(booking.arrived_distance_m, 18, 'the distance stays');
  const list = await readText(new URL('../api/booking/list.js', import.meta.url));
  assert.match(list, /data\.forEach\(booking => \{\s*attachArrivalVerdict\(booking\);\s*\}\);/, 'list.js attaches the verdict to every booking');
  console.log('PASS the owner booking list carries the verdict, not the coordinates');
}

// ── Consent ─────────────────────────────────────────────────────────────────
{
  assert.equal(locationConsentOk({}), false, 'silence is not consent');
  assert.equal(locationConsentOk({ location_consent_at: '2026-08-01T00:00:00Z' }), true);
  assert.equal(
    locationConsentOk({ location_consent_at: '2026-08-01T00:00:00Z', location_declined_at: '2026-08-20T00:00:00Z' }),
    false,
    'a later refusal beats an earlier consent',
  );
  console.log('PASS location is never recorded without recorded consent');
}

// ── The handler captures but never gates ────────────────────────────────────
{
  const src = await readText(new URL('../api/booking/easer-status.js', import.meta.url));
  assert.ok(/stage === EASER_STAGE\.ARRIVED/.test(src), 'capture happens only at arrival, never on every call');

  // The critical property: no early return, no 4xx, nothing conditional on the
  // location anywhere in the capture block. A bad fix must not block a check-in.
  const block = src.slice(src.indexOf('// ── Arrival verification'), src.indexOf('let updateQuery'));
  assert.ok(!/return res\./.test(block), 'the location block must never return a response — it cannot block a check-in');
  assert.ok(!/throw /.test(block), 'the location block must never throw');

  // Consent is read from the profile row, not from the access profile, whose
  // projection (EASER_ACCESS_PROFILE_PROJECTION) has no location columns: the
  // check read nothing, every fix re-stamped the consent date and a recorded
  // refusal was never seen.
  const access = await readText(new URL('../api/_easer-access.js', import.meta.url));
  const accessProjection = (access.match(/EASER_ACCESS_PROFILE_PROJECTION = '([^']+)'/) || [])[1] || '';
  assert.ok(accessProjection, 'the access projection is still a literal this guard can read');
  const accessCarriesConsent = LOCATION_CONSENT_FIELDS.every(column => accessProjection.split(',').map(c => c.trim()).includes(column));
  if (!accessCarriesConsent) {
    assert.doesNotMatch(block, /\bprofile\.location_|locationConsentOk\(profile\)/,
      'the access profile carries no location columns, so consent is never read off it');
  }
  assert.match(block, /\.select\(LOCATION_CONSENT_FIELDS\.join\(', '\)\)\s*\.eq\('id', user\.id\)/,
    'consent is read for this Easer with every column locationConsentOk reads');
  assert.match(block, /if \(consent && locationConsentOk\(consent\)\)/, 'capture is gated on the consent that was read');
  const grant = block.match(/\.update\(\{\s*location_consent_at: now,[\s\S]*?\}\)([\s\S]*?);/);
  assert.ok(grant, 'the first fix records the consent');
  assert.match(grant[1], /\.is\('location_consent_at', null\)/, 'a consent already on record keeps its date');
  assert.doesNotMatch(block, /\.then\(/, 'a write that resolves with { error } is checked, never assumed to have worked');
  assert.match(block, /if \(error\) console\.error\('\[easer-status\] consent write failed:'[^\n]*\n\s*else consent = \{ \.\.\.consent, location_consent_at: now \};/,
    'consent counts as recorded only when the write had no error');
  assert.match(block, /update\.arrived_accuracy_m = normalizeAccuracyM\(accuracy\);/, 'the stored accuracy is never a precision the phone did not report');

  // Every check-in starts from nothing, so a later one without a fix can never
  // show an earlier one's distance as its own.
  assert.deepEqual(Object.keys(ARRIVAL_FIX_RESET).sort(), [...FIX_COLUMNS].sort(), 'the reset covers every fix column');
  assert.ok(Object.values(ARRIVAL_FIX_RESET).every(value => value === null));
  const clear = block.match(/if \(stage === EASER_STAGE\.ARRIVED\) \{\s*Object\.assign\(update, ARRIVAL_FIX_RESET\);\s*\}/);
  assert.ok(clear, 'every arrival clears the previous fix');
  assert.ok(block.indexOf(clear[0]) < block.indexOf('if (stage === EASER_STAGE.ARRIVED && lat != null'),
    'the clear runs before a new fix is written');
  console.log('PASS location is captured at arrival only, on recorded consent, can never block a check-in, and never carries over');
}

// ── Undoing a check-in undoes its location (2026-12-22) ─────────────────────
// Reassign, reschedule and the owner's edit cleared checked_in_at and left the
// fix. A job cancelled or finished without another tap kept the earlier Easer's
// coordinates on a row with no check-in, where the 90-day purge
// (checked_in_at < now - 90 days) can never find them.
{
  const writers = [];
  for (const { url, src: raw } of await apiSources()) {
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
    for (const match of src.matchAll(/\bchecked_in_at: null\b/g)) {
      let depth = 0;
      let open = match.index;
      for (; open >= 0; open -= 1) {
        if (src[open] === '}') depth += 1;
        else if (src[open] === '{') { if (depth === 0) break; depth -= 1; }
      }
      let close = match.index;
      for (depth = 0; close < src.length; close += 1) {
        if (src[close] === '{') depth += 1;
        else if (src[close] === '}') { if (depth === 0) break; depth -= 1; }
      }
      const name = url.pathname.slice(url.pathname.indexOf('/api/') + 1);
      writers.push(name);
      assert.match(src.slice(open, close), /\.\.\.ARRIVAL_FIX_RESET\b/,
        `${name} clears checked_in_at and must clear the check-in's location in the same update (...ARRIVAL_FIX_RESET)`);
    }
  }
  for (const known of ['api/booking/assign.js', 'api/booking/reschedule.js', 'api/owner/edit-booking.js']) {
    assert.ok(writers.includes(known), `the scan still finds ${known}, so this guard is not checking nothing`);
  }
  console.log('PASS every writer that undoes a check-in clears its location');
}

// ── The owner sees the verdict (2026-12-22) ─────────────────────────────────
// The verdict was computed and never shown: Live Ops rows did not carry it and
// the booking's progress line skipped On the way and Arrived. Run the
// dashboard's own render code on the server's verdict.
{
  const html = await readText(new URL('../owner/index.html', import.meta.url));
  const fn = name => {
    const start = html.indexOf(`\n  function ${name}(`);
    assert.ok(start > 0, `owner/index.html still defines ${name}`);
    return html.slice(start, html.indexOf('\n  }\n', start) + 4);
  };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
  const stepper = { innerHTML: '' };
  const document = { getElementById: id => (id === 'dp-stepper' ? stepper : null) };
  const { arrivalBadge, renderStatusStepper } = new Function('esc', 'formatDateTime', 'document',
    `${fn('arrivalTone')}\n${fn('arrivalBadge')}\n${fn('renderStatusStepper')}\nreturn { arrivalBadge, renderStatusStepper };`,
  )(esc, at => `at ${at}`, document);
  const text = markup => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const steps = () => [...stepper.innerHTML.matchAll(/<li class="dp-step (\w+)">([\s\S]*?)<\/li>/g)]
    .map(([, cls, inner]) => ({ cls, label: (inner.match(/dp-step-label">([^<]*)/) || [])[1], text: text(inner) }));
  const step = label => steps().find(s => s.label === label);

  // Live Ops badge.
  const verdict = describeArrival({ distanceM: 18, accuracyM: 12 });
  assert.match(text(arrivalBadge({ _arrival: verdict })), /At the address 18m away \(±12m\)/, 'the Live Ops badge shows the verdict');
  assert.equal(arrivalBadge({ _arrival: null }), '', 'no check-in, no badge');

  // Booking progress line: On the way and Arrived, with their times.
  const base = { status: 'arrived', created_at: 'c', payment_authorized_at: 'p', en_route_at: 'E', checked_in_at: 'A', _arrival: verdict };
  renderStatusStepper(base);
  assert.deepEqual(steps().map(s => s.label), ['Created', 'Confirmed', 'On the way', 'Arrived', 'Completed', 'Charged']);
  assert.equal(step('On the way').cls, 'done');
  assert.match(step('On the way').text, /at E/, 'On the way shows en_route_at');
  assert.equal(step('Arrived').cls, 'done');
  assert.match(step('Arrived').text, /at A At the address 18m away/, 'Arrived shows checked_in_at and the server verdict');

  renderStatusStepper({ ...base, checked_in_at: null, _arrival: null, status: 'en_route' });
  assert.equal(step('Arrived').cls, 'todo', 'not arrived yet');
  assert.doesNotMatch(step('Arrived').text, /address|location/i, 'and no verdict before a check-in');

  renderStatusStepper({ ...base, _arrival: describeArrival({ distanceM: null }) });
  assert.match(step('Arrived').text, /No location received/, 'a check-in with no fix says so');

  renderStatusStepper({ ...base, _arrival: describeArrival({ distanceM: null, accuracyM: 9, located: true }) });
  assert.match(step('Arrived').text, /Address not found on the map Location received \(±9m\)/,
    'a fix whose address could not be mapped says the location arrived');

  renderStatusStepper({ status: 'completed', created_at: 'c', completed_at: 'D', en_route_at: null, checked_in_at: null, _arrival: null });
  assert.equal(step('On the way').cls, 'skipped');
  assert.match(step('Arrived').text, /Not recorded/, 'a finished job whose Easer never tapped Arrived says so');
  assert.equal(step('Completed').cls, 'done');
  console.log('PASS the owner sees On the way, Arrived and the arrival verdict');
}

// ── The browser may ask for a location, on the Easer dashboard only ─────────
// "geolocation=()" on every path meant Chrome, Android and Samsung refused
// every request before the Easer was asked, so the Easer dashboard and the
// Android app (a web view of this site that opens the dashboard) could never
// send an arrival fix. Only assembler/my-assignments.html asks for a location;
// every other page keeps it blocked, so no tag manager or chat script running
// on a customer page can prompt a customer for theirs.
//
// The two rules' sources never overlap, so no path depends on which of two
// matching rules Vercel lets win. Sources are path-to-regexp 6 patterns; this
// reads the subset used here (literal text plus regex groups), and both
// regexes were checked against the path-to-regexp 6.1.0 and 6.3.0 that the
// Vercel CLI bundles.
{
  const vercel = JSON.parse(await fs.readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const sourceRegex = source => {
    let pattern = '';
    for (let i = 0; i < source.length;) {
      if (source[i] === '(') {
        let depth = 0;
        let j = i;
        for (; j < source.length; j += 1) {
          if (source[j] === '(') depth += 1;
          else if (source[j] === ')' && --depth === 0) break;
        }
        pattern += source.slice(i, j + 1);
        i = j + 1;
      } else {
        assert.ok(!/[:*+?{}\\]/.test(source[i]), `vercel.json source ${source} uses syntax this guard does not read; extend it before relying on it`);
        pattern += source[i].replace(/[.^$|[\]/]/g, ch => `\\${ch}`);
        i += 1;
      }
    }
    return new RegExp(`^${pattern}$`);
  };
  const policies = (vercel.headers || []).flatMap(rule => (rule.headers || [])
    .filter(header => header.key.toLowerCase() === 'permissions-policy')
    .map(header => ({ source: rule.source, regex: sourceRegex(rule.source), value: header.value })));
  const policyFor = path => {
    const matching = policies.filter(policy => policy.regex.test(path));
    assert.equal(matching.length, 1, `exactly one Permissions-Policy rule matches ${path} (found ${matching.length})`);
    return Object.fromEntries(matching[0].value.split(',').map(part => part.trim().split('=')));
  };

  for (const path of ['/assembler/my-assignments', '/assembler/my-assignments.html']) {
    assert.equal(policyFor(path).geolocation, '(self)', `${path} may ask for a location; no embedded third party can`);
  }
  for (const path of ['/', '/book', '/track', '/app', '/assembler/apply', '/assembler/payouts', '/owner', '/furniture-assembly-austin-tx', '/blog/tv-mounting-tips-austin']) {
    assert.equal(policyFor(path).geolocation, '()', `${path} never asks for a location`);
  }
  for (const path of ['/', '/book', '/assembler/my-assignments']) {
    const directives = policyFor(path);
    assert.equal(directives.camera, '()', 'camera stays blocked');
    assert.equal(directives.microphone, '()', 'microphone stays blocked');
    assert.equal(directives.payment, '(self)');
  }

  // The page that asks is the page the header allows.
  const callers = [];
  for (const file of ['assembler/my-assignments.html', 'app.html', 'book.html', 'index.html', 'track.html', 'assembler/apply.html', 'assembler/payouts.html']) {
    if ((await readText(new URL(`../${file}`, import.meta.url))).includes('navigator.geolocation')) callers.push(file);
  }
  assert.deepEqual(callers, ['assembler/my-assignments.html'], 'only the Easer dashboard asks for a location');
  console.log('PASS the Easer dashboard may ask for a location; every other page, camera and microphone stay blocked');
}

// ── Arrival only — never a trail ────────────────────────────────────────────
{
  const sql = await fs.readFile(new URL('../api/migrations/079_arrival_verification.sql', import.meta.url), 'utf8');
  assert.ok(/arrived_lat/.test(sql) && /arrived_distance_m/.test(sql));
  assert.ok(/location_consent_at/.test(sql), 'consent must be a recorded column');
  assert.ok(/purge_stale_arrival_coordinates/.test(sql), 'sensitive coordinates must have a retention path');

  // The purge has to be able to run. Read the latest definition of the purge
  // and of bookings_arrival_location_coherent_check across every migration: a
  // purge that nulls a column the CHECK requires while the distance stays makes
  // Postgres abort the whole UPDATE, so scheduling it would purge nothing.
  const migrationDir = new URL('../api/migrations/', import.meta.url);
  const migrations = (await fs.readdir(migrationDir)).filter(name => name.endsWith('.sql')).sort();
  let purgeSet = null;
  let required = null;
  for (const name of migrations) {
    const text = (await readText(new URL(name, migrationDir))).replace(/--[^\n]*/g, '');
    const purge = text.match(/FUNCTION public\.purge_stale_arrival_coordinates\(\)[\s\S]*?UPDATE public\.bookings\s+SET([\s\S]*?)\bWHERE\b/i);
    if (purge) purgeSet = [...purge[1].matchAll(/(\w+)\s*=\s*NULL/gi)].map(match => match[1].toLowerCase());
    const check = text.match(/ADD CONSTRAINT bookings_arrival_location_coherent_check\s+CHECK\s*\(([\s\S]*?)\);/i);
    if (check) {
      const expression = check[1].replace(/\s+/g, ' ').trim();
      const form = expression.match(/^arrived_distance_m IS NULL OR \(?([^()]*?)\)?$/i);
      assert.ok(form, `bookings_arrival_location_coherent_check changed in ${name}; teach this guard to read it: ${expression}`);
      required = [...form[1].matchAll(/(\w+) IS NOT NULL/gi)].map(match => match[1].toLowerCase());
    }
  }
  assert.ok(purgeSet?.length, 'the purge clears coordinates');
  assert.ok(required, 'the coherence CHECK was read');
  const breaks = !purgeSet.includes('arrived_distance_m') && required.some(column => purgeSet.includes(column));
  if (breaks) {
    // Known and tracked (backlog ARRIVAL-COORD-PURGE): until a migration relaxes
    // the CHECK or changes the purge, nothing may call it.
    const callers = (await apiSources()).filter(({ src }) => src.includes('purge_stale_arrival_coordinates'));
    assert.deepEqual(callers.map(({ url }) => url.pathname), [],
      'purge_stale_arrival_coordinates() violates bookings_arrival_location_coherent_check (it nulls the coordinates and keeps the distance), so Postgres would abort every run; fix the migration before calling it');
    const vercelText = await fs.readFile(new URL('../vercel.json', import.meta.url), 'utf8');
    assert.ok(!/purge-stale-arrival|arrival-coord|purge_stale_arrival/i.test(vercelText), 'and no cron runs it');
    const backlog = await readText(new URL('../business-artifacts/backlog.md', import.meta.url));
    const item = backlog.split('\n').find(line => line.includes('ARRIVAL-COORD-PURGE')) || '';
    assert.match(item, /bookings_arrival_location_coherent_check/, 'the backlog item names the CHECK the purge breaks');
  }

  // There must be nowhere to put a continuous track. Monitoring an independent
  // contractor's whereabouts is a worker-classification risk; a single milestone
  // stamp is not. The schema enforces the distinction by omission.
  assert.ok(!/location_history|location_track|CREATE TABLE[^;]*location/i.test(sql),
    'the schema must offer no table for a location trail');
  console.log('PASS the schema records milestone stamps and has nowhere to store a trail');
}

// ── On the way: still never a trail (migration 148, 2026-12-22) ─────────────
// The optional share from On the way until Arrived keeps one row per booking:
// the latest point replaces the one before, so there is still nowhere to store
// a route. The 079 regex above (CREATE TABLE ... location) is not applied here,
// because this table is about a location; what matters is its key.
{
  const sql = (await readText(new URL('../api/migrations/148_en_route_location_sharing.sql', import.meta.url)))
    .split('-- ROLLBACK')[0].replace(/--[^\n]*/g, '');
  const tables = [...sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)? ([\w.]+)/gi)].map(match => match[1]);
  assert.deepEqual(tables, ['public.booking_en_route_location'], 'migration 148 creates one table and no other');
  assert.match(sql, /booking_id\s+UUID PRIMARY KEY/, 'booking_id is its primary key: one point per booking, never a route');
  assert.doesNotMatch(sql, /location_history|location_track|JSONB/i, 'no history column');

  // Arrived ends the share, outside the arrival-capture block, so it can never
  // block a check-in.
  const src = await readText(new URL('../api/booking/easer-status.js', import.meta.url));
  const end = src.indexOf("if (stage === EASER_STAGE.ARRIVED) await endEnRouteLocation(sb, { bookingId, reason: 'arrived'");
  assert.ok(end > src.indexOf('let updateQuery'), 'Arrived ends the on-the-way share after the status write, outside the capture block');

  const nudge = await readText(new URL('../api/cron/easer-arrival-nudge.js', import.meta.url));
  assert.match(nudge, /sweepEnRouteLocations\(sb/, 'the nudge cron sweeps shares that no longer count');
  assert.ok(!/status:\s*['"]arrived/.test(nudge) && !/checked_in_at:\s*(now|new Date)/.test(nudge),
    'and still never changes a booking');
  console.log('PASS on the way keeps one point per booking, and Arrived ends it without touching the check-in');
}

// ── The nudge ───────────────────────────────────────────────────────────────
{
  const src = await fs.readFile(new URL('../api/cron/easer-arrival-nudge.js', import.meta.url), 'utf8');
  assert.ok(/CRON_SECRET/.test(src), 'the cron must authenticate');
  assert.ok(/MAX_NUDGES = 2/.test(src), 'two asks, then hand it to a human — a third only earns a muted phone');
  assert.ok(/recipientType: 'easer'/.test(src), 'this must nudge the EASER; the owner already gets no-show-check');

  // It must never assert arrival on the Easer's behalf.
  assert.ok(!/checked_in_at:\s*(now|new Date)/.test(src),
    'the cron must never set checked_in_at — only the Easer can say they are there (Article 16)');
  assert.ok(!/status:\s*['"]arrived/.test(src), 'the cron must never advance booking status');

  // Concurrency: two overlapping runs must not double-nudge.
  assert.ok(/\.eq\('arrival_nudge_count', sentCount\)/.test(src),
    'the nudge claim must be compare-and-set so overlapping runs cannot double-send');
  console.log('PASS the nudge asks twice, never claims arrival, and cannot double-send');
}

// ── It is actually scheduled ────────────────────────────────────────────────
{
  const vercel = JSON.parse(await fs.readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const job = (vercel.crons || []).find(c => c.path === '/api/cron/easer-arrival-nudge');
  assert.ok(job, 'an unscheduled cron never runs — this is the whole fix');
  assert.equal(job.schedule, '*/15 * * * *');
  console.log('PASS the nudge is scheduled every 15 minutes');
}

console.log('\nArrival verification tests passed.');

#!/usr/bin/env node
// "1 Active Jobs" above "No active jobs right now".
//
// Live Ops, 2026-09-22. Both lines came from one payload. The count was made on
// the server — every operational booking except 'pending' — and the list was
// made in the browser from enRoute + arrived + inProgress + awaitingAcceptance.
// Booking AAE-DVSNHXE4OO was confirmed, staffed, accepted by Phil Hawkins and
// held on the customer's card, waiting for Thursday. That state is in none of
// the browser's four arrays, so the owner's only live job was counted by the
// chip, shown by nothing, and had to be found on the Bookings page instead.
//
// A number the operator cannot open is not information (Rule 8), and the same
// two words meaning two things on one screen is double-talk (Rule 2). The rule
// now lives in one module: the count is the length of the list, and the stage
// comes from the server.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ACTIVE_JOB_STAGE_ORDER,
  activeJobStage,
  buildActiveJobs,
  isOperationalBooking,
  operationalDate,
  orderByStartTime,
  checkInIsThisVisit,
  ACTIVE_JOB_ARRIVAL_FIELDS,
} from '../api/owner/_active-jobs.js';
import { arrivalVerdict, ARRIVAL_VERDICT_FIELDS } from '../api/_geocode.js';
import { buildEnRouteMap, loadEnRouteLocations, EN_ROUTE_TABLE, EN_ROUTE_VERDICT_BOOKING_FIELDS } from '../api/_en-route-location.js';

const booking = (overrides = {}) => ({
  id: overrides.ref || 'b',
  ref: 'AAE-TEST',
  status: 'confirmed',
  date: '2026-09-24',
  time: '8:00 AM – 10:00 AM',
  assembler_id: null,
  assembler_accepted_at: null,
  return_visit_required: false,
  // A held card: the state every staffed job is in (booking/_booking-stage.js).
  payment_status: 'authorized',
  stripe_payment_intent_id: 'pi_test',
  total_price: 12000,
  ...overrides,
});

// ── 1. The job that started this: confirmed, assigned, accepted ─────────────
{
  const staffed = booking({
    ref: 'AAE-DVSNHXE4OO',
    assembler_id: 'easer-1',
    assembler_accepted_at: '2026-09-16T17:31:31Z',
  });
  assert.equal(activeJobStage(staffed), 'scheduled',
    'an accepted job waiting for its day is "scheduled" — it used to be nothing');
  const list = buildActiveJobs([staffed]);
  assert.equal(list.length, 1, 'and it appears in the list Live Ops renders');
  assert.equal(list[0]._stage, 'scheduled');
  assert.equal(list[0]._stage_date, '2026-09-24');
  assert.equal(list[0]._stage_time, '8:00 AM – 10:00 AM');
}

// ── 2. Every stage an operator would name, and nothing without a stage ──────
{
  const cases = [
    [booking({ assembler_id: null }), 'needs_easer'],
    // Unassigned with no usable payment is the customer's move, not a job to staff.
    [booking({ assembler_id: null, payment_status: 'failed' }), 'payment_hold'],
    [booking({ assembler_id: 'e1' }), 'awaiting_accept'],
    [booking({ assembler_id: 'e1', assembler_accepted_at: 'now' }), 'scheduled'],
    [booking({ status: 'en_route', assembler_id: 'e1', assembler_accepted_at: 'now' }), 'en_route'],
    [booking({ status: 'arrived', assembler_id: 'e1', assembler_accepted_at: 'now' }), 'arrived'],
    [booking({ status: 'in_progress', assembler_id: 'e1', assembler_accepted_at: 'now' }), 'in_progress'],
    [booking({ status: 'completed', return_visit_required: true, assembler_id: 'e1', assembler_accepted_at: 'now' }), 'return_visit'],
  ];
  for (const [row, stage] of cases) {
    assert.equal(activeJobStage(row), stage);
    assert.ok(ACTIVE_JOB_STAGE_ORDER.includes(stage), `${stage} must be orderable`);
  }
  const all = buildActiveJobs(cases.map(([row]) => row));
  assert.equal(all.length, cases.length, 'every operational booking is listed');
  assert.equal(new Set(all.map(job => job._stage)).size, cases.length, 'each with its own stage');
}

// ── 3. The count cannot exceed what is shown, in either direction ───────────
{
  const rows = [
    booking({ ref: 'A', status: 'pending' }),                      // not paid for yet: payment panels own it
    booking({ ref: 'B', status: 'cancelled' }),
    booking({ ref: 'C', status: 'declined' }),
    booking({ ref: 'D', status: 'completed' }),                    // finished, nothing owed
    booking({ ref: 'R', status: 'refunded', assembler_id: 'e1' }), // closed, even though Live Ops calls it operational
    booking({ ref: 'E', assembler_id: 'e1', assembler_accepted_at: 'now' }),
    booking({ ref: 'F', status: 'en_route', assembler_id: 'e1', assembler_accepted_at: 'now' }),
  ];
  const operational = rows.filter(isOperationalBooking);
  const list = buildActiveJobs(operational);
  assert.deepEqual(list.map(job => job.ref).sort(), ['E', 'F'],
    'cancelled, declined, refunded, finished and unpaid bookings are not active jobs');
  // This is the invariant the screen broke: the number IS the list.
  assert.equal(list.length, buildActiveJobs(operational).length);
}

// ── 4. Work happening now sorts above work that is merely set ───────────────
{
  const list = buildActiveJobs([
    booking({ ref: 'later', assembler_id: 'e1', assembler_accepted_at: 'now', date: '2026-10-02' }),
    booking({ ref: 'sooner', assembler_id: 'e1', assembler_accepted_at: 'now', date: '2026-09-24' }),
    booking({ ref: 'live', status: 'in_progress', assembler_id: 'e1', assembler_accepted_at: 'now', date: '2026-09-30' }),
    booking({ ref: 'unstaffed', date: '2026-09-23' }),
  ]);
  assert.deepEqual(list.map(job => job.ref), ['live', 'sooner', 'later', 'unstaffed'],
    'in progress first, then scheduled by date, then what still needs a person');
}

// ── 5. A return visit is dated by the return visit ──────────────────────────
{
  const returning = booking({
    status: 'completed',
    return_visit_required: true,
    return_visit_date: '2026-10-05',
    return_visit_time: '12:00 PM – 2:00 PM',
    assembler_id: 'e1',
    assembler_accepted_at: 'now',
  });
  assert.equal(operationalDate(returning), '2026-10-05', 'not the original appointment date');
  assert.equal(buildActiveJobs([returning])[0]._stage_time, '12:00 PM – 2:00 PM');
}

// ── 6. The server owns this, and the browser renders it ─────────────────────
const liveOps = await readFile(new URL('../api/owner/live-ops.js', import.meta.url), 'utf8');
assert.match(liveOps, /import \{[\s\S]*?buildActiveJobs[\s\S]*?\} from '\.\/_active-jobs\.js'/,
  'live-ops takes the rule from the module');
assert.match(liveOps, /totalActive: activeJobs\.length/,
  'the count is the length of the list, not a parallel filter');
assert.match(liveOps, /\n    activeJobs,/, 'and the list is sent to the browser');

const dashboard = await readFile(new URL('../owner/index.html', import.meta.url), 'utf8');
const panel = dashboard.slice(dashboard.indexOf("var activeEl = document.getElementById('ops-active')"), dashboard.indexOf("// Easers"));
assert.match(panel, /var active = d\.activeJobs \|\| \[\];/, 'the panel renders the server list');
assert.doesNotMatch(panel, /d\.enRoute\s*\|\|\s*\[\]\)\.concat/,
  'and never rebuilds its own idea of what is active');
assert.match(panel, /b\._stage_label/, 'the stage badge comes from the server verdict');
assert.doesNotMatch(panel, /var stageLabels = \{/, 'and the screen keeps no label table of its own');
assert.equal(buildActiveJobs([booking({ assembler_id: null, payment_status: 'failed' })])[0]._stage_label, 'Payment needs fixing');

// ── 7. Today's schedule reads in clock order (2026-11-16) ──────────────────
// Slot text compared as text put "11:00 AM" above "8:00 AM".
{
  const day = orderByStartTime([
    { ref: 'late', time: '11:00 AM – 1:00 PM' },
    { ref: 'none', time: '' },
    { ref: 'afternoon', time: '2:00 PM – 4:00 PM' },
    { ref: 'early', time: '8:00 AM – 10:00 AM' },
    { ref: 'nine', time: '9:00 AM' },
  ]);
  assert.deepEqual(day.map(b => b.ref), ['early', 'nine', 'late', 'afternoon', 'none'], 'by the start of the slot; unreadable last');
  assert.match(liveOps, /const todayAll = orderByStartTime\(bookings/, 'Live Ops sends today in clock order');
}

// ── 8. Did the Easer get there? Live Ops shows the server's verdict (2026-12-22)
// list.js built _arrival, but the only screen that renders it reads Live Ops,
// whose rows never carried it, so the badge was always empty and the owner
// never saw an arrival verdict.
{
  const onSite = { assembler_id: 'e1', assembler_accepted_at: 'now', checked_in_at: '2026-12-22T15:00:00Z' };
  const atDoor = booking({ ref: 'door', status: 'arrived', ...onSite, arrived_distance_m: 18, arrived_accuracy_m: 12, arrived_location_source: 'browser_geolocation' });
  const working = booking({ ref: 'work', status: 'in_progress', ...onSite, arrived_distance_m: 3200, arrived_accuracy_m: 30, arrived_location_source: 'browser_geolocation' });
  const noFix = booking({ ref: 'nofix', status: 'arrived', ...onSite });
  const unmapped = booking({ ref: 'unmapped', status: 'arrived', ...onSite, arrived_accuracy_m: 9, arrived_location_source: 'browser_geolocation' });
  const driving = booking({ ref: 'drive', status: 'en_route', assembler_id: 'e1', assembler_accepted_at: 'now' });
  const byRef = Object.fromEntries(buildActiveJobs([atDoor, working, noFix, unmapped, driving]).map(job => [job.ref, job]));

  assert.deepEqual(byRef.door._arrival, arrivalVerdict(atDoor), 'the verdict is the shared function\'s, not a second opinion');
  assert.equal(byRef.door._arrival.label, 'At the address');
  assert.equal(byRef.work._arrival.label, 'Not at the address', 'still shown once the job has started');
  assert.equal(byRef.nofix._arrival.label, 'No location received', 'a check-in with no fix says so, and names no cause');
  assert.equal(byRef.unmapped._arrival.label, 'Address not found on the map', 'a fix whose address could not be mapped is not "no location"');
  assert.equal(byRef.drive._arrival, null, 'nothing to say before the Easer checks in');

  // A return visit is scheduled while the job is still arrived or in progress
  // (schedule-return-visit.js), and the status stays put: the row is dated for
  // the return day, the Easer cannot tap Arrived again, and checked_in_at is the
  // first visit's. On the return morning, before anyone is there, the row read
  // "In progress · At the address 18m away".
  const firstVisit = { ...onSite, arrived_distance_m: 18, arrived_accuracy_m: 12, arrived_location_source: 'browser_geolocation',
    date: '2026-12-22', return_visit_required: true, return_visit_date: '2026-12-28', return_visit_scheduled_at: '2026-12-22T17:30:00Z' };
  const returnRows = Object.fromEntries(buildActiveJobs([
    booking({ ref: 'ret-working', status: 'in_progress', ...firstVisit }),
    booking({ ref: 'ret-arrived', status: 'arrived', ...firstVisit }),
    booking({ ref: 'ret-unknown', status: 'in_progress', ...firstVisit, return_visit_scheduled_at: null }),
    // Scheduled while the job was still confirmed: the Easer taps Arrived on the
    // return day, so the check-in is the return visit's own.
    booking({ ref: 'ret-fresh', status: 'arrived', ...firstVisit, return_visit_scheduled_at: '2026-12-21T12:00:00Z', checked_in_at: '2026-12-28T15:05:00Z' }),
  ]).map(job => [job.ref, job]));
  assert.equal(returnRows['ret-working']._stage, 'in_progress');
  assert.equal(returnRows['ret-working']._stage_date, '2026-12-28', 'the row is dated for the return visit');
  assert.equal(returnRows['ret-working']._arrival, null, 'so the first visit\'s check-in is not shown on it');
  assert.equal(returnRows['ret-arrived']._arrival, null, 'nor while the job is still marked arrived');
  assert.equal(returnRows['ret-unknown']._arrival, null, 'with no schedule time nobody can say which visit it was');
  assert.equal(returnRows['ret-fresh']._arrival.label, 'At the address', 'a check-in made after the return visit was scheduled is shown');
  assert.equal(checkInIsThisVisit(booking({ ...onSite })), true, 'an ordinary visit is always its own');

  const activeJobsSrc = await readFile(new URL('../api/owner/_active-jobs.js', import.meta.url), 'utf8');
  const listSrc = await readFile(new URL('../api/booking/list.js', import.meta.url), 'utf8');
  for (const [name, src] of [['_active-jobs.js', activeJobsSrc], ['list.js', listSrc]]) {
    assert.match(src, /import \{[^}]*\b(arrivalVerdict|attachArrivalVerdict)\b[^}]*\} from '\.\.\/_geocode\.js'/, `${name} takes the verdict from _geocode.js`);
    assert.doesNotMatch(src, /describeArrival\(|ARRIVAL_(CONFIRMED|NEARBY)_M/, `${name} keeps no threshold logic of its own`);
  }

  // Every column the verdict reads is selected. Without arrived_distance_m every
  // check-in would read "No location received", and without
  // return_visit_scheduled_at no return visit could show its own check-in.
  const projection = (liveOps.match(/const bookingProjection = '([^']+)'/) || [])[1] || '';
  const selected = new Set(projection.split(',').map(column => column.trim()));
  for (const column of ARRIVAL_VERDICT_FIELDS) assert.ok(ACTIVE_JOB_ARRIVAL_FIELDS.includes(column));
  const missing = ACTIVE_JOB_ARRIVAL_FIELDS.filter(column => !selected.has(column));
  assert.deepEqual(missing, [], `the Live Ops projection omits columns the arrival verdict reads: ${missing.join(', ')}`);

  // The verdict and distance reach the browser; where the Easer stood does not.
  const selects = [projection, ...[...liveOps.matchAll(/\.select\('([^']*)'/g)].map(match => match[1])];
  for (const columns of selects) {
    assert.doesNotMatch(columns, /\barrived_l(at|ng)\b/, 'Live Ops never ships arrival coordinates');
    assert.notEqual(columns.trim(), '*', 'Live Ops never selects every column of a booking');
  }
  assert.match(panel, /arrivalBadge\(b\)/, 'the Active jobs panel renders the verdict');
}

// ── 9. On the way: the map's count is its list (2026-12-22) ─────────────────
// Every job at the en_route stage is a pin or a row "without a location",
// decided on the server; the browser draws what it is sent and filters nothing.
{
  const nowMs = Date.parse('2026-12-22T15:00:00Z');
  const enRouteAt = new Date(nowMs - 10 * 60000).toISOString();
  const onWay = ref => booking({ ref, status: 'en_route', assembler_id: `e-${ref}`, assembler_name: `Easer ${ref}`, assembler_accepted_at: 'now', en_route_at: enRouteAt });
  const share = (ref, extra = {}) => ({
    booking_id: ref, easer_id: `e-${ref}`, en_route_at: enRouteAt, started_at: enRouteAt, ended_at: null,
    lat: 30.26715, lng: -97.74306, accuracy_m: 20, recorded_at: new Date(nowMs - 60000).toISOString(),
    eta_seconds: 900, eta_source: 'device_route', client: 'web', ...extra,
  });
  const rows = [
    onWay('pin'), onWay('stale'), onWay('nopoint'), onWay('declined'), onWay('ended'),
    booking({ ref: 'sched', assembler_id: 'e1', assembler_accepted_at: 'now' }),
    booking({ ref: 'site', status: 'arrived', assembler_id: 'e2', assembler_accepted_at: 'now', checked_in_at: enRouteAt }),
  ];
  const tables = {
    [EN_ROUTE_TABLE]: [
      share('pin'),
      share('stale', { recorded_at: new Date(nowMs - 12 * 60000).toISOString() }),
      share('nopoint', { lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null }),
      share('ended', { ended_at: new Date(nowMs - 60000).toISOString() }),
    ],
    bookings: [{ id: 'pin', service_lat: 30.3, service_lng: -97.7 }],
  };
  const fakeSb = error => ({
    from: table => ({
      select: () => ({
        in: async (column, ids) => (error && table === EN_ROUTE_TABLE
          ? { data: null, error }
          : { data: (tables[table] || []).filter(row => ids.includes(row[column] ?? row.id)), error: null }),
      }),
    }),
  });
  const on = { EN_ROUTE_SHARING_ENABLED: 'true' };
  const enRouteIds = rows.filter(row => row.status === 'en_route').map(row => row.id).sort();
  const members = map => [...map.pins, ...map.withoutLocation].map(entry => entry.bookingId).sort();

  const loaded = await loadEnRouteLocations(fakeSb(null), rows, { nowMs, env: on });
  const jobs = buildActiveJobs(rows, { enRouteLocations: loaded, nowMs });
  for (const job of jobs) {
    if (job._stage === 'en_route') assert.ok(job._en_route, `${job.ref}: a job on the way carries its location line`);
    else assert.equal(job._en_route, null, `${job.ref}: only the en_route stage carries a location line`);
  }
  const map = buildEnRouteMap(jobs, loaded, nowMs);
  assert.deepEqual(members(map), enRouteIds, 'every job on the way is a pin or a row without a location, never neither');
  assert.equal(map.pins.length + map.withoutLocation.length, jobs.filter(job => job._stage === 'en_route').length, 'so the count is the list');
  assert.deepEqual(map.pins.map(pin => pin.bookingId).sort(), ['pin', 'stale']);
  assert.equal(map.pins.find(pin => pin.bookingId === 'stale').stale, true, 'an old point is drawn as old');
  assert.deepEqual(Object.fromEntries(map.withoutLocation.map(row => [row.bookingId, row.label])), {
    nopoint: 'Location sharing started · no location yet',
    declined: 'Location not shared',
    ended: 'Location not shared',
  }, 'declined and ended read the same neutral words');
  assert.equal(jobs.find(job => job.id === 'pin')._en_route.etaText, 'About 15 minutes away.', 'the owner reads the customer\'s sentence');
  assert.equal(map.footnote, 'Location sharing is optional for Easers.');

  const off = await loadEnRouteLocations(fakeSb(null), rows, { nowMs, env: {} });
  const offJobs = buildActiveJobs(rows, { enRouteLocations: off, nowMs });
  assert.ok(offJobs.every(job => job._en_route === null), 'switch off: no row carries a location line');
  const offMap = buildEnRouteMap(offJobs, off, nowMs);
  assert.deepEqual([offMap.enabled, offMap.pins.length, offMap.withoutLocation.length], [false, 0, 0], 'and there is no map');

  const missing = await loadEnRouteLocations(fakeSb({ code: '42P01', message: 'relation does not exist' }), rows, { nowMs, env: on });
  assert.equal(missing.error, null, 'migration 148 missing is not an error');
  const missingJobs = buildActiveJobs(rows, { enRouteLocations: missing, nowMs });
  assert.ok(missingJobs.every(job => job._en_route === null), 'before migration 148: rows show no line');
  const missingMap = buildEnRouteMap(missingJobs, missing, nowMs);
  assert.equal(missingMap.note, 'Location sharing needs migration 148.');
  assert.deepEqual(members(missingMap), enRouteIds, 'and the list still holds every job on the way');

  const failed = await loadEnRouteLocations(fakeSb({ code: '57014', message: 'timeout' }), rows, { nowMs, env: on });
  assert.ok(failed.error, 'a failed read is reported, so the payload is marked partial');
  const failedMap = buildEnRouteMap(buildActiveJobs(rows, { enRouteLocations: failed, nowMs }), failed, nowMs);
  assert.deepEqual(members(failedMap), enRouteIds);
  assert.ok(failedMap.withoutLocation.every(row => row.label === 'Location could not be loaded'), 'and never claims "not shared"');
  assert.equal(failedMap.note, 'Easer locations could not be loaded. Live Ops tries again on its next refresh.', 'the panel says the read failed');

  assert.match(liveOps, /const activeJobs = buildActiveJobs\(operationalBookings, \{ enRouteLocations, nowMs: now\.getTime\(\) \}\);/);
  assert.match(liveOps, /const enRouteMap = buildEnRouteMap\(activeJobs, enRouteLocations, now\.getTime\(\)\);/, 'the map is built from the same list Live Ops counts');
  assert.match(liveOps, /enRouteOnMap: enRouteMap\.pins\.length,/, 'the summary counts the pins it sends');
  assert.match(liveOps, /enRouteWithoutLocation: enRouteMap\.withoutLocation\.length,/);
  assert.match(liveOps, /\n    enRouteMap,/, 'and the map is sent to the browser');
  assert.match(liveOps, /if \(enRouteLocations\.error\) optionalErrors\.push\(/, 'a failed read marks the payload partial');
  // A column the verdict reads but Live Ops does not select would read as
  // "Location not shared" for every Easer (the sms_consent_at lesson, 2026-09-22).
  const liveOpsColumns = new Set(((liveOps.match(/const bookingProjection = '([^']+)'/) || [])[1] || '').split(',').map(column => column.trim()));
  assert.deepEqual(EN_ROUTE_VERDICT_BOOKING_FIELDS.filter(column => !liveOpsColumns.has(column)), [], 'Live Ops selects every column the location verdict reads');

  const mapJs = await readFile(new URL('../owner/assets/en-route-map.js', import.meta.url), 'utf8');
  assert.doesNotMatch(mapJs, /\.filter\(/, 'the map never filters the server list');
  assert.match(mapJs, /if \(count && data\.available === true\) count\.textContent = pins\.length \+ ' on the map · ' \+ without\.length \+ ' without a location';/, 'its count is the length of what it was sent');
  assert.match(mapJs, /else if \(count\) count\.textContent = total \+ ' on the way';/, 'unread or before 148, nobody is counted as without a location');
  assert.match(mapJs, /data\.enabled !== true/, 'off, it shows nothing');
  assert.match(dashboard, /window\.OwnerEnRouteMap\.render\(d\.enRouteMap,/, 'Live Ops hands the server map to the drawing');
  assert.match(panel, /arrivalBadge\(b\) \+ enRouteLine\(b\)/, 'each job on the way carries its location line in Active jobs');
  assert.match(dashboard, /<script src="\/owner\/assets\/en-route-map\.js" defer><\/script>/);
  console.log('PASS On the way map: every job on the way is a pin or a row without a location; off, missing and failed each say so');
}

console.log('Live Ops active jobs tests: PASS');

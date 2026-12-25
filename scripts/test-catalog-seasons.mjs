#!/usr/bin/env node
// Seasonal picks on the customer app's Home (owner, 2026-10-14: "lets go with
// seasonal, specific, I don't want double talk"). Since seasonal PR 2 the
// campaigns live in api/_campaign-registry.js and api/_campaigns.js picks
// today's; GET /api/booking/catalog sends it as `season`
// (docs/decisions/2026-12-25-seasonal-campaigns.md). The registry and calendar
// rules are held by scripts/test-campaign-registry.mjs and
// scripts/test-campaign-calendar.mjs; this file holds what the app is sent.
//
// What must hold:
//   - the season object keeps the keys app 1.0.1 reads ({ slug, title, symbol,
//     through, items: [{ service, name }] }), and the pricing catalog has no
//     seasons of its own;
//   - the day is decided in Central time;
//   - holiday gifts end on Christmas Eve, and from midnight on Christmas Day
//     the unwrapped gifts run through Jan 3; the new year starts Jan 4;
//   - the big game runs the two weeks before the game; then new furniture
//     through Feb 21;
//   - "Through" is worded for the customer, Feb 28 and Feb 29 included.

import assert from 'node:assert/strict';
import { getBookingCatalog } from '../api/_pricing.js';
import handler from '../api/booking/catalog.js';
import { resetCampaignOverrideMemo } from '../api/_campaigns.js';

const catalog = getBookingCatalog();
assert.ok(!('seasons' in catalog), 'the pricing catalog holds no seasons (D1): the registry does');

const rowsClient = rows => () => ({ from: () => ({ select: async () => ({ data: rows, error: null }) }) });

async function seasonAt(iso, { rows = [], headers = {}, env = {} } = {}) {
  resetCampaignOverrideMemo();
  const res = { status(c) { this.code = c; return this; }, setHeader(k, v) { this.headers = { ...(this.headers || {}), [k]: v }; }, json(b) { this.body = b; return this; } };
  await handler({ method: 'GET', headers }, res, { now: new Date(iso), env, getClient: rowsClient(rows) });
  assert.equal(res.code, 200, `the catalog answers 200 at ${iso}`);
  assert.equal(res.headers['Cache-Control'], 'no-store', 'the catalog is never cached');
  return res.body.season;
}

// The keys the app reads, unchanged; the new ones are optional extras it ignores.
const today = await seasonAt('2026-10-14T18:00:00Z');
assert.ok(today && today.title && today.items.length, 'a season is always sent');
for (const key of ['slug', 'title', 'symbol', 'through', 'items']) assert.ok(key in today, `season.${key} is sent`);
assert.deepEqual(Object.keys(today.items[0]).sort(), ['name', 'service'], 'items are references; the price comes from the catalog');
assert.equal(today.slug, 'fall-at-home');
assert.equal(today.through, 'Oct 31', 'the end date is worded for the customer');

// Central time decides the day.
assert.equal((await seasonAt('2027-01-01T03:00:00Z')).slug, (await seasonAt('2026-12-31T18:00:00Z')).slug, 'New Year in UTC is still Dec 31 in Austin');

// Holiday gifts end on Christmas Eve; from midnight in Austin the gifts are unwrapped.
const eve = await seasonAt('2026-12-24T18:00:00Z');
assert.equal(eve.slug, 'holiday-gifts');
assert.equal(eve.through, 'Dec 24', 'holiday gifts never run past Christmas Eve');
assert.equal((await seasonAt('2026-12-25T05:59:00Z')).slug, 'holiday-gifts', '11:59 pm on Dec 24 in Austin');
assert.equal((await seasonAt('2026-12-25T06:00:00Z')).slug, 'after-christmas', 'midnight on Christmas Day in Austin');
const after = await seasonAt('2026-12-26T18:00:00Z');
assert.equal(after.slug, 'after-christmas');
assert.equal(after.through, 'Jan 3', 'the unwrapped gifts run across the new year');
const jan1 = await seasonAt('2027-01-01T18:00:00Z');
assert.equal(jan1.slug, 'after-christmas', 'Jan 1 to 3 are still unwrapped gifts');
assert.equal(jan1.through, 'Jan 3');
const jan4 = await seasonAt('2027-01-04T18:00:00Z');
assert.equal(jan4.slug, 'new-year', 'the new year starts Jan 4');
assert.equal(jan4.through, 'Jan 30');
assert.equal((await seasonAt('2027-02-01T18:00:00Z')).through, 'Feb 13', 'the big game season ends the day before the game');
for (const iso of ['2027-02-14T18:00:00Z', '2027-02-21T18:00:00Z']) {
  const winter = await seasonAt(iso);
  assert.equal(winter.slug, 'winter-furniture', `${iso.slice(0, 10)} is new furniture`);
  assert.equal(winter.through, 'Feb 21');
}
assert.equal((await seasonAt('2027-02-22T18:00:00Z')).slug, 'backyard', 'the backyard starts Feb 22');

// Feb 28 and Feb 29: a new year campaign the owner extends to the end of February.
const extend = (year, end) => [{ event_key: 'campaign:new-year', year, event_date: null, end_date: end, skip: false }];
assert.equal((await seasonAt('2027-02-20T18:00:00Z', { rows: extend(2027, '2027-02-28') })).through, 'Feb 28');
assert.equal((await seasonAt('2028-02-20T18:00:00Z', { rows: extend(2028, '2028-02-29') })).through, 'Feb 29');
const noLeapDay = await seasonAt('2027-02-20T18:00:00Z', { rows: extend(2027, '2027-02-29') });
assert.equal(noLeapDay.slug, 'winter-furniture', 'no Feb 29 in a year without one: the move is ignored');

// Spanish only with the switch on and Spanish asked for first.
const es = { 'accept-language': 'es-US,es;q=0.9,en;q=0.8' };
assert.equal((await seasonAt('2026-12-26T18:00:00Z', { headers: es })).title, 'Unwrapped gifts, assembled', 'English while the switch is off');
const spanish = await seasonAt('2026-12-26T18:00:00Z', { headers: es, env: { SEASON_ES_ENABLED: 'true' } });
assert.equal(spanish.title, 'Regalos abiertos, armados');
assert.equal(spanish.through, '3 ene', 'the app shows "Hasta 3 ene"');
assert.equal((await seasonAt('2026-12-26T18:00:00Z', { headers: { 'accept-language': 'en-US,es;q=0.9' }, env: { SEASON_ES_ENABLED: 'true' } })).title,
  'Unwrapped gifts, assembled', 'Spanish only when it is the first language asked for');

console.log('PASS catalog seasons: the app keeps its season keys, Central time decides the day, holiday gifts end Dec 24, unwrapped gifts run to Jan 3, the big game ends the day before the game, Feb 28/29 worded, Spanish behind its switch.');

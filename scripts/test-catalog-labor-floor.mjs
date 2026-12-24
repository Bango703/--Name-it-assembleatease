#!/usr/bin/env node
// Labor floor: no outdoor line pays a pro less than the floor for the hours it
// takes (backlog CATALOG-LABOR-FLOOR, 2026-12-24).
//
// The flat $349 playset line sold sets the manual says take 9 to 14 hours for
// two people. Split across the two pros the set needs, that is $16.52 to $24.78
// a pro-hour, and no Easer would take it. This guard holds every priced line in
// the outdoor structures group, and every item marked outdoor, to three things
// at list price:
//
//   1. it has labor data (printedHours or laborMinutes); a missing value fails;
//   2. Easer pay per pro divided by the high planned hours per pro, at
//      PRO_ASSEMBLY_PACE, is at least CREW_FLOOR_CENTS (api/_source-of-truth.js);
//   3. the platform keeps at least the quote contribution minimum after the
//      estimated Stripe fee (QUOTE_MIN_CONTRIBUTION_CENTS_DEFAULT).
//
// Every number comes from its owner: prices, hours, crew and pace from the
// catalog; the split, tax, service fee and Stripe estimate from the source of
// truth. PR-6 widens the scope to the whole catalog.
import assert from 'node:assert/strict';
import { loadBookingSource } from './lib/catalog-prices.mjs';
import {
  CREW_FLOOR_CENTS,
  SALES_TAX_RATE,
  SERVICE_CALL_ZONES,
  computeBookingSplit,
  estimateStripeFeeCents,
} from '../api/_source-of-truth.js';
import { QUOTE_MIN_CONTRIBUTION_CENTS_DEFAULT } from '../api/booking/_quote-offers.js';
import { LABOR_RATE_BAND_CENTS } from '../api/booking/_quote-draft.js';

const source = loadBookingSource();
const STRUCTURES = 'Playsets & Backyard Structures';

// The rule has one owner each.
assert.equal(CREW_FLOOR_CENTS, 4500, 'the floor is the bottom of the owner labor band');
assert.equal(LABOR_RATE_BAND_CENTS.min, CREW_FLOOR_CENTS, 'the quote draft reads the floor from the source of truth');
assert.equal(source.PRO_ASSEMBLY_PACE, 0.5, 'planned at a generalist pace');
assert.equal(typeof source.laborFor, 'function', 'the catalog owns laborFor');
assert.equal(typeof source.hoursText, 'function', 'the catalog owns hoursText');

const serviceFeeCents = SERVICE_CALL_ZONES.austin_core.fee;
const lines = [];
for (const [service, groups] of Object.entries(source.subcategories)) {
  for (const group of groups) {
    for (const item of group.items || []) {
      if (group.group === STRUCTURES || item.outdoor === true) lines.push({ service, group: group.group, item });
    }
  }
}
assert.ok(lines.length >= 8, 'the outdoor lines are read');

const failures = [];
let checked = 0;
for (const { service, group, item } of lines) {
  if (item.customQuote || !(item.price > 0)) continue;
  const label = `${service} / ${item.name}`;
  const labor = source.laborFor(item);
  if (!labor || !(labor.highHours > 0)) {
    failures.push(`${label} has no labor data (printedHours or laborMinutes)`);
    continue;
  }
  checked += 1;
  // An add-on rides on a visit that already carries the service fee.
  const pretaxCents = Math.round(item.price * 100) + (item.addon ? 0 : serviceFeeCents);
  const taxCents = Math.round(pretaxCents * SALES_TAX_RATE);
  const split = computeBookingSplit(pretaxCents + taxCents, false, { taxCents });
  const perPro = Math.floor(split.assemblerDueCents / labor.crew);
  const perProHour = perPro / labor.highHours;
  if (perProHour < CREW_FLOOR_CENTS) {
    failures.push(`${label} pays $${(perProHour / 100).toFixed(2)} per pro-hour at ${labor.highHours} h (floor $${(CREW_FLOOR_CENTS / 100).toFixed(2)})`);
  }
  const net = split.platformFeeCents - estimateStripeFeeCents(pretaxCents + taxCents);
  if (net < QUOTE_MIN_CONTRIBUTION_CENTS_DEFAULT) {
    failures.push(`${label} leaves the platform $${(net / 100).toFixed(2)} after the estimated Stripe fee (minimum $${(QUOTE_MIN_CONTRIBUTION_CENTS_DEFAULT / 100).toFixed(2)})`);
  }
}
assert.ok(checked >= 8, `priced outdoor lines checked: ${checked}`);

// A quote line for a crew still carries labor data, so the owner's price can be
// checked against the same floor.
for (const { service, item } of lines) {
  if (item.customQuote && item.family) {
    const labor = source.laborFor(item);
    if (!labor) failures.push(`${service} / ${item.name} is a sized quote with no labor data`);
  }
}

assert.deepEqual(failures, [], `outdoor labor floor:\n  ${failures.join('\n  ')}`);
console.log(`PASS catalog labor floor: ${checked} priced outdoor lines pay at least $${(CREW_FLOOR_CENTS / 100).toFixed(2)} per pro-hour and leave the platform at least $${(QUOTE_MIN_CONTRIBUTION_CENTS_DEFAULT / 100).toFixed(2)}`);

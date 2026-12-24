#!/usr/bin/env node
// Outdoor jobs are booked only in arrival windows that finish in daylight
// (backlog LONG-JOB-WINDOWS, started 2026-12-24 with the playset sizes).
//
// An eight-hour backyard build was bookable at 2 PM in December, with sunset
// a little after 5. The rule now lives once in the catalog
// (assets/js/booking-source-of-truth.js): a window's start plus the item's high
// hours per pro must be at or before the month's latest finish. This guard
// holds shut:
//
//   1. the latest-finish table is the earliest sunset of each month anywhere in
//      Texas on Central time, less a minute, rounded down to the quarter hour,
//      recomputed here with NOAA's General Solar Position Calculations
//      (scripts/lib/noaa-sun.mjs) for 2026 to 2028;
//   2. every outdoor item has a window that works on every day of the year, so
//      the rule never makes an item unbookable;
//   3. the server refuses a new booking, a quote request and a price check in a
//      window that does not fit, with a sentence naming the windows that work;
//      every other booking is untouched;
//   4. /book shows only the windows that fit, from the same catalog function;
//   5. the cart counts: quantities and every outdoor line add up, and a cart
//      no single visit can hold is told to book separate visits.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadBookingSource } from './lib/catalog-prices.mjs';
import { TEXAS_CENTRAL_TIME_PLACES, earliestSunsetInMonth, sunsetChicagoMinutes } from './lib/noaa-sun.mjs';
import { BOOKING_TIME_SLOTS, outdoorWindowProblem, outdoorWindowMessage } from '../api/booking/_booking-slots.js';
import { calculateBookingPricing } from '../api/_pricing.js';

const read = (rel) => readFileSync(rel, 'utf8').replace(/\r\n/g, '\n');
const source = loadBookingSource();
const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// ── 1. The table is NOAA's earliest Texas sunset, less a minute ─────────────
const AUSTIN = TEXAS_CENTRAL_TIME_PLACES.find((p) => p.name === 'Austin');
// Spot checks against the NOAA Solar Calculator for Austin: 5:34 PM CST on
// Dec 21, 2026 and 8:35 PM CDT on Jun 21, 2026.
assert.ok(Math.abs(sunsetChicagoMinutes({ year: 2026, month: 12, day: 21, ...AUSTIN }) - (17 * 60 + 34)) <= 2, 'Austin winter sunset');
assert.ok(Math.abs(sunsetChicagoMinutes({ year: 2026, month: 6, day: 21, ...AUSTIN }) - (20 * 60 + 35)) <= 2, 'Austin summer sunset');

const table = source.outdoorLatestFinish;
assert.ok(table && typeof table === 'object', 'the catalog has the latest-finish table');
for (let month = 1; month <= 12; month++) {
  let earliest = Infinity;
  for (const year of [2026, 2027, 2028]) {
    earliest = Math.min(earliest, earliestSunsetInMonth({ year, month, places: TEXAS_CENTRAL_TIME_PLACES }));
  }
  const expected = clock(Math.floor((earliest - 1) / 15) * 15);
  const key = String(month).padStart(2, '0');
  assert.equal(table[key], expected, `month ${key}: latest finish ${expected} (earliest sunset ${clock(earliest)})`);
}
assert.equal(Object.keys(table).length, 12);

// ── 2. Every outdoor item has a window on every day ─────────────────────────
const outdoor = [];
for (const [service, groups] of Object.entries(source.subcategories)) {
  for (const group of groups) for (const item of group.items || []) if (item.outdoor === true) outdoor.push({ service, item });
}
assert.ok(outdoor.length >= 8, 'the outdoor items are read');
for (const { item } of outdoor) {
  assert.ok(source.laborFor(item), `${item.name}: outdoor items carry labor data`);
  for (let month = 1; month <= 12; month++) {
    const date = `2027-${String(month).padStart(2, '0')}-15`;
    assert.ok(BOOKING_TIME_SLOTS.some((slot) => source.outdoorSlotFits(date, slot, item)), `${item.name} has a window in month ${month}`);
  }
}
// The rule itself: window start plus the high hours, at or before the finish.
const large = outdoor.find(({ item }) => item.name === 'Swing set or playset (manual says 4 to 8 hours)').item;
assert.deepEqual(BOOKING_TIME_SLOTS.filter((s) => source.outdoorSlotFits('2027-12-15', s, large)), ['8:00 AM – 10:00 AM']);
assert.deepEqual(BOOKING_TIME_SLOTS.filter((s) => source.outdoorSlotFits('2027-06-15', s, large)), ['8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM']);
const furniture = source.subcategories['Furniture Assembly'][0].items[0];
assert.ok(BOOKING_TIME_SLOTS.every((s) => source.outdoorSlotFits('2027-12-15', s, furniture)), 'an indoor item fits every window');

// ── 3. The server refuses a window that does not fit ────────────────────────
const NOW = new Date('2027-01-02T15:00:00Z');
const price = (service, name) => calculateBookingPricing({ zip: '78701', services: [service], itemsByService: { [service]: [{ name, qty: 1 }] } });
const refused = outdoorWindowProblem({ pricing: price('Outdoor & Playsets', large.name), date: '2027-01-12', time: '2:00 PM – 4:00 PM', now: NOW });
assert.equal(refused?.code, 'OUTDOOR_DAYLIGHT_WINDOW');
assert.deepEqual(refused.allowedWindows, ['8:00 AM – 10:00 AM']);
assert.equal(refused.error, `For ${large.name}, choose the 8:00 AM – 10:00 AM window, or another day.`);
assert.equal(outdoorWindowProblem({ pricing: price('Outdoor & Playsets', large.name), date: '2027-01-12', time: '8:00 AM – 10:00 AM', now: NOW }), null, 'the morning window is taken');
const quote = outdoorWindowProblem({ pricing: price('Outdoor & Playsets', 'Playset, two pros (manual says 9 hours or more): custom quote'), date: '2027-01-12', time: '12:00 PM – 2:00 PM', now: NOW });
assert.equal(quote?.code, 'OUTDOOR_DAYLIGHT_WINDOW', 'a quote request holds the same windows');
assert.equal(outdoorWindowProblem({ pricing: price('Furniture Assembly', furniture.name), date: '2027-01-12', time: '6:00 PM – 8:00 PM', now: NOW }), null, 'an indoor booking is untouched');
assert.equal(outdoorWindowMessage('Trampoline assembly (15 ft+)', []), 'For Trampoline assembly (15 ft+), choose another day.');
assert.equal(outdoorWindowMessage('X', ['8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM']), 'For X, choose 8:00 AM – 10:00 AM or 10:00 AM – 12:00 PM, or another day.');

const bookingApi = read('api/booking.js');
assert.match(bookingApi, /const daylightProblem = outdoorWindowProblem\(\{ pricing: pricingWithPromo, date, time \}\);/, 'api/booking.js checks the window');
assert.match(bookingApi, /\n  if \(daylightProblem\) \{\n    return res\.status\(400\)\.json\(\{ error: daylightProblem\.error, code: daylightProblem\.code, allowedWindows: daylightProblem\.allowedWindows \}\);/, 'a window that does not fit is refused, naming the windows that work');
assert.ok(bookingApi.indexOf('outdoorWindowProblem({') < bookingApi.indexOf(".from('bookings').insert"), 'the window is checked before the booking is saved');
assert.match(read('api/booking/_checkout.js'), /outdoorWindowProblem\(\{ pricing: p, date, time/, 'the price check holds the same windows');

// ── 4. /book shows only the windows that fit ────────────────────────────────
const book = read('book.html');
assert.match(book, /if \(!outdoorSlotFitsCart\(isoDate, slot\)\) return false;/, 'every window list on /book reads the outdoor rule');
assert.match(book, /var fits = AAE_BOOKING_SOURCE\.outdoorCartFits;/, '/book uses the catalog rule, not its own');
assert.match(book, /lines\.push\(\{ item: findCatalogItem\(svc, line\.name\), qty: line\.qty \}\);/, '/book counts each line with its quantity');
assert.doesNotMatch(book, /'\+NO_WINDOWS_LEFT\+'|esc\(NO_WINDOWS_LEFT\)/, 'every empty window list goes through noWindowsSentence');
const bookSlots = book.match(/var TIME_SLOTS = \[([^\]]+)\]/);
if (bookSlots) {
  const slots = [...bookSlots[1].matchAll(/'([^']+)'/g)].map((m) => m[1].replace(/\\u2013/g, '–'));
  assert.equal(slots.length, BOOKING_TIME_SLOTS.length, '/book and the server list the same windows');
}

// ── 5. The cart counts, quantities included ─────────────────────────────────
const cart = (lines) => calculateBookingPricing({ zip: '78701', services: ['Outdoor & Playsets'], itemsByService: { 'Outdoor & Playsets': lines } });
const twoLarge = outdoorWindowProblem({ pricing: cart([{ name: large.name, qty: 2 }]), date: '2027-12-10', time: '8:00 AM – 10:00 AM', now: NOW });
assert.equal(twoLarge?.code, 'OUTDOOR_DAYLIGHT_WINDOW', 'two of the 4 to 8 hour size are not one morning');
assert.equal(twoLarge.error, source.outdoorTooLongForOneVisit, 'more than any day holds: book separate visits');
assert.deepEqual(twoLarge.allowedWindows, []);
const trampoline = outdoor.find(({ item }) => item.name === 'Trampoline assembly (15 ft+)').item;
const mixed = outdoorWindowProblem({ pricing: cart([{ name: large.name, qty: 1 }, { name: trampoline.name, qty: 1 }]), date: '2027-12-10', time: '8:00 AM – 10:00 AM', now: NOW });
assert.equal(mixed?.code, 'OUTDOOR_DAYLIGHT_WINDOW', 'the 4 to 8 hour size plus a 15 ft trampoline do not fit a December day');
const small = 'Swing set, playset or playhouse (manual says up to 3 hours)';
const twoSmall = outdoorWindowProblem({ pricing: cart([{ name: small, qty: 2 }]), date: '2027-06-10', time: '2:00 PM – 4:00 PM', now: NOW });
assert.equal(twoSmall?.code, 'OUTDOOR_DAYLIGHT_WINDOW', 'two of the 3 hour size need 6.5 hours, not a 2 PM start');
assert.ok(twoSmall.allowedWindows.length > 0 && twoSmall.error.startsWith('For '), 'a cart that fits some window names the windows');
assert.equal(outdoorWindowProblem({ pricing: cart([{ name: small, qty: 2 }]), date: '2027-06-10', time: '8:00 AM – 10:00 AM', now: NOW }), null, 'and the morning takes it');
assert.equal(source.outdoorCartHours([{ item: large, qty: 2 }]), 2 * source.laborFor(large).highHours);
assert.equal(source.outdoorSlotFits('2027-12-15', '8:00 AM – 10:00 AM', large, 2), false, 'the item check counts the quantity too');
assert.equal(source.outdoorCartFitsOneVisit([{ item: large, qty: 1 }], BOOKING_TIME_SLOTS[0]), true);

console.log(`PASS long job windows: NOAA latest-finish table for 12 months, ${outdoor.length} outdoor items each bookable every month, server refusal names the windows that work, /book reads the same rule`);

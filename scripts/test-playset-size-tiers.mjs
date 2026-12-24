#!/usr/bin/env node
// Playsets are sold by size (backlog PLAYSET-SIZE-TIERS, 2026-12-24).
//
// One flat $349 line covered a two-hour metal swing set and a fourteen-hour
// wooden fort that needs two pros, so the large sets went out at a pay no Easer
// would take. The catalog now sells playsets by the assembly hours printed on
// the manual. This guard holds that shut:
//
//   - the flat line never comes back, and a booking naming it is refused;
//   - the sizes are contiguous by printed hours, and 9 hours or more is two
//     pros, sold only as a quote while crew payouts are manual;
//   - every playset page, the pricing page and llms-full.txt show the catalog's
//     sizes and prices; each page's duration FAQ is the catalog's hoursText;
//   - the recruiting pay example is the catalog's per-pro pay.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { loadBookingSource } from './lib/catalog-prices.mjs';
import { calculateBookingPricing } from '../api/_pricing.js';
import { SERVICE_CALL_ZONES, getPlatformFeePct } from '../api/_source-of-truth.js';
import { PLAYSET_SIZES, PLAYSET_SITE_LINE, playsetHoursAnswer, SERVICES } from './build-flagship-service-pages.mjs';

const price = (name) => calculateBookingPricing({ zip: '78701', services: ['Outdoor & Playsets'], itemsByService: { 'Outdoor & Playsets': [{ name, qty: 1 }] } });
const read = (rel) => readFileSync(rel, 'utf8').replace(/\r\n/g, '\n');
const SERVICE = 'Outdoor & Playsets';
const GROUP = 'Playsets & Backyard Structures';
const RETIRED = 'Swing set / backyard playset assembly';
const source = loadBookingSource();
const group = source.subcategories[SERVICE].find((g) => g.group === GROUP);
assert.ok(group, `${GROUP} exists`);
const items = [...source.subcategories[SERVICE]].flatMap((g) => [...(g.items || [])]);

// ── The flat line never comes back ──────────────────────────────────────────
assert.ok(!items.some((item) => item.name === RETIRED), 'the flat playset line is not sold');
assert.ok(!items.some((item) => /^Swing set \/ /i.test(item.name)), 'no flat swing set line under another spelling');
const retired = (source.retiredItems || []).find((r) => r.service === SERVICE && r.name === RETIRED);
assert.ok(retired, 'the flat line is kept readable as a retired item');
assert.equal(retired.chooseFrom, GROUP, '/book opens the size section for the retired line');
assert.match(retired.message, /size/i, 'the refusal tells the customer to choose a size');
assert.ok(!('price' in retired), 'a retired item carries no price, so no reader counts it as sold');
for (const alias of source.itemAliases || []) assert.ok(!('price' in alias), 'an alias carries no price');

const refused = price(RETIRED);
assert.equal(refused.retiredItems?.length, 1, 'pricing names the retired line');
assert.equal(refused.retiredItems[0].message, retired.message);
const bookingApi = read('api/booking.js');
assert.match(bookingApi, /code: 'ITEM_RETIRED'/, 'a new booking naming the retired line is refused');
assert.match(read('api/booking/promo-preview.js'), /code: 'ITEM_RETIRED'/, 'the price preview refuses it too');

// Old names that still mean a current item resolve, at the current price.
const sandbox = price('Sandbox / outdoor playhouse');
assert.deepEqual(sandbox.invalidItems || [], [], 'the old sandbox name still prices');
assert.equal(sandbox.normalizedItems[SERVICE][0].name, 'Sandbox or small playhouse (manual says up to 2 hours)');
const anchoring = items.find((item) => /^Anchoring\b/.test(item.name));
assert.equal(anchoring.name, 'Anchoring (anchor kit not included)', 'the anchoring add-on says the kit is not included');

// ── Sizes: contiguous, and 9 hours or more is two pros ──────────────────────
const sizes = items.filter((item) => item.family === 'playset').sort((a, b) => a.printedHours[0] - b.printedHours[0]);
assert.ok(sizes.length >= 3, 'playsets are sold in sizes');
for (let i = 1; i < sizes.length; i++) {
  assert.equal(sizes[i].printedHours[0], sizes[i - 1].printedHours[1] + 1,
    `${sizes[i].name} starts the hour after ${sizes[i - 1].name} ends`);
}
assert.equal(sizes.at(-1).openEnded, true, 'the largest size has no upper bound');
for (const size of sizes) {
  const labor = source.laborFor(size);
  assert.ok(labor, `${size.name} has labor data`);
  if (size.printedHours[0] >= 9) {
    assert.ok(labor.crew >= 2, `${size.name}: 9 hours or more on the manual is two pros`);
    assert.equal(size.customQuote, true, `${size.name}: a two-pro size is a quote until crew payouts are automatic`);
  } else {
    assert.equal(labor.crew, 1, `${size.name}: up to 8 hours is one pro`);
    assert.ok(size.price > 0 && !size.customQuote, `${size.name} is sold instantly`);
  }
  assert.ok(size.outdoor === true && size.blurb, `${size.name} is outdoor and has a blurb`);
  assert.match(size.name, /\(manual says [^)]+\)/, `${size.name} names the hours on the manual`);
}
const twoPro = price(sizes.at(-1).name);
assert.equal(twoPro.requiredCrewSize, 2, 'a cart with the two-pro size needs two pros');
const onePro = price(sizes[0].name);
assert.equal(onePro.requiredCrewSize, 1);
assert.match(bookingApi, /required_crew_size: pricingWithPromo\.requiredCrewSize \|\| 1/, 'a booking snapshots its crew');

// ── The generator reads the catalog ─────────────────────────────────────────
// The catalog is read in its own vm realm: compare plain arrays.
assert.deepEqual([...PLAYSET_SIZES].map((s) => s.name), [...items].filter((i) => i.family && Array.isArray(i.printedHours))
  .sort((a, b) => a.printedHours[0] - b.printedHours[0]).map((i) => i.name), 'page sizes are the catalog sizes');
for (const size of PLAYSET_SIZES) {
  const item = items.find((i) => i.name === size.name);
  assert.equal(size.hours, source.hoursText(item), `${size.name}: page hours are hoursText`);
  assert.equal(size.price, item.customQuote ? null : item.price, `${size.name}: page price is the catalog price`);
}
const fromPrice = Math.min(...sizes.filter((s) => s.price > 0).map((s) => s.price));
const cfg = SERVICES.find((s) => s.prefix === 'playset-assembly');
assert.equal(cfg.fromPrice, `$${fromPrice}`, 'the playset pages start at the smallest playset size');
const hoursAnswer = playsetHoursAnswer();
assert.match(hoursAnswer, /printed on the instruction manual/, 'the FAQ sends readers to the manual');

// ── Every playset page ──────────────────────────────────────────────────────
const pages = readdirSync('.').filter((f) => /^playset-assembly-[a-z-]+-tx\.html$/.test(f));
assert.equal(pages.length, 54, 'every Texas market has a playset page');
const htmlText = (s) => s.replace(/&amp;/g, '&');
for (const page of pages) {
  const html = read(page);
  assert.ok(!html.includes('$349'), `${page}: the flat $349 price is gone`);
  assert.ok(!html.includes('Swing Set / Backyard Playset'), `${page}: the flat line is gone`);
  assert.ok(html.includes(`From $${fromPrice}`), `${page}: From $${fromPrice}`);
  const table = html.match(/<div class="fa-size-table"[\s\S]*?<\/table>[\s\S]*?<\/div>/);
  assert.ok(table, `${page}: size table`);
  const rows = [...table[0].matchAll(/<tr><td[^>]*>([^<]+)<\/td><td[^>]*>([^<]+)<\/td><td[^>]*>([^<]+)<\/td><\/tr>/g)]
    .map((m) => [htmlText(m[1]), htmlText(m[2]), m[3]]);
  assert.deepEqual(rows, [...PLAYSET_SIZES].map((s) => [s.label, s.hours, s.price == null ? 'Custom quote' : `$${s.price}`]), `${page}: size rows equal the catalog`);
  assert.ok(table[0].includes(PLAYSET_SITE_LINE), `${page}: the site line`);
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const faq = blocks.find((b) => b['@type'] === 'FAQPage');
  const duration = faq.mainEntity.find((q) => q.name === 'How long does a playset take?');
  assert.ok(duration, `${page}: the duration FAQ is in the schema`);
  assert.equal(duration.acceptedAnswer.text, hoursAnswer, `${page}: the duration FAQ is the catalog hoursText`);
  assert.ok(html.includes(`<div class="fa-faq-a">${hoursAnswer}</div>`), `${page}: the visible duration FAQ matches the schema`);
  const offers = blocks.find((b) => b['@type'] === 'Service').hasOfferCatalog.itemListElement;
  for (const size of PLAYSET_SIZES) {
    const matching = offers.filter((o) => o.name === size.label);
    assert.equal(matching.length, 1, `${page}: one Offer for ${size.label}`);
    if (size.price != null) {
      assert.equal(matching[0].price, String(size.price), `${page}: ${size.label} Offer price`);
      assert.equal(matching[0].priceCurrency, 'USD');
    } else {
      assert.ok(!('price' in matching[0]), `${page}: the quote size has no Offer price`);
    }
  }
}

// The location generator runs first in build:services; its playset rows and
// title price are read from the catalog, never typed in (Articles 1 and 3).
const locationGen = read('scripts/generate-location-pages.js');
assert.match(locationGen, /titleFromPrice: PLAYSET_FROM_PRICE,/, 'generate-location-pages.js: the title price comes from the catalog');
assert.match(locationGen, /\.\.\.PLAYSET_SIZE_ROWS,/, 'generate-location-pages.js: the size rows come from the catalog');
assert.match(locationGen, /loadBookingSource\(ROOT\)/, 'generate-location-pages.js reads the booking catalog');
assert.ok(!/manual says[^']*', price: '/.test(locationGen), 'generate-location-pages.js: no playset size typed in with its own price');
// Anchoring is the add-on with the customer's kit (tools only), never implied.
for (const page of pages) {
  const html = read(page);
  assert.ok(!/anchored safe|anchor per the instructions/.test(html), `${page}: anchoring is not promised without the add-on`);
}

// ── pricing.html and llms-full.txt ──────────────────────────────────────────
const pricing = read('pricing.html');
assert.ok(!/Swing set \/ playset/.test(pricing) && !pricing.includes('$349'), 'pricing.html: the flat line is gone');
for (const size of PLAYSET_SIZES) {
  const price = size.price == null ? '<strong class="range">Custom quote</strong>' : `<strong>$${size.price}</strong>`;
  assert.ok(pricing.includes(`<li><span>${size.label}</span>${price}</li>`), `pricing.html row for ${size.label}`);
}
const llms = read('llms-full.txt');
assert.ok(!llms.includes(RETIRED), 'llms-full.txt: the flat line is gone');
for (const size of PLAYSET_SIZES.filter((s) => s.price != null)) {
  assert.ok(llms.includes(`- ${size.name}: $${size.price}\n`), `llms-full.txt row for ${size.name}`);
}

// ── Recruiting pay: per pro, per job, from the catalog ──────────────────────
const example = items.find((i) => i.name === 'Swing set or playset (manual says 4 to 8 hours)');
const share = 100 - getPlatformFeePct(false);
const jobCents = Math.round(example.price * 100) + SERVICE_CALL_ZONES.austin_core.fee;
const perPro = Math.floor(Math.round(jobCents * share / 100) / Math.max(1, example.crew || 1));
const money = (c) => (c % 100 === 0 ? `$${c / 100}` : `$${(c / 100).toFixed(2)}`);
const recruitPages = ['become-an-easer.html', ...readdirSync('.').filter((f) => /^easer-jobs-[a-z-]+-tx\.html$/.test(f))];
assert.equal(recruitPages.length, 55);
for (const page of recruitPages) {
  const html = read(page);
  assert.ok(html.includes(`<li><div class="job">Wooden swing set, one pro</div><div class="earn"><small>You earn</small>${money(perPro)}</div></li>`),
    `${page}: the swing set pay is the catalog's per-pro pay ${money(perPro)}`);
  assert.ok(!html.includes('Backyard swing set</div>'), `${page}: the flat-line pay example is gone`);
}
assert.match(read('scripts/generate-easer-recruit-pages.js'), /Swing set or playset \(manual says 4 to 8 hours\)/);
assert.match(read('.claude/skills/aae-easer-recruiting-post/scripts/pay_examples.mjs'), /earnPerPro/);

// ── /book: the size section ─────────────────────────────────────────────────
const book = read('book.html');
assert.match(book, /'Playsets & Backyard Structures': 'Pick the size by the hours printed on the manual\. Add the brand and model in the details\.'/);
assert.match(book, /function retiredCatalogItem\(svc, itemName\)/, '/book knows the retired line');
assert.match(book, /function catalogAliasTarget\(svc, itemName\)/, '/book resolves old names');
assert.match(book, /AAE_BOOKING_SOURCE\.hoursText\(item\)/, '/book shows each item\'s time');

console.log(`PASS playset size tiers: ${sizes.length} playset sizes contiguous by printed hours, 9+ hours two pros by quote, ${pages.length} pages, pricing, llms and ${recruitPages.length} recruiting pages equal the catalog`);

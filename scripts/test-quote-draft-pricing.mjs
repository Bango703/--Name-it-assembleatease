#!/usr/bin/env node
// The price of a quote draft (api/booking/_quote-draft.js, design 2026-12-19
// section 3 "The pricer"; PR 2).
//
// The model never sets a price. priceQuoteDraft is the one place an agent
// proposal gets its numbers, with the helpers checkout and the owner's quote
// already use. Holds shut:
//   1. The X16 request (Fitness Equipment > Incline trainer treadmill
//      (NordicTrack X-series) x1, an Austin ZIP): 30400 / 2508 / 32908, Easer
//      21280, exactly what /book charges for the same cart.
//   2. With the 10% first-booking promo, resolved by the real promo resolver
//      and applied as checkout applies it: 27410 / 2261 / 29671, Easer 19187.
//   3. Labor is priced at the flat standard fee through customerQuoteForEarnings,
//      even when the stepped schedule is on; the Easer's share of the labor is
//      what the labor estimate pays.
//   4. Unknown, misspelled, custom-quote and add-on-only lines are refused,
//      never dropped; bad hours, crew and quantities are refused.
//   5. Caps: lines, quantity, hours, crew, the $25,000 total.
//   6. The profit floor and the crew floor are computed and flagged, never
//      silently passed; the crew floor counts the labor's own crew and hours
//      when the model states fewer.
//   7. No rate, fee percent or tax rate is written in the pricer.
//   8. A service name written with other spaces is priced under the
//      catalog's name, never dropped; an unknown service is an error; the
//      same item on two lines is one line (at most 99 in all), as /book
//      merges it; every error has an owner form without instructions to the
//      model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  priceQuoteDraft, priceColumns, quoteCatalogPricing, quotePricingZip, laborRateCents, marketPosition,
  LABOR_RATE_BAND_CENTS, CREW_FLOOR_CENTS, QUOTE_DRAFT_LIMITS, MARKET_CEILING_PCT, formatCents,
} from '../api/booking/_quote-draft.js';
import { calculateBookingPricing } from '../api/_pricing.js';
import { resolveBookingPromotion, applyPromotionToPricing } from '../api/_promotions.js';
import { customerQuoteForEarnings } from '../api/booking/_quote-offers.js';
import { SALES_TAX_RATE, computeBookingSplit, getPlatformFeePct, estimateStripeFeeCents } from '../api/_source-of-truth.js';
import { leadPricer } from '../api/_quote-agent.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

const ZIP = '78701';
const X16 = Object.freeze({ service: 'Fitness Equipment', item: 'Incline trainer treadmill (NordicTrack X-series)', qty: 1 });
const NOW = Date.parse('2026-12-21T18:00:00Z');
const ENV = Object.freeze({});
const PROMO_SETTINGS = Object.freeze({
  promoEnabled: true, promoCode: 'WELCOME10', promoTitle: 'Welcome', promoLabel: '10% off your first booking',
  promoDiscountType: 'percent', promoDiscountPct: 10, promoDiscountCents: 0, firstBookingOnly: true,
});
// A database with no earlier bookings under the email (the first-booking check).
const firstTimer = () => ({
  from(table) {
    assert.equal(table, 'bookings', 'the promo check reads bookings only');
    const q = { select() { return q; }, ilike() { return Promise.resolve({ count: 0, error: null }); } };
    return q;
  },
});

await check('X16: the checkout price to the cent, and the Easer\'s share from the same split', () => {
  const priced = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], env: ENV, now: NOW });
  assert.equal(priced.ok, true, JSON.stringify(priced.errors));
  assert.equal(priced.subtotalCents, 30400);
  assert.equal(priced.taxCents, 2508);
  assert.equal(priced.totalCents, 32908);
  assert.equal(priced.easerDueCents, 21280);
  assert.equal(priced.platformFeeCents, 30400 - 21280);
  assert.equal(priced.catalog.serviceCallFeeCents, 500, 'the service-call fee is in the price, as at checkout');
  assert.equal(priced.zipAssumed, false);
  assert.deepEqual(priced.lines.map((l) => [l.service, l.item, l.qty, l.lineTotalCents]), [[X16.service, X16.item, 1, 29900]]);
  // Checkout's own engine, for the same cart.
  const checkout = calculateBookingPricing({ services: [X16.service], itemsByService: { [X16.service]: [{ name: X16.item, qty: 1 }] }, zip: ZIP });
  assert.equal(checkout.taxableSubtotalCents, priced.subtotalCents);
  assert.equal(checkout.taxCents, priced.taxCents);
  assert.equal(checkout.taxableSubtotalCents + checkout.taxCents, priced.totalCents);
  const split = computeBookingSplit(priced.totalCents, false, { taxCents: priced.taxCents });
  assert.equal(split.assemblerDueCents, priced.easerDueCents);
  assert.equal(priced.feePct, getPlatformFeePct(false));
  assert.equal(priced.estCardFeeCents, estimateStripeFeeCents(priced.totalCents));
  assert.equal(priced.contributionCents, priced.platformFeeCents - priced.estCardFeeCents);
  assert.equal(formatCents(priced.totalCents), '$329.08');
});

await check('X16 with the 10% first-booking promo: the real resolver, applied as checkout applies it', async () => {
  const catalog = quoteCatalogPricing({ zip: ZIP, catalogLines: [X16] });
  const promo = await resolveBookingPromotion({ promoCode: 'WELCOME10', email: 'first.timer@example.com', pricing: catalog.pricing, isQuoteRequest: false, sb: firstTimer(), promoSettings: PROMO_SETTINGS });
  assert.equal(promo.applied, true);
  assert.equal(promo.discountCents, 2990);
  const priced = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], promo, env: ENV, now: NOW });
  assert.equal(priced.subtotalCents, 27410);
  assert.equal(priced.taxCents, 2261);
  assert.equal(priced.totalCents, 29671);
  assert.equal(priced.easerDueCents, 19187);
  assert.equal(priced.promoCode, 'WELCOME10');
  assert.equal(priced.promoDiscountCents, 2990);
  const checkout = applyPromotionToPricing(catalog.pricing, promo);
  assert.equal(checkout.taxableSubtotalCents + checkout.taxCents, priced.totalCents, 'the same as /book with the code');
  // The agent's own pricer resolves the same promo for a contact-form lead.
  const pricer = leadPricer(firstTimer(), { source: 'contact_form', zip: ZIP, contact: { email: 'first.timer@example.com' } }, { env: ENV, now: NOW, promoSettings: { settings: PROMO_SETTINGS } });
  const viaAgent = await pricer.price({ catalogLines: [X16], labor: null, crewSize: 2, onsiteMinutesHigh: 120 });
  assert.deepEqual([viaAgent.subtotalCents, viaAgent.taxCents, viaAgent.totalCents, viaAgent.easerDueCents], [27410, 2261, 29671, 19187]);
  // A booking quote request is not eligible (promos never apply to quote requests).
  const bookingQuote = leadPricer(firstTimer(), { source: 'booking_quote', zip: ZIP, contact: { email: 'first.timer@example.com' } }, { env: ENV, now: NOW, promoSettings: { settings: PROMO_SETTINGS } });
  const noPromo = await bookingQuote.price({ catalogLines: [X16], labor: null, crewSize: null, onsiteMinutesHigh: null });
  assert.equal(noPromo.totalCents, 32908);
  assert.equal(noPromo.promoCode, null);
  // Labor never gets the promo.
  const withLabor = await pricer.price({ catalogLines: [X16], labor: { hours: 1, crew: 1 }, crewSize: 1, onsiteMinutesHigh: 120 });
  assert.equal(withLabor.promoCode, null);
  assert.equal(withLabor.promoDiscountCents, 0);
});

await check('labor: the flat standard fee through customerQuoteForEarnings, never the stepped schedule', () => {
  for (const env of [{}, { QUOTE_FEE_SCHEDULE: 'stepped' }]) {
    const priced = priceQuoteDraft({ zip: ZIP, labor: { hours: 2, crew: 2 }, crewSize: 2, onsiteMinutesHigh: 120, env, now: NOW });
    assert.equal(priced.ok, true, JSON.stringify(priced.errors));
    const rate = laborRateCents(env);
    assert.equal(rate, LABOR_RATE_BAND_CENTS.default);
    const earnings = 2 * 2 * rate;
    const expected = customerQuoteForEarnings(earnings, { feePct: getPlatformFeePct(false), env });
    assert.equal(priced.labor.earningsCents, earnings);
    assert.equal(priced.labor.subtotalCents, expected.subtotalCents);
    assert.equal(priced.subtotalCents, expected.subtotalCents);
    assert.equal(priced.taxCents, Math.round(priced.subtotalCents * SALES_TAX_RATE));
    assert.ok(priced.easerDueCents >= earnings, 'the Easer is paid at least the labor estimate');
    assert.ok(priced.easerDueCents - earnings <= 1, 'and not more than a cent over it');
    assert.equal(priced.feePct, getPlatformFeePct(false));
    assert.equal(priced.catalog, null, 'no service-call fee on labor alone');
  }
  // The rate stays inside the owner's band whatever the flag says.
  assert.equal(laborRateCents({ QUOTE_AGENT_LABOR_RATE_CENTS: '100' }), LABOR_RATE_BAND_CENTS.min);
  assert.equal(laborRateCents({ QUOTE_AGENT_LABOR_RATE_CENTS: '99999' }), LABOR_RATE_BAND_CENTS.max);
  assert.equal(laborRateCents({ QUOTE_AGENT_LABOR_RATE_CENTS: '6000' }), 6000);
  // Catalog plus labor: one tax on the whole subtotal, the split on the whole.
  const mixed = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], labor: { hours: 1, crew: 1 }, crewSize: 2, onsiteMinutesHigh: 150, env: ENV, now: NOW });
  assert.equal(mixed.subtotalCents, 30400 + mixed.labor.subtotalCents);
  assert.equal(mixed.taxCents, Math.round(mixed.subtotalCents * SALES_TAX_RATE));
  assert.equal(mixed.easerDueCents, computeBookingSplit(mixed.totalCents, false, { taxCents: mixed.taxCents }).assemblerDueCents);
});

await check('unknown, misspelled, custom-quote and add-on-only lines are refused, never dropped', () => {
  const unknown = priceQuoteDraft({ zip: ZIP, catalogLines: [X16, { service: 'Fitness Equipment', item: 'Incline trainer treadmil', qty: 1 }], env: ENV });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => /Not in the catalog/.test(e)), unknown.errors.join(' | '));
  const service = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, service: 'Fitness' }], env: ENV });
  assert.equal(service.ok, false);
  const nothing = priceQuoteDraft({ zip: ZIP, catalogLines: [], labor: null, env: ENV });
  assert.equal(nothing.ok, false);
  assert.match(nothing.errors.join(' '), /Nothing to price/);
  for (const qty of [0, -1, 1.5, 100, '2']) {
    const bad = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, qty }], env: ENV });
    if (qty === '2') { assert.equal(bad.ok, true, 'a numeric string quantity is read as the number'); continue; }
    assert.equal(bad.ok, false, `qty ${qty}`);
  }
  // A custom-quote item has no fixed price: labor, never a $0 line.
  const custom = priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Fitness Equipment', item: 'Multi-station gym', qty: 1 }], env: ENV });
  assert.equal(custom.ok, false);
  assert.match(custom.errors.join(' '), /no fixed price\. Price it as labor/);
  // An add-on is booked with a main item, as at checkout.
  const addOnOnly = priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Office Assembly', item: 'Cable management / cord routing', qty: 1 }], env: ENV });
  assert.equal(addOnOnly.ok, false);
  assert.match(addOnOnly.errors.join(' '), /Add-on items are booked with a main item/);
  // Names match exactly as the catalog writes them; only a hyphen for an en dash is forgiven.
  assert.equal(priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, item: X16.item.toUpperCase() }], env: ENV }).ok, false);
  const dash = priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Office Assembly', item: 'File cabinet (2-4 drawer)', qty: 1 }], env: ENV });
  const enDash = priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Office Assembly', item: 'File cabinet (2\u20134 drawer)', qty: 1 }], env: ENV });
  assert.equal(dash.ok, true);
  assert.equal(dash.totalCents, enDash.totalCents);
});

await check('caps: lines, hours, crew, minutes and the $25,000 total', () => {
  const many = Array.from({ length: QUOTE_DRAFT_LIMITS.maxLines + 1 }, () => X16);
  assert.equal(priceQuoteDraft({ zip: ZIP, catalogLines: many, env: ENV }).ok, false);
  for (const labor of [{ hours: 0.25, crew: 1 }, { hours: 24.5, crew: 1 }, { hours: 1.3, crew: 1 }, { hours: 2, crew: 0 }, { hours: 2, crew: 5 }, { hours: 2, crew: 1.5 }]) {
    assert.equal(priceQuoteDraft({ zip: ZIP, labor, env: ENV }).ok, false, JSON.stringify(labor));
  }
  assert.equal(priceQuoteDraft({ zip: ZIP, labor: { hours: 0.5, crew: 1 }, env: ENV }).ok, true);
  assert.equal(priceQuoteDraft({ zip: ZIP, catalogLines: [X16], crewSize: 5, env: ENV }).ok, false, 'people on site 1 to 4');
  assert.equal(priceQuoteDraft({ zip: ZIP, catalogLines: [X16], onsiteMinutesHigh: 24 * 60 + 1, env: ENV }).ok, false);
  const huge = priceQuoteDraft({ zip: ZIP, labor: { hours: 24, crew: 4 }, env: { QUOTE_AGENT_LABOR_RATE_CENTS: '6500' } });
  assert.equal(huge.ok, true, 'a 96 person-hour job is under the cap');
  const over = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, qty: 99 }], env: ENV });
  assert.equal(over.ok, false);
  assert.match(over.errors.join(' '), /\$25,000/);
  assert.match(over.ownerErrors.join(' '), /\$25,000/);
});

await check('a line is never dropped: spaces in a service name, an unknown service, the same item twice', () => {
  const SOFA = { service: 'Furniture Assembly', item: 'Sofa (2\u20133 seat, standard)', qty: 1 };
  const both = priceQuoteDraft({ zip: ZIP, catalogLines: [X16, SOFA], env: ENV });
  assert.equal(both.ok, true, JSON.stringify(both.errors));
  // The same cart with the service written with a no-break space, a doubled
  // space or a trailing space: the same lines and the same total, never X16 alone.
  for (const service of ['Furniture\u00a0Assembly', 'Furniture  Assembly', ' Furniture Assembly ']) {
    const spaced = priceQuoteDraft({ zip: ZIP, catalogLines: [X16, { ...SOFA, service }], env: ENV });
    assert.equal(spaced.ok, true, `${JSON.stringify(service)}: ${JSON.stringify(spaced.errors)}`);
    assert.equal(spaced.lines.length, 2, JSON.stringify(service));
    assert.equal(spaced.totalCents, both.totalCents, JSON.stringify(service));
    assert.equal(spaced.lines[1].service, 'Furniture Assembly', 'stored under the catalog\'s name');
  }
  // With labor, a misspelled service is an error, never labor alone.
  const laborOnly = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, service: 'Fitness\u00a0Equipment' }], labor: { hours: 1, crew: 1 }, env: ENV });
  assert.equal(laborOnly.ok, true);
  assert.equal(laborOnly.lines.length, 1, 'the treadmill line is priced');
  const unknown = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, service: 'Fitness Gear' }], labor: { hours: 1, crew: 1 }, env: ENV });
  assert.equal(unknown.ok, false, 'an unknown service is refused, never priced as labor alone');
  assert.match(unknown.errors.join(' '), /Not in the catalog: the service "Fitness Gear"/);
  assert.deepEqual(unknown.ownerErrors, ['"Fitness Gear" is not a service in the catalog.']);
  // The same item on two lines: one line, quantities added, as /book merges it.
  const CHAIR = { service: 'Furniture Assembly', item: 'Accent chair / armchair', qty: 1 };
  const twice = priceQuoteDraft({ zip: ZIP, catalogLines: [CHAIR, { ...CHAIR, item: 'Accent  chair / armchair' }], env: ENV });
  const once = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...CHAIR, qty: 2 }], env: ENV });
  assert.equal(twice.ok, true);
  assert.equal(twice.lines.length, 1);
  assert.equal(twice.lines[0].qty, 2);
  assert.equal(twice.totalCents, once.totalCents);
  // More than 99 in all is refused, never priced above what checkout charges.
  const tooMany = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...CHAIR, qty: 60 }, { ...CHAIR, qty: 60 }], env: ENV });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.errors.join(' '), /at most 99 in all/);
  // Every engine line comes back priced or refused (the coverage check).
  const coverage = quoteCatalogPricing({ zip: ZIP, catalogLines: [X16, SOFA, CHAIR] });
  assert.equal(coverage.lines.length + coverage.errors.length, 3);
  // The owner's form of each error carries no instruction to the model.
  const notInCatalog = priceQuoteDraft({ zip: ZIP, catalogLines: [{ ...X16, item: 'Retired treadmill' }], env: ENV });
  assert.match(notInCatalog.errors.join(' '), /Use the exact name match_catalog returns/);
  assert.equal(notInCatalog.ownerErrors.length, notInCatalog.errors.length);
  for (const bad of [notInCatalog, unknown, tooMany,
    priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Fitness Equipment', item: 'Multi-station gym', qty: 1 }], env: ENV }),
    priceQuoteDraft({ zip: ZIP, catalogLines: [{ service: 'Office Assembly', item: 'Cable management / cord routing', qty: 1 }], env: ENV }),
    priceQuoteDraft({ zip: ZIP, labor: { hours: 0.25, crew: 9 }, env: ENV })]) {
    assert.equal(bad.ok, false);
    assert.equal(bad.ownerErrors.length, bad.errors.length);
    assert.doesNotMatch(bad.ownerErrors.join(' '), /match_catalog|Price it as labor|Add the main item|Use the exact|must be/i, bad.ownerErrors.join(' | '));
  }
});

await check('the profit floor and the crew floor are computed and flagged', () => {
  const two = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], crewSize: 2, onsiteMinutesHigh: 120, env: ENV });
  assert.equal(two.perPersonHourCents, Math.round(21280 / (2 * 2)));
  assert.equal(two.meetsCrewFloor, true);
  assert.equal(two.crewFloorCents, CREW_FLOOR_CENTS);
  const long = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], crewSize: 2, onsiteMinutesHigh: 300, env: ENV });
  assert.equal(long.meetsCrewFloor, false);
  assert.ok(long.flags.includes('under_priced_for_crew'));
  // Labor for two people over four hours is two people on site for four
  // hours, whatever crew_size and the time range say: stating fewer never
  // raises the pay per person-hour.
  const understated = priceQuoteDraft({ zip: ZIP, labor: { hours: 4, crew: 2 }, crewSize: 1, onsiteMinutesHigh: 30, env: ENV });
  const stated = priceQuoteDraft({ zip: ZIP, labor: { hours: 4, crew: 2 }, crewSize: 2, onsiteMinutesHigh: 240, env: ENV });
  assert.equal(understated.crewSize, 2);
  assert.equal(understated.onsiteMinutesHigh, 240);
  assert.equal(understated.perPersonHourCents, stated.perPersonHourCents);
  assert.equal(priceColumns(understated).crew_size, 2);
  // A longer stated time still counts.
  assert.equal(priceQuoteDraft({ zip: ZIP, labor: { hours: 1, crew: 1 }, crewSize: 1, onsiteMinutesHigh: 180, env: ENV }).onsiteMinutesHigh, 180);
  const floor = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], env: { QUOTE_MIN_CONTRIBUTION_CENTS: '999999' } });
  assert.equal(floor.meetsProfitFloor, false);
  assert.ok(floor.flags.includes('below_profit_floor'));
  const met = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], env: ENV });
  assert.equal(met.meetsProfitFloor, true);
  assert.equal(met.minContributionCents, 2500);
  assert.equal(met.meetsCrewFloor, null, 'unknown crew is unknown, never "met"');
  // No Texas ZIP: the statewide sample prices it, and it says so.
  const noZip = priceQuoteDraft({ zip: '', catalogLines: [X16], env: ENV });
  assert.equal(noZip.zipAssumed, true);
  assert.ok(noZip.flags.includes('zip_assumed'));
  assert.equal(noZip.zip, null);
  assert.equal(quotePricingZip('90210').zipAssumed, true);
  // Market position: at most 15% above the highest comparable.
  assert.equal(MARKET_CEILING_PCT, 15);
  assert.equal(marketPosition(30400, []).position, 'no_band');
  assert.equal(marketPosition(30400, [{ lowCents: 18999, highCents: 18999 }, { lowCents: 16500, highCents: 23000 }, { lowCents: 7500, highCents: 33000 }]).position, 'in_band');
  assert.equal(marketPosition(10000, [{ lowCents: 20000, highCents: 30000 }]).position, 'below_band');
  assert.equal(marketPosition(40000, [{ lowCents: 20000, highCents: 30000 }]).position, 'above_band');
});

await check('the stored columns are the pricer\'s numbers', () => {
  const priced = priceQuoteDraft({ zip: ZIP, catalogLines: [X16], crewSize: 2, onsiteMinutesHigh: 120, env: ENV, now: NOW });
  const cols = priceColumns(priced);
  assert.equal(cols.subtotal_cents, 30400);
  assert.equal(cols.tax_cents, 2508);
  assert.equal(cols.total_cents, 32908);
  assert.equal(cols.easer_due_cents, 21280);
  assert.equal(cols.priced_at, new Date(NOW).toISOString());
  assert.match(cols.catalog_hash, /^[0-9a-f]{16}$/);
  assert.deepEqual(priceColumns({ ok: false, errors: ['x'] }), {});
});

await check('no rate, fee percent or tax rate is written in the pricer', () => {
  const code = read('api/booking/_quote-draft.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /0\.0825|8\.25|\b0\.30?\b|\b0\.7\b|\b30\s*\/\s*100|\b70\s*\/\s*100/, 'no hardcoded tax or fee');
  assert.match(code, /SALES_TAX_RATE/);
  assert.match(code, /computeBookingSplit\(/);
  assert.match(code, /customerQuoteForEarnings\(/);
  assert.match(code, /getPlatformFeePct\(false\)/);
  assert.match(code, /calculateBookingPricing\(/);
  assert.match(code, /applyPromotionToPricing\(/);
  // Pure: no database, no network (createHash().update is a hash, not a write).
  assert.equal(/\bsb\b|\.from\(['"]|\.insert\(|\.upsert\(|\.rpc\(|\bfetch\(/.test(code), false, 'pure: no database, no network');
});

console.log(`\nQuote draft pricing: ${passed} checks passed.`);

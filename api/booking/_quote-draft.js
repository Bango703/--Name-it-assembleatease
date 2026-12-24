// The price of a quote draft (design 2026-12-19, section 3 "The pricer").
//
// The ONE place an agent proposal gets its numbers. Pure and server-only: the
// same inputs give the same output, and nothing here reads the database, the
// browser or the model. The model proposes WHAT (catalog lines by exact name,
// labor hours and crew, people on site); this module says WHAT IT COSTS, with
// the helpers checkout and the owner's quote already use:
//   - catalog lines: calculateBookingPricing (api/_pricing.js), the checkout
//     engine: item prices, any multi-service discount and the service-call fee;
//   - a first-booking promo: applyPromotionToPricing (api/_promotions.js) on the
//     catalog part only, with the promo the caller resolved through
//     resolveBookingPromotion (promos never apply to labor: quote requests are
//     not eligible);
//   - labor: customerQuoteForEarnings (api/booking/_quote-offers.js) at the
//     standard platform fee (getPlatformFeePct(false)), never the stepped
//     schedule: without a selected Easer offer, dispatch pays the standard
//     split, so a stepped price would pay the Easer less than the estimate;
//   - tax: the checkout engine's own tax for a catalog-only draft, otherwise
//     SALES_TAX_RATE on the whole subtotal; the split: computeBookingSplit;
//     the card fee: estimateStripeFeeCents; the profit floor:
//     quoteMinContributionCents (QUOTE_MIN_CONTRIBUTION_CENTS).
// No rate, fee percent or tax rate is written here.

import { createHash } from 'crypto';
import { calculateBookingPricing, catalogKey, getBookingCatalog } from '../_pricing.js';
import { applyPromotionToPricing } from '../_promotions.js';
import { customerQuoteForEarnings, quoteMinContributionCents } from './_quote-offers.js';
import { CREW_FLOOR_CENTS, SALES_TAX_RATE, computeBookingSplit, estimateStripeFeeCents, getPlatformFeePct, isTexasZip } from '../_source-of-truth.js';
import { ZONE_SAMPLE_ZIPS } from '../_mcp-tools.js';

export const QUOTE_PRICING_VERSION = 'quote-draft-v1-2026-12-21';
/** The owner's labor guidance band, $45-$65 per person-hour (pricing-model-v1 section 4). */
export const LABOR_RATE_BAND_CENTS = Object.freeze({ min: CREW_FLOOR_CENTS, max: 6500, default: 5500 });
/** Two-person jobs pay two people: Easer pay per person-hour must reach the floor (api/_source-of-truth.js). */
export { CREW_FLOOR_CENTS };
export const QUOTE_DRAFT_LIMITS = Object.freeze({
  minHours: 0.5,
  maxHours: 24,
  minCrew: 1,
  maxCrew: 4,
  maxLines: 20,
  maxQty: 99,
  minTotalCents: 100,
  maxTotalCents: 2500000,
  maxOnsiteMinutes: 24 * 60,
});
/** Premium-but-fair: no more than 15% above the highest comparable price. */
export const MARKET_CEILING_PCT = 15;

/** The labor rate the agent prices at: QUOTE_AGENT_LABOR_RATE_CENTS, kept inside the band. */
export function laborRateCents(env = process.env) {
  const raw = Number(env?.QUOTE_AGENT_LABOR_RATE_CENTS);
  const rate = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : LABOR_RATE_BAND_CENTS.default;
  return Math.min(LABOR_RATE_BAND_CENTS.max, Math.max(LABOR_RATE_BAND_CENTS.min, rate));
}

let hashCache = null;
/** A short fingerprint of the live catalog: a stored draft priced on another catalog is re-priced before it is sent. */
export function catalogHash(catalog = getBookingCatalog()) {
  if (catalog === getBookingCatalog() && hashCache) return hashCache;
  const hash = createHash('sha256').update(JSON.stringify(catalog?.subcategories || {})).digest('hex').slice(0, 16);
  if (catalog === getBookingCatalog()) hashCache = hash;
  return hash;
}

const isHalfStep = (value) => Number.isFinite(value) && Math.abs(value * 2 - Math.round(value * 2)) < 1e-9;

/** Catalog lines as the model or a stored draft gives them: [{ service, item, qty }]. */
function normalizeLines(lines) {
  return (Array.isArray(lines) ? lines : []).map((line) => ({
    service: String(line?.service || '').trim(),
    item: String(line?.item ?? line?.name ?? '').trim(),
    qty: Number(line?.qty ?? line?.quantity ?? 1),
  }));
}

/**
 * Errors come in two forms: what the model reads in a tool result (how to fix
 * its call) and what the owner reads on the card (what is wrong, plainly).
 * The two lists are kept in step: errors[i] and ownerErrors[i] are one error.
 */
function errorList() {
  const model = [];
  const owner = [];
  return {
    model,
    owner,
    add(modelText, ownerText = modelText) {
      if (model.includes(modelText)) return;
      model.push(modelText);
      owner.push(ownerText);
    },
  };
}

/**
 * The checkout engine's pricing of the catalog part alone, for one ZIP.
 * Returns { pricing, lines, errors, ownerErrors }. Every name must be a
 * catalog item of that service, exactly as the catalog writes it (compared
 * with the checkout engine's own key: a hyphen for an en dash, or a doubled
 * space, aside); an unknown name, a custom-quote item or a bad quantity is an
 * error, never dropped. The same item on two lines is one line with the
 * quantities added, as /book merges it, and at most 99 in all. Exported so
 * the caller resolves the promo against these numbers.
 */
export function quoteCatalogPricing({ zip, catalogLines = [] } = {}) {
  const errors = errorList();
  const lines = normalizeLines(catalogLines);
  if (lines.length > QUOTE_DRAFT_LIMITS.maxLines) errors.add(`At most ${QUOTE_DRAFT_LIMITS.maxLines} catalog lines.`, `It has more than ${QUOTE_DRAFT_LIMITS.maxLines} catalog lines.`);
  // The catalog's own service names, by the key calculateBookingPricing reads
  // them with: a line is priced under the catalog's spelling, never dropped
  // because its spelling differs in spaces or dashes.
  const serviceByKey = new Map(Object.keys(getBookingCatalog().subcategories || {}).map((name) => [catalogKey(name), name]));
  const groups = new Map();
  for (const line of lines) {
    if (!line.service || !line.item) { errors.add('A catalog line needs a service and an item name.', 'A catalog line has no service or item.'); continue; }
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > QUOTE_DRAFT_LIMITS.maxQty) {
      errors.add(`${line.item}: the quantity must be a whole number from 1 to ${QUOTE_DRAFT_LIMITS.maxQty}.`, `${line.item}: the quantity is not a whole number from 1 to ${QUOTE_DRAFT_LIMITS.maxQty}.`);
      continue;
    }
    const service = serviceByKey.get(catalogKey(line.service));
    if (!service) {
      errors.add(`Not in the catalog: the service "${line.service}". Use the exact name match_catalog returns.`, `"${line.service}" is not a service in the catalog.`);
      continue;
    }
    const key = `${service}\u0000${catalogKey(line.item)}`;
    const group = groups.get(key);
    if (group) group.qty += line.qty;
    else groups.set(key, { service, item: line.item, qty: line.qty });
  }
  const itemsByService = {};
  for (const group of groups.values()) {
    if (group.qty > QUOTE_DRAFT_LIMITS.maxQty) {
      errors.add(`${group.item}: at most ${QUOTE_DRAFT_LIMITS.maxQty} in all. Put each item on one line.`, `${group.item}: more than ${QUOTE_DRAFT_LIMITS.maxQty} in all.`);
      continue;
    }
    (itemsByService[group.service] ||= []).push({ name: group.item, qty: group.qty });
  }
  const priceable = Object.values(itemsByService).reduce((n, list) => n + list.length, 0);
  if (!priceable) return { pricing: null, lines: [], errors: errors.model, ownerErrors: errors.owner };
  const pricing = calculateBookingPricing({ services: Object.keys(itemsByService), itemsByService, zip });
  for (const invalid of pricing.invalidItems || []) {
    errors.add(`Not in the catalog: ${invalid}. Use the exact name match_catalog returns.`, `${invalid} is not in the catalog.`);
  }
  const priced = [];
  let returned = (pricing.invalidItems || []).length;
  for (const service of Object.keys(itemsByService)) {
    for (const item of pricing.normalizedItems?.[service] || []) {
      returned += 1;
      if (item.customQuote) {
        errors.add(`${item.name} has no fixed price. Price it as labor instead.`, `${item.name} has no fixed price in the catalog.`);
        continue;
      }
      priced.push({ service, item: item.name, qty: item.qty, unitPriceCents: item.unitPriceCents, lineTotalCents: item.lineTotal, addOn: item.addon === true });
    }
  }
  // Every line sent to the engine comes back priced or refused; one that did
  // neither would be a line silently missing from the price.
  if (returned !== priceable) errors.add('A catalog line could not be priced. Check every service and item name.', 'A catalog line could not be priced.');
  if (!errors.model.length && pricing.isAddonOnly) errors.add('Add-on items are booked with a main item. Add the main item.', 'It has only add-on items, which are booked with a main item.');
  return { pricing, lines: priced, errors: errors.model, ownerErrors: errors.owner };
}

/**
 * Where a price sits against comparable market prices the run actually opened.
 * anchors: [{ lowCents, highCents }] (one price: low = high). Pure.
 *   in_band     at or above the median and at most 15% above the highest;
 *   below_band  under the median; above_band  more than 15% above the highest;
 *   no_band     no comparable prices.
 */
export function marketPosition(subtotalCents, anchors = []) {
  const usable = (Array.isArray(anchors) ? anchors : [])
    .map((a) => ({ low: Math.round(Number(a?.lowCents)), high: Math.round(Number(a?.highCents ?? a?.lowCents)) }))
    .filter((a) => Number.isFinite(a.low) && Number.isFinite(a.high) && a.low > 0 && a.high >= a.low);
  if (!usable.length) return { position: 'no_band', medianCents: null, highCents: null, ceilingCents: null, count: 0 };
  const mids = usable.map((a) => (a.low + a.high) / 2).sort((x, y) => x - y);
  const middle = Math.floor(mids.length / 2);
  const median = mids.length % 2 ? mids[middle] : (mids[middle - 1] + mids[middle]) / 2;
  const high = Math.max(...usable.map((a) => a.high));
  const ceiling = Math.floor(high * (100 + MARKET_CEILING_PCT) / 100);
  const position = subtotalCents < median ? 'below_band' : subtotalCents > ceiling ? 'above_band' : 'in_band';
  return { position, medianCents: Math.round(median), highCents: high, ceilingCents: ceiling, count: usable.length };
}

/**
 * The ZIP a draft is priced at: the request's own Texas ZIP, or the statewide
 * sample when none is known (zipAssumed). One rule for the pricer and for the
 * agent's first-booking check, so both price the same cart.
 */
export function quotePricingZip(zip) {
  const zipText = String(zip || '').trim();
  const zipAssumed = !isTexasZip(zipText);
  return { zipText, zipAssumed, pricingZip: zipAssumed ? ZONE_SAMPLE_ZIPS.texas_statewide : zipText };
}

/**
 * Price one draft. Never throws for bad input: returns
 * { ok: false, errors, ownerErrors } (errors for the model, ownerErrors for
 * the owner's card, one for one).
 *
 *   zip                the service ZIP; without a Texas ZIP the statewide
 *                      sample ZIP prices it and zipAssumed is true (the fee is
 *                      the same in every Texas zone, so the price is too);
 *   catalogLines       [{ service, item, qty }], exact catalog names;
 *   labor              { hours, crew } or null: hours each person works on
 *                      site (0.5-24 in half hours), crew 1-4;
 *   crewSize           people on site (1-4), for the crew floor; never fewer
 *                      than the labor crew (the labor pays that many people);
 *   onsiteMinutesHigh  the high end of the time on site, for the crew floor;
 *                      never shorter than the labor hours;
 *   promo              resolveBookingPromotion's result for the catalog part,
 *                      or null; applied to the catalog part only;
 *   marketAnchors      verified comparable prices [{ lowCents, highCents }].
 */
export function priceQuoteDraft({
  zip = null,
  catalogLines = [],
  labor = null,
  crewSize = null,
  onsiteMinutesHigh = null,
  promo = null,
  marketAnchors = [],
  env = process.env,
  now = Date.now(),
} = {}) {
  const errors = errorList();
  const { zipText, zipAssumed, pricingZip } = quotePricingZip(zip);

  const catalog = quoteCatalogPricing({ zip: pricingZip, catalogLines });
  catalog.errors.forEach((text, i) => errors.add(text, catalog.ownerErrors[i]));

  let laborPart = null;
  if (labor && (labor.hours != null || labor.crew != null)) {
    const hours = Number(labor.hours);
    const crew = Number(labor.crew);
    if (!isHalfStep(hours) || hours < QUOTE_DRAFT_LIMITS.minHours || hours > QUOTE_DRAFT_LIMITS.maxHours) {
      errors.add(`Labor hours must be ${QUOTE_DRAFT_LIMITS.minHours} to ${QUOTE_DRAFT_LIMITS.maxHours} in half hours.`, `The labor hours are not ${QUOTE_DRAFT_LIMITS.minHours} to ${QUOTE_DRAFT_LIMITS.maxHours} in half hours.`);
    }
    if (!Number.isInteger(crew) || crew < QUOTE_DRAFT_LIMITS.minCrew || crew > QUOTE_DRAFT_LIMITS.maxCrew) {
      errors.add(`Labor crew must be ${QUOTE_DRAFT_LIMITS.minCrew} to ${QUOTE_DRAFT_LIMITS.maxCrew} people.`, `The labor crew is not ${QUOTE_DRAFT_LIMITS.minCrew} to ${QUOTE_DRAFT_LIMITS.maxCrew} people.`);
    }
    if (!errors.model.length) {
      const rateCents = laborRateCents(env);
      const earningsCents = Math.round(hours * crew * rateCents);
      const quote = customerQuoteForEarnings(earningsCents, { feePct: getPlatformFeePct(false), env });
      laborPart = { hours, crew, rateCents, earningsCents, subtotalCents: quote.subtotalCents };
    }
  }

  const hasCatalog = catalog.lines.length > 0;
  if (!hasCatalog && !laborPart && !errors.model.length) errors.add('Nothing to price: add a catalog line or labor.', 'It has no catalog item and no labor.');

  const statedCrew = crewSize == null ? null : Number(crewSize);
  if (statedCrew != null && (!Number.isInteger(statedCrew) || statedCrew < QUOTE_DRAFT_LIMITS.minCrew || statedCrew > QUOTE_DRAFT_LIMITS.maxCrew)) {
    errors.add(`People on site must be ${QUOTE_DRAFT_LIMITS.minCrew} to ${QUOTE_DRAFT_LIMITS.maxCrew}.`, `The people on site are not ${QUOTE_DRAFT_LIMITS.minCrew} to ${QUOTE_DRAFT_LIMITS.maxCrew}.`);
  }
  const statedMinutes = onsiteMinutesHigh == null ? null : Number(onsiteMinutesHigh);
  if (statedMinutes != null && (!Number.isInteger(statedMinutes) || statedMinutes <= 0 || statedMinutes > QUOTE_DRAFT_LIMITS.maxOnsiteMinutes)) {
    errors.add('The time on site must be a whole number of minutes, at most 24 hours.', 'The time on site is not a whole number of minutes up to 24 hours.');
  }
  if (errors.model.length) return { ok: false, errors: errors.model, ownerErrors: errors.owner };
  // The crew floor is checked against the larger of what the model said and
  // what the labor pays for: labor for two people is two people on site, and
  // labor hours are time on site, whatever crew_size or the time range say.
  const crew = statedCrew == null && !laborPart ? null : Math.max(statedCrew || 0, laborPart?.crew || 0);
  const laborMinutes = laborPart ? Math.round(laborPart.hours * 60) : null;
  const highMinutes = statedMinutes == null && laborMinutes == null ? null : Math.max(statedMinutes || 0, laborMinutes || 0);

  // Catalog part: the checkout engine, then the promo exactly as checkout applies it.
  let catalogPart = null;
  let promoCode = null;
  let promoDiscountCents = 0;
  if (hasCatalog) {
    const withPromo = promo?.applied ? applyPromotionToPricing(catalog.pricing, promo) : catalog.pricing;
    promoDiscountCents = promo?.applied ? withPromo.promoDiscountCents : 0;
    promoCode = promo?.applied && promoDiscountCents > 0 ? (withPromo.promoCode || promo.appliedCode || null) : null;
    catalogPart = {
      itemSubtotalCents: catalog.pricing.itemSubtotalCents,
      discountPct: catalog.pricing.discountPct,
      multiServiceDiscountCents: catalog.pricing.discountCents,
      serviceCallFeeCents: catalog.pricing.serviceCallFeeCents,
      promoDiscountCents,
      taxableSubtotalCents: withPromo.taxableSubtotalCents,
      taxCents: withPromo.taxCents,
    };
  }

  const subtotalCents = (catalogPart?.taxableSubtotalCents || 0) + (laborPart?.subtotalCents || 0);
  // A catalog-only draft carries the checkout engine's own tax, so it equals
  // what /book charges for the same cart to the cent. With labor, the same
  // rate on the whole subtotal, rounded once (as checkout rounds once).
  const taxCents = !laborPart && catalogPart ? catalogPart.taxCents : Math.round(subtotalCents * SALES_TAX_RATE);
  const totalCents = subtotalCents + taxCents;
  if (totalCents < QUOTE_DRAFT_LIMITS.minTotalCents) return { ok: false, errors: ['The total is under $1.00.'], ownerErrors: ['The total is under $1.00.'] };
  if (totalCents > QUOTE_DRAFT_LIMITS.maxTotalCents) return { ok: false, errors: ['The total is over the $25,000 limit for one quote.'], ownerErrors: ['The total is over the $25,000 limit for one quote.'] };

  const split = computeBookingSplit(totalCents, false, { taxCents });
  const estCardFeeCents = estimateStripeFeeCents(totalCents);
  const contributionCents = split.platformFeeCents - estCardFeeCents;
  const minContributionCents = quoteMinContributionCents(env);
  const meetsProfitFloor = contributionCents >= minContributionCents;

  const perPersonHourCents = crew && highMinutes
    ? Math.round(split.assemblerDueCents / (crew * (highMinutes / 60)))
    : null;
  const meetsCrewFloor = perPersonHourCents == null ? null : perPersonHourCents >= CREW_FLOOR_CENTS;
  const market = marketPosition(subtotalCents, marketAnchors);

  const flags = [];
  if (zipAssumed) flags.push('zip_assumed');
  if (!meetsProfitFloor) flags.push('below_profit_floor');
  if (meetsCrewFloor === false) flags.push('under_priced_for_crew');
  if (market.position === 'below_band') flags.push('below_market');
  if (market.position === 'above_band') flags.push('above_market');

  return {
    ok: true,
    zip: zipAssumed ? null : zipText,
    zipAssumed,
    lines: catalog.lines,
    catalog: catalogPart,
    labor: laborPart,
    subtotalCents,
    taxCents,
    totalCents,
    promoCode,
    promoDiscountCents,
    feePct: split.feePct,
    platformFeeCents: split.platformFeeCents,
    easerDueCents: split.assemblerDueCents,
    estCardFeeCents,
    contributionCents,
    minContributionCents,
    meetsProfitFloor,
    crewSize: crew,
    onsiteMinutesHigh: highMinutes,
    perPersonHourCents,
    crewFloorCents: CREW_FLOOR_CENTS,
    meetsCrewFloor,
    marketPosition: market.position,
    market,
    flags,
    pricingVersion: QUOTE_PRICING_VERSION,
    catalogHash: catalogHash(),
    pricedAt: new Date(now).toISOString(),
  };
}

/** The ai_quote_proposals columns a priced draft fills (migration 145). */
export function priceColumns(priced) {
  if (!priced?.ok) return {};
  return {
    zip: priced.zip,
    catalog_lines: priced.lines.map((l) => ({ service: l.service, item: l.item, qty: l.qty, unit_price_cents: l.unitPriceCents, line_total_cents: l.lineTotalCents, add_on: l.addOn })),
    labor: priced.labor ? { hours: priced.labor.hours, crew: priced.labor.crew, rate_cents: priced.labor.rateCents, earnings_cents: priced.labor.earningsCents, subtotal_cents: priced.labor.subtotalCents } : null,
    crew_size: priced.crewSize,
    subtotal_cents: priced.subtotalCents,
    tax_cents: priced.taxCents,
    total_cents: priced.totalCents,
    promo_code: priced.promoCode,
    promo_discount_cents: priced.promoDiscountCents || 0,
    easer_due_cents: priced.easerDueCents,
    platform_fee_cents: priced.platformFeeCents,
    est_card_fee_cents: priced.estCardFeeCents,
    contribution_cents: priced.contributionCents,
    fee_pct: priced.feePct,
    per_person_hour_cents: priced.perPersonHourCents,
    meets_profit_floor: priced.meetsProfitFloor,
    market_position: priced.marketPosition,
    pricing_version: priced.pricingVersion,
    catalog_hash: priced.catalogHash,
    priced_at: priced.pricedAt,
  };
}

/** "$329.08" for the owner and for a customer message filled by code. */
export function formatCents(cents) {
  const value = Math.round(Number(cents) || 0);
  return `$${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

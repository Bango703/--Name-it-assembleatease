import { readFileSync } from 'fs';
import { join } from 'path';
import vm from 'vm';
import { SALES_TAX_RATE, getServiceCallFeeCents, getServiceCallZone } from './_source-of-truth.js';

export const TX_TAX_RATE = SALES_TAX_RATE;

let catalogCache = null;

export function getBookingCatalog() {
  if (catalogCache) return catalogCache;

  const sourcePath = join(process.cwd(), 'assets', 'js', 'booking-source-of-truth.js');
  const source = readFileSync(sourcePath, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox, { filename: sourcePath, timeout: 1000 });
  catalogCache = sandbox.window.AAE_BOOKING_SOURCE || { subcategories: {} };
  return catalogCache;
}

export function calculateBookingPricing({ services, itemsByService, zip, sameDayFeeCents = 0 }) {
  const catalog = getBookingCatalog();
  const serviceSet = new Set((Array.isArray(services) ? services : []).map(cleanKey).filter(Boolean));
  const catalogByService = buildCatalogIndex(catalog);

  let itemSubtotalCents = 0;
  let baseItemSubtotalCents = 0;
  let addonItemSubtotalCents = 0;
  let discountableItemCount = 0;
  const servicesWithPricedItems = new Set();
  const normalizedItems = {};
  const invalidItems = [];
  // Lines no longer sold (catalog.retiredItems): also in invalidItems, so every
  // caller refuses them; booking and the price check say retiredItems[0].message.
  const retiredItems = [];
  let hasCustomQuote = false;
  let requiredCrewSize = 1;

  for (const serviceName of serviceSet) {
    const serviceCatalog = catalogByService.get(cleanKey(serviceName));
    const submittedItems = Array.isArray(itemsByService?.[serviceName]) ? itemsByService[serviceName] : [];
    normalizedItems[serviceName] = [];

    if (!serviceCatalog) {
      invalidItems.push(`${serviceName}: unknown service`);
      continue;
    }

    for (const submitted of submittedItems) {
      const itemName = cleanKey(submitted?.name);
      if (!itemName) continue;

      const catalogItem = serviceCatalog.items.get(itemName)
        || serviceCatalog.items.get(serviceCatalog.aliases.get(itemName));
      if (!catalogItem) {
        invalidItems.push(`${serviceName}: ${submitted?.name || 'unknown item'}`);
        const retired = serviceCatalog.retired.get(itemName);
        if (retired) retiredItems.push({ service: serviceName, name: retired.name, chooseFrom: retired.chooseFrom || null, message: retired.message });
        continue;
      }

      const qty = clampInt(submitted?.qty, 1, 99, 1);
      const unitPriceCents = catalogItem.customQuote ? 0 : dollarsToCents(catalogItem.price);
      const lineTotal = unitPriceCents * qty;
      if (catalogItem.customQuote) hasCustomQuote = true;
      const crew = itemCrewSize(catalogItem);
      requiredCrewSize = Math.max(requiredCrewSize, crew);
      itemSubtotalCents += lineTotal;
      if (!catalogItem.customQuote && unitPriceCents > 0) {
        if (catalogItem.addon === true) {
          addonItemSubtotalCents += lineTotal;
        } else {
          baseItemSubtotalCents += lineTotal;
        }
        discountableItemCount += qty;
        servicesWithPricedItems.add(serviceName);
      }

      normalizedItems[serviceName].push({
        name: catalogItem.name,
        group: catalogItem.group,
        qty,
        price: catalogItem.price,
        priceMax: catalogItem.priceMax || 0,
        addon: catalogItem.addon === true,
        customQuote: catalogItem.customQuote === true,
        crew,
        outdoor: catalogItem.outdoor === true,
        unitPriceCents,
        lineTotal,
      });
    }
  }

  const discountPct = servicesWithPricedItems.size >= 2
    ? (discountableItemCount >= 6 ? 15 : discountableItemCount >= 3 ? 10 : 0)
    : 0;
  const discountCents = Math.round(itemSubtotalCents * discountPct / 100);
  const discountedItemSubtotalCents = Math.max(0, itemSubtotalCents - discountCents);
  const callZone = itemSubtotalCents > 0 ? getServiceCallZone(zip) : null;
  const serviceCallFeeCents = itemSubtotalCents > 0 ? getServiceCallFeeCents(zip) : 0;
  const normalizedServiceCallFeeCents = serviceCallFeeCents == null ? 0 : serviceCallFeeCents;
  // Same-day fee is additive and taxable, same treatment as the service-call fee.
  // Only applies to a priced job (no upfront charge on a custom-quote-only cart).
  const normalizedSameDayFeeCents = itemSubtotalCents > 0
    ? Math.max(0, Math.round(Number(sameDayFeeCents) || 0))
    : 0;
  const taxableSubtotalCents = discountedItemSubtotalCents + normalizedServiceCallFeeCents + normalizedSameDayFeeCents;
  const taxCents = Math.round(taxableSubtotalCents * TX_TAX_RATE);
  const totalCents = taxableSubtotalCents + taxCents;

  return {
    itemSubtotalCents,
    discountPct,
    discountCents,
    discountedItemSubtotalCents,
    taxableSubtotalCents,
    serviceCallFeeCents: normalizedServiceCallFeeCents,
    sameDayFeeCents: normalizedSameDayFeeCents,
    callZone,
    taxCents,
    totalCents,
    hasCustomQuote,
    baseItemSubtotalCents,
    addonItemSubtotalCents,
    hasPricedBaseItem: baseItemSubtotalCents > 0,
    hasPricedAddonItem: addonItemSubtotalCents > 0,
    isAddonOnly: addonItemSubtotalCents > 0 && baseItemSubtotalCents === 0,
    normalizedItems,
    invalidItems,
    retiredItems,
    // The most pros any line needs: what api/booking.js snapshots as
    // bookings.required_crew_size, and what dispatch holds a solo offer on.
    requiredCrewSize,
  };
}

/** Pros a catalog item needs (1 to 4). */
function itemCrewSize(item) {
  const n = parseInt(item?.crew, 10);
  return Number.isInteger(n) ? Math.min(4, Math.max(1, n)) : 1;
}

/**
 * The catalog item a line names, through the catalog's aliases. Null for an
 * unknown or retired name.
 */
let catalogIndexCache = null;
function catalogIndex() {
  const catalog = getBookingCatalog();
  if (!catalogIndexCache || catalogIndexCache.catalog !== catalog) catalogIndexCache = { catalog, index: buildCatalogIndex(catalog) };
  return catalogIndexCache.index;
}

export function catalogItemFor(serviceName, itemName) {
  const service = catalogIndex().get(cleanKey(serviceName));
  if (!service) return null;
  const key = cleanKey(itemName);
  return service.items.get(key) || service.items.get(service.aliases.get(key)) || null;
}

/**
 * The most pros a set of stored lines needs, from the catalog: the fallback
 * for a booking saved before bookings.required_crew_size existed (migration
 * 149). Lines are { service, name }. Unknown and retired names count as one pro.
 */
/** Names of the services with at least one line sold for more than one pro. */
export function servicesSellingCrew() {
  const names = [];
  for (const service of catalogIndex().values()) {
    if ([...service.items.values()].some(item => itemCrewSize(item) > 1)) names.push(service.name);
  }
  return names;
}

export function requiredCrewSizeForLines(lines = []) {
  let size = 1;
  for (const line of lines || []) {
    const item = catalogItemFor(line?.service, line?.name);
    if (item) size = Math.max(size, itemCrewSize(item));
  }
  return size;
}

function buildCatalogIndex(catalog) {
  const byService = new Map();
  for (const [serviceName, groups] of Object.entries(catalog.subcategories || {})) {
    const service = { name: serviceName, items: new Map(), aliases: new Map(), retired: new Map() };
    for (const group of groups || []) {
      for (const item of group.items || []) {
        service.items.set(cleanKey(item.name), { ...item, group: group.group });
      }
    }
    byService.set(cleanKey(serviceName), service);
  }
  for (const alias of catalog.itemAliases || []) {
    const service = byService.get(cleanKey(alias.service));
    if (service && service.items.has(cleanKey(alias.to))) service.aliases.set(cleanKey(alias.from), cleanKey(alias.to));
  }
  for (const retired of catalog.retiredItems || []) {
    const service = byService.get(cleanKey(retired.service));
    if (service && !service.items.has(cleanKey(retired.name))) service.retired.set(cleanKey(retired.name), retired);
  }
  return byService;
}

/**
 * How the checkout engine compares catalog names (NFKC, dashes and quotes
 * folded, spaces collapsed). Exported so a caller that groups lines by name
 * uses the same key calculateBookingPricing looks them up by.
 */
export function catalogKey(value) {
  return cleanKey(value);
}

function cleanKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .replace(/\s+/g, ' ');
}

function dollarsToCents(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

import { getBookingCatalog } from '../_pricing.js';
import { bookingWindow } from './_booking-window.js';
import { BOOKING_TIME_SLOTS, todayOpenBookingSlots } from './_booking-slots.js';
import { CUSTOMER_TERMS_VERSION, PRIVACY_NOTICE_VERSION } from '../_legal-consent.js';
import { catalogSearch } from '../_catalog-search.js';
import { centralDay } from '../_engagement-calendar.js';
import { activeCampaign, appSeason, seasonLanguage, loadCampaignOverrides, photoStem } from '../_campaigns.js';
import { getSupabase } from '../_supabase.js';

/**
 * GET /api/booking/catalog — what a native booking screen offers, read from the
 * same catalog api/_pricing.js prices against (assets/js/booking-source-of-truth.js).
 * Prices here are display only: api/booking.js re-prices every item by name.
 */
function catalogCrew(catalog, item) {
  const labor = typeof catalog.laborFor === 'function' ? catalog.laborFor(item) : null;
  const crew = Number(labor?.crew ?? item.crew ?? 1);
  return Number.isInteger(crew) && crew >= 1 ? crew : 1;
}

/**
 * One real AssembleAtEase job photo per service (images/real-*, the owner's own
 * completed work), each used once. The catch-all service has none.
 */
const SERVICE_PHOTOS = Object.freeze({
  'Furniture Assembly': '/images/real-furniture-dresser-wood-640.webp',
  'Mounting & Hanging': '/images/real-tv-mount-console-640.webp',
  'Smart Home': '/images/real-smarthome-doorbell-adt-640.webp',
  'Outdoor & Playsets': '/images/real-outdoor-gazebo-356.webp',
  'Office Assembly': '/images/real-office-home-ldesk-640.webp',
  'Fitness Equipment': '/images/real-fitness-home-gym-640.webp',
});

export default async function handler(req, res, deps = {}) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const catalog = getBookingCatalog();
  const window = bookingWindow();
  const today = todayOpenBookingSlots();
  const search = catalogSearch();

  const services = Object.entries(catalog.subcategories || {}).map(([name, groups]) => ({
    name,
    // The lowest main-item price, for "From $X" on the service tile.
    from_cents: fromCents(groups),
    photo: SERVICE_PHOTOS[name] || null,
    groups: (groups || []).map(group => ({
      name: group.group,
      items: (group.items || []).map(item => ({
        name: item.name,
        price_cents: item.customQuote ? 0 : Math.max(0, Math.round(Number(item.price || 0) * 100)),
        add_on: item.addon === true,
        custom_quote: item.customQuote === true,
        popular: item.popular === true,
        // Pros the job needs and the time it takes, from the catalog's own
        // labor rule (laborFor / hoursText). Null where the catalog has none.
        crew: catalogCrew(catalog, item),
        hours_text: typeof catalog.hoursText === 'function' ? (catalog.hoursText(item) || null) : null,
        blurb: typeof catalog.blurbFor === 'function' ? (catalog.blurbFor(item) || null) : (item.blurb || null),
        // The words this item answers to in search (assets/js/catalog-search.js).
        search: search.searchText(name, group.group, item.name),
      })),
    })),
  }));

  const bundles = (catalog.bundles || [])
    .filter(bundle => bundle.active)
    .sort((a, b) => (a.displayOrder || 0) - (b.displayOrder || 0))
    .map(bundle => ({
      slug: bundle.slug,
      name: bundle.name,
      outcome: bundle.outcome,
      included: (bundle.included || []).map(line => ({ service: line.service, name: line.name })),
    }));

  const season = await liveSeason(req, catalog, deps);

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    services,
    bundles,
    season,
    slots: BOOKING_TIME_SLOTS,
    first_date: window.firstDate,
    last_date: window.lastDate,
    today: today.today,
    today_open_slots: today.slots,
    terms_version: CUSTOMER_TERMS_VERSION,
    privacy_notice_version: PRIVACY_NOTICE_VERSION,
    // Filler the app drops from what is typed, unless nothing else is left.
    search_stop_words: search.STOP_WORDS.slice(),
  });
}

/**
 * Today's campaign for the app's Home card (api/_campaigns.js), or null. The
 * catalog is on the booking path: any error here sends season: null inside a
 * normal 200 catalog, and the owner's overrides never wait longer than the
 * loader's timeout (scripts/test-campaign-registry.mjs, G11). The keys app
 * 1.0.1 reads are { slug, title, symbol, through, items }; a photo the app's
 * service tiles already show is not sent again.
 * deps (tests): now, env, getClient (database client for the overrides),
 * resolve (replaces the resolver call).
 */
export async function liveSeason(req, catalog, { now = new Date(), env = process.env, getClient = getSupabase, resolve } = {}) {
  try {
    const overrides = await loadCampaignOverrides({ getClient, now: now.getTime(), route: '/api/booking/catalog', method: 'GET' });
    const lang = seasonLanguage(req?.headers?.['accept-language'], env);
    if (typeof resolve === 'function') return resolve({ now, overrides, lang, catalog });
    const resolution = activeCampaign(centralDay(now), { overrides, catalog });
    return appSeason(resolution, {
      lang, now, overrides, catalog,
      dropPhotoStems: Object.values(SERVICE_PHOTOS).map(photoStem),
    });
  } catch (error) {
    console.error('[catalog] season left out:', error?.message || error);
    return null;
  }
}

function fromCents(groups) {
  const prices = (groups || []).flatMap(group => group.items || [])
    .filter(item => !item.addon && !item.customQuote && Number(item.price) > 0)
    .map(item => Math.round(Number(item.price) * 100));
  return prices.length ? Math.min(...prices) : null;
}

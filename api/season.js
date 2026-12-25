/**
 * GET /api/season: the website's one seasonal read
 * (docs/decisions/2026-12-25-seasonal-campaigns.md, section 4.4).
 *
 *   { day, campaign: { slug, kind, title, through, ends, headline, support, cue,
 *                      photo: { webp, fallback, focus, alt } | null,
 *                      cta: { label, href },
 *                      items: [{ service, name, price, href }] } | null }
 *
 * Public and read-only. It ignores every query string: one cache key, no
 * previewing another day (the owner previews through the owner API). Prices are
 * the catalog's; the server re-prices every booking anyway. English only: the
 * website has no Spanish pages.
 *
 * Cache: neither a browser nor the CDN may serve yesterday's campaign or a date
 * line whose last fitting window has passed (seasonCacheControl).
 */
import { centralDay } from './_engagement-calendar.js';
import { activeCampaign, websiteSeason, loadCampaignOverrides, nextCentralMidnight } from './_campaigns.js';
import { getSupabase } from './_supabase.js';

const BROWSER_MAX = 60;
const CDN_MAX = 900;
const STALE = 60;
// Inside this many seconds of a boundary nothing is served stale.
const NO_STALE_WITHIN = 16 * 60;

/**
 * The Cache-Control for an answer computed at `now` that stops being true at
 * the next Central midnight, or at `validUntil` (the date line) if sooner.
 */
export function seasonCacheControl(now = new Date(), validUntil = null) {
  const at = now.getTime();
  const secondsTo = date => Math.max(0, Math.floor((date.getTime() - at) / 1000));
  let boundary = secondsTo(nextCentralMidnight(now));
  if (validUntil) boundary = Math.min(boundary, secondsTo(new Date(validUntil)));
  const stale = boundary <= NO_STALE_WITHIN ? 0 : STALE;
  return `public, max-age=${Math.min(BROWSER_MAX, boundary)}, s-maxage=${Math.min(CDN_MAX, boundary)}, stale-while-revalidate=${stale}, stale-if-error=${stale}`;
}

/**
 * deps (tests): now, getClient (database client for the owner's overrides),
 * resolve (replaces the resolver call; a throw is campaign: null, no-store).
 */
export default async function handler(req, res, deps = {}) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const now = deps.now || new Date();
  const day = centralDay(now);
  try {
    const overrides = await loadCampaignOverrides({ getClient: deps.getClient || getSupabase, now: now.getTime(), route: '/api/season', method: 'GET' });
    const season = typeof deps.resolve === 'function'
      ? deps.resolve({ day, now, overrides })
      : websiteSeason(activeCampaign(day, { overrides }), { now, overrides });
    res.setHeader('Cache-Control', seasonCacheControl(now, season?.validUntil || null));
    return res.status(200).json({ day, campaign: season ? season.campaign : null });
  } catch (error) {
    console.error('[season] left out:', error?.message || error);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ day, campaign: null });
  }
}

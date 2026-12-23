import { getSupabase } from '../_supabase.js';
import { authenticateBearerUser } from '../_easer-access.js';
import { checkLimit, rateLimitMessage } from '../_ratelimit.js';
import { recordOperationalEvents } from '../_observability.js';
import {
  EN_ROUTE_TABLE,
  EN_ROUTE_CLIENT_RULES,
  EN_ROUTE_CLIENTS,
  EN_ROUTE_CONSENT_VERSION,
  EN_ROUTE_VERDICT_BOOKING_FIELDS,
  CONSENT_SOURCE,
  enRouteSharingEnabled,
  isMissingEnRouteSchema,
  enRouteConsentChoice,
  enRouteLocationVerdict,
  endEnRouteLocation,
  enRouteEvent,
} from '../_en-route-location.js';

/**
 * GET/POST /api/assembler/en-route-sharing — an Easer's own choice about
 * sharing their location on the way to a job, and the share running now.
 *
 * GET  ?client=ios|android|web -> { ok, available, choice: 'on'|'off'|'undecided', maxMinutes, consentVersion, rules, activeShare }
 * POST { enabled: true|false, client: 'ios'|'android'|'web' } -> the GET shape
 *
 * choice is for the client asking (enRouteConsentChoice): a yes given on the
 * website reads as undecided in an app until that app has shown its own sheet.
 *
 * Same shape as api/assembler/sms-preference.js: the caller's own row only, and
 * the consent time is always the server's. Turning it off ends any share at
 * once. Its own columns, never the access projection (a column named there
 * before migration 148 would break every Easer route).
 */

const ROUTE = '/api/assembler/en-route-sharing';
const PROFILE_FIELDS = 'id, en_route_location_consent_at, en_route_location_consent_source, en_route_location_consent_version, en_route_location_declined_at';

function view({ available, profile = null, activeShare = null, client = null }) {
  return {
    ok: true,
    available,
    choice: enRouteConsentChoice(profile, client),
    maxMinutes: EN_ROUTE_CLIENT_RULES.maxMinutes,
    consentVersion: EN_ROUTE_CONSENT_VERSION,
    rules: EN_ROUTE_CLIENT_RULES,
    activeShare: available ? activeShare : null,
  };
}

/** This Easer's open share that still counts, or null. Never throws. */
async function loadActiveShare(sb, easerId, nowMs) {
  try {
    const { data: rows, error } = await sb.from(EN_ROUTE_TABLE)
      .select('booking_id, easer_id, en_route_at, started_at, token_issued_at, recorded_at, client, ended_at')
      .eq('easer_id', easerId)
      .is('ended_at', null);
    if (error) return { share: null, missing: isMissingEnRouteSchema(error) };
    if (!rows?.length) return { share: null, missing: false };
    const { data: bookings, error: bookingError } = await sb.from('bookings')
      .select(EN_ROUTE_VERDICT_BOOKING_FIELDS.join(', '))
      .in('id', rows.map(row => row.booking_id));
    if (bookingError) return { share: null, missing: false };
    const byId = new Map((bookings || []).map(b => [b.id, b]));
    for (const row of rows) {
      const verdict = enRouteLocationVerdict(byId.get(row.booking_id), row, nowMs);
      if (verdict) return { share: { bookingId: row.booking_id, endsAt: verdict.endsAt, client: row.client || null }, missing: false };
    }
    return { share: null, missing: false };
  } catch {
    return { share: null, missing: false };
  }
}

export async function handleEnRouteSharing(req, res, deps = {}) {
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader?.('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader?.('Cache-Control', 'private, no-store');

  const env = deps.env || process.env;
  const authenticate = deps.authenticateBearerUser || authenticateBearerUser;
  const limit = deps.checkLimit || checkLimit;
  const nowMs = deps.now ? deps.now() : Date.now();

  const auth = await authenticate(req);
  if (!auth.ok) return res.status(auth.status || 401).json({ error: auth.error || 'Unauthorized' });
  const { user } = auth;
  const sb = deps.supabase || getSupabase();
  const enabled = enRouteSharingEnabled(env);

  const { data: role, error: roleError } = await sb.from('profiles')
    .select('id').eq('id', user.id).eq('role', 'assembler').maybeSingle();
  if (roleError) {
    console.error('[en-route-sharing] profile lookup failed:', roleError.message || roleError);
    return res.status(503).json({ error: 'Your location sharing setting could not be loaded. Try again.' });
  }
  if (!role) return res.status(403).json({ error: 'Easer access required' });

  const readProfile = async () => {
    const { data, error } = await sb.from('profiles').select(PROFILE_FIELDS).eq('id', user.id).eq('role', 'assembler').maybeSingle();
    if (error) return { profile: null, missing: isMissingEnRouteSchema(error), error };
    return { profile: data || null, missing: false, error: null };
  };

  const current = async (client) => {
    const read = await readProfile();
    if (read.error && !read.missing) return { failed: read.error };
    if (read.missing) return { body: view({ available: false, client }) };
    if (!enabled) return { body: view({ available: false, profile: read.profile, client }) };
    const active = await loadActiveShare(sb, user.id, nowMs);
    if (active.missing) return { body: view({ available: false, profile: read.profile, client }) };
    return { body: view({ available: true, profile: read.profile, activeShare: active.share, client }) };
  };

  if (req.method === 'GET') {
    const asked = Array.isArray(req.query?.client) ? req.query.client[0] : req.query?.client;
    const result = await current(EN_ROUTE_CLIENTS.includes(asked) ? asked : null);
    if (result.failed) {
      console.error('[en-route-sharing] read failed:', result.failed.message || result.failed);
      return res.status(503).json({ error: 'Your location sharing setting could not be loaded. Try again.' });
    }
    return res.status(200).json(result.body);
  }

  const allowed = await limit('account_write', user.id);
  if (!allowed.ok) {
    return res.status(429).json({ error: rateLimitMessage(allowed.retryAfterSeconds), retryAfterSeconds: allowed.retryAfterSeconds });
  }

  const enable = req.body?.enabled;
  if (typeof enable !== 'boolean') return res.status(400).json({ error: 'Choose on or off.' });
  const client = req.body?.client;
  if (!EN_ROUTE_CLIENTS.includes(client)) return res.status(400).json({ error: 'client must be ios, android or web' });

  // Turning it on needs the feature. Turning it off never does: a refusal is
  // always recorded while the columns exist.
  if (enable && !enabled) {
    return res.status(409).json({ code: 'EN_ROUTE_SHARING_UNAVAILABLE', error: 'Location sharing is not available yet.' });
  }

  const at = new Date(nowMs).toISOString();
  const update = enable
    ? {
      en_route_location_consent_at: at,
      en_route_location_consent_source: CONSENT_SOURCE[client],
      en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION,
      en_route_location_declined_at: null,
    }
    : { en_route_location_declined_at: at };

  const { data: saved, error: saveError } = await sb.from('profiles')
    .update(update)
    .eq('id', user.id)
    .eq('role', 'assembler')
    .select(PROFILE_FIELDS)
    .maybeSingle();
  if (saveError || !saved) {
    if (isMissingEnRouteSchema(saveError)) {
      return res.status(409).json({ code: 'EN_ROUTE_SHARING_UNAVAILABLE', error: 'Location sharing is not available yet.' });
    }
    console.error('[en-route-sharing] save failed:', saveError?.message || saveError || 'no row');
    return res.status(503).json({ code: 'EN_ROUTE_CONSENT_NOT_SAVED', error: 'Your location sharing setting could not be saved. Try again.' });
  }

  if (!enable) await endEnRouteLocation(sb, { easerId: user.id, reason: 'consent_withdrawn', actor: 'easer', nowMs });

  await recordOperationalEvents(sb, enRouteEvent('en_route_consent_changed', {
    easerId: user.id, reasonCode: enable ? 'enabled' : 'disabled', statusCode: 200, payload: { enabled: enable, client }, route: ROUTE,
  }));

  const result = await current(client);
  if (result.failed) return res.status(200).json(view({ available: enabled, profile: saved, client }));
  return res.status(200).json(result.body);
}

export default async function handler(req, res) {
  return handleEnRouteSharing(req, res);
}

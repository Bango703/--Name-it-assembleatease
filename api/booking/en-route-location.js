import { getSupabase } from '../_supabase.js';
import { requireAssignedWorkEaser, respondWithEaserAccessError } from '../_easer-access.js';
import { checkLimit, clientIp } from '../_ratelimit.js';
import { geocodeAddress } from '../_geocode.js';
import { logActivity } from './_activity.js';
import { recordOperationalEvents } from '../_observability.js';
import { refreshArrivalTracker } from '../_customer-push.js';
import {
  EN_ROUTE_TABLE,
  EN_ROUTE_SHARE_MAX_MS,
  EN_ROUTE_CLIENT_RULES,
  EN_ROUTE_CLIENTS,
  EN_ROUTE_CONSENT_VERSION,
  EN_ROUTE_CONSENT_FIELDS,
  enRouteSharingEnabled,
  etaTrackerEnabled,
  isMissingEnRouteSchema,
  enRouteConsentChoice,
  acceptedConsentSources,
  hashTripToken,
  newTripToken,
  parseEnRoutePoint,
  estimateArrivalSeconds,
  classifyEnRouteEnd,
  endEnRouteLocation,
  enRouteEvent,
} from '../_en-route-location.js';

/**
 * POST /api/booking/en-route-location — an Easer's optional location from "On
 * the way" until "Arrived". The rules live in api/_en-route-location.js.
 *
 *   { action: 'start', bookingId, client }   Supabase sign-in. Mints the trip token.
 *   { action: 'point', lat, lng, accuracy, fixAgeSeconds, etaSeconds?, client }
 *                                            header X-AAE-Trip-Token. One position.
 *   { action: 'stop', bookingId? }           the trip token, or the sign-in with bookingId.
 *
 * Points carry a per-share token instead of the sign-in: a phone posting in the
 * background for two hours cannot refresh a one-hour session, and clearing the
 * share revokes the token at once. Only its sha256 is stored.
 *
 * No reply carries a coordinate or an accuracy, except the job's own address
 * position (destination) on start, which the phone uses for its route time.
 */

const TRIP_TOKEN_HEADER = 'x-aae-trip-token';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The booking id from the body, or '' when it is not one. Checked before any read. */
function bookingIdFrom(body) {
  const value = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';
  return UUID.test(value) ? value : '';
}

function tripToken(req) {
  const raw = req?.headers?.[TRIP_TOKEN_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

const endsAtFor = (enRouteAt) => {
  const ms = Date.parse(enRouteAt || '');
  return Number.isFinite(ms) ? new Date(ms + EN_ROUTE_SHARE_MAX_MS).toISOString() : null;
};

// An Easer's phone, not a customer: sendRateLimited would record a customer
// refusal, so the wait is answered here with the limiter's own reset. sharing
// says what is known: false for a start (nothing started), true for a point on
// an open share, and left out when the token was not looked up yet.
function tooFrequent(res, limit, sharing) {
  const seconds = Math.max(1, Math.ceil(Number(limit.retryAfterSeconds) || 30));
  res.setHeader?.('Retry-After', String(seconds));
  const body = { ok: false, reason: 'too_frequent', retryAfterSeconds: seconds };
  if (typeof sharing === 'boolean') body.sharing = sharing;
  return res.status(429).json(body);
}

/**
 * Every request with a trip token, per address, before the token is looked up:
 * a script guessing tokens gets no free database reads. Far above one phone's
 * rate (one point every 30 seconds).
 */
async function tokenLimitOk(req, res, limit) {
  const allowed = await limit('en_route_token', clientIp(req));
  if (allowed.ok) return true;
  tooFrequent(res, allowed);
  return false;
}

export async function handleEnRouteLocation(req, res, deps = {}) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader?.('Cache-Control', 'private, no-store');

  const env = deps.env || process.env;
  const sb = deps.supabase || getSupabase();
  const limit = deps.checkLimit || checkLimit;
  const requireEaser = deps.requireAssignedWorkEaser || requireAssignedWorkEaser;
  const now = () => (deps.now ? deps.now() : Date.now());
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = body.action;

  if (action === 'point') return handlePoint(req, res, { sb, env, limit, now, body, deps });
  if (action === 'start') return handleStart(req, res, { sb, env, limit, now, body, requireEaser, deps });
  if (action === 'stop') return handleStop(req, res, { sb, limit, now, body, requireEaser });
  return res.status(400).json({ ok: false, error: 'action must be start, point or stop' });
}

async function handleStart(req, res, { sb, env, limit, now, body, requireEaser, deps }) {
  const access = await requireEaser(req, { supabase: sb });
  if (!access.ok) return respondWithEaserAccessError(res, access);
  const { user } = access;

  const bookingId = bookingIdFrom(body);
  if (!bookingId) return res.status(400).json({ ok: false, sharing: false, reason: 'invalid', error: 'bookingId is required' });
  // The consent that counts depends on the client (CONSENT_SOURCES_FOR_CLIENT),
  // so a start never guesses which one is asking.
  const client = EN_ROUTE_CLIENTS.includes(body.client) ? body.client : null;
  if (!client) return res.status(400).json({ ok: false, sharing: false, reason: 'invalid', error: 'client must be ios, android or web' });

  const allowed = await limit('en_route_start', user.id);
  if (!allowed.ok) return tooFrequent(res, allowed, false);

  if (!enRouteSharingEnabled(env)) return res.status(200).json({ ok: true, sharing: false, reason: 'off' });

  // Its own columns, never the access projection: every Easer route reads that
  // one, so a column it named before migration 148 would break all of them.
  // This read answers early; the start itself checks again under a lock.
  const { data: consent, error: consentError } = await sb.from('profiles')
    .select(['id', ...EN_ROUTE_CONSENT_FIELDS].join(', '))
    .eq('id', user.id)
    .maybeSingle();
  if (consentError) {
    if (isMissingEnRouteSchema(consentError)) return res.status(200).json({ ok: true, sharing: false, reason: 'unavailable' });
    return startFailed(res, sb, { bookingId, easerId: user.id, detail: consentError });
  }
  if (enRouteConsentChoice(consent, client) !== 'on') return res.status(200).json({ ok: true, sharing: false, reason: 'not_consented' });

  const { data: booking, error: bookingError } = await sb.from('bookings')
    .select('id, ref, status, assembler_id, assembler_name, en_route_at, address, service_lat, service_lng')
    .eq('id', bookingId)
    .maybeSingle();
  if (bookingError) return startFailed(res, sb, { bookingId, easerId: user.id, detail: bookingError });
  if (!booking) return res.status(404).json({ ok: false, sharing: false, reason: 'not_found', error: 'Booking not found.' });
  // A crew helper is refused too: the lead sets the job's status, so the lead's
  // On the way is the trip.
  if (booking.assembler_id !== user.id) {
    await recordOperationalEvents(sb, enRouteEvent('en_route_location_refused', {
      bookingId, easerId: user.id, reasonCode: 'not_assigned', statusCode: 403, payload: { reason: 'not_assigned' },
    }));
    return res.status(403).json({ ok: false, sharing: false, reason: 'not_assigned', error: 'This job is not assigned to you.' });
  }

  // The consent is checked again inside the start, with the profile row locked,
  // so turning sharing off at the same moment can never leave a share open
  // without it (the off write waits, then ends what this opened).
  const token = (deps.newTripToken || newTripToken)();
  const { data: outcome, error: rpcError } = await sb.rpc('start_en_route_share', {
    p_booking_id: booking.id,
    p_easer_id: user.id,
    p_token_hash: hashTripToken(token),
    p_client: client,
    p_max_seconds: EN_ROUTE_SHARE_MAX_MS / 1000,
    p_consent_version: EN_ROUTE_CONSENT_VERSION,
    p_consent_sources: acceptedConsentSources(client),
  });
  if (rpcError) {
    if (isMissingEnRouteSchema(rpcError)) return res.status(200).json({ ok: true, sharing: false, reason: 'unavailable' });
    return startFailed(res, sb, { bookingId, easerId: user.id, detail: rpcError });
  }
  if (outcome === 'not_on_the_way' || outcome === 'time_limit' || outcome === 'not_consented') {
    return res.status(200).json({ ok: true, sharing: false, reason: outcome });
  }
  if (outcome === 'not_assigned') {
    return res.status(403).json({ ok: false, sharing: false, reason: 'not_assigned', error: 'This job is not assigned to you.' });
  }
  if (outcome === 'not_found') {
    return res.status(404).json({ ok: false, sharing: false, reason: 'not_found', error: 'Booking not found.' });
  }
  if (!['started', 'restarted', 'resumed'].includes(outcome)) {
    return startFailed(res, sb, { bookingId, easerId: user.id, detail: `unexpected start outcome ${String(outcome)}` });
  }

  const destination = await jobPosition(sb, booking, { geocode: deps.geocodeAddress || geocodeAddress, now });

  if (outcome !== 'resumed') {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'en_route_location_started',
      actorType: 'easer',
      actorId: user.id,
      actorName: booking.assembler_name || 'Easer',
      description: 'Location sharing started.',
      metadata: { client, outcome },
    });
    await recordOperationalEvents(sb, enRouteEvent('en_route_location_started', {
      bookingId: booking.id, easerId: user.id, reasonCode: outcome, statusCode: 200, payload: { client, hasDestination: Boolean(destination) },
    }));
  }

  return res.status(200).json({
    ok: true,
    sharing: true,
    token,
    endsAt: endsAtFor(booking.en_route_at),
    rules: EN_ROUTE_CLIENT_RULES,
    destination,
  });
}

async function startFailed(res, sb, { bookingId, easerId, detail }) {
  console.error('[en-route-location] start failed:', detail?.message || detail);
  await recordOperationalEvents(sb, enRouteEvent('en_route_location_failed', {
    bookingId, easerId, reasonCode: 'start_failed', statusCode: 503, payload: { action: 'start' },
  }));
  return res.status(503).json({ ok: false, sharing: false, reason: 'try_again', error: 'Location sharing did not start. Try again.' });
}

/**
 * The job's address on the map, for the phone's route time. Geocoded once and
 * cached exactly as Arrived does; a failed lookup is simply no destination.
 */
async function jobPosition(sb, booking, { geocode, now }) {
  const lat = booking.service_lat == null ? NaN : Number(booking.service_lat);
  const lng = booking.service_lng == null ? NaN : Number(booking.service_lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  try {
    const geo = await geocode(booking.address);
    if (!geo?.ok) return null;
    const { error } = await sb.from('bookings').update({
      service_lat: geo.lat,
      service_lng: geo.lng,
      service_geocoded_at: new Date(now()).toISOString(),
      service_geocode_source: geo.source,
    }).eq('id', booking.id).is('service_lat', null);
    if (error) console.error('[en-route-location] address cache failed:', error.message || error);
    return { lat: geo.lat, lng: geo.lng };
  } catch (error) {
    console.error('[en-route-location] address lookup failed:', error?.message || error);
    return null;
  }
}

/** The open share a token belongs to, or why there is none. */
async function shareForToken(sb, token) {
  const { data, error } = await sb.from(EN_ROUTE_TABLE)
    .select('booking_id, easer_id, en_route_at')
    .eq('token_hash', hashTripToken(token))
    .is('ended_at', null)
    .maybeSingle();
  if (error) return { share: null, missing: isMissingEnRouteSchema(error), error };
  return { share: data || null, missing: false, error: null };
}

async function handlePoint(req, res, { sb, env, limit, now, body, deps }) {
  const token = tripToken(req);
  if (!token) return res.status(401).json({ ok: false, sharing: false, reason: 'no_token' });
  if (!(await tokenLimitOk(req, res, limit))) return;

  const found = await shareForToken(sb, token);
  if (found.missing) return res.status(410).json({ ok: false, sharing: false, reason: 'unavailable' });
  if (found.error) {
    console.error('[en-route-location] share read failed:', found.error.message || found.error);
    return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
  }
  const share = found.share;
  if (!share) return res.status(410).json({ ok: false, sharing: false, reason: 'ended' });

  const allowed = await limit('en_route_location', share.booking_id);
  if (!allowed.ok) return tooFrequent(res, allowed, true);

  // The switch off ends the share the next time the phone posts, so no client
  // keeps sending after it.
  if (!enRouteSharingEnabled(env)) {
    await endEnRouteLocation(sb, { bookingId: share.booking_id, reason: 'sharing_disabled', nowMs: now() });
    return res.status(410).json({ ok: false, sharing: false, reason: 'off' });
  }

  const nowMs = now();
  const endsAt = endsAtFor(share.en_route_at);
  const parsed = parseEnRoutePoint(body, nowMs);
  if (!parsed.ok && parsed.reason === 'invalid') {
    return res.status(400).json({ ok: false, code: 'INVALID_LOCATION', error: 'This location could not be read.' });
  }
  if (!parsed.ok) return res.status(200).json({ ok: true, sharing: true, stored: false, reason: parsed.reason, endsAt });
  const point = parsed.point;

  const { data: site } = await sb.from('bookings').select('service_lat, service_lng').eq('id', share.booking_id).maybeSingle();
  const destination = site && site.service_lat != null && site.service_lng != null
    ? { lat: Number(site.service_lat), lng: Number(site.service_lng) }
    : null;
  const estimate = estimateArrivalSeconds({ point, site: destination, deviceEtaSeconds: point.etaSeconds });

  const { data: outcome, error } = await sb.rpc('record_en_route_location', {
    p_token_hash: hashTripToken(token),
    p_lat: point.lat,
    p_lng: point.lng,
    p_accuracy_m: point.accuracyM,
    p_recorded_at: point.recordedAt,
    p_eta_seconds: estimate ? estimate.seconds : null,
    p_eta_source: estimate ? estimate.source : null,
    p_max_seconds: EN_ROUTE_SHARE_MAX_MS / 1000,
  });
  if (error) {
    if (isMissingEnRouteSchema(error)) return res.status(410).json({ ok: false, sharing: false, reason: 'unavailable' });
    console.error('[en-route-location] point failed:', error.message || error);
    await recordOperationalEvents(sb, enRouteEvent('en_route_location_failed', {
      bookingId: share.booking_id, easerId: share.easer_id, reasonCode: 'point_failed', statusCode: 503, payload: { action: 'point' },
    }));
    return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
  }
  if (outcome === 'stored') {
    // The customer's lock-screen estimate: off unless EN_ROUTE_ETA_TRACKER_ENABLED
    // is 'true'. Never throws, so a push problem never fails the point.
    if (etaTrackerEnabled(env)) {
      await (deps.refreshArrivalTracker || refreshArrivalTracker)(sb, share.booking_id, { nowMs, env });
    }
    return res.status(200).json({ ok: true, sharing: true, stored: true, reason: null, endsAt });
  }
  if (outcome === 'older_than_saved') return res.status(200).json({ ok: true, sharing: true, stored: false, reason: outcome, endsAt });
  if (outcome === 'consent_withdrawn') {
    // Turned off on another screen: whatever raced it, no point is kept after.
    await endEnRouteLocation(sb, { bookingId: share.booking_id, reason: 'consent_withdrawn', enRouteAt: share.en_route_at, nowMs });
    return res.status(410).json({ ok: false, sharing: false, reason: outcome });
  }
  if (outcome === 'not_on_the_way' || outcome === 'time_limit') {
    const { data: booking } = await sb.from('bookings')
      .select('id, status, assembler_id, en_route_at')
      .eq('id', share.booking_id)
      .maybeSingle();
    const reason = outcome === 'time_limit'
      ? 'time_limit'
      : (classifyEnRouteEnd(booking || null, share, nowMs) || 'status_changed');
    await endEnRouteLocation(sb, { bookingId: share.booking_id, reason, enRouteAt: share.en_route_at, nowMs });
    return res.status(410).json({ ok: false, sharing: false, reason: outcome });
  }
  return res.status(410).json({ ok: false, sharing: false, reason: 'ended' });
}

async function handleStop(req, res, { sb, limit, now, body, requireEaser }) {
  const token = tripToken(req);
  if (token) {
    if (!(await tokenLimitOk(req, res, limit))) return;
    const found = await shareForToken(sb, token);
    if (found.error && !found.missing) {
      console.error('[en-route-location] share read failed:', found.error.message || found.error);
      return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
    }
    if (found.share) {
      const ended = await endEnRouteLocation(sb, {
        bookingId: found.share.booking_id, easerId: found.share.easer_id, reason: 'easer_stopped', actor: 'easer', nowMs: now(),
      });
      // The phone says "stopped" only on this answer, so a stop that was not
      // written is never answered as one.
      if (!ended.ok) return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
    }
    return res.status(200).json({ ok: true, sharing: false, reason: 'stopped' });
  }

  const access = await requireEaser(req, { supabase: sb });
  if (!access.ok) return respondWithEaserAccessError(res, access);
  const { user } = access;
  const bookingId = bookingIdFrom(body);
  if (!bookingId) return res.status(400).json({ ok: false, sharing: false, reason: 'invalid', error: 'bookingId is required' });
  const { data: booking, error } = await sb.from('bookings').select('id, assembler_id').eq('id', bookingId).maybeSingle();
  if (error) {
    console.error('[en-route-location] stop lookup failed:', error.message || error);
    return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
  }
  if (!booking) return res.status(404).json({ ok: false, sharing: false, reason: 'not_found', error: 'Booking not found.' });
  if (booking.assembler_id !== user.id) {
    return res.status(403).json({ ok: false, sharing: false, reason: 'not_assigned', error: 'This job is not assigned to you.' });
  }
  const ended = await endEnRouteLocation(sb, { bookingId: booking.id, easerId: user.id, reason: 'easer_stopped', actor: 'easer', nowMs: now() });
  if (!ended.ok) return res.status(503).json({ ok: false, sharing: true, reason: 'try_again' });
  return res.status(200).json({ ok: true, sharing: false, reason: 'stopped' });
}

export default async function handler(req, res) {
  return handleEnRouteLocation(req, res);
}

import { createHash, randomBytes } from 'crypto';
import { distanceMetres } from './_geocode.js';
import { arrivalEstimateText } from './booking/_customer-status.js';
import { logActivity } from './booking/_activity.js';
import { recordOperationalEvents, hashIdentifier } from './_observability.js';

/**
 * Optional Easer location from "On the way" until "Arrived" (owner, 2026-12-22).
 *
 * The one owner of every rule about it: when a share counts, when it ends, how
 * old a point may be, how often a phone posts, and what the owner and the
 * customer may be told. Migration 148 holds the table; the RPCs take the
 * 2-hour cap from here, so the number exists once.
 *
 * Off unless EN_ROUTE_SHARING_ENABLED is exactly 'true'. Every function here is
 * fail-open and never throws: a missing table or column (migration 148 not
 * applied, or PostgREST's schema cache not reloaded yet) reads as "not shared",
 * and nothing in On the way, Arrived, cancel, reassign, Live Ops or the
 * tracking page waits on it or fails because of it.
 *
 * What the data is never for: dispatch, tiers, reliability, ratings, pay or AI
 * never read it (scripts/test-en-route-location.mjs names the files). Only the
 * latest point is kept, and it is deleted when the share ends.
 *
 * No customer sentence lives here. The customer's words are
 * arrivalEstimateText in booking/_customer-status.js; the owner's are below.
 */

export const EN_ROUTE_TABLE = 'booking_en_route_location';

/** A share lasts at most this long after On the way, whatever the phone says. */
export const EN_ROUTE_SHARE_MAX_MS = 2 * 60 * 60 * 1000;
/** A point older than this is stale: the owner sees how old, the customer sees nothing. */
export const EN_ROUTE_STALE_MS = 5 * 60 * 1000;
/**
 * A share with no stored point, and no start or resume, for this long counts no
 * more: a phone that died, lost signal or could not send its stop is never left
 * on the owner's map. The sweep then ends it ('no_signal').
 */
export const EN_ROUTE_QUIET_MS = 15 * 60 * 1000;
/** A point older than this when it reaches us is not stored. */
export const MAX_POINT_AGE_S = 600;
/** A fix less precise than this is not stored, and gives no estimate. */
export const MAX_ACCURACY_M = 1000;
/** Above this, the owner is told the position is approximate. */
export const OWNER_APPROX_ACCURACY_M = 200;

/**
 * The estimate when the phone gives no route time: straight-line distance,
 * stretched for roads, at a city driving speed. A device route time is floored
 * at the straight line at highway speed, so a tampered "1 minute away" cannot
 * stand. All three numbers are uncalibrated estimates (backlog
 * EN-ROUTE-ETA-CALIBRATION); nothing about pay or ranking reads them.
 */
export const ROAD_FACTOR = 1.3;
export const FALLBACK_SPEED_MPS = 11.2;
export const MAX_PLAUSIBLE_SPEED_MPS = 35;
const MAX_ETA_SECONDS = 4 * 60 * 60;

/**
 * Consent is to the disclosure as written. A material change to it gets a new
 * version, and a choice made under an older one reads as undecided, so the
 * Easer is asked again.
 */
export const EN_ROUTE_CONSENT_VERSION = 'en-route-location-2026-12-22-v1';
/**
 * The Privacy Notice version that first described sharing on the way. A later
 * notice keeps it in EARLIER_PRIVACY_NOTICE_VERSIONS (api/_legal-consent.js);
 * an unrelated notice change never asks Easers again.
 */
export const EN_ROUTE_DISCLOSURE_NOTICE_VERSION = '2026-12-22-en-route-location-v1';

/**
 * How a phone posts. Sent to every client in the start reply and the consent
 * GET; no client keeps numbers of its own, and a client that gets none does
 * not start.
 */
export const EN_ROUTE_CLIENT_RULES = Object.freeze({
  minIntervalSeconds: 30,
  minMoveMetres: 120,
  heartbeatSeconds: 120,
  etaRefreshSeconds: 120,
  maxAccuracyMetres: MAX_ACCURACY_M,
  maxMinutes: EN_ROUTE_SHARE_MAX_MS / 60000,
  staleAfterSeconds: EN_ROUTE_STALE_MS / 1000,
});

// Each list deep-equals its CHECK in migration 148 (scripts/test-en-route-location.mjs).
export const EN_ROUTE_END_REASONS = Object.freeze([
  'arrived', 'cancelled', 'reassigned', 'status_changed', 'time_limit',
  'easer_stopped', 'consent_withdrawn', 'sharing_disabled', 'no_signal',
]);
export const EN_ROUTE_ETA_SOURCES = Object.freeze(['device_route', 'distance_estimate']);
export const EN_ROUTE_CLIENTS = Object.freeze(['ios', 'android', 'web']);
export const CONSENT_SOURCE = Object.freeze({ ios: 'ios_app', android: 'android_app', web: 'easer_web' });
/**
 * Which recorded yes counts on each client. An app that keeps sharing with the
 * screen off shows its own disclosure once: the Android app's is Google Play's
 * prominent disclosure, and the iPhone app's sheet is not the website's (which
 * says sharing pauses when the page closes). The website shares less than
 * either app, so any recorded yes counts there.
 */
export const CONSENT_SOURCES_FOR_CLIENT = Object.freeze({
  ios: Object.freeze([CONSENT_SOURCE.ios]),
  android: Object.freeze([CONSENT_SOURCE.android]),
  web: null,
});

/** Every profile column enRouteConsentChoice reads. Never part of EASER_ACCESS_PROFILE_PROJECTION. */
export const EN_ROUTE_CONSENT_FIELDS = Object.freeze([
  'en_route_location_consent_at', 'en_route_location_consent_source', 'en_route_location_consent_version', 'en_route_location_declined_at',
]);
/** Every booking column enRouteLocationVerdict and classifyEnRouteEnd read. */
export const EN_ROUTE_VERDICT_BOOKING_FIELDS = Object.freeze(['id', 'status', 'assembler_id', 'en_route_at']);

/** Every share column the verdict reads (scripts/test-en-route-location.mjs holds each reader to it). */
export const SHARE_ROW_FIELDS = 'booking_id, easer_id, en_route_at, started_at, token_issued_at, lat, lng, accuracy_m, recorded_at, eta_seconds, eta_source, ended_at';
const ENDED_ROW_FIELDS = 'booking_id, easer_id, started_at, point_count, client';
const ROUTE = '/api/booking/en-route-location';

/** On only when the variable is exactly 'true'. */
export function enRouteSharingEnabled(env = process.env) {
  return env?.EN_ROUTE_SHARING_ENABLED === 'true';
}

/**
 * Migration 148 not applied, or PostgREST not reloaded yet: an undefined
 * table, column or function. Read as "not shared", never as a failure.
 */
export function isMissingEnRouteSchema(error) {
  const code = String(error?.code || '');
  return ['42P01', 'PGRST205', '42703', 'PGRST204', '42883', 'PGRST202'].includes(code);
}

/** The recorded consent sources that count for a client, or null for any. */
export function acceptedConsentSources(client) {
  return CONSENT_SOURCES_FOR_CLIENT[client] || null;
}

/**
 * 'on' | 'off' | 'undecided', for the client asking. A refusal stands everywhere
 * until the Easer turns it on again; a yes counts only under the current
 * disclosure and, in an app, only once that app showed its own.
 * start_en_route_share (migration 148) checks the same under a lock, with the
 * version and sources passed from here.
 */
export function enRouteConsentChoice(profile, client = null) {
  if (!profile) return 'undecided';
  if (profile.en_route_location_declined_at) return 'off';
  if (!profile.en_route_location_consent_at || profile.en_route_location_consent_version !== EN_ROUTE_CONSENT_VERSION) return 'undecided';
  const sources = acceptedConsentSources(client);
  if (sources && !sources.includes(profile.en_route_location_consent_source)) return 'undecided';
  return 'on';
}

/**
 * True when this Easer's yes to sharing on the way is on record, from any app.
 * The Arrived check-in reads it to say where the phone's permission came from.
 * Reads nothing while the switch is off; a missing column or a failed read is
 * false. Never throws.
 */
export async function enRouteConsentOnRecord(sb, easerId, { env = process.env } = {}) {
  if (!sb || !easerId || !enRouteSharingEnabled(env)) return false;
  try {
    const { data, error } = await sb.from('profiles').select(EN_ROUTE_CONSENT_FIELDS.join(', ')).eq('id', easerId).maybeSingle();
    if (error) return false;
    return enRouteConsentChoice(data) === 'on';
  } catch {
    return false;
  }
}

/** Only the hash is stored, so clearing the row revokes the token at once. */
export function hashTripToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

export function newTripToken() {
  return randomBytes(32).toString('base64url');
}

function num(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

const round = (value, places) => {
  const f = 10 ** places;
  return Math.round(value * f) / f;
};

/**
 * One point from a phone: { ok, point, reason }. The phone sends how old its
 * fix is, not a clock time, so a phone clock that is wrong cannot move it.
 * reason: 'invalid' (cannot be read), 'old_point', 'imprecise'.
 */
export function parseEnRoutePoint(body, nowMs = Date.now()) {
  const lat = num(body?.lat);
  const lng = num(body?.lng);
  const accuracy = num(body?.accuracy);
  const fixAge = num(body?.fixAgeSeconds);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { ok: false, point: null, reason: 'invalid' };
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) return { ok: false, point: null, reason: 'invalid' };
  if (!Number.isFinite(accuracy) || accuracy < 0) return { ok: false, point: null, reason: 'invalid' };
  if (!Number.isFinite(fixAge)) return { ok: false, point: null, reason: 'invalid' };
  const ageSeconds = Math.max(0, Math.round(fixAge));
  if (ageSeconds > MAX_POINT_AGE_S) return { ok: false, point: null, reason: 'old_point' };
  if (accuracy > MAX_ACCURACY_M) return { ok: false, point: null, reason: 'imprecise' };
  const eta = num(body?.etaSeconds);
  const etaSeconds = Number.isFinite(eta) && eta >= 0 && eta <= MAX_ETA_SECONDS ? Math.round(eta) : null;
  return {
    ok: true,
    reason: null,
    point: {
      lat: round(lat, 5),
      lng: round(lng, 5),
      accuracyM: Math.round(accuracy),
      recordedAt: new Date(nowMs - ageSeconds * 1000).toISOString(),
      etaSeconds,
      client: EN_ROUTE_CLIENTS.includes(body?.client) ? body.client : null,
    },
  };
}

/**
 * Seconds to the address: { seconds, source } or null. A route time from the
 * phone wins, floored at the fastest plausible straight line; without one, the
 * distance estimate; without the address on the map, nothing.
 */
export function estimateArrivalSeconds({ point, site, deviceEtaSeconds } = {}) {
  const metres = site && point ? distanceMetres(point.lat, point.lng, site.lat, site.lng) : null;
  const device = Number(deviceEtaSeconds);
  if (deviceEtaSeconds != null && Number.isFinite(device) && device >= 0) {
    const floor = metres != null ? Math.ceil(metres / MAX_PLAUSIBLE_SPEED_MPS) : 0;
    return { seconds: Math.min(MAX_ETA_SECONDS, Math.max(Math.round(device), floor)), source: 'device_route' };
  }
  if (metres == null) return null;
  return { seconds: Math.min(MAX_ETA_SECONDS, Math.round((metres * ROAD_FACTOR) / FALLBACK_SPEED_MPS)), source: 'distance_estimate' };
}

const sameInstant = (a, b) => {
  const x = Date.parse(a || '');
  const y = Date.parse(b || '');
  return Number.isFinite(x) && x === y;
};

/**
 * Nothing from the phone for EN_ROUTE_QUIET_MS: no stored point and no start or
 * resume. A row with none of the three times known is never called quiet.
 */
export function enRouteShareQuiet(row, nowMs = Date.now()) {
  const times = [row?.recorded_at, row?.token_issued_at, row?.started_at].map(value => Date.parse(value || '')).filter(Number.isFinite);
  if (!times.length) return false;
  return nowMs - Math.max(...times) > EN_ROUTE_QUIET_MS;
}

/**
 * THE rule for whether a share counts, read on every view. Null unless the
 * booking is on the way, with the Easer the share belongs to, on the same trip,
 * not ended, and inside the 2 hours. A row that fails any of these is never
 * shown, whatever a writer forgot to clear.
 */
export function enRouteLocationVerdict(booking, row, nowMs = Date.now()) {
  if (!booking || !row) return null;
  if (booking.status !== 'en_route' || !booking.en_route_at) return null;
  if (!row.easer_id || row.easer_id !== booking.assembler_id) return null;
  if (!sameInstant(row.en_route_at, booking.en_route_at)) return null;
  if (row.ended_at) return null;
  const enRouteMs = Date.parse(booking.en_route_at);
  const endsMs = enRouteMs + EN_ROUTE_SHARE_MAX_MS;
  if (!(nowMs < endsMs)) return null;
  if (enRouteShareQuiet(row, nowMs)) return null;

  const recordedMs = Date.parse(row.recorded_at || '');
  const hasPoint = row.lat != null && row.lng != null && Number.isFinite(recordedMs);
  const ageMs = hasPoint ? Math.max(0, nowMs - recordedMs) : null;
  const eta = row.eta_seconds == null ? null : Number(row.eta_seconds);
  return {
    hasPoint,
    lat: hasPoint ? Number(row.lat) : null,
    lng: hasPoint ? Number(row.lng) : null,
    accuracyM: hasPoint && row.accuracy_m != null ? Number(row.accuracy_m) : null,
    recordedAt: hasPoint ? new Date(recordedMs).toISOString() : null,
    ageMs,
    fresh: hasPoint && ageMs <= EN_ROUTE_STALE_MS,
    remainingSeconds: hasPoint && Number.isFinite(eta) ? eta - Math.floor(ageMs / 1000) : null,
    etaSource: hasPoint && EN_ROUTE_ETA_SOURCES.includes(row.eta_source) ? row.eta_source : null,
    startedAt: row.started_at || null,
    endsAt: new Date(endsMs).toISOString(),
  };
}

/**
 * Why a share no longer counts: 'arrived' | 'cancelled' | 'reassigned' |
 * 'status_changed' | 'time_limit' | 'no_signal', or null while it still does.
 */
export function classifyEnRouteEnd(booking, row, nowMs = Date.now()) {
  if (!row) return null;
  if (!booking) return 'status_changed';
  const status = String(booking.status || '');
  if (['cancelled', 'declined', 'refunded'].includes(status)) return 'cancelled';
  if (row.easer_id !== booking.assembler_id) return 'reassigned';
  if (['arrived', 'in_progress', 'completed'].includes(status)) return 'arrived';
  if (status !== 'en_route' || !sameInstant(row.en_route_at, booking.en_route_at)) return 'status_changed';
  const enRouteMs = Date.parse(booking.en_route_at);
  if (!(nowMs < enRouteMs + EN_ROUTE_SHARE_MAX_MS)) return 'time_limit';
  if (enRouteShareQuiet(row, nowMs)) return 'no_signal';
  return null;
}

/**
 * Whole minutes to the address, or null when there is nothing honest to say:
 * no point, a stale one, an imprecise one, or an estimate already used up. A
 * distance estimate is rounded up to the next 5 minutes, never under 5.
 */
export function arrivalMinutes(verdict) {
  if (!verdict?.hasPoint || !verdict.fresh) return null;
  if (verdict.accuracyM != null && verdict.accuracyM > MAX_ACCURACY_M) return null;
  const remaining = Number(verdict.remainingSeconds);
  if (verdict.remainingSeconds == null || !Number.isFinite(remaining) || remaining <= 0) return null;
  if (verdict.etaSource === 'device_route') return Math.ceil(remaining / 60);
  if (verdict.etaSource === 'distance_estimate') return Math.max(5, Math.ceil(remaining / 300) * 5);
  return null;
}

/**
 * The shares behind these bookings: { enabled, available, byBookingId, destinations, error }.
 * Reads only bookings on the way. available is false when migration 148 is not
 * applied, null when nothing was read or the read failed (error says why).
 * Never throws.
 */
export async function loadEnRouteLocations(sb, bookings = [], { nowMs = Date.now(), env = process.env, withDestinations = true } = {}) {
  const out = { enabled: enRouteSharingEnabled(env), available: null, byBookingId: new Map(), destinations: new Map(), error: null };
  if (!out.enabled) return { ...out, available: false };
  const onTheWay = (bookings || []).filter(b => b?.id && b.status === 'en_route');
  const ids = [...new Set(onTheWay.map(b => b.id))];
  if (!sb) return out;
  // Nothing on the way: nothing to read, and nothing failed.
  if (!ids.length) return { ...out, available: true };
  try {
    const { data: rows, error } = await sb.from(EN_ROUTE_TABLE).select(SHARE_ROW_FIELDS).in('booking_id', ids);
    if (error) {
      if (isMissingEnRouteSchema(error)) return { ...out, available: false };
      return { ...out, error };
    }
    const byId = new Map((rows || []).map(row => [row.booking_id, row]));
    for (const booking of onTheWay) {
      const verdict = enRouteLocationVerdict(booking, byId.get(booking.id), nowMs);
      if (verdict) out.byBookingId.set(booking.id, verdict);
    }
    out.available = true;
    if (withDestinations && out.byBookingId.size) {
      const { data: sites, error: siteError } = await sb.from('bookings').select('id, service_lat, service_lng').in('id', [...out.byBookingId.keys()]);
      if (!siteError) {
        for (const site of sites || []) {
          if (site.service_lat == null || site.service_lng == null) continue;
          const lat = Number(site.service_lat);
          const lng = Number(site.service_lng);
          if (Number.isFinite(lat) && Number.isFinite(lng)) out.destinations.set(site.id, { lat: round(lat, 5), lng: round(lng, 5) });
        }
      }
    }
    return out;
  } catch (error) {
    return { ...out, available: null, error };
  }
}

/**
 * The customer's estimate for each booking: Map(id -> "About 15 minutes away.").
 * A booking with no fresh, precise point has no entry, so the line is simply
 * absent. Never a coordinate, never a reason. Never throws.
 */
export async function loadArrivalEstimates(sb, bookings = [], { nowMs = Date.now(), env = process.env } = {}) {
  const estimates = new Map();
  const loaded = await loadEnRouteLocations(sb, bookings, { nowMs, env, withDestinations: false });
  if (!loaded.enabled || loaded.available !== true) return estimates;
  for (const [id, verdict] of loaded.byBookingId) {
    const text = arrivalEstimateText(arrivalMinutes(verdict));
    if (text) estimates.set(id, text);
  }
  return estimates;
}

// ── The customer's lock-screen tracker (EN_ROUTE_ETA_TRACKER_ENABLED) ───────
// Optional, off by default. The tracker shows the same sentence as the app and
// the booking page (arrivalEstimateText), pushed quietly with a stale time, so
// a line nobody renewed drops off the lock screen instead of going out of date.

/** At most one tracker push a minute per booking. */
export const TRACKER_MIN_GAP_MS = 60 * 1000;
/** A push older than this is renewed even when the minutes held. */
export const TRACKER_REFRESH_MS = 3 * 60 * 1000;
/** A change this large, in minutes, moves the tracker sooner. */
export const TRACKER_MIN_CHANGE_MINUTES = 2;
/** The lock screen hides the line once this long passes with no newer push. */
export const TRACKER_STALE_SECONDS = EN_ROUTE_STALE_MS / 1000;
/** The share fields the tracker reads: the verdict's, plus the last push. */
export const TRACKER_SHARE_FIELDS = `${SHARE_ROW_FIELDS}, tracker_minutes, tracker_pushed_at`;

/** On only when both switches are exactly 'true'. */
export function etaTrackerEnabled(env = process.env) {
  return enRouteSharingEnabled(env) && env?.EN_ROUTE_ETA_TRACKER_ENABLED === 'true';
}

/**
 * Whether the tracker moves now: there are minutes to show, at least a minute
 * has passed since the last push, and either 3 minutes have passed or the
 * minutes changed by 2 or more.
 */
export function arrivalTrackerDue(share, minutes, nowMs = Date.now()) {
  const value = Number(minutes);
  if (minutes == null || !Number.isFinite(value) || value <= 0) return false;
  const pushedMs = Date.parse(share?.tracker_pushed_at || '');
  if (!Number.isFinite(pushedMs)) return true;
  const sincePush = nowMs - pushedMs;
  if (sincePush < TRACKER_MIN_GAP_MS) return false;
  if (sincePush >= TRACKER_REFRESH_MS) return true;
  const before = share?.tracker_minutes == null ? NaN : Number(share.tracker_minutes);
  return !Number.isFinite(before) || Math.abs(value - before) >= TRACKER_MIN_CHANGE_MINUTES;
}

// ── The owner's words ───────────────────────────────────────────────────────

export const EN_ROUTE_NOT_SHARED_LABEL = 'Location not shared';
export const EN_ROUTE_NO_POINT_LABEL = 'Location sharing started · no location yet';
export const EN_ROUTE_UNREAD_LABEL = 'Location could not be loaded';
export const EN_ROUTE_MIGRATION_NOTE = 'Location sharing needs migration 148.';
export const EN_ROUTE_UNREAD_NOTE = 'Easer locations could not be loaded. Live Ops tries again on its next refresh.';
export const EN_ROUTE_FOOTNOTE = 'Location sharing is optional for Easers.';

/** "Last seen just now" under a minute, then whole minutes. */
export function lastSeenLabel(ageMs) {
  const age = Number(ageMs);
  if (!Number.isFinite(age) || age < 60000) return 'Last seen just now';
  return `Last seen ${Math.floor(age / 60000)} min ago`;
}

function accuracyLabel(accuracyM) {
  return accuracyM != null && accuracyM > OWNER_APPROX_ACCURACY_M ? `Approximate location (±${accuracyM} m)` : null;
}

const ETA_SOURCE_LABEL = Object.freeze({
  device_route: "From the Easer's phone route",
  distance_estimate: 'Estimated from distance',
});

/**
 * The `_en_route` line on a Live Ops row. Null when the feature is off, the
 * table is missing, the read failed, or the job is not on the way; otherwise
 * one of four shapes, none with a coordinate. Declined, turned off and no
 * signal all read the same neutral "Location not shared".
 */
export function enRouteOwnerView(booking, loaded, nowMs = Date.now()) {
  if (!loaded?.enabled || loaded.available !== true) return null;
  if (!booking || booking.status !== 'en_route') return null;
  const verdict = loaded.byBookingId?.get(booking.id) || null;
  if (!verdict) return { sharing: false, label: EN_ROUTE_NOT_SHARED_LABEL };
  if (!verdict.hasPoint) return { sharing: true, hasPoint: false, label: EN_ROUTE_NO_POINT_LABEL, endsAt: verdict.endsAt };
  const seen = lastSeenLabel(verdict.ageMs);
  if (!verdict.fresh) {
    const minutes = Math.floor(verdict.ageMs / 60000);
    return {
      sharing: true,
      hasPoint: true,
      stale: true,
      lastSeenAt: verdict.recordedAt,
      lastSeenLabel: seen,
      accuracyLabel: accuracyLabel(verdict.accuracyM),
      etaText: null,
      etaSourceLabel: null,
      endsAt: verdict.endsAt,
      note: `No update for ${minutes} min. The customer sees no estimate.`,
    };
  }
  const etaText = arrivalEstimateText(arrivalMinutes(verdict));
  return {
    sharing: true,
    hasPoint: true,
    stale: false,
    lastSeenAt: verdict.recordedAt,
    lastSeenLabel: seen,
    accuracyLabel: accuracyLabel(verdict.accuracyM),
    etaText,
    etaSourceLabel: etaText ? ETA_SOURCE_LABEL[verdict.etaSource] || null : null,
    endsAt: verdict.endsAt,
    note: null,
  };
}

/**
 * The Live Ops map: the only place a coordinate reaches the owner. While the
 * feature is on, every active job at the en_route stage is either a pin or a
 * row in withoutLocation, never neither, so the count is the list.
 */
export function buildEnRouteMap(activeJobs = [], loaded = null, nowMs = Date.now()) {
  const enabled = Boolean(loaded?.enabled);
  const available = loaded?.available ?? null;
  const map = {
    enabled,
    available: enabled ? available : false,
    note: enabled && available === false ? EN_ROUTE_MIGRATION_NOTE : null,
    footnote: EN_ROUTE_FOOTNOTE,
    pins: [],
    withoutLocation: [],
  };
  if (!enabled) return map;
  for (const job of activeJobs || []) {
    if (job?._stage !== 'en_route') continue;
    const base = {
      bookingId: job.id,
      ref: job.ref || null,
      isTest: job.is_test_booking === true,
      assemblerName: job.assembler_name || null,
      service: job.service || null,
    };
    const verdict = available === true ? loaded.byBookingId?.get(job.id) || null : null;
    const view = job._en_route || enRouteOwnerView(job, loaded, nowMs);
    if (verdict?.hasPoint) {
      map.pins.push({
        ...base,
        lat: round(verdict.lat, 4),
        lng: round(verdict.lng, 4),
        stale: !verdict.fresh,
        lastSeenLabel: view?.lastSeenLabel || lastSeenLabel(verdict.ageMs),
        accuracyLabel: view?.accuracyLabel ?? accuracyLabel(verdict.accuracyM),
        etaText: view?.etaText ?? null,
        etaSourceLabel: view?.etaSourceLabel ?? null,
        destination: loaded.destinations?.get(job.id) || null,
      });
    } else {
      const label = available === true
        ? (view?.label || EN_ROUTE_NOT_SHARED_LABEL)
        : (available === false ? EN_ROUTE_NOT_SHARED_LABEL : EN_ROUTE_UNREAD_LABEL);
      map.withoutLocation.push({ ...base, label });
    }
  }
  // A failed read: the rows say "could not be loaded", and so does the panel,
  // so its count never reads as "nobody is sharing".
  if (available !== true && available !== false && map.withoutLocation.length) map.note = EN_ROUTE_UNREAD_NOTE;
  return map;
}

// ── Ending a share ──────────────────────────────────────────────────────────

const END_WORDS = Object.freeze({
  arrived: 'they arrived',
  cancelled: 'the booking was cancelled',
  reassigned: 'the job was reassigned',
  status_changed: 'the job status changed',
  time_limit: '2 hours passed',
});

/**
 * The owner's timeline line. An end the Easer chose (stopped, turned off), the
 * switch, or a phone that went quiet reads only "Location sharing ended.", so
 * the timeline never says an Easer turned sharing off.
 */
export function enRouteEndDescription(reason) {
  return END_WORDS[reason] ? `Location sharing ended: ${END_WORDS[reason]}.` : 'Location sharing ended.';
}

/**
 * True for an end the owner is not told the cause of: its timeline row has the
 * system as actor and no reason, so a declined share and a lost signal read the
 * same (the share's own row keeps end_reason for the server).
 */
export function enRouteEndIsNeutral(reason) {
  return !END_WORDS[reason];
}

/**
 * The event rows for a share, with no coordinate, accuracy or estimate in them.
 */
export function enRouteEvent(eventType, { bookingId = null, easerId = null, reasonCode = null, statusCode = null, payload = null, route = ROUTE } = {}) {
  return {
    event_type: eventType,
    route,
    method: 'POST',
    actor_role: 'easer',
    actor_id_hash: easerId ? hashIdentifier(easerId, { prefix: 'ea' }) : null,
    booking_hash: bookingId ? hashIdentifier(bookingId, { prefix: 'bk' }) : null,
    stage: 'en_route',
    status_code: statusCode,
    reason_code: reasonCode,
    payload,
  };
}

/**
 * End every open share matching bookingId and/or easerId: the point, the
 * estimate and the token are cleared in the same write, so an ended share
 * holds nothing (migration 148's CHECKs) and its token stops working at once.
 * enRouteAt narrows it to one trip (the sweep), so it cannot end a share
 * started after the caller read the row.
 *
 * Runs after a writer's own update succeeded, as its own statement: it can
 * never block Arrived, a cancel or a reassign. Fail-open; never throws.
 * Returns { ok, ended: rows, skipped?, error? }.
 */
export async function endEnRouteLocation(sb, { bookingId = null, easerId = null, reason, actor = 'system', enRouteAt = null, nowMs = Date.now() } = {}) {
  if (!sb || !EN_ROUTE_END_REASONS.includes(reason) || (!bookingId && !easerId)) {
    return { ok: false, ended: [], error: 'bookingId or easerId and a known reason are required' };
  }
  try {
    const at = new Date(nowMs).toISOString();
    let query = sb.from(EN_ROUTE_TABLE).update({
      lat: null,
      lng: null,
      accuracy_m: null,
      recorded_at: null,
      eta_seconds: null,
      eta_source: null,
      token_hash: null,
      tracker_minutes: null,
      tracker_pushed_at: null,
      ended_at: at,
      end_reason: reason,
      updated_at: at,
    });
    if (bookingId) query = query.eq('booking_id', bookingId);
    if (easerId) query = query.eq('easer_id', easerId);
    if (enRouteAt) query = query.eq('en_route_at', enRouteAt);
    const { data: ended, error } = await query.is('ended_at', null).select(ENDED_ROW_FIELDS);
    if (error) {
      if (isMissingEnRouteSchema(error)) return { ok: true, ended: [], skipped: 'unavailable' };
      console.error('[en-route-location] end failed:', error.message || error);
      return { ok: false, ended: [], error: error.message || String(error) };
    }
    const neutral = enRouteEndIsNeutral(reason);
    for (const row of ended || []) {
      const startedMs = Date.parse(row.started_at || '');
      const durationSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 1000)) : null;
      const shared = { pointCount: row.point_count ?? null, durationSeconds, client: row.client || null };
      await logActivity(sb, {
        bookingId: row.booking_id,
        eventType: 'en_route_location_ended',
        actorType: neutral ? 'system' : actor,
        actorName: 'Location sharing',
        description: enRouteEndDescription(reason),
        metadata: neutral ? shared : { reason, ...shared },
      });
      await recordOperationalEvents(sb, enRouteEvent('en_route_location_ended', {
        bookingId: row.booking_id,
        easerId: row.easer_id,
        reasonCode: reason,
        payload: { durationSeconds, pointCount: row.point_count ?? null, client: row.client || null },
      }));
    }
    return { ok: true, ended: ended || [] };
  } catch (error) {
    console.error('[en-route-location] end failed:', error?.message || error);
    return { ok: false, ended: [], error: error?.message || String(error) };
  }
}

/**
 * The backstop, run by the arrival-nudge cron every 15 minutes: ends every open
 * share that no longer counts (a writer that forgot, the 2 hours, a phone quiet
 * for EN_ROUTE_QUIET_MS whose stop never arrived), and every open share while
 * the switch is off. Each end is conditional on the trip it read. Never throws.
 * Returns { ended, available }.
 */
export async function sweepEnRouteLocations(sb, { nowMs = Date.now(), env = process.env, limit = 500 } = {}) {
  if (!sb) return { ended: 0, available: null };
  try {
    const { data: rows, error } = await sb.from(EN_ROUTE_TABLE)
      .select('booking_id, easer_id, en_route_at, started_at, token_issued_at, recorded_at')
      .is('ended_at', null)
      .limit(limit);
    if (error) {
      if (isMissingEnRouteSchema(error)) return { ended: 0, available: false };
      console.error('[en-route-location] sweep read failed:', error.message || error);
      return { ended: 0, available: null, error: error.message || String(error) };
    }
    if (!rows?.length) return { ended: 0, available: true };
    const enabled = enRouteSharingEnabled(env);
    let bookingsById = new Map();
    if (enabled) {
      const { data: bookings, error: bookingError } = await sb.from('bookings')
        .select(EN_ROUTE_VERDICT_BOOKING_FIELDS.join(', '))
        .in('id', [...new Set(rows.map(row => row.booking_id))]);
      if (bookingError) {
        console.error('[en-route-location] sweep booking read failed:', bookingError.message || bookingError);
        return { ended: 0, available: true, error: bookingError.message || String(bookingError) };
      }
      bookingsById = new Map((bookings || []).map(b => [b.id, b]));
    }
    let ended = 0;
    for (const row of rows) {
      const reason = enabled ? classifyEnRouteEnd(bookingsById.get(row.booking_id), row, nowMs) : 'sharing_disabled';
      if (!reason) continue;
      const result = await endEnRouteLocation(sb, { bookingId: row.booking_id, reason, enRouteAt: row.en_route_at, nowMs });
      ended += result.ended?.length || 0;
    }
    return { ended, available: true };
  } catch (error) {
    console.error('[en-route-location] sweep failed:', error?.message || error);
    return { ended: 0, available: null, error: error?.message || String(error) };
  }
}

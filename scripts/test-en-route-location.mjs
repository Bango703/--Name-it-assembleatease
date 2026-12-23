#!/usr/bin/env node

/**
 * Optional Easer location from "On the way" until "Arrived" (owner, 2026-12-22).
 *
 * The lines this holds:
 *   - Only the latest point exists. There is nowhere to keep a route, and an
 *     ended share holds no coordinates and no token.
 *   - A share counts only while the job is on the way, with its own Easer, on
 *     the same trip, inside 2 hours. Every writer that leaves on the way ends
 *     it, and a sweep ends what they miss.
 *   - Nothing is collected without the Easer's recorded consent, or while
 *     EN_ROUTE_SHARING_ENABLED is off; a switch turned off ends live shares.
 *   - Migration 148 missing reads as "not shared", never as an error.
 *   - Dispatch, tiers, reliability and AI never read it, and no log, event or
 *     reply carries a coordinate (the start reply's job position aside).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import {
  EN_ROUTE_TABLE,
  EN_ROUTE_SHARE_MAX_MS,
  EN_ROUTE_STALE_MS,
  EN_ROUTE_QUIET_MS,
  EN_ROUTE_CLIENT_RULES,
  EN_ROUTE_END_REASONS,
  EN_ROUTE_ETA_SOURCES,
  EN_ROUTE_CLIENTS,
  CONSENT_SOURCE,
  CONSENT_SOURCES_FOR_CLIENT,
  EN_ROUTE_CONSENT_VERSION,
  EN_ROUTE_CONSENT_FIELDS,
  EN_ROUTE_VERDICT_BOOKING_FIELDS,
  MAX_PLAUSIBLE_SPEED_MPS,
  enRouteSharingEnabled,
  isMissingEnRouteSchema,
  enRouteConsentChoice,
  acceptedConsentSources,
  enRouteConsentOnRecord,
  hashTripToken,
  newTripToken,
  parseEnRoutePoint,
  estimateArrivalSeconds,
  enRouteShareQuiet,
  enRouteLocationVerdict,
  classifyEnRouteEnd,
  arrivalMinutes,
  lastSeenLabel,
  loadEnRouteLocations,
  loadArrivalEstimates,
  enRouteOwnerView,
  buildEnRouteMap,
  endEnRouteLocation,
  sweepEnRouteLocations,
  enRouteEndDescription,
  enRouteEndIsNeutral,
  EN_ROUTE_UNREAD_NOTE,
} from '../api/_en-route-location.js';
import { arrivalEstimateText } from '../api/booking/_customer-status.js';
import { handleEnRouteLocation } from '../api/booking/en-route-location.js';
import { handleEnRouteSharing } from '../api/assembler/en-route-sharing.js';
import { RATE_LIMITS } from '../api/_ratelimit.js';
import vm from 'node:vm';

const ROOT = new URL('../', import.meta.url);
const readText = async rel => (await fs.readFile(new URL(rel, ROOT), 'utf8')).replace(/\r\n/g, '\n');
const ON = { EN_ROUTE_SHARING_ENABLED: 'true' };
const OFF = {};

const T0 = Date.parse('2026-12-22T15:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const EASER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BOOKING = 'b0000000-0000-4000-8000-000000000001';
// The job's address and a point about 4 km north of it.
const SITE = { lat: 30.26721, lng: -97.74306 };
const NORTH = { lat: 30.30321, lng: -97.74306 };

// ── A. The rules ─────────────────────────────────────────────────────────────
{
  assert.equal(enRouteSharingEnabled({ EN_ROUTE_SHARING_ENABLED: 'true' }), true);
  for (const value of [undefined, '', 'TRUE', '1', 'yes', 'false']) {
    assert.equal(enRouteSharingEnabled({ EN_ROUTE_SHARING_ENABLED: value }), false, `"${value}" is off`);
  }
  for (const code of ['42P01', 'PGRST205', '42703', 'PGRST204', '42883', 'PGRST202']) {
    assert.equal(isMissingEnRouteSchema({ code }), true, `${code} means migration 148 is missing`);
  }
  assert.equal(isMissingEnRouteSchema({ code: '23514' }), false, 'a refused write is not a missing table');
  assert.equal(isMissingEnRouteSchema(null), false);

  // Consent: silence is undecided, a refusal stands, a choice under an older
  // disclosure is asked again.
  assert.equal(enRouteConsentChoice(null), 'undecided');
  assert.equal(enRouteConsentChoice({}), 'undecided');
  assert.equal(enRouteConsentChoice({ en_route_location_consent_at: iso(T0), en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION }), 'on');
  assert.equal(enRouteConsentChoice({ en_route_location_consent_at: iso(T0), en_route_location_consent_version: 'en-route-location-2026-01-01-v0' }), 'undecided',
    'a consent to an older disclosure reads as undecided');
  assert.equal(enRouteConsentChoice({ en_route_location_consent_at: iso(T0), en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION, en_route_location_declined_at: iso(T0 + 1) }), 'off');
  assert.equal(enRouteConsentChoice({ en_route_location_declined_at: iso(T0) }), 'off');
  // Per client: an app counts only its own yes, because each app shows its own
  // disclosure (the Android one is Google Play's prominent disclosure); the
  // website counts any.
  const yes = source => ({ en_route_location_consent_at: iso(T0), en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION, en_route_location_consent_source: source });
  assert.deepEqual(Object.keys(CONSENT_SOURCES_FOR_CLIENT).sort(), [...EN_ROUTE_CLIENTS].sort(), 'every client has a rule');
  assert.equal(acceptedConsentSources('web'), null);
  assert.deepEqual(acceptedConsentSources('android'), [CONSENT_SOURCE.android]);
  assert.deepEqual(acceptedConsentSources('ios'), [CONSENT_SOURCE.ios]);
  assert.equal(enRouteConsentChoice(yes(CONSENT_SOURCE.web), 'android'), 'undecided', 'a yes on the website is asked again in the Android app');
  assert.equal(enRouteConsentChoice(yes(CONSENT_SOURCE.ios), 'android'), 'undecided');
  assert.equal(enRouteConsentChoice(yes(CONSENT_SOURCE.web), 'ios'), 'undecided', 'and in the iPhone app');
  assert.equal(enRouteConsentChoice(yes(CONSENT_SOURCE.android), 'android'), 'on');
  assert.equal(enRouteConsentChoice(yes(CONSENT_SOURCE.ios), 'ios'), 'on');
  for (const source of Object.values(CONSENT_SOURCE)) assert.equal(enRouteConsentChoice(yes(source), 'web'), 'on', `the website counts a yes from ${source}`);
  assert.equal(enRouteConsentChoice({ ...yes(CONSENT_SOURCE.android), en_route_location_declined_at: iso(T0 + 1) }, 'android'), 'off');
  const consentRead = new Set();
  enRouteConsentChoice(new Proxy({ en_route_location_consent_at: 'x', en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION }, {
    get(target, key) { if (typeof key === 'string') consentRead.add(key); return target[key]; },
  }));
  assert.deepEqual([...consentRead].filter(c => !EN_ROUTE_CONSENT_FIELDS.includes(c)), [], 'the consent rule reads only EN_ROUTE_CONSENT_FIELDS');

  // Tokens: opaque, and only their hash is ever stored.
  const token = newTripToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  assert.notEqual(newTripToken(), token);
  assert.match(hashTripToken(token), /^[0-9a-f]{64}$/);
  assert.equal(hashTripToken(token), hashTripToken(token));

  // The client rules exist once and agree with the server constants.
  assert.equal(EN_ROUTE_CLIENT_RULES.maxMinutes, EN_ROUTE_SHARE_MAX_MS / 60000);
  assert.equal(EN_ROUTE_CLIENT_RULES.maxMinutes, 120);
  assert.equal(EN_ROUTE_CLIENT_RULES.staleAfterSeconds, EN_ROUTE_STALE_MS / 1000);
  assert.equal(EN_ROUTE_CLIENT_RULES.staleAfterSeconds, 300);
  assert.ok(Object.isFrozen(EN_ROUTE_CLIENT_RULES));
  for (const value of Object.values(EN_ROUTE_CLIENT_RULES)) assert.ok(Number.isFinite(value) && value > 0);

  // Points.
  const ok = parseEnRoutePoint({ lat: 30.123456789, lng: -97.987654321, accuracy: 14.6, fixAgeSeconds: 12, etaSeconds: 840.4, client: 'ios' }, T0);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.point, { lat: 30.12346, lng: -97.98765, accuracyM: 15, recordedAt: iso(T0 - 12000), etaSeconds: 840, client: 'ios' },
    'five decimals, whole metres, the time is now minus the fix age');
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 5, fixAgeSeconds: -40 }, T0).point.recordedAt, iso(T0), 'a negative age is clamped: never a future point');
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 5, fixAgeSeconds: 0, client: 'desktop' }, T0).point.client, null);
  for (const eta of [-1, 14401, 'soon', null, undefined, Infinity]) {
    assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 5, fixAgeSeconds: 0, etaSeconds: eta }, T0).point.etaSeconds, null, `eta ${String(eta)} is ignored`);
  }
  for (const bad of [
    { lat: 91, lng: -97, accuracy: 5, fixAgeSeconds: 0 },
    { lat: NaN, lng: -97, accuracy: 5, fixAgeSeconds: 0 },
    { lat: 30, lng: -181, accuracy: 5, fixAgeSeconds: 0 },
    { lat: 30, lng: -97, accuracy: -1, fixAgeSeconds: 0 },
    { lat: null, lng: null, accuracy: 5, fixAgeSeconds: 0 },
    { lat: '', lng: '', accuracy: 5, fixAgeSeconds: 0 },
    { lat: 30, lng: -97, accuracy: 5 },
    {},
  ]) {
    assert.equal(parseEnRoutePoint(bad, T0).reason, 'invalid', `${JSON.stringify(bad)} cannot be read (null is never 0,0)`);
  }
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 5, fixAgeSeconds: 601 }, T0).reason, 'old_point');
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 5, fixAgeSeconds: 600 }, T0).ok, true);
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 1001, fixAgeSeconds: 0 }, T0).reason, 'imprecise');
  assert.equal(parseEnRoutePoint({ lat: 30, lng: -97, accuracy: 1000, fixAgeSeconds: 0 }, T0).ok, true);

  // Estimates: the distance fallback, and the floor on a device route time.
  const fallback = estimateArrivalSeconds({ point: NORTH, site: SITE });
  assert.equal(fallback.source, 'distance_estimate');
  assert.ok(Math.abs(fallback.seconds - Math.round((4003 * 1.3) / 11.2)) <= 2, `about 4 km stretched for roads at 11.2 m/s (${fallback.seconds})`);
  const device = estimateArrivalSeconds({ point: NORTH, site: SITE, deviceEtaSeconds: 700 });
  assert.deepEqual(device, { seconds: 700, source: 'device_route' });
  const tampered = estimateArrivalSeconds({ point: NORTH, site: SITE, deviceEtaSeconds: 5 });
  assert.equal(tampered.source, 'device_route');
  assert.ok(tampered.seconds >= Math.ceil(4000 / MAX_PLAUSIBLE_SPEED_MPS), 'a "5 seconds away" from 4 km cannot stand');
  assert.equal(estimateArrivalSeconds({ point: NORTH, site: null }), null, 'no address on the map, no estimate');
  assert.deepEqual(estimateArrivalSeconds({ point: NORTH, site: null, deviceEtaSeconds: 300 }), { seconds: 300, source: 'device_route' });

  // The verdict: every way a share stops counting.
  const booking = { id: BOOKING, status: 'en_route', assembler_id: EASER, en_route_at: iso(T0) };
  const row = {
    booking_id: BOOKING, easer_id: EASER, en_route_at: '2026-12-22T15:00:00+00:00', started_at: iso(T0 + 1000),
    lat: NORTH.lat, lng: NORTH.lng, accuracy_m: 12, recorded_at: iso(T0 + 60000), eta_seconds: 900, eta_source: 'device_route', ended_at: null,
  };
  const verdict = enRouteLocationVerdict(booking, row, T0 + 120000);
  assert.ok(verdict, 'the same instant written two ways is the same trip');
  assert.equal(verdict.hasPoint, true);
  assert.equal(verdict.ageMs, 60000);
  assert.equal(verdict.fresh, true);
  assert.equal(verdict.remainingSeconds, 840, 'remaining = the estimate minus the age of the point');
  assert.equal(verdict.endsAt, iso(T0 + EN_ROUTE_SHARE_MAX_MS));
  assert.equal(enRouteLocationVerdict({ ...booking, status: 'arrived' }, row, T0 + 120000), null, 'status');
  assert.equal(enRouteLocationVerdict({ ...booking, status: 'confirmed' }, row, T0 + 120000), null, 'status');
  assert.equal(enRouteLocationVerdict({ ...booking, assembler_id: OTHER }, row, T0 + 120000), null, 'Easer');
  assert.equal(enRouteLocationVerdict({ ...booking, en_route_at: iso(T0 + 5000) }, row, T0 + 120000), null, 'a different trip');
  assert.equal(enRouteLocationVerdict({ ...booking, en_route_at: null }, row, T0 + 120000), null, 'en_route_at');
  assert.equal(enRouteLocationVerdict(booking, { ...row, ended_at: iso(T0 + 90000) }, T0 + 120000), null, 'ended');
  const lateRow = { ...row, recorded_at: iso(T0 + EN_ROUTE_SHARE_MAX_MS - 60000) };
  assert.equal(enRouteLocationVerdict(booking, lateRow, T0 + EN_ROUTE_SHARE_MAX_MS), null, '2 hours');
  assert.ok(enRouteLocationVerdict(booking, lateRow, T0 + EN_ROUTE_SHARE_MAX_MS - 1), 'still inside the 2 hours');
  // A phone that went quiet (its stop never arrived): no point and no start or
  // resume for 15 minutes. Nothing shows it, and the sweep ends it.
  assert.equal(EN_ROUTE_QUIET_MS, 15 * 60000);
  assert.ok(EN_ROUTE_QUIET_MS > 4 * EN_ROUTE_CLIENT_RULES.heartbeatSeconds * 1000, 'several heartbeats fit before a share is called quiet');
  const heard = T0 + 60000;
  assert.ok(enRouteLocationVerdict(booking, row, heard + EN_ROUTE_QUIET_MS), 'at exactly 15 minutes it still counts');
  assert.equal(enRouteLocationVerdict(booking, row, heard + EN_ROUTE_QUIET_MS + 1), null, 'quiet for 15 minutes: not shown');
  assert.equal(classifyEnRouteEnd(booking, row, heard + EN_ROUTE_QUIET_MS + 1), 'no_signal');
  assert.ok(enRouteLocationVerdict(booking, { ...row, token_issued_at: iso(heard + 10 * 60000) }, heard + EN_ROUTE_QUIET_MS + 1), 'a resume counts as hearing from the phone');
  const startedNoPoint = { ...row, lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null, token_issued_at: iso(T0 + 1000) };
  assert.ok(enRouteLocationVerdict(booking, startedNoPoint, T0 + 1000 + EN_ROUTE_QUIET_MS), 'a start with no point yet counts for 15 minutes');
  assert.equal(enRouteLocationVerdict(booking, startedNoPoint, T0 + 1000 + EN_ROUTE_QUIET_MS + 1), null, 'and then goes quiet too');
  assert.equal(enRouteShareQuiet({}, T0), false, 'a row with no time known is never called quiet');
  assert.equal(enRouteLocationVerdict(booking, null, T0), null);
  const verdictReads = new Set();
  enRouteLocationVerdict(new Proxy(booking, { get(target, key) { if (typeof key === 'string') verdictReads.add(key); return target[key]; } }), row, T0 + 1);
  assert.deepEqual([...verdictReads].filter(c => !EN_ROUTE_VERDICT_BOOKING_FIELDS.includes(c)), [], 'the verdict reads only EN_ROUTE_VERDICT_BOOKING_FIELDS');

  assert.equal(enRouteLocationVerdict(booking, row, T0 + 60000 + EN_ROUTE_STALE_MS).fresh, true, 'fresh at exactly 5 minutes');
  assert.equal(enRouteLocationVerdict(booking, row, T0 + 60000 + EN_ROUTE_STALE_MS + 1).fresh, false, 'stale past 5 minutes');
  const noPoint = enRouteLocationVerdict(booking, { ...row, lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null }, T0 + 1000);
  assert.equal(noPoint.hasPoint, false);
  assert.equal(noPoint.fresh, false);
  assert.equal(noPoint.lat, null);

  // Why a share ended.
  assert.equal(classifyEnRouteEnd(booking, row, T0 + 1000), null, 'still counts');
  assert.equal(classifyEnRouteEnd({ ...booking, status: 'arrived' }, row, T0), 'arrived');
  assert.equal(classifyEnRouteEnd({ ...booking, status: 'in_progress' }, row, T0), 'arrived');
  assert.equal(classifyEnRouteEnd({ ...booking, status: 'cancelled' }, row, T0), 'cancelled');
  assert.equal(classifyEnRouteEnd({ ...booking, status: 'confirmed', assembler_id: OTHER, en_route_at: null }, row, T0), 'reassigned');
  assert.equal(classifyEnRouteEnd({ ...booking, status: 'confirmed', en_route_at: null }, row, T0), 'status_changed');
  assert.equal(classifyEnRouteEnd({ ...booking, en_route_at: iso(T0 + 9000) }, row, T0 + 10000), 'status_changed', 'a new trip');
  assert.equal(classifyEnRouteEnd(booking, row, T0 + EN_ROUTE_SHARE_MAX_MS), 'time_limit');
  assert.equal(classifyEnRouteEnd(null, row, T0), 'status_changed', 'a booking that is gone');

  // Minutes the customer may be told.
  const fresh = (over = {}) => ({ hasPoint: true, fresh: true, accuracyM: 20, remainingSeconds: 600, etaSource: 'device_route', ...over });
  assert.equal(arrivalMinutes(fresh({ remainingSeconds: 61 })), 2, 'a route time rounds up to the minute');
  assert.equal(arrivalMinutes(fresh({ remainingSeconds: 60 })), 1);
  assert.equal(arrivalMinutes(fresh({ etaSource: 'distance_estimate', remainingSeconds: 60 })), 5, 'a distance estimate is never under 5');
  assert.equal(arrivalMinutes(fresh({ etaSource: 'distance_estimate', remainingSeconds: 301 })), 10, 'rounded up to the next 5 minutes');
  assert.equal(arrivalMinutes(fresh({ etaSource: 'distance_estimate', remainingSeconds: 900 })), 15);
  assert.equal(arrivalMinutes(fresh({ fresh: false })), null, 'stale: nothing');
  assert.equal(arrivalMinutes(fresh({ hasPoint: false })), null);
  assert.equal(arrivalMinutes(fresh({ remainingSeconds: 0 })), null, 'an estimate already used up says nothing');
  assert.equal(arrivalMinutes(fresh({ remainingSeconds: -30 })), null);
  assert.equal(arrivalMinutes(fresh({ remainingSeconds: null })), null);
  assert.equal(arrivalMinutes(fresh({ accuracyM: 1500 })), null, 'imprecise: nothing');
  assert.equal(arrivalMinutes(fresh({ etaSource: null })), null);
  assert.equal(arrivalMinutes(null), null);

  // The customer's sentence, every range.
  const words = [[0.4, 'Almost there.'], [1, 'Almost there.'], [2, 'About 2 minutes away.'], [10, 'About 10 minutes away.'],
    [11, 'About 10 minutes away.'], [13, 'About 15 minutes away.'], [27, 'About 25 minutes away.'], [58, 'About 55 minutes away.'],
    [59, 'About 55 minutes away.'], [60, 'More than an hour away.'], [200, 'More than an hour away.']];
  for (const [minutes, text] of words) assert.equal(arrivalEstimateText(minutes), text, `${minutes} min`);
  for (const nothing of [null, undefined, 0, -3, NaN, 'soon']) assert.equal(arrivalEstimateText(nothing), null, `${String(nothing)} says nothing`);

  // AGENTS.md names every sentence a customer can read, as the function writes it.
  const agentsRule = (await readText('AGENTS.md')).split('\n').find(line => line.startsWith('Location sharing on the way to a job')) || '';
  const forms = new Set();
  for (let minutes = 0.5; minutes <= 240; minutes += 0.5) forms.add(arrivalEstimateText(minutes).replace(/\d+/, 'N'));
  for (const form of forms) assert.ok(agentsRule.includes(`"${form}"`), `AGENTS.md names ${form}`);

  // The owner's labels.
  assert.equal(lastSeenLabel(10000), 'Last seen just now');
  assert.equal(lastSeenLabel(59999), 'Last seen just now');
  assert.equal(lastSeenLabel(60000), 'Last seen 1 min ago');
  assert.equal(lastSeenLabel(9 * 60000 + 5000), 'Last seen 9 min ago');
  assert.equal(enRouteEndDescription('arrived'), 'Location sharing ended: they arrived.');
  assert.equal(enRouteEndDescription('time_limit'), 'Location sharing ended: 2 hours passed.');
  for (const reason of ['easer_stopped', 'consent_withdrawn', 'sharing_disabled', 'no_signal']) {
    assert.equal(enRouteEndDescription(reason), 'Location sharing ended.', `${reason} never says the Easer turned it off`);
    assert.equal(enRouteEndIsNeutral(reason), true, `${reason}: the timeline row carries no reason`);
  }
  for (const reason of ['arrived', 'cancelled', 'reassigned', 'status_changed', 'time_limit']) assert.equal(enRouteEndIsNeutral(reason), false, reason);
  console.log('PASS the share rules: consent, tokens, points, estimates, the verdict, the 2-hour cap and every label');
}

// ── A fake database that behaves like migration 148 ─────────────────────────
let clock = T0;
const now = () => clock;

function shareRows(db) { return db[EN_ROUTE_TABLE] || (db[EN_ROUTE_TABLE] = []); }

// Migration 148's CHECKs, held on every row after every step.
function checkRows(db) {
  for (const r of shareRows(db)) {
    const point = [r.lat, r.lng, r.accuracy_m, r.recorded_at, r.eta_seconds, r.eta_source];
    assert.ok(point.every(v => v == null) || (r.lat != null && r.lng != null && r.recorded_at != null), 'point_check');
    assert.equal(r.ended_at == null, r.end_reason == null, 'ended_check');
    if (r.ended_at != null) assert.ok(r.lat == null && r.lng == null && r.token_hash == null, 'an ended share holds no point and no token');
    if (r.end_reason != null) assert.ok(EN_ROUTE_END_REASONS.includes(r.end_reason));
    if (r.eta_source != null) assert.ok(EN_ROUTE_ETA_SOURCES.includes(r.eta_source));
    if (r.client != null) assert.ok(EN_ROUTE_CLIENTS.includes(r.client));
  }
  assert.equal(new Set(shareRows(db).map(r => r.booking_id)).size, shareRows(db).length, 'one row per booking');
}

const rpcs = {
  start_en_route_share(a, db) {
    const b = (db.bookings || []).find(r => r.id === a.p_booking_id);
    if (!b) return { data: 'not_found', error: null };
    if (b.assembler_id !== a.p_easer_id) return { data: 'not_assigned', error: null };
    if (b.status !== 'en_route' || !b.en_route_at) return { data: 'not_on_the_way', error: null };
    if (clock >= Date.parse(b.en_route_at) + a.p_max_seconds * 1000) return { data: 'time_limit', error: null };
    // Migration 148 reads the consent again with the profile row locked.
    const c = (db.profiles || []).find(r => r.id === a.p_easer_id);
    if (!c || c.en_route_location_declined_at || !c.en_route_location_consent_at || c.en_route_location_consent_version !== a.p_consent_version
      || a.p_consent_version !== EN_ROUTE_CONSENT_VERSION
      || (a.p_consent_sources != null && !a.p_consent_sources.includes(c.en_route_location_consent_source))) {
      return { data: 'not_consented', error: null };
    }
    const rows = shareRows(db);
    const s = rows.find(r => r.booking_id === a.p_booking_id);
    const at = iso(clock);
    if (s && s.easer_id === a.p_easer_id && Date.parse(s.en_route_at) === Date.parse(b.en_route_at)) {
      const wasEnded = s.ended_at != null;
      Object.assign(s, { token_hash: a.p_token_hash, token_issued_at: at, client: a.p_client, ended_at: null, end_reason: null, updated_at: at });
      return { data: wasEnded ? 'restarted' : 'resumed', error: null };
    }
    const next = {
      booking_id: a.p_booking_id, easer_id: a.p_easer_id, en_route_at: b.en_route_at, started_at: at, token_hash: a.p_token_hash, token_issued_at: at,
      client: a.p_client, lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null, point_count: 0,
      tracker_minutes: null, tracker_pushed_at: null, ended_at: null, end_reason: null, updated_at: at,
    };
    if (s) Object.assign(s, next); else rows.push(next);
    return { data: 'started', error: null };
  },
  record_en_route_location(a, db) {
    const hit = shareRows(db).find(r => r.token_hash === a.p_token_hash);
    if (!hit) return { data: 'ended', error: null };
    const b = (db.bookings || []).find(r => r.id === hit.booking_id) || {};
    if (hit.ended_at) return { data: 'ended', error: null };
    if ((db.profiles || []).find(r => r.id === hit.easer_id)?.en_route_location_declined_at) return { data: 'consent_withdrawn', error: null };
    if (b.status !== 'en_route' || b.assembler_id !== hit.easer_id || Date.parse(b.en_route_at) !== Date.parse(hit.en_route_at)) return { data: 'not_on_the_way', error: null };
    if (clock >= Date.parse(hit.en_route_at) + a.p_max_seconds * 1000) return { data: 'time_limit', error: null };
    if (hit.recorded_at && Date.parse(a.p_recorded_at) <= Date.parse(hit.recorded_at)) return { data: 'older_than_saved', error: null };
    Object.assign(hit, {
      lat: a.p_lat, lng: a.p_lng, accuracy_m: a.p_accuracy_m, recorded_at: a.p_recorded_at,
      eta_seconds: a.p_eta_seconds, eta_source: a.p_eta_source, point_count: hit.point_count + 1, updated_at: iso(clock),
    });
    return { data: 'stored', error: null };
  },
};

function world({ booking = {}, profile = {}, rows = [], missingColumns = {}, failOn = {}, rpc = rpcs } = {}) {
  return createFakeSupabase({
    tables: {
      bookings: [{
        id: BOOKING, ref: 'AAE-TEST00001', status: 'en_route', assembler_id: EASER, assembler_name: 'Pat Lee', en_route_at: iso(T0),
        address: '100 Congress Ave, Austin, TX 78701', service_lat: SITE.lat, service_lng: SITE.lng, service: 'TV Mounting', ...booking,
      }],
      profiles: [{
        id: EASER, role: 'assembler', en_route_location_consent_at: iso(T0 - 86400000), en_route_location_consent_source: 'ios_app',
        en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION, en_route_location_declined_at: null, ...profile,
      }, { id: OTHER, role: 'assembler', en_route_location_consent_at: iso(T0 - 86400000), en_route_location_consent_source: 'ios_app', en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION }],
      [EN_ROUTE_TABLE]: rows,
      activity_logs: [],
      operational_events: [],
    },
    missingColumns,
    failOn,
    rpc,
  });
}

const replies = [];
function mockRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    // Node's setHeader returns the response, so chaining on it must still answer.
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; replies.push({ status: this.statusCode, body }); return this; },
  };
}

const requireAssignedWorkEaser = async (req) => {
  const auth = String(req.headers?.authorization || '');
  if (!auth.startsWith('Bearer ')) return { ok: false, status: 401, error: 'Unauthorized' };
  return { ok: true, user: { id: auth.slice(7) }, profile: { id: auth.slice(7) } };
};
const authenticateBearerUser = async (req) => {
  const auth = String(req.headers?.authorization || '');
  if (!auth.startsWith('Bearer ')) return { ok: false, status: 401, error: 'Unauthorized' };
  return { ok: true, user: { id: auth.slice(7) } };
};
const allow = async () => ({ ok: true, retryAfterSeconds: 0 });
const refuse = async () => ({ ok: false, retryAfterSeconds: 42 });
// Refuses one limit by name and records every limit asked, in order.
const refuseOnly = (name, asked = []) => async (type, key) => {
  asked.push({ type, key });
  return type === name ? { ok: false, retryAfterSeconds: 42 } : { ok: true, retryAfterSeconds: 0 };
};
const noGeocode = async () => { throw new Error('geocode must not be called'); };

async function call(sb, body, { bearer = EASER, token = null, env = ON, limit = allow, geocode = noGeocode, method = 'POST', ip = null } = {}) {
  const headers = {};
  if (ip) headers['x-forwarded-for'] = ip;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (token) headers['x-aae-trip-token'] = token;
  const res = mockRes();
  await handleEnRouteLocation({ method, headers, body }, res, {
    supabase: sb, env, now, checkLimit: limit, requireAssignedWorkEaser, geocodeAddress: geocode,
  });
  if (sb.db) checkRows(sb.db);
  return res;
}
const point = (over = {}) => ({ action: 'point', lat: NORTH.lat, lng: NORTH.lng, accuracy: 12, fixAgeSeconds: 3, client: 'ios', ...over });
const rpcCalls = sb => sb.log.filter(entry => entry.rpc);

// ── B. The endpoint: start ──────────────────────────────────────────────────
{
  clock = T0 + 30000;

  const sb = world();
  const noBearer = await call(sb, { action: 'start', bookingId: BOOKING, client: 'ios' }, { bearer: null });
  assert.equal(noBearer.statusCode, 401, 'start needs the Easer signed in');
  assert.equal(noBearer.headers['cache-control'], 'private, no-store');

  const wrongMethod = await call(sb, {}, { method: 'GET' });
  assert.equal(wrongMethod.statusCode, 405);

  // Someone else's job: refused before anything is minted or stored.
  const other = world();
  const refused = await call(other, { action: 'start', bookingId: BOOKING, client: 'ios' }, { bearer: OTHER, env: ON });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.body.reason, 'not_assigned');
  assert.equal(refused.body.sharing, false);
  assert.equal(rpcCalls(other).length, 0, 'no share is started for an Easer who is not on the job');
  assert.equal(shareRows(other.db).length, 0);

  // A crew helper is refused the same way: status, and the trip, stay with the lead.
  const helper = world({ booking: { assembler_id: EASER } });
  const helperReply = await call(helper, { action: 'start', bookingId: BOOKING, client: 'web' }, { bearer: OTHER });
  assert.equal(helperReply.statusCode, 403);

  // Off: nothing is read, nothing is stored.
  const off = world();
  const offReply = await call(off, { action: 'start', bookingId: BOOKING, client: 'ios' }, { env: OFF });
  assert.deepEqual([offReply.statusCode, offReply.body], [200, { ok: true, sharing: false, reason: 'off' }]);
  assert.equal(off.log.filter(e => e.table === 'profiles' || e.table === EN_ROUTE_TABLE || e.rpc).length, 0, 'the switch off reads and stores nothing');

  // No consent, a refusal, or a consent to an older disclosure.
  for (const profile of [
    { en_route_location_consent_at: null, en_route_location_consent_version: null },
    { en_route_location_declined_at: iso(T0) },
    { en_route_location_consent_version: 'en-route-location-2026-01-01-v0' },
  ]) {
    const w = world({ profile });
    const reply = await call(w, { action: 'start', bookingId: BOOKING, client: 'ios' });
    assert.deepEqual([reply.statusCode, reply.body], [200, { ok: true, sharing: false, reason: 'not_consented' }], JSON.stringify(profile));
    assert.equal(rpcCalls(w).length, 0, 'nothing starts without the consent on record');
  }

  // Not on the way, and past the 2 hours.
  const confirmed = world({ booking: { status: 'confirmed', en_route_at: null } });
  assert.equal((await call(confirmed, { action: 'start', bookingId: BOOKING, client: 'ios' })).body.reason, 'not_on_the_way');
  assert.equal(shareRows(confirmed.db).length, 0);
  const late = world({ booking: { en_route_at: iso(clock - EN_ROUTE_SHARE_MAX_MS) } });
  const lateReply = await call(late, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.deepEqual([lateReply.statusCode, lateReply.body.sharing, lateReply.body.reason], [200, false, 'time_limit']);
  assert.equal(shareRows(late.db).length, 0, 'nothing starts after the 2 hours');

  const missingBooking = await call(world(), { action: 'start', bookingId: 'b0000000-0000-4000-8000-00000000ffff', client: 'ios' });
  assert.equal(missingBooking.statusCode, 404);

  // A booking id that is not one, or no client: refused before any read, as the
  // caller's mistake (never a server error the owner is shown).
  for (const bookingId of ['not-a-uuid', 'AAE-TEST00001', '', 42, null]) {
    const w = world();
    const reply = await call(w, { action: 'start', bookingId, client: 'ios' });
    assert.deepEqual([reply.statusCode, reply.body], [400, { ok: false, sharing: false, reason: 'invalid', error: 'bookingId is required' }], String(bookingId));
    assert.equal(w.log.filter(e => e.table || e.rpc).length, 0, `${String(bookingId)}: nothing is read`);
    assert.equal(w.db.operational_events.length, 0, 'and no failure is recorded');
  }
  for (const client of [undefined, 'desktop', '']) {
    const w = world();
    const reply = await call(w, { action: 'start', bookingId: BOOKING, client });
    assert.deepEqual([reply.statusCode, reply.body.reason, reply.body.sharing], [400, 'invalid', false], `client ${String(client)}`);
    assert.equal(w.log.filter(e => e.table || e.rpc).length, 0);
  }

  // A yes given on the website does not start a share from the Android app,
  // which must show its own disclosure first; it does from the website.
  const webYes = world({ profile: { en_route_location_consent_source: CONSENT_SOURCE.web } });
  const fromAndroid = await call(webYes, { action: 'start', bookingId: BOOKING, client: 'android' });
  assert.deepEqual([fromAndroid.statusCode, fromAndroid.body], [200, { ok: true, sharing: false, reason: 'not_consented' }]);
  assert.equal(rpcCalls(webYes).length, 0);
  assert.equal((await call(webYes, { action: 'start', bookingId: BOOKING, client: 'web' })).body.sharing, true);

  // Turned off on another screen between the early read and the start: the
  // start reads the consent again under its lock, and nothing opens.
  const race = world({ rpc: { ...rpcs, start_en_route_share(a, db) { db.profiles[0].en_route_location_declined_at = iso(clock); return rpcs.start_en_route_share(a, db); } } });
  const raced = await call(race, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.deepEqual([raced.statusCode, raced.body], [200, { ok: true, sharing: false, reason: 'not_consented' }]);
  assert.equal(shareRows(race.db).length, 0, 'no share opens after the Easer turned it off');
  assert.equal(race.db.activity_logs.length, 0, 'and the timeline says nothing started');

  // Migration 148 missing: "not available", never an error.
  const noColumns = world({ missingColumns: { profiles: ['en_route_location_consent_at'] } });
  const noColumnsReply = await call(noColumns, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.deepEqual([noColumnsReply.statusCode, noColumnsReply.body], [200, { ok: true, sharing: false, reason: 'unavailable' }]);
  for (const code of ['PGRST202', '42883', '42P01']) {
    const noFunction = world({ rpc: { start_en_route_share: () => ({ data: null, error: { code, message: 'missing' } }) } });
    const reply = await call(noFunction, { action: 'start', bookingId: BOOKING, client: 'ios' });
    assert.deepEqual([reply.statusCode, reply.body.reason], [200, 'unavailable'], `${code} is migration 148 missing, never a 500`);
  }

  // Any other failure is said plainly, and the owner can see it.
  const broken = world({ rpc: { start_en_route_share: () => ({ data: null, error: { code: '40001', message: 'serialization' } }) } });
  const brokenReply = await call(broken, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.equal(brokenReply.statusCode, 503);
  assert.deepEqual(brokenReply.body, { ok: false, sharing: false, reason: 'try_again', error: 'Location sharing did not start. Try again.' });
  assert.ok(broken.db.operational_events.some(e => e.event_type === 'en_route_location_failed'));

  // Too many starts.
  const limited = await call(world(), { action: 'start', bookingId: BOOKING, client: 'ios' }, { limit: refuse });
  assert.deepEqual([limited.statusCode, limited.body], [429, { ok: false, sharing: false, reason: 'too_frequent', retryAfterSeconds: 42 }], 'a refused start says nothing is shared');
  assert.equal(limited.headers['retry-after'], '42');

  // It starts.
  const go = world();
  const started = await call(go, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.equal(started.statusCode, 200);
  assert.equal(started.body.sharing, true);
  assert.match(started.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(started.body.endsAt, iso(T0 + EN_ROUTE_SHARE_MAX_MS), 'the 2 hours count from On the way');
  assert.deepEqual(started.body.rules, EN_ROUTE_CLIENT_RULES);
  assert.deepEqual(started.body.destination, SITE);
  const startCall = rpcCalls(go).find(e => e.rpc === 'start_en_route_share');
  assert.deepEqual([startCall.args.p_consent_version, startCall.args.p_consent_sources], [EN_ROUTE_CONSENT_VERSION, [CONSENT_SOURCE.ios]],
    'the start checks the consent again with the version and the sources this client counts');
  const stored = shareRows(go.db)[0];
  assert.equal(stored.token_hash, hashTripToken(started.body.token), 'only the hash is stored');
  assert.ok(!JSON.stringify(go.db).includes(started.body.token), 'the token itself is stored nowhere');
  assert.equal(stored.client, 'ios');
  assert.equal(go.db.activity_logs.filter(e => e.event_type === 'en_route_location_started').length, 1);
  assert.equal(go.db.activity_logs[0].description, 'Location sharing started.');

  // A resume rotates the token and adds no second timeline line; the old token stops.
  clock += 5000;
  const resumed = await call(go, { action: 'start', bookingId: BOOKING, client: 'web' });
  assert.equal(resumed.statusCode, 200);
  assert.notEqual(resumed.body.token, started.body.token);
  assert.equal(go.db.activity_logs.filter(e => e.event_type === 'en_route_location_started').length, 1, 'a resume is not a new start');
  assert.equal((await call(go, point(), { token: started.body.token, bearer: null })).statusCode, 410, 'the rotated-out token is dead');
  assert.equal((await call(go, point(), { token: resumed.body.token, bearer: null })).body.stored, true);

  // No address on the map yet: geocoded once and cached, the way Arrived does.
  const unmapped = world({ booking: { service_lat: null, service_lng: null } });
  let lookups = 0;
  const geocode = async () => { lookups += 1; return { ok: true, lat: 30.1, lng: -97.6, source: 'us_census' }; };
  const mapped = await call(unmapped, { action: 'start', bookingId: BOOKING, client: 'web' }, { geocode });
  assert.deepEqual(mapped.body.destination, { lat: 30.1, lng: -97.6 });
  assert.equal(lookups, 1);
  assert.equal(unmapped.db.bookings[0].service_lat, 30.1, 'the address position is cached');
  const failedLookup = await call(world({ booking: { service_lat: null, service_lng: null } }), { action: 'start', bookingId: BOOKING, client: 'web' },
    { geocode: async () => ({ ok: false, reason: 'timeout' }) });
  assert.deepEqual([failedLookup.statusCode, failedLookup.body.sharing, failedLookup.body.destination], [200, true, null], 'a failed lookup is no destination, never a failed start');
  console.log('PASS start: signed-in lead Easer only, consent on record, on the way, inside 2 hours; migration 148 missing is "unavailable"');
}

// ── B. The endpoint: points ─────────────────────────────────────────────────
{
  clock = T0 + 60000;
  const sb = world();
  const { body: { token } } = await call(sb, { action: 'start', bookingId: BOOKING, client: 'ios' });

  assert.deepEqual((await call(sb, point(), { bearer: EASER })).body, { ok: false, sharing: false, reason: 'no_token' }, 'a sign-in is not a trip token');
  assert.equal((await call(sb, point(), { bearer: null })).statusCode, 401);
  assert.deepEqual((await call(sb, point(), { token: newTripToken(), bearer: null })).body, { ok: false, sharing: false, reason: 'ended' });
  assert.equal((await call(sb, point(), { token: newTripToken(), bearer: null })).statusCode, 410);

  for (const bad of [{ lat: 91 }, { lat: NaN }, { accuracy: -5 }, { lng: 'east' }]) {
    const reply = await call(sb, point(bad), { token, bearer: null });
    assert.deepEqual([reply.statusCode, reply.body], [400, { ok: false, code: 'INVALID_LOCATION', error: 'This location could not be read.' }], JSON.stringify(bad));
  }
  const imprecise = await call(sb, point({ accuracy: 1500 }), { token, bearer: null });
  assert.deepEqual([imprecise.statusCode, imprecise.body.stored, imprecise.body.reason, imprecise.body.sharing], [200, false, 'imprecise', true]);
  const old = await call(sb, point({ fixAgeSeconds: 900 }), { token, bearer: null });
  assert.deepEqual([old.body.stored, old.body.reason], [false, 'old_point']);
  assert.equal(shareRows(sb.db)[0].lat, null, 'neither was stored');

  const first = await call(sb, point({ lat: 30.303214, fixAgeSeconds: 3 }), { token, bearer: null });
  assert.deepEqual([first.statusCode, first.body], [200, { ok: true, sharing: true, stored: true, reason: null, endsAt: iso(T0 + EN_ROUTE_SHARE_MAX_MS) }]);
  const row = shareRows(sb.db)[0];
  assert.equal(row.lat, 30.30321);
  assert.equal(row.recorded_at, iso(clock - 3000));
  assert.equal(row.eta_source, 'distance_estimate', 'no phone route time: the distance estimate');
  assert.equal(row.point_count, 1);

  // Only the latest point: a second one replaces the first, an older one is not stored.
  clock += 30000;
  await call(sb, point({ lat: 30.29, etaSeconds: 600 }), { token, bearer: null });
  assert.equal(shareRows(sb.db).length, 1, 'one row, never a trail');
  assert.equal(shareRows(sb.db)[0].lat, 30.29);
  assert.equal(shareRows(sb.db)[0].eta_source, 'device_route');
  assert.equal(shareRows(sb.db)[0].point_count, 2);
  const older = await call(sb, point({ lat: 30.5, fixAgeSeconds: 120 }), { token, bearer: null });
  assert.deepEqual([older.body.stored, older.body.reason], [false, 'older_than_saved']);
  assert.equal(shareRows(sb.db)[0].lat, 30.29);

  const limited = await call(sb, point(), { token, bearer: null, limit: refuseOnly('en_route_location') });
  assert.deepEqual([limited.statusCode, limited.body], [429, { ok: false, sharing: true, reason: 'too_frequent', retryAfterSeconds: 42 }]);

  // Per address, before the token is looked up: guessing tokens reads nothing.
  for (const body of [point(), { action: 'stop' }]) {
    const asked = [];
    const before = sb.log.length;
    const blocked = await call(sb, body, { token: newTripToken(), bearer: null, ip: '203.0.113.9', limit: refuseOnly('en_route_token', asked) });
    assert.deepEqual([blocked.statusCode, blocked.body], [429, { ok: false, reason: 'too_frequent', retryAfterSeconds: 42 }], `${body.action}: refused, sharing unknown`);
    assert.deepEqual(asked, [{ type: 'en_route_token', key: '203.0.113.9' }], `${body.action}: the address limit is asked first, by address`);
    assert.equal(sb.log.slice(before).filter(e => e.table || e.rpc).length, 0, `${body.action}: no read before the limit`);
  }
  const askedForPoint = [];
  await call(sb, point({ fixAgeSeconds: 0 }), { token, bearer: null, limit: refuseOnly('none', askedForPoint) });
  assert.deepEqual(askedForPoint.map(a => a.type), ['en_route_token', 'en_route_location'], 'a point passes the address limit, then the share limit');

  // Arrived committed before this point: the share ends with that reason.
  sb.db.bookings[0].status = 'arrived';
  clock += 30000;
  const after = await call(sb, point({ lat: 30.28 }), { token, bearer: null });
  assert.deepEqual([after.statusCode, after.body.reason, after.body.sharing], [410, 'not_on_the_way', false]);
  assert.equal(shareRows(sb.db)[0].end_reason, 'arrived');
  assert.equal(shareRows(sb.db)[0].lat, null, 'and its point is gone');
  assert.equal((await call(sb, point(), { token, bearer: null })).statusCode, 410, 'a late point never revives it');

  // The 2 hours run out mid-trip.
  const long = world({ profile: { en_route_location_consent_source: CONSENT_SOURCE.android } });
  const { body: { token: t2 } } = await call(long, { action: 'start', bookingId: BOOKING, client: 'android' });
  await call(long, point(), { token: t2, bearer: null });
  clock = T0 + EN_ROUTE_SHARE_MAX_MS;
  const capped = await call(long, point({ fixAgeSeconds: 0 }), { token: t2, bearer: null });
  assert.deepEqual([capped.statusCode, capped.body.reason], [410, 'time_limit']);
  assert.equal(shareRows(long.db)[0].end_reason, 'time_limit');

  // The switch turned off: the next point ends the share, so no phone keeps sending.
  clock = T0 + 60000;
  const kill = world();
  const { body: { token: t3 } } = await call(kill, { action: 'start', bookingId: BOOKING, client: 'web' });
  await call(kill, point(), { token: t3, bearer: null });
  const offReply = await call(kill, point({ fixAgeSeconds: 0 }), { token: t3, bearer: null, env: OFF });
  assert.deepEqual([offReply.statusCode, offReply.body], [410, { ok: false, sharing: false, reason: 'off' }]);
  assert.deepEqual([shareRows(kill.db)[0].end_reason, shareRows(kill.db)[0].lat, shareRows(kill.db)[0].token_hash], ['sharing_disabled', null, null]);

  // Turned off on another screen: the next point is refused and ends the share,
  // even before the off write's own end has run.
  clock = T0 + 60000;
  const withdrawn = world();
  const { body: { token: t5 } } = await call(withdrawn, { action: 'start', bookingId: BOOKING, client: 'ios' });
  await call(withdrawn, point(), { token: t5, bearer: null });
  withdrawn.db.profiles[0].en_route_location_declined_at = iso(clock);
  clock += 30000;
  const afterOff = await call(withdrawn, point({ fixAgeSeconds: 0 }), { token: t5, bearer: null });
  assert.deepEqual([afterOff.statusCode, afterOff.body], [410, { ok: false, sharing: false, reason: 'consent_withdrawn' }]);
  assert.deepEqual([shareRows(withdrawn.db)[0].end_reason, shareRows(withdrawn.db)[0].lat, shareRows(withdrawn.db)[0].token_hash], ['consent_withdrawn', null, null]);

  // Migration 148 missing.
  const missing = world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: '42P01', message: 'relation does not exist' } } } });
  const missingReply = await call(missing, point(), { token: newTripToken(), bearer: null });
  assert.deepEqual([missingReply.statusCode, missingReply.body.reason], [410, 'unavailable']);

  // A database failure is not the end of the share.
  const flaky = world();
  const { body: { token: t4 } } = await call(flaky, { action: 'start', bookingId: BOOKING, client: 'ios' });
  const failing = world({ rows: shareRows(flaky.db), rpc: { record_en_route_location: () => ({ data: null, error: { code: '57014', message: 'timeout' } }) } });
  const failReply = await call(failing, point(), { token: t4, bearer: null });
  assert.deepEqual([failReply.statusCode, failReply.body], [503, { ok: false, sharing: true, reason: 'try_again' }]);
  console.log('PASS points: trip token only, one latest point, older or imprecise ones dropped, Arrived and the 2 hours end it, the switch off ends it');
}

// ── B. Stop, and the consent endpoint ───────────────────────────────────────
{
  clock = T0 + 60000;
  const sb = world();
  const { body: { token } } = await call(sb, { action: 'start', bookingId: BOOKING, client: 'ios' });
  await call(sb, point(), { token, bearer: null });
  const stop = await call(sb, { action: 'stop' }, { token, bearer: null });
  assert.deepEqual([stop.statusCode, stop.body], [200, { ok: true, sharing: false, reason: 'stopped' }]);
  assert.deepEqual([shareRows(sb.db)[0].end_reason, shareRows(sb.db)[0].lat, shareRows(sb.db)[0].token_hash], ['easer_stopped', null, null]);
  assert.equal((await call(sb, point({ fixAgeSeconds: 0 }), { token, bearer: null })).statusCode, 410, 'a late point after a stop never revives the share');
  const ended = sb.db.activity_logs.filter(e => e.event_type === 'en_route_location_ended');
  assert.deepEqual(ended.map(e => e.description), ['Location sharing ended.'], 'neutral: the timeline never says the Easer turned it off');
  // Only a signed-in start reopens it, on the same trip.
  const again = await call(sb, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.equal(again.body.sharing, true);
  assert.equal(shareRows(sb.db)[0].ended_at, null);

  // A stop that was not written is never answered as one: the phone says
  // "stopped" only on a 200.
  for (const auth of ['token', 'bearer']) {
    const w = world();
    const { body: { token: t6 } } = await call(w, { action: 'start', bookingId: BOOKING, client: 'ios' });
    const failing = world({ rows: shareRows(w.db), failOn: { [EN_ROUTE_TABLE]: { update: { code: '57014', message: 'timeout' } } } });
    const reply = auth === 'token'
      ? await call(failing, { action: 'stop' }, { token: t6, bearer: null })
      : await call(failing, { action: 'stop', bookingId: BOOKING }, { bearer: EASER });
    assert.deepEqual([reply.statusCode, reply.body], [503, { ok: false, sharing: true, reason: 'try_again' }], `${auth}: a failed write is not "stopped"`);
    assert.equal(shareRows(failing.db)[0].ended_at, null);
  }
  const badStop = await call(sb, { action: 'stop', bookingId: 'AAE-TEST00001' }, { bearer: EASER });
  assert.deepEqual([badStop.statusCode, badStop.body.reason], [400, 'invalid'], 'a booking id that is not one is the caller\'s mistake');
  const notMine = await call(sb, { action: 'stop', bookingId: BOOKING }, { bearer: OTHER });
  assert.equal(notMine.statusCode, 403);
  assert.equal(shareRows(sb.db)[0].ended_at, null, 'another Easer cannot stop it');
  const mine = await call(sb, { action: 'stop', bookingId: BOOKING }, { bearer: EASER });
  assert.equal(mine.body.reason, 'stopped');
  assert.equal(shareRows(sb.db)[0].end_reason, 'easer_stopped');

  const consent = async (w, method, body, { bearer = EASER, env = ON, limit = allow, query = {} } = {}) => {
    const res = mockRes();
    await handleEnRouteSharing({ method, headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, body, query }, res,
      { supabase: w, env, now, checkLimit: limit, authenticateBearerUser });
    checkRows(w.db);
    return res;
  };

  assert.equal((await consent(world(), 'GET', null, { bearer: null })).statusCode, 401);
  assert.equal((await consent(world(), 'DELETE', null)).statusCode, 405);
  const stranger = createFakeSupabase({ tables: { profiles: [{ id: EASER, role: 'customer' }] } });
  stranger.db[EN_ROUTE_TABLE] = [];
  assert.equal((await consent(stranger, 'GET', null)).statusCode, 403, 'Easers only');

  const fresh = world({ profile: { en_route_location_consent_at: null, en_route_location_consent_version: null, en_route_location_consent_source: null } });
  const undecided = await consent(fresh, 'GET', null);
  assert.equal(undecided.statusCode, 200);
  assert.deepEqual(undecided.body, {
    ok: true, available: true, choice: 'undecided', maxMinutes: 120, consentVersion: EN_ROUTE_CONSENT_VERSION, rules: EN_ROUTE_CLIENT_RULES, activeShare: null,
  });
  assert.equal((await consent(fresh, 'GET', null, { env: OFF })).body.available, false, 'off: not available');
  const notYet = await consent(fresh, 'POST', { enabled: true, client: 'web' }, { env: OFF });
  assert.deepEqual([notYet.statusCode, notYet.body.code], [409, 'EN_ROUTE_SHARING_UNAVAILABLE']);
  assert.equal(fresh.db.profiles[0].en_route_location_consent_at, null, 'nothing is consented to while it is off');
  assert.equal((await consent(fresh, 'POST', { enabled: 'yes', client: 'web' })).body.error, 'Choose on or off.');
  assert.equal((await consent(fresh, 'POST', { enabled: true, client: 'desktop' })).statusCode, 400);
  const limited = await consent(fresh, 'POST', { enabled: true, client: 'web' }, { limit: refuse });
  assert.equal(limited.statusCode, 429);

  const turnedOn = await consent(fresh, 'POST', { enabled: true, client: 'android' });
  assert.equal(turnedOn.body.choice, 'on');
  const p = fresh.db.profiles[0];
  assert.deepEqual([p.en_route_location_consent_at, p.en_route_location_consent_source, p.en_route_location_consent_version, p.en_route_location_declined_at],
    [iso(clock), CONSENT_SOURCE.android, EN_ROUTE_CONSENT_VERSION, null], 'the server stamps the time, the app and the disclosure version');

  // The choice is for the client asking: the Android yes above reads as on
  // everywhere it counts, and a website yes is asked again in each app.
  assert.equal((await consent(fresh, 'GET', null, { query: { client: 'android' } })).body.choice, 'on');
  assert.equal((await consent(fresh, 'GET', null, { query: { client: 'ios' } })).body.choice, 'undecided');
  assert.equal((await consent(fresh, 'GET', null, { query: { client: 'web' } })).body.choice, 'on');
  const onWeb = await consent(fresh, 'POST', { enabled: true, client: 'web' });
  assert.equal(onWeb.body.choice, 'on');
  assert.equal(fresh.db.profiles[0].en_route_location_consent_source, CONSENT_SOURCE.web);
  assert.equal((await consent(fresh, 'GET', null, { query: { client: 'android' } })).body.choice, 'undecided', 'the Android app shows its disclosure again');
  assert.equal((await consent(fresh, 'GET', null, { query: { client: 'desktop' } })).body.choice, 'on', 'an unknown client reads as the website');

  // An active share is reported only while it still counts.
  const live = world();
  await call(live, { action: 'start', bookingId: BOOKING, client: 'ios' });
  const withShare = await consent(live, 'GET', null);
  assert.deepEqual(withShare.body.activeShare, { bookingId: BOOKING, endsAt: iso(T0 + EN_ROUTE_SHARE_MAX_MS), client: 'ios' });
  live.db.bookings[0].status = 'arrived';
  assert.equal((await consent(live, 'GET', null)).body.activeShare, null, 'a share past Arrived is not active, even before it is cleared');
  live.db.bookings[0].status = 'en_route';
  const heardAt = clock;
  clock = heardAt + EN_ROUTE_QUIET_MS + 1;
  assert.equal((await consent(live, 'GET', null)).body.activeShare, null, 'a share quiet for 15 minutes is not active');
  clock = heardAt;

  // Turning it off ends the share at once.
  const { body: { token: liveToken } } = await call(live, { action: 'start', bookingId: BOOKING, client: 'ios' });
  await call(live, point(), { token: liveToken, bearer: null });
  const turnedOff = await consent(live, 'POST', { enabled: false, client: 'ios' });
  assert.deepEqual([turnedOff.statusCode, turnedOff.body.choice, turnedOff.body.activeShare], [200, 'off', null]);
  assert.equal(live.db.profiles[0].en_route_location_declined_at, iso(clock));
  assert.deepEqual([shareRows(live.db)[0].end_reason, shareRows(live.db)[0].lat], ['consent_withdrawn', null]);
  const offLine = live.db.activity_logs.filter(e => e.event_type === 'en_route_location_ended').at(-1);
  assert.deepEqual([offLine.actor_type, offLine.description, Object.keys(offLine.metadata).sort()], ['system', 'Location sharing ended.', ['client', 'durationSeconds', 'pointCount']],
    'turning it off leaves the owner a line that cannot tell it from a lost signal');
  assert.ok(live.db.operational_events.some(e => e.event_type === 'en_route_consent_changed' && e.payload?.enabled === false));
  // Turning it off works even while the feature is off.
  const offWorld = world();
  const offWhileOff = await consent(offWorld, 'POST', { enabled: false, client: 'web' }, { env: OFF });
  assert.equal(offWhileOff.statusCode, 200);
  assert.equal(offWorld.db.profiles[0].en_route_location_declined_at, iso(clock), 'a refusal is always recorded');

  // Migration 148 missing: not available, never an error.
  const noColumns = world({ missingColumns: { profiles: ['en_route_location_consent_at'] } });
  const getMissing = await consent(noColumns, 'GET', null);
  assert.deepEqual([getMissing.statusCode, getMissing.body.available, getMissing.body.activeShare], [200, false, null]);
  const postMissing = await consent(noColumns, 'POST', { enabled: true, client: 'ios' });
  assert.deepEqual([postMissing.statusCode, postMissing.body.code], [409, 'EN_ROUTE_SHARING_UNAVAILABLE']);
  const noTable = world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: '42P01', message: 'missing' } } } });
  assert.equal((await consent(noTable, 'GET', null)).body.available, false);
  console.log('PASS stop is final for that point stream; consent is the Easer\'s own, server-stamped, versioned, and turning it off ends the share');
}

// ── B. Replies never carry a coordinate ─────────────────────────────────────
{
  const offenders = [];
  const walk = (value, path) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, inner] of Object.entries(value)) {
      const here = `${path}.${key}`;
      if (key === 'destination') continue;
      if (path === `reply[${path.match(/\d+/)?.[0]}]` && key === 'rules') {
        assert.deepEqual(inner, EN_ROUTE_CLIENT_RULES, 'rules are the server\'s throttles, never data');
        continue;
      }
      if (/^(lat|lng|latitude|longitude|accuracy|accuracyM|accuracy_m|coords?|coordinates?)$/i.test(key)) offenders.push(here);
      walk(inner, here);
    }
  };
  replies.forEach((reply, i) => walk(reply.body, `reply[${i}]`));
  assert.deepEqual(offenders, [], 'no reply carries a coordinate or an accuracy (the start reply\'s job position aside)');
  assert.ok(replies.length > 40, 'the replies above were all checked');
  console.log(`PASS none of ${replies.length} replies carries a coordinate`);
}

// ── Ending, the sweep, and the readers ──────────────────────────────────────
{
  clock = T0 + 10 * 60000;
  const open = (over = {}) => ({
    booking_id: BOOKING, easer_id: EASER, en_route_at: iso(T0), started_at: iso(T0 + 1000), token_hash: 'h', token_issued_at: iso(T0),
    client: 'ios', lat: NORTH.lat, lng: NORTH.lng, accuracy_m: 450, recorded_at: iso(T0 + 9 * 60000), eta_seconds: 900, eta_source: 'distance_estimate',
    point_count: 4, tracker_minutes: null, tracker_pushed_at: null, ended_at: null, end_reason: null, updated_at: iso(T0), ...over,
  });

  // endEnRouteLocation
  const sb = world({ rows: [open()] });
  assert.equal((await endEnRouteLocation(sb, { bookingId: BOOKING, reason: 'unknown_reason', nowMs: clock })).ok, false);
  assert.equal(shareRows(sb.db)[0].ended_at, null, 'an unknown reason writes nothing');
  const wrongTrip = await endEnRouteLocation(sb, { bookingId: BOOKING, reason: 'status_changed', enRouteAt: iso(T0 + 1), nowMs: clock });
  assert.equal(wrongTrip.ended.length, 0, 'the sweep cannot end a trip it did not read');
  const done = await endEnRouteLocation(sb, { bookingId: BOOKING, reason: 'arrived', nowMs: clock });
  assert.equal(done.ended.length, 1);
  checkRows(sb.db);
  assert.equal(sb.db.activity_logs.at(-1).description, 'Location sharing ended: they arrived.');
  assert.equal(sb.db.activity_logs.at(-1).metadata.reason, 'arrived', 'an end the owner is told about keeps its reason');
  const chosen = world({ rows: [open()] });
  await endEnRouteLocation(chosen, { bookingId: BOOKING, reason: 'easer_stopped', actor: 'easer', nowMs: clock });
  const chosenLine = chosen.db.activity_logs.at(-1);
  assert.deepEqual([chosenLine.actor_type, chosenLine.description, 'reason' in chosenLine.metadata], ['system', 'Location sharing ended.', false],
    'a stop the Easer chose is logged as the system, with no reason');
  assert.equal(shareRows(chosen.db)[0].end_reason, 'easer_stopped', 'the share row keeps the reason for the server');
  assert.equal((await endEnRouteLocation(sb, { bookingId: BOOKING, reason: 'arrived', nowMs: clock })).ended.length, 0, 'ending twice is a no-op');
  const missing = world({ failOn: { [EN_ROUTE_TABLE]: { update: { code: '42P01', message: 'missing' } } } });
  const noop = await endEnRouteLocation(missing, { bookingId: BOOKING, reason: 'cancelled' });
  assert.deepEqual([noop.ok, noop.skipped], [true, 'unavailable'], 'migration 148 missing: Arrived and cancel go on');
  const thrown = await endEnRouteLocation({ from() { throw new Error('boom'); } }, { bookingId: BOOKING, reason: 'cancelled' });
  assert.equal(thrown.ok, false, 'it never throws into a writer');

  // The sweep
  const B2 = 'b0000000-0000-4000-8000-000000000002';
  const B3 = 'b0000000-0000-4000-8000-000000000003';
  const B4 = 'b0000000-0000-4000-8000-000000000004';
  const B5 = 'b0000000-0000-4000-8000-000000000005';
  const B6 = 'b0000000-0000-4000-8000-000000000006';
  const sweepWorld = () => {
    const w = world({ rows: [open(), open({ booking_id: B2 }), open({ booking_id: B3 }), open({ booking_id: B4 }), open({ booking_id: B5, en_route_at: iso(clock - EN_ROUTE_SHARE_MAX_MS) }),
      open({ booking_id: B6, en_route_at: iso(clock - 30 * 60000), started_at: iso(clock - 30 * 60000), token_issued_at: iso(clock - 30 * 60000), recorded_at: iso(clock - EN_ROUTE_QUIET_MS - 1) })] });
    w.db.bookings.push(
      { id: B6, status: 'en_route', assembler_id: EASER, en_route_at: iso(clock - 30 * 60000) },
      { id: B2, status: 'cancelled', assembler_id: EASER, en_route_at: iso(T0) },
      { id: B3, status: 'confirmed', assembler_id: OTHER, en_route_at: null },
      { id: B4, status: 'arrived', assembler_id: EASER, en_route_at: iso(T0) },
      { id: B5, status: 'en_route', assembler_id: EASER, en_route_at: iso(clock - EN_ROUTE_SHARE_MAX_MS) },
    );
    return w;
  };
  const sw = sweepWorld();
  const swept = await sweepEnRouteLocations(sw, { nowMs: clock, env: ON });
  assert.equal(swept.ended, 5);
  checkRows(sw.db);
  const reasons = Object.fromEntries(shareRows(sw.db).map(r => [r.booking_id, r.end_reason]));
  assert.deepEqual(reasons, { [BOOKING]: null, [B2]: 'cancelled', [B3]: 'reassigned', [B4]: 'arrived', [B5]: 'time_limit', [B6]: 'no_signal' },
    'a phone quiet for 15 minutes, whose stop never arrived, is ended by the sweep');
  const quietLine = sw.db.activity_logs.find(e => e.booking_id === B6 && e.event_type === 'en_route_location_ended');
  assert.deepEqual([quietLine.actor_type, quietLine.description, 'reason' in quietLine.metadata], ['system', 'Location sharing ended.', false]);
  const swOff = sweepWorld();
  assert.equal((await sweepEnRouteLocations(swOff, { nowMs: clock, env: OFF })).ended, 6, 'the switch off ends every open share');
  assert.ok(shareRows(swOff.db).every(r => r.end_reason === 'sharing_disabled' && r.lat == null));
  const swMissing = await sweepEnRouteLocations(world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: 'PGRST205', message: 'missing' } } } }), { nowMs: clock, env: ON });
  assert.deepEqual(swMissing, { ended: 0, available: false });

  // The readers: off, missing, failed, and each owner shape.
  const job = { id: BOOKING, ref: 'AAE-TEST00001', status: 'en_route', assembler_id: EASER, assembler_name: 'Pat Lee', en_route_at: iso(T0), service: 'TV Mounting', is_test_booking: false, _stage: 'en_route' };
  const offLoaded = await loadEnRouteLocations(world({ rows: [open()] }), [job], { nowMs: clock, env: OFF });
  assert.deepEqual([offLoaded.enabled, offLoaded.available, offLoaded.byBookingId.size], [false, false, 0]);
  assert.equal(enRouteOwnerView(job, offLoaded, clock), null, 'off: no line at all');
  assert.deepEqual(buildEnRouteMap([job], offLoaded, clock).pins, []);
  assert.equal((await loadArrivalEstimates(world({ rows: [open({ recorded_at: iso(clock - 1000) })] }), [job], { nowMs: clock, env: OFF })).size, 0, 'off: the customer sees nothing new');

  const missingLoaded = await loadEnRouteLocations(world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: '42P01', message: 'missing' } } } }), [job], { nowMs: clock, env: ON });
  assert.deepEqual([missingLoaded.enabled, missingLoaded.available], [true, false]);
  assert.equal(enRouteOwnerView(job, missingLoaded, clock), null);
  const missingMap = buildEnRouteMap([job], missingLoaded, clock);
  assert.equal(missingMap.note, 'Location sharing needs migration 148.');
  assert.equal(missingMap.pins.length + missingMap.withoutLocation.length, 1, 'the count is the list, even before 148');

  const failedLoaded = await loadEnRouteLocations(world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: '57014', message: 'timeout' } } } }), [job], { nowMs: clock, env: ON });
  assert.ok(failedLoaded.error, 'a failed read is reported so Live Ops can say it is partial');
  assert.equal(enRouteOwnerView(job, failedLoaded, clock), null, 'a failed read never claims "not shared"');
  const failedMap = buildEnRouteMap([job], failedLoaded, clock);
  assert.equal(failedMap.withoutLocation[0].label, 'Location could not be loaded');
  assert.equal(failedMap.note, EN_ROUTE_UNREAD_NOTE, 'the panel says the read failed, so its count never reads as nobody sharing');
  assert.equal(EN_ROUTE_UNREAD_NOTE, 'Easer locations could not be loaded. Live Ops tries again on its next refresh.');
  const nobodyOnTheWay = await loadEnRouteLocations(world(), [], { nowMs: clock, env: ON });
  assert.deepEqual([nobodyOnTheWay.available, nobodyOnTheWay.error], [true, null], 'nothing on the way is a read with nothing in it, not an unknown');
  assert.equal(buildEnRouteMap([], nobodyOnTheWay, clock).note, null);

  const stale = await loadEnRouteLocations(world({ rows: [open()] }), [job], { nowMs: clock + 6 * 60000, env: ON });
  const staleView = enRouteOwnerView(job, stale, clock + 6 * 60000);
  assert.deepEqual(staleView, {
    sharing: true, hasPoint: true, stale: true, lastSeenAt: iso(T0 + 9 * 60000), lastSeenLabel: 'Last seen 7 min ago',
    accuracyLabel: 'Approximate location (±450 m)', etaText: null, etaSourceLabel: null, endsAt: iso(T0 + EN_ROUTE_SHARE_MAX_MS),
    note: 'No update for 7 min. The customer sees no estimate.',
  });
  assert.equal((await loadArrivalEstimates(world({ rows: [open()] }), [job], { nowMs: clock + 6 * 60000, env: ON })).size, 0, 'stale: the customer line is absent');

  const freshLoaded = await loadEnRouteLocations(world({ rows: [open({ accuracy_m: 20, recorded_at: iso(clock - 30000), eta_seconds: 840, eta_source: 'device_route' })] }), [job], { nowMs: clock, env: ON });
  const freshView = enRouteOwnerView(job, freshLoaded, clock);
  assert.deepEqual(freshView, {
    sharing: true, hasPoint: true, stale: false, lastSeenAt: iso(clock - 30000), lastSeenLabel: 'Last seen just now', accuracyLabel: null,
    etaText: 'About 15 minutes away.', etaSourceLabel: "From the Easer's phone route", endsAt: iso(T0 + EN_ROUTE_SHARE_MAX_MS), note: null,
  });
  const estimates = await loadArrivalEstimates(world({ rows: [open({ accuracy_m: 20, recorded_at: iso(clock - 30000), eta_seconds: 840, eta_source: 'device_route' })] }), [job], { nowMs: clock, env: ON });
  assert.equal(estimates.get(BOOKING), freshView.etaText, 'the owner and the customer read one sentence');

  const startedOnly = await loadEnRouteLocations(world({ rows: [open({ lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null })] }), [job], { nowMs: clock, env: ON });
  assert.deepEqual(enRouteOwnerView(job, startedOnly, clock), { sharing: true, hasPoint: false, label: 'Location sharing started · no location yet', endsAt: iso(T0 + EN_ROUTE_SHARE_MAX_MS) });
  const none = await loadEnRouteLocations(world({ rows: [] }), [job], { nowMs: clock, env: ON });
  assert.deepEqual(enRouteOwnerView(job, none, clock), { sharing: false, label: 'Location not shared' });
  const otherEaser = await loadEnRouteLocations(world({ rows: [open({ easer_id: OTHER })] }), [job], { nowMs: clock, env: ON });
  assert.deepEqual(enRouteOwnerView(job, otherEaser, clock), { sharing: false, label: 'Location not shared' }, 'a row from another Easer is never shown');
  for (const view of [staleView, freshView]) {
    assert.deepEqual(Object.keys(view).filter(k => /^(lat|lng)$|accuracyM|remaining/i.test(k)), [], 'a Live Ops row carries no coordinate');
  }
  assert.equal(enRouteOwnerView({ ...job, status: 'arrived' }, freshLoaded, clock), null, 'only on the way');

  // The map: every en-route job is a pin or a row without a location; the count is the list.
  const J2 = { ...job, id: B2, ref: 'AAE-TEST00002', assembler_id: OTHER };
  const J3 = { ...job, id: B3, ref: 'AAE-TEST00003', assembler_id: OTHER };
  const onSite = { ...job, id: B4, status: 'arrived', _stage: 'arrived' };
  const mapWorld = world({ rows: [open({ recorded_at: iso(clock - 30000) }), open({ booking_id: B3, easer_id: OTHER, lat: null, lng: null, accuracy_m: null, recorded_at: null, eta_seconds: null, eta_source: null })] });
  mapWorld.db.bookings.push({ id: B3, service_lat: null, service_lng: null });
  const loaded = await loadEnRouteLocations(mapWorld, [job, J2, J3, onSite], { nowMs: clock, env: ON });
  const jobs = [job, J2, J3, onSite].map(j => ({ ...j, _en_route: j._stage === 'en_route' ? enRouteOwnerView(j, loaded, clock) : null }));
  const map = buildEnRouteMap(jobs, loaded, clock);
  assert.equal(map.pins.length, 1);
  assert.equal(map.withoutLocation.length, 2);
  assert.equal(map.pins.length + map.withoutLocation.length, jobs.filter(j => j._stage === 'en_route').length, 'pins + without a location = the jobs on the way');
  assert.deepEqual(map.pins[0], {
    bookingId: BOOKING, ref: 'AAE-TEST00001', isTest: false, assemblerName: 'Pat Lee', service: 'TV Mounting',
    lat: 30.3032, lng: -97.7431, stale: false, lastSeenLabel: 'Last seen just now', accuracyLabel: 'Approximate location (±450 m)',
    etaText: 'About 15 minutes away.', etaSourceLabel: 'Estimated from distance', destination: SITE,
  });
  assert.deepEqual(map.withoutLocation.map(w => w.label), ['Location not shared', 'Location sharing started · no location yet']);
  assert.equal(map.footnote, 'Location sharing is optional for Easers.');
  console.log('PASS ending is fail-open and final, the sweep ends what writers miss, and every reader shows nothing new when off or before 148');
}

// ── C. Migration 148 ────────────────────────────────────────────────────────
{
  const raw = await readText('api/migrations/148_en_route_location_sharing.sql');
  const sql = raw.split('-- ROLLBACK')[0].replace(/--[^\n]*/g, '');
  assert.equal((sql.match(/CREATE TABLE/gi) || []).length, 1, 'one table');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.booking_en_route_location \(\s*booking_id\s+UUID PRIMARY KEY REFERENCES public\.bookings\(id\) ON DELETE CASCADE/,
    'booking_id is the primary key: one row per booking, nowhere to keep a route');
  assert.doesNotMatch(sql, /location_history|location_track|location_trail|\bpoints\b\s+JSONB|JSONB/i, 'no history column of any kind');
  assert.match(sql, /booking_en_route_location_ended_no_point_check CHECK \(ended_at IS NULL OR \(lat IS NULL AND lng IS NULL AND token_hash IS NULL\)\)/,
    'an ended share holds no coordinates and no token');
  assert.match(sql, /ALTER TABLE public\.booking_en_route_location ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.booking_en_route_location FROM PUBLIC, anon, authenticated;/);
  for (const fn of ['start_en_route_share', 'record_en_route_location']) {
    const revoke = new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated, service_role;`);
    const grant = new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role;`);
    assert.match(sql, revoke, `${fn}: revoked from everyone`);
    assert.match(sql, grant, `${fn}: granted to the server only`);
    assert.equal((sql.match(new RegExp(`GRANT [^;]*${fn}`, 'g')) || []).length, 1, `${fn}: one grant`);
  }
  assert.doesNotMatch(sql, /SECURITY DEFINER/i, 'the functions run as the caller (the server)');
  const list = name => {
    const m = sql.match(new RegExp(`${name} CHECK \\([^)]*?IN \\(([^)]*)\\)`));
    assert.ok(m, `${name} is a CHECK this guard can read`);
    return m[1].split(',').map(v => v.trim().replace(/^'|'$/g, ''));
  };
  assert.deepEqual(list('booking_en_route_location_end_reason_check'), [...EN_ROUTE_END_REASONS], 'end reasons: one list in SQL and JS');
  assert.deepEqual(list('booking_en_route_location_eta_source_check'), [...EN_ROUTE_ETA_SOURCES]);
  assert.deepEqual(list('booking_en_route_location_client_check'), [...EN_ROUTE_CLIENTS]);
  assert.deepEqual(list('profiles_en_route_location_consent_source_check'), Object.values(CONSENT_SOURCE));
  assert.match(sql, /VALUES \(148, 'en_route_location_sharing'\)/);
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);
  assert.doesNotMatch(sql, /7200|2 hours|'2 h/i, 'the 2-hour cap is a parameter from the module, never a second number in SQL');
  assert.equal((sql.match(/p_max_seconds/g) || []).length >= 4, true, 'both functions take the cap');
  // The start reads the consent again with the profile row locked, after the
  // booking lock, and takes the version and sources from the module.
  const startSql = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.start_en_route_share'), sql.indexOf('CREATE OR REPLACE FUNCTION public.record_en_route_location'));
  assert.match(sql, /DROP FUNCTION IF EXISTS public\.start_en_route_share\(UUID, UUID, TEXT, TEXT, INTEGER\);\s*CREATE OR REPLACE FUNCTION public\.start_en_route_share\(/,
    'the old start (no consent check) is dropped, so it cannot be called beside the new one');
  assert.match(startSql, /p_consent_version TEXT, p_consent_sources TEXT\[\]\)/);
  assert.match(startSql, /FROM public\.profiles WHERE id = p_easer_id FOR SHARE;/, 'the consent is read under a row lock that an off write must wait for');
  assert.ok(startSql.indexOf('FOR NO KEY UPDATE') < startSql.indexOf('FOR SHARE'), 'booking first, then profile');
  assert.ok(startSql.indexOf('FOR SHARE') < startSql.indexOf('INSERT INTO'), 'consent is checked before anything opens');
  for (const part of [/c\.en_route_location_declined_at IS NOT NULL/, /c\.en_route_location_consent_at IS NULL/, /c\.en_route_location_consent_version IS DISTINCT FROM p_consent_version/,
    /p_consent_sources IS NOT NULL AND NOT COALESCE\(c\.en_route_location_consent_source = ANY \(p_consent_sources\), false\)/, /THEN RETURN 'not_consented'; END IF;/]) {
    assert.match(startSql, part, `the start refuses without consent: ${part}`);
  }
  assert.doesNotMatch(sql, /en-route-location-20\d\d/, 'the consent version is passed in, never a second copy in SQL');
  // A late point can never revive a share: the point function never clears ended_at.
  const record = sql.slice(sql.indexOf('FUNCTION public.record_en_route_location'), sql.indexOf('REVOKE ALL ON FUNCTION'));
  assert.match(record, /SELECT en_route_location_declined_at INTO v_declined FROM public\.profiles WHERE id = s\.easer_id;\s*IF v_declined IS NOT NULL THEN RETURN 'consent_withdrawn'; END IF;/,
    'a point after the Easer turned sharing off is refused');
  assert.ok(record.indexOf("RETURN 'consent_withdrawn'") < record.indexOf('UPDATE public.booking_en_route_location'), 'before it is stored');
  assert.match(record, /s\.ended_at IS NOT NULL THEN RETURN 'ended'/);
  assert.doesNotMatch(record, /ended_at\s*=\s*NULL|INSERT INTO/i, 'a point never revives or creates a share');
  assert.match(record, /FOR NO KEY UPDATE[\s\S]*FOR UPDATE/, 'the booking is locked before the share, the same order as start');

  // No other migration names the table or the consent columns.
  const dir = new URL('api/migrations/', ROOT);
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith('.sql') || name.startsWith('148_')) continue;
    const text = await fs.readFile(new URL(name, dir), 'utf8');
    assert.doesNotMatch(text, /booking_en_route_location|en_route_location_(consent|declined)/, `${name} must not touch the location share`);
  }
  // The rate limits are documented like every other.
  assert.equal(RATE_LIMITS.en_route_token?.keyedBy, 'ip', 'trip-token requests are limited per address');
  for (const name of ['en_route_start', 'en_route_location', 'en_route_token']) {
    assert.ok(RATE_LIMITS[name]?.keyedBy && RATE_LIMITS[name]?.counted, `${name} is documented`);
  }
  console.log('PASS migration 148: one row per booking, nothing left on an ended share, server-only functions, one list per CHECK');
}

// ── D. Every writer that leaves on the way ends the share ───────────────────
{
  const writers = [
    { file: 'api/booking/easer-status.js', after: 'if (updateErr || !updatedRows?.length) {', call: "if (stage === EASER_STAGE.ARRIVED) await endEnRouteLocation(sb, { bookingId, reason: 'arrived'" },
    { file: 'api/booking/cancel.js', after: 'if (updateErr || !updatedRows?.length) {', call: "await endEnRouteLocation(sb, { bookingId: booking.id, reason: 'cancelled' });" },
    { file: 'api/booking/customer-cancel.js', after: 'if (updateErr || !updatedRows?.length) {', call: "await endEnRouteLocation(sb, { bookingId: booking.id, reason: 'cancelled' });" },
    { file: 'api/booking/guest-cancel.js', after: 'if (updateErr || !updatedRows?.length) {', call: "await endEnRouteLocation(sb, { bookingId: booking.id, reason: 'cancelled' });" },
    { file: 'api/booking/assign.js', after: 'if (!assignedRows?.length) {', call: "if (activeReassign) await endEnRouteLocation(sb, { bookingId, reason: 'reassigned' });" },
  ];
  for (const { file, after, call: hook } of writers) {
    const src = await readText(file);
    assert.match(src, /^﻿?import[^\n]*\{ endEnRouteLocation(, \w+)* \} from '\.\.\/_en-route-location\.js';$/m, `${file} imports endEnRouteLocation`);
    const check = src.indexOf(after);
    const at = src.indexOf(hook);
    assert.ok(check > 0, `${file} still has its compare-and-set check (${after})`);
    assert.ok(at > 0, `${file} ends an on-the-way location share once its update succeeds: ${hook}`);
    assert.ok(at > check, `${file} ends the share only AFTER its update succeeded, never before or inside it`);
    assert.equal(src.split('endEnRouteLocation(').length - 1, 1, `${file} ends it once`);
  }
  const status = await readText('api/booking/easer-status.js');
  const arrivalBlock = [status.indexOf('// ── Arrival verification'), status.indexOf('let updateQuery')];
  const hookAt = status.indexOf('await endEnRouteLocation(');
  assert.ok(hookAt > arrivalBlock[1], 'the Arrived end sits outside the arrival-capture block');
  assert.ok(hookAt < status.indexOf('await logActivity(sb, { bookingId, eventType: stage'), 'and before the notifications');

  const nudge = await readText('api/cron/easer-arrival-nudge.js');
  assert.match(nudge, /import \{ sweepEnRouteLocations \} from '\.\.\/_en-route-location\.js';/);
  const sbAt = nudge.indexOf('const sb = getSupabase();');
  const sweepAt = nudge.indexOf('await sweepEnRouteLocations(sb, { nowMs: now })');
  assert.ok(sbAt > 0 && sweepAt > sbAt, 'the arrival-nudge cron runs the sweep');
  assert.match(nudge, /enRouteSharesEnded/, 'and reports what it ended');
  assert.ok(!/status:\s*['"]arrived|checked_in_at:\s*(now|new Date)/.test(nudge), 'the cron still never changes a booking');
  const vercel = JSON.parse(await readText('vercel.json'));
  assert.equal((vercel.crons || []).find(c => c.path === '/api/cron/easer-arrival-nudge')?.schedule, '*/15 * * * *', 'the sweep runs every 15 minutes');
  console.log('PASS Arrived, the three cancels and an active reassign end the share after their update; the 15-minute sweep backs them up');
}

// ── E. Dispatch, tiers, reliability and AI never read it ────────────────────
{
  const PATTERN = /booking_en_route_location|en_route_location_(consent|declined)|_en-route-location\.js|en-route-location/;
  const NEVER = [
    'api/booking/_dispatch-internal.js', 'api/booking/_dispatch-safety.js', 'api/booking/dispatch.js', 'api/booking/accept-dispatch.js',
    'api/cron/auto-dispatch.js', 'api/cron/expire-offers.js', 'api/cron/tier-check.js', 'api/_easer-reliability.js',
    'api/owner/easer-reliability.js', 'api/assembler/reliability.js', 'api/assembler/tier-status.js', 'api/_easer-readiness.js',
    'api/_easer-readiness-select.js', 'api/owner/_dispatch-health.js', 'api/owner/dispatch-all.js', 'api/_ai-research.js', 'api/_ai-assist.js',
  ];
  for (const file of NEVER) {
    const src = await readText(file);
    assert.doesNotMatch(src, PATTERN, `${file} must never read Easer location sharing: it would rank, rate, discipline or dispatch Easers by it`);
  }
  const ALLOWED = new Set([
    'api/_en-route-location.js', 'api/booking/en-route-location.js', 'api/assembler/en-route-sharing.js',
    'api/owner/live-ops.js', 'api/owner/_active-jobs.js',
    'api/booking/track.js', 'api/booking/customer-bookings.js', 'api/booking/_customer-status.js', 'api/_customer-push.js',
    'api/booking/easer-status.js', 'api/booking/cancel.js', 'api/booking/customer-cancel.js', 'api/booking/guest-cancel.js', 'api/booking/assign.js',
    'api/cron/easer-arrival-nudge.js', 'api/migrations/148_en_route_location_sharing.sql', 'api/_legal-consent.js',
    'assets/js/en-route-share.js', 'owner/assets/en-route-map.js', 'owner/index.html',
    'assembler/my-assignments.html', 'assembler/index.html', 'assembler/profile.html',
    'AGENTS.md', 'CLAUDE.md', 'package.json',
  ]);
  const ALLOWED_DIRS = ['scripts/', 'tests/', 'docs/', 'business-artifacts/', 'mobile/ios/App/App/', 'mobile/android/app/src/main/'];
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: new URL('.', ROOT), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n').map(f => f.trim()).filter(Boolean);
  } catch {
    files = null;
  }
  if (files) {
    const strays = [];
    for (const file of files) {
      if (!/\.(js|mjs|cjs|html|sql|swift|java|kt|json|md|ya?ml|plist|xml)$/.test(file)) continue;
      if (ALLOWED.has(file) || ALLOWED_DIRS.some(dir => file.startsWith(dir))) continue;
      let text;
      try { text = await fs.readFile(new URL(file, ROOT), 'utf8'); } catch { continue; }
      if (PATTERN.test(text)) strays.push(file);
    }
    assert.deepEqual(strays, [], 'only the listed files may read Easer location sharing (add a file here only if it can never rank, rate, pay or dispatch an Easer)');
  } else {
    console.log('  (git unavailable: the repository-wide allowlist scan was skipped; the never-list above still ran)');
  }

  // Reliability strikes and the AI timeline leave it out by name too.
  const reliability = await readText('api/_easer-reliability.js');
  const strikes = reliability.match(/const STRIKE_EVENT_TYPES = \[([^\]]*)\]/);
  assert.ok(strikes && !/en_route|location/.test(strikes[1]), 'location sharing is never a reliability strike');
  const research = await readText('api/_ai-research.js');
  const noise = research.match(/const NOISE_EVENTS = \/(.+)\/(\w*);/);
  assert.ok(noise, 'the AI timeline filter is still a literal this guard can read');
  const noiseRe = new RegExp(noise[1], noise[2]);
  for (const event of ['en_route_location_started', 'en_route_location_ended']) {
    assert.ok(noiseRe.test(event), `${event} never reaches the AI's booking timeline`);
  }

  // The access projection every Easer route reads never names the new columns:
  // before migration 148 that would break all of them.
  const access = await readText('api/_easer-access.js');
  const projection = (access.match(/EASER_ACCESS_PROFILE_PROJECTION = '([^']+)'/) || [])[1] || '';
  assert.ok(projection, 'the access projection is still a literal');
  assert.doesNotMatch(projection, /en_route_location_/, 'EASER_ACCESS_PROFILE_PROJECTION never carries location-sharing columns');
  console.log('PASS dispatch, tiers, reliability, readiness and AI never read it; only the listed files name it');
}

// ── F. No coordinate in a log, an event or a timeline line ──────────────────
{
  const callArgs = (src, name) => {
    const out = [];
    let from = 0;
    for (;;) {
      const at = src.indexOf(`${name}(`, from);
      if (at < 0) break;
      let depth = 0;
      let i = at + name.length;
      for (; i < src.length; i += 1) {
        if (src[i] === '(') depth += 1;
        else if (src[i] === ')' && --depth === 0) break;
      }
      out.push(src.slice(at, i + 1));
      from = i;
    }
    return out;
  };
  for (const file of ['api/_en-route-location.js', 'api/booking/en-route-location.js', 'api/assembler/en-route-sharing.js']) {
    const src = (await readText(file)).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
    const calls = [
      ...callArgs(src, 'logActivity'), ...callArgs(src, 'recordOperationalEvents'), ...callArgs(src, 'enRouteEvent'),
      ...callArgs(src, 'console.error'), ...callArgs(src, 'console.log'), ...callArgs(src, 'console.warn'), ...callArgs(src, 'console.info'),
    ].filter(text => !/^enRouteEvent\(eventType,/.test(text));
    assert.ok(calls.length > 3, `${file}: the calls were found`);
    for (const call of calls) {
      // The code, not the words: string literals are blanked first.
      const text = call.replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, "''");
      assert.doesNotMatch(text, /\b(lat|lng|latitude|longitude|accuracy\w*|accuracy_m|eta_seconds|etaSeconds|remainingSeconds|recordedAt|recorded_at)\b\s*[:,})]/,
        `${file}: a log or event carries no coordinate, accuracy or estimate: ${text.slice(0, 120)}`);
      assert.doesNotMatch(text, /req\.body|\bbody\b|\bpoint\b|\bparsed\b|\btoken\b(?!_)/, `${file}: never log the request, the point or the token: ${text.slice(0, 120)}`);
    }
  }
  console.log('PASS no log, event or timeline line carries a coordinate, an estimate, the request or the token');
}

// ── H. Who may do what ──────────────────────────────────────────────────────
{
  const endpoint = await readText('api/booking/en-route-location.js');
  const start = endpoint.slice(endpoint.indexOf('async function handleStart'), endpoint.indexOf('async function startFailed'));
  assert.match(start, /const access = await requireEaser\(req, \{ supabase: sb \}\);\s*if \(!access\.ok\) return respondWithEaserAccessError\(res, access\);/,
    'start: the same assigned-work guard as easer-status');
  assert.match(endpoint, /const requireEaser = deps\.requireAssignedWorkEaser \|\| requireAssignedWorkEaser;/);
  assert.match(start, /if \(booking\.assembler_id !== user\.id\)/, 'start: only the Easer the job is assigned to');
  assert.ok(start.indexOf('booking.assembler_id !== user.id') < start.indexOf("sb.rpc('start_en_route_share'"), 'refused before anything is started');
  const pointPath = endpoint.slice(endpoint.indexOf('async function handlePoint'), endpoint.indexOf('async function handleStop'));
  assert.doesNotMatch(pointPath, /authenticateBearerUser|requireEaser|authorization/i, 'points authenticate with the trip token alone');
  assert.match(pointPath, /hashTripToken\(token\)/, 'and look it up by its hash');
  assert.doesNotMatch(endpoint, /authenticateBearerUser/, 'the endpoint never reads a sign-in except through the assigned-work guard');
  assert.match(start, /enRouteConsentChoice\(consent, client\) !== 'on'/, 'start: the consent on record for this client, never assumed');
  assert.match(start, /p_consent_version: EN_ROUTE_CONSENT_VERSION,\s*p_consent_sources: acceptedConsentSources\(client\),/, 'and the start checks it again under its lock');
  for (const [name, path] of [['point', pointPath], ['token stop', endpoint.slice(endpoint.indexOf('async function handleStop'))]]) {
    const limitAt = path.indexOf('await tokenLimitOk(req, res, limit)');
    assert.ok(limitAt > 0 && limitAt < path.indexOf('shareForToken(sb, token)'), `${name}: the address limit runs before the token is looked up`);
  }
  assert.doesNotMatch(endpoint, /EASER_ACCESS_PROFILE_PROJECTION/, 'consent is read from its own columns');
  const sharing = await readText('api/assembler/en-route-sharing.js');
  assert.match(sharing, /\.eq\('id', user\.id\)\s*\.eq\('role', 'assembler'\)/, 'the consent endpoint changes only the caller\'s own row');
  assert.doesNotMatch(sharing, /req\.body\?\.(easerId|userId|id)\b/, 'no id in the request to tamper with');
  console.log('PASS start is the assigned lead Easer with consent on record; points carry only the trip token; consent is the caller\'s own row');
}

// ── I. The customer is never sent a coordinate ──────────────────────────────
{
  const objectKeys = (src, opener) => {
    const at = src.indexOf(opener);
    assert.ok(at > 0, `${opener} is still where this guard reads it`);
    let depth = 0;
    let i = src.indexOf('{', at);
    const start = i;
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}' && --depth === 0) break;
    }
    const body = src.slice(start + 1, i);
    const keys = [];
    let level = 0;
    for (const line of body.split('\n')) {
      if (level === 0) {
        const m = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
        if (m) keys.push(m[1]);
      }
      for (const ch of line) {
        if ('{(['.includes(ch)) level += 1;
        else if ('})]'.includes(ch)) level -= 1;
      }
    }
    return keys;
  };
  const coordinateKey = key => key.split(/_|(?=[A-Z])/).some(token => /^(lat|lng|latitude|longitude|accuracy|coords?|coordinates?|location)$/i.test(token));
  const track = await readText('api/booking/track.js');
  const safe = objectKeys(track, 'const safe = {');
  assert.ok(safe.length > 20, 'the tracking reply keys were read');
  assert.deepEqual(safe.filter(coordinateKey), [], 'the tracking page and the customer app are never sent a coordinate');
  const list = await readText('api/booking/customer-bookings.js');
  const enriched = objectKeys(list.slice(list.indexOf('const enriched = bookings.map(')), 'return {');
  assert.ok(enriched.length > 8, 'the booking list keys were read');
  assert.deepEqual(enriched.filter(coordinateKey), [], 'the customer booking list is never sent a coordinate');
  // What they are sent instead: one sentence, from one function.
  assert.ok(safe.includes('arrival_estimate_text') && enriched.includes('arrival_estimate_text'), 'both send the estimate sentence');
  assert.match(track, /loadArrivalEstimates\(sb, \[booking\], \{ nowMs: Date\.now\(\) \}\)/, 'tracking reads it through the module');
  assert.match(list, /const arrivalEstimates = await loadArrivalEstimates\(sb, bookings, \{ nowMs: Date\.now\(\) \}\);/, 'the booking list too');
  const listColumns = new Set(((list.match(/const select = '([^']+)'/) || [])[1] || '').split(',').map(column => column.trim()));
  assert.deepEqual(EN_ROUTE_VERDICT_BOOKING_FIELDS.filter(column => !listColumns.has(column)), [], 'the booking list selects every column the estimate reads, or it would never show');
  // track.html shows it as text, and the 25-second refresh never scrolls the page.
  const page = await readText('track.html');
  assert.match(page, /var detailText = b\.customer_status_detail \|\| b\.arrival_estimate_text \|\| '';\s*if \(detailText\) \{\s*detailEl\.textContent = detailText;/, 'track.html renders the estimate with textContent');
  assert.doesNotMatch(page, /innerHTML[^;\n]*arrival_estimate_text/, 'never as HTML');
  const silentRefresh = page.slice(page.indexOf('async function silentRefreshBooking()'), page.indexOf('\n}\n', page.indexOf('async function silentRefreshBooking()')));
  assert.match(silentRefresh, /renderBooking\(data\.booking, \{ silent: true \}\);/, 'the poll repaints silently');
  assert.doesNotMatch(silentRefresh, /renderBooking\(data\.booking\);/);
  assert.match(page, /function renderBooking\(b, options\) \{\s*var silent = !!\(options && options\.silent\);/);
  const scrolls = page.match(/[^\n]*resultEl\.scrollIntoView[^\n]*/g) || [];
  assert.deepEqual(scrolls.map(line => line.trim()), ["if (!silent) setTimeout(() => resultEl.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);"], 'the only scroll to the result waits for a lookup, not a refresh');
  console.log('PASS the customer tracking reply and booking list carry no coordinate, only the estimate sentence; track.html shows it as text and never jumps on refresh');
}

// ── J. The customer's lock-screen estimate (EN_ROUTE_ETA_TRACKER_ENABLED) ────
{
  const { TRACKER_MIN_GAP_MS, TRACKER_REFRESH_MS, TRACKER_MIN_CHANGE_MINUTES, TRACKER_STALE_SECONDS, etaTrackerEnabled, arrivalTrackerDue } =
    await import('../api/_en-route-location.js');
  const { refreshArrivalTracker, liveActivityState } = await import('../api/_customer-push.js');
  const crypto = await import('node:crypto');

  // Both switches, exactly 'true'.
  assert.equal(etaTrackerEnabled({ EN_ROUTE_SHARING_ENABLED: 'true', EN_ROUTE_ETA_TRACKER_ENABLED: 'true' }), true);
  for (const env of [{}, ON, { EN_ROUTE_ETA_TRACKER_ENABLED: 'true' }, { ...ON, EN_ROUTE_ETA_TRACKER_ENABLED: 'TRUE' }]) {
    assert.equal(etaTrackerEnabled(env), false, JSON.stringify(env));
  }

  // The cadence: never without minutes, at most once a minute, after 3 minutes always, sooner on a change of 2.
  assert.deepEqual([TRACKER_MIN_GAP_MS, TRACKER_REFRESH_MS, TRACKER_MIN_CHANGE_MINUTES, TRACKER_STALE_SECONDS], [60000, 180000, 2, EN_ROUTE_STALE_MS / 1000]);
  const pushed = (agoMs, minutes) => ({ tracker_pushed_at: iso(T0 - agoMs), tracker_minutes: minutes });
  assert.equal(arrivalTrackerDue({}, null, T0), false, 'no minutes, no push');
  assert.equal(arrivalTrackerDue({}, 0, T0), false);
  assert.equal(arrivalTrackerDue({}, 12, T0), true, 'the first estimate goes out');
  assert.equal(arrivalTrackerDue(pushed(59000, 30), 12, T0), false, 'never twice inside a minute, whatever changed');
  assert.equal(arrivalTrackerDue(pushed(61000, 12), 11, T0), false, 'a one-minute change waits');
  assert.equal(arrivalTrackerDue(pushed(61000, 12), 10, T0), true, 'a two-minute change goes sooner');
  assert.equal(arrivalTrackerDue(pushed(180000, 12), 12, T0), true, 'renewed every 3 minutes');
  assert.equal(arrivalTrackerDue(pushed(179000, 12), 12, T0), false);

  // Status pushes clear the line; only the tracker push carries the sentence, and only on the way.
  assert.equal(liveActivityState({ status: 'en_route' }).arrivalEstimate, null);
  assert.equal(liveActivityState({ status: 'en_route' }, { arrivalMinutes: 13 }).arrivalEstimate, arrivalEstimateText(13));
  assert.equal(liveActivityState({ status: 'arrived' }, { arrivalMinutes: 13 }).arrivalEstimate, null);

  // The point endpoint calls it only with the tracker switch on, after a stored point.
  clock = T0 + 60000;
  const calls = [];
  const spy = async (...args) => { calls.push(args); return { sent: 0 }; };
  const pointWith = async (sb, token, env) => {
    const res = mockRes();
    await handleEnRouteLocation({ method: 'POST', headers: { 'x-aae-trip-token': token }, body: point({ fixAgeSeconds: 0, etaSeconds: 720 }) }, res, {
      supabase: sb, env, now, checkLimit: allow, requireAssignedWorkEaser, geocodeAddress: noGeocode, refreshArrivalTracker: spy,
    });
    return res;
  };
  const quiet = world();
  const { body: { token: q } } = await call(quiet, { action: 'start', bookingId: BOOKING, client: 'ios' });
  assert.equal((await pointWith(quiet, q, ON)).body.stored, true);
  assert.equal(calls.length, 0, 'tracker switch off: no tracker work at all');
  clock += 30000;
  const TRACKER_ON = { ...ON, EN_ROUTE_ETA_TRACKER_ENABLED: 'true' };
  assert.equal((await pointWith(quiet, q, TRACKER_ON)).body.stored, true);
  assert.equal(calls.length, 1, 'tracker switch on: once per stored point');
  assert.equal(calls[0][1], BOOKING);
  assert.deepEqual(calls[0][2], { nowMs: clock, env: TRACKER_ON });

  // The push itself: quiet, no alert, a stale time, the app's sentence, and recorded on the share.
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const account = { project_id: 'aae-proj', client_email: 'push@aae-proj.iam.gserviceaccount.com', private_key: privateKey };
  const env = { ...TRACKER_ON, FIREBASE_SERVICE_ACCOUNT: Buffer.from(JSON.stringify(account)).toString('base64') };
  const sent = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    sent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  clock = T0 + 120000;
  const live = world({
    rows: [{
      booking_id: BOOKING, easer_id: EASER, en_route_at: iso(T0), started_at: iso(T0), token_hash: 'h', client: 'ios',
      lat: NORTH.lat, lng: NORTH.lng, accuracy_m: 12, recorded_at: iso(clock - 5000), eta_seconds: 725, eta_source: 'device_route',
      point_count: 3, tracker_minutes: null, tracker_pushed_at: null, ended_at: null, end_reason: null, updated_at: iso(clock),
    }],
  });
  live.db.customer_live_activities = [{ id: 'la1', booking_id: BOOKING, fcm_token: 'fcm-1', activity_token: 'act-1', ended_at: null }];
  const first = await refreshArrivalTracker(live, BOOKING, { nowMs: clock, env, fetchImpl });
  assert.deepEqual(first, { sent: 1, due: true });
  assert.equal(sent.length, 1);
  const message = sent[0].message;
  const aps = message.apns.payload.aps;
  assert.equal(message.apns.headers['apns-priority'], '5', 'a quiet update');
  assert.equal(aps.alert, undefined, 'no alert on the lock screen for a moving estimate');
  assert.equal(aps.event, 'update');
  assert.equal(aps['stale-date'], Math.floor(clock / 1000) + TRACKER_STALE_SECONDS, 'the line drops off once nobody renews it');
  assert.equal(aps['content-state'].arrivalEstimate, arrivalEstimateText(arrivalMinutes(enRouteLocationVerdict(live.db.bookings[0], shareRows(live.db)[0], clock))));
  assert.equal(aps['content-state'].arrivalEstimate, 'About 10 minutes away.', 'the same sentence as the app and the booking page');
  assert.doesNotMatch(JSON.stringify(sent[0]), /lat|lng|accuracy|30\.30|97\.74/, 'never a coordinate');
  assert.equal(shareRows(live.db)[0].tracker_minutes, 12);
  assert.equal(shareRows(live.db)[0].tracker_pushed_at, iso(clock));

  // Inside the minute nothing goes; the switch off sends nothing; a failure never throws.
  clock += 30000;
  assert.deepEqual(await refreshArrivalTracker(live, BOOKING, { nowMs: clock, env, fetchImpl }), { sent: 0, due: false });
  assert.deepEqual(await refreshArrivalTracker(live, BOOKING, { nowMs: clock + TRACKER_REFRESH_MS, env: { ...env, EN_ROUTE_ETA_TRACKER_ENABLED: '' }, fetchImpl }), { sent: 0, due: false });
  assert.equal(sent.length, 1);
  const broken = { from() { throw new Error('boom'); } };
  assert.deepEqual(await refreshArrivalTracker(broken, BOOKING, { nowMs: clock, env, fetchImpl }), { sent: 0, due: false });
  // Migration 148 missing: nothing sent, nothing thrown.
  const missing = world({ failOn: { [EN_ROUTE_TABLE]: { select: { code: '42P01', message: 'relation does not exist' } } } });
  missing.db.customer_live_activities = [{ id: 'la2', booking_id: BOOKING, fcm_token: 'fcm-2', activity_token: 'act-2', ended_at: null }];
  assert.deepEqual(await refreshArrivalTracker(missing, BOOKING, { nowMs: clock, env, fetchImpl }), { sent: 0, due: false });
  assert.equal(sent.length, 1);
  console.log('PASS lock-screen estimate: off unless both switches are on, at most once a minute, quiet, stale after 5 minutes, the app\'s own sentence, never a coordinate');
}

// ── K. What we tell Apple and Google is what the code does ──────────────────
// docs/app-review/2026-12-22-en-route-location.md holds the App Review notes,
// the purpose string and the Play texts the owner pastes into the stores. Each
// number and quote there is read back from its one owner, so a change to the
// rules, the plist, the Spanish or the Android disclosure fails here until the
// notes say the same thing.
{
  const { EASER_STAGE_EARLY_WINDOW_MINUTES } = await import('../api/booking/_appointment-gates.js');
  const notes = await readText('docs/app-review/2026-12-22-en-route-location.md');
  const hours = EN_ROUTE_SHARE_MAX_MS / 3600000;
  assert.ok(Number.isInteger(hours), 'the cap is a whole number of hours, as the notes say it');
  assert.ok(notes.includes(`At most one position every ${EN_ROUTE_CLIENT_RULES.minIntervalSeconds} seconds is sent`), 'the App Review notes state the server\'s posting interval');
  assert.ok(notes.includes(`the job is cancelled or reassigned, ${hours} hours pass, or they tap Stop sharing`), 'the App Review notes state the server\'s time limit');
  assert.ok(notes.includes(`until they tap Arrived or Stop sharing, the job is cancelled or reassigned, or ${hours} hours pass.`), 'the Play declaration states the server\'s time limit');
  assert.ok(notes.includes('never requests Always'), 'the notes say the app never asks for Always');
  assert.ok(notes.includes(`Start travel opens ${EASER_STAGE_EARLY_WINDOW_MINUTES.en_route} minutes before the appointment, and I've arrived opens ${EASER_STAGE_EARLY_WINDOW_MINUTES.arrived} minutes before`), 'the reviewer job set-up states the stage windows the server enforces');

  const plist = await readText('mobile/ios/App/App/Info.plist');
  const purpose = (plist.match(/<key>NSLocationWhenInUseUsageDescription<\/key>\s*<string>([^<]+)<\/string>/) || [])[1];
  assert.ok(purpose, 'the plist still carries the purpose string');
  assert.ok(notes.includes(`- EN: "${purpose}"`), 'the notes quote the purpose string exactly as the plist has it');
  const es = JSON.parse(await readText('mobile/ios/Localization/es.json'));
  const purposeEs = es.infoPlist?.[purpose];
  assert.ok(purposeEs, 'the purpose string has its Spanish');
  assert.ok(notes.includes(`- ES: "${purposeEs}"`), 'the notes quote the Spanish purpose string exactly as es.json has it');

  const share = await readText('assets/js/en-route-share.js');
  const disclosure = (share.match(/sheetAndroid: '([^']+)'/) || [])[1];
  assert.ok(disclosure, 'the Android disclosure is still one literal in en-route-share.js');
  assert.ok(notes.includes(`> ${disclosure}`), 'the notes quote the Play prominent disclosure exactly as the app shows it');
  console.log('PASS the App Review and Play texts state the server\'s interval and time limit, the stage windows, the plist purpose string in both languages and the Android disclosure');
}

// ── L. The owner never learns an Easer's choice; the check-in says where the permission came from
{
  const profile = {
    id: EASER, full_name: 'Pat Lee', status: 'active', en_route_location_consent_at: iso(T0), en_route_location_consent_source: 'ios_app',
    en_route_location_consent_version: EN_ROUTE_CONSENT_VERSION, en_route_location_declined_at: iso(T0 + 1), identity_resume_token: 'secret',
  };
  // list.js is a route, not a library: run its own sanitizer from source.
  const listSource = await readText('api/assembler/list.js');
  const start = listSource.indexOf('function sanitizeAssemblerForOwner(');
  assert.ok(start > 0, 'the owner Easer list still has one sanitizer');
  const end = listSource.indexOf('\n}\n', start) + 3;
  const sanitizeAssemblerForOwner = vm.runInNewContext(`${listSource.slice(start, end)}\nsanitizeAssemblerForOwner`, { hasEffectiveEaserMembership: () => false });
  assert.ok(/\(data \|\| \[\]\)\.map\(sanitizeAssemblerForOwner\)/.test(listSource), 'every owner list row goes through it');
  const safe = sanitizeAssemblerForOwner(profile);
  assert.deepEqual(Object.keys(safe).filter(key => key.startsWith('en_route_location_')), [], 'the owner Easer list never carries the location-sharing choice');
  assert.deepEqual([safe.id, safe.full_name, safe.status, safe.identity_resume_token], [EASER, 'Pat Lee', 'active', undefined], 'everything else is as before');
  assert.equal(profile.en_route_location_declined_at, iso(T0 + 1), 'the row it was handed is not changed');

  assert.equal(await enRouteConsentOnRecord(world(), EASER, { env: ON }), true);
  const offReads = world();
  assert.equal(await enRouteConsentOnRecord(offReads, EASER, { env: OFF }), false);
  assert.equal(offReads.log.length, 0, 'switch off: nothing is read');
  assert.equal(await enRouteConsentOnRecord(world({ profile: { en_route_location_declined_at: iso(T0) } }), EASER, { env: ON }), false);
  assert.equal(await enRouteConsentOnRecord(world({ missingColumns: { profiles: ['en_route_location_consent_at'] } }), EASER, { env: ON }), false, 'before 148: no');
  assert.equal(await enRouteConsentOnRecord({ from() { throw new Error('boom'); } }, EASER, { env: ON }), false, 'it never throws into a check-in');
  const status = await readText('api/booking/easer-status.js');
  const grant = status.slice(status.indexOf('if (consent && !consent.location_consent_at && !consent.location_declined_at)'), status.indexOf('if (consent && locationConsentOk(consent))'));
  assert.ok(grant.length > 100, 'the first-grant block is where this guard reads it');
  assert.match(grant, /const source = \(await enRouteConsentOnRecord\(sb, user\.id\)\) \? 'granted_with_en_route_sharing' : 'granted_at_checkin';/);
  assert.match(grant, /location_consent_source: source,/, 'the first check-in fix records where the phone\'s permission came from');
  console.log('PASS the owner Easer list drops the sharing choice; the first check-in fix says whether the permission came with sharing on the way');
}

console.log('\nEn-route location tests passed.');

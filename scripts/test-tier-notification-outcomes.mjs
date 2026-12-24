import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { notificationRetryEligibility } from '../api/_notification-retry-eligibility.js';
import { ASSEMBLECASH } from '../api/_assemblecash.js';
import { DISPATCH_OFFER_STATUS } from '../api/_source-of-truth.js';
import { loadConfirmedNoShows, tallyConfirmedNoShows } from '../api/_easer-reliability.js';
import { EMAIL_SIGN_OFF_SLOT } from '../api/_email.js';
import { meetsTierRating } from '../api/_reviews-truth.js';

// Real handler/eligibility code, isolated persistence and provider doubles.
// No environment file, network, live database, or outbound message is used.
const NOW = '2026-09-23T07:00:00.000Z';
const ago = days => new Date(Date.parse(NOW) - days * 86400000).toISOString();
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [NOW])); }
  static now() { return Date.parse(NOW); }
}
function database(initial = {}) {
  const rows = structuredClone(initial);
  const db = { rows, fail: null, from(table) {
    rows[table] ||= [];
    let patch, order, limit = Infinity;
    const predicates = [];
    const query = {
      select() { return query; },
      eq(key, value) { predicates.push(row => row[key] === value); return query; },
      is(key, value) { predicates.push(row => row[key] == value); return query; },
      in(key, values) { predicates.push(row => values.includes(row[key])); return query; },
      gte(key, value) { predicates.push(row => row[key] >= value); return query; },
      update(value) { patch = value; return query; },
      order(key, { ascending }) { order = { key, ascending }; return query; },
      limit(value) { limit = value; return query; },
      then(resolve, reject) {
        return Promise.resolve().then(() => {
          if (db.fail?.(table, patch)) return { data: null, error: { message: 'database unavailable' } };
          let data = rows[table].filter(row => predicates.every(test => test(row)));
          if (order) data.sort((a, b) => String(a[order.key]).localeCompare(String(b[order.key])) * (order.ascending ? 1 : -1));
          data = data.slice(0, limit);
          if (patch) data.forEach(row => Object.assign(row, patch));
          return { data: structuredClone(data), error: null };
        }).then(resolve, reject);
      },
    };
    return query;
  } };
  return db;
}
const profile = overrides => ({ id: 'easer-1', full_name: 'Casey Test', email: 'casey@example.com', role: 'assembler', status: 'active',
  // A low acceptance rate on every fixture: since 2026-12-23 it changes no
  // tier and sends no alert or Easer email.
  tier: 'starter', completed_jobs: 4, rating: 4.9, identity_verified: true, acceptance_rate: 20,
  tier_grace_started_at: null, reliability_alert_count: 0, ...overrides });
const source = (await readFile(new URL('../api/cron/tier-check.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '').replace('export default async function', 'async function').replace(/export function/g, 'function');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
process.env.CRON_SECRET = 'offline-tier-test';
const confirmedNoShow = (i, easerId = 'easer-1') => ({ id: `log-${easerId}-${i}`, booking_id: `booking-${i}`, event_type: 'easer_cancelled', metadata: { easerId, kind: 'no_show', strikes: 3 } });
async function fixture(overrides = {}, noShows = 0, extraLogs = []) {
  const sb = database({ profiles: [profile(overrides)], activity_logs: [...Array.from({ length: noShows }, (_, i) => confirmedNoShow(i)), ...extraLogs] });
  const messages = [], logs = [];
  let outcome = { ok: false, error: 'provider rejected' }, beforeSend;
  const deps = { getSupabase: () => sb, loadConfirmedNoShows, meetsTierRating, Date: Clock, console: { log() {}, error() {} }, esc: value => String(value || ''), EMAIL_SIGN_OFF_SLOT,
    ownerEmail: () => 'owner@example.com', logCron: async (_name, result) => logs.push(result),
    sendEmail: async message => { messages.push(message); beforeSend?.(); if (outcome instanceof Error) throw outcome; return outcome; } };
  const { handler, deservedTier } = await new AsyncFunction(...Object.keys(deps), `${source}\nreturn {handler,deservedTier};`)(...Object.values(deps));
  return { sb, messages, logs, deservedTier, setOutcome(value) { outcome = value; }, beforeSend(fn) { beforeSend = fn; },
    async run() { const res = { status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; } };
      await handler({ headers: { authorization: 'Bearer offline-tier-test' } }, res); assert.equal(res.code, 200); return res.body; } };
}

for (const test of [
  { label: 'repeat no-show', field: 'reliability_alert_count', counter: 'ownerAlerts', overrides: {}, noShows: 2, key: 'reliability:easer-1:confirmed_no_show:2' },
]) {
  const f = await fixture(test.overrides, test.noShows);
  const before = f.sb.rows.profiles[0][test.field];
  for (const [outcome, counter] of [
    [{ ok: false, error: 'provider rejected' }, 'notificationsFailed'],
    [{ ok: false, deferred: true }, 'notificationsQueued'],
    [{ ok: false, retryScheduled: true, logged: true }, 'notificationsQueued'],
    [{ ok: false, retryScheduled: true, logged: false }, 'notificationsFailed'],
    [new Error('provider threw'), 'notificationsFailed'],
  ]) {
    f.setOutcome(outcome);
    const result = await f.run();
    assert.equal(f.sb.rows.profiles[0][test.field], before, `${test.label} failed/queued marker must remain unchanged`);
    assert.equal(result[test.counter], 0); assert.equal(result[counter], 1);
    assert.equal(f.messages.at(-1).meta.notificationKey, test.key, 'retry event identity must remain stable');
    assert.equal(f.logs.at(-1).status, counter === 'notificationsFailed' ? 'error' : 'ok');
  }
  const acceptedAt = ago(0.5);
  f.setOutcome({ ok: true, suppressed: true, sentAt: acceptedAt });
  const reconciled = await f.run();
  assert.equal(reconciled[test.counter], 1);
  assert.equal(reconciled.notificationsAlreadySent, 1);
  assert.equal(reconciled.notificationsSent, 0);
  assert.equal(f.sb.rows.profiles[0][test.field], test.noShows || acceptedAt, 'previously accepted queue result reconciles the marker with actual delivery time');
  const calls = f.messages.length;
  await f.run(); assert.equal(f.messages.length, calls, 'successful marker prevents another request during cooldown');
}

// A new no-show is a new event; a previous accepted delivery can reconcile a
// lost marker write without replaying the previous provider send.
{
  const f = await fixture({ reliability_alert_count: 2 }, 3);
  f.setOutcome({ ok: true });
  f.sb.fail = (table, patch) => table === 'profiles' && patch?.reliability_alert_count != null;
  const failedMarker = await f.run();
  assert.equal(failedMarker.notificationsSent, 1); assert.equal(failedMarker.notificationMarkerFailures, 1);
  assert.equal(failedMarker.ownerAlerts, 0);
  assert.equal(f.sb.rows.profiles[0].reliability_alert_count, 2);
  const key = f.messages.at(-1).meta.notificationKey;
  assert.equal(key, 'reliability:easer-1:confirmed_no_show:3');
  f.sb.fail = null; f.setOutcome({ ok: true, suppressed: true, sentAt: NOW });
  const reconciled = await f.run();
  assert.equal(f.messages.at(-1).meta.notificationKey, key);
  assert.equal(reconciled.ownerAlerts, 1); assert.equal(f.sb.rows.profiles[0].reliability_alert_count, 3);
}
{
  const f = await fixture({}, 2);
  f.setOutcome({ ok: true, suppressed: true, sentAt: ago(1) });
  f.beforeSend(() => { f.sb.rows.profiles[0].reliability_alert_count = 2; });
  const result = await f.run();
  assert.equal(result.ownerAlerts, 0, 'concurrent reconciliation must not overwrite or double-count the marker');
  assert.equal(f.sb.rows.profiles[0].reliability_alert_count, 2);
}
{
  const f = await fixture({ email: '', completed_jobs: 10 });
  const result = await f.run();
  assert.equal(result.promoted, 1); assert.equal(result.notificationsFailed, 1); assert.equal(f.messages.length, 0);
}

// Notification failure never rolls back or mislabels an actual tier transition.
for (const test of [
  { overrides: { completed_jobs: 30 }, state: 'elite', count: 'promoted', kind: 'promoted' },
  { overrides: { tier: 'elite', completed_jobs: 30, rating: 4.6, review_count: 6 }, state: 'elite', count: 'graceStarted', kind: 'grace' },
  { overrides: { tier: 'elite', completed_jobs: 30, rating: 4.6, review_count: 6, tier_grace_started_at: ago(31) }, state: 'professional', count: 'demoted', kind: 'demoted' },
]) {
  for (const outcome of [{ ok: false, error: 'rejected' }, { ok: false, deferred: true }, { ok: true }]) {
    const f = await fixture(test.overrides); f.setOutcome(outcome);
    const result = await f.run();
    assert.equal(result[test.count], 1); assert.equal(f.sb.rows.profiles[0].tier, test.state);
    assert.equal(result[outcome.ok ? 'notificationsSent' : outcome.deferred ? 'notificationsQueued' : 'notificationsFailed'], 1);
    assert.equal(f.messages[0].meta.notificationKey, `tier:easer-1:${test.kind}:${test.state}:${NOW}`);
    assert.equal(f.messages[0].meta.routine, true);
  }
}
{
  const f = await fixture({ tier: 'professional', completed_jobs: 10, tier_grace_started_at: ago(1) });
  const result = await f.run();
  assert.equal(result.graceCleared, 1); assert.equal(f.messages.length, 0);
  assert.equal(f.deservedTier(profile({ completed_jobs: 30, rating: 4.8, completion_rate: 95 })), 'elite');
  assert.equal(f.deservedTier(profile({ completed_jobs: 30, rating: 4.8, completion_rate: 94 })), 'professional');
  assert.equal(f.deservedTier(profile({ completed_jobs: 10, rating: 4.5, completion_rate: 90 })), 'professional');
  assert.equal(f.deservedTier(profile({ completed_jobs: 10, acceptance_rate: null })), 'professional', 'no acceptance data no longer holds a tier back');
  assert.equal(f.deservedTier(profile({ completed_jobs: 9 })), 'starter');
  assert.equal(f.deservedTier(profile({ completed_jobs: 30, identity_verified: false })), 'starter');
}
// A low acceptance rate starts no grace window and sends nothing.
{
  const f = await fixture({ tier: 'elite', completed_jobs: 30, acceptance_rate: 5 });
  f.setOutcome({ ok: true });
  const result = await f.run();
  assert.equal(result.graceStarted, 0); assert.equal(result.ownerAlerts, 0); assert.equal(f.messages.length, 0);
  assert.equal(f.sb.rows.profiles[0].tier, 'elite');
}

// Reliability counts only no-shows the owner confirmed and did not excuse.
// Phil Hawkins, 2026-11-09: two automatic "possible no-show" emails (one fired
// on a job assigned after its start time) were counted as no-shows, dropped his
// completion rate to 60% and sent a "repeat no-shows" review. Owner release and
// reassign never count either: they write no reliability row at all.
{
  const autoFlag = i => ({ id: `flag-${i}`, booking_id: `booking-${i}`, event_type: 'no_show_flagged', metadata: { assemblerId: 'easer-1', minsLate: 40 } });
  const f = await fixture({ completed_jobs: 3, no_show_count: 2, completion_rate: 60, reliability_alert_count: 2 }, 0, [autoFlag(1), autoFlag(2)]);
  f.setOutcome({ ok: true });
  await f.run();
  const p = f.sb.rows.profiles[0];
  assert.equal(p.no_show_count, 0, 'automatic flags alone are not no-shows');
  assert.equal(p.completion_rate, 100, 'completion rate recovers once false flags stop counting');
  assert.equal(p.reliability_alert_count, 0, 'marker drops so a real future no-show still alerts');
  assert.equal(f.messages.filter(m => /no-show/i.test(m.subject + m.html)).length, 0, 'no review email for automatic flags');
}
{
  // One confirmed, then excused; one confirmed twice on the same booking.
  const rows = [confirmedNoShow(1), { id: 'excuse-1', event_type: 'easer_cancellation_excused', metadata: { excusedLogId: 'log-easer-1-1' } },
    confirmedNoShow(2), { ...confirmedNoShow(2), id: 'dup' }, { id: 'late-cancel', booking_id: 'b9', event_type: 'easer_cancelled', metadata: { easerId: 'easer-1', kind: 'late_cancel' } },
    { id: 'flag', booking_id: 'b8', event_type: 'no_show_flagged', metadata: { assemblerId: 'easer-1' } }, confirmedNoShow(3, 'easer-2')];
  const tally = tallyConfirmedNoShows(rows);
  assert.equal(tally.get('easer-1'), 1, 'excused does not count; one booking counts once; late cancels and auto flags are not no-shows');
  assert.equal(tally.get('easer-2'), 1);
  const f = await fixture({ completed_jobs: 8 }, 0, rows);
  await f.run();
  assert.equal(f.sb.rows.profiles[0].no_show_count, 1);
  assert.equal(f.sb.rows.profiles[0].completion_rate, 88.89);
}
{
  // Two real confirmed no-shows still alert the owner, worded as confirmed.
  const f = await fixture({ completed_jobs: 3 }, 2);
  f.setOutcome({ ok: true });
  await f.run();
  const alert = f.messages.find(m => m.meta.notificationType === 'easer_reliability_no_show');
  assert.ok(alert, 'two confirmed no-shows alert the owner');
  assert.match(alert.html, /2 confirmed no-shows/);
  assert.doesNotMatch(alert.html, /possible no-show|no-show flags/);
  assert.equal(f.sb.rows.profiles[0].completion_rate, 60);
}
{
  // History unreadable: nothing is rewritten and nothing is alerted.
  const f = await fixture({ completed_jobs: 3, no_show_count: 2, completion_rate: 60, reliability_alert_count: 1 }, 2);
  f.sb.fail = (table, patch) => table === 'activity_logs' && !patch;
  f.setOutcome({ ok: true });
  await f.run();
  assert.equal(f.sb.rows.profiles[0].no_show_count, 2);
  assert.equal(f.sb.rows.profiles[0].completion_rate, 60);
  assert.equal(f.messages.filter(m => m.meta.notificationType === 'easer_reliability_no_show').length, 0);
  await assert.rejects(loadConfirmedNoShows(f.sb), /could not be read/);
}
{
  const src = (await readFile(new URL('../api/cron/tier-check.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.doesNotMatch(src, /no_show_flagged/, 'tier-check must never count the automatic possible-no-show flag');
}

// Queued dispatch offers must still be the exact open, unexpired offer.
{
  const expiry = new Date(Date.parse(NOW) + 600000).toISOString();
  const offer = { id: 'offer-1', booking_id: 'booking-1', easer_id: 'easer-1', offer_status: DISPATCH_OFFER_STATUS.SENT, expires_at: expiry };
  const sb = database({ dispatch_offers: [offer] });
  const row = { notification_type: 'dispatch_offer', booking_id: 'booking-1', recipient_user_id: 'easer-1' };
  const check = () => notificationRetryEligibility(sb, row, { meta: { expiresAt: expiry } }, null, new Date(NOW));
  assert.equal((await check()).ok, true);
  for (const change of [ { offer_status: DISPATCH_OFFER_STATUS.ACCEPTED }, { offer_status: 'declined' }, { expires_at: ago(1) }, { expires_at: new Date(Date.parse(expiry) + 60000).toISOString() }, { easer_id: 'different' }, { booking_id: 'different' } ]) {
    sb.rows.dispatch_offers[0] = { ...offer, ...change };
    assert.equal((await check()).reason, 'dispatch_offer_no_longer_available');
  }
  sb.rows.dispatch_offers[0] = offer;
  assert.equal((await notificationRetryEligibility(sb, row, { meta: { expiresAt: expiry } }, null, new Date(expiry))).ok, false, 'offer expires exactly at cutoff');
  sb.fail = () => true; assert.equal((await check()).retryable, true);
}

// Only the newest code may be retried; consumption must not resurrect an older
// pending code. Hash, lifetime, and attempt limit are checked again at send time.
{
  const code = { email: 'casey@example.com', purpose: 'assemblecash', code_hash: 'offline-hash', created_at: ago(0.002), expires_at: new Date(Date.parse(NOW) + 600000).toISOString(), attempts: 0, consumed_at: null };
  const sb = database({ customer_verification_codes: [code] });
  const row = { notification_type: 'assemblecash_access_code', recipient_email: code.email };
  const check = () => notificationRetryEligibility(sb, row, { meta: { verificationCodeHash: code.code_hash } }, null, new Date(NOW));
  assert.equal((await check()).ok, true);
  for (const change of [ { code_hash: 'replacement-hash' }, { expires_at: NOW }, { attempts: ASSEMBLECASH.CODE_MAX_ATTEMPTS }, { consumed_at: NOW } ]) {
    sb.rows.customer_verification_codes[0] = { ...code, ...change };
    assert.equal((await check()).reason, 'verification_code_replaced_or_expired');
  }
  sb.rows.customer_verification_codes = [{ ...code }, { ...code, code_hash: 'newest-hash', created_at: ago(0.001) }];
  assert.equal((await check()).ok, false, 'a newer code invalidates an older queued hash');
  sb.rows.customer_verification_codes[1].consumed_at = NOW;
  assert.equal((await check()).ok, false, 'consuming the newest code cannot revive an older queued hash');
  sb.rows.customer_verification_codes = [{ ...code, attempts: ASSEMBLECASH.CODE_MAX_ATTEMPTS - 1 }];
  assert.equal((await check()).ok, true);
  sb.fail = () => true; assert.equal((await check()).retryable, true);
}

console.log('Tier/no-show alert delivery truth and dispatch/access-code retry eligibility: PASS');

#!/usr/bin/env node
// Declining a job offer is neutral (owner approval, 2026-12-23;
// docs/decisions/2026-12-23-decline-neutral-dispatch.md). Under the 2026 DOL
// independent-contractor rule, 29 CFR 795.115(b)(2) (91 FR 75739), demotion in
// a tiered program tied to a worker's recorded acceptance rate indicates
// employee status, and 795.115(b)(3) treats location sharing as neutral only
// when work can be declined without penalty.
//
// This guard proves, through the real code where it can:
//   1. two Easers identical except acceptance rate and a recent decline get
//      the same dispatch score (the real dispatchBooking, dry run);
//   2. reliability strikes on accepted jobs still lower the score;
//   3. the tier an Easer deserves ignores acceptance rate;
//   4. declining an offer writes nothing to the Easer's profile and records no
//      strike (the real decline handler), and no decline or unanswered-offer
//      event counts as a strike;
//   5. the chronic-decliner owner alert and the acceptance coaching email are
//      gone, and any copy still queued is stopped before it is sent;
//   6. no Easer-facing copy states an acceptance requirement or a decline
//      penalty, and the owner screen has no decline warning.
// Prints every failing check, then exits non-zero if any failed.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.EASER_MEMBERSHIP_ENABLED = 'false';
process.env.CRON_SECRET = 'decline-neutral-test';
delete process.env.RESEND_API_KEY;

const root = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8').replace(/\r\n/g, '\n');
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

// ── A PostgREST and auth stand-in on https://db.test ────────────────────────
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function withStandIn(route, fn) {
  const seen = [];
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    const method = String(init.method || 'GET').toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
    const request = {
      method, path: url.pathname, table: parts.at(-1), rpc: parts.includes('rpc') ? parts.at(-1) : null,
      select: (url.searchParams.get('select') || '').replace(/\s/g, ''), single,
      body: typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null,
    };
    seen.push(request);
    const out = route(request);
    if (out instanceof Response) return out;
    if (out === undefined) return json(single ? null : []);
    return json(out);
  };
  console.log = console.warn = console.error = () => {};
  try { return { result: await fn(), seen }; }
  finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
}

const { CONTRACTOR_AGREEMENT_VERSION } = await import('../api/_assembler-onboarding.js');
const { EASER_RELIABILITY_POLICY } = await import('../api/_source-of-truth.js');
const dispatch = await import('../api/booking/_dispatch-internal.js');

const NOW = Date.now();
const minutesAgo = m => new Date(NOW - m * 60000).toISOString();
const READY = {
  role: 'assembler', application_status: 'approved', status: 'active', tier: 'professional', identity_verified: true,
  is_available: true, phone: '+1 737 555 0100', sms_consent_at: '2026-07-12T12:00:00.000Z',
  contractor_agreement_signed_at: '2026-07-12T12:00:00.000Z', contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
  code_of_conduct_agreed_at: '2026-07-12T12:00:00.000Z', application_fee_waived: true, account_closure_status: null,
  zip: '77018', city: 'Houston', rating: 4.9, review_count: 8, completed_jobs: 12, last_assigned_at: minutesAgo(600),
  active_jobs_today: 0,
};
const EASERS = [
  { ...READY, id: 'steady', full_name: 'Steady Accepter', email: 'steady@example.test', acceptance_rate: 100, last_dispatch_declined_at: null },
  { ...READY, id: 'decliner', full_name: 'Recent Decliner', email: 'decliner@example.test', acceptance_rate: 0, last_dispatch_declined_at: minutesAgo(10) },
  { ...READY, id: 'striker', full_name: 'One Strike', email: 'striker@example.test', acceptance_rate: 100, last_dispatch_declined_at: null },
];
const JOB = {
  id: '44444444-4444-4444-8444-444444444444', ref: 'AAE-DECLINE1', service: 'Furniture Assembly', status: 'confirmed',
  payment_status: 'authorized', total_price: 21650, stripe_payment_intent_id: 'pi_test', address: '1 Test St, Houston, TX 77018', service_zip: '77018',
  date: '2027-01-12', time: '9:00 AM - 11:00 AM', assembler_id: null, dispatch_paused: false, needs_manual_dispatch: false,
  dispatch_attempt: 0, dispatch_offered_at: null, dispatch_status: null,
};
// A late cancellation of an ACCEPTED job: the only kind of history that may
// lower a place in line.
const STRIKE_LOG = { id: 'log-strike', booking_id: 'old-job', event_type: 'easer_cancelled', created_at: minutesAgo(1440), metadata: { easerId: 'striker', kind: 'late', strikes: 1 } };

function dispatchRoute(request) {
  if (request.table === 'bookings' && request.method === 'GET') return request.single ? JOB : [];
  if (request.table === 'profiles' && request.method === 'GET') {
    // The eligibility read names the readiness columns; every other profiles
    // read (demo accounts, travel distance, work preferences) finds nothing set.
    return request.select.includes('contractor_agreement_version') ? EASERS : [];
  }
  if (request.table === 'activity_logs' && request.method === 'GET') return [STRIKE_LOG];
  return undefined;
}

// ── 1-2. Dispatch score ─────────────────────────────────────────────────────
await check('dispatch: Easers identical except acceptance rate and a decline 10 minutes ago get the same score (real dispatchBooking, dry run)', async () => {
  const { result } = await withStandIn(dispatchRoute, () => dispatch.dispatchBooking(JOB.id, { dryRun: true, ownerRequested: true }));
  assert.equal(result.dryRun, true, `dispatch did not reach scoring: ${result.message}`);
  const score = Object.fromEntries(result.offeredTo.map(e => [e.id, e.score]));
  assert.ok(Number.isFinite(score.steady) && Number.isFinite(score.decliner), `both are offered: ${JSON.stringify(score)}`);
  assert.equal(score.decliner, score.steady, `a 0% acceptance rate and a recent decline changed the score (${score.decliner} vs ${score.steady})`);
});

await check('dispatch: a reliability strike on an accepted job still lowers the score by the policy amount', async () => {
  const { result } = await withStandIn(dispatchRoute, () => dispatch.dispatchBooking(JOB.id, { dryRun: true, ownerRequested: true }));
  const score = Object.fromEntries(result.offeredTo.map(e => [e.id, e.score]));
  assert.equal(score.steady - score.striker, EASER_RELIABILITY_POLICY.dispatchPenaltyPerStrike);
});

await check('dispatch: dispatchScore is one exported rule and ignores acceptance rate and declines', async () => {
  assert.equal(typeof dispatch.dispatchScore, 'function', 'api/booking/_dispatch-internal.js exports dispatchScore');
  const base = { ...READY, _distanceMiles: 3 };
  const expected = dispatch.dispatchScore(base, { nowMs: NOW });
  for (const variant of [
    { acceptance_rate: 0 }, { acceptance_rate: 100 }, { acceptance_rate: null },
    { last_dispatch_declined_at: minutesAgo(1) }, { last_dispatch_declined_at: minutesAgo(90) },
    { acceptance_rate: 0, last_dispatch_declined_at: minutesAgo(5) },
  ]) {
    assert.equal(dispatch.dispatchScore({ ...base, ...variant }, { nowMs: NOW }), expected, JSON.stringify(variant));
  }
  assert.equal(dispatch.dispatchScore(base, { nowMs: NOW, strikes: 1 }), expected - EASER_RELIABILITY_POLICY.dispatchPenaltyPerStrike);
});

await check('dispatch: the scoring code and the eligibility read never touch acceptance_rate or last_dispatch_declined_at', async () => {
  const src = read('api/booking/_dispatch-internal.js');
  assert.doesNotMatch(src, /acceptance_rate/);
  assert.doesNotMatch(src, /last_dispatch_declined_at/);
  assert.doesNotMatch(src, /score -= 200/);
  // The rule that stays: the same booking is never offered twice to one Easer.
  assert.match(src, /\.in\('offer_status', DISPATCH_HISTORY_EXCLUSION_STATUSES\)/);
  assert.match(read('api/booking/_dispatch-safety.js'), /DISPATCH_HISTORY_EXCLUSION_STATUSES = Object\.freeze\(\[[\s\S]*DISPATCH_OFFER_STATUS\.DECLINED/);
});

// ── 3. Tiers ────────────────────────────────────────────────────────────────
// The real tier-check source, run with doubles for its imports (the same
// approach as test-tier-notification-outcomes).
const tierSource = read('api/cron/tier-check.js')
  .replace(/^import .*;\n/gm, '').replace('export default async function', 'async function').replace(/export function/g, 'function');
const { loadConfirmedNoShows } = await import('../api/_easer-reliability.js');
const { meetsTierRating } = await import('../api/_reviews-truth.js');
const { EMAIL_SIGN_OFF_SLOT } = await import('../api/_email.js');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function tierDatabase(profiles, activityLogs = []) {
  const rows = { profiles: structuredClone(profiles), activity_logs: structuredClone(activityLogs) };
  return { rows, from(table) {
    rows[table] ||= [];
    let patch; const predicates = [];
    const q = {
      select() { return q; }, order() { return q; }, limit() { return q; }, gte() { return q; },
      eq(k, v) { predicates.push(r => r[k] === v); return q; }, is(k, v) { predicates.push(r => r[k] == v); return q; },
      in(k, vs) { predicates.push(r => vs.includes(r[k])); return q; }, update(v) { patch = v; return q; },
      then(resolve, reject) { return Promise.resolve().then(() => {
        const data = rows[table].filter(r => predicates.every(t => t(r)));
        if (patch) data.forEach(r => Object.assign(r, patch));
        return { data: structuredClone(data), error: null };
      }).then(resolve, reject); },
    };
    return q;
  } };
}
async function tierEngine(profiles, activityLogs = []) {
  const sb = tierDatabase(profiles, activityLogs);
  const messages = [];
  const deps = { getSupabase: () => sb, loadConfirmedNoShows, meetsTierRating, EMAIL_SIGN_OFF_SLOT, esc: v => String(v || ''),
    ownerEmail: () => 'owner@example.test', logCron: async () => {}, console: { log() {}, error() {} },
    sendEmail: async message => { messages.push(message); return { ok: true }; } };
  const exported = await new AsyncFunction(...Object.keys(deps),
    `${tierSource}\nreturn { handler, deservedTier, tierEmail: typeof tierEmail === 'function' ? tierEmail : null };`)(...Object.values(deps));
  return { sb, messages, ...exported, async run() {
    const res = { status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; } };
    await exported.handler({ headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }, res);
    return res.body;
  } };
}

await check('tiers: deservedTier ignores acceptance rate', async () => {
  const { deservedTier: exportedTier } = await import('../api/cron/tier-check.js');
  const easer = (over) => ({ identity_verified: true, rating: 4.9, review_count: 8, ...over });
  for (const acceptance_rate of [null, 0, 40, 79, 84, 100]) {
    assert.equal(exportedTier(easer({ completed_jobs: 30, completion_rate: 95, acceptance_rate })), 'elite', `elite at ${acceptance_rate}`);
    assert.equal(exportedTier(easer({ completed_jobs: 10, completion_rate: 90, acceptance_rate })), 'professional', `professional at ${acceptance_rate}`);
    assert.equal(exportedTier(easer({ completed_jobs: 9, completion_rate: 100, acceptance_rate })), 'starter', `starter at ${acceptance_rate}`);
  }
  // Reliability on accepted jobs still decides.
  assert.equal(exportedTier(easer({ completed_jobs: 30, completion_rate: 94 })), 'professional');
  assert.equal(exportedTier(easer({ completed_jobs: 30, completion_rate: 89 })), 'starter');
});

await check('tiers: the Easer Pro Path asks for no acceptance percentage', async () => {
  const tierStatus = read('api/assembler/tier-status.js');
  assert.doesNotMatch(tierStatus, /acceptance:\s*\d|acceptanceNeed|acceptanceMet|acceptanceRate|acceptance_rate/);
  assert.doesNotMatch(read('assembler/profile.html'), /acceptanceRate|acceptanceNeed|Acceptance:/);
});

await check('tiers: an elite Easer with a 5% acceptance rate keeps the tier and nothing is sent', async () => {
  const engine = await tierEngine([{ id: 'e1', full_name: 'Casey Test', email: 'casey@example.test', role: 'assembler', status: 'active', tier: 'elite',
    completed_jobs: 30, rating: 4.9, review_count: 8, identity_verified: true, acceptance_rate: 5, tier_grace_started_at: null,
    reliability_alert_count: 0, acceptance_alert_at: null, coaching_email_at: null }]);
  const result = await engine.run();
  assert.equal(engine.sb.rows.profiles[0].tier, 'elite');
  assert.equal(engine.sb.rows.profiles[0].tier_grace_started_at, null, 'no grace window started');
  assert.equal(result.ownerAlerts, 0);
  assert.deepEqual(engine.messages.map(m => m.meta?.notificationType), [], 'no owner alert and no Easer email');
});

// ── 4. Declining creates no strike ──────────────────────────────────────────
await check('decline: the real decline handler writes nothing to the Easer profile and records no strike', async () => {
  const offer = { id: 'offer-1', booking_id: JOB.id, easer_id: 'decliner', token: 'tok-1', offer_status: 'sent', expires_at: new Date(NOW + 600000).toISOString(), attempt_number: 1 };
  const route = (request) => {
    if (request.path.endsWith('/auth/v1/user')) return { id: 'decliner', aud: 'authenticated', role: 'authenticated', email: 'decliner@example.test' };
    if (request.rpc === 'decline_dispatch_offer') return [{ result_action: 'open_offers', result_ref: JOB.ref, result_attempt: 1 }];
    if (request.table === 'dispatch_offers' && request.method === 'GET') return [offer];
    if (request.table === 'profiles' && request.method === 'GET') return request.single ? { role: 'assembler', full_name: 'Recent Decliner' } : [{ role: 'assembler', full_name: 'Recent Decliner' }];
    if (request.table === 'bookings' && request.method === 'GET') return request.single ? JOB : [JOB];
    return undefined;
  };
  const { default: declineHandler } = await import('../api/booking/decline-dispatch.js');
  const res = { status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; }, setHeader() {} };
  const { seen } = await withStandIn(route, () => declineHandler({ method: 'POST', headers: { authorization: 'Bearer easer-jwt' }, body: { bookingId: JOB.id, token: 'tok-1', reason: 'too_far' } }, res));
  assert.equal(res.code, 200, `decline answered ${res.code}: ${JSON.stringify(res.body)}`);
  assert.ok(seen.some(r => r.rpc === 'decline_dispatch_offer'), 'the decline was recorded on the offer');
  const profileWrites = seen.filter(r => r.table === 'profiles' && r.method !== 'GET');
  assert.deepEqual(profileWrites.map(r => r.body), [], 'declining wrote to the Easer profile');
  const strikeTypes = ['easer_cancelled', 'easer_strike', 'easer_reliability_paused'];
  const logged = seen.filter(r => r.table === 'activity_logs' && r.method === 'POST').flatMap(r => [].concat(r.body));
  assert.deepEqual(logged.filter(row => strikeTypes.includes(row.event_type)), [], 'declining recorded a strike');
  assert.ok(logged.some(row => row.event_type === 'dispatch_offer_declined'), 'the decline is on the booking timeline');
});

await check('decline: every reason in the list, the new ones included, is neutral: no profile write, no strike', async () => {
  const { EASER_DECLINE_REASONS } = await import('../api/_source-of-truth.js');
  const { default: declineHandler } = await import('../api/booking/decline-dispatch.js');
  for (const { code } of EASER_DECLINE_REASONS) {
    const offer = { id: 'offer-1', booking_id: JOB.id, easer_id: 'decliner', token: 'tok-1', offer_status: 'sent', expires_at: new Date(NOW + 600000).toISOString(), attempt_number: 1 };
    const route = (request) => {
      if (request.path.endsWith('/auth/v1/user')) return { id: 'decliner', aud: 'authenticated', role: 'authenticated', email: 'decliner@example.test' };
      if (request.rpc === 'decline_dispatch_offer') return [{ result_action: 'open_offers', result_ref: JOB.ref, result_attempt: 1 }];
      if (request.table === 'dispatch_offers' && request.method === 'GET') return [offer];
      if (request.table === 'profiles' && request.method === 'GET') return request.single ? { role: 'assembler', full_name: 'Recent Decliner' } : [{ role: 'assembler', full_name: 'Recent Decliner' }];
      if (request.table === 'bookings' && request.method === 'GET') return request.single ? JOB : [JOB];
      return undefined;
    };
    const res = { status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; }, setHeader() {} };
    const { seen } = await withStandIn(route, () => declineHandler({ method: 'POST', headers: { authorization: 'Bearer easer-jwt' }, body: { bookingId: JOB.id, token: 'tok-1', reason: code } }, res));
    assert.equal(res.code, 200, `${code}: decline answered ${res.code}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(seen.filter(r => r.table === 'profiles' && r.method !== 'GET').map(r => r.body), [], `${code} wrote to the Easer profile`);
    const logged = seen.filter(r => r.table === 'activity_logs' && r.method === 'POST').flatMap(r => [].concat(r.body));
    assert.deepEqual(logged.filter(row => ['easer_cancelled', 'easer_strike', 'easer_reliability_paused'].includes(row.event_type)), [], `${code} recorded a strike`);
    const declined = logged.find(row => row.event_type === 'dispatch_offer_declined');
    assert.equal(declined?.metadata?.reasonCode, code, `${code} is on the timeline as its code`);
  }
});

await check('decline: no decline or unanswered-offer event counts as a strike', async () => {
  const { loadEaserStrikes } = await import('../api/_easer-reliability.js');
  const rows = ['dispatch_offer_declined', 'assignment_declined', 'offer_unanswered', 'easer_auto_offline'].map((event_type, i) => ({
    id: `log-${i}`, booking_id: `job-${i}`, event_type, created_at: minutesAgo(60), metadata: { easerId: 'decliner', strikes: 3 },
  }));
  const sb = { from() { const q = { select() { return q; }, in() { return q; }, gte() { return q; }, order() { return Promise.resolve({ data: rows, error: null }); } }; return q; } };
  const strikes = await loadEaserStrikes(sb, ['decliner'], { nowMs: NOW });
  assert.equal(strikes.get('decliner').strikes, 0);
  // Going offline after unanswered offers is availability, not a strike.
  assert.match(read('api/_easer-reliability.js'), /const STRIKE_EVENT_TYPES = \['easer_cancelled', 'easer_strike'\];/);
});

// ── 5. Retired alerts and emails ────────────────────────────────────────────
await check('alerts: the chronic-decliner owner alert and the acceptance coaching email are gone', async () => {
  const src = read('api/cron/tier-check.js');
  assert.doesNotMatch(src, /chronic|ACCEPT_FLOOR|COACH_BAND|sendCoachingEmail|acceptance_alert_at|coaching_email_at/i);
  for (const acceptance_rate of [5, 40, 60]) {
    const engine = await tierEngine([{ id: 'e2', full_name: 'Pat Test', email: 'pat@example.test', role: 'assembler', status: 'active', tier: 'starter',
      completed_jobs: 4, rating: 4.9, review_count: 2, identity_verified: true, acceptance_rate, tier_grace_started_at: null,
      reliability_alert_count: 0, acceptance_alert_at: null, coaching_email_at: null }]);
    await engine.run();
    assert.deepEqual(engine.messages.map(m => m.meta?.notificationType), [], `acceptance ${acceptance_rate}% sent a message`);
  }
});

await check('alerts: a coaching email or chronic-decliner alert queued before the change is stopped, not sent late', async () => {
  const { notificationRetryEligibility } = await import('../api/_notification-retry-eligibility.js');
  for (const type of ['easer_coaching', 'easer_reliability_chronic_decline']) {
    const verdict = await notificationRetryEligibility({}, { notification_type: type, recipient_user_id: 'e1' }, { meta: { notificationType: type } }, null);
    assert.equal(verdict.ok, false, `${type} would still be sent`);
    assert.equal(verdict.retryable, undefined, `${type} is stopped for good`);
  }
});

await check('alerts: repeat confirmed no-shows on accepted jobs still alert the owner', async () => {
  const noShow = i => ({ id: `ns-${i}`, booking_id: `job-${i}`, event_type: 'easer_cancelled', metadata: { easerId: 'e3', kind: 'no_show', strikes: 3 } });
  const engine = await tierEngine([{ id: 'e3', full_name: 'Sam Test', email: 'sam@example.test', role: 'assembler', status: 'active', tier: 'starter',
    completed_jobs: 3, rating: 4.9, review_count: 2, identity_verified: true, acceptance_rate: 100, tier_grace_started_at: null,
    reliability_alert_count: 0 }], [noShow(1), noShow(2)]);
  const result = await engine.run();
  assert.deepEqual(engine.messages.map(m => m.meta?.notificationType), ['easer_reliability_no_show']);
  assert.equal(engine.messages[0].to, 'owner@example.test');
  assert.equal(result.ownerAlerts, 1);
});

// ── 6. Copy ─────────────────────────────────────────────────────────────────
const ACCEPTANCE_CLAIM = /acceptance[\s_-]*rate|acceptanceRate|\d+%\s*acceptance|acceptance (bar|requirement|required)/i;
const ACCEPTANCE_LABEL = /(?<![A-Za-z])Acceptance:/;
const DECLINE_PENALTY = /(declin\w*|turn\w* down|let\w* offers? expire)[^.<"]{0,120}(negatively affect|lower|reduce|hurt|cost|count against|fewer|best jobs)/i;
// Code comments are not copy: whole-line // comments and blocks that start a line.
const withoutComments = text => text.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');

await check('copy: tier emails to Easers never mention acceptance or declining', async () => {
  const engine = await tierEngine([]);
  assert.equal(typeof engine.tierEmail, 'function', 'tierEmail exists');
  for (const kind of ['promoted', 'grace', 'demoted']) {
    for (const tier of ['professional', 'elite']) {
      const { subject, html } = engine.tierEmail(kind, 'Casey Test', tier);
      assert.doesNotMatch(subject + html, /acceptance|accepting the offers|declin/i, `${kind} ${tier}`);
    }
  }
});

// Every .js file under a folder, as repo-relative paths (migrations hold SQL
// and stored agreement versions, not copy).
function jsFilesUnder(rel) {
  return readdirSync(new URL(rel, root), { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return entry.name === 'migrations' || entry.name === 'node_modules' ? [] : jsFilesUnder(`${rel}${entry.name}/`);
    return entry.name.endsWith('.js') ? [`${rel}${entry.name}`] : [];
  });
}
// Code that names acceptance only as the owner's information, never as copy:
// owner-only endpoints, the acceptance tally, the owner's work-activity view,
// and the tier job (its Easer copy is tierEmail, rendered and checked above).
const OWNER_INFORMATION_ONLY = new Set(['api/_easer-acceptance.js', 'api/_easer-work-activity.js', 'api/cron/tier-check.js']);

await check('copy: no Easer-facing page, app string or email states an acceptance requirement or a decline penalty', async () => {
  // The contractor agreement is excluded: it changes only in a new version
  // (backlog AGREEMENT-TIER-CRITERIA). Every server module is scanned, so a
  // new Easer email or text is covered without being listed here.
  const files = [
    ...readdirSync(new URL('assembler/', root)).filter(n => n.endsWith('.html') && n !== 'contractor-agreement.html').map(n => `assembler/${n}`),
    ...readdirSync(root).filter(n => /^(become-an-easer|easer-jobs-.*)\.html$/.test(n)),
    ...jsFilesUnder('api/').filter(f => !f.startsWith('api/owner/') && !OWNER_INFORMATION_ONLY.has(f)),
    ...jsFilesUnder('assets/js/'),
    'mobile/ios/App/App/Localizable.xcstrings', 'mobile/ios/Localization/es.json', 'docs/engagement/easer-topic-library.md',
    'mobile/android/app/src/main/res/values/strings.xml', 'mobile/www/index.html', 'mobile/www/offline.html',
    ...readdirSync(new URL('mobile/ios/App/App/', root)).filter(n => n.endsWith('.swift')).map(n => `mobile/ios/App/App/${n}`),
    ...readdirSync(new URL('mobile/ios/Shared/', root)).filter(n => n.endsWith('.swift')).map(n => `mobile/ios/Shared/${n}`),
  ];
  for (const required of ['api/booking/assign.js', 'api/booking/accept-dispatch.js', 'api/_sms.js', 'api/_easer-inactivity.js',
    'api/cron/easer-announcements.js', 'api/cron/expire-offers.js', 'api/booking/decline-dispatch.js', 'api/booking/_dispatch-internal.js']) {
    assert.ok(files.includes(required), `sanity: ${required} is scanned`);
  }
  const found = [];
  for (const file of files) {
    const text = withoutComments(read(file));
    for (const [label, pattern] of [['acceptance requirement', ACCEPTANCE_CLAIM], ['acceptance label', ACCEPTANCE_LABEL], ['decline penalty', DECLINE_PENALTY]]) {
      const match = text.match(pattern);
      if (match) found.push(`${file}: ${label}: "${match[0]}"`);
    }
  }
  assert.ok(files.length > 20, `sanity: ${files.length} files scanned`);
  assert.deepEqual(found, []);
});

await check('owner: the Easer detail shows acceptance as information, with no decline warning', async () => {
  const owner = read('owner/index.html');
  assert.doesNotMatch(owner, /last_dispatch_declined_at|declined an offer within the last 2 hours/);
  assert.match(owner, /<strong>Acceptance \(' \+ \(acc \? acc\.windowDays : 30\) \+ ' days\):<\/strong>/, 'the 30-day acceptance stays as information');
});

if (failures.length) {
  console.log(`\n${failures.length} decline-neutral check(s) failed.`);
  process.exit(1);
}
console.log('\nDecline-neutral dispatch, tiers, alerts and copy: PASS');

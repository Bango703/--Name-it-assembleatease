#!/usr/bin/env node
// Dispatch exclusions (migration 152, owner 2026-12-23). An Easer the owner
// took off a job, who proposed another time for its date, dropped it,
// reported its size, or declined the owner's assignment is not offered that
// job again by automatic dispatch. Before this, only an offer row kept anyone
// off a job, and an owner assignment has none: an Easer removed by the owner
// could be sent the same job by the next cron run.
//
// This guard proves, through the real dispatchBooking (dry run) with a
// PostgREST stand-in:
//   1. an active exclusion keeps that Easer off the round; everyone else is
//      scored exactly as before;
//   2. an exclusion for another date, or a cleared one, keeps nobody off;
//   3. before migration 152 (table missing) or on a failed read, dispatch
//      runs as it did and keeps nobody off;
//   4. when the exclusions leave nobody, the message still matches the
//      roster-exhausted rule in expire-offers.js and the owner's help text;
//   5. every writer is wired: owner removal (assign.js reassign and
//      release-assignment.js, on every date), a time proposal (and its
//      withdrawal clears it), a drop, a size report, a declined owner
//      assignment, and one left unanswered for 24 hours (stale-booking.js);
//   6. the table's reasons are one list, and the migration's CHECK agrees.
// Prints every failing check, then exits non-zero if any failed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.EASER_MEMBERSHIP_ENABLED = 'false';
delete process.env.RESEND_API_KEY;

const root = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8').replace(/\r\n/g, '\n');
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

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
      method, table: parts.at(-1), params: url.searchParams,
      select: (url.searchParams.get('select') || '').replace(/\s/g, ''), single,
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
const dispatch = await import('../api/booking/_dispatch-internal.js');
const exclusionsModule = await import('../api/booking/_dispatch-exclusions.js');
const { DISPATCH_EXCLUSION_REASONS, DISPATCH_EXCLUSION_LABELS, exclusionApplies } = exclusionsModule;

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
  { ...READY, id: 'alpha', full_name: 'Alpha Easer', email: 'alpha@example.test' },
  { ...READY, id: 'bravo', full_name: 'Bravo Easer', email: 'bravo@example.test' },
  { ...READY, id: 'removed', full_name: 'Removed Easer', email: 'removed@example.test' },
];
const JOB = {
  id: '66666666-6666-4666-8666-666666666666', ref: 'AAE-EXCLUDE1', service: 'Furniture Assembly', status: 'confirmed',
  payment_status: 'authorized', total_price: 21650, stripe_payment_intent_id: 'pi_test', address: '1 Test St, Houston, TX 77018', service_zip: '77018',
  date: '2027-01-12', time: '9:00 AM - 11:00 AM', assembler_id: null, dispatch_paused: false, needs_manual_dispatch: false,
  dispatch_attempt: 0, dispatch_offered_at: null, dispatch_status: null,
};
const row = (easer_id, reason, extra = {}) => ({ id: `x-${easer_id}-${reason}`, booking_id: JOB.id, easer_id, reason, applies_to_date: null, cleared_at: null, ...extra });

function routeWith(exclusions) {
  return (request) => {
    if (request.table === 'bookings' && request.method === 'GET') return request.single ? JOB : [];
    if (request.table === 'profiles' && request.method === 'GET') {
      return request.select.includes('contractor_agreement_version') ? EASERS : [];
    }
    if (request.table === 'dispatch_exclusions' && request.method === 'GET') {
      return typeof exclusions === 'function' ? exclusions(request) : exclusions;
    }
    return undefined;
  };
}
async function round(exclusions) {
  const { result, seen } = await withStandIn(routeWith(exclusions), () => dispatch.dispatchBooking(JOB.id, { dryRun: true, ownerRequested: true }));
  return { result, seen, offered: (result.offeredTo || []).map(e => e.id).sort(), score: Object.fromEntries((result.offeredTo || []).map(e => [e.id, e.score])) };
}

const baseline = await round([]);

await check('baseline: with no exclusions every ready Easer is in the round (the stand-in reaches scoring)', () => {
  assert.equal(baseline.result.dryRun, true, `dispatch did not reach scoring: ${baseline.result.message}`);
  assert.deepEqual(baseline.offered, ['alpha', 'bravo', 'removed']);
  assert.ok(baseline.seen.some(r => r.table === 'dispatch_exclusions' && r.method === 'GET'), 'dispatch reads the exclusions');
});

await check('an Easer the owner removed is not offered the job; everyone else scores exactly as before', async () => {
  const { offered, score } = await round([row('removed', DISPATCH_EXCLUSION_REASONS.OWNER_REMOVED, { applies_to_date: JOB.date })]);
  assert.deepEqual(offered, ['alpha', 'bravo']);
  assert.equal(score.alpha, baseline.score.alpha);
  assert.equal(score.bravo, baseline.score.bravo);
});

for (const reason of Object.values(DISPATCH_EXCLUSION_REASONS)) {
  await check(`reason ${reason} keeps that Easer off the round`, async () => {
    const { offered } = await round([row('bravo', reason)]);
    assert.deepEqual(offered, ['alpha', 'removed']);
  });
}

await check('an owner removal survives a reschedule: the removed Easer is not offered the job on its new date', async () => {
  const removal = row('removed', DISPATCH_EXCLUSION_REASONS.OWNER_REMOVED, { applies_to_date: null });
  assert.equal(exclusionApplies(removal, JOB), true);
  assert.equal(exclusionApplies(removal, { ...JOB, date: '2027-02-03' }), true, 'a new date does not undo it');
  const { offered } = await round([removal]);
  assert.deepEqual(offered, ['alpha', 'bravo']);
});

await check('an exclusion for another date, or a cleared one, keeps nobody off', async () => {
  let r = await round([row('removed', DISPATCH_EXCLUSION_REASONS.PROPOSED_OTHER_TIME, { applies_to_date: '2027-01-13' })]);
  assert.deepEqual(r.offered, baseline.offered, 'a proposal for one date does not follow the job to a new date');
  r = await round([row('removed', DISPATCH_EXCLUSION_REASONS.OWNER_REMOVED, { cleared_at: minutesAgo(5) })]);
  assert.deepEqual(r.offered, baseline.offered, 'a cleared exclusion keeps nobody off');
  assert.equal(exclusionApplies(row('x', 'dropped', { applies_to_date: JOB.date }), JOB), true);
  assert.equal(exclusionApplies(row('x', 'dropped', { applies_to_date: '2027-01-13' }), JOB), false);
});

await check('before migration 152, or on a failed read, dispatch runs as it did and keeps nobody off', async () => {
  let r = await round(() => json({ code: 'PGRST205', message: "Could not find the table 'public.dispatch_exclusions' in the schema cache" }, 404));
  assert.deepEqual(r.offered, baseline.offered);
  assert.deepEqual(r.score, baseline.score);
  r = await round(() => json({ code: '42P01', message: 'relation "public.dispatch_exclusions" does not exist' }, 400));
  assert.deepEqual(r.offered, baseline.offered);
  r = await round(() => json({ code: '57014', message: 'canceling statement due to statement timeout' }, 500));
  assert.deepEqual(r.offered, baseline.offered, 'a read error never strands the job');
});

await check('when exclusions leave nobody, the message still reads as roster exhausted everywhere', async () => {
  const all = ['alpha', 'bravo', 'removed'].map(id => row(id, DISPATCH_EXCLUSION_REASONS.DROPPED));
  const { result } = await round(all);
  assert.equal(result.dispatched, 0);
  assert.equal(result.message, 'All eligible Easers already received offers or are kept off this job');
  const expire = read('api/cron/expire-offers.js');
  const exhausted = expire.match(/\/already received offers\|No available Easers\|No eligible Easers\//);
  assert.ok(exhausted, 'expire-offers still decides roster exhaustion with the same rule');
  assert.ok(/already received offers/.test(result.message), 'expire-offers treats it as roster exhausted');
  assert.ok(read('owner/index.html').includes("'All eligible Easers already received offers or are kept off this job'"), 'the owner dashboard explains it');
});

// ── 5. Writers ──────────────────────────────────────────────────────────────
const WRITERS = [
  ['api/booking/assign.js', 'OWNER_REMOVED'],
  ['api/booking/release-assignment.js', 'OWNER_REMOVED'],
  ['api/booking/time-proposal.js', 'PROPOSED_OTHER_TIME'],
  ['api/booking/drop-job.js', 'DROPPED'],
  ['api/booking/scope-report.js', 'SCOPE_REPORTED'],
  ['api/booking/decline-dispatch.js', 'DECLINED_ASSIGNMENT'],
  ['api/cron/stale-booking.js', 'DECLINED_ASSIGNMENT'],
];
await check('every writer records its exclusion through the one module', () => {
  for (const [file, reason] of WRITERS) {
    const src = read(file);
    assert.match(src, /from '(\.\/|\.\.\/booking\/)_dispatch-exclusions\.js'/, `${file} imports the module`);
    assert.match(src, new RegExp(`writeDispatchExclusion\\(sb, \\{[\\s\\S]{0,260}reason: DISPATCH_EXCLUSION_REASONS\\.${reason}`), `${file} writes ${reason}`);
    assert.doesNotMatch(src, /\.from\('dispatch_exclusions'\)/, `${file} never writes the table directly`);
  }
  const proposal = read('api/booking/time-proposal.js');
  assert.match(proposal, /clearDispatchExclusions\(sb, \{[\s\S]{0,200}reason: DISPATCH_EXCLUSION_REASONS\.PROPOSED_OTHER_TIME/, 'withdrawing a proposal clears it');
  // An owner removal holds on every date: a reschedule never puts the removed
  // Easer back in the round. Only a time proposal is for one date.
  for (const file of ['api/booking/assign.js', 'api/booking/release-assignment.js']) {
    assert.match(read(file), /reason: DISPATCH_EXCLUSION_REASONS\.OWNER_REMOVED,[\s\S]{0,40}appliesToDate: null,/, `${file} applies the removal to every date`);
  }
  assert.match(proposal, /reason: DISPATCH_EXCLUSION_REASONS\.PROPOSED_OTHER_TIME,[\s\S]{0,40}appliesToDate: booking\.date/, 'a time proposal is for the date the Easer could not make');
});

await check('the reasons are one list, with owner words, and the migration CHECK agrees', () => {
  const values = Object.values(DISPATCH_EXCLUSION_REASONS).sort();
  assert.deepEqual(values, ['declined_assignment', 'dropped', 'owner_removed', 'proposed_other_time', 'scope_reported']);
  for (const v of values) assert.ok(DISPATCH_EXCLUSION_LABELS[v], `${v} has an owner label`);
  const sql = read('api/migrations/152_dispatch_exclusions.sql');
  const m = sql.match(/reason\s+TEXT\s+NOT NULL CHECK \(reason IN \(([^)]*)\)\)/);
  assert.ok(m, 'the reason CHECK exists');
  assert.deepEqual(m[1].split(',').map(v => v.trim().replace(/'/g, '')).sort(), values);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_exclusions_active/);
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nDispatch exclusions: every check passed.');

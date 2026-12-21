#!/usr/bin/env node
// Contractor agreement 2026-12-20 (owner, 2026-12-20: "do the contracting
// thing review thing"): clause 3.13 for platform-charged, shared tips and the
// review-integrity clause 7.4, published so that no ready Easer loses standing.
// Clause 3.14 (2026-12-21, owner delegated the instant payout decision): the
// Optional Instant Payout terms moved out of the signature checklist; the
// Company charges 1.5% of the balance paid out instantly, measured before the
// fee (never of the smaller amount received), minimum $1.00, and keeps it.
//
//   1. One rule (api/_agreement-standing.js): the prior version counts until
//      the end of the 30th day after the owner emails the Easer the update
//      (agreement 14.2: thirty days' written notice by email), then needs
//      acceptance. Never emailed, it keeps counting. Older versions never get
//      the window.
//   2. A ready Easer on the prior version stays ready inside the window and is
//      prompted; after it the prior version no longer counts where a current
//      agreement is required. Job offers and price requests never depend on
//      the version (owner rule, migrations 115 and 123), inside the window or
//      after it, so an Easer invited to price a job can always open it.
//   3. Acceptance writes the ledger first; a ledger failure leaves the profile
//      untouched.
//   4. Every reader of contractor_agreement_version asks the one rule: no file
//      compares the version itself, and every reader that asks about the
//      window passes the notice date.
//   5. The published agreement says what the tip flow does and carries the
//      review-integrity clause; migration 143 publishes exactly that file.
//   6. Nothing is sent on deploy: the only notice is an owner button, and it
//      emails each Easer once per version, however often it is pressed.

process.env.SUPABASE_URL ||= 'http://localhost:1';
process.env.SUPABASE_SERVICE_KEY ||= 'test-service-key';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../', import.meta.url);
const read = p => readFileSync(new URL(p, ROOT), 'utf8').replace(/\r\n/g, '\n');

const standingModule = await import('../api/_agreement-standing.js');
const {
  CONTRACTOR_AGREEMENT_VERSION,
  CONTRACTOR_AGREEMENT_PRIOR_VERSION,
  CONTRACTOR_AGREEMENT_CONTENT_HASH,
  AGREEMENT_UPDATE_WINDOW_DAYS,
  AGREEMENT_UPDATE_NOTICE_EVENT,
  AGREEMENT_STANDING,
  agreementUpdateWindow,
  contractorAgreementStanding,
  agreementStandingLabel,
  loadAgreementUpdateNotices,
} = standingModule;
const { CONTRACTOR_AGREEMENT_VERSION: ONBOARDING_VERSION, recordAgreementAcceptance } = await import('../api/_assembler-onboarding.js');
const { getEaserReadiness } = await import('../api/_easer-readiness.js');
const {
  hasCurrentEaserAgreement, hasEaserAgreementInStanding, isActiveApprovedEaserProfile, isJobOfferEaserProfile,
} = await import('../api/_easer-access.js');
const { inactivityReasons } = await import('../api/_easer-inactivity.js');
const { toPublicEaserReadiness } = await import('../api/assembler/readiness.js');
const { buildAgreementUpdateNoticeHtml, agreementUpdateNoticeAction } = await import('../api/assembler/update.js');
const { logActivity } = await import('../api/booking/_activity.js');
const { prepareNotification } = await import('../api/_notification-policy.js');

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); } catch (err) { failed += 1; console.error(`FAIL ${name}\n  ${err.message}`); }
}

// The owner emails the update at 10 AM Austin time on December 22, 2026: the
// prior version then counts to the end of January 21, 2027, Austin time.
const SENT = '2026-12-22T16:00:00.000Z';
const ENDS = Date.parse('2027-01-22T06:00:00.000Z');
const INSIDE = Date.parse('2027-01-10T18:00:00Z');
const LAST_MINUTE = ENDS - 1;
const AFTER = ENDS;
const DAY = 86400000;

// A ready Easer who signed the version before this one.
const readyOnPrior = {
  id: 'easer-1',
  role: 'assembler',
  status: 'active',
  application_status: 'approved',
  tier: 'starter',
  identity_verified: true,
  is_available: true,
  phone: '+1 737 555 0100',
  sms_consent_at: '2026-10-20T12:00:00Z',
  contractor_agreement_signed_at: '2026-10-20T12:00:00Z',
  contractor_agreement_version: CONTRACTOR_AGREEMENT_PRIOR_VERSION,
  code_of_conduct_agreed_at: '2026-10-20T12:00:00Z',
  application_fee_waived: true,
};

await check('one version, one owner, the 30-day window measured from the notice email', () => {
  assert.equal(CONTRACTOR_AGREEMENT_VERSION, '2026-12-20');
  assert.equal(ONBOARDING_VERSION, CONTRACTOR_AGREEMENT_VERSION, '_assembler-onboarding re-exports the one constant');
  assert.equal(CONTRACTOR_AGREEMENT_PRIOR_VERSION, '2026-10-18', 'the window belongs to the version every ready Easer signed');
  assert.equal(AGREEMENT_UPDATE_WINDOW_DAYS, 30);
  const onboarding = read('api/_assembler-onboarding.js');
  assert.doesNotMatch(onboarding, /CONTRACTOR_AGREEMENT_VERSION = '/, 'no second copy of the version');
  const standingSource = read('api/_agreement-standing.js');
  assert.doesNotMatch(standingSource, /PUBLISHED_ON|ACCEPTED_UNTIL|T0[56]:00:00/, 'no fixed calendar date: the window is counted from each Easer\'s email, so a late deploy cannot shorten it');

  assert.deepEqual(agreementUpdateWindow(SENT), { noticeSentAt: SENT, dueDate: 'January 21, 2027', windowEndsAt: new Date(ENDS).toISOString() });
  assert.equal(agreementUpdateWindow(null), null, 'no email, no window');
  // Any send time, either side of both daylight-saving changes: at least 30
  // full days, ending at an Austin midnight, and the due date is the last day.
  for (let at = Date.parse('2027-01-01T00:17:00Z'); at < Date.parse('2028-01-10T00:00:00Z'); at += 7 * 3600000 + 13 * 60000) {
    const w = agreementUpdateWindow(new Date(at).toISOString());
    const span = (Date.parse(w.windowEndsAt) - at) / DAY;
    assert.ok(span >= AGREEMENT_UPDATE_WINDOW_DAYS && span < AGREEMENT_UPDATE_WINDOW_DAYS + 1.05, `window from ${new Date(at).toISOString()} lasts ${span} days`);
    const endLocal = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).format(new Date(w.windowEndsAt));
    assert.equal(endLocal, '00:00', `the window ends at midnight in Austin (${w.windowEndsAt})`);
    const lastDay = new Date(Date.parse(w.windowEndsAt) - 1).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric', year: 'numeric' });
    assert.equal(w.dueDate, lastDay, 'the due date is the last day the prior version counts');
  }
});

await check('standing: prior version never emailed keeps counting; emailed, it counts 30 days, then outdated; older versions never get the window', () => {
  const never = contractorAgreementStanding(readyOnPrior, { now: Date.parse('2028-06-01T00:00:00Z'), noticeSentAt: null });
  assert.deepEqual([never.state, never.inStanding, never.needsAcceptance, never.dueDate, never.noticeKnown],
    [AGREEMENT_STANDING.WINDOW, true, true, null, true], 'agreement 14.2: without the email the change has not applied to them');
  const unknown = contractorAgreementStanding(readyOnPrior, { now: Date.parse('2028-06-01T00:00:00Z') });
  assert.deepEqual([unknown.state, unknown.inStanding, unknown.noticeKnown], [AGREEMENT_STANDING.WINDOW, true, false], 'an unread notice never takes standing away');

  const inside = contractorAgreementStanding(readyOnPrior, { now: INSIDE, noticeSentAt: SENT });
  assert.equal(inside.state, AGREEMENT_STANDING.WINDOW);
  assert.equal(inside.inStanding, true);
  assert.equal(inside.current, false);
  assert.equal(inside.needsAcceptance, true, 'asked to sign during the window');
  assert.equal(inside.dueDate, 'January 21, 2027');
  assert.equal(inside.noticeSentAt, SENT);
  assert.equal(contractorAgreementStanding(readyOnPrior, { now: LAST_MINUTE, noticeSentAt: SENT }).inStanding, true, 'the last minute of the due date still counts');

  const after = contractorAgreementStanding(readyOnPrior, { now: AFTER, noticeSentAt: SENT });
  assert.equal(after.state, AGREEMENT_STANDING.OUTDATED);
  assert.equal(after.inStanding, false, 'after the window the prior version needs acceptance');
  assert.equal(after.needsAcceptance, true);

  const older = contractorAgreementStanding({ ...readyOnPrior, contractor_agreement_version: '2026-08-28' }, { now: INSIDE, noticeSentAt: null });
  assert.equal(older.state, AGREEMENT_STANDING.OUTDATED, 'only the immediately prior version gets the window');
  assert.equal(older.inStanding, false);

  const current = contractorAgreementStanding({ ...readyOnPrior, contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION }, { now: AFTER });
  assert.deepEqual([current.state, current.current, current.inStanding, current.needsAcceptance], ['current', true, true, false]);

  const unsigned = contractorAgreementStanding({ contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION }, { now: INSIDE });
  assert.equal(unsigned.state, AGREEMENT_STANDING.UNSIGNED, 'a version with no signature is not a signature');

  // The database-published version (before migration 143 it is still the prior one).
  const dbBefore = contractorAgreementStanding(readyOnPrior, { now: AFTER, requiredVersion: CONTRACTOR_AGREEMENT_PRIOR_VERSION });
  assert.equal(dbBefore.current, true, 'asked about the version the database publishes, the rule answers for that version');

  assert.equal(agreementStandingLabel(inside), 'Signed 2026-10-18; emailed the update on December 22, 2026; due by January 21, 2027');
  assert.equal(agreementStandingLabel(after), 'Signed 2026-10-18; the update was due by January 21, 2027');
  assert.equal(agreementStandingLabel(never), 'Signed 2026-10-18; the update has not been emailed yet');
  assert.equal(agreementStandingLabel(unknown), 'Signed 2026-10-18; the update is not signed yet', 'no claim about the email when it could not be read');
  assert.equal(agreementStandingLabel(current), 'Signed the current version');
});

await check('a ready Easer on the prior version stays ready inside the window and is prompted', async () => {
  const readiness = await getEaserReadiness(readyOnPrior, { connectRequired: false, now: INSIDE, agreementNoticeSentAt: SENT });
  assert.equal(readiness.isReady, true);
  assert.deepEqual(readiness.missingItems, []);
  assert.equal(readiness.agreementCurrent, false, 'the sign prompt shows');
  assert.equal(readiness.agreementInStanding, true);
  assert.equal(readiness.agreementStanding, 'window');
  assert.equal(readiness.agreementUpdateDueDate, 'January 21, 2027');
  assert.equal(readiness.agreementNoticeSentAt, SENT, 'the owner panel shows when it was emailed');
  const publicView = toPublicEaserReadiness(readiness);
  assert.equal(publicView.agreementCurrent, false);
  assert.equal(publicView.agreementUpdateDueDate, 'January 21, 2027', 'the Easer dashboard says the date their email gave');
  const notEmailed = toPublicEaserReadiness(await getEaserReadiness(readyOnPrior, { connectRequired: false, now: INSIDE, agreementNoticeSentAt: null }));
  assert.equal(notEmailed.agreementUpdateDueDate, null, 'no date before the email that sets it');

  const notice = { now: INSIDE, noticeSentAt: SENT };
  assert.equal(isActiveApprovedEaserProfile(readyOnPrior, notice), true, 'membership stays open in the window');
  assert.equal(hasEaserAgreementInStanding(readyOnPrior, notice), true);
  assert.equal(hasCurrentEaserAgreement(readyOnPrior), false, 'the job list still carries the sign reminder');
  const reasons = inactivityReasons(readyOnPrior, { acceptedJobs: 3, lastAcceptedAt: new Date(INSIDE - DAY).toISOString() }, { nowMs: INSIDE, agreementNoticeSentAt: SENT });
  assert.ok(!reasons.some(r => r.key === 'agreement'), 'the prior version is not a reason to call anyone inactive in the window');
});

await check('after the window the prior version needs acceptance; job offers still never depend on it', async () => {
  const readiness = await getEaserReadiness(readyOnPrior, { connectRequired: false, now: AFTER, agreementNoticeSentAt: SENT });
  assert.equal(readiness.agreementInStanding, false);
  assert.equal(readiness.agreementStanding, 'outdated');
  assert.equal(readiness.isReady, true, 'owner rule (migrations 115, 123): an updated agreement never stops offers');
  assert.equal(toPublicEaserReadiness(readiness).agreementUpdateDueDate, null);
  assert.equal(isActiveApprovedEaserProfile(readyOnPrior, { now: AFTER, noticeSentAt: SENT }), false, 'where a current agreement is required, it is now required');
  assert.equal(isJobOfferEaserProfile(readyOnPrior), true, 'price requests, like offers, never depend on the version');
  const reasons = inactivityReasons(readyOnPrior, { acceptedJobs: 3, lastAcceptedAt: new Date(AFTER - DAY).toISOString() }, { nowMs: AFTER, agreementNoticeSentAt: SENT });
  assert.ok(reasons.some(r => r.key === 'agreement' && r.text.includes(CONTRACTOR_AGREEMENT_VERSION)));

  // Never emailed: a year later the prior version still counts (agreement 14.2).
  const yearLater = AFTER + 365 * DAY;
  assert.equal(isActiveApprovedEaserProfile(readyOnPrior, { now: yearLater, noticeSentAt: null }), true);
  assert.ok(!inactivityReasons(readyOnPrior, { acceptedJobs: 3, lastAcceptedAt: new Date(yearLater - DAY).toISOString() }, { nowMs: yearLater, agreementNoticeSentAt: null }).some(r => r.key === 'agreement'),
    'no Easer is called inactive over an update nobody emailed them');

  const signedNew = { ...readyOnPrior, contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION };
  assert.equal(isActiveApprovedEaserProfile(signedNew, { now: AFTER, noticeSentAt: SENT }), true);
  assert.equal(hasCurrentEaserAgreement(signedNew), true);
});

// Review finding AGR-PRICE-REQUEST-GATE-AFTER-WINDOW: quote invitations come
// from findEligibleEasers (no version) but the price-requests route refused
// anyone whose agreement was not in standing, so an Easer could be texted a
// price request and then be told "An active, approved Easer account is
// required." when they opened it.
function fakeSupabase(rowsFor) {
  const builder = table => {
    const st = { filters: [] };
    const result = () => ({ data: rowsFor(table, st), error: null });
    const chain = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') return (res, rej) => Promise.resolve(result()).then(res, rej);
        if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(result()).then(r => ({ ...r, data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data }));
        if (prop === 'insert' || prop === 'update' || prop === 'upsert' || prop === 'delete') return () => { throw new Error(`no ${prop} in this check`); };
        return (...args) => { st.filters.push([prop, ...args]); return chain; };
      },
    });
    return chain;
  };
  return { from: builder, rpc: async () => { throw new Error('no rpc in this check'); } };
}

await check('an Easer invited to price a custom job can always open it: invitations and the route agree after the window', async () => {
  const { listAskableEasers } = await import('../api/booking/_quote-offer-invites.js');
  const askable = {
    ...readyOnPrior,
    id: '11111111-1111-4111-8111-111111111111',
    full_name: 'Pat Easer',
    email: 'pat@example.test',
    city: 'Austin',
    zip: '78701',
    rating: 5,
    completed_jobs: 3,
    application_fee_paid: false,
    payment_confirmed: false,
    fee_waived_by_owner: false,
    application_fee_refunded: false,
    application_fee_refunded_cents: 0,
    application_fee_refund_pending_cents: 0,
    application_fee_refund_review_required_at: null,
    application_fee_refund_review_reason: null,
    account_closure_status: null,
    application_decision_key: null,
    stripe_connect_account_id: null,
    profile_photo_requested_at: null,
  };
  const booking = { id: 'booking-q', ref: 'AAE-QUOTE', service: 'Custom', service_zip: '78701', zip: '78701', address: '1 Main St, Austin, TX 78701', date: '2027-01-30', time: '10:00 AM' };
  // Run the guard the route really calls, whatever it is named.
  const route = read('api/assembler/price-requests.js');
  const guardName = route.match(/const access = await (\w+)\(req\)/)?.[1];
  const accessModule = await import('../api/_easer-access.js');
  assert.equal(typeof accessModule[guardName], 'function', `price-requests.js guards with ${guardName} from _easer-access.js`);
  // Emailed long ago (window over), and the one Easer still on 2026-08-28.
  for (const easer of [askable, { ...askable, contractor_agreement_version: '2026-08-28' }]) {
    assert.equal(isActiveApprovedEaserProfile(easer, { noticeSentAt: '2026-12-22T16:00:00Z', now: AFTER + DAY }), false, 'sanity: the agreement is not in standing');
    const sb = fakeSupabase((table, st) => (table === 'profiles' && !JSON.stringify(st.filters).includes('is_demo_account') ? [easer] : []));
    const asked = await listAskableEasers(sb, booking);
    assert.deepEqual(asked.easers.map(e => e.full_name), ['Pat Easer'], `${easer.contractor_agreement_version}: the owner can ask them to price the job`);
    // The guard runs with the notice read the way a route would: emailed long ago.
    const supabase = fakeSupabase(table => (table === 'profiles' ? [easer]
      : table === 'activity_logs' ? [{ actor_id: easer.id, created_at: '2026-12-22T16:00:00Z', metadata: { requiredVersion: CONTRACTOR_AGREEMENT_VERSION, sentAt: '2026-12-22T16:00:00Z' } }]
        : []));
    const access = await accessModule[guardName]({ headers: { authorization: 'Bearer t' } }, {
      authClient: { auth: { getUser: async () => ({ data: { user: { id: easer.id } }, error: null }) } },
      supabase,
    });
    assert.equal(access.ok, true, `${easer.contractor_agreement_version}: and they can open and answer it (${access.status} ${access.error || ''})`);
  }
  assert.equal(guardName, 'requireJobOfferEaser', 'price requests use the new-work guard');
  assert.doesNotMatch(route, /requireActiveApprovedEaser/, 'not the guard that reads the agreement version');
});

function ledgerWorld({ ledgerError = null, held = null, readError = null } = {}) {
  const calls = [];
  const sb = {
    from(table) {
      if (table === 'agreement_acceptances') {
        return {
          async insert(row) {
            calls.push({ table, op: 'insert', row });
            return { error: typeof ledgerError === 'function' ? ledgerError(row) : ledgerError };
          },
        };
      }
      assert.equal(table, 'profiles');
      let mode = 'read';
      const chain = {
        update(updates) { mode = 'update'; calls.push({ table, op: 'update', updates }); return chain; },
        select() { return chain; },
        eq() { return chain; },
        gt() { return chain; },
        async maybeSingle() {
          if (mode === 'read') {
            calls.push({ table, op: 'read' });
            return readError ? { data: null, error: readError } : { data: held, error: null };
          }
          return { data: { id: 'easer-1' }, error: null };
        },
      };
      return chain;
    },
  };
  return { sb, calls };
}

const HELD_PRIOR = {
  contractor_agreement_version: CONTRACTOR_AGREEMENT_PRIOR_VERSION,
  contractor_agreement_signed_at: '2026-10-20T12:00:00Z',
  contractor_agreement_signed_name: 'Dana Lee',
  contractor_agreement_ip: '198.51.100.4',
  contractor_agreement_user_agent: 'old-browser',
};

await check('acceptance keeps the version signed before, then writes the new one, then the profile', async () => {
  const { sb, calls } = ledgerWorld({ held: HELD_PRIOR });
  const result = await recordAgreementAcceptance(sb, {
    profileId: 'easer-1', signedName: 'Dana Lee', agreementIp: '203.0.113.9', agreementUserAgent: 'test',
  });
  assert.deepEqual(calls.map(c => `${c.table}.${c.op}`),
    ['profiles.read', 'agreement_acceptances.insert', 'agreement_acceptances.insert', 'profiles.update'],
    'history before the profile is overwritten');
  const kept = calls[1].row;
  assert.equal(kept.version, CONTRACTOR_AGREEMENT_PRIOR_VERSION, 'the 2026-10-18 acceptance outlives the re-signature');
  assert.equal(kept.source, 'backfill', 'rebuilt from the profile columns, and marked so');
  assert.equal(kept.accepted_at, HELD_PRIOR.contractor_agreement_signed_at);
  assert.equal(kept.ip, HELD_PRIOR.contractor_agreement_ip);
  const ledger = calls[2].row;
  assert.equal(ledger.version, CONTRACTOR_AGREEMENT_VERSION);
  assert.equal(ledger.content_hash, CONTRACTOR_AGREEMENT_CONTENT_HASH);
  assert.equal(ledger.signed_name, 'Dana Lee');
  assert.equal(ledger.ip, '203.0.113.9');
  assert.equal(ledger.source, 'live');
  assert.equal(calls[3].updates.contractor_agreement_version, CONTRACTOR_AGREEMENT_VERSION);
  assert.equal(result.agreementVersion, CONTRACTOR_AGREEMENT_VERSION);

  const again = ledgerWorld({ held: { ...HELD_PRIOR, contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION } });
  await recordAgreementAcceptance(again.sb, { profileId: 'easer-1', signedName: 'Dana Lee' });
  assert.equal(again.calls.filter(c => c.op === 'insert').length, 1, 'signing the current version again keeps nothing extra');
  const first = ledgerWorld({ held: { contractor_agreement_version: null, contractor_agreement_signed_at: null } });
  await recordAgreementAcceptance(first.sb, { profileId: 'easer-1', signedName: 'Dana Lee' });
  assert.equal(first.calls.filter(c => c.op === 'insert').length, 1, 'a first signature has nothing earlier to keep');
});

await check('a failed read or ledger write leaves the profile untouched; a missing table or a repeat does not block signing', async () => {
  const unreadable = ledgerWorld({ readError: { message: 'timeout' } });
  await assert.rejects(recordAgreementAcceptance(unreadable.sb, { profileId: 'easer-1', signedName: 'Dana Lee' }));
  assert.ok(!unreadable.calls.some(c => c.op === 'update' || c.op === 'insert'), 'nothing is overwritten unseen');

  const broken = ledgerWorld({ held: HELD_PRIOR, ledgerError: row => (row.source === 'live' ? { code: 'XX000', message: 'disk full' } : null) });
  await assert.rejects(recordAgreementAcceptance(broken.sb, { profileId: 'easer-1', signedName: 'Dana Lee' }));
  assert.ok(!broken.calls.some(c => c.op === 'update'), 'no acceptance claimed without its record');

  const before090 = ledgerWorld({ held: HELD_PRIOR, ledgerError: { code: '42P01', message: 'relation "public.agreement_acceptances" does not exist' } });
  await recordAgreementAcceptance(before090.sb, { profileId: 'easer-1', signedName: 'Dana Lee' });
  assert.ok(before090.calls.some(c => c.op === 'update'), 'before migration 090 signing still works');

  const repeat = ledgerWorld({ held: HELD_PRIOR, ledgerError: { code: '23505', message: 'duplicate key value violates unique constraint "agreement_acceptances_once"' } });
  await recordAgreementAcceptance(repeat.sb, { profileId: 'easer-1', signedName: 'Dana Lee' });
  assert.ok(repeat.calls.some(c => c.op === 'update'), 'signing the same version again is idempotent');
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'migrations') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(js|mjs|html)$/.test(name)) out.push(full);
  }
  return out;
}

await check('every reader asks the one rule: nothing else compares the agreement version', () => {
  const rootPath = new URL('.', ROOT).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const files = [
    ...walk(join(rootPath, 'api')),
    ...walk(join(rootPath, 'assembler')),
    ...walk(join(rootPath, 'owner')),
    ...walk(join(rootPath, 'assets', 'js')),
  ];
  const COMPARE = [
    /contractor_agreement_version\s*(?:===|!==|==|!=)/,
    /(?:===|!==|==|!=)\s*[\w?.]*contractor_agreement_version/,
    /\bCONTRACTOR_AGREEMENT_VERSION\s*(?:===|!==|==|!=)/,
    /(?:===|!==|==|!=)\s*CONTRACTOR_AGREEMENT_VERSION\b/,
    /\b(?:agreementVersion|contractorAgreementVersion)\s*(?:===|!==|==|!=)/,
  ];
  const offenders = [];
  const readers = [];
  for (const file of files) {
    const rel = file.slice(rootPath.length).replace(/\\/g, '/').replace(/^\//, '');
    if (rel === 'api/_agreement-standing.js') continue;
    const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const re of COMPARE) if (re.test(code)) offenders.push(`${rel} (${re})`);
    if (rel.startsWith('api/') && /contractor_agreement_version/.test(code)) readers.push(rel);
  }
  assert.deepEqual(offenders, [], `compare through contractorAgreementStanding (api/_agreement-standing.js):\n  ${offenders.join('\n  ')}`);

  // A file that reads the column decides through the rule, directly or through
  // readiness/access; the rest only write or show it.
  const WRITES_OR_SHOWS = new Set([
    'api/assembler/apply.js',          // shows the version an application was signed under
    'api/_easer-readiness-select.js',  // the column list getEaserReadiness reads
  ]);
  const undecided = readers.filter(rel => !WRITES_OR_SHOWS.has(rel)
    && !/_agreement-standing\.js|_easer-readiness\.js|_easer-access\.js/.test(read(rel).replace(/^\s*\/\/.*$/gm, '')));
  assert.deepEqual(undecided, [], `these read contractor_agreement_version without the rule: ${undecided.join(', ')}`);
  for (const rel of ['api/_easer-readiness.js', 'api/_easer-access.js', 'api/_easer-inactivity.js', 'api/assembler/verification-link.js', 'api/owner/resend-easer-onboarding.js', 'api/_agreement-versions.js', 'api/assembler/update.js']) {
    assert.match(read(rel), /contractorAgreementStanding|agreementInStanding/, `${rel} decides through the rule`);
  }
});

// The window is per Easer, from their email. A reader that asks about it
// without the email date would keep the prior version counting after the
// window ended while another reader called it outdated: two answers for one
// Easer. So every such call carries the date.
function callSites(source, name) {
  const out = [];
  const re = new RegExp(`\\b${name}\\(`, 'g');
  let m;
  while ((m = re.exec(source))) {
    if (/function\s+$/.test(source.slice(Math.max(0, m.index - 20), m.index))) continue; // the definition
    let depth = 0;
    let i = m.index + name.length;
    for (; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') { depth -= 1; if (depth === 0) break; }
    }
    out.push({ args: source.slice(m.index + name.length + 1, i), after: source.slice(i + 1, i + 12) });
  }
  return out;
}

await check('every reader that asks about the window passes the email date; the rest read only "current"', () => {
  const rootPath = new URL('.', ROOT).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const files = walk(join(rootPath, 'api')).filter(f => /\.js$/.test(f));
  const problems = [];
  const NOTICE = /noticeSentAt|agreementNotice\b|agreementNoticeSentAt/;
  for (const file of files) {
    const rel = file.slice(rootPath.length).replace(/\\/g, '/').replace(/^\//, '');
    if (rel === 'api/_agreement-standing.js') continue;
    const code = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const site of callSites(code, 'contractorAgreementStanding')) {
      if (!/^\.current\b/.test(site.after) && !NOTICE.test(site.args)) problems.push(`${rel}: contractorAgreementStanding(${site.args.trim()}) asks about the window without the email date`);
    }
    for (const name of ['isActiveApprovedEaserProfile', 'hasEaserAgreementInStanding', 'inactivityReasons']) {
      for (const site of callSites(code, name)) {
        if (!NOTICE.test(site.args)) problems.push(`${rel}: ${name}(${site.args.trim().slice(0, 60)}) has no email date`);
      }
    }
  }
  // The places that show or use the window from getEaserReadiness.
  for (const rel of ['api/owner/easer-readiness.js', 'api/assembler/readiness.js', 'api/assembler/update.js', 'api/assembler/list.js']) {
    const sites = callSites(read(rel), 'getEaserReadiness');
    assert.ok(sites.length > 0, `${rel} calls getEaserReadiness`);
    for (const site of sites) if (!/agreementNoticeSentAt/.test(site.args)) problems.push(`${rel}: getEaserReadiness without agreementNoticeSentAt`);
  }
  assert.deepEqual(problems, []);
  // Only those two pages show the window, each from an endpoint above.
  const html = [...walk(join(rootPath, 'owner')), ...walk(join(rootPath, 'assembler'))]
    .filter(f => /\.html$/.test(f) && /agreementStanding|agreementUpdateDueDate|agreementNoticeSentAt/.test(readFileSync(f, 'utf8')))
    .map(f => f.slice(rootPath.length).replace(/\\/g, '/').replace(/^\//, ''))
    .sort();
  assert.deepEqual(html, ['assembler/index.html', 'owner/index.html']);
  assert.match(read('owner/index.html'), /fetch\('\/api\/owner\/easer-readiness\?assemblerId='/);
  assert.match(read('assembler/index.html'), /'\/api\/assembler\/readiness'/);
});

await check('every reader gives one answer for one Easer: emailed 31 days ago, all say the update is due; never emailed, all keep standing', async () => {
  const now = Date.parse(SENT) + 31 * DAY;
  const history = { acceptedJobs: 3, lastAcceptedAt: new Date(now - DAY).toISOString() };
  for (const [noticeSentAt, inStanding] of [[SENT, false], [null, true]]) {
    const readiness = await getEaserReadiness(readyOnPrior, { connectRequired: false, now, agreementNoticeSentAt: noticeSentAt });
    const answers = {
      readiness: readiness.agreementInStanding,
      access: hasEaserAgreementInStanding(readyOnPrior, { now, noticeSentAt }),
      membership: isActiveApprovedEaserProfile(readyOnPrior, { now, noticeSentAt }),
      inactivity: !inactivityReasons(readyOnPrior, history, { nowMs: now, agreementNoticeSentAt: noticeSentAt }).some(r => r.key === 'agreement'),
      rule: contractorAgreementStanding(readyOnPrior, { now, noticeSentAt }).inStanding,
    };
    assert.deepEqual(answers, { readiness: inStanding, access: inStanding, membership: inStanding, inactivity: inStanding, rule: inStanding }, `notice ${noticeSentAt}`);
    assert.equal(readiness.isReady, true, 'and job offers never depend on it');
    assert.equal(isJobOfferEaserProfile(readyOnPrior), true);
  }
});

await check('the agreement says what the tip flow does and forbids review manipulation', () => {
  const agreement = read('assembler/contractor-agreement.html');
  const text = agreement.replace(/<[^>]+>/g, ' ').replace(/&rsquo;/g, '’').replace(/\s+/g, ' ');
  const tipsAt = text.indexOf('3.13 Tips.');
  const tips = text.slice(tipsAt, text.indexOf('3.14 Optional Instant Payout.', tipsAt));
  assert.ok(tipsAt > 0 && tips.length > 100, '3.13 Tips is in the agreement');
  for (const phrase of [
    'The Company charges the tip to the customer and passes the full amount',
    'the Company takes no fee from a tip and pays the card processing fee on it',
    'divided among them in proportion to each Contractor’s Contractor Earnings for that job',
    'never paid to another Contractor',
    'reversing each Contractor’s share in the same proportion, never more than that Contractor received',
    'Tips are the Contractor’s income',
    'responsible for any tax on them',
    'reports tips to tax authorities where the law requires',
  ]) assert.ok(tips.includes(phrase), `3.13 says: ${phrase}`);
  assert.doesNotMatch(tips, /connected payout account/, 'the old direct-charge wording is gone');
  assert.doesNotMatch(tips, /1099|Form /, 'which form carries tips waits for the CPA');

  const integrity = text.slice(text.indexOf('7.4 Review Integrity'), text.indexOf('7.5 Property Damage'));
  assert.ok(integrity.length > 50, '7.4 Review Integrity sits between Performance Metrics (7.3) and Property Damage (7.5)');
  for (const phrase of [
    'anything else of value in exchange for a review or rating',
    'Ask only satisfied customers to leave a review',
    'Ask a customer to change or remove a review',
    'Write, post, or arrange reviews of the Contractor’s own work or of the Company',
    'retaliate against a customer for an honest negative review',
    'may ask any customer to leave a review through the Company’s own review request',
    'suspension or termination',
  ]) assert.ok(integrity.includes(phrase), `7.4 says: ${phrase}`);
  assert.ok(text.indexOf('7.3 Performance Metrics') < text.indexOf('7.4 Review Integrity'));
  assert.match(agreement, /Last updated: December 20, 2026\./);
});

await check('instant payout is a numbered payment term (3.14) at the Company fee, and the signature checklist holds only acknowledgements', () => {
  const agreement = read('assembler/contractor-agreement.html');
  const text = agreement.replace(/<[^>]+>/g, ' ').replace(/&rsquo;/g, '’').replace(/\s+/g, ' ');
  const instantAt = text.indexOf('3.14 Optional Instant Payout.');
  const section4At = text.indexOf('Section 4 Taxes and Withholding');
  assert.ok(instantAt > text.indexOf('3.13 Tips.') && instantAt < section4At, '3.14 follows 3.13 inside Section 3');
  const instant = text.slice(instantAt, section4At);
  for (const phrase of [
    'When the Company’s payment processor makes instant payout available for the Contractor’s payout account and the debit card or bank account on file',
    'instead of on the schedule in Section 3.7',
    'Instant payout is optional, is made only at the Contractor’s request, and is never required.',
    'the Company charges a fee of one and one-half percent (1.5%) of the balance the Contractor chooses to pay out instantly, measured before the fee is deducted, with a minimum fee of one dollar ($1.00)',
    'The fee is deducted from that balance before it is paid out and is retained by the Company',
    'and may waive or reduce that fee',
    'Before the Contractor confirms an instant payout, the fee and the amount the Contractor will receive are shown.',
    'If an instant payout fails, the fee is refunded.',
    'the Company does not guarantee an arrival time',
    'Payouts on the schedule in Section 3.7 remain available at no cost.',
    'Section 3.3 applies to any change to this fee.',
  ]) assert.ok(instant.includes(phrase), `3.14 says: ${phrase}`);
  // In Stripe's API a payout's amount is what reaches the bank, after the fee;
  // a fee stated on "the payout amount" would read as a share of the smaller
  // number. The base is the balance before the fee.
  assert.doesNotMatch(instant, /of the payout amount/, '3.14 never states the fee on the payout amount');
  assert.doesNotMatch(text, /receives no part of this charge|adds no fee or margin|The payment processor charges a fee/, 'the processor-fee wording is gone');
  assert.equal((text.match(/Optional Instant Payout/g) || []).length, 1, 'the instant payout terms appear once');

  const checklist = agreement.match(/<ul class="sig-checklist">([\s\S]*?)<\/ul>/)?.[1] || '';
  const items = checklist.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) || [];
  assert.ok(items.length >= 7, 'the checklist is read');
  for (const item of items) {
    assert.match(item, /^<li><span class="sig-check">&#10003;<\/span> I /, `only acknowledgements in the checklist: ${item.slice(0, 80)}`);
  }
  assert.doesNotMatch(checklist, /clause|Instant/i, 'no clause inside the signature checklist');
});

await check('migration 143 publishes exactly this file, with the hash the code records', () => {
  const agreement = read('assembler/contractor-agreement.html');
  const fileHash = createHash('sha256').update(agreement, 'utf8').digest('hex');
  assert.equal(CONTRACTOR_AGREEMENT_CONTENT_HASH, fileHash, 'CONTRACTOR_AGREEMENT_CONTENT_HASH is the SHA-256 of the agreement file');
  const migration = read('api/migrations/143_tips_platform_charges_2026_12_20.sql');
  assert.match(migration, /\('easer_agreement', '2026-12-20', 'published', TRUE,/);
  const embedded = migration.match(/\$agreement_2026_12_20\$([\s\S]*?)\$agreement_2026_12_20\$/)?.[1];
  assert.equal(embedded, agreement, 'the published content is the file');
  assert.ok(migration.includes(`'${fileHash}',`), 'the published hash is the file hash');
  assert.match(migration, /SET status = 'superseded'[\s\S]*?AND version <> '2026-12-20'/, 'the prior version is superseded, not deleted');
  assert.doesNotMatch(migration, /contractor_agreement_version\s*(?:IS\s+DISTINCT\s+FROM|=|<>|!=)/i, 'no database guard learns the version (migrations 115, 123)');
  const backfillAt = migration.indexOf('INSERT INTO public.agreement_acceptances');
  assert.ok(backfillAt > 0 && backfillAt < migration.indexOf("'easer_agreement', '2026-12-20'"), 'every signature on file is kept in the ledger before the new version is published');
  assert.match(migration.slice(backfillAt, backfillAt + 900), /'backfill'[\s\S]*ON CONFLICT \(profile_id, document, version\) DO NOTHING/);
  assert.ok(migration.indexOf("'easer_agreement', '2026-12-20'") < migration.indexOf('COMMIT;'), 'published inside the transaction');
});

await check('nothing is sent on deploy; the only notice is the owner button', () => {
  const standingSource = read('api/_agreement-standing.js').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(standingSource, /^import /m, 'the rule is a leaf: it can send nothing');
  for (const rel of ['api/_easer-readiness.js', 'api/_easer-access.js', 'api/_agreement-versions.js', 'api/_assembler-onboarding.js']) {
    assert.doesNotMatch(read(rel), /agreement_update_notice/, `${rel} sends no agreement notice`);
  }
  const cronDir = new URL('api/cron/', ROOT);
  for (const name of readdirSync(cronDir)) {
    if (!name.endsWith('.js')) continue;
    assert.doesNotMatch(read(`api/cron/${name}`), /agreement_update|contractor_agreement_version|CONTRACTOR_AGREEMENT|agreementCurrent|agreementInStanding|AgreementStanding/, `cron ${name} never messages about the agreement version`);
  }
  const update = read('api/assembler/update.js');
  const handlerStart = update.indexOf('export default async function handler');
  const verifyAt = update.indexOf('if (!verifyOwner(req))', handlerStart);
  assert.ok(verifyAt > handlerStart, 'owner only');
  const call = update.indexOf("if (action === 'agreement_update_notice')", handlerStart);
  assert.ok(call > verifyAt, 'the action runs only after the owner check');
  assert.match(update.slice(call, call + 300), /agreementUpdateNoticeAction\(sb,/);
  const owner = read('owner/index.html');
  assert.match(owner, /action: 'agreement_update_notice'/);
  assert.match(owner, /confirm\('Email this Easer the updated contractor agreement\?/);
  assert.match(owner, /r\.contractorAgreementAccepted && !r\.agreementNoticeSentAt/, 'once emailed, the panel shows when and the button is gone');
  assert.match(read('api/assembler/notifications.js'), /easer_agreement_update_notice: notice\('Updated contractor agreement'/);
});

await check('the notice states what changed and the one thing to do', () => {
  const windowHtml = buildAgreementUpdateNoticeHtml(contractorAgreementStanding(readyOnPrior, { now: SENT, noticeSentAt: SENT }));
  const text = windowHtml.replace(/<[^>]+>/g, ' ').replace(/&rsquo;/g, '’').replace(/\s+/g, ' ');
  assert.match(text, /dated December 20, 2026/);
  assert.match(text, /3\.13 Tips\./);
  assert.match(text, /3\.14 Optional Instant Payout\. If you choose an instant payout, we charge 1\.5% of the amount you pay out \(at least \$1\.00\), and the fee comes out of that amount\. Standard payouts stay free\./);
  assert.match(text, /three sections changed/);
  assert.match(text, /7\.4 Review Integrity\./);
  assert.match(text, /Please review and sign the updated agreement by January 21, 2027\./);
  assert.match(text, /You will keep receiving job offers in the meantime\./);
  assert.doesNotMatch(text, /because|so that|in order to/i, 'the fact and the action, never the why');
  const afterHtml = buildAgreementUpdateNoticeHtml(contractorAgreementStanding(readyOnPrior, { now: AFTER, noticeSentAt: SENT }));
  assert.doesNotMatch(afterHtml, /by January/, 'no date once it has passed');
});

// Review findings AGR-WINDOW-NOT-TIED-TO-NOTICE and AGR-NOTICE-RESENDS-AFTER-30-MIN,
// driven through the real action: the email's date is 30 days from when it is
// sent, whenever the owner presses, and a press an hour or a week later sends
// nothing.
function noticeWorld() {
  const tables = { activity_logs: [] };
  const faults = { activityWrite: false };
  const sb = {
    from(table) {
      const st = { filters: [], order: null };
      const rows = () => (tables[table] || []).filter(r => st.filters.every(([op, col, val]) => (op === 'eq' ? r[col] === val : op === 'in' ? val.includes(r[col]) : true)));
      const chain = {
        select() { return chain; },
        eq(col, val) { st.filters.push(['eq', col, val]); return chain; },
        in(col, val) { st.filters.push(['in', col, val]); return chain; },
        order() { return chain; },
        async insert(row) {
          if (faults.activityWrite && table === 'activity_logs') return { error: { message: 'statement timeout' } };
          (tables[table] ||= []).push({ ...row, created_at: new Date(clock.now).toISOString() });
          return { error: null };
        },
        then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); },
      };
      return chain;
    },
  };
  // The send log, as migration 096 keeps it: a notificationKey is durable; a
  // send without one is only suppressed inside its dedupe window.
  const sends = [];
  const emails = [];
  const clock = { now: Date.parse(SENT) };
  const sendEmail = async ({ to, subject, html, meta }) => {
    const prepared = await prepareNotification({
      from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }), maybeSingle: async () => ({ data: null, error: null }) }) }) }),
      rpc: async (_name, a) => {
        const prior = sends.find(r => r.key === a.p_key)
          || (a.p_dedupe_minutes > 0 ? sends.find(r => r.fp === a.p_fingerprint && r.at >= clock.now - a.p_dedupe_minutes * 60000) : null);
        if (prior) return { data: { action: 'already_sent', sentAt: new Date(prior.at).toISOString() }, error: null };
        sends.push({ key: a.p_key, fp: a.p_fingerprint, at: clock.now });
        return { data: { action: 'send', id: sends.length, token: 't', attempt: 1, payload: a.p_payload }, error: null };
      },
    }, { channel: 'email', recipient: to, subject, meta: { ...meta, dedupeWindowMin: 30 }, payload: { html }, now: new Date(clock.now) });
    if (!prepared.claim) return prepared;
    emails.push({ to, subject, html, meta, at: clock.now });
    return { ok: true, providerAccepted: true };
  };
  const easer = { ...readyOnPrior, email: 'dana@example.test', full_name: 'Dana Lee' };
  const press = () => agreementUpdateNoticeAction(sb, { profile: easer, rawProfile: easer, assemblerId: easer.id }, {
    sendEmail, logActivity, now: () => new Date(clock.now),
  });
  return { sb, tables, faults, sends, emails, clock, press, easer };
}

await check('the notice email gives 30 days from when it is sent, whenever the owner presses', async () => {
  for (const pressedAt of ['2026-12-22T16:00:00Z', '2027-01-10T16:00:00Z', '2027-03-09T03:30:00Z']) {
    const w = noticeWorld();
    w.clock.now = Date.parse(pressedAt);
    const out = await w.press();
    assert.equal(out.status, 200);
    const expected = agreementUpdateWindow(new Date(w.clock.now).toISOString());
    assert.equal(out.body.dueDate, expected.dueDate);
    const text = w.emails[0].html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(text.includes(`Please review and sign the updated agreement by ${expected.dueDate}.`), `the email states ${expected.dueDate}`);
    assert.ok((Date.parse(expected.windowEndsAt) - w.clock.now) / DAY >= 30, 'never less than 30 days after the email');
    // What the email said is what the rule holds the Easer to.
    const notices = await loadAgreementUpdateNotices(w.sb, [w.easer.id]);
    const held = contractorAgreementStanding(w.easer, { now: Date.parse(expected.windowEndsAt) - 1, noticeSentAt: notices.get(w.easer.id) });
    assert.equal(held.inStanding, true, 'the last minute of the stated day still counts');
    assert.equal(held.dueDate, expected.dueDate);
    assert.equal(contractorAgreementStanding(w.easer, { now: Date.parse(expected.windowEndsAt), noticeSentAt: notices.get(w.easer.id) }).inStanding, false);
    const row = w.tables.activity_logs[0];
    assert.equal(row.event_type, AGREEMENT_UPDATE_NOTICE_EVENT);
    assert.equal(row.actor_id, w.easer.id);
    assert.equal(row.metadata.requiredVersion, CONTRACTOR_AGREEMENT_VERSION);
  }
});

await check('pressed again an hour or a week later, the Easer gets no second email', async () => {
  const w = noticeWorld();
  const first = await w.press();
  assert.equal(first.status, 200);
  assert.equal(w.emails.length, 1);
  for (const later of [10 * 60000, 2 * 3600000, 7 * DAY]) {
    w.clock.now = Date.parse(SENT) + later;
    const again = await w.press();
    assert.equal(w.emails.length, 1, `${later / 60000} minutes later: no second email`);
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadySent, true, `${later / 60000} minutes later: already sent`);
    assert.equal(again.body.sentAt, SENT, 'with the date it went out');
    assert.equal(again.body.dueDate, 'January 21, 2027');
  }
  assert.equal(w.emails.length, 1, 'one email, however often the button is pressed');
  assert.equal(w.emails[0].meta.notificationKey, `agreement-update-notice:${w.easer.id}:${CONTRACTOR_AGREEMENT_VERSION}`, 'one durable send key per Easer per version');

  // The send went out but its record was not saved: the next press saves it,
  // dated when the email went out, and sends nothing.
  const lost = noticeWorld();
  lost.faults.activityWrite = true;
  const sent = await lost.press();
  assert.equal(sent.status, 200);
  assert.match(sent.body.warning, /send date was not saved/);
  assert.equal((await loadAgreementUpdateNotices(lost.sb, [lost.easer.id])).size, 0);
  lost.faults.activityWrite = false;
  lost.clock.now = Date.parse(SENT) + 3 * DAY;
  const retry = await lost.press();
  assert.equal(retry.status, 200);
  assert.equal(retry.body.alreadySent, true, 'the durable send key answers');
  assert.equal(retry.body.sentAt, SENT, 'recorded with the time the email actually went out');
  assert.equal(lost.emails.length, 1, 'still one email');
  assert.equal((await loadAgreementUpdateNotices(lost.sb, [lost.easer.id])).get(lost.easer.id), SENT, 'the 30 days run from the real send');
});

if (failed) {
  console.error(`\n${failed} agreement update check(s) failed`);
  process.exit(1);
}
console.log('PASS agreement update window: one rule, prior version counts until 30 days after the email, offers and price requests never gated, ledger first, published file and hash match, one email per Easer, none on deploy');

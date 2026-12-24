#!/usr/bin/env node
// A held ID check is checked again once the account name is corrected
// (owner, 2026-12-23).
//
// Brian F.'s ID passed Stripe twice and was held both times: the account carried
// his two first names, the ID his two first names and two last names. He replied
// with his legal name, his account name was corrected, and nothing ran the rule again;
// the only way out was Mark ID Verified, which skipped the rule, left no record
// and said nothing. The owner alert said the reason "could not be read" when it
// could, and the name already matched. The 18+ rule never ran on Stripe checks:
// Stripe returns the date of birth only to a restricted key.
//
// This holds the fix shut:
//   1. one re-check (api/_identity-recheck.js) runs the webhook's rule on
//      Stripe's result with today's name and records a pass through the
//      webhook's success path; idempotent;
//   2. the owner's Use the name on the ID sets the legal name read off the ID
//      (shown first, confirmed, recorded) and runs that re-check;
//   3. the daily follow-up re-checks every held profile and clears only those
//      that now pass, and a cleared profile gets no more reminders;
//   4. the owner alert says the name now matches and names the action;
//   5. Mark ID Verified is recorded as an owner override and the record says so;
//   6. the date of birth is read with STRIPE_IDENTITY_RESTRICTED_KEY when set
//      and the 18+ rule runs on it, before the name rule, and an under-18 read
//      is kept on the hold's record by every path; without it nobody is
//      blocked and the owner's record says only what is true: Stripe does not
//      verify anyone under the age of majority, and our 18+ rule did not see
//      the date of birth (never Easer copy);
//   7. a pass after a hold says so on the owner's record, with the account
//      name it was held under.
import assert from 'node:assert/strict';
// No email provider here: every send answers { ok: false } without a network call.
delete process.env.RESEND_API_KEY;
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  evaluateStripeIdentity,
  IDENTITY_AGE_NOT_CONFIRMED,
  IDENTITY_AGE_STRIPE_NOTE,
  IDENTITY_OVERRIDE_SKIPS,
  IDENTITY_AGE_READ,
  IDENTITY_EVENT,
  IDENTITY_NAME_NOW_MATCHES,
  IDENTITY_RESTRICTED_KEY_ENV,
  identityDocumentCheck,
  identityHoldPageCopy,
  identityLegalName,
  identityRecordVerdict,
  identityRestrictedStripe,
  loadIdentityRecords,
  readStripeHoldReason,
  readStripeIdentityDocument,
  recordIdentityHeldForReview,
  recordIdentityVerified,
} from '../api/_identity-outcome.js';
import { recheckHeldStripeIdentity, recordOwnerIdentityOverride, useIdNameAction } from '../api/_identity-recheck.js';
import { identityFollowupVerdict, loadHeldIdentityAlerts, loadIdentitySteps } from '../api/_identity-followup.js';
import { identityHoldOwnerWords, USE_ID_NAME_LABEL } from '../api/_identity-copy.js';
import { runIdentityFollowup } from '../api/cron/identity-followup.js';

const ROOT = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

// ── An in-memory Supabase with the operators these modules use ─────────────
function fakeSupabase(tables = {}, { fail = {} } = {}) {
  const db = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map(row => ({ ...row }))]));
  const writes = [];
  const cmp = (a, b) => String(a ?? '').localeCompare(String(b ?? ''));
  function from(table) {
    db[table] ||= [];
    const state = { op: 'select', filters: [], patch: null, rows: null, head: false, returning: false };
    const run = () => {
      if (fail[table] && fail[table](state)) return { data: null, error: { message: `${table} is down` } };
      if (state.op === 'insert') {
        const rows = [].concat(state.rows).map(row => ({ created_at: new Date().toISOString(), ...row }));
        db[table].push(...rows);
        writes.push({ table, op: 'insert', rows });
        return { data: rows, error: null };
      }
      let matched = db[table].filter(row => state.filters.every(test => test(row)));
      if (state.op === 'update') {
        for (const row of matched) Object.assign(row, state.patch);
        writes.push({ table, op: 'update', patch: state.patch, ids: matched.map(r => r.id) });
        return { data: state.returning ? matched.map(r => ({ ...r })) : null, error: null };
      }
      if (state.head) return { data: null, count: matched.length, error: null };
      return { data: matched.map(r => ({ ...r })), error: null };
    };
    const orPart = (part) => {
      const [col, op, ...rest] = part.split('.');
      const val = rest.join('.');
      if (op === 'is' && val === 'null') return row => (row[col] ?? null) === null;
      if (op === 'eq') return row => String(row[col]) === val;
      throw new Error(`fakeSupabase.or: ${part}`);
    };
    const b = {
      select(_cols, opts) { if (state.op !== 'select') state.returning = true; if (opts?.head) state.head = true; return b; },
      update(patch) { state.op = 'update'; state.patch = patch; return b; },
      insert(rows) { state.op = 'insert'; state.rows = rows; return b; },
      eq(col, val) { state.filters.push(row => row[col] === val); return b; },
      neq(col, val) { state.filters.push(row => row[col] !== val); return b; },
      in(col, vals) { state.filters.push(row => vals.includes(row[col])); return b; },
      is(col, val) { state.filters.push(row => (row[col] ?? null) === val); return b; },
      not(col, _op, val) { state.filters.push(row => (row[col] ?? null) !== val); return b; },
      gte(col, val) { state.filters.push(row => row[col] != null && cmp(row[col], val) >= 0); return b; },
      or(expr) { const tests = String(expr).split(',').map(orPart); state.filters.push(row => tests.some(t => t(row))); return b; },
      order() { return b; },
      limit() { return b; },
      maybeSingle() { const out = run(); if (out.error) return Promise.resolve(out); const rows = [].concat(out.data || []); return Promise.resolve({ data: rows[0] || null, error: null }); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  }
  return { from, db, writes };
}

// ── Stripe fakes ────────────────────────────────────────────────────────────
// Stripe returns names to the platform key and never a date of birth; only the
// restricted key gets verified_outputs.dob (measured 2026-12-23: a 403).
function fakeStripe(sessions, { calls = [] } = {}) {
  return { identity: { verificationSessions: { retrieve: async (id, opts) => {
    calls.push({ key: 'platform', id, expand: opts?.expand || [] });
    const s = sessions[id];
    if (!s) throw Object.assign(new Error('No such session'), { code: 'resource_missing' });
    if (opts?.expand?.includes('verified_outputs.dob')) {
      throw Object.assign(new Error('configure a restricted API key'), { type: 'StripePermissionError', statusCode: 403 });
    }
    const { verified_outputs: outputs, dob: _dob, ...rest } = s;
    return { id, ...rest, ...(opts?.expand?.includes('verified_outputs') ? { verified_outputs: { ...(outputs || {}) } } : {}) };
  } } } };
}
function fakeRestricted(sessions, { calls = [], fails = false } = {}) {
  return { identity: { verificationSessions: { retrieve: async (id, opts) => {
    calls.push({ key: 'restricted', id, expand: opts?.expand || [] });
    if (fails) throw Object.assign(new Error('Recent Detailed Verification Results only'), { type: 'StripePermissionError' });
    const s = sessions[id] || {};
    return { id, status: s.status, verified_outputs: opts?.expand?.includes('verified_outputs.dob') ? { dob: s.dob ?? null } : {} };
  } } } };
}

const NOW = new Date('2026-12-23T20:00:00Z');
const ADULT = { year: 1994, month: 6, day: 14 };
const MINOR = { year: 2010, month: 1, day: 1 };
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const applicant = (n, over = {}) => ({
  id: uid(n), role: 'assembler', status: 'pending', application_status: 'applied', account_closure_status: null,
  contractor_agreement_signed_at: '2026-12-02T06:58:00Z', identity_verified: false, id_verification_status: 'failed',
  identity_provider: 'stripe', persona_inquiry_id: null, stripe_identity_session_id: `vs_${n}`, stripe_verification_id: `vs_${n}`,
  full_name: 'Daniel Andres', email: `easer${n}@example.test`, phone: null, city: 'Dallas', zip: '75201',
  identity_resume_token: 'tok', identity_resume_token_expires_at: '2026-12-30T07:12:00Z', sms_consent_at: null, sms_opted_out_at: null,
  created_at: '2026-12-02T06:58:00Z', ...over,
});
// What Stripe read off an ID shaped like Brian F.'s (two first names, two last
// names), in capitals as on a license. A made-up name: no real ID data here.
const ID_NAMES = { first_name: 'DANIEL ANDRES', last_name: 'ROJAS PENA' };
const verifiedSession = (outputs = ID_NAMES, over = {}) => ({ status: 'verified', created: Math.floor(Date.parse('2026-12-23T01:28:00Z') / 1000), verified_outputs: outputs, ...over });

// ── 1. The legal name on the ID, and the shared read ───────────────────────
await check('the legal name on the ID is every first and last name, in ordinary capitalisation', () => {
  assert.equal(identityLegalName({ firstName: 'DANIEL ANDRES', lastName: 'ROJAS PENA' }), 'Daniel Andres Rojas Pena');
  assert.equal(identityLegalName({ firstName: 'maria guadalupe', lastName: 'ruiz' }), 'Maria Guadalupe Ruiz');
  assert.equal(identityLegalName({ firstName: "SHAUN", lastName: "O'NEIL" }), "Shaun O'Neil");
  assert.equal(identityLegalName({ firstName: 'DeAndre', lastName: 'McDonald' }), 'DeAndre McDonald', 'a name with its own casing is kept');
  assert.equal(identityLegalName({ firstName: '  ANA ', lastName: ' DE LA CRUZ  ' }), 'Ana De La Cruz');
  // Each part on its own: a part in capitals is fixed even when the other is mixed case.
  assert.equal(identityLegalName({ firstName: 'Brian Felipe', lastName: 'VARON MORENO' }), 'Brian Felipe Varon Moreno');
  assert.equal(identityLegalName({ firstName: 'BRIAN FELIPE', lastName: 'Varon Moreno' }), 'Brian Felipe Varon Moreno');
  assert.equal(identityLegalName({ firstName: 'BRIAN', lastName: '' }), '', 'no name when a part was not read');
  // The ID's own name always passes the webhook's name rule.
  assert.equal(identityDocumentCheck('Daniel Andres Rojas Pena', { firstName: 'DANIEL ANDRES', lastName: 'ROJAS PENA' }, NOW).ok, true);
});

await check('the shared read: names from the platform key, the date of birth only from the restricted key, never blocking', async () => {
  const sessions = { vs_1: verifiedSession(ID_NAMES, { dob: ADULT }) };
  const calls = [];
  const noKey = await readStripeIdentityDocument(fakeStripe(sessions, { calls }), 'vs_1');
  assert.deepEqual(calls.map(c => [c.key, c.expand]), [['platform', ['verified_outputs']]], 'the platform key is never asked for the date of birth');
  assert.equal(noKey.ageRead, IDENTITY_AGE_READ.NO_KEY);
  assert.equal(noKey.document.dob, null);

  calls.length = 0;
  const withKey = await readStripeIdentityDocument(fakeStripe(sessions, { calls }), 'vs_1', { restrictedStripe: fakeRestricted(sessions, { calls }) });
  assert.deepEqual(calls.map(c => [c.key, c.expand]), [['platform', ['verified_outputs']], ['restricted', ['verified_outputs.dob']]]);
  assert.equal(withKey.ageRead, IDENTITY_AGE_READ.READ);
  assert.deepEqual(withKey.document.dob, ADULT);

  const refused = await readStripeIdentityDocument(fakeStripe(sessions), 'vs_1', { restrictedStripe: fakeRestricted(sessions, { fails: true }) });
  assert.equal(refused.ageRead, IDENTITY_AGE_READ.UNREADABLE, 'a refused or expired read is "unreadable", and nothing throws');
  const evaluated = await evaluateStripeIdentity(fakeStripe(sessions), 'vs_1', 'Daniel Andres Rojas', { restrictedStripe: fakeRestricted(sessions, { fails: true }), now: NOW });
  assert.equal(evaluated.check.ok, true, 'an unreadable date of birth never blocks');
  assert.equal(evaluated.check.ageChecked, false);

  // The env var decides; no key means no restricted client at all.
  assert.equal(IDENTITY_RESTRICTED_KEY_ENV, 'STRIPE_IDENTITY_RESTRICTED_KEY');
  assert.equal(identityRestrictedStripe({}), null);
  assert.equal(identityRestrictedStripe({ STRIPE_IDENTITY_RESTRICTED_KEY: '  ' }), null);
  class FakeStripe { constructor(key, opts) { this.key = key; this.opts = opts; } }
  const client = identityRestrictedStripe({ STRIPE_IDENTITY_RESTRICTED_KEY: 'rk_test_123' }, FakeStripe);
  assert.equal(client.key, 'rk_test_123');
});

// ── 2. The re-check ─────────────────────────────────────────────────────────
await check('held, then the name corrected: the re-check verifies through the webhook\'s success path, once', async () => {
  const profile = applicant(1, { full_name: 'Daniel Andres Rojas' });
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [
    { actor_id: profile.id, event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-23T01:33:59Z', metadata: { reason: 'name_mismatch', sessionId: 'vs_1' } },
  ] });
  const stripe = fakeStripe({ vs_1: verifiedSession() });
  const seen = [];
  const spy = async (client, args) => { seen.push(args); return recordIdentityVerified(client, args); };
  const result = await recheckHeldStripeIdentity(sb, { profile, stripe, via: 'daily_recheck', now: NOW }, { recordVerified: spy });
  assert.equal(result.outcome, 'verified');
  assert.equal(result.ageConfirmed, false);
  // The webhook's success path: the same function, keyed so each email goes once.
  assert.equal(seen.length, 1);
  assert.equal(seen[0].notificationKey, 'identity-verified:vs_1');
  assert.equal(seen[0].onlyIfUnverified, true);
  assert.deepEqual(seen[0].referenceUpdates, { stripe_identity_session_id: 'vs_1' });
  assert.deepEqual(seen[0].audit, { provider: 'stripe', via: 'daily_recheck', sessionId: 'vs_1', ageConfirmed: false, ageRead: IDENTITY_AGE_READ.NO_KEY, heldReason: 'name_mismatch', heldAccountName: null });
  const row = sb.db.profiles[0];
  assert.equal(row.identity_verified, true);
  assert.equal(row.id_verification_status, 'verified');
  assert.ok(row.identity_verified_at, 'identity_verified_at is stamped');
  assert.equal(row.identity_resume_token, null, 'the resume link is cleared, as on a webhook pass');
  assert.equal(row.full_name, 'Daniel Andres Rojas', 'the re-check never changes the name');
  const verifiedRow = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.VERIFIED);
  assert.equal(verifiedRow.actor_id, profile.id);
  assert.equal(verifiedRow.metadata.ageConfirmed, false);
  // A Stripe pass is never called an unconfirmed age: Stripe does not verify
  // anyone under the age of majority; only our own 18+ rule saw no date of birth.
  assert.match(verifiedRow.description, /ID verified by the ID check on a re-check\. Stripe does not verify anyone under the age of majority\. The date of birth was not read for our 18\+ rule\.$/);
  assert.doesNotMatch(verifiedRow.description, /Age not confirmed/);
  assert.equal(verifiedRow.metadata.accountName, 'Daniel Andres Rojas', 'the name it passed with is on the record');

  // Again: already verified, nothing read, nothing written, nothing sent.
  const writesBefore = sb.writes.length;
  const again = await recheckHeldStripeIdentity(sb, { profile: { ...sb.db.profiles[0] }, stripe: { identity: { verificationSessions: { retrieve: async () => { throw new Error('must not be read'); } } } } }, { recordVerified: spy });
  assert.equal(again.outcome, 'already_verified');
  assert.equal(sb.writes.length, writesBefore);
  assert.equal(seen.length, 1);

  // Two at once (the cron and the owner): the conditional write verifies once.
  const racing = await recordIdentityVerified(sb, { userId: profile.id, profile, onlyIfUnverified: true, audit: {} });
  assert.deepEqual(racing, { recorded: false, applicantEmail: null }, 'a second writer finds it verified and sends nothing');
});

await check('still mismatching: it stays held, nothing is written; not a held check: no-op', async () => {
  const profile = applicant(2, { full_name: 'Daniel Andres' });
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [] });
  const stripe = fakeStripe({ vs_2: verifiedSession() });
  const held = await recheckHeldStripeIdentity(sb, { profile, stripe, now: NOW });
  assert.deepEqual(held, { outcome: 'still_held', sessionId: 'vs_2', reason: 'name_mismatch' });
  assert.equal(sb.writes.length, 0);
  assert.equal(sb.db.profiles[0].identity_verified, false);

  const quit = fakeStripe({ vs_2: { status: 'requires_input', last_error: { code: 'abandoned' } } });
  assert.equal((await recheckHeldStripeIdentity(sb, { profile: { ...profile, full_name: 'Daniel Andres Rojas' }, stripe: quit, now: NOW })).outcome, 'not_held', 'a session that is not verified is not re-checked into a pass');
  assert.equal((await recheckHeldStripeIdentity(sb, { profile: { ...profile, id_verification_status: 'pending' }, stripe })).outcome, 'not_held');
  assert.equal((await recheckHeldStripeIdentity(sb, { profile: { ...profile, application_status: 'rejected' }, stripe })).outcome, 'not_open');
  assert.equal((await recheckHeldStripeIdentity(sb, { profile: { ...profile, identity_provider: 'persona', persona_inquiry_id: 'inq_1' }, stripe })).outcome, 'not_stripe');
  assert.equal((await recheckHeldStripeIdentity(sb, { profile, stripe: null })).outcome, 'unreadable');
  const down = await recheckHeldStripeIdentity(sb, { profile, stripe: { identity: { verificationSessions: { retrieve: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); } } } } });
  assert.equal(down.outcome, 'unreadable', 'a Stripe read that failed changes nothing');
  assert.equal(sb.writes.length, 0);
});

await check('age: 18+ enforced when the restricted key reads the date of birth; an ID held as under 18 never clears', async () => {
  const sessions = {
    vs_3: verifiedSession(ID_NAMES, { dob: ADULT }),
    vs_4: verifiedSession({ first_name: 'KIM', last_name: 'YOUNG' }, { dob: MINOR }),
    vs_5: verifiedSession({ first_name: 'LEE', last_name: 'STONE' }),
  };
  const stripe = fakeStripe(sessions);
  const restrictedStripe = fakeRestricted(sessions);

  const adult = applicant(3, { full_name: 'Daniel Andres Rojas' });
  const sbAdult = fakeSupabase({ profiles: [adult], activity_logs: [] });
  const ok = await recheckHeldStripeIdentity(sbAdult, { profile: adult, stripe, restrictedStripe, now: NOW });
  assert.equal(ok.outcome, 'verified');
  assert.equal(ok.ageConfirmed, true);
  assert.equal(sbAdult.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.VERIFIED).metadata.ageConfirmed, true);
  assert.match(sbAdult.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.VERIFIED).description, /Date of birth read: 18 or older\./);

  // The name now matches, the date of birth says 16: held, and the age is put on record.
  const minor = applicant(4, { full_name: 'Kim Young' });
  const sbMinor = fakeSupabase({ profiles: [minor], activity_logs: [] });
  const young = await recheckHeldStripeIdentity(sbMinor, { profile: minor, stripe, restrictedStripe, now: NOW });
  assert.deepEqual(young, { outcome: 'still_held', sessionId: 'vs_4', reason: 'under_minimum_age' });
  assert.equal(sbMinor.db.profiles[0].identity_verified, false);
  const ageRow = sbMinor.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.HELD);
  assert.equal(ageRow.metadata.reason, 'under_minimum_age');
  assert.doesNotMatch(JSON.stringify(sbMinor.db.activity_logs), /2010/, 'the date of birth itself is never stored');

  // Two days later Stripe no longer returns the date of birth: the record still holds it.
  const later = await recheckHeldStripeIdentity(sbMinor, { profile: minor, stripe, restrictedStripe: fakeRestricted(sessions, { fails: true }), now: NOW });
  assert.equal(later.outcome, 'still_held');
  assert.equal(later.reason, 'under_minimum_age');
  assert.equal(sbMinor.db.profiles[0].identity_verified, false);

  // The hold's record could not be read: nothing clears on a guess.
  const sbDown = fakeSupabase({ profiles: [applicant(5, { full_name: 'Lee Stone' })], activity_logs: [] }, { fail: { activity_logs: s => s.op === 'select' } });
  const unread = await recheckHeldStripeIdentity(sbDown, { profile: sbDown.db.profiles[0], stripe, now: NOW });
  assert.equal(unread.outcome, 'unreadable');
  assert.equal(sbDown.db.profiles[0].identity_verified, false);
});

await check('age before name: an under-18 read with a mismatching name is kept on record, so a corrected name never clears it', async () => {
  const sessions = { vs_40: verifiedSession({ first_name: 'KIM ANN', last_name: 'YOUNG' }, { dob: MINOR }) };
  const stripe = fakeStripe(sessions);
  const withKey = fakeRestricted(sessions);
  const expired = fakeRestricted(sessions, { fails: true }); // 48 hours later: no date of birth
  const profile = applicant(40, { full_name: 'Kim Ann', stripe_identity_session_id: 'vs_40', stripe_verification_id: 'vs_40' });

  // The webhook with the key: the age decides, whatever the name.
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [] });
  const { check: hookCheck } = await evaluateStripeIdentity(stripe, 'vs_40', profile.full_name, { restrictedStripe: withKey, now: NOW });
  assert.equal(hookCheck.reason, 'under_minimum_age', 'a name mismatch never hides an age under 18');
  await recordIdentityHeldForReview(sb, { userId: profile.id, profile, reason: hookCheck.reason, documentName: hookCheck.documentName, audit: { provider: 'stripe', sessionId: 'vs_40' } });
  const held = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.HELD);
  assert.deepEqual(held.metadata, { easerId: profile.id, reason: 'under_minimum_age', provider: 'stripe', sessionId: 'vs_40', accountName: 'Kim Ann' });

  // Two days on, the name corrected: the record holds it, by the re-check and by the owner's button.
  const corrected = { ...sb.db.profiles[0], full_name: 'Kim Ann Young' };
  const later = await recheckHeldStripeIdentity(sb, { profile: corrected, stripe, restrictedStripe: expired, now: NOW });
  assert.deepEqual([later.outcome, later.reason], ['still_held', 'under_minimum_age']);
  const button = await useIdNameAction(sb, { rawProfile: corrected, assemblerId: profile.id, expectedName: 'Kim Ann Young' }, { stripe, restrictedStripe: expired, now: () => NOW });
  assert.equal(button.body.code, 'ID_NAME_UNDER_AGE');
  assert.equal(sb.db.profiles[0].identity_verified, false);
  assert.equal(sb.db.profiles[0].full_name, 'Kim Ann', 'nothing changed');

  // No record at the webhook (the key was added later): the daily re-check
  // reads the age while the name still mismatches and records it.
  const sb2 = fakeSupabase({ profiles: [profile], activity_logs: [] });
  const daily = await recheckHeldStripeIdentity(sb2, { profile, stripe, restrictedStripe: withKey, now: NOW });
  assert.deepEqual([daily.outcome, daily.reason], ['still_held', 'under_minimum_age']);
  assert.equal(sb2.db.activity_logs.filter(r => r.event_type === IDENTITY_EVENT.HELD && r.metadata.reason === 'under_minimum_age').length, 1);
  const after = await recheckHeldStripeIdentity(sb2, { profile: { ...profile, full_name: 'Kim Ann Young' }, stripe, restrictedStripe: expired, now: NOW });
  assert.deepEqual([after.outcome, after.reason], ['still_held', 'under_minimum_age']);
  assert.equal(sb2.db.profiles[0].identity_verified, false);

  // Same through the owner's preview: refused within the 48 hours, recorded, and refused after.
  const sb3 = fakeSupabase({ profiles: [profile], activity_logs: [] });
  const preview = await useIdNameAction(sb3, { rawProfile: profile, assemblerId: profile.id }, { stripe, restrictedStripe: withKey, now: () => NOW });
  assert.equal(preview.body.code, 'ID_NAME_UNDER_AGE');
  assert.equal(sb3.db.activity_logs.filter(r => r.metadata?.reason === 'under_minimum_age').length, 1);
  const confirmLater = await useIdNameAction(sb3, { rawProfile: profile, assemblerId: profile.id, expectedName: 'Kim Ann Young' }, { stripe, restrictedStripe: expired, now: () => NOW });
  assert.equal(confirmLater.body.code, 'ID_NAME_UNDER_AGE');
  assert.equal(sb3.db.profiles[0].identity_verified, false);
  assert.equal(sb3.db.profiles[0].full_name, 'Kim Ann');

  // The owner alert and the Easer list read the age with the same key: never
  // "now matches, the daily re-check clears it" for an ID it would hold.
  const old = Math.floor((NOW.getTime() - 3 * 24 * 60 * 60 * 1000) / 1000);
  const shown = { vs_40: verifiedSession({ first_name: 'KIM ANN', last_name: 'YOUNG' }, { dob: MINOR, created: old }) };
  const sb4 = fakeSupabase({ profiles: [corrected], activity_logs: [], notification_log: [] });
  const alerts = await loadHeldIdentityAlerts(sb4, { stripe: fakeStripe(shown), restrictedStripe: fakeRestricted(shown), nowMs: NOW.getTime() });
  assert.equal(alerts.alerts[0].holdReason, 'under_minimum_age');
  assert.doesNotMatch(alerts.alerts[0].message, /now matches|Use the name on the ID|Mark ID Verified/);
  const steps = await loadIdentitySteps(sb4, [corrected], { stripe: fakeStripe(shown), restrictedStripe: fakeRestricted(shown), nowMs: NOW.getTime() });
  assert.equal(steps.get(profile.id).canUseIdName, false);
  assert.match(read('api/assembler/verification-link.js'), /readStripeHoldReason\(stripe, check\.session\.id, profile\.full_name, \{ recordedHold, restrictedStripe: identityRestrictedStripe\(\) \}\)/, 'the Easer\'s ID page reads it with the same key');
});

await check('a pass after a hold says so on the owner\'s record, with the account name it was held under', async () => {
  const profile = applicant(41, { full_name: 'Daniel Andres' });
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [] });
  // The webhook's hold keeps the name it was held under.
  await recordIdentityHeldForReview(sb, { userId: profile.id, profile, reason: 'name_mismatch', documentName: 'DANIEL ANDRES ROJAS PENA', audit: { provider: 'stripe', sessionId: 'vs_41' } });
  assert.equal(sb.db.activity_logs[0].metadata.accountName, 'Daniel Andres');
  // The Easer edits their own name (allowed while unverified); the next run clears it.
  sb.db.profiles[0].full_name = 'Daniel Andres Rojas';
  const out = await recheckHeldStripeIdentity(sb, { profile: { ...sb.db.profiles[0] }, stripe: fakeStripe({ vs_41: verifiedSession() }), via: 'daily_recheck', now: NOW });
  assert.equal(out.outcome, 'verified');
  const pass = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.VERIFIED);
  assert.deepEqual([pass.metadata.heldReason, pass.metadata.heldAccountName, pass.metadata.accountName], ['name_mismatch', 'Daniel Andres', 'Daniel Andres Rojas']);
  pass.created_at = '2026-12-24T15:17:00Z';
  const verdict = identityRecordVerdict(sb.db.profiles[0], (await loadIdentityRecords(sb, [profile.id])).get(profile.id));
  // No one decided this one: it is a line for the owner to look at before Approve.
  assert.deepEqual(verdict.lines, ['Verified by the daily re-check on Dec 24, 2026, after the ID check held it. Account name when held: Daniel Andres; when verified: Daniel Andres Rojas.']);
  assert.deepEqual(verdict.notes, [IDENTITY_AGE_STRIPE_NOTE]);
  // A webhook pass with no hold carries no re-check line.
  const plain = identityRecordVerdict({ identity_verified: true }, { verification: { kind: 'check', via: 'webhook', provider: 'stripe', ageConfirmed: false, at: '2026-12-24T15:17:00Z' } });
  assert.deepEqual([plain.lines, plain.notes], [[], [IDENTITY_AGE_STRIPE_NOTE]]);
});

// ── 3. The owner's Use the name on the ID ──────────────────────────────────
await check('owner: Use the name on the ID shows the ID\'s legal name first, sets it on confirm, records it and re-checks', async () => {
  const profile = applicant(6, { full_name: 'Daniel Andres' });
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [] });
  const stripe = fakeStripe({ vs_6: verifiedSession() });
  const deps = { stripe, restrictedStripe: null, now: () => NOW };

  const preview = await useIdNameAction(sb, { rawProfile: profile, assemblerId: profile.id }, deps);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.preview, true);
  assert.equal(preview.body.idName, 'Daniel Andres Rojas Pena', 'every first and last name, ordinary capitalisation');
  assert.equal(preview.body.currentName, 'Daniel Andres');
  assert.equal(preview.body.nameChanges, true);
  assert.equal(preview.body.buttonLabel, USE_ID_NAME_LABEL);
  assert.equal(sb.writes.length, 0, 'the preview changes nothing');

  // The owner confirmed a different name than the ID reads: refused, unchanged.
  const stale = await useIdNameAction(sb, { rawProfile: profile, assemblerId: profile.id, expectedName: 'Daniel Andres Rojas' }, deps);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'ID_NAME_CHANGED');
  assert.equal(stale.body.idName, 'Daniel Andres Rojas Pena');
  assert.equal(sb.writes.length, 0);

  const done = await useIdNameAction(sb, { rawProfile: profile, assemblerId: profile.id, expectedName: 'Daniel  Andres Rojas Pena ' }, deps);
  assert.equal(done.status, 200);
  assert.equal(done.body.action, 'id_name_used');
  assert.equal(done.body.recheck, 'verified');
  assert.equal(done.body.identityVerified, true);
  assert.equal(done.body.nameChanged, true);
  assert.equal(done.body.auditRecorded, true);
  assert.match(done.body.message, /^The account name is now Daniel Andres Rojas Pena, and the ID is verified\. The ID verified email to the Easer did not send\. Review the application to approve it\.$/, 'the email line says what happened (no provider here), never a hopeful "emailed"');
  const row = sb.db.profiles[0];
  assert.equal(row.full_name, 'Daniel Andres Rojas Pena');
  assert.equal(row.identity_verified, true);
  assert.equal(row.id_verification_status, 'verified');
  assert.equal(row.contractor_agreement_signed_name, undefined, 'the signed agreement is never rewritten');
  const audit = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.NAME_FROM_ID);
  assert.equal(audit.actor_type, 'owner');
  assert.equal(audit.actor_id, profile.id);
  assert.deepEqual(audit.metadata, { easerId: profile.id, previousName: 'Daniel Andres', newName: 'Daniel Andres Rojas Pena', sessionId: 'vs_6' });
  assert.match(audit.description, /Owner set the account name from "Daniel Andres" to "Daniel Andres Rojas Pena", the legal name on the ID check \(Use the name on the ID\)\./);
  const ownerPass = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.VERIFIED);
  assert.equal(ownerPass.metadata.via, 'owner_use_id_name');
  ownerPass.created_at = '2026-12-23T20:00:00Z';
  const ownerRecord = identityRecordVerdict(row, (await loadIdentityRecords(sb, [profile.id])).get(profile.id));
  assert.deepEqual(ownerRecord.lines, [], 'nothing for the owner to chase: the owner decided it and Stripe passed it');
  assert.deepEqual(ownerRecord.notes, [
    'Verified on Dec 23, 2026 after the owner pressed Use the name on the ID; the ID check had held it. Account name when verified: Daniel Andres Rojas Pena.',
    IDENTITY_AGE_STRIPE_NOTE,
  ]);

  // Pressed again: already verified, nothing changes.
  const repeat = await useIdNameAction(sb, { rawProfile: { ...row }, assemblerId: profile.id, expectedName: 'Daniel Andres Rojas Pena' }, deps);
  assert.equal(repeat.body.alreadyVerified, true);
});

await check('owner: Use the name on the ID refuses, and changes nothing, where it cannot settle the hold', async () => {
  const stripe = fakeStripe({
    vs_7: verifiedSession(),
    vs_8: { status: 'requires_input', last_error: { code: 'document_expired' } },
    vs_9: verifiedSession({ first_name: null, last_name: null }),
    vs_10: verifiedSession({ first_name: 'KIM', last_name: 'YOUNG' }, { dob: MINOR }),
  });
  const deps = { stripe, restrictedStripe: null, now: () => NOW };
  const run = async (profile, rows = [], over = {}) => {
    const sb = fakeSupabase({ profiles: [profile], activity_logs: rows });
    const out = await useIdNameAction(sb, { rawProfile: profile, assemblerId: profile.id, expectedName: 'Daniel Andres Rojas Pena' }, { ...deps, ...over });
    return { out, sb };
  };
  const cases = [
    [applicant(7, { id_verification_status: 'pending' }), [], 'ID_NAME_NOT_HELD'],
    [applicant(7, { identity_provider: 'persona', persona_inquiry_id: 'inq_7' }), [], 'ID_NAME_PERSONA'],
    [applicant(7, { stripe_identity_session_id: null, stripe_verification_id: null }), [], 'ID_NAME_NO_CHECK'],
    [applicant(7, { application_status: 'rejected' }), [], 'ID_NAME_NOT_OPEN'],
    [applicant(8, { stripe_identity_session_id: 'vs_8', stripe_verification_id: 'vs_8' }), [], 'ID_NAME_NOT_PASSED'],
    [applicant(9, { stripe_identity_session_id: 'vs_9', stripe_verification_id: 'vs_9' }), [], 'ID_NAME_UNREADABLE'],
    [applicant(10, { stripe_identity_session_id: 'vs_10', stripe_verification_id: 'vs_10' }), [{ actor_id: uid(10), event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-20T00:00:00Z', metadata: { reason: 'under_minimum_age', sessionId: 'vs_10' } }], 'ID_NAME_UNDER_AGE'],
  ];
  for (const [profile, rows, code] of cases) {
    const { out, sb } = await run(profile, rows);
    assert.equal(out.body.code, code, code);
    assert.ok(out.status >= 400, code);
    assert.match(out.body.error, /\.$/, 'a full sentence for the owner');
    assert.doesNotMatch(out.body.error, /Stripe(Permission|Invalid)|resource_missing|ETIMEDOUT|stack|undefined/, 'no raw API error reaches the owner');
    assert.equal(sb.writes.filter(w => w.table === 'profiles').length, 0, `${code}: nothing changed`);
  }
  const minorWithKey = await run(applicant(10, { stripe_identity_session_id: 'vs_10', stripe_verification_id: 'vs_10' }), [], { restrictedStripe: fakeRestricted({ vs_10: { status: 'verified', dob: MINOR } }) });
  assert.equal(minorWithKey.out.body.code, 'ID_NAME_UNDER_AGE', 'an ID read as under 18 is refused before the name changes');
  assert.match(minorWithKey.out.body.error, /under 18\. Reject the application\. Nothing was changed\./);
  const ageRecord = minorWithKey.sb.db.activity_logs.filter(r => r.event_type === IDENTITY_EVENT.HELD);
  assert.equal(ageRecord.length, 1, 'the under-18 read is put on the hold\'s record');
  assert.deepEqual([ageRecord[0].metadata.reason, ageRecord[0].metadata.sessionId, ageRecord[0].metadata.via], ['under_minimum_age', 'vs_10', 'owner_use_id_name']);
  const noStripe = await run(applicant(7), [], { stripe: null });
  assert.equal(noStripe.out.status, 503);
  const recordDown = fakeSupabase({ profiles: [applicant(7)], activity_logs: [] }, { fail: { activity_logs: s => s.op === 'select' } });
  const unread = await useIdNameAction(recordDown, { rawProfile: applicant(7), assemblerId: uid(7), expectedName: 'x' }, deps);
  assert.equal(unread.body.code, 'ID_NAME_RECORD_UNREADABLE');
});

await check('owner action wiring: owner-only, closure-guarded, the name from Stripe, the owner record shows the button the words name', () => {
  const update = read('api/assembler/update.js');
  assert.match(update, /if \(!verifyOwner\(req\)\) return res\.status\(401\)/);
  assert.match(update, /'mark_id_verified',\s*'use_id_name',\s*\]\);/, 'a closing account blocks it like Mark ID Verified');
  assert.match(update, /if \(action === 'use_id_name'\) \{\s*const outcome = await useIdNameAction\(sb, \{ rawProfile, assemblerId, expectedName: req\.body\?\.expectedName \?\? null \}\);/);
  assert.doesNotMatch(update, /full_name: req\.body/, 'the browser never supplies the name that is stored');
  const owner = read('owner/index.html');
  assert.match(owner, /a\.identityStep && a\.identityStep\.canUseIdName\) \{\s*actionBtns \+= '<button class="btn btn-teal" data-use-id-name="[^\n]*>Use the name on the ID<\/button> ';/, 'the button is rendered from the server verdict');
  assert.match(owner, /body:JSON\.stringify\(\{ assemblerId:id, action:'use_id_name' \}\)/, 'the preview asks the server for the name');
  assert.match(owner, /body:JSON\.stringify\(\{ assemblerId:id, action:'use_id_name', expectedName:shown\.idName \}\)/, 'the confirmation sends back the name that was shown');
  assert.match(owner, /Set the account name to <strong data-id-name>' \+ esc\(d\.idName\) \+ '<\/strong>, the legal name on the ID\?/);
  // The instruction text names the button that exists.
  assert.match(identityHoldOwnerWords('name_mismatch').action, new RegExp(`press ${USE_ID_NAME_LABEL}:`));
  assert.doesNotMatch(read('api/_identity-copy.js'), /correct the account name/, 'no instruction to use a control that does not exist');
});

// ── 4. The daily follow-up clears only the held profiles that pass now ─────
await check('cron self-heal: a corrected name clears, a mismatch and an under-18 record stay held, and a cleared profile is never reminded', async () => {
  const profiles = [
    applicant(11, { full_name: 'Daniel Andres Rojas' }),                 // corrected: clears
    applicant(12, { full_name: 'Daniel Andres' }),                       // still mismatching: held
    applicant(13, { full_name: 'Kim Young', stripe_identity_session_id: 'vs_13', stripe_verification_id: 'vs_13' }), // under 18 on record: held
    applicant(14, { full_name: 'Pat Doe', id_verification_status: 'pending', stripe_identity_session_id: 'vs_14', stripe_verification_id: 'vs_14' }), // quit the check: reminders
    applicant(15, { full_name: 'Done Already', identity_verified: true, id_verification_status: 'verified' }), // verified: not read
  ];
  const sessions = {
    vs_11: verifiedSession(), vs_12: verifiedSession(),
    vs_13: verifiedSession({ first_name: 'KIM', last_name: 'YOUNG' }),
    vs_14: { status: 'requires_input', last_error: { code: 'abandoned' }, created: Math.floor((Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000) },
    vs_15: verifiedSession({ first_name: 'DONE', last_name: 'ALREADY' }),
  };
  const sb = fakeSupabase({
    profiles,
    notification_log: [],
    activity_logs: [{ actor_id: uid(13), event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-20T00:00:00Z', metadata: { reason: 'under_minimum_age', sessionId: 'vs_13' } }],
  });
  const reminded = [];
  const deps = {
    sendReminder: async (_sb, item) => { reminded.push(item.profile.id); return { ok: true }; },
    alertOwner: async () => ({ ok: true }),
  };
  const first = await runIdentityFollowup(sb, { stripe: fakeStripe(sessions) }, deps);
  assert.deepEqual(first.recheckVerified, [uid(11)], 'only the profile whose name now passes is cleared');
  const skipped = Object.fromEntries(first.skipped.map(s => [s.id, s]));
  assert.equal(skipped[uid(12)].recheck, 'still_held');
  assert.equal(skipped[uid(12)].reason, 'name_mismatch');
  assert.equal(skipped[uid(13)].reason, 'under_minimum_age');
  assert.deepEqual(reminded, [uid(14)], 'held and cleared profiles are never reminded; the applicant who quit is');
  assert.deepEqual(first.failed, []);
  assert.equal(sb.db.profiles.find(p => p.id === uid(11)).identity_verified, true);
  assert.equal(sb.db.profiles.find(p => p.id === uid(12)).identity_verified, false);
  assert.equal(sb.db.profiles.find(p => p.id === uid(13)).identity_verified, false);
  assert.equal(first.checked, 4, 'a verified profile is not read at all');

  // The next day: the cleared profile is out of the list; no reminder, no second email.
  reminded.length = 0;
  const second = await runIdentityFollowup(sb, { stripe: fakeStripe(sessions) }, deps);
  assert.deepEqual(second.recheckVerified, []);
  assert.ok(!second.skipped.some(s => s.id === uid(11)) && !reminded.includes(uid(11)));
  assert.equal(sb.db.activity_logs.filter(r => r.event_type === IDENTITY_EVENT.VERIFIED).length, 1, 'verified once');

  // A held check that could not be re-read is a failure the run reports.
  const sbDown = fakeSupabase({ profiles: [applicant(16, { full_name: 'Daniel Andres Rojas' })], notification_log: [], activity_logs: [] }, { fail: { activity_logs: s => s.op === 'select' } });
  const down = await runIdentityFollowup(sbDown, { stripe: fakeStripe({ vs_16: verifiedSession() }) }, deps);
  assert.equal(down.failed.length, 1);
  assert.match(down.failed[0].error, /^held ID not re-checked: the hold record could not be read$/);
  assert.equal(sbDown.db.profiles[0].identity_verified, false);

  const cron = read('api/cron/identity-followup.js');
  assert.match(cron, /runIdentityFollowup\(sb, \{ stripe, restrictedStripe: identityRestrictedStripe\(\), result \}\)/, 'the scheduled run uses the restricted key when it is set');
  assert.match(cron, /records: result\.reminded \+ result\.ownerAlerts \+ result\.recheckVerified\.length/);
});

// ── 5. The owner alert says what is true ───────────────────────────────────
await check('alert: a name that now matches is said plainly with the action; an unread record never becomes "now matches"', async () => {
  const day = 24 * 60 * 60 * 1000;
  const old = Math.floor((NOW.getTime() - 3 * day) / 1000);
  const profiles = [
    applicant(21, { full_name: 'Daniel Andres Rojas' }),
    applicant(22, { full_name: 'Kim Young', stripe_identity_session_id: 'vs_22', stripe_verification_id: 'vs_22' }),
  ];
  const sessions = { vs_21: verifiedSession(ID_NAMES, { created: old }), vs_22: verifiedSession({ first_name: 'KIM', last_name: 'YOUNG' }, { created: old }) };
  const rows = [
    { actor_id: uid(21), event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-20T00:00:00Z', metadata: { reason: 'name_mismatch', sessionId: 'vs_21' } },
    { actor_id: uid(22), event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-20T00:00:00Z', metadata: { reason: 'under_minimum_age', sessionId: 'vs_22' } },
  ];
  const sb = fakeSupabase({ profiles, activity_logs: rows, notification_log: [] });
  const alerts = await loadHeldIdentityAlerts(sb, { stripe: fakeStripe(sessions), nowMs: NOW.getTime() });
  assert.equal(alerts.ok, true);
  const [corrected, kim] = alerts.alerts;
  assert.equal(corrected.holdReason, IDENTITY_NAME_NOW_MATCHES);
  assert.match(corrected.message, /^Daniel Andres Rojas: the ID check passed but is held for you since Dec 20\. The account name now matches the name on the ID\. The daily ID re-check marks it verified and emails the Easer\. To finish it now, press Use the name on the ID\. Open Easers, Waiting on ID\.$/);
  assert.doesNotMatch(corrected.message, /could not be read/);
  assert.equal(kim.holdReason, 'under_minimum_age', 'the record keeps an under-18 hold even when the name matches and no date of birth comes back');
  assert.doesNotMatch(kim.message, /Use the name on the ID|Mark ID Verified/);
  assert.doesNotMatch(JSON.stringify(alerts), /ROJAS PENA|Pena|KIM YOUNG/, 'what Stripe read off the ID never reaches the alert');

  // The Easers list: same words, and the button only where the name was read.
  const steps = await loadIdentitySteps(sb, profiles, { stripe: fakeStripe(sessions), nowMs: NOW.getTime() });
  assert.equal(steps.get(uid(21)).canUseIdName, true);
  assert.equal(steps.get(uid(21)).ownerAction, identityHoldOwnerWords(IDENTITY_NAME_NOW_MATCHES).action);
  assert.equal(steps.get(uid(22)).canUseIdName, false);
  assert.doesNotMatch(JSON.stringify([...steps.values()]), /Pena/, 'the list carries no ID data; the name is read only when the owner asks');

  // The hold record could not be read: neutral words, never a guessed "now matches".
  const sbDown = fakeSupabase({ profiles: [profiles[0]], activity_logs: [] }, { fail: { activity_logs: s => s.op === 'select' } });
  const unread = await loadHeldIdentityAlerts(sbDown, { stripe: fakeStripe(sessions), nowMs: NOW.getTime() });
  assert.equal(unread.alerts[0].holdReason, null);
  assert.match(unread.alerts[0].message, /Why it is held could not be read just now\./);
  assert.equal(await readStripeHoldReason(fakeStripe(sessions), 'vs_21', 'Daniel Andres Rojas', { recordedHold: undefined }), null);
  assert.equal(await readStripeHoldReason(fakeStripe(sessions), 'vs_21', 'Daniel Andres Rojas', { recordedHold: null }), IDENTITY_NAME_NOW_MATCHES);
  assert.equal(await readStripeHoldReason(fakeStripe(sessions), 'vs_21', 'Daniel Andres', { recordedHold: null }), 'name_mismatch');

  // The applicant's ID page: the fact and what happens next, no reasons.
  assert.deepEqual(identityHoldPageCopy(IDENTITY_NAME_NOW_MATCHES), { title: 'Your ID check is being finished', copy: 'The name on your account now matches your ID. We will email you when your ID is verified.' });
  assert.match(read('api/assembler/verification-link.js'), /const recordedHold = await loadIdentityHold\(sb, profile\.id\);\s*hold = identityHoldPageCopy\(await readStripeHoldReason\(stripe, check\.session\.id, profile\.full_name, \{ recordedHold, restrictedStripe: identityRestrictedStripe\(\) \}\)\);/);
  const verdict = identityFollowupVerdict({ profile: profiles[0], stage: 'held_for_review', holdReason: null, nowMs: NOW.getTime() });
  assert.equal(verdict.canUseIdName, false, 'an unread reason offers no button');
});

// ── 6. Mark ID Verified is an owner override, on the record ────────────────
await check('override: Mark ID Verified writes an owner-override row and the record says the owner marked it', async () => {
  const profile = applicant(31, { full_name: 'Daniel Andres' });
  const sb = fakeSupabase({ profiles: [profile], activity_logs: [
    { actor_id: profile.id, event_type: IDENTITY_EVENT.HELD, created_at: '2026-12-23T01:33:59Z', metadata: { reason: 'name_mismatch', sessionId: 'vs_31', accountName: 'Daniel Andres' } },
  ] });
  const out = await recordOwnerIdentityOverride(sb, { profile, assemblerId: profile.id });
  assert.equal(out.ok, true);
  const row = sb.db.activity_logs.find(r => r.event_type === IDENTITY_EVENT.OWNER_OVERRIDE);
  assert.equal(row.actor_type, 'owner');
  assert.equal(row.actor_id, profile.id);
  assert.equal(row.description, `Owner override: marked Daniel Andres's ID verified with Mark ID Verified, not by the ID check. ${IDENTITY_OVERRIDE_SKIPS} The ID check had held it. The name on the ID does not match the account name.`);
  assert.doesNotMatch(row.description, /age was not confirmed/, 'no claim about the age the record cannot make');
  assert.equal(row.metadata.wasHeld, true);
  assert.equal(row.metadata.heldReason, 'name_mismatch');
  row.created_at = '2026-12-23T19:00:00Z';

  const records = await loadIdentityRecords(sb, [profile.id]);
  const marked = identityRecordVerdict({ ...profile, identity_verified: true }, records.get(profile.id));
  assert.equal(marked.by, 'owner');
  assert.deepEqual(marked.lines, [
    `Marked verified by the owner on Dec 23, 2026 (Mark ID Verified), not by the ID check. ${IDENTITY_OVERRIDE_SKIPS}`,
    'The ID check had held it. The name on the ID does not match the account name.',
  ]);
  assert.deepEqual(marked.notes, []);

  // A check that simply failed is also 'failed': it is not called held.
  const failed = applicant(32, { full_name: 'Lee Stone' });
  const sbFailed = fakeSupabase({ profiles: [failed], activity_logs: [] });
  await recordOwnerIdentityOverride(sbFailed, { profile: failed, assemblerId: failed.id });
  assert.equal(sbFailed.db.activity_logs[0].metadata.wasHeld, false);
  assert.doesNotMatch(sbFailed.db.activity_logs[0].description, /held/);
  // The hold record could not be read: the override is still recorded, and claims nothing about a hold.
  const sbDown = fakeSupabase({ profiles: [failed], activity_logs: [] }, { fail: { activity_logs: st => st.op === 'select' } });
  await recordOwnerIdentityOverride(sbDown, { profile: failed, assemblerId: failed.id });
  assert.equal(sbDown.db.activity_logs[0].metadata.wasHeld, null);

  // A later pass by the check replaces it on the record.
  sb.db.activity_logs.push({ actor_id: profile.id, event_type: IDENTITY_EVENT.VERIFIED, created_at: '2026-12-24T10:00:00Z', metadata: { ageConfirmed: true, sessionId: 'vs_31', provider: 'stripe', via: 'webhook' } });
  const byCheck = identityRecordVerdict({ ...profile, identity_verified: true }, (await loadIdentityRecords(sb, [profile.id])).get(profile.id));
  assert.deepEqual(byCheck, { by: 'check', at: '2026-12-24T10:00:00Z', ageConfirmed: true, lines: [], notes: [] }, 'an age our rule confirmed needs no line');
  // A Stripe pass with no date of birth: a plain note, never "Age not confirmed".
  const stripeNoDob = identityRecordVerdict({ identity_verified: true }, { verification: { kind: 'check', provider: 'stripe', ageConfirmed: false } });
  assert.deepEqual([stripeNoDob.lines, stripeNoDob.notes], [[], [IDENTITY_AGE_STRIPE_NOTE]]);
  // Another provider with no date of birth: that one is not confirmed by anything.
  const personaNoDob = identityRecordVerdict({ identity_verified: true }, { verification: { kind: 'check', provider: 'persona', ageConfirmed: false } });
  assert.deepEqual([personaNoDob.lines, personaNoDob.notes], [[IDENTITY_AGE_NOT_CONFIRMED], []]);
  const legacy = identityRecordVerdict({ identity_verified: true }, null);
  assert.deepEqual([legacy.by, legacy.lines, legacy.notes], [null, [], []], 'verified before records were kept: nothing claimed');
  assert.deepEqual(identityRecordVerdict({ identity_verified: true }, null, { unreadable: true }).lines, ['How this ID was verified could not be read just now.']);
  assert.equal(identityRecordVerdict({ identity_verified: false }, null), null);

  const update = read('api/assembler/update.js');
  const mark = update.slice(update.indexOf("if (action === 'mark_id_verified') {"), update.indexOf('// ── CLOSE / ARCHIVE ACCOUNT'));
  assert.match(mark, /const overrideAudit = await recordOwnerIdentityOverride\(sb, \{ profile: rawProfile, assemblerId \}\);/);
  assert.match(mark, /auditRecorded: overrideAudit\?\.ok === true,/);
  const owner = read('owner/index.html');
  assert.match(owner, /\+ identityRecordHtml\(a\.identityRecord\)/, 'the record renders the server\'s lines');
  assert.match(owner, /function identityRecordHtml\(rec\) \{[\s\S]{0,600}lines\.map\(function\(l\) \{ return '<div data-identity-record-line[^\n]*esc\(l\)[\s\S]{0,200}notes\.map\(function\(l\) \{ return '<div data-identity-record-note[^\n]*esc\(l\)/, 'lines and notes, escaped, as written');
  assert.match(owner, /else if \(action === 'mark_id_verified' && d\.auditRecorded === false\) \{\s*toast\('ID marked verified\. The override could not be written to the activity log\.', 'error'\);/);
  assert.match(owner, /This skips the name and 18\+ rules, and the record will say you marked it, not the ID check\./);
  assert.match(owner, /It skips the name and 18\+ rules, and the record will say you marked it, not the ID check\./);
  assert.doesNotMatch(owner, /age was not confirmed/, 'no age claim the record cannot make');
  const list = read('api/assembler/list.js');
  assert.match(list, /identityRecord: identityRecordVerdict\(profile, identityRecords \? identityRecords\.get\(profile\.id\) \|\| null : null, \{ unreadable: !identityRecords \}\),/);
});

// ── 7. Age honesty: recorded at the check, shown to the owner only ─────────
await check('age: the webhook records whether the date of birth was read; "Age not confirmed" is owner-only and nothing claims a verified age', () => {
  const hook = read('api/assembler/stripe-webhook.js');
  assert.match(hook, /const \{ check, ageRead \} = await evaluateStripeIdentity\(stripe, session\.id, profile\.full_name, \{ restrictedStripe: identityRestrictedStripe\(\) \}\);/);
  assert.match(hook, /audit: \{ provider: 'stripe', via: 'webhook', sessionId: session\.id, ageConfirmed: check\.ageChecked, ageRead \},/);
  assert.match(read('api/webhook/persona.js'), /audit: \{ provider: 'persona', via: 'webhook', sessionId: inquiryId, ageConfirmed: check\.ageChecked \}/);
  const outcome = read('api/_identity-outcome.js');
  assert.match(outcome, /if \(!heldRow\?\.ok && reason === 'under_minimum_age'\) \{\s*throw new Error/, 'an under-18 hold that could not be recorded is retried, not lost');
  assert.match(outcome, /console\.warn\('\[identity\] date of birth not read:', error\?\.code \|\| error\?\.type \|\| 'error'\);/, 'a failed read logs only its code');
  // Never in Easer, customer or app copy: only the owner record (server lines).
  const roots = ['assembler', 'assets', 'mobile', 'api'];
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(new URL(dir, ROOT))) {
      const rel = join(dir, name).replace(/\\/g, '/');
      if (/node_modules|migrations/.test(rel)) continue;
      const st = statSync(new URL(rel, ROOT));
      if (st.isDirectory()) walk(rel);
      else if (/\.(js|mjs|html|swift|kt)$/.test(name) && /Age not confirmed/.test(read(rel))) hits.push(rel);
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(hits, ['api/_identity-outcome.js'], `only the owner record's words say it: ${hits.join(', ')}`);
  // "Age not confirmed" is never said of a Stripe pass (Stripe refuses anyone under the age of majority).
  assert.doesNotMatch(read('api/_identity-recheck.js'), /age was not confirmed|Age not confirmed/);
  assert.match(outcome, /: audit\.provider === 'stripe' \? IDENTITY_AGE_STRIPE_NOTE : IDENTITY_AGE_NOT_CONFIRMED;/);
  assert.match(outcome, /if \(latest\.provider === 'stripe'\) notes\.push\(IDENTITY_AGE_STRIPE_NOTE\);\s*else lines\.push\(IDENTITY_AGE_NOT_CONFIRMED\);/);
  assert.doesNotMatch(read('api/assembler/verification-link.js'), /identityRecord|ageConfirmed/, 'the Easer\'s ID page never carries it');
  // No copy says the age was verified.
  for (const file of ['api/_identity-outcome.js', 'api/_identity-copy.js', 'api/_identity-recheck.js', 'owner/index.html', 'assembler/verify-identity.html']) {
    assert.doesNotMatch(read(file), /\bage (is |was )?(verified|confirmed)\b(?! by the ID check)|\bverified (your|the) age\b|\b18\+ verified/i, file);
  }
  const env = read('.env.example');
  assert.match(env, /^STRIPE_IDENTITY_RESTRICTED_KEY=$/m);
  assert.match(env.replace(/\n# /g, ' '), /"Identity Verification Results" and "Recent Detailed Verification Results" set to Read\. It can read a check for 48 hours/);
});

// ── 8. A corrected name does not touch the agreement or any gate ───────────
await check('agreement: readiness and approval never compare names; the signed name is kept as signed', () => {
  const readiness = read('api/_easer-readiness.js');
  assert.doesNotMatch(readiness, /full_name|signed_name/, 'no readiness or approval gate reads a name');
  const recheck = read('api/_identity-recheck.js');
  assert.doesNotMatch(recheck, /contractor_agreement_signed_name|signed_name/, 'the owner action never rewrites a signature');
  // The only name comparison is at signing: the signed name must equal the
  // account name then, so a later re-sign uses the corrected legal name.
  const link = read('api/assembler/verification-link.js');
  assert.match(link, /if \(normalizeSignedName\(signedName\) !== normalizeSignedName\(profile\.full_name\)\)/);
  const backlog = read('business-artifacts/backlog.md');
  for (const key of ['IDENTITY-NAME-RECHECK', 'IDENTITY-AGE-UNREAD', 'IDENTITY-OVERRIDE-AUDIT', 'IDENTITY-OVERRIDE-UNDER-AGE', 'AGREEMENT-SIGNED-NAME', 'LAST-NAME-PRIVATE-ORPHAN', 'CLAUDE-MD-CONNECT-STALE', 'INSTANT-LIMIT-STRIPE-REVIEW']) {
    assert.match(backlog, new RegExp(`\\*\\*P[012] · ${key} `), `backlog has ${key}`);
  }
  const ageItem = backlog.split('\n').find(line => line.includes('IDENTITY-AGE-UNREAD —'));
  assert.match(ageItem, /^- \[ \] \*\*P2 · IDENTITY-AGE-UNREAD /, 'defence in depth, not a P1: Stripe already refuses minors');
  assert.doesNotMatch(ageItem, /nothing checks it|passed on the name alone/);
});

console.log(`identity name re-check: ${passed} checks passed`);

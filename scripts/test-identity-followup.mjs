// Applicants who stop at identity verification get followed up, and nothing
// ever marks them verified except Stripe (owner, 2026-11-20).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  IDENTITY_FOLLOWUP_CRON_UTC,
  IDENTITY_FOLLOWUP_DAYS,
  IDENTITY_FOLLOWUP_TYPE,
  buildIdentityFollowupEmail,
  buildIdentityFollowupSms,
  countIdentityFollowups,
  identityActivityAnchorMs,
  identityFollowupDeliveryKeys,
  identityFollowupKey,
  identityFollowupStage,
  identityFollowupVerdict,
  isAwaitingIdentity,
  loadIdentityFollowups,
  loadIdentitySteps,
  nextIdentityFollowup,
  nextIdentityFollowupRunMs,
  identityFollowupDueAt,
  identityFollowupRunAtOrBeforeMs,
} from '../api/_identity-followup.js';
import { notificationDeliveryKey } from '../api/_notification-policy.js';
import { renderEmail } from '../api/_email.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };
const asyncCheck = async (name, fn) => { await fn(); passed += 1; console.log(`  ok  ${name}`); };
const DAY = 86400000;
const base = { role: 'assembler', application_status: 'applied', contractor_agreement_signed_at: '2026-11-18T21:31:37Z', identity_verified: false };

check('open applicant with a signed agreement and no verified ID is awaiting identity', () => {
  assert.equal(isAwaitingIdentity(base), true);
  assert.equal(isAwaitingIdentity({ ...base, application_status: 'waitlist' }), true);
});
check('verified, rejected, closed or unsigned profiles are left alone', () => {
  assert.equal(isAwaitingIdentity({ ...base, identity_verified: true }), false);
  assert.equal(isAwaitingIdentity({ ...base, application_status: 'rejected' }), false);
  assert.equal(isAwaitingIdentity({ ...base, application_status: 'approved' }), false);
  assert.equal(isAwaitingIdentity({ ...base, account_closure_status: 'closed' }), false);
  assert.equal(isAwaitingIdentity({ ...base, contractor_agreement_signed_at: null }), false);
  // Reminders stop when the account is closed by status, not only by application status.
  for (const status of ['rejected', 'suspended', 'archived', 'deactivated']) {
    assert.equal(isAwaitingIdentity({ ...base, status }), false, `status ${status}`);
  }
});
check('stage comes from Stripe: none, quit, processing, verified, unreadable', () => {
  assert.equal(identityFollowupStage(base, null), 'not_started');
  const withSession = { ...base, stripe_identity_session_id: 'vs_123' };
  assert.equal(identityFollowupStage(withSession, { status: 'requires_input', last_error: { code: 'abandoned' } }), 'started_not_finished');
  assert.equal(identityFollowupStage(withSession, { status: 'canceled' }), 'started_not_finished');
  assert.equal(identityFollowupStage(withSession, { status: 'processing' }), 'in_review');
  assert.equal(identityFollowupStage(withSession, { status: 'verified' }), 'verified_unrecorded');
  assert.equal(identityFollowupStage(withSession, null, { sessionLookupFailed: true }), 'unknown');
  // A finished check that did not pass is its own stage: it gets "try again" wording.
  assert.equal(identityFollowupStage(withSession, { status: 'requires_input', last_error: { code: 'document_expired' } }), 'check_failed');
  assert.equal(identityFollowupStage({ ...withSession, id_verification_status: 'failed' }, { status: 'verified' }), 'held_for_review');
  // Stripe does not verify anyone under the age of majority: final, never a "try again".
  assert.equal(identityFollowupStage(withSession, { status: 'requires_input', last_error: { code: 'under_supported_age' } }), 'under_age');
});
check('the counter counts what notification_log actually stores (hashed keys), per reminder, sent only', () => {
  const id = 'p-hash';
  const keys = identityFollowupDeliveryKeys(id);
  assert.equal(keys.length, IDENTITY_FOLLOWUP_DAYS.length * 2, 'one key per reminder per channel');
  const stored = (n, channel) => notificationDeliveryKey(channel, `user:${id}`, identityFollowupKey(id, n));
  assert.equal(keys[0].key, stored(1, 'email'));
  const rows = [
    // The raw key text is what the old counter looked for; it is never stored.
    { notification_key: identityFollowupKey(id, 1), status: 'sent', sent_at: '2026-12-01T15:17:00Z' },
    { notification_key: stored(1, 'email'), status: 'sent', sent_at: '2026-12-01T15:17:05Z' },
    { notification_key: stored(1, 'sms'), status: 'delivered', provider_accepted_at: '2026-12-01T15:17:09Z' },
    { notification_key: stored(2, 'email'), status: 'failed', sent_at: null },
  ];
  const counted = countIdentityFollowups(rows, id);
  assert.equal(counted.count, 1, 'reminder 1 went out on two channels: one reminder; reminder 2 failed: not counted');
  assert.equal(counted.lastSentMs, Date.parse('2026-12-01T15:17:09Z'));
  assert.deepEqual(counted.reminders.map(r => [r.number, r.sent]), [[1, true], [2, false]]);
  assert.equal(countIdentityFollowups(rows, 'someone-else').count, 0, 'another applicant\'s rows never count');
});
check('the cron run is what the owner is told: a reminder due at 9:00 UTC goes at the 15:17 UTC run', () => {
  const vercel = JSON.parse(read('vercel.json'));
  const cron = vercel.crons.find(c => c.path === '/api/cron/identity-followup');
  assert.equal(cron.schedule, `${IDENTITY_FOLLOWUP_CRON_UTC.minute} ${IDENTITY_FOLLOWUP_CRON_UTC.hour} * * *`, 'the constant matches vercel.json');
  assert.equal(new Date(nextIdentityFollowupRunMs(Date.parse('2026-12-22T09:00:00Z'))).toISOString(), '2026-12-22T15:17:00.000Z');
  assert.equal(new Date(nextIdentityFollowupRunMs(Date.parse('2026-12-22T16:00:00Z'))).toISOString(), '2026-12-23T15:17:00.000Z');
  assert.equal(new Date(nextIdentityFollowupRunMs(Date.parse('2026-12-22T15:17:00Z'))).toISOString(), '2026-12-22T15:17:00.000Z');
});
check('the owner verdict: words, reminders, next run, link and the next action, all decided here', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const profile = { ...base, id: 'p-v', contractor_agreement_signed_at: '2026-12-19T10:00:00Z', identity_resume_token_expires_at: '2026-12-24T11:17:00Z' };
  const verdict = identityFollowupVerdict({ profile, stage: 'not_started', followups: { count: 1, lastSentMs: Date.parse('2026-12-20T15:17:00Z'), reminders: [] }, nowMs: now });
  assert.equal(verdict.label, 'Not started');
  assert.equal(verdict.remindable, true);
  assert.equal(verdict.remindersSent, 1);
  assert.equal(verdict.nextReminderAt, '2026-12-22T15:17:00.000Z', 'day 3 after the agreement, at the cron run');
  assert.equal(verdict.linkWorksUntil, '2026-12-24T11:17:00.000Z');
  const done = identityFollowupVerdict({ profile, stage: 'started_not_finished', followups: { count: 3, lastSentMs: now - 1000, reminders: [] }, nowMs: now });
  assert.equal(done.nextReminderAt, null);
  assert.match(done.ownerAction, /All three reminders went out/);
  const review = identityFollowupVerdict({ profile, stage: 'in_review', nowMs: now });
  assert.equal(review.remindable, false, 'nobody is reminded while we check');
  assert.equal(review.nextReminderAt, null);
  // A held check is worded by why it is held; an ID under 18 is never offered Mark ID Verified.
  const heldName = identityFollowupVerdict({ profile, stage: 'held_for_review', holdReason: 'name_mismatch', nowMs: now });
  assert.match(heldName.ownerAction, /press Use the name on the ID: the account name becomes the legal name on the ID and the check runs again/);
  assert.equal(heldName.canUseIdName, true, 'the owner is offered the button the words name');
  assert.match(heldName.sentence, /The name on the ID does not match the account name\./);
  const heldAge = identityFollowupVerdict({ profile, stage: 'held_for_review', holdReason: 'under_minimum_age', nowMs: now });
  assert.equal(heldAge.ownerAction, 'Reject the application.');
  assert.doesNotMatch(`${heldAge.sentence} ${heldAge.ownerAction}`, /Mark ID Verified|correct the account name|Use the name on the ID/i);
  assert.equal(heldAge.canUseIdName, false, 'an ID under 18 is never offered the name button');
  const heldUnread = identityFollowupVerdict({ profile, stage: 'held_for_review', nowMs: now });
  assert.equal(heldUnread.holdReason, null);
  assert.doesNotMatch(`${heldUnread.sentence} ${heldUnread.ownerAction}`, /Mark ID Verified|name/i, 'an unread reason is never guessed');
  const failed = identityFollowupVerdict({ profile, stage: 'check_failed', session: { last_error: { code: 'document_expired' } }, followups: { count: 0, lastSentMs: null, reminders: [] }, nowMs: now });
  assert.equal(failed.retryReason, 'Your ID has expired. Use one that has not expired.');
  const underAge = identityFollowupVerdict({ profile, stage: 'under_age', session: { last_error: { code: 'under_supported_age' } }, followups: { count: 0, lastSentMs: null, reminders: [] }, nowMs: now });
  assert.equal(underAge.remindable, false, 'a retry cannot change it, so nobody is reminded');
  assert.equal(underAge.nextReminderAt, null);
  assert.equal(underAge.retryReason, 'Easers must be 18 or older.');
  assert.equal(underAge.ownerAction, 'Reject the application.');
  // History that could not be read is said: no count, no next reminder from a guessed zero.
  const unread = identityFollowupVerdict({ profile, stage: 'not_started', followups: { count: null, unreadable: true, reminders: [] }, nowMs: now });
  assert.equal(unread.remindersSent, null);
  assert.equal(unread.nextReminderAt, null);
});

check('reminders fall on days 1, 3 and 7 after the last ID activity, then stop', () => {
  assert.deepEqual([...IDENTITY_FOLLOWUP_DAYS], [1, 3, 7]);
  const anchor = Date.parse('2026-11-18T21:33:00Z');
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 0, nowMs: anchor + 0.5 * DAY }), null);
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 0, nowMs: anchor + 1 * DAY }), { number: 1, isLast: false });
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 1, nowMs: anchor + 2 * DAY }), null);
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 1, nowMs: anchor + 3 * DAY }), { number: 2, isLast: false });
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 2, nowMs: anchor + 8 * DAY }), { number: 3, isLast: true });
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 3, nowMs: anchor + 30 * DAY }), null);
});
check('an applicant who stalled weeks ago gets the reminders spaced 2 then 4 days apart, never on consecutive days', () => {
  const anchor = Date.parse('2026-10-01T12:00:00Z');
  const now = Date.parse('2026-11-22T15:17:00Z');
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 0, nowMs: now }), { number: 1, isLast: false });
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 1, lastSentMs: now, nowMs: now + 1 * DAY }), null, 'not the next day');
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 1, lastSentMs: now, nowMs: now + 2 * DAY }), { number: 2, isLast: false });
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 2, lastSentMs: now + 2 * DAY, nowMs: now + 5 * DAY }), null, 'not three days later');
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 2, lastSentMs: now + 2 * DAY, nowMs: now + 6 * DAY }), { number: 3, isLast: true });
});
check('the gap counts daily runs: a reminder sent seconds into a run makes the next one due exactly the planned runs later', () => {
  // Real timing, 2026-12-23: the run starts about 15:17:24 UTC and the provider
  // accepts the reminder at 15:17:28. Four runs later the run again starts at
  // about 15:17:24, a few seconds before "send time + 4 days".
  const anchor = Date.parse('2026-11-21T15:17:00Z');
  const sentRun2 = Date.parse('2026-12-23T15:17:28Z');
  assert.equal(identityFollowupRunAtOrBeforeMs(sentRun2), Date.parse('2026-12-23T15:17:00Z'));
  assert.equal(identityFollowupRunAtOrBeforeMs(Date.parse('2026-12-24T09:00:00Z')), Date.parse('2026-12-23T15:17:00Z'), 'a morning retry belongs to the previous run');
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 2, lastSentMs: sentRun2, nowMs: Date.parse('2026-12-26T15:17:24Z') }), null, 'not after three runs');
  assert.deepEqual(nextIdentityFollowup({ anchorMs: anchor, sentCount: 2, lastSentMs: sentRun2, nowMs: Date.parse('2026-12-27T15:17:24Z') }), { number: 3, isLast: true }, 'due at the fourth run, Dec 27');
  // The owner is shown that same run.
  const dueAt = identityFollowupDueAt({ anchorMs: anchor, sentCount: 2, lastSentMs: sentRun2 });
  assert.equal(new Date(nextIdentityFollowupRunMs(dueAt)).toISOString(), '2026-12-27T15:17:00.000Z');
  // Same for the 2-day gap after reminder #1.
  assert.equal(nextIdentityFollowup({ anchorMs: anchor, sentCount: 1, lastSentMs: Date.parse('2026-12-21T15:17:27Z'), nowMs: Date.parse('2026-12-23T15:17:24Z') }).number, 2);
});
check('the anchor moves forward when the applicant opens a new ID session', () => {
  const session = { created: Date.parse('2026-11-20T10:00:00Z') / 1000 };
  assert.equal(identityActivityAnchorMs(base, session), Date.parse('2026-11-20T10:00:00Z'));
  assert.equal(identityActivityAnchorMs(base, null), Date.parse(base.contractor_agreement_signed_at));
});
check('applicant copy names no processor, session or system term (seat 15)', () => {
  const esc = (s) => String(s);
  for (const stage of ['not_started', 'started_not_finished']) {
    const { subject, html } = buildIdentityFollowupEmail({ fullName: 'Pat Doe', stage, url: 'https://www.assembleatease.com/assembler/verify-identity?token=t', esc });
    const sms = buildIdentityFollowupSms({ stage, url: 'https://x.test/v' });
    for (const text of [subject, html, sms]) {
      assert.doesNotMatch(text, /stripe|session|webhook|requires_input|abandoned|pending|status/i, text);
    }
    // sendEmail adds the one shared team sign-off (api/_email.js).
    assert.doesNotMatch(html, /AssembleAtEase Team/, 'the template writes no sign-off of its own');
    assert.equal((renderEmail({ html, recipientType: 'easer' }).html.match(/Best regards,<br\/>The AssembleAtEase Team/g) || []).length, 1, 'the applicant gets the team sign-off once');
    assert.doesNotMatch(html, /Travis/);
    assert.ok(sms.length <= 160, `sms is ${sms.length} characters`);
  }
});
await asyncCheck('history and steps load in one query each; an unreadable provider is "Could not be read", never a guess', async () => {
  const id = 'p-load';
  const queries = [];
  const sb = {
    from(table) {
      const q = { table, filters: {} };
      queries.push(q);
      const b = {
        select() { return b; },
        eq(col, val) { q.filters[col] = val; return b; },
        in(col, vals) { q.filters[col] = vals; return b; },
        then(resolve) {
          if (table === 'notification_log') {
            return Promise.resolve({ data: [{ notification_key: notificationDeliveryKey('email', `user:${id}`, identityFollowupKey(id, 1)), recipient_user_id: id, status: 'sent', sent_at: '2026-12-01T15:17:00Z' }], error: null }).then(resolve);
          }
          return Promise.resolve({ data: (q.filters.id || []).map(pid => ({ id: pid, identity_provider: 'stripe', persona_inquiry_id: null })), error: null }).then(resolve);
        },
      };
      return b;
    },
  };
  const history = await loadIdentityFollowups(sb, [id]);
  assert.equal(history.get(id).count, 1);
  const logQuery = queries.find(q => q.table === 'notification_log');
  assert.equal(logQuery.filters.notification_type, IDENTITY_FOLLOWUP_TYPE);
  assert.deepEqual(logQuery.filters.recipient_user_id, [id], 'read by person, matched to the stored (hashed) keys in memory');
  assert.equal(logQuery.filters.notification_key, undefined, 'never a URL of hashed keys');

  const profiles = [
    { ...base, id, stripe_identity_session_id: 'vs_1' },
    { ...base, id: 'p-done', identity_verified: true },
    { ...base, id: 'p-rejected', status: 'rejected' },
  ];
  const stripe = { identity: { verificationSessions: { retrieve: async () => { throw new Error('network'); } } } };
  const steps = await loadIdentitySteps(sb, profiles, { stripe });
  assert.deepEqual([...steps.keys()], [id], 'only applicants waiting on the ID step');
  assert.equal(steps.get(id).stage, 'unknown');
  assert.equal(steps.get(id).label, 'Could not be read');
});
check('the cron is scheduled, CRON_SECRET-protected, keyed once per reminder and writes verification only through the shared re-check', () => {
  const vercel = JSON.parse(read('vercel.json'));
  assert.ok(vercel.crons.some(c => c.path === '/api/cron/identity-followup'), 'cron registered in vercel.json');
  const src = read('api/cron/identity-followup.js');
  assert.match(src, /process\.env\.CRON_SECRET/);
  assert.match(src, /notificationKey/);
  // The only way this run marks anyone verified is the re-check of a held
  // Stripe check (api/_identity-recheck.js), which runs the webhook's rule and
  // records a pass through its success path. Nothing here writes a profile.
  assert.match(src, /import \{ recheckHeldStripeIdentity \} from '\.\.\/_identity-recheck\.js';/);
  assert.match(src, /const recheck = deps\.recheck \|\| recheckHeldStripeIdentity;/);
  assert.match(src, /if \(stage === 'held_for_review'\) \{[\s\S]{0,200}await recheck\(sb, \{ profile, stripe, restrictedStripe, via: 'daily_recheck' \}\);/);
  assert.doesNotMatch(src, /identity_verified:\s*true/);
  assert.doesNotMatch(src, /id_verification_status:\s*'verified'/);
  assert.doesNotMatch(src, /recordIdentityVerified/, 'no second path to the success writer');
  assert.doesNotMatch(src, /\.from\('profiles'\)[\s\S]{0,120}?\.(update|upsert|insert)\(/, 'the run reads profiles and never writes one');
});

console.log(`identity follow-up: ${passed} checks passed`);

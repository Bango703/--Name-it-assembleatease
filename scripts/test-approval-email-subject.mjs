// The approval email's subject agrees with its body.
//
// 2026-12-23: an Easer who had already signed in, verified their ID and signed
// the agreement was approved. The body said "You're approved! Sign in with the
// password you already created" and the button read "Open Your Dashboard", but
// the subject was fixed text: "Set your password to get started". The subject
// now comes from the same sign-in fact the body uses (alreadyOnboarded).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.UNSUBSCRIBE_SECRET = process.env.UNSUBSCRIBE_SECRET || 'test-secret-for-approval-subject';
const { approvalEmailSubject } = await import('../api/assembler/update.js');

const onboarded = approvalEmailSubject(true);
assert.doesNotMatch(onboarded, /password/i, 'an Easer who already signed in is not told to set a password');
assert.match(onboarded, /approved/i, 'the subject says they are approved');
assert.match(onboarded, /dashboard/i, 'the subject names the next step, the dashboard');

const fresh = approvalEmailSubject(false);
assert.match(fresh, /Set your password/, 'a new Easer is still told to set a password');
assert.equal(approvalEmailSubject(undefined), fresh, 'an unknown sign-in state keeps the set-password subject, matching the body');

const src = (await readFile(new URL('../api/assembler/update.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
assert.match(src, /subject: approvalEmailSubject\(alreadyOnboarded\),\n\s*replyTo: 'service@assembleatease\.com',\n\s*html: buildApprovalEmail\(firstName, profile\.email, resetUrl, \{ \.\.\.accountReadiness, alreadyOnboarded \}\)/,
  'the approve action passes the same alreadyOnboarded value to the subject and the body');
assert.equal((src.match(/Set your password to get started/g) || []).length, 1, 'the set-password subject is written once, in approvalEmailSubject');

console.log('PASS approval email subject follows the same sign-in fact as the body');

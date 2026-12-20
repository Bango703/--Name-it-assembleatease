// The emails an Easer gets when the owner pauses or resumes their payout read
// as a short professional letter.
//
// Owner, 2026-12-19, on the email Luis received for AAE-JMVJPSQXFJ: "that
// wording is off". It read "The hold on your payout ... is lifted. We email
// you when it is sent." with no sign-off. Every email sent on behalf of
// AssembleAtEase has a greeting, full sentences, the amount, one next step and
// the team sign-off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPayoutPauseNotice } from '../api/_payout-pause-notice.js';
import { PAYOUT_PAUSE_CATEGORIES } from '../api/_payout-pause.js';
import { findJustifyingCopy } from '../api/_customer-language.js';
import { greetingFirstName } from '../api/_person-name.js';
import { renderEmail, EMAIL_SIGN_OFF_TEXT } from '../api/_email.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const text = (html) => html.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
// The notice ends on its one promise and writes no sign-off of its own:
// sendEmail adds the shared team sign-off after it (api/_email.js), as on
// every Easer email. What the Easer receives is checked here, once.
function assertSignsOffOnce(n, label) {
  assert.match(n.html, /<p>We will email you as soon as (?:it is sent|the hold is lifted)\.<\/p>\s*$/, `${label}: the letter ends on its one promise`);
  assert.doesNotMatch(n.html, /AssembleAtEase Team/, `${label}: no sign-off of its own`);
  const sent = renderEmail({ html: n.html, recipientType: 'easer', notificationType: 'easer_payout_hold_lifted', preheader: n.preheader });
  assert.equal((sent.html.match(/Best regards,<br\/>The AssembleAtEase Team/g) || []).length, 1, `${label}: one team sign-off`);
  assert.ok(sent.html.indexOf('We will email you') < sent.html.indexOf('Best regards'), `${label}: the sign-off follows the letter`);
  assert.ok(sent.html.indexOf('Best regards') < sent.html.indexOf('Professional Assembly'), `${label}: the sign-off sits above the footer`);
  assert.ok(sent.text.endsWith(EMAIL_SIGN_OFF_TEXT), `${label}: the text copy ends with the sign-off`);
}
const workProblem = PAYOUT_PAUSE_CATEGORIES.find(c => c.key === 'work_problem');
const LUIS = { firstName: 'LUIS MUNOZ', service: 'Fitness Equipment', ref: 'AAE-JMVJPSQXFJ', dueCents: 35237 };

// ── The hold is lifted: the email Luis got ──────────────────────────────────
{
  const n = buildPayoutPauseNotice({ ...LUIS, paused: false });
  assert.equal(n.subject, 'Payout hold lifted: AAE-JMVJPSQXFJ');
  assert.match(n.html, /^<p>Hi Luis,<\/p>/, 'greets by first name, in ordinary capitals');
  assert.match(n.html, /The hold on your payout of <strong>\$352\.37<\/strong> for the Fitness Equipment job \(AAE-JMVJPSQXFJ\) has been lifted\./);
  assert.match(n.html, /<p>We will email you as soon as it is sent\.<\/p>/);
  assertSignsOffOnce(n, 'lifted');
  assert.doesNotMatch(n.html, /We email you|is lifted\./, 'the clipped wording is gone');
  assert.equal(n.preheader, 'The hold on your $352.37 payout for AAE-JMVJPSQXFJ has been lifted.', 'the inbox preview is the news, not the greeting');
  assert.equal(n.push.title, 'Payout hold lifted');
}
console.log('PASS hold lifted: greeting, amount, the job, one promise, sign-off');

// ── The hold is placed ──────────────────────────────────────────────────────
{
  const n = buildPayoutPauseNotice({ ...LUIS, paused: true, category: workProblem });
  assert.equal(n.subject, 'Payout on hold: AAE-JMVJPSQXFJ');
  assert.match(n.html, /^<p>Hi Luis,<\/p>/);
  assert.match(n.html, new RegExp(`<p>${workProblem.easerReason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} Your payout of <strong>\\$352\\.37</strong> for the Fitness Equipment job \\(AAE-JMVJPSQXFJ\\) is on hold while we review it\\.</p>`));
  assert.match(n.html, /<p>Please reply to this email with any photos or notes about the work, or use Contact Support on the job\.<\/p>/);
  assert.match(n.html, /<p>We will email you as soon as the hold is lifted\.<\/p>/);
  assertSignsOffOnce(n, 'placed');
  assert.equal(n.preheader, 'Your $352.37 payout for AAE-JMVJPSQXFJ is on hold while we review it.');
  for (const category of PAYOUT_PAUSE_CATEGORIES) {
    const each = buildPayoutPauseNotice({ ...LUIS, paused: true, category });
    assertSignsOffOnce(each, category.key);
    assert.ok(each.html.includes(category.holdUntil), `${category.key}: says how long`);
    assert.ok(each.preheader.endsWith(`${category.holdUntil}.`), `${category.key}: preview says how long`);
  }
}
console.log('PASS hold placed: the ground, the amount, how long, one next step, sign-off, for every ground');

// ── The review ended but another hold remains ───────────────────────────────
{
  const n = buildPayoutPauseNotice({ ...LUIS, paused: false, stillHeld: true });
  assert.equal(n.subject, 'Payout update: AAE-JMVJPSQXFJ');
  assert.match(n.html, /<p>The hold on your payout of <strong>\$352\.37<\/strong> for the Fitness Equipment job \(AAE-JMVJPSQXFJ\) has been lifted\. The payout cannot be sent yet for another reason\.<\/p>/);
  assert.match(n.html, /<p>We will email you as soon as it is sent\.<\/p>/, 'true in every case: the transfer and the recorded payout both email the Easer');
  // Earnings lists only completed jobs (no open return visit) and cancellations
  // with pay owed, and a pause can be lifted mid-job, so no screen is promised.
  assert.doesNotMatch(n.html, /Payouts|Earnings|finished reviewing/, 'names no screen that may not list the job, claims no review');
  assertSignsOffOnce(n, 'still held');
  assert.ok(n.preheader && !/^Hi /.test(n.preheader));
}
console.log('PASS still held: the amount, the hold lifted, no screen or review claimed, sign-off');

// ── Names and input ─────────────────────────────────────────────────────────
{
  assert.match(buildPayoutPauseNotice({ ...LUIS, firstName: 'luis munoz' }).html, /^<p>Hi Luis,<\/p>/);
  assert.match(buildPayoutPauseNotice({ ...LUIS, firstName: "o'neil" }).html, /^<p>Hi O&#39;Neil,<\/p>|^<p>Hi O'Neil,<\/p>/);
  assert.match(buildPayoutPauseNotice({ ...LUIS, firstName: 'DeShawn Lee' }).html, /^<p>Hi DeShawn,<\/p>/, 'a name with its own casing is kept');
  assert.match(buildPayoutPauseNotice({ ...LUIS, firstName: '' }).html, /^<p>Hi there,<\/p>/);
  assert.match(buildPayoutPauseNotice({ ...LUIS, firstName: 'luis@example.com' }).html, /^<p>Hi there,<\/p>/, 'never greets an email address');
  assert.equal(greetingFirstName('EASER'), 'there', 'never greets a role word');
  assert.equal(greetingFirstName('', ''), '', 'the caller chooses the fallback');
  const noService = buildPayoutPauseNotice({ ...LUIS, service: '' });
  assert.match(noService.html, /for your job \(AAE-JMVJPSQXFJ\) has been lifted\./);
  const hostile = buildPayoutPauseNotice({ ...LUIS, service: '<script>x</script>', firstName: '<b>Al</b>' });
  assert.doesNotMatch(hostile.html, /<script>|<b>/, 'service and name are escaped');
}
console.log('PASS names: capitalised, kept when typed with care, never an address; input escaped');

// ── Copy rules: no justifying, no em dash, no internal terms ────────────────
{
  const all = [
    buildPayoutPauseNotice({ ...LUIS, paused: false }),
    buildPayoutPauseNotice({ ...LUIS, paused: false, stillHeld: true }),
    ...PAYOUT_PAUSE_CATEGORIES.map(category => buildPayoutPauseNotice({ ...LUIS, paused: true, category })),
  ];
  for (const n of all) {
    const body = text(n.html);
    assert.deepEqual(findJustifyingCopy(body), [], `no copy that argues with the reader: ${body}`);
    assert.doesNotMatch(body + n.push.body + n.subject, /—/, 'no em dash');
    assert.doesNotMatch(body, /payout_|_status|Stripe|transfer|source_transaction|in_progress/i, 'no internal terms');
  }
}
console.log('PASS copy rules hold on every notice');

// ── Every promise is kept by code (Article 16) ──────────────────────────────
{
  const notice = read('api/_payout-pause-notice.js');
  assert.match(notice, /const \{ subject, html, preheader, push \} = buildPayoutPauseNotice\(/, 'the sender uses these words, not a second copy');
  assert.ok(!/We email you/.test(notice));
  // "We will email you as soon as it is sent": both payout paths email the Easer.
  const cron = read('api/cron/release-payouts.js');
  assert.match(cron, /notificationType: 'easer_payout_transferred',\s*recipientType: 'easer'/, 'a Stripe transfer emails the Easer');
  const manual = read('api/booking/payout.js');
  assert.match(manual, /notificationType: 'easer_payout_recorded'/, 'a recorded manual payout emails the Easer');
  // "We will email you as soon as the hold is lifted": resuming sends the lifted notice.
  const pause = read('api/_payout-pause.js');
  assert.match(pause, /tellEaser\(notifyEaser, booking, \{ paused: false/, 'resume tells the Easer');
  // The completion email makes the same promise in the same words.
  const completion = read('api/booking/assembler-complete.js');
  assert.match(completion, />We will email you as soon as it is sent\.<\/p>/);
  assert.ok(!/We email you/.test(completion));
  // The completion email is a letter too: greeting by name, a full last sentence.
  assert.match(completion, />Hi \$\{esc\(greetingFirstName\(asmProfile\.full_name\)\)\},<\/p>/);
  assert.match(completion, />If anything looks wrong, reply to this email and we will check it\.<\/p>/);
  assert.ok(!/Something look wrong/.test(completion));
  // The sender passes the preview line through.
  assert.match(notice, /disableDedupe: true,\s*preheader,/);
  // One greeting rule: the case emails use the same helper.
  assert.match(read('api/owner/case-action.js'), /greetingFirstName\(recipient\?\.name, ''\)/);
  // The Easer app inbox entry for the same event says it the same way.
  const inbox = read('api/assembler/notifications.js');
  assert.match(inbox, /easer_payout_hold_lifted: notice\('Payout update', 'The hold we placed on your payout for this job has been lifted\./);
}
console.log('PASS every promise in these emails is kept by a sender');

console.log('\nEaser payout notice copy tests passed.');

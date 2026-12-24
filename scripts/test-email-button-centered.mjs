#!/usr/bin/env node
// Every email button sits in the centre of the email (owner, 2026-12-24).
//
// The holiday payout-dates notice went to Easers with "Open your dashboard" at
// the left edge of the content column. api/_email-layout.js button() wrapped
// the button in a table with no alignment, so every email built with the shared
// layout placed its button at the left, while the older buildStatusEmail in
// api/_email.js centred its action. This guard holds:
//   1. button() is centred on both of its paths: the full-width cell around it
//      says align="center", the button table says align="center" and margin auto,
//      Outlook's VML copy sits inside that cell, and the 620px rules that make
//      it full width on a phone still point at its classes;
//   2. the real emails that carry a button are centred as rendered: every
//      owner-sent Easer notice (for each audience variant), and a customer, an
//      Easer and an owner email from other senders;
//   3. no hand-built button anywhere in api/**/*.js is left uncentred: a padded
//      link with a fill must have its centring visible where it is built, and a
//      new one that does not fails here with file:line.
// Prints every failing check, then exits non-zero if any failed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { centringAt, scanApi, scanSource } from './lib/email-button-scan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n').join('\n      ')}`); }
}

const layout = await import('../api/_email-layout.js');
const { renderEmail } = await import('../api/_email.js');

/** Every button in a rendered document, each with its centring verdict. */
function buttonsIn(html) {
  return scanSource(html);
}
function assertAllCentred(html, label, { min = 1 } = {}) {
  const found = buttonsIn(html);
  assert.ok(found.length >= min, `${label}: expected at least ${min} button, found ${found.length}`);
  const off = found.filter(b => !b.centred);
  assert.equal(off.length, 0, `${label}: ${off.map(b => `${b.tag.slice(0, 90)}... (${b.reason})`).join('; ')}`);
  return found;
}

// ── 1. The shared helper ────────────────────────────────────────────────────
await check('button(): the non-Outlook link is centred in the column', () => {
  const html = layout.button('Open your dashboard', 'https://www.assembleatease.com/assembler/');
  const at = html.indexOf('<a ');
  assert.ok(at > 0, 'the helper renders a link');
  const verdict = centringAt(html, at, html.slice(at, html.indexOf('>', at) + 1));
  assert.equal(verdict.centred, true, `the link is not centred: ${verdict.reason}`);
  // The outermost element is a full-width table whose cell centres what it holds.
  assert.match(html, /^<table role="presentation"[^>]*width="100%"[^>]*><tr><td align="center" style="text-align:center">/, 'a full-width cell with align="center" holds the button');
  assert.match(html, /<table role="presentation"[^>]*align="center" class="btn-table" style="margin:0 auto">/, 'the button table is align="center" with margin auto');
});

await check('button(): the Outlook (VML) copy sits in the same centred cell', () => {
  const html = layout.button('Open your dashboard', 'https://www.assembleatease.com/assembler/');
  const vml = html.indexOf('<!--[if mso]><v:roundrect');
  assert.ok(vml > 0, 'the VML roundrect is present');
  const verdict = centringAt(html, vml, '');
  assert.equal(verdict.centred, true, `the VML button is not centred: ${verdict.reason}`);
  assert.match(html.slice(vml), /^<!--\[if mso\]><v:roundrect[^>]*><w:anchorlock\/><center [^>]*>Open your dashboard<\/center><\/v:roundrect><!\[endif\]-->/, 'the label is centred inside the VML shape');
});

await check('button(): every table is presentational and the spacing options still apply', () => {
  const html = layout.button('Go', 'https://x.test', { top: 20, bottom: 4 });
  const tables = html.match(/<table\b[^>]*>/g) || [];
  assert.equal(tables.length, 2, 'one wrapper table and one button table');
  assert.ok(tables.every(t => /role="presentation"/.test(t)), 'every table is role="presentation"');
  assert.match(tables[0], /style="margin:20px 0 4px"/, 'top and bottom spacing sit on the wrapper');
  assert.equal((html.match(/<\/table>/g) || []).length, 2, 'both tables are closed');
});

await check('button(): the phone rules still make it full width under 620px', () => {
  const doc = layout.renderEmailDocument({ title: 'T', preheader: 'P', body: layout.button('Go', 'https://x.test') });
  const media = doc.match(/@media screen and \(max-width:620px\)\{[\s\S]*?\n  \}/);
  assert.ok(media, 'the 620px block exists');
  assert.match(media[0], /\.btn-table\{width:100% !important\}/);
  assert.match(media[0], /\.btn-a\{display:block !important;text-align:center\}/);
  assert.match(doc, /class="btn-table"/);
  assert.match(doc, /class="btn-a"/);
});

// ── 2. Real emails, as rendered ─────────────────────────────────────────────
const notices = await import('../api/_easer-notices.js');
const FAKE = Object.freeze({ id: 'fixture-easer', email: 'fixture.easer@example.invalid', name: 'Fixture Easer', firstName: 'Fixture' });
const VARIANTS = [
  { label: 'active, worked this year', facts: { suspended: false, closing: false, bankPayouts: true, workedThisYear: true } },
  { label: 'active, no jobs this year', facts: { suspended: false, closing: false, bankPayouts: false, workedThisYear: false } },
  { label: 'closing', facts: { suspended: false, closing: true, bankPayouts: true, workedThisYear: true } },
  { label: 'suspended', facts: { suspended: true, closing: false, bankPayouts: false, workedThisYear: true } },
];

await check('every owner-sent Easer notice is centred, for every audience variant', () => {
  assert.ok(notices.EASER_NOTICES.length >= 1, 'the notice registry is not empty');
  for (const notice of notices.EASER_NOTICES) {
    for (const v of VARIANTS) {
      const recipient = { ...FAKE, facts: { ...notices.SAMPLE_RECIPIENT.facts, ...v.facts } };
      const doc = notices.renderNotice(notice, recipient, { now: new Date('2026-12-23T12:00:00Z') });
      const sent = renderEmail({ html: doc.html, recipientType: 'easer', notificationType: notice.notificationType || 'easer_notice' });
      const found = assertAllCentred(sent.html, `${notice.key} (${v.label})`);
      assert.ok(found.every(b => /class="btn-a"/.test(b.tag)), `${notice.key}: every button comes from the shared helper`);
    }
  }
});

await check('the holiday notice (the email the owner reported) carries one centred "Open your dashboard"', () => {
  const notice = notices.findNotice('holiday-payout-dates-2026');
  assert.ok(notice, 'the holiday notice exists');
  const recipient = { ...FAKE, facts: { ...notices.SAMPLE_RECIPIENT.facts, workedThisYear: true } };
  const html = notices.renderNotice(notice, recipient, { now: new Date('2026-12-23T12:00:00Z') }).html;
  const found = assertAllCentred(html, 'holiday notice');
  assert.equal(found.length, 1, 'one button');
  assert.match(html, />Open your dashboard<\/a>/);
});

await check('a customer email (case update via buildStatusEmail) has a centred button', async () => {
  const { buildCaseUpdateEmail } = await import('../api/owner/case-action.js');
  const email = buildCaseUpdateEmail({ case_ref: 'CASE-FIXTURE1' }, { name: 'Fixture Customer', email: 'fixture.customer@example.invalid' }, 'Your new time is ready. Book it here: https://www.assembleatease.com/book?service=tv-mounting');
  const sent = renderEmail({ html: email.html, recipientType: 'customer', notificationType: 'case_update' });
  const found = assertAllCentred(sent.html, 'case update');
  assert.ok(found.some(b => /assembleatease\.com\/book/.test(b.tag)), 'the Book now button is the one checked');
});

await check('a customer email (review reward) has a centred button', async () => {
  const { buildReviewRewardEmail } = await import('../api/_review-reward-email.js');
  const built = buildReviewRewardEmail({ customerName: 'Fixture Customer', service: 'TV Mounting', code: 'FIXTURE10', expiresAt: '2027-03-01T00:00:00Z' });
  const html = typeof built === 'string' ? built : built.html;
  assertAllCentred(renderEmail({ html, recipientType: 'customer', notificationType: 'review_reward' }).html, 'review reward');
});

await check('Easer emails (identity retry, onboarding link) have centred buttons', async () => {
  const { buildAssemblerFailEmail } = await import('../api/_identity-outcome.js');
  const fail = buildAssemblerFailEmail('Fixture', 'document_expired', 'https://www.assembleatease.com/assembler/verify?fixture=1');
  assertAllCentred(typeof fail === 'string' ? fail : fail.html, 'identity retry');
  const { buildEmail } = await import('../api/owner/resend-easer-onboarding.js');
  const onboarding = buildEmail({ firstName: 'Fixture', onboardingUrl: 'https://www.assembleatease.com/assembler/onboarding?fixture=1' });
  assertAllCentred(typeof onboarding === 'string' ? onboarding : onboarding.html, 'onboarding link');
});

await check('an owner email (repeat no-show review) has a centred button', async () => {
  const { esc, EMAIL_SIGN_OFF_SLOT } = await import('../api/_email.js');
  const sent = [];
  const source = read('api/cron/tier-check.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/^export default async function handler/m, 'async function handler')
    .replace(/^export (async function|function|const)/gm, '$1');
  const api = vm.runInNewContext(`${source}\n({ sendOwnerReliabilityAlert, tierEmail })`, {
    esc, EMAIL_SIGN_OFF_SLOT, String, Number, Math, Object, Array, JSON, Date, Set, Map, Promise,
    console: { error() {}, log() {}, warn() {} },
    ownerEmail: () => 'owner@example.invalid',
    sendEmail: async args => { sent.push(args); return { ok: true }; },
  });
  await api.sendOwnerReliabilityAlert({ id: 'fixture-easer', full_name: 'Fixture Easer' }, { noShows: 3, completionRate: 70 });
  assert.equal(sent.length, 1, 'the owner alert is built once');
  assertAllCentred(renderEmail({ html: sent[0].html, recipientType: 'owner', notificationType: 'easer_reliability_no_show' }).html, 'owner reliability alert');
  const promoted = api.tierEmail('promoted', 'Fixture Easer', 'professional');
  assertAllCentred(promoted.html, 'Easer tier promotion');
});

// ── 3. No hand-built button bypasses centring ───────────────────────────────
await check('every hand-built email button in api/**/*.js is centred where it is built', async () => {
  const all = await scanApi(root);
  assert.ok(all.length >= 40, `the scan found ${all.length} buttons; it should find every padded, filled link`);
  const off = all.filter(b => !b.centred);
  assert.equal(off.length, 0, `not centred:\n${off.map(b => `${b.file}:${b.line} ${b.reason}. Route it through button() in api/_email-layout.js, or centre its wrapper (align="center" on the table, or text-align:center on the cell or paragraph that holds it).`).join('\n')}`);
});

await check('the scanner itself tells centred from uncentred markup', () => {
  const t = html => scanSource(html)[0];
  const a = '<a href="x" style="display:inline-block;background:#00BFFF;padding:12px 24px">Go</a>';
  assert.equal(t(`<p style="margin:0">${a}</p>`).centred, false, 'a plain paragraph');
  assert.equal(t(`<p style="margin:0;text-align:center">${a}</p>`).centred, true, 'a centred paragraph');
  assert.equal(t(`<table width="100%"><tr><td style="text-align:center">${a}</td></tr></table>`).centred, true, 'a centred full-width cell');
  assert.equal(t(`<div style="text-align:center"><table cellpadding="0"><tr><td style="background:#00BFFF">${a}</td></tr></table></div>`).centred, false, 'text-align does not move a shrink-wrapped table');
  assert.equal(t(`<table align="center" style="margin:0 auto"><tr><td align="center" style="background:#00BFFF">${a}</td></tr></table>`).centred, true, 'a centred button table');
  assert.equal(t(`<table style="margin:8px 0"><tr><td align="center" bgcolor="#00BFFF">${a}</td></tr></table>`).centred, false, 'the cell inside the button only centres the label');
  assert.equal(t(`<td style="text-align:center"><p style="text-align:left">${a}</p></td>`).centred, false, 'the nearest stated alignment wins');
  assert.equal(scanSource('<a href="x" style="color:#00BFFF">text link</a>').length, 0, 'a text link is not a button');
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nEvery email button is centred.');

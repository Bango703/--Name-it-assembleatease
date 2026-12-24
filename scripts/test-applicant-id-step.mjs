#!/usr/bin/env node
// The applicant ID step (owner, 2026-12-21). Since Sep 1, 24 real applicants
// applied, 17 started the ID check and 12 were verified: half stopped at the
// step. The email's button died the moment it was used, a replaced link was a
// dead end with only "Contact support", the reminder counter never counted, and
// a second press wiped a held ID back to "pending".
//
// Holds shut:
//   1. Copy: every applicant email and screen says what is needed, until when the
//      link works, never names the processor or calls the link "time-limited",
//      mentions a fee only when one was paid, and uses no green.
//   2. A fresh, working link in every reminder, and the link survives use.
//   3. A link that no longer works offers a new one on the page, rate-limited,
//      with the same answer for every email.
//   4. A check waiting on the applicant can be started again; one Stripe is
//      reviewing, passed or that is held is never replaced.
//   5. The owner's "Waiting on ID" count is the length of the server's list.
//   6. Review round (2026-12-22): a signed-in start returns to a working link;
//      reminder history is read by person, a few at a time; two presses at once
//      share one Stripe session; a held ID is worded by why it is held; every
//      Stripe failure code has words, and one a retry cannot change is final.
//   7. The owner's resend keeps the link (owner, 2026-12-22: "when i resend
//      onboarding link. its always expired"): every email sent since the link
//      was made works again, links last 7 days, the owner is told from when and
//      until when (never "every earlier email"), a failed email says why and
//      keeps the moved expiry, and only a first link or an expired link the
//      applicant opened may ever replace one.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  IDENTITY_BUTTON_LABEL,
  IDENTITY_NOT_ASKED_CODES,
  IDENTITY_RETRY_FALLBACK,
  IDENTITY_WORDED_CODES,
  identityHoldOwnerWords,
  identityLinkExpiry,
  identityLinkExpiryLine,
  identityNeedsLine,
  identityRetryReason,
} from '../api/_identity-copy.js';
import {
  buildIdentityResumeUrl,
  createIdentityVerificationSession,
  ensureIdentityResumeToken,
  IDENTITY_FINAL_CODE,
  IDENTITY_IN_REVIEW_CODE,
  IDENTITY_RESUME_TOKEN_DEFAULT_TTL_HOURS,
  IDENTITY_RESUME_TOKEN_TTL_MS,
  issueIdentityResumeToken,
  refreshIdentityResumeToken,
} from '../api/_assembler-onboarding.js';
import {
  buildIdentityFollowupEmail,
  buildIdentityFollowupSms,
  IDENTITY_FOLLOWUP_READ_CHUNK,
  identityFollowupDeliveryKeys,
  loadHeldIdentityAlerts,
  loadIdentityFollowups,
  loadIdentitySteps,
} from '../api/_identity-followup.js';
import { sendIdentityReminder } from '../api/cron/identity-followup.js';
import { buildApplicantEmail, buildOwnerEmail } from '../api/assembler/apply.js';
import { buildApplicantVerifiedEmail, buildAssemblerFailEmail, buildAssemblerFinalEmail, identityHoldPageCopy } from '../api/_identity-outcome.js';
import {
  buildEmail as buildResendEmail,
  createResendHandler,
  deliveryFailureWords,
  resendFailureMessage,
  resendSuccessMessage,
} from '../api/owner/resend-easer-onboarding.js';
import { buildNewLinkEmail, createVerificationLinkHandler, VERIFICATION_LINK_MESSAGES as M } from '../api/assembler/verification-link.js';
import { CONTRACTOR_AGREEMENT_VERSION } from '../api/_agreement-standing.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`  ok  ${name}`); }
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const HOUR = 3600000;
const TOKEN_A = 'a'.repeat(96);
const TOKEN_B = 'b'.repeat(96);

// ── An in-memory stand-in for the Supabase query builder ───────────────────
function fakeSupabase(tables = {}) {
  const db = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map(row => ({ ...row }))]));
  const calls = [];
  const cmp = (a, b) => {
    const da = Date.parse(a); const dbv = Date.parse(b);
    return Number.isFinite(da) && Number.isFinite(dbv) ? da - dbv : String(a).localeCompare(String(b));
  };
  function from(table) {
    db[table] ||= [];
    const state = { op: 'select', filters: [], patch: null, rows: null, limit: null, returning: false };
    const run = () => {
      calls.push({ table, op: state.op, patch: state.patch, filters: state.filters.map(f => f.desc) });
      if (state.op === 'insert') {
        const rows = [].concat(state.rows).map(row => ({ ...row }));
        db[table].push(...rows);
        return { data: rows, error: null };
      }
      let matched = db[table].filter(row => state.filters.every(f => f.test(row)));
      if (state.op === 'update') {
        for (const row of matched) Object.assign(row, state.patch);
        matched = matched.map(row => ({ ...row }));
        return { data: state.returning ? matched : null, error: null };
      }
      if (state.limit !== null) matched = matched.slice(0, state.limit);
      return { data: matched.map(row => ({ ...row })), error: null };
    };
    const builder = {
      select() { if (state.op !== 'select') state.returning = true; return builder; },
      update(patch) { state.op = 'update'; state.patch = patch; return builder; },
      insert(rows) { state.op = 'insert'; state.rows = rows; return builder; },
      eq(col, val) { state.filters.push({ desc: `${col}=${val}`, test: row => row[col] === val }); return builder; },
      neq(col, val) { state.filters.push({ desc: `${col}!=${val}`, test: row => row[col] !== val }); return builder; },
      gt(col, val) { state.filters.push({ desc: `${col}>${val}`, test: row => row[col] != null && cmp(row[col], val) > 0 }); return builder; },
      in(col, vals) { state.filters.push({ desc: `${col} in`, test: row => vals.includes(row[col]) }); return builder; },
      is(col, val) { state.filters.push({ desc: `${col} is ${val}`, test: row => (row[col] ?? null) === val }); return builder; },
      not(col, op, val) { state.filters.push({ desc: `${col} not ${op} ${val}`, test: row => (row[col] ?? null) !== val }); return builder; },
      // PostgREST's or=(col.op.value,...): the forms this code uses.
      or(expr) {
        const tests = String(expr).split(',').map((part) => {
          const [col, op, ...rest] = part.split('.');
          const val = rest.join('.');
          if (op === 'is' && val === 'null') return row => (row[col] ?? null) === null;
          if (op === 'lte') return row => row[col] != null && cmp(row[col], val) <= 0;
          if (op === 'lt') return row => row[col] != null && cmp(row[col], val) < 0;
          if (op === 'gt') return row => row[col] != null && cmp(row[col], val) > 0;
          throw new Error(`fakeSupabase.or: ${part}`);
        });
        state.filters.push({ desc: `or(${expr})`, test: row => tests.some(test => test(row)) });
        return builder;
      },
      order() { return builder; },
      limit(n) { state.limit = n; return builder; },
      maybeSingle() { const result = run(); const rows = [].concat(result.data || []); return Promise.resolve({ data: rows[0] || null, error: null }); },
      single() { return builder.maybeSingle(); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return builder;
  }
  return { from, db, calls };
}

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name] = value; },
  };
}

const applicant = (over = {}) => ({
  id: 'p1', role: 'assembler', full_name: 'Pat Doe', email: 'pat@example.test', status: 'pending', application_status: 'applied',
  account_closure_status: null, identity_verified: false, id_verification_status: 'pending',
  stripe_identity_session_id: null, stripe_verification_id: null,
  contractor_agreement_signed_at: '2026-12-01T12:00:00Z', code_of_conduct_agreed_at: '2026-12-01T12:00:00Z',
  // The version in force, so the fixture does not start needing a signature
  // the next time the agreement changes.
  contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
  identity_resume_token: TOKEN_A, identity_resume_token_created_at: '2026-12-01T12:00:00Z',
  identity_resume_token_expires_at: new Date(Date.now() + 48 * HOUR).toISOString(),
  ...over,
});

function harness({ profiles = [applicant()], emailOk = true, limits = {}, ipLimited = false, session = null, stripe = null, signedInAs = null } = {}) {
  const sb = fakeSupabase({ profiles, operational_events: [] });
  const emails = [];
  const sessions = [];
  const handler = createVerificationLinkHandler({
    getSupabase: () => sb,
    getUser: async () => (signedInAs ? { data: { user: { id: signedInAs } }, error: null } : { data: { user: null }, error: new Error('bad jwt') }),
    sendEmail: async (message) => { emails.push(message); return emailOk ? { ok: true, logged: true } : { ok: false, error: 'provider down' }; },
    checkLimit: async (type) => (limits[type] === false ? { ok: false, retryAfterSeconds: 600 } : { ok: true }),
    limitOrRespond: async (_req, res) => {
      if (!ipLimited) return true;
      res.status(429).json({ error: 'Too many tries. Please wait 10 minutes and try again.' });
      return false;
    },
    createIdentityVerificationSession: async (_sb, args) => {
      sessions.push(args);
      if (session instanceof Error) throw session;
      return { verificationUrl: 'https://verify.example.test/start' };
    },
    stripe: () => stripe,
  });
  const call = async (req) => { const res = fakeRes(); await handler({ headers: {}, query: {}, ...req }, res); return res; };
  return { sb, emails, sessions, call };
}

const visibleText = (html) => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

// Green-hued colors (hue 75-170 with real saturation): seat 13 forbids them on
// these surfaces. Status red and warning orange stay.
function greenHexes(text) {
  const found = [];
  for (const [hex] of text.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)) {
    let h = hex.slice(1);
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
    const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const l = (mx + mn) / 2;
    if (mx === mn) continue;
    const d = mx - mn;
    const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    let hue = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue *= 60;
    if (hue >= 75 && hue <= 170 && s >= 0.2) found.push(hex);
  }
  return found;
}

const EXPIRES = '2026-12-24T11:17:00Z';
const EXPIRY_LINE = 'This link works until Thursday, Dec 24 at 5:17 AM Central.';
const URL_A = buildIdentityResumeUrl(TOKEN_A);

// ── 1. Copy ────────────────────────────────────────────────────────────────
await check('copy: the expiry is a Central-time date, and nothing is said when it is unknown', () => {
  assert.equal(identityLinkExpiryLine(EXPIRES), EXPIRY_LINE);
  assert.equal(identityLinkExpiryLine(null), '');
  assert.equal(identityLinkExpiryLine('not a date'), '');
  assert.match(identityNeedsLine(), /driver's license, government ID card or passport \(not expired\) and a phone with a camera\. You take a photo of your ID and a selfie\. It takes about 5 minutes\./);
  assert.equal(identityRetryReason('document_expired'), 'Your ID has expired. Use one that has not expired.');
  assert.equal(identityRetryReason('something_new'), 'The check could not be completed.', 'an unknown code is not guessed at');
});

const applicantEmails = {
  'application received (no fee)': buildApplicantEmail('Pat', { feePaid: false, verificationResumeUrl: URL_A, linkExpiresAt: EXPIRES }),
  'application received (fee paid)': buildApplicantEmail('Pat', { feePaid: true, verificationResumeUrl: URL_A, linkExpiresAt: EXPIRES }),
  'reminder, not started': buildIdentityFollowupEmail({ fullName: 'Pat Doe', stage: 'not_started', url: URL_A, esc, expiresAt: EXPIRES }).html,
  'reminder, started': buildIdentityFollowupEmail({ fullName: 'Pat Doe', stage: 'started_not_finished', url: URL_A, esc, expiresAt: EXPIRES }).html,
  'reminder, try again': buildIdentityFollowupEmail({ fullName: 'Pat Doe', stage: 'check_failed', url: URL_A, esc, expiresAt: EXPIRES, retryCode: 'selfie_face_mismatch' }).html,
  'new link': buildNewLinkEmail({ fullName: 'Pat Doe', url: URL_A, expiresAt: EXPIRES, expired: true }),
  'owner resend': buildResendEmail({ firstName: 'Pat', onboardingUrl: URL_A, expiresAt: EXPIRES }),
  'check did not pass': buildAssemblerFailEmail('Pat', 'document_expired', URL_A, EXPIRES),
};

await check('copy: every applicant email with a link says what is needed, until when it works, and has the one button', () => {
  for (const [name, html] of Object.entries(applicantEmails)) {
    const text = visibleText(html);
    assert.ok(text.includes("You need your driver's license, government ID card or passport (not expired) and a phone with a camera."), `${name}: says what is needed`);
    assert.ok(text.includes('It takes about 5 minutes.'), `${name}: says how long`);
    assert.ok(text.includes(EXPIRY_LINE) || text.includes(EXPIRY_LINE.replace('This link works', 'It works')), `${name}: states the expiry`);
    assert.ok(text.includes(IDENTITY_BUTTON_LABEL), `${name}: the Verify my ID button`);
    assert.ok(html.includes(URL_A), `${name}: the link`);
  }
});

await check('copy: no processor name, "time-limited", internal term or green in applicant copy', () => {
  const surfaces = {
    ...applicantEmails,
    'ID verified': buildApplicantVerifiedEmail('Pat'),
    'reminder texts': ['not_started', 'started_not_finished', 'check_failed'].map(stage => buildIdentityFollowupSms({ stage, url: URL_A })).join(' '),
    'ID page': read('assembler/verify-identity.html'),
  };
  for (const [name, html] of Object.entries(surfaces)) {
    const text = visibleText(html);
    assert.doesNotMatch(text, /stripe|time-limited|session|webhook|requires_input|abandoned|verification partner will|secure verification/i, `${name}: ${text.slice(0, 120)}`);
    assert.deepEqual(greenHexes(html), [], `${name} uses no green`);
  }
  for (const subject of ['Next step: verify your ID', 'Finish your ID verification', 'Please verify your ID again']) {
    assert.ok([buildIdentityFollowupEmail({ fullName: 'P D', stage: 'not_started', url: URL_A, esc }).subject,
      buildIdentityFollowupEmail({ fullName: 'P D', stage: 'started_not_finished', url: URL_A, esc }).subject,
      buildIdentityFollowupEmail({ fullName: 'P D', stage: 'check_failed', url: URL_A, esc }).subject].includes(subject), `reminder subject ${subject}`);
  }
});

await check('copy: a fee sentence only when a fee was paid', () => {
  assert.doesNotMatch(visibleText(applicantEmails['application received (no fee)']), /fee/i);
  assert.match(visibleText(applicantEmails['application received (fee paid)']), /We received your \$30\.00 application fee\./);
  assert.doesNotMatch(visibleText(applicantEmails['application received (fee paid)']), /stripe/i);
});

await check('copy: the owner email says Easer, states the fee and the ID link, and uses no green', () => {
  const base = { cleanName: 'Pat Doe', cleanEmail: 'pat@example.test', cleanPhone: '5125550123', city: 'Austin', state: 'TX', zip: '78701', yearsExperience: 3, hasTools: true, hasTransport: true, bio: 'Furniture.', servicesList: '<li>TV Mounting</li>' };
  const paid = buildOwnerEmail({ ...base, paymentIntentId: 'pi_1', feePaid: true, idLinkDelivered: true });
  const waived = buildOwnerEmail({ ...base, paymentIntentId: null, feePaid: false, idLinkDelivered: false });
  for (const html of [paid, waived]) {
    assert.doesNotMatch(visibleText(html), /\bAssembler\b/);
    assert.match(visibleText(html), /New Easer application/);
    assert.deepEqual(greenHexes(html), []);
  }
  assert.match(visibleText(paid), /Application fee: \$30\.00 paid/);
  assert.match(visibleText(paid), /ID link email: delivered/);
  assert.match(visibleText(waived), /Application fee: none/);
  assert.match(visibleText(waived), /ID link email: not delivered\. Use Resend Secure Onboarding Link on this Easer\./);
});

await check('copy: the apply success screen and the ID page say the same needs line as the emails, with no green', () => {
  const apply = read('assembler/apply.html');
  const verify = read('assembler/verify-identity.html');
  assert.ok(apply.includes(`<p id="success-needs" class="success-needs">${identityNeedsLine()}</p>`), 'apply success: the needs line, word for word');
  assert.ok(verify.includes(`<p class="hero-copy" id="hero-copy">${identityNeedsLine()}</p>`), 'ID page: the needs line, word for word');
  const successStart = apply.indexOf('function showApplicationSuccess');
  const success = apply.slice(successStart, apply.indexOf('\n  }\n', successStart));
  assert.doesNotMatch(success, /Stripe|time-limited|secure identity/i);
  assert.match(success, /result\.feeWaived\s*\?\s*'Thank you for applying\.'/, 'no fee sentence when the fee was waived');
  assert.match(success, /We received your ' \+/, 'the receipt line when a fee was paid');
  assert.match(apply, /\.alert-success \{ background: #e8f7fe; border: 1px solid #b2ebf2; color: #002b3a; \}/);
  assert.doesNotMatch(apply, /verification-complete|verify-card/, 'the unreachable "verification submitted" screen is gone');
  assert.doesNotMatch(apply, /time-limited/);
  assert.deepEqual(greenHexes(verify), []);
  assert.doesNotMatch(verify, /--teal|text-transform:\s*uppercase/, 'brand tokens are named sky; the eyebrow is sentence case');
});

// ── 2. A fresh, working link in every reminder ─────────────────────────────
await check('reminders: the link in each reminder is the applicant\'s current link with a fresh expiry, and it survives', async () => {
  const expired = applicant({ identity_resume_token_expires_at: new Date(Date.now() - 6 * HOUR).toISOString() });
  const sb = fakeSupabase({ profiles: [expired] });
  const sent = [];
  const deps = {
    sendEmail: async (message) => { sent.push(message); return { ok: true }; },
    sendSms: async (message) => { sent.push(message); return { ok: true }; },
  };
  const first = await sendIdentityReminder(sb, { profile: expired, stage: 'not_started', session: null, next: { number: 1, isLast: false } }, deps);
  assert.equal(first.ok, true);
  const row = sb.db.profiles[0];
  assert.equal(row.identity_resume_token, TOKEN_A, 'the token value is kept, so every earlier email still works');
  assert.ok(Date.parse(row.identity_resume_token_expires_at) > Date.now() + 70 * HOUR, 'the expiry moved forward');
  assert.ok(sent[0].html.includes(URL_A), 'the email carries the current link');
  assert.ok(sent[1].body.includes(URL_A), 'the text carries the current link');
  assert.ok(visibleText(sent[0].html).includes(identityLinkExpiryLine(row.identity_resume_token_expires_at)), 'the email states the new expiry');
  // A second reminder keeps the same link: the first email's button still opens.
  const second = await sendIdentityReminder(sb, { profile: { ...row }, stage: 'started_not_finished', session: null, next: { number: 2, isLast: false } }, deps);
  assert.equal(second.ok, true);
  assert.equal(sb.db.profiles[0].identity_resume_token, TOKEN_A);
  assert.ok(sent[2].html.includes(URL_A));
});

await check('reminders: an applicant with no link gets a new one in the reminder', async () => {
  const none = applicant({ identity_resume_token: null, identity_resume_token_expires_at: null });
  const sb = fakeSupabase({ profiles: [none] });
  const sent = [];
  await sendIdentityReminder(sb, { profile: none, stage: 'not_started', session: null, next: { number: 1, isLast: false } }, {
    sendEmail: async (m) => { sent.push(m); return { ok: true }; }, sendSms: async () => ({ ok: false, skipped: 'no_consent' }),
  });
  const token = sb.db.profiles[0].identity_resume_token;
  assert.match(token, /^[0-9a-f]{96}$/);
  assert.ok(sent[0].html.includes(buildIdentityResumeUrl(token)));
});

await check('reminders: a reminder that was already sent is not counted again, and a failed one is not counted', async () => {
  const sb = fakeSupabase({ profiles: [applicant()] });
  const repeat = await sendIdentityReminder(sb, { profile: applicant(), stage: 'not_started', session: null, next: { number: 1, isLast: false } }, {
    sendEmail: async () => ({ ok: true, suppressed: true, reason: 'already_sent' }), sendSms: async () => ({ ok: true, suppressed: true, reason: 'already_sent' }),
  });
  assert.equal(repeat.suppressed, true);
  const failed = await sendIdentityReminder(sb, { profile: applicant(), stage: 'not_started', session: null, next: { number: 1, isLast: false } }, {
    sendEmail: async () => ({ ok: false, error: 'provider down' }), sendSms: async () => ({ ok: false, error: 'carrier down' }),
  });
  assert.equal(failed.ok, false);
  const cron = read('api/cron/identity-followup.js');
  assert.match(cron, /governedSend\(/, 'reminders go through the send governor');
  assert.match(cron, /if \(outcome\.ok && !outcome\.suppressed\) \{\s*result\.reminded \+= 1;/, 'only a delivered reminder counts');
});

// ── 3. A dead link offers a new one, on the page ───────────────────────────
await check('page: the ID page opens a working link, states its expiry, and keeps it after the button is pressed', async () => {
  const h = harness();
  const got = await h.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(got.statusCode, 200);
  assert.equal(got.body.identityStage, 'not_started');
  assert.equal(got.body.canStart, true);
  assert.equal(got.body.needsLine, identityNeedsLine());
  assert.match(got.body.linkExpiryLine, /^This link works until \w+day, \w{3} \d{1,2} at \d{1,2}:\d{2} [AP]M Central\.$/);
  const first = await h.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.verificationUrl, 'https://verify.example.test/start');
  assert.equal(h.sb.db.profiles[0].identity_resume_token, TOKEN_A, 'pressing the button does not kill the link');
  const again = await h.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(again.statusCode, 200, 'the same email button works a second time');
  assert.equal(h.sessions.length, 2);
});

await check('page: a replaced or unknown link offers "Email me a new link"; the reason is the server\'s sentence', async () => {
  const h = harness();
  const res = await h.call({ method: 'GET', query: { token: TOKEN_B } });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'LINK_NOT_ACTIVE');
  assert.equal(res.body.error, M.linkNotActive);
  const page = read('assembler/verify-identity.html');
  assert.match(page, /data\.code === 'LINK_NOT_ACTIVE' \|\| data\.code === 'LINK_EXPIRED' \|\| data\.code === 'LINK_MISSING'\) \{\s*showLinkRequest\('Get a new link', data\.error\)/);
  assert.match(page, /body: JSON\.stringify\(\{ requestLink: true, email: email \}\)/);
  assert.match(page, /<button id="request-btn" class="btn btn-primary" type="submit">Email me a new link<\/button>/);
  assert.doesNotMatch(page, /verification'\) === 'complete'/, 'the page never decides from the URL that a check was submitted');
});

await check('page: an expired link emails a new one; if that email fails, the old link is put back and the page offers the form', async () => {
  const expiredAt = new Date(Date.now() - HOUR).toISOString();
  const h = harness({ profiles: [applicant({ identity_resume_token_expires_at: expiredAt })] });
  const res = await h.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(res.statusCode, 410);
  assert.equal(res.body.code, 'LINK_EXPIRED_RESENT');
  assert.equal(res.body.error, M.linkExpiredResent);
  const fresh = h.sb.db.profiles[0].identity_resume_token;
  assert.notEqual(fresh, TOKEN_A);
  assert.ok(h.emails[0].html.includes(buildIdentityResumeUrl(fresh)));
  assert.equal(h.emails[0].subject, 'Your new link to verify your ID');

  const down = harness({ profiles: [applicant({ identity_resume_token_expires_at: expiredAt })], emailOk: false });
  const failed = await down.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(failed.statusCode, 410);
  assert.equal(failed.body.code, 'LINK_EXPIRED');
  assert.equal(failed.body.error, M.linkExpired);
  assert.match(M.linkExpired, /Enter your email and we'll send a new one\./);
  assert.equal(down.sb.db.profiles[0].identity_resume_token, TOKEN_A, 'the old value is restored so trying again lands here again');
});

await check('self-serve: "Email me a new link" sends the current link to an open applicant, with one answer for every email', async () => {
  const expiredAt = new Date(Date.now() - 30 * HOUR).toISOString();
  const h = harness({ profiles: [applicant({ identity_resume_token_expires_at: expiredAt })] });
  const known = await h.call({ method: 'POST', body: { requestLink: true, email: 'Pat@Example.test ' } });
  const unknown = await h.call({ method: 'POST', body: { requestLink: true, email: 'nobody@example.test' } });
  assert.equal(known.statusCode, 200);
  assert.deepEqual(known.body, unknown.body, 'the answer never says whether that email applied');
  assert.equal(known.body.message, M.requestLinkSent);
  assert.equal(h.emails.length, 1, 'only the applicant on file is emailed');
  assert.equal(h.emails[0].to, 'pat@example.test');
  assert.ok(h.emails[0].html.includes(URL_A), 'the link they already have, working again');
  assert.equal(h.sb.db.profiles[0].identity_resume_token, TOKEN_A);
  assert.ok(Date.parse(h.sb.db.profiles[0].identity_resume_token_expires_at) > Date.now() + 70 * HOUR);
});

await check('self-serve: verified, closed, duplicate or rate-limited addresses get the same answer and no link', async () => {
  const verified = harness({ profiles: [applicant({ identity_verified: true, id_verification_status: 'verified' })] });
  await verified.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
  assert.equal(verified.emails.length, 1);
  assert.equal(verified.emails[0].subject, 'Your ID is verified', 'a verified applicant is told so, not sent a link');

  for (const over of [{ status: 'rejected' }, { application_status: 'approved', status: 'active' }, { account_closure_status: 'requested' }]) {
    const closed = harness({ profiles: [applicant(over)] });
    const res = await closed.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
    assert.equal(res.body.message, M.requestLinkSent);
    assert.equal(closed.emails.length, 0, `no link for ${JSON.stringify(over)}`);
  }
  const twins = harness({ profiles: [applicant(), applicant({ id: 'p2', identity_resume_token: TOKEN_B })] });
  await twins.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
  assert.equal(twins.emails.length, 0, 'two accounts on one email: nothing is sent');

  const perEmail = harness({ limits: { identity_link_email: false } });
  const limited = await perEmail.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
  assert.equal(limited.statusCode, 200);
  assert.equal(limited.body.message, M.requestLinkSent);
  assert.equal(perEmail.emails.length, 0, 'past the per-email limit nothing more is sent');

  const perIp = harness({ ipLimited: true });
  const refused = await perIp.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
  assert.equal(refused.statusCode, 429);
  assert.equal(perIp.emails.length, 0);
  assert.equal(perIp.sb.calls.filter(c => c.table === 'profiles').length, 0, 'a limited request looks nothing up');

  const bad = await harness().call({ method: 'POST', body: { requestLink: true, email: 'not-an-email' } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.error, M.requestLinkEmail);

  const limits = read('api/_ratelimit.js');
  assert.match(limits, /identity_link_ip: \{ count: 10, seconds: 3600, keyedBy: 'ip'/);
  assert.match(limits, /identity_link_email: \{ count: 3, seconds: 3600, keyedBy: 'email'/);
});

// ── 4. Restartable sessions; a check under review is never replaced ─────────
function fakeStripe(current) {
  const log = { retrieved: [], canceled: [], created: 0 };
  return {
    log,
    identity: { verificationSessions: {
      retrieve: async (id) => {
        log.retrieved.push(id);
        if (current === 'missing') { const e = new Error('No such session'); e.code = 'resource_missing'; throw e; }
        return { id, ...current };
      },
      cancel: async (id) => { log.canceled.push(id); return { id, status: 'canceled' }; },
      create: async () => { log.created += 1; return { id: `vs_new${log.created}`, url: `https://verify.example.test/vs_new${log.created}` }; },
    } },
  };
}

await check('sessions: a check that was abandoned, canceled or failed can be started again from the same link', async () => {
  for (const [label, current, cancels] of [
    ['abandoned', { status: 'requires_input', last_error: { code: 'abandoned' } }, true],
    ['failed', { status: 'requires_input', last_error: { code: 'document_expired' } }, true],
    ['canceled', { status: 'canceled' }, false],
    ['unknown to the provider', 'missing', false],
  ]) {
    const sb = fakeSupabase({ profiles: [applicant({ stripe_identity_session_id: 'vs_old' })] });
    const stripe = fakeStripe(current);
    const started = await createIdentityVerificationSession(sb, { profileId: 'p1', resumeToken: TOKEN_A, stripeClient: stripe });
    assert.equal(stripe.log.created, 1, `${label}: a new check starts`);
    assert.equal(started.verificationUrl, 'https://verify.example.test/vs_new1');
    assert.deepEqual(stripe.log.canceled, cancels ? ['vs_old'] : [], `${label}: only a session waiting on the applicant is canceled`);
    assert.equal(sb.db.profiles[0].stripe_identity_session_id, 'vs_new1');
  }
});

await check('sessions: a check being reviewed, passed or held for the owner is never replaced', async () => {
  for (const [label, profileOver, current] of [
    ['processing', {}, { status: 'processing' }],
    ['passed, webhook on its way', {}, { status: 'verified' }],
    ['held for the owner', { id_verification_status: 'failed' }, { status: 'verified' }],
  ]) {
    const sb = fakeSupabase({ profiles: [applicant({ stripe_identity_session_id: 'vs_keep', ...profileOver })] });
    const stripe = fakeStripe(current);
    await assert.rejects(
      createIdentityVerificationSession(sb, { profileId: 'p1', resumeToken: TOKEN_A, stripeClient: stripe }),
      (error) => error.code === IDENTITY_IN_REVIEW_CODE,
      label,
    );
    assert.equal(stripe.log.created, 0, `${label}: nothing new is created`);
    assert.equal(sb.db.profiles[0].stripe_identity_session_id, 'vs_keep', `${label}: the profile still points at the check`);
    assert.equal(sb.db.profiles[0].id_verification_status, profileOver.id_verification_status || 'pending', `${label}: the hold is not wiped`);
  }
  const inReview = new Error('in review'); inReview.code = IDENTITY_IN_REVIEW_CODE;
  const h = harness({ session: inReview });
  const res = await h.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, M.inReview, 'the page and the app show the server\'s sentence');
  const down = harness({ session: new Error('Stripe is not configured') });
  const failed = await down.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.error, M.cannotOpen);
  assert.ok(down.sb.db.operational_events.some(e => e.stage === 'identity_session_start'), 'the owner sees the failure in Live Ops');
});

await check('refresh: the button press refuses a replaced or expired link and never revives it', async () => {
  const sb = fakeSupabase({ profiles: [applicant({ identity_resume_token_expires_at: new Date(Date.now() - HOUR).toISOString() })] });
  await assert.rejects(refreshIdentityResumeToken(sb, sb.db.profiles[0], { expectedToken: TOKEN_A, requireUnexpired: true }), /already used or expired/);
  await assert.rejects(refreshIdentityResumeToken(sb, sb.db.profiles[0], { expectedToken: TOKEN_B }), /already used or expired/);
  assert.ok(Date.parse(sb.db.profiles[0].identity_resume_token_expires_at) < Date.now(), 'nothing was extended');
});

await check('page: a held check says what the hold email asked for, and the return page never blames a finished check', async () => {
  // Held on a name mismatch: Stripe passed the ID, the name on it is another.
  const heldStripe = { identity: { verificationSessions: {
    retrieve: async (id, opts) => ({
      id, status: 'verified', created: Math.floor(Date.now() / 1000) - 3600,
      ...(opts?.expand?.includes('verified_outputs') ? { verified_outputs: { first_name: 'Robin', last_name: 'Smith', dob: { year: 1990, month: 1, day: 1 } } } : {}),
    }),
  } } };
  const held = harness({ profiles: [applicant({ stripe_identity_session_id: 'vs_held', id_verification_status: 'failed' })], stripe: heldStripe });
  const got = await held.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(got.statusCode, 200);
  assert.equal(got.body.identityStage, 'held_for_review');
  assert.equal(got.body.canStart, false, 'no new check may replace a held one');
  assert.deepEqual(got.body.hold, identityHoldPageCopy('name_mismatch'));
  assert.deepEqual(got.body.hold, { title: 'We need your full legal name', copy: 'Reply to our email with your full legal name as it appears on your ID.' });
  assert.doesNotMatch(JSON.stringify(got.body), /Robin|Smith|1990/, 'what Stripe read off the ID never leaves the server');
  const page = read('assembler/verify-identity.html');
  assert.match(page, /showInReview\('', data\.hold \|\| null\)/, 'the page renders the server\'s hold words');

  // A link cleared because the check passed cannot be told from a replaced one:
  // on the page the check returns to, the sentence covers both.
  const gone = await harness().call({ method: 'GET', query: { token: TOKEN_B, verification: 'complete' } });
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.body.error, M.linkNotActiveAfterCheck);
  assert.match(M.linkNotActiveAfterCheck, /If you just finished the ID check, we'll email you\./);

  // The owner marked the ID verified (the link is kept) and it later expired:
  // nothing is left to do, so no new link is issued or emailed.
  const done = harness({ profiles: [applicant({ identity_verified: true, id_verification_status: 'verified', identity_resume_token_expires_at: new Date(Date.now() - HOUR).toISOString() })] });
  const shown = await done.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(shown.statusCode, 200);
  assert.equal(shown.body.identityVerified, true);
  assert.equal(shown.body.linkExpiryLine, '', 'no expiry is stated for a link that no longer works');
  assert.equal(done.emails.length, 0);
  const cleared = await done.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(cleared.body.alreadyVerified, true);
  assert.equal(done.sb.db.profiles[0].identity_resume_token, null, 'the finished link is cleared');

  // Verified, but the agreement on file is not the current one: the self-serve
  // link is the agreement link, in the agreement's words.
  const agreement = harness({ profiles: [applicant({ identity_verified: true, id_verification_status: 'verified', contractor_agreement_version: '2026-01-01' })] });
  await agreement.call({ method: 'POST', body: { requestLink: true, email: 'pat@example.test' } });
  assert.equal(agreement.emails.length, 1);
  assert.equal(agreement.emails[0].subject, 'Your link to sign the contractor agreement');
  assert.match(visibleText(agreement.emails[0].html), /Here is your link to sign the contractor agreement\./);
  assert.ok(agreement.emails[0].html.includes(URL_A));
});

await check('apply: the success answer says until when the emailed link works, and never carries the link', () => {
  const apply = read('api/assembler/apply.js');
  assert.match(apply, /idLinkExpiryLine: applicantDelivered \? identityLinkExpiryLine\(identityLink\.expiresAt\) : ''/);
  const builder = apply.slice(apply.indexOf('function applicationSuccessResponse'), apply.indexOf('async function cleanupFreshApplicant'));
  assert.doesNotMatch(builder, /verificationResumeUrl|verificationUrl|identity_resume_token\b/);
  assert.match(read('assembler/apply.html'), /result\.idLinkExpiryLine \? ' ' \+ result\.idLinkExpiryLine\.replace\(\/\^This link works\/, 'It works'\)/);
});

await check('live ops: an ID held for the owner more than a day is an alert, worded by why it is held; a check that did not pass is not', async () => {
  const day = 24 * HOUR;
  const profiles = [
    applicant({ id: 'held-old', full_name: 'Bill Gray', id_verification_status: 'failed', stripe_identity_session_id: 'vs_old' }),
    applicant({ id: 'held-minor', full_name: 'Kim Young', id_verification_status: 'failed', stripe_identity_session_id: 'vs_minor' }),
    applicant({ id: 'held-blank', full_name: 'Lee Blank', id_verification_status: 'failed', stripe_identity_session_id: 'vs_blank' }),
    applicant({ id: 'held-new', full_name: 'New Hold', id_verification_status: 'failed', stripe_identity_session_id: 'vs_new' }),
    applicant({ id: 'retry', full_name: 'Try Again', id_verification_status: 'failed', stripe_identity_session_id: 'vs_retry' }),
    applicant({ id: 'closed', full_name: 'Closed Out', id_verification_status: 'failed', stripe_identity_session_id: 'vs_x', status: 'rejected' }),
  ];
  const adult = { year: 1990, month: 1, day: 1 };
  const sessions = {
    vs_old: { status: 'verified', created: Math.floor((Date.now() - 29 * day) / 1000), verified_outputs: { first_name: 'William', last_name: 'Grey', dob: adult } },
    vs_minor: { status: 'verified', created: Math.floor((Date.now() - 3 * day) / 1000), verified_outputs: { first_name: 'Kim', last_name: 'Young', dob: { year: new Date().getUTCFullYear() - 16, month: 1, day: 1 } } },
    vs_blank: { status: 'verified', created: Math.floor((Date.now() - 2 * day) / 1000), verified_outputs: { first_name: null, last_name: null, dob: adult } },
    vs_new: { status: 'verified', created: Math.floor((Date.now() - 2 * HOUR) / 1000) },
    vs_retry: { status: 'requires_input', last_error: { code: 'document_expired' }, created: Math.floor((Date.now() - 5 * day) / 1000) },
    vs_x: { status: 'verified', created: Math.floor((Date.now() - 9 * day) / 1000) },
  };
  const stripe = { identity: { verificationSessions: { retrieve: async (id, opts) => {
    const { verified_outputs: outputs, ...rest } = sessions[id];
    return { id, ...rest, ...(opts?.expand?.includes('verified_outputs') ? { verified_outputs: outputs || {} } : {}) };
  } } } };
  const sb = fakeSupabase({ profiles });
  const result = await loadHeldIdentityAlerts(sb, { stripe, nowMs: Date.now() });
  assert.equal(result.ok, true);
  assert.deepEqual(result.alerts.map(a => a.holdReason), ['name_mismatch', 'under_minimum_age', 'name_unreadable']);
  const [name, minor, blank] = result.alerts;
  assert.equal(name.type, 'identity_held');
  assert.match(name.message, /^Bill Gray: the ID check passed but is held for you since \w{3} \d{1,2}\. The name on the ID does not match the account name\. If it is the same person, press Use the name on the ID: the account name becomes the legal name on the ID and the check runs again\. If not, reject the application\. Open Easers, Waiting on ID\.$/);
  assert.match(minor.message, /The date of birth on the ID is under 18\. Reject the application\. Open Easers/);
  assert.doesNotMatch(minor.message, /Mark ID Verified|correct the account name/i, 'an ID under 18 is never offered verification');
  assert.match(blank.message, /The name on the ID could not be read\. Compare the ID photo with the legal name the applicant replies with\./);
  assert.doesNotMatch(JSON.stringify(result), /William|Grey|1990/, 'what Stripe read off the ID never leaves the server');

  // The reason cannot be read: neutral words, never a guessed one.
  const unread = await loadHeldIdentityAlerts(fakeSupabase({ profiles: [profiles[0]] }), { stripe, readHoldReason: async () => null, nowMs: Date.now() });
  assert.equal(unread.alerts[0].holdReason, null);
  assert.match(unread.alerts[0].message, /Why it is held could not be read just now\. Look at the ID check before you decide\./);
  assert.doesNotMatch(unread.alerts[0].message, /Mark ID Verified/);

  // The owner's Easers list words the same holds the same way (one owner of the words).
  const steps = await loadIdentitySteps(fakeSupabase({ profiles, notification_log: [] }), profiles, { stripe, nowMs: Date.now() });
  assert.equal(steps.get('held-minor').ownerAction, 'Reject the application.');
  assert.equal(steps.get('held-minor').sentence, identityHoldOwnerWords('under_minimum_age').sentence);
  assert.match(steps.get('held-old').ownerAction, /Use the name on the ID/);
  assert.equal(steps.get('held-blank').holdReason, 'name_unreadable');

  // The owner's email when the hold is recorded says the same action.
  const outcome = read('api/_identity-outcome.js');
  assert.match(outcome, /The Easer is not verified and cannot receive jobs\. \$\{esc\(ownerWords\.action\)\}/);
  assert.doesNotMatch(outcome, /If this is the same person, correct the account name/);

  const blind = await loadHeldIdentityAlerts(fakeSupabase({ profiles }), { stripe: null });
  assert.equal(blind.ok, false, 'a check that cannot be read is said, never shown as no alert');
  const liveOps = read('api/owner/live-ops.js');
  assert.match(liveOps, /loadHeldIdentityAlerts\(sb, \{ stripe: identityStripe, nowMs: now\.getTime\(\) \}\)/);
  assert.match(liveOps, /if \(!heldIdentity\.ok\) alerts\.push\(\{\s*type: 'live_ops_partial_data'/);
});

// ── 5. The owner sees where each applicant stands, from one list ───────────
await check('owner: the Waiting on ID count is the length of the server\'s list, and the badge is the server\'s words', () => {
  const list = read('api/assembler/list.js');
  assert.match(list, /identityStep: identitySteps\.get\(profile\.id\) \|\| null/);
  assert.match(list, /idStepWaiting: working\.filter\(a => a\.identityStep\)\.map\(a => a\.id\)/);
  const owner = read('owner/index.html');
  assert.match(owner, /<button class="tab" data-tier="idstep">Waiting on ID<\/button>/);
  assert.match(owner, /asmIdStepWaiting = Array\.isArray\(stats\.idStepWaiting\) \? stats\.idStepWaiting : \[\];/);
  assert.match(owner, /var n = c\.key === 'idstep' \? asmIdStepRows\(\)\.length/);
  assert.match(owner, /else if \(f === 'idstep'\) filtered = asmIdStepRows\(\);/);
  assert.match(owner, /: s === 'idstep' \? asmIdStepRows\(\)\.length/);
  const badge = owner.slice(owner.indexOf('function verificationBadge(a)'), owner.indexOf('function verificationBadge(a)') + 400);
  assert.match(badge, /esc\(step\.label \|\| 'Not reported'\)/, 'the label is rendered, not derived');
});

// ── 6. Review round (2026-12-22) ──────────────────────────────────────────
await check('signed in: a start with an expired stored link returns to that same link, working again', async () => {
  const expiredAt = new Date(Date.now() - 30 * HOUR).toISOString();
  const h = harness({ profiles: [applicant({ identity_resume_token_expires_at: expiredAt })], signedInAs: 'p1' });
  const started = await h.call({ method: 'POST', headers: { authorization: 'Bearer jwt' }, body: {} });
  assert.equal(started.statusCode, 200);
  assert.equal(h.sessions[0].resumeToken, TOKEN_A, 'the return link is the stored link, never a new value');
  assert.equal(h.sb.db.profiles[0].identity_resume_token, TOKEN_A, 'every emailed link keeps working');
  assert.ok(Date.parse(h.sb.db.profiles[0].identity_resume_token_expires_at) > Date.now() + 70 * HOUR, 'its expiry moved');
  // Coming back from the check on that link: the page opens, no "expired" email.
  const back = await h.call({ method: 'GET', query: { token: TOKEN_A, verification: 'complete' } });
  assert.equal(back.statusCode, 200);
  assert.equal(h.emails.length, 0);

  // No stored link at all: a first one is issued and carried into the return URL.
  const none = harness({ profiles: [applicant({ identity_resume_token: null, identity_resume_token_expires_at: null })], signedInAs: 'p1' });
  await none.call({ method: 'POST', headers: { authorization: 'Bearer jwt' }, body: {} });
  assert.match(none.sessions[0].resumeToken, /^[0-9a-f]{96}$/);
  assert.equal(none.sb.db.profiles[0].identity_resume_token, none.sessions[0].resumeToken);

  // Signing the agreement while signed in refreshes the link the same way.
  const signing = harness({ profiles: [applicant({ contractor_agreement_signed_at: null, code_of_conduct_agreed_at: null, identity_resume_token_expires_at: expiredAt })], signedInAs: 'p1' });
  const signed = await signing.call({ method: 'POST', headers: { authorization: 'Bearer jwt' }, body: { fullName: 'Pat Doe', contractorAgreementSigned: true, codeOfConductAccepted: true } });
  assert.equal(signed.statusCode, 200);
  assert.equal(signing.sessions[0].resumeToken, TOKEN_A);
  assert.ok(Date.parse(signing.sb.db.profiles[0].identity_resume_token_expires_at) > Date.now() + 70 * HOUR);

  const expiredSession = harness({ signedInAs: null });
  const refused = await expiredSession.call({ method: 'POST', headers: { authorization: 'Bearer old' }, body: {} });
  assert.equal(refused.statusCode, 401);
  assert.equal(refused.body.error, M.sessionExpired);
});

await check('reminder history: read by person, a few applicants per request; a failed read marks only its own applicants', async () => {
  const ids = Array.from({ length: IDENTITY_FOLLOWUP_READ_CHUNK * 2 + 3 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const logRows = ids.slice(0, 3).map(id => ({
    notification_key: identityFollowupDeliveryKeys(id)[0].key, recipient_user_id: id, notification_type: 'identity_resume_followup',
    channel: 'email', status: 'sent', sent_at: '2026-12-20T15:17:05Z',
  }));
  const sb = fakeSupabase({ notification_log: logRows });
  const history = await loadIdentityFollowups(sb, ids);
  const reads = sb.calls.filter(c => c.table === 'notification_log');
  assert.equal(reads.length, 3, `${ids.length} applicants in requests of ${IDENTITY_FOLLOWUP_READ_CHUNK}`);
  assert.ok(reads.every(c => c.filters.includes('recipient_user_id in') && !c.filters.some(f => f.startsWith('notification_key'))), 'by person, never a URL of hashed keys');
  assert.equal(history.get(ids[0]).count, 1);
  assert.equal(history.get(ids[ids.length - 1]).count, 0);

  // The second request fails: those applicants are unreadable, the rest are counted.
  let n = 0;
  const flaky = { from(table) {
    const b = fakeSupabase({ notification_log: logRows }).from(table);
    const then = b.then.bind(b);
    b.then = (resolve, reject) => { n += 1; return n === 2 ? Promise.resolve({ data: null, error: { message: 'Bad Request' } }).then(resolve, reject) : then(resolve, reject); };
    return b;
  } };
  const partial = await loadIdentityFollowups(flaky, ids);
  assert.equal(partial.get(ids[0]).count, 1);
  assert.equal(partial.get(ids[IDENTITY_FOLLOWUP_READ_CHUNK]).unreadable, true);
  assert.equal(partial.get(ids[IDENTITY_FOLLOWUP_READ_CHUNK]).count, null, 'never counted as zero');
  assert.equal(partial.get(ids[ids.length - 1]).unreadable, undefined);

  const cron = read('api/cron/identity-followup.js');
  assert.match(cron, /const history = followups\.get\(profile\.id\);\s*if \(!history \|\| history\.unreadable\) \{\s*result\.failed\.push/, 'the cron skips and reports only those applicants');
  const followupSrc = read('api/_identity-followup.js');
  assert.match(followupSrc, /\.in\('recipient_user_id', chunk\)/);
});

await check('sessions: two presses at once find the same check and get the same new session; a final check never restarts', async () => {
  const sb = fakeSupabase({ profiles: [applicant({ stripe_identity_session_id: 'vs_old' })] });
  const byKey = new Map();
  const keys = [];
  const stripe = { identity: { verificationSessions: {
    retrieve: async (id) => ({ id, status: 'requires_input', last_error: { code: 'abandoned' } }),
    cancel: async (id) => ({ id, status: 'canceled' }),
    create: async (params, options) => {
      keys.push(options?.idempotencyKey);
      if (!byKey.has(options?.idempotencyKey)) byKey.set(options?.idempotencyKey, { id: `vs_new${byKey.size + 1}`, url: `https://verify.example.test/vs_new${byKey.size + 1}` });
      return byKey.get(options?.idempotencyKey);
    },
  } } };
  const [phone, laptop] = await Promise.all([
    createIdentityVerificationSession(sb, { profileId: 'p1', resumeToken: TOKEN_A, stripeClient: stripe }),
    createIdentityVerificationSession(sb, { profileId: 'p1', resumeToken: TOKEN_A, stripeClient: stripe }),
  ]);
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0] === keys[1], 'one idempotency key for the same applicant, check and link');
  assert.match(keys[0], /^identity-start:p1:vs_old:[0-9a-f]{16}:\d+$/);
  assert.equal(phone.sessionId, laptop.sessionId, 'Stripe hands both the same session');
  assert.equal(sb.db.profiles[0].stripe_identity_session_id, phone.sessionId, 'the profile points at the one in use');

  const finalSb = fakeSupabase({ profiles: [applicant({ stripe_identity_session_id: 'vs_minor' })] });
  const finalStripe = fakeStripe({ status: 'requires_input', last_error: { code: 'under_supported_age' } });
  await assert.rejects(
    createIdentityVerificationSession(finalSb, { profileId: 'p1', resumeToken: TOKEN_A, stripeClient: finalStripe }),
    (error) => error.code === IDENTITY_FINAL_CODE,
  );
  assert.equal(finalStripe.log.created, 0);
  assert.deepEqual(finalStripe.log.canceled, [], 'the final check is kept, not canceled');

  const refused = harness({ session: Object.assign(new Error('final'), { code: IDENTITY_FINAL_CODE }) });
  const res = await refused.call({ method: 'POST', body: { token: TOKEN_A } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'IDENTITY_NOT_ELIGIBLE');
  assert.equal(res.body.error, 'Your ID check did not go through. Easers must be 18 or older.');
});

await check('words: every Stripe failure code has words or is one our check never asks for; under age is final everywhere', async () => {
  const sdk = readFileSync(new URL('../node_modules/stripe/esm/resources/Identity/VerificationSessions.d.ts', import.meta.url), 'utf8');
  const union = sdk.match(/type Code = ([^;]+);/);
  assert.ok(union, 'the SDK still declares LastError.Code');
  const codes = [...union[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  assert.ok(codes.includes('under_supported_age') && codes.includes('selfie_manipulated'), 'read the real enum');
  for (const code of codes) {
    const worded = IDENTITY_WORDED_CODES.includes(code);
    const notAsked = IDENTITY_NOT_ASKED_CODES.includes(code);
    assert.ok(worded !== notAsked, `${code}: worded or explicitly not asked, exactly one`);
    if (worded) assert.notEqual(identityRetryReason(code), IDENTITY_RETRY_FALLBACK, `${code} has its own words`);
  }
  assert.equal(identityRetryReason('under_supported_age'), 'Easers must be 18 or older.');
  assert.match(identityRetryReason('country_not_supported'), /U\.S\. driver's license, state ID or passport/);
  assert.match(identityRetryReason('selfie_manipulated'), /selfie/);

  // The ID page: no button, the reason in its words.
  const stripe = fakeStripe({ status: 'requires_input', last_error: { code: 'under_supported_age' }, created: Math.floor(Date.now() / 1000) });
  const h = harness({ profiles: [applicant({ stripe_identity_session_id: 'vs_minor' })], stripe });
  const got = await h.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(got.body.identityStage, 'under_age');
  assert.equal(got.body.canStart, false);
  assert.deepEqual(got.body.hold, { title: 'About your ID check', copy: 'Easers must be 18 or older.' });

  // The email when the check ends that way: the reason, no button, no "try again".
  const finalEmail = visibleText(buildAssemblerFinalEmail('Pat', 'under_supported_age'));
  assert.match(finalEmail, /Your ID check did not go through\. Easers must be 18 or older\./);
  assert.doesNotMatch(finalEmail, /Verify my ID|try again|stripe/i);
  assert.deepEqual(greenHexes(buildAssemblerFinalEmail('Pat', 'under_supported_age')), []);
  assert.match(read('api/_identity-outcome.js'), /subject: final \? 'About your ID check' : 'Please verify your ID again'/);

  // No reminders: the stage is not one the cron reminds.
  const { IDENTITY_REMINDER_STAGES } = await import('../api/_identity-followup.js');
  assert.ok(!IDENTITY_REMINDER_STAGES.includes('under_age'));
});

await check('words: the needs line names what the check accepts (any government ID card, not only a state ID)', () => {
  const onboarding = read('api/_assembler-onboarding.js');
  assert.match(onboarding, /allowed_types: \['driving_license', 'id_card', 'passport'\]/);
  assert.match(identityNeedsLine(), /driver's license, government ID card or passport \(not expired\)/);
  assert.match(identityRetryReason('document_type_not_supported'), /driver's license, government ID card or passport/);
});

await check('iPhone app: the two refusals reach Spanish users in Spanish, and the ID step names no processor', () => {
  const store = read('mobile/ios/App/App/EaserStore.swift');
  const views = read('mobile/ios/App/App/EaserViews.swift');
  const es = JSON.parse(read('mobile/ios/Localization/es.json')).strings;
  assert.match(store, /case "IDENTITY_IN_REVIEW":\s*return Banner\(text: String\(localized: "We're checking your ID\. We'll email you when it's done\."\)/);
  assert.match(store, /case "IDENTITY_NOT_ELIGIBLE":\s*return Banner\(text: String\(localized: "Your ID check did not go through\. Easers must be 18 or older\."\)/);
  assert.equal(M.inReview, "We're checking your ID. We'll email you when it's done.", 'the app says what the server says');
  assert.equal(M.notEligible, 'Your ID check did not go through. Easers must be 18 or older.');
  for (const key of ["We're checking your ID. We'll email you when it's done.", 'Your ID check did not go through. Easers must be 18 or older.', 'Agreement signed. Next, verify your ID.', identityNeedsLine()]) {
    assert.ok(es[key], `Spanish for: ${key}`);
  }
  assert.ok(views.includes(`String(localized: "${identityNeedsLine()}")`), 'the ID step says the same needs line as the emails');
  assert.doesNotMatch(store + views, /verify your identity with Stripe|selfie check with Stripe/);
});

// ── 7. The owner's resend keeps the link (owner, 2026-12-22) ───────────────
// Production: the resend replaced the link, so the application email, every
// reminder and every earlier resend died, and an applicant who missed one
// email and opened another days later found it expired (72-hour links).
const DAY = 24 * HOUR;
const RESEND_ID = 'c0ffee00-0000-4000-8000-000000000001';
const resendApplicant = (over = {}) => applicant({ id: RESEND_ID, application_fee_paid: true, ...over });

function resendHarness({ profiles = [resendApplicant()], delivery = { ok: true, logged: true }, owner = true, limited = false } = {}) {
  const sb = fakeSupabase({ profiles, operational_events: [] });
  const emails = [];
  const activity = [];
  const handler = createResendHandler({
    getSupabase: () => sb,
    verifyOwner: () => owner,
    rateLimitKey: async () => !limited,
    logActivity: async (_sb, entry) => { activity.push(entry); return { ok: true }; },
    sendEmail: async (message) => {
      emails.push(message);
      if (delivery instanceof Error) throw delivery;
      return typeof delivery === 'function' ? delivery(message, sb) : delivery;
    },
  });
  const resend = async (body = { assemblerId: RESEND_ID }) => { const res = fakeRes(); await handler({ method: 'POST', headers: {}, query: {}, body }, res); return res; };
  // The ID page on the same database: what an earlier email's button opens.
  const page = createVerificationLinkHandler({
    getSupabase: () => sb,
    getUser: async () => ({ data: { user: null }, error: new Error('no session') }),
    sendEmail: async (message) => { emails.push(message); return { ok: true }; },
    checkLimit: async () => ({ ok: true }),
    limitOrRespond: async () => true,
    createIdentityVerificationSession: async () => ({ verificationUrl: 'https://verify.example.test/start' }),
    stripe: () => null,
  });
  const open = async (token) => { const res = fakeRes(); await page({ method: 'GET', headers: {}, query: { token } }, res); return res; };
  return { sb, emails, activity, resend, open, row: () => sb.db.profiles[0] };
}

function assertNear(iso, expectedMs, label) {
  assert.ok(Math.abs(Date.parse(iso) - expectedMs) < 60_000, `${label}: ${iso}`);
}

await check('link lifetime: 7 days by default; the setting can only shorten it, held between 1 hour and 7 days', async () => {
  assert.equal(IDENTITY_RESUME_TOKEN_DEFAULT_TTL_HOURS, 168);
  const ttlWith = async (value) => {
    const saved = process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS;
    if (value === undefined) delete process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS; else process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS = value;
    try {
      // A fresh copy of the module, read with this setting.
      return (await import(`../api/_assembler-onboarding.js?ttl=${encodeURIComponent(String(value))}`)).IDENTITY_RESUME_TOKEN_TTL_MS;
    } finally {
      if (saved === undefined) delete process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS; else process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS = saved;
    }
  };
  assert.equal(await ttlWith(undefined), 7 * DAY, 'no setting: 7 days');
  assert.equal(await ttlWith('24'), DAY, 'the setting can shorten it');
  assert.equal(await ttlWith('1000'), 7 * DAY, 'never past 7 days');
  assert.equal(await ttlWith('0'), HOUR, 'never under an hour');
  assert.equal(await ttlWith('not a number'), 7 * DAY, 'an unreadable setting is the default');
  if (!process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS) assert.equal(IDENTITY_RESUME_TOKEN_TTL_MS, 7 * DAY);
});

/** "Emails sent to this applicant since <created_at in Central> have the same link." */
const sinceLine = (createdAt) => {
  const since = identityLinkExpiry(createdAt);
  return `Emails sent to this applicant since ${since.day} at ${since.time} Central have the same link.`;
};
const untilLine = (expiresAt) => identityLinkExpiryLine(expiresAt, { subject: 'The link' });

await check('owner resend: the link the applicant already has is emailed, works 7 days, and an email sent since it was made still opens', async () => {
  const h = resendHarness();
  const res = await h.resend();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(h.row().identity_resume_token, TOKEN_A, 'the link value is kept');
  assert.equal(h.row().identity_resume_token_created_at, '2026-12-01T12:00:00Z', 'nothing new was issued');
  assertNear(h.row().identity_resume_token_expires_at, Date.now() + 7 * DAY, 'the expiry is 7 days from now');
  assert.equal(h.emails.length, 1);
  assert.equal(h.emails[0].to, 'pat@example.test');
  assert.equal(h.emails[0].subject, 'Your link to verify your ID');
  assert.ok(h.emails[0].html.includes(URL_A), 'the same link as the application email and every reminder');
  assert.ok(visibleText(h.emails[0].html).includes(identityLinkExpiryLine(h.row().identity_resume_token_expires_at)), 'the email states the new expiry');
  assert.equal(res.body.sameLink, true);
  assert.equal(res.body.linkExpiresAt, h.row().identity_resume_token_expires_at);
  assert.equal(res.body.message, `The onboarding link was emailed. ${sinceLine('2026-12-01T12:00:00Z')} ${untilLine(h.row().identity_resume_token_expires_at)}`);
  assert.match(res.body.message, /since Tuesday, Dec 1 at 6:00 AM Central have the same link\./, 'from when, read from the link, in Central time');
  assert.match(res.body.message, /The link works until \w+day, \w{3} \d{1,2} at \d{1,2}:\d{2} [AP]M Central\.$/, 'the owner is told until when, in Central time');
  const opened = await h.open(TOKEN_A);
  assert.equal(opened.statusCode, 200, "the application email's button still opens the ID page");
  assert.equal(h.activity.at(-1).eventType, 'easer_onboarding_link_reissued');
  assert.ok(h.activity.at(-1).description.endsWith(res.body.message), 'the activity log says what the owner was told');
});

await check('owner resend: a link replaced after the application (Brian F., Dec 22) is never called "every earlier email"', async () => {
  // The pre-#568 reminder replaced each waiting applicant's link at 15:17 UTC
  // on Dec 22 and sent nothing; the application email and earlier resends
  // carry values that no longer open. The answer names only what is true.
  const replacedAt = '2026-12-22T15:17:00Z';
  const h = resendHarness({ profiles: [resendApplicant({ identity_resume_token_created_at: replacedAt })] });
  const res = await h.resend();
  assert.equal(res.statusCode, 200);
  assert.equal(h.row().identity_resume_token, TOKEN_A);
  assert.equal(res.body.message, `The onboarding link was emailed. Emails sent to this applicant since Tuesday, Dec 22 at 9:17 AM Central have the same link. ${untilLine(h.row().identity_resume_token_expires_at)}`);
  assert.doesNotMatch(res.body.message, /earlier emails|keep working|work again|again/i, 'no claim the server did not read');
});

await check('owner resend: an expired link comes back with the same value and a fresh 7-day expiry', async () => {
  const h = resendHarness({ profiles: [resendApplicant({ identity_resume_token_expires_at: new Date(Date.now() - 30 * HOUR).toISOString() })] });
  const res = await h.resend();
  assert.equal(res.statusCode, 200);
  assert.equal(h.row().identity_resume_token, TOKEN_A);
  assertNear(h.row().identity_resume_token_expires_at, Date.now() + 7 * DAY, 'revived for 7 days');
  assert.equal(res.body.message, `The onboarding link was emailed. ${sinceLine('2026-12-01T12:00:00Z')} ${untilLine(h.row().identity_resume_token_expires_at)}`);
  const opened = await h.open(TOKEN_A);
  assert.equal(opened.statusCode, 200, 'an email sent since the link was made opens the ID page, not "expired"');
  assert.equal(h.emails.length, 1, 'no "your link expired" email follows');
});

await check('owner resend: an applicant with no link gets a first one, and nothing is said about earlier emails', async () => {
  const h = resendHarness({ profiles: [resendApplicant({ identity_resume_token: null, identity_resume_token_created_at: null, identity_resume_token_expires_at: null })] });
  const res = await h.resend();
  assert.equal(res.statusCode, 200);
  const token = h.row().identity_resume_token;
  assert.match(token, /^[0-9a-f]{96}$/);
  assertNear(h.row().identity_resume_token_expires_at, Date.now() + 7 * DAY, 'a first link works 7 days');
  assert.ok(h.emails[0].html.includes(buildIdentityResumeUrl(token)));
  assert.equal(res.body.sameLink, false);
  assert.equal(res.body.message, `The onboarding link was emailed. ${untilLine(h.row().identity_resume_token_expires_at)}`);
  assert.doesNotMatch(res.body.message, /Emails sent|earlier/i, 'no claim about emails that had no working link');
  // A legacy link with no recorded start: kept, and no "since" is invented.
  const legacy = resendHarness({ profiles: [resendApplicant({ identity_resume_token_created_at: null })] });
  const legacyRes = await legacy.resend();
  assert.equal(legacy.row().identity_resume_token, TOKEN_A);
  assert.equal(legacyRes.body.message, `The onboarding link was emailed. ${untilLine(legacy.row().identity_resume_token_expires_at)}`);
});

await check('owner resend: a failed email is a 502 that says why; the link value never changes and the moved expiry stays', async () => {
  for (const [label, delivery, words, retry] of [
    ['provider refused', { ok: false, error: 'Email provider rejected the send (HTTP 422).', retryScheduled: false }, 'The email service refused it.', false],
    ['retry scheduled', { ok: false, error: 'Email provider rejected the send (HTTP 503).', retryScheduled: true }, 'The email service did not confirm it. It will be tried again automatically in a few minutes.', true],
    ['timed out', { ok: false, error: 'The operation was aborted due to timeout', retryScheduled: true }, 'The email service did not confirm it. It will be tried again automatically in a few minutes.', true],
    ['blocked', { ok: true, suppressed: true, reason: 'blocked' }, 'This address is on your block list.', false],
    ['not set up', { ok: false, error: 'Email provider is not configured.' }, 'Email sending is not set up.', false],
    ['threw', new Error('network'), 'The reason is unknown.', false],
  ]) {
    const h = resendHarness({ delivery });
    const res = await h.resend();
    assert.equal(res.statusCode, 502, label);
    const expires = h.row().identity_resume_token_expires_at;
    assert.equal(res.body.error, `The onboarding email was not delivered. ${words} ${sinceLine('2026-12-01T12:00:00Z')} ${untilLine(expires)}`, label);
    assert.equal(res.body.retryScheduled, retry, `${label}: the owner is told whether it will be tried again`);
    assert.equal(h.row().identity_resume_token, TOKEN_A, `${label}: the link value is unchanged`);
    assertNear(expires, Date.now() + 7 * DAY, `${label}: the moved expiry stays, so a retry the email service scheduled still matches`);
    assert.equal(h.sb.calls.filter(c => c.table === 'profiles' && c.op === 'update').length, 1, `${label}: one write, the refresh; nothing is put back`);
    assert.doesNotMatch(res.body.error, /HTTP|provider|aborted|network/i, `${label}: no raw service text reaches the owner`);
    assert.equal(h.activity.at(-1).eventType, 'easer_onboarding_link_delivery_failed', `${label}: the failure is in the owner's activity`);
    assert.ok(h.activity.at(-1).description.endsWith(res.body.error), `${label}: the activity says what the owner was told`);
  }
  // An expired link the owner tried to revive stays revived: the reminder
  // already in that inbox opens instead of starting the expired-link path.
  const expired = resendHarness({ profiles: [resendApplicant({ identity_resume_token_expires_at: new Date(Date.now() - 30 * HOUR).toISOString() })], delivery: { ok: false, error: 'Email provider rejected the send (HTTP 500).', retryScheduled: true } });
  assert.equal((await expired.resend()).statusCode, 502);
  assert.equal((await expired.open(TOKEN_A)).statusCode, 200, 'an email already in the inbox opens');
  assert.equal(expired.emails.length, 1, 'and no "expired" email follows');

  const none = resendHarness({ profiles: [resendApplicant({ identity_resume_token: null, identity_resume_token_created_at: null, identity_resume_token_expires_at: null })], delivery: { ok: false, error: 'Email provider rejected the send (HTTP 422).' } });
  const noneRes = await none.resend();
  assert.equal(noneRes.statusCode, 502);
  assert.equal(noneRes.body.error, 'The onboarding email was not delivered. The email service refused it.', 'nothing is claimed about a link nobody has');

  assert.equal(deliveryFailureWords({ ok: true, suppressed: true, reason: 'already_sent' }), 'The same email was already sent.');
  assert.equal(deliveryFailureWords({ ok: false, skipped: 'recipient_changed', error: 'Easer status changed; stale notification cancelled.' }), "The applicant's account changed while it was sending. Press Resend again.");
  assert.equal(deliveryFailureWords(undefined), 'The reason is unknown.');
  assert.equal(resendFailureMessage({ delivery: { reason: 'blocked', ok: true, suppressed: true }, sameLink: false, createdAt: null, expiresAt: EXPIRES }), 'The onboarding email was not delivered. This address is on your block list.');
});

await check('owner resend: every refusal is unchanged, and none touches the link or sends anything', async () => {
  for (const [label, over, code, words] of [
    ['approved', { status: 'active', application_status: 'approved' }, 409, /^This application is already approved\. Onboarding links go only to open applications\.$/],
    ['rejected', { status: 'rejected', application_status: 'rejected' }, 409, /^This application was rejected\. Onboarding links go only to open applications\.$/],
    ['closure', { account_closure_status: 'requested' }, 409, /^This Easer has an account-closure request\. Resolve it before onboarding\.$/],
    ['fee', { application_fee_paid: false }, 409, /^Application fee truth requires owner reconciliation before onboarding can continue\.$/],
    ['complete', { identity_verified: true, id_verification_status: 'verified' }, 409, /^Identity and the current agreement are already complete\./],
    ['no email', { email: '' }, 409, /^The pending Easer has no valid delivery email\.$/],
    ['not an Easer', { role: 'customer' }, 404, /^Easer not found\.$/],
  ]) {
    const prior = resendApplicant(over);
    const h = resendHarness({ profiles: [prior] });
    const res = await h.resend();
    assert.equal(res.statusCode, code, label);
    assert.match(res.body.error, words, label);
    assert.equal(h.emails.length, 0, `${label}: nothing sent`);
    assert.deepEqual(h.row(), prior, `${label}: the profile is untouched`);
  }
  assert.equal((await resendHarness({ owner: false }).resend()).statusCode, 401);
  assert.equal((await resendHarness().resend({ assemblerId: 'p1' })).statusCode, 400);
  assert.equal((await resendHarness({ limited: true }).resend()).statusCode, 429);
});

await check('owner resend: an applicant who must sign the updated agreement gets the same link in the agreement\'s words', async () => {
  const h = resendHarness({ profiles: [resendApplicant({ identity_verified: true, id_verification_status: 'verified', contractor_agreement_version: '2026-01-01' })] });
  const res = await h.resend();
  assert.equal(res.statusCode, 200);
  assert.equal(h.row().identity_resume_token, TOKEN_A);
  assert.equal(h.emails[0].subject, 'Sign the updated contractor agreement');
  assert.match(visibleText(h.emails[0].html), /here is your link to sign the updated contractor agreement\./);
});

await check('owner resend: the email, the owner\'s confirm and the toast state only what the server read', () => {
  for (const html of [buildResendEmail({ firstName: 'Pat', onboardingUrl: URL_A, expiresAt: EXPIRES }), buildResendEmail({ firstName: 'Pat', onboardingUrl: URL_A, expiresAt: EXPIRES, agreementOnly: true })]) {
    assert.doesNotMatch(visibleText(html), /new link|no longer work|earlier email|stop working/i);
  }
  assert.equal(resendSuccessMessage({ sameLink: true, createdAt: '2026-12-22T15:17:00Z', expiresAt: EXPIRES }), 'The onboarding link was emailed. Emails sent to this applicant since Tuesday, Dec 22 at 9:17 AM Central have the same link. The link works until Thursday, Dec 24 at 5:17 AM Central.');
  assert.equal(resendSuccessMessage({ sameLink: false, createdAt: '2026-12-22T15:17:00Z', expiresAt: EXPIRES }), 'The onboarding link was emailed. The link works until Thursday, Dec 24 at 5:17 AM Central.');
  const owner = read('owner/index.html');
  const fn = owner.slice(owner.indexOf('window.resendEaserOnboarding = async function'), owner.indexOf('window.asmAction = async function'));
  const confirmText = (fn.match(/confirm\('([^']*)'\)/) || [])[1];
  assert.equal(confirmText, 'Email the onboarding link to this applicant?', 'the confirm asks; the facts come from the server after the send');
  assert.doesNotMatch(confirmText, /\d|day|hour|earlier|keep working|stop working|previous link/i, 'no lifetime or claim the browser cannot know');
  assert.match(fn, /toast\(data\.message \|\| /, "the toast is the server's sentence");
  assert.match(fn, /response\.json\(\)\.catch\(/, 'a body that is not JSON is never shown as a parser error');
  // One name for one link across email and app (seat 15): the notice names neither "setup" nor "verification".
  assert.match(read('api/assembler/notifications.js'), /easer_onboarding_link_reissued: notice\('Link emailed', 'Your link to finish your application was emailed to you\.'/);
});

await check('ensure: a link is kept or made first, never replaced, whatever object it is handed', async () => {
  const past = new Date(Date.now() - 30 * HOUR).toISOString();
  // An expired link handed in comes back with the same value.
  const expired = fakeSupabase({ profiles: [applicant({ identity_resume_token_expires_at: past })] });
  assert.equal(await ensureIdentityResumeToken(expired, expired.db.profiles[0]), TOKEN_A);
  assert.equal(expired.db.profiles[0].identity_resume_token, TOKEN_A);
  assertNear(expired.db.profiles[0].identity_resume_token_expires_at, Date.now() + 7 * DAY, 'its expiry moved');
  // A stale object with no token (add-easer's { id } shape) never overwrites a stored link.
  const stored = fakeSupabase({ profiles: [applicant()] });
  assert.equal(await ensureIdentityResumeToken(stored, { id: 'p1' }), TOKEN_A, 'the stored working link is used');
  assert.equal(stored.db.profiles[0].identity_resume_token, TOKEN_A);
  const storedExpired = fakeSupabase({ profiles: [applicant({ identity_resume_token_expires_at: past })] });
  await assert.rejects(ensureIdentityResumeToken(storedExpired, { id: 'p1' }), /already used or expired/);
  assert.equal(storedExpired.db.profiles[0].identity_resume_token, TOKEN_A, 'an expired stored link is not replaced either');
  // No link at all: a first one.
  const fresh = fakeSupabase({ profiles: [applicant({ identity_resume_token: null, identity_resume_token_created_at: null, identity_resume_token_expires_at: null })] });
  const first = await ensureIdentityResumeToken(fresh, { id: 'p1' });
  assert.match(first, /^[0-9a-f]{96}$/);
  assert.equal(fresh.db.profiles[0].identity_resume_token, first);
});

await check('expired-link reissue: a link made to work again between the read and the write is never replaced', async () => {
  const past = new Date(Date.now() - HOUR).toISOString();
  const revived = fakeSupabase({ profiles: [applicant()] });
  await assert.rejects(issueIdentityResumeToken(revived, 'p1', { expectedToken: TOKEN_A, allowExpiredExpected: true }), /already used or expired/);
  assert.equal(revived.db.profiles[0].identity_resume_token, TOKEN_A, 'a working link is not replaced');
  const still = fakeSupabase({ profiles: [applicant({ identity_resume_token_expires_at: past })] });
  assert.notEqual((await issueIdentityResumeToken(still, 'p1', { expectedToken: TOKEN_A, allowExpiredExpected: true })).token, TOKEN_A, 'a still-expired link is replaced');
  const legacy = fakeSupabase({ profiles: [applicant({ identity_resume_token_expires_at: null })] });
  assert.notEqual((await issueIdentityResumeToken(legacy, 'p1', { expectedToken: TOKEN_A, allowExpiredExpected: true })).token, TOKEN_A, 'a link with no expiry is replaced');

  // The page read the link expired; the owner's Resend moved its expiry before
  // the page's write. The page opens on the same link and emails nothing.
  const h = harness({ profiles: [applicant()] });
  const realFrom = h.sb.from;
  let stale = true;
  h.sb.from = (table) => {
    const builder = realFrom(table);
    if (table !== 'profiles') return builder;
    const single = builder.maybeSingle;
    builder.maybeSingle = async () => {
      const result = await single();
      if (!stale || !result.data) return result;
      stale = false;
      return { data: { ...result.data, identity_resume_token_expires_at: past }, error: null };
    };
    return builder;
  };
  const res = await h.call({ method: 'GET', query: { token: TOKEN_A } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(h.sb.db.profiles[0].identity_resume_token, TOKEN_A, "the link the owner just emailed still works");
  assert.equal(h.emails.length, 0, 'no "your link expired" email');
});

// The api/ tree with comments removed, so a mention in a comment is not a call.
function apiSources() {
  return readdirSync(new URL('../api/', import.meta.url), { recursive: true })
    .map(rel => String(rel).replace(/\\/g, '/'))
    .filter(rel => rel.endsWith('.js'))
    .map(rel => ({ rel: `api/${rel}`, src: read(`api/${rel}`).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '') }));
}

/** Quoted strings emptied, so a column named in a select or a filter is not a write. */
const codeOnly = (src) => src.replace(/'(?:[^'\\\n]|\\.)*'/g, "''").replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

/** The text between a call's parentheses. */
function callArgs(src, index) {
  const open = src.indexOf('(', index);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')' && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

/** An object pattern being destructured (`const { a, b } = row`): a read, not a write. */
function isDestructuring(code, index) {
  let depth = 0;
  for (let i = index + 1; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      if (depth === 0) return /^\s*=(?![=>])/.test(code.slice(i + 1, i + 8));
      depth -= 1;
    }
  }
  return false;
}

/** The body of a top-level function. */
function functionBody(src, name) {
  const start = src.search(new RegExp(`(?:export )?(?:async )?function ${name}\\(`));
  const end = src.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, `${name} is where it was`);
  return { start, end, text: src.slice(start, end) };
}

/** verification-link.js: the block that replaces an expired link the applicant opened, by email (in the source or its codeOnly form). */
function expiredLinkBlock(src) {
  const resolve = src.indexOf('async function resolveAssemblerProfile(');
  const start = src.indexOf('if (!isIdentityResumeTokenValid(profile)) {', resolve);
  const tail = src.slice(start).search(/return \{ profile, authMode: '(?:token)?', resumeToken \};\n\}/);
  const end = tail < 0 ? -1 : start + tail;
  assert.ok(resolve > 0 && start > resolve && end > start, 'verification-link.js: the expired-link block is where it was');
  return { start, end, text: src.slice(start, end) };
}

await check('guard: only a first link and an expired link the applicant opened may replace an applicant\'s link', () => {
  const sources = apiSources();
  assert.ok(sources.length > 50 && sources.some(s => s.rel === 'api/owner/resend-easer-onboarding.js'), 'read the whole api/ tree');
  const offenders = [];
  const CALL = /\b(issueIdentityResumeToken|rotateIdentityResumeToken)\s*\(/g;
  for (const { rel, src } of sources) {
    if (rel === 'api/_assembler-onboarding.js') continue;
    const mentions = [...src.matchAll(/\b(issueIdentityResumeToken|rotateIdentityResumeToken)\b/g)];
    if (!mentions.length) continue;
    const calls = [...src.matchAll(CALL)];
    if (rel === 'api/assembler/apply.js') {
      // The first link, made when the application is finalized.
      const body = functionBody(src, 'ensureFinalizationIdentityToken');
      assert.ok(calls.length > 0, 'apply.js: the first link is made in ensureFinalizationIdentityToken');
      for (const call of calls) if (call.index < body.start || call.index > body.end) offenders.push(`${rel}: ${call[1]} outside the first link`);
      continue;
    }
    if (rel === 'api/assembler/verification-link.js') {
      const block = expiredLinkBlock(src);
      assert.match(block.text, /issueIdentityResumeToken\(sb, profile\.id, \{ expectedToken: resumeToken, allowExpiredExpected: true \}\)/, 'it replaces only the expired link that was opened');
      assert.match(block.text, /sendNewLinkEmail\(deps, profile, \{ url: buildIdentityResumeUrl\(issued\.token\), expiresAt: issued\.expiresAt, expired: true \}\)/, 'and emails the replacement to the address on file');
      assert.equal(calls.length, 1, 'verification-link.js: one replacement, for an expired link');
      for (const call of calls) if (call.index < block.start || call.index > block.end) offenders.push(`${rel}: ${call[1]} outside the expired-link reissue`);
      continue;
    }
    offenders.push(`${rel}: ${[...new Set(mentions.map(m => m[1]))].join(', ')}`);
  }
  assert.deepEqual(offenders, [], `these replace an applicant's link: ${offenders.join('; ')}`);

  // Inside the module: issue is called only by rotate (its wrapper) and by
  // refresh for a first link; ensure only keeps or refreshes, so it can never
  // replace a link whatever object it is handed; replacing an expired link
  // requires it to be expired still when written.
  const onboarding = sources.find(s => s.rel === 'api/_assembler-onboarding.js').src;
  const rotateBody = functionBody(onboarding, 'rotateIdentityResumeToken');
  const refreshBody = functionBody(onboarding, 'refreshIdentityResumeToken');
  for (const call of onboarding.matchAll(CALL)) {
    if (/function\s+$/.test(onboarding.slice(Math.max(0, call.index - 16), call.index))) continue;
    const inRotate = call.index > rotateBody.start && call.index < rotateBody.end && call[1] === 'issueIdentityResumeToken';
    const inRefresh = call.index > refreshBody.start && call.index < refreshBody.end && callArgs(onboarding, call.index) === 'sb, profileId, { expectNoToken: true }';
    assert.ok(inRotate || inRefresh, `_assembler-onboarding.js: ${call[1]}(${callArgs(onboarding, call.index)})`);
  }
  assert.ok(!/rotateIdentityResumeToken\s*\(/.test(onboarding.replace(/function rotateIdentityResumeToken\(/, '')), 'nothing in the module calls rotate');
  const ensureBody = functionBody(onboarding, 'ensureIdentityResumeToken').text;
  assert.match(ensureBody, /refreshIdentityResumeToken\(sb, profile\)/);
  assert.doesNotMatch(ensureBody, /issueIdentityResumeToken|rotateIdentityResumeToken/);
  assert.match(functionBody(onboarding, 'issueIdentityResumeToken').text, /allowExpiredExpected[\s\S]*identity_resume_token_expires_at\.is\.null,identity_resume_token_expires_at\.lte\./, 'an expired link is replaced only while still expired');

  // No rotate flag anywhere; the agreement's replace option has no caller.
  for (const { rel, src } of sources) {
    assert.doesNotMatch(src, /\brotate\s*:\s*true\b/, `${rel}: rotate: true`);
    for (const call of src.matchAll(/\bensureIdentityResumeToken\s*\(/g)) {
      assert.doesNotMatch(callArgs(src, call.index), /rotate/, `${rel}: ensureIdentityResumeToken(${callArgs(src, call.index)})`);
    }
    if (rel !== 'api/_assembler-onboarding.js') assert.doesNotMatch(src, /\brotateResumeToken\b/, `${rel}: an agreement signature that replaces the link`);
  }

  // Nothing else writes a link value onto the profile: no object key, no
  // property assignment, no shorthand, no bracket write (null clears a used link).
  const WRITE = /(?<![\w.$])identity_resume_token\s*:(?!\s*null\b)|\.identity_resume_token\s*=(?![=>])|[{,]\s*identity_resume_token\s*(?=[,}])/g;
  const writes = [];
  for (const { rel, src } of sources) {
    if (rel === 'api/_assembler-onboarding.js') continue;
    for (const m of src.matchAll(/\[\s*['"`]identity_resume_token['"`]\s*\]\s*=(?![=>])/g)) writes.push(`${rel}: ${m[0]}`);
    const code = codeOnly(src);
    for (const m of code.matchAll(WRITE)) {
      if (!m[0].startsWith('.') && isDestructuring(code, m.index)) continue;
      const line = code.slice(code.lastIndexOf('\n', m.index) + 1, code.indexOf('\n', m.index)).trim();
      if (rel === 'api/assembler/verification-link.js') {
        const block = expiredLinkBlock(code);
        // The expired link put back when its replacement email did not go.
        if (m.index > block.start && m.index < block.end && line === 'identity_resume_token: resumeToken,') continue;
        // Not a write: the stored link handed to refresh, which keeps it.
        if (/refreshIdentityResumeToken\(sb, \{ \.\.\.profile, identity_resume_token: resumeToken \}\)/.test(line)) continue;
      }
      writes.push(`${rel}: ${line}`);
    }
  }
  assert.deepEqual(writes, [], `these write a link value: ${writes.join('; ')}`);
  // The widened check itself catches the forms that slipped past the first one.
  for (const sample of ['updates.identity_resume_token = token;', 'sb.from(x).update({ identity_resume_token })', "row['identity_resume_token'] = t;"]) {
    const code = codeOnly(sample);
    const caught = [...code.matchAll(WRITE)].some(m => m[0].startsWith('.') || !isDestructuring(code, m.index)) || /\[\s*['"`]identity_resume_token['"`]\s*\]\s*=(?![=>])/.test(sample);
    assert.ok(caught, `caught: ${sample}`);
  }
  assert.ok(![...codeOnly('const { identity_resume_token, ...safe } = profile;').matchAll(WRITE)].some(m => !isDestructuring(codeOnly('const { identity_resume_token, ...safe } = profile;'), m.index)), 'a destructured read is not a write');

  const resend = sources.find(s => s.rel === 'api/owner/resend-easer-onboarding.js').src;
  assert.match(resend, /link = await refreshIdentityResumeToken\(sb, profile\);/, "the owner's resend keeps the link");
  assert.doesNotMatch(resend, /issueIdentityResumeToken|rotateIdentityResumeToken|ensureIdentityResumeToken/);
  assert.doesNotMatch(resend, /\.update\(/, 'the resend writes nothing itself: no expiry put back after a failed email');
});

console.log(`applicant ID step: ${passed} checks passed`);

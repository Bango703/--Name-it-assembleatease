#!/usr/bin/env node
// Owner-written notices to Easers ("Write a notice", owner 2026-12-24).
//
// The owner asked to write their own notice to every Easer, sent to each one
// by name. This guard holds:
//   1. owner auth on every action, and the migration 154 gate (409
//      MIGRATION_154_REQUIRED, nothing saved; the built-in notices still work)
//   2. what may be saved: lengths in characters, no emojis, the audience enum,
//      each refusal with its reason; the founder-voice line warns, never blocks
//   3. the email: one per Easer, "Hi <first name>,", the owner's paragraphs
//      with every character escaped and no link built from typed text, one
//      sign-off, a plain-text part, the custom footer, no unsubscribe
//   4. the audience: the built-in exclusions (owner, demo, test, closed, no
//      email) listed by name, suspended Easers only when chosen
//   5. the send: confirmCount must equal the waiting count, a second press
//      reaches only Easers not yet sent, a delivery of one notice never counts
//      for another, a sent notice is read-only and closed, the owner timeline
//      and operational events record each press
//   6. the test copy goes to the owner's address only
//   7. wiring: migration 154, notification inventory, function time limit,
//      the panel reads the server's verdicts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.EMAIL_MIN_SEND_INTERVAL_MS = '1';
delete process.env.EMAIL_DAILY_CEILING;

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/\r\n/g, '\n'));

const custom = await import('../api/_easer-custom-notices.js');
const notices = await import('../api/_easer-notices.js');
const { renderEmail, htmlToText, ownerEmail } = await import('../api/_email.js');
const { notificationDeliveryKey } = await import('../api/_notification-policy.js');
const { createOwnerEaserCustomNoticeHandler } = await import('../api/owner/easer-custom-notice.js');
const { createOwnerEaserNoticesHandler } = await import('../api/owner/easer-notices.js');
const { fakeSb, fakeProvider } = await import('../tests/e2e/fixtures/easer-custom-notice-db.mjs');

const {
  MIGRATION_154_REQUIRED, MIGRATION_154_MESSAGE, CUSTOM_NOTICE_EMOJI_REFUSAL, CUSTOM_NOTICE_VOICE_WARNING,
  CUSTOM_NOTICE_LOCKED, CUSTOM_NOTICE_SIGNATURE, customNoticeProblems, normalizeCustomNotice, customNoticeVoiceWarning,
  customNotice, customNoticeKey, customNoticeDeliveryKey, customNoticeParagraphs,
} = custom;
const { CUSTOM_EASER_NOTICE_TYPE, CUSTOM_EASER_NOTICE_FOOTER, EASER_NOTICE_TEST_TYPE, EASER_NOTICE_SENT_EVENT, renderNotice, noticeNotificationKey } = notices;

const NOW = new Date('2026-12-24T18:00:00Z');
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function profile(n, over = {}) {
  return {
    id: u(n), role: 'assembler', status: 'active', full_name: `Easer Number${n}`, email: `easer${n}@mail.co`,
    account_closure_status: null, is_demo_account: false, ...over,
  };
}

function res() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

const ROWS = () => [
  profile(1, { full_name: 'ANA LOPEZ' }),
  profile(2, { full_name: 'Marcus Reed' }),
  profile(3, { full_name: 'Rafael Ibarra', status: 'suspended' }),
  profile(4, { full_name: 'Demo Easer', is_demo_account: true }),
  profile(5, { full_name: 'Test Easer', email: 'testeaser@assembleatease.com' }),
  profile(6, { full_name: 'Closed Account', account_closure_status: 'completed' }),
  profile(7, { full_name: 'No Email', email: null }),
  profile(8, { full_name: 'The Owner', is_owner: true }),
  profile(9, { full_name: 'Gone Away', status: 'deactivated' }),
];

function harness({ profiles = ROWS(), migrated = true, failFor, retryFor, fail = {}, over = {} } = {}) {
  const tables = { profiles, notification_log: [], easer_custom_notices: [], platform_schema_state: migrated ? [{ migration_number: 154, migration_name: 'easer_custom_notices' }] : [] };
  const sb = fakeSb(tables, { fail });
  const provider = fakeProvider(tables, { failFor, retryFor, now: NOW });
  const activity = [];
  const events = [];
  const leases = [];
  const deps = {
    getSb: () => sb,
    verify: req => req.headers?.authorization === 'Bearer ok',
    send: provider.send,
    acquireLease: async (_sb, key) => { leases.push(key); return { ok: true, token: 't' }; },
    releaseLease: async () => {},
    log: async (_sb, row) => { activity.push(row); return { ok: true }; },
    record: async (_sb, row) => { events.push(row); return { ok: true }; },
    now: () => NOW,
    checkBlock: async () => ({ blocked: false }),
    budget: async () => ({ ceiling: 1000, remaining: 1000 }),
    ...over,
  };
  const handler = createOwnerEaserCustomNoticeHandler(deps);
  async function call(method, { body, query, auth = true } = {}) {
    const r = res();
    await handler({ method, headers: auth ? { authorization: 'Bearer ok' } : {}, body, query: query || {} }, r);
    return r;
  }
  return { tables, sb, provider, activity, events, leases, handler, call, deps };
}

const draft = over => ({ action: 'save', subject: 'Holiday hours', body: 'We are open on Dec 26.\n\nOffers come in as usual.', audience: 'active', ...over });

// ── 1. Auth and the migration 154 gate ─────────────────────────────────────
{
  const h = harness();
  for (const [method, body] of [['GET'], ['POST', draft()], ['POST', { action: 'send', id: u(1), confirmCount: 1 }]]) {
    const r = await h.call(method, { body, auth: false });
    assert.equal(r.statusCode, 401, `${method} ${body?.action || ''}: owner sign-in required`);
  }
  assert.equal(h.tables.easer_custom_notices.length, 0, 'an unsigned request saves nothing');
  assert.equal(h.provider.sent.length, 0, 'an unsigned request sends nothing');

  const pre = harness({ migrated: false });
  for (const [method, body] of [['GET'], ['POST', draft()], ['POST', { action: 'preview', id: u(1) }]]) {
    const r = await pre.call(method, { body });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, MIGRATION_154_REQUIRED);
    assert.equal(r.body.error, 'Writing a notice needs database migration 154. Run it, then try again. Nothing was saved.');
  }
  assert.equal(MIGRATION_154_MESSAGE, 'Writing a notice needs database migration 154. Run it, then try again. Nothing was saved.');
  assert.ok(!pre.sb.writes.length, 'before 154 nothing is written');
  // The built-in notices never depend on the table.
  const builtIn = createOwnerEaserNoticesHandler({ ...pre.deps, audienceDeps: { isStripeConnectEnabled: () => false, loadContractorTaxYear: async () => ({ available: true, easers: [] }) } });
  const listed = res();
  await builtIn({ method: 'GET', headers: { authorization: 'Bearer ok' } }, listed);
  assert.equal(listed.statusCode, 200, 'the built-in notices keep working before 154');
  assert.equal(listed.body.notices.length, 2);

  const probeDown = harness({ fail: { platform_schema_state: true } });
  const down = await probeDown.call('GET');
  assert.equal(down.statusCode, 503, 'an unreadable migration record is not guessed');
  assert.match(down.body.error, /could not be checked/);
  console.log('PASS auth and migration 154: owner only; before 154 every action answers MIGRATION_154_REQUIRED and saves nothing');
}

// ── 2. What may be saved ────────────────────────────────────────────────────
{
  const problems = input => customNoticeProblems(normalizeCustomNotice(input)).map(p => p.message);
  assert.deepEqual(problems({ subject: ' ', body: 'x', audience: 'active' }), ['Write a subject.']);
  assert.deepEqual(problems({ subject: 'x', body: '\n\n  \n', audience: 'active' }), ['Write the message.']);
  assert.deepEqual(problems({ subject: 'a'.repeat(121), body: 'x' }), ['The subject is 121 characters. Keep it to 120 or fewer.']);
  assert.deepEqual(problems({ subject: 'a'.repeat(120), body: 'b'.repeat(5000) }), [], '120 and 5,000 characters are allowed');
  assert.deepEqual(problems({ subject: 'x', body: 'b'.repeat(5001) }), ['The message is 5,001 characters. Keep it to 5,000 or fewer.']);
  // Characters, as the database counts them, not UTF-16 units.
  assert.deepEqual(problems({ subject: '\u{1D400}'.repeat(60) + 'é'.repeat(60), body: 'x' }), [], 'a character outside the basic plane counts once');
  assert.deepEqual(problems({ subject: 'Great week \u{1F389}', body: 'x' }), [CUSTOM_NOTICE_EMOJI_REFUSAL]);
  assert.deepEqual(problems({ subject: 'x', body: 'Thanks ❤️' }), [CUSTOM_NOTICE_EMOJI_REFUSAL]);
  assert.deepEqual(problems({ subject: 'x', body: 'Go \u{1F1FA}\u{1F1F8}' }), [CUSTOM_NOTICE_EMOJI_REFUSAL], 'a flag is an emoji');
  assert.equal(CUSTOM_NOTICE_EMOJI_REFUSAL, 'Remove emojis before sending.');
  assert.deepEqual(problems({ subject: 'AssembleAtEase™ and © 2026', body: 'x' }), [], 'the TM and copyright signs are text');
  assert.deepEqual(problems({ subject: 'Austin \u2194 Round Rock \u2192 Georgetown', body: 'Call \u260E first \u26A0 \u203C \u2713 \u2605 \u2022' }), [], 'arrows, the telephone, the warning sign and bullets are text');
  assert.deepEqual(problems({ subject: 'x', body: 'Both ways \u2194\uFE0F' }), [CUSTOM_NOTICE_EMOJI_REFUSAL], 'a symbol asked to show as an emoji is one');
  assert.deepEqual(problems({ subject: 'x', body: 'Step 1\uFE0F\u20E3' }), [CUSTOM_NOTICE_EMOJI_REFUSAL], 'a keycap is an emoji');
  assert.deepEqual(problems({ subject: 'x', body: 'x', audience: 'everyone' }), ['Choose Active Easers or Active and suspended Easers.']);
  assert.equal(normalizeCustomNotice({ subject: 'a', body: 'b' }).audience, 'active', 'Active Easers is the default');
  assert.equal(normalizeCustomNotice({ subject: '  Two\nlines\t here ' }).subject, 'Two lines here', 'a subject is one line');
  assert.equal(normalizeCustomNotice({ body: '\n\nfirst  \r\nsecond\u0007\n\n' }).body, 'first\nsecond', 'line endings, trailing spaces, control characters and outer blank lines go');

  // The founder voice warns; it never blocks.
  assert.equal(customNoticeVoiceWarning({ body: 'I want to thank you.' }), CUSTOM_NOTICE_VOICE_WARNING);
  assert.equal(customNoticeVoiceWarning({ body: "Thanks all. I'm proud of this team." }), CUSTOM_NOTICE_VOICE_WARNING);
  assert.equal(customNoticeVoiceWarning({ body: 'Thanks, Travis' }), CUSTOM_NOTICE_VOICE_WARNING);
  assert.equal(customNoticeVoiceWarning({ body: 'Traffic on I-35 is heavy. We thank you.' }), null, 'I-35 is a road, not the founder');
  assert.equal(customNoticeVoiceWarning({ body: 'Thanks from Ana and I.' }), CUSTOM_NOTICE_VOICE_WARNING, '"I" at the end of a sentence');
  assert.equal(customNoticeVoiceWarning({ body: 'Ana and I, together' }), CUSTOM_NOTICE_VOICE_WARNING);
  assert.equal(customNoticeVoiceWarning({ body: 'We thank you. It is time.' }), null);
  assert.equal(CUSTOM_NOTICE_VOICE_WARNING, 'Notices are sent in the team\'s voice. Use we instead of I.');

  const h = harness();
  const refused = await h.call('POST', { body: draft({ subject: '', body: 'b'.repeat(5001) }) });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.error, 'Write a subject. The message is 5,001 characters. Keep it to 5,000 or fewer.', 'every reason, stated');
  assert.deepEqual(refused.body.problems.map(p => p.field), ['subject', 'body']);
  const emoji = await h.call('POST', { body: draft({ body: 'Have a great day \u{1F600}' }) });
  assert.equal(emoji.statusCode, 400);
  assert.equal(emoji.body.error, 'Remove emojis before sending.');
  assert.equal(h.tables.easer_custom_notices.length, 0, 'a refused save writes nothing');
  const warned = await h.call('POST', { body: draft({ body: 'I am grateful for you all.' }) });
  assert.equal(warned.statusCode, 200, 'a first-person line still saves');
  assert.equal(warned.body.notice.voiceWarning, CUSTOM_NOTICE_VOICE_WARNING);
  assert.equal(warned.body.notice.status, 'draft');
  assert.equal(warned.body.notice.editable, true);
  const list = await h.call('GET');
  assert.equal(list.body.subjectMax, 120);
  assert.equal(list.body.bodyMax, 5000);
  assert.equal(list.body.signature, 'Signed The AssembleAtEase Team.');
  assert.equal(CUSTOM_NOTICE_SIGNATURE, 'Signed The AssembleAtEase Team.');
  assert.deepEqual(list.body.audiences.map(a => [a.key, a.label]), [['active', 'Active Easers'], ['active_and_suspended', 'Active and suspended Easers']]);
  assert.equal(list.body.notices.length, 1);
  assert.equal(list.body.notices[0].sentCount, null, 'a draft has no sent figure, never a zero');
  console.log('PASS validation: lengths in characters, emojis refused, audience enum, every reason stated; the founder voice warns only');
}

// ── 3. The email ────────────────────────────────────────────────────────────
{
  const row = {
    id: u(500), subject: 'Tools <and> "parts" & more', audience: 'active', status: 'draft',
    body: 'Bring your own drill.\nCharge it the night before.\n\n<script>alert(1)</script> & <b>bold</b>\n\nDetails: https://evil.example.com/login and www.example.com',
  };
  const notice = customNotice(row);
  assert.equal(notice.notificationType, CUSTOM_EASER_NOTICE_TYPE);
  assert.equal(CUSTOM_EASER_NOTICE_TYPE, 'easer_notice_custom');
  assert.equal(notice.key, `custom-${u(500)}`);
  const doc = renderNotice(notice, { id: u(1), firstName: 'Ana', name: 'Ana Lopez', email: 'easer1@mail.co' }, { now: NOW });
  const sent = renderEmail({ html: doc.html, recipientType: 'easer', notificationType: notice.notificationType });
  assert.equal(doc.subject, row.subject, 'the subject is the owner\'s, as typed');
  assert.ok(sent.html.includes('<title>Tools &lt;and&gt; &quot;parts&quot; &amp; more</title>'), 'the subject is escaped in the document');
  assert.ok(!sent.html.includes('<script>alert'), 'no owner-typed tag reaches the html');
  assert.ok(sent.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;bold&lt;/b&gt;'), 'every owner character is escaped');
  assert.ok(!/href="[^"]*evil\.example\.com/.test(sent.html) && !/href="[^"]*www\.example\.com/.test(sent.html), 'a typed web address stays text, never a link');
  assert.ok(sent.html.includes('Bring your own drill.<br>Charge it the night before.'), 'a single line break stays a break');
  assert.equal(customNoticeParagraphs(row.body).length, 3, 'a blank line starts a paragraph');
  const firstBody = sent.html.indexOf('Hi Ana,');
  assert.ok(firstBody > 0 && firstBody < sent.html.indexOf('Bring your own drill.<br>'), 'opens with the greeting, then the message');
  // The plain-text part says the same thing in plain words.
  assert.match(sent.text, /^Hi Ana,$/m);
  assert.match(sent.text, /Bring your own drill\.\nCharge it the night before\./);
  assert.ok(sent.text.includes('<script>alert(1)</script> & <b>bold</b>'), 'the text part shows the owner\'s characters as written');
  assert.equal((sent.text.match(/The AssembleAtEase Team/g) || []).length, 1, 'one sign-off in the text part');
  assert.equal((sent.html.match(/The AssembleAtEase Team/g) || []).length, 1, 'one sign-off in the html');
  assert.ok(sent.html.indexOf('The AssembleAtEase Team') > sent.html.indexOf('www.example.com'), 'signed after the message');
  assert.ok(sent.text.includes(CUSTOM_EASER_NOTICE_FOOTER), 'the custom footer');
  assert.equal(CUSTOM_EASER_NOTICE_FOOTER, 'This notice is sent to AssembleAtEase Easers.');
  assert.doesNotMatch(sent.text, /payouts and tax forms/, 'not the built-in footer');
  assert.doesNotMatch(sent.html, /\/api\/unsubscribe/, 'an operational notice has no unsubscribe');
  assert.ok(doc.preheader.length <= 111 && doc.preheader.startsWith('Bring your own drill.'), 'the preview line is the start of the message');
  // An owner who signs off themselves gets one closing, not two.
  const signed = renderEmail({ html: renderNotice(customNotice({ ...row, body: 'See you soon.\n\nThe AssembleAtEase Team' }), { firstName: 'Ana' }).html, recipientType: 'easer', notificationType: CUSTOM_EASER_NOTICE_TYPE });
  assert.equal((signed.text.match(/The AssembleAtEase Team/g) || []).length, 1, 'a typed team closing is the sign-off');
  // No name: "Hi there,".
  assert.match(htmlToText(renderNotice(notice, { firstName: 'there' }).html), /^Hi there,$/m);
  const emailSource = await read('api/_email.js');
  const marketing = emailSource.match(/const MARKETING_NOTIFICATION_TYPES = new Set\(\[([\s\S]*?)\]\);/)[1];
  assert.ok(!marketing.includes(CUSTOM_EASER_NOTICE_TYPE), 'an operational notice, never in the marketing set');
  console.log('PASS email: greeting by first name, paragraphs escaped, no typed links, one sign-off, text part, custom footer, no unsubscribe');
}

// ── 4 + 5. Audience, send, idempotency, read-only ──────────────────────────
{
  const h = harness({ failFor: new Set([u(2)]) });
  // An unsaved composer: who it would reach.
  const who = await h.call('GET', { query: { audience: 'active' } });
  assert.equal(who.statusCode, 200);
  assert.deepEqual(who.body.audience.audience.map(r => r.name), ['Ana Lopez', 'Marcus Reed'], 'active Easers with an email, by name');
  assert.equal(who.body.audience.audienceCount, who.body.audience.audience.length, 'the count is the list');
  assert.deepEqual(Object.fromEntries(Object.entries(who.body.audience.excluded).map(([k, v]) => [k, v.map(r => r.name)])), {
    owner: ['The Owner'], demo: ['Demo Easer'], test: ['Test Easer'], noEmail: ['No Email'], closed: ['Closed Account'],
  }, 'left out by the built-in rule, each by name');
  assert.ok(!JSON.stringify(who.body).includes('@mail.co'), 'names only, never addresses');
  const wide = await h.call('GET', { query: { audience: 'active_and_suspended' } });
  assert.deepEqual(wide.body.audience.audience.map(r => r.name), ['Ana Lopez', 'Marcus Reed', 'Rafael Ibarra'], 'suspended Easers only when chosen');
  assert.equal((await h.call('GET', { query: { audience: 'all' } })).statusCode, 400);

  const saved = await h.call('POST', { body: draft({ audience: 'active_and_suspended' }) });
  const id = saved.body.notice.id;
  assert.equal(saved.body.notice.state.pendingCount, 3);
  assert.equal(saved.body.notice.state.status, 'ready');

  // confirmCount must equal what is waiting now.
  const wrong = await h.call('POST', { body: { action: 'send', id, confirmCount: 2 } });
  assert.equal(wrong.statusCode, 409);
  assert.match(wrong.body.error, /^The list changed: 3 Easers are waiting for this notice now, not 2\./);
  assert.equal(h.provider.sent.length, 0, 'a refused count sends nothing');
  assert.equal(h.tables.easer_custom_notices[0].status, 'draft', 'and leaves the draft a draft');
  const stale = await h.call('POST', { body: { action: 'send', id, confirmCount: 3, confirmUpdatedAt: '2000-01-01T00:00:00.000Z' } });
  assert.equal(stale.statusCode, 409, 'a draft changed in another window is not sent');
  assert.equal(h.provider.sent.length, 0);

  // Press 1: one email per Easer, each by first name; Marcus's mailbox fails.
  const first = await h.call('POST', { body: { action: 'send', id, confirmCount: 3, confirmUpdatedAt: saved.body.notice.updatedAt } });
  assert.equal(first.statusCode, 200);
  assert.equal(h.provider.sent.length, 3);
  const byTo = Object.fromEntries(h.provider.sent.map(m => [m.to, m]));
  for (const [to, firstName, n] of [['easer1@mail.co', 'Ana', 1], ['easer2@mail.co', 'Marcus', 2], ['easer3@mail.co', 'Rafael', 3]]) {
    const m = byTo[to];
    assert.ok(m, `${firstName} gets the notice`);
    assert.equal(typeof m.to, 'string', 'one recipient per email');
    assert.ok(m.html.includes(`Hi ${firstName},`), `${firstName}'s email greets ${firstName}`);
    assert.equal(m.subject, 'Holiday hours');
    assert.equal(m.meta.notificationType, CUSTOM_EASER_NOTICE_TYPE);
    assert.equal(m.meta.notificationKey, noticeNotificationKey(customNoticeKey(id), u(n)), 'the durable per-Easer key');
    assert.equal(m.meta.recipientUserId, u(n));
  }
  assert.equal(first.body.summary.sent, 2);
  assert.equal(first.body.summary.failed, 1);
  assert.equal(first.body.failures[0].name, 'Marcus Reed');
  let row = h.tables.easer_custom_notices[0];
  assert.equal(row.status, 'sent', 'a final failure is "cannot be sent", so nobody is waiting');
  assert.equal(row.sent_count, 2);
  assert.equal(row.cannot_send_count, 1);
  assert.equal(row.retrying_count, 0, 'a final failure is counted once, as cannot be sent, never also as retrying');
  assert.ok(row.sent_started_at && row.sent_finished_at);
  assert.equal(first.body.custom.status, 'sent');
  assert.equal(first.body.custom.editable, false);
  // Owner timeline and operational events, as the built-in notices do.
  assert.equal(h.activity.at(-1).eventType, EASER_NOTICE_SENT_EVENT);
  assert.match(h.activity.at(-1).description, /^Sent "Holiday hours" to 2 Easers; 1 failed\.$/);
  assert.equal(h.events.at(-1).route, '/api/owner/easer-custom-notice');
  assert.equal(h.events.at(-1).reason_code, 'easer_notice_send_partial');
  assert.equal(h.events.at(-1).reason_detail, customNoticeKey(id));

  // A sent notice is read-only and closed.
  const edit = await h.call('POST', { body: { ...draft({ subject: 'Changed' }), id } });
  assert.equal(edit.statusCode, 409);
  assert.equal(edit.body.error, CUSTOM_NOTICE_LOCKED);
  assert.equal(h.tables.easer_custom_notices[0].subject, 'Holiday hours', 'the sent text is unchanged');
  const again = await h.call('POST', { body: { action: 'send', id, confirmCount: 0 } });
  assert.equal(again.statusCode, 409);
  assert.match(again.body.error, /already sent/);
  const opened = await h.call('GET', { query: { id } });
  assert.equal(opened.body.notice.state.canSend, false);
  assert.equal(opened.body.notice.body, 'We are open on Dec 26.\n\nOffers come in as usual.', 'opening a sent notice shows the exact text');
  assert.deepEqual(opened.body.notice.state.sent.map(r => r.name), ['Ana Lopez', 'Rafael Ibarra'], 'sent is read back from notification_log');
  assert.deepEqual(opened.body.notice.state.notSendable.map(r => r.name), ['Marcus Reed']);
  const history = await h.call('GET');
  assert.deepEqual(history.body.notices.map(n => [n.subject, n.audienceLabel, n.status, n.progress, n.sentCount, n.retryingCount, n.cannotSendCount]),
    [['Holiday hours', 'Active and suspended Easers', 'sent', 'sent', 2, 0, 1]]);
  const outcomes = history.body.notices[0].sentCount + history.body.notices[0].retryingCount + history.body.notices[0].cannotSendCount;
  assert.equal(outcomes, 3, 'the history counts add up to the Easers in the audience, each once');
  assert.ok(history.body.notices[0].sentFinishedAt);

  // A second notice to the same Easers is not "already sent": deliveries are by key, not type.
  const second = await h.call('POST', { body: draft({ subject: 'New year schedule', audience: 'active' }) });
  assert.equal(second.body.notice.state.pendingCount, 2, 'Ana and Marcus are waiting for the new notice');
  assert.equal(second.body.notice.state.sentCount, 0, 'one notice\'s delivery never counts for another');
  console.log('PASS send: one email per Easer by first name, confirmCount checked, recorded to the timeline, a sent notice is read-only, deliveries by key');
}

// ── A press cut short resumes with only the rest ───────────────────────────
{
  const profiles = Array.from({ length: 83 }, (_, i) => profile(100 + i, { full_name: `Person ${String(i).padStart(3, '0')}` }));
  const h = harness({ profiles });
  const saved = await h.call('POST', { body: draft() });
  const id = saved.body.notice.id;
  assert.equal(saved.body.notice.state.thisPressCount, 80, 'one press sends at most 80');
  const one = await h.call('POST', { body: { action: 'send', id, confirmCount: 83 } });
  assert.equal(one.body.summary.sent, 80);
  assert.match(one.body.message, /3 not sent yet\. Press Send again to continue; nobody gets it twice\./);
  assert.equal(h.tables.easer_custom_notices[0].status, 'sending', 'still sending while Easers are waiting');
  assert.equal(h.tables.easer_custom_notices[0].sent_count, 80);
  const editMid = await h.call('POST', { body: { ...draft({ body: 'Different' }), id } });
  assert.equal(editMid.statusCode, 409, 'a notice that started sending cannot be changed');
  const two = await h.call('POST', { body: { action: 'send', id, confirmCount: 3 } });
  assert.equal(two.body.summary.sent, 3, 'the second press reaches only the 3 not yet sent');
  assert.equal(h.provider.sent.length, 83, 'nobody got it twice');
  assert.equal(new Set(h.provider.sent.map(m => m.to)).size, 83);
  assert.equal(h.tables.easer_custom_notices[0].status, 'sent');
  console.log('PASS resume: 80 per press, the next press sends only the rest, nobody twice');
}

// ── A notice never stays "sending" when nothing is left to do ─────────────
{
  // (a) The send is claimed, then the day's email count cannot be read: nothing went out.
  const refused = harness({ over: { governed: async () => { throw new Error('fuse unreadable'); } } });
  const saved = await refused.call('POST', { body: draft() });
  const id = saved.body.notice.id;
  const r = await refused.call('POST', { body: { action: 'send', id, confirmCount: 2, confirmUpdatedAt: saved.body.notice.updatedAt } });
  assert.equal(r.statusCode, 503);
  assert.match(r.body.error, /nothing was sent/);
  assert.equal(refused.provider.sent.length, 0);
  let row = refused.tables.easer_custom_notices[0];
  assert.equal(row.status, 'draft', 'a press that sent nothing hands the notice back as a draft');
  assert.equal(row.sent_started_at, null, 'and it is not listed as started');
  assert.equal(row.updated_at, saved.body.notice.updatedAt, 'with the time the owner confirmed, so the next press goes through');
  assert.equal(r.body.custom.editable, true);
  assert.equal(r.body.custom.progress, 'draft');

  // (a) The press is claimed and reaches nobody (the 24-hour limit reached inside the governor).
  const capped = harness({ over: { governed: async () => ({ stoppedBy: 'daily_ceiling', ceiling: 10 }) } });
  const s2 = await capped.call('POST', { body: draft() });
  const c = await capped.call('POST', { body: { action: 'send', id: s2.body.notice.id, confirmCount: 2, confirmUpdatedAt: s2.body.notice.updatedAt } });
  assert.equal(c.statusCode, 200);
  assert.match(c.body.message, /^0 sent\. 2 not sent yet: today's email limit/);
  assert.equal(capped.tables.easer_custom_notices[0].status, 'draft', 'reaching nobody leaves it a draft');
  assert.equal(c.body.custom.progress, 'draft');

  // (b) One email fails and is queued for retry; the retry later goes out on its own.
  const h = harness({ retryFor: new Set([u(3)]) });
  const s3 = await h.call('POST', { body: draft({ audience: 'active_and_suspended' }) });
  const nid = s3.body.notice.id;
  const press = await h.call('POST', { body: { action: 'send', id: nid, confirmCount: 3, confirmUpdatedAt: s3.body.notice.updatedAt } });
  assert.equal(press.statusCode, 200);
  assert.match(press.body.message, /^2 sent, 1 queued and retried automatically\./);
  row = h.tables.easer_custom_notices[0];
  assert.equal(row.status, 'sending', 'still sending while a retry is queued');
  assert.deepEqual([row.sent_count, row.retrying_count, row.cannot_send_count], [2, 1, 0]);
  assert.equal(press.body.custom.progress, 'retrying', 'labelled from the read-back: only the queued retry is left');
  let listed = await h.call('GET');
  assert.deepEqual(listed.body.notices.map(n => [n.status, n.progress, n.sentCount, n.retryingCount, n.cannotSendCount]), [['sending', 'retrying', 2, 1, 0]]);
  // The retry queue delivers Rafael's email.
  Object.assign(h.tables.notification_log.find(l => l.recipient_user_id === u(3)), { status: 'provider_accepted', next_attempt_at: null, sent_at: NOW.toISOString() });
  listed = await h.call('GET');
  assert.deepEqual(listed.body.notices.map(n => [n.status, n.progress, n.sentCount, n.retryingCount, n.cannotSendCount]), [['sent', 'sent', 3, 0, 0]],
    'reading the list closes it with the real figures, with nothing for the owner to do');
  assert.ok(h.tables.easer_custom_notices[0].sent_finished_at);
  const opened = await h.call('GET', { query: { id: nid } });
  assert.equal(opened.body.notice.state.canSend, false);
  assert.equal(opened.body.notice.sentCount, 3);
  assert.equal(h.provider.sent.length, 3, 'nobody got it twice');

  // (c) The function stopped after the emails went out, before it recorded anything.
  const cut = harness();
  const s4 = await cut.call('POST', { body: draft() });
  const cid = s4.body.notice.id;
  Object.assign(cut.tables.easer_custom_notices[0], { status: 'sending', sent_started_at: NOW.toISOString() });
  for (const n of [1, 2]) cut.tables.notification_log.push({ channel: 'email', notification_key: customNoticeDeliveryKey(cid, u(n)), recipient_user_id: u(n), status: 'provider_accepted', sent_at: NOW.toISOString() });
  const healed = await cut.call('GET', { query: { id: cid } });
  assert.equal(healed.body.notice.status, 'sent', 'opening it closes it');
  assert.equal(healed.body.notice.sentCount, 2);
  assert.equal(cut.tables.easer_custom_notices[0].status, 'sent');
  const again = await cut.call('GET');
  assert.equal(cut.sb.writes.filter(w => w.table === 'easer_custom_notices' && w.op === 'update').length, 1, 'a closed notice is not written again on every read');
  assert.equal(again.body.notices[0].progress, 'sent');
  console.log('PASS recovery: a press that reached nobody stays a draft; a queued retry and a cut-off press close on the next read with the real figures');
}

// ── Two windows: what is stored is what was sent ─────────────────────────────
{
  let race = null;
  const h = harness({ over: { audienceDeps: { loadDemoEaserIds: async () => { if (race) { const go = race; race = null; await go(); } return new Set(); } } } });
  const saved = await h.call('POST', { body: draft({ subject: 'Original' }) });
  const id = saved.body.notice.id;
  // The other window saves new text while this press is working out its audience.
  race = () => h.call('POST', { body: { ...draft({ subject: 'EDITED' }), id } });
  const press = await h.call('POST', { body: { action: 'send', id, confirmCount: 2, confirmUpdatedAt: saved.body.notice.updatedAt } });
  assert.equal(press.statusCode, 409);
  assert.equal(press.body.error, 'This notice was changed in another window. Review it and press Send again. Nothing was sent.');
  assert.equal(h.provider.sent.length, 0, 'the old text is never sent');
  assert.equal(h.tables.easer_custom_notices[0].status, 'draft');
  assert.equal(h.tables.easer_custom_notices[0].subject, 'EDITED');
  assert.equal(press.body.custom.subject, 'EDITED', 'the answer shows the text that is stored now');
  const next = await h.call('POST', { body: { action: 'send', id, confirmCount: 2, confirmUpdatedAt: press.body.custom.updatedAt } });
  assert.equal(next.statusCode, 200);
  assert.deepEqual(h.provider.sent.map(m => m.subject), ['EDITED', 'EDITED'], 'the emails carry the stored text');
  console.log('PASS two windows: a save during a press stops the send; the emails always carry the stored text');
}

// ── 6. Preview and test copy ────────────────────────────────────────────────
{
  const h = harness();
  const saved = await h.call('POST', { body: draft() });
  const id = saved.body.notice.id;
  const preview = await h.call('POST', { body: { action: 'preview', id } });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.sampleFirstName, 'Ana', 'previewed as the first real Easer in the audience');
  assert.equal(preview.body.note, 'Shown as Ana would receive it.');
  assert.ok(preview.body.html.includes('Hi Ana,'));
  assert.equal((preview.body.html.match(/The AssembleAtEase Team/g) || []).length, 1, 'the preview is the sent copy, signed once');
  assert.ok(preview.body.text.includes('Offers come in as usual.'), 'and carries the text part');
  const test = await h.call('POST', { body: { action: 'test', id } });
  assert.equal(test.statusCode, 200);
  assert.equal(h.provider.sent.length, 1);
  assert.equal(h.provider.sent[0].to, ownerEmail(), 'the test copy goes to the owner address only');
  assert.equal(h.provider.sent[0].subject, '[Test] Holiday hours');
  assert.equal(h.provider.sent[0].meta.notificationType, EASER_NOTICE_TEST_TYPE);
  assert.equal(h.provider.sent[0].meta.recipientUserId, undefined, 'never under an Easer\'s id');
  assert.equal(h.tables.easer_custom_notices[0].status, 'draft', 'a test copy does not start the send');
  const after = await h.call('GET', { query: { id } });
  assert.equal(after.body.notice.state.sentCount, 0, 'a test copy is never counted as sent');
  const missing = await h.call('POST', { body: { action: 'preview', id: 'not-a-uuid' } });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.error, 'Save the notice first.');
  console.log('PASS preview and test: shown as a real Easer by first name; the test copy goes to the owner only and counts for nobody');
}

// ── 7. Wiring ───────────────────────────────────────────────────────────────
{
  const sql = await read('api/migrations/154_easer_custom_notices.sql');
  for (const needle of [
    'CREATE TABLE IF NOT EXISTS public.easer_custom_notices',
    "CHECK (char_length(subject) BETWEEN 1 AND 120)",
    "CHECK (char_length(body) BETWEEN 1 AND 5000)",
    "CHECK (audience IN ('active', 'active_and_suspended'))",
    "DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent'))",
    'revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)',
    'retrying_count     INTEGER CHECK (retrying_count IS NULL OR retrying_count >= 0)',
    'ALTER TABLE public.easer_custom_notices ENABLE ROW LEVEL SECURITY;',
    'REVOKE ALL ON TABLE public.easer_custom_notices FROM PUBLIC, anon, authenticated;',
    "VALUES (154, 'easer_custom_notices')",
    'ON CONFLICT (migration_number) DO NOTHING;',
    "NOTIFY pgrst, 'reload schema';",
  ]) assert.ok(sql.includes(needle), `migration 154: ${needle}`);
  const inventory = new Set((await read('docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt')).split('\n').map(s => s.trim()).filter(Boolean));
  assert.ok(inventory.has(CUSTOM_EASER_NOTICE_TYPE), 'the custom type is in the notification inventory');
  const vercel = JSON.parse(await read('vercel.json'));
  assert.equal(vercel.functions['api/owner/easer-custom-notice.js']?.maxDuration, 300, 'a long send has time to finish its per-press cap');
  const src = await read('api/owner/easer-custom-notice.js');
  assert.match(src, /engine\.sendNotice\(/, 'custom notices send through the built-in engine (governor, leases, cap)');
  assert.doesNotMatch(src, /governed\(|acquireLease\(/, 'no second send loop');
  assert.equal(customNoticeDeliveryKey(u(500), u(1)), notificationDeliveryKey('email', `user:${u(1)}`, `easer-notice:custom-${u(500)}:${u(1)}`), 'the read-back key is the key sendEmail stores');

  const panel = await read('owner/assets/easer-notices.js');
  assert.match(panel, /\/api\/owner\/easer-custom-notice/, 'the panel talks to the custom endpoint');
  assert.match(panel, /MIGRATION_154_REQUIRED/, 'the panel shows the server\'s migration sentence');
  assert.match(panel, /voiceWarning/, 'the voice warning is the server\'s');
  assert.match(panel, /\.signature/, 'the signed line is the server\'s');
  assert.doesNotMatch(panel, /\.filter\(/, 'the panel never rebuilds a list of its own');
  assert.doesNotMatch(panel, /Extended_Pictographic|Emoji_Presentation|Travis/, 'no copy of the server\'s rules in the browser');
  assert.match(panel, /customStatus\(/, 'the status pill is the server\'s progress verdict');
  assert.doesNotMatch(panel, /sending: \{ label: 'Partly sent'/, 'a started notice is never labelled from its stored status alone');
  const html = await read('owner/index.html');
  assert.match(html, /id="easer-custom-notice"/, 'the composer has its place on the Easer Notices screen');
  assert.match(html, /id="easer-notices-history"/, 'and the sent notices list');
  const pkg = JSON.parse(await read('package.json'));
  assert.match(pkg.scripts['test:launch:recent'], /(?:^| && )node scripts\/test-easer-custom-notice\.mjs(?: && |$)/, 'wired in test:launch:recent');
  console.log('PASS wiring: migration 154, inventory, function time limit, one send engine, panel renders server verdicts');
}

console.log('Easer custom notices: PASS');

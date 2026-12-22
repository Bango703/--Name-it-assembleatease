#!/usr/bin/env node
// Owner-sent one-time Easer notices (engagement program PR A, 2026-12-22).
//
// The holiday payout-dates note had to reach Easers before Dec 24 and the
// January tax note must reach every Easer paid through Stripe in 2026. Both go
// out from the owner dashboard, once per Easer, through the send governor, in
// the new layout. This guard holds:
//   1. the registry shape (and that every type is in the notification inventory)
//   2. the audience rules (demo, test, closed and email-less accounts left out)
//   3. idempotency: a second press sends only to Easers not yet sent
//   4. the governor: paced, capped per press, stopped by the 24-hour ceiling
//   5. the copy: dates and threshold correct, no emojis, no founder name, no
//      "you must", no payment-processor mechanics, footer present, every
//      value escaped, the one sign-off exactly once
//   6. the owner endpoint: auth, preview, test copy to the owner only, refusals
//      that state their reason, activity + operational event on every send.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.EMAIL_MIN_SEND_INTERVAL_MS = '5';
delete process.env.EMAIL_DAILY_CEILING;

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/\r\n/g, '\n'));

const notices = await import('../api/_easer-notices.js');
const layout = await import('../api/_email-layout.js');
const { renderEmail, htmlToText, EMAIL_SIGN_OFF_SLOT } = await import('../api/_email.js');
const { createOwnerEaserNoticesHandler, PER_RUN_CAP } = await import('../api/owner/easer-notices.js');
const { necThresholdCents } = await import('../api/owner/_contractor-tax.js');
const { NOTIFICATION_SUCCESS_STATUSES } = await import('../api/_notification-policy.js');

const {
  EASER_NOTICES, findNotice, selectAudience, isTestEaserAccount, renderNotice, noticeWindow,
  noticeNotificationKey, HOLIDAY_2026_CLOSURES, TAX_FORMS_BY, TAX_DETAILS_BY, TAX_YEAR, EASER_NOTICE_FOOTER,
  EASER_NOTICE_TEST_TYPE, EASER_NOTICE_SENT_EVENT, undeliverableReason,
} = notices;

const HOLIDAY = findNotice('holiday-payout-dates-2026');
const TAX = findNotice('tax-details-2026');
const OPEN_NOW = new Date('2026-12-22T18:00:00Z');
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ── A small in-memory Supabase: enough of the query builder for these paths ──
function fakeSb(tables) {
  const calls = [];
  const rowsOf = name => (typeof tables[name] === 'function' ? tables[name]() : (tables[name] || []));
  function match(row, [op, col, val]) {
    const v = row[col];
    if (op === 'eq') return v === val;
    if (op === 'in') return val.includes(v);
    if (op === 'gte') return String(v ?? '') >= String(val);
    if (op === 'lt') return String(v ?? '') < String(val);
    return true;
  }
  return {
    calls,
    from(table) {
      const q = { table, filters: [], opts: null, cols: '' };
      const b = {
        select(cols, opts) { q.cols = String(cols || ''); q.opts = opts || null; return b; },
        eq(c, v) { q.filters.push(['eq', c, v]); return b; },
        in(c, v) { q.filters.push(['in', c, v]); return b; },
        gte(c, v) { q.filters.push(['gte', c, v]); return b; },
        lt(c, v) { q.filters.push(['lt', c, v]); return b; },
        not() { return b; },
        order() { return b; },
        limit() { return b; },
        insert(row) { (tables[table] = rowsOf(table)).push(row); q.insert = row; return b; },
        then(resolve, reject) {
          calls.push(q);
          if (tables.__fail?.[table]) return Promise.resolve({ data: null, error: { message: 'down' } }).then(resolve, reject);
          const missing = (tables.__missingColumns?.[table] || []).find(c => q.cols.includes(c));
          if (missing) return Promise.resolve({ data: null, error: { code: '42703', message: `column ${table}.${missing} does not exist` } }).then(resolve, reject);
          const rows = rowsOf(table).filter(row => q.filters.every(f => match(row, f)));
          const out = q.opts?.head ? { count: rows.length, error: null } : { data: rows, error: null };
          return Promise.resolve(out).then(resolve, reject);
        },
      };
      return b;
    },
  };
}

function profile(n, over = {}) {
  return {
    id: u(n), role: 'assembler', status: 'active', full_name: `Easer Number${n}`, email: `easer${n}@mail.co`,
    account_closure_status: null, stripe_connect_account_id: `acct_${n}`, stripe_connect_payouts_enabled: true,
    is_demo_account: false, ...over,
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

// A provider that writes the notification_log row sendEmail would, keyed the
// same durable way: a second send with the same notificationKey is "already_sent".
function fakeProvider(tables, { failFor = new Set() } = {}) {
  const sent = [];
  const keys = new Map();
  async function send(message) {
    sent.push(message);
    const key = message.meta.notificationKey;
    if (key && keys.has(key)) return { ok: true, suppressed: true, reason: 'already_sent' };
    if (message.meta.recipientUserId && failFor.has(message.meta.recipientUserId)) return { ok: false, error: 'Mailbox unavailable' };
    if (key) keys.set(key, true);
    tables.notification_log.push({
      channel: 'email', notification_type: message.meta.notificationType, recipient_user_id: message.meta.recipientUserId || null,
      status: 'provider_accepted', sent_at: new Date().toISOString(),
    });
    return { ok: true, providerAccepted: true };
  }
  return { send, sent };
}

function harness({ profiles, bookings = [], taxYear, now = OPEN_NOW, failFor, leaseFails = new Set() } = {}) {
  const tables = { profiles, bookings, notification_log: [] };
  const sb = fakeSb(tables);
  const provider = fakeProvider(tables, { failFor });
  const activity = [];
  const events = [];
  const leases = [];
  const handler = createOwnerEaserNoticesHandler({
    getSb: () => sb,
    verify: req => req.headers?.authorization === 'Bearer ok',
    send: provider.send,
    acquireLease: async (_sb, key) => { leases.push(key); return leaseFails.has(key) ? { ok: false, reason: 'Notification already processing' } : { ok: true, token: 't' }; },
    releaseLease: async () => {},
    log: async (_sb, row) => { activity.push(row); return { ok: true }; },
    record: async (_sb, row) => { events.push(row); return { ok: true }; },
    now: () => now,
    audienceDeps: {
      isStripeConnectEnabled: () => true,
      loadContractorTaxYear: async () => taxYear || { available: true, easers: [] },
    },
  });
  async function call(method, body) {
    const r = res();
    await handler({ method, headers: { authorization: 'Bearer ok' }, body }, r);
    return r;
  }
  return { tables, sb, provider, activity, events, leases, handler, call };
}

const textOf = html => htmlToText(html);

// ── 1. Registry shape ────────────────────────────────────────────────────────
{
  assert.equal(EASER_NOTICES.length, 2, 'PR A ships two notices');
  const keys = new Set();
  const inventory = new Set((await read('docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt')).split('\n').map(s => s.trim()).filter(Boolean));
  for (const n of EASER_NOTICES) {
    assert.match(n.key, /^[a-z0-9-]+$/, `${n.key}: a url-safe key`);
    assert.ok(!keys.has(n.key), `${n.key}: unique`);
    keys.add(n.key);
    assert.match(n.notificationType, /^easer_notice_[a-z_]+$/, `${n.key}: an easer_notice_ type`);
    assert.ok(inventory.has(n.notificationType), `${n.notificationType} is in the notification inventory`);
    for (const field of ['title', 'subject', 'preheader', 'audienceLabel']) assert.ok(String(n[field] || '').length > 10, `${n.key}.${field}`);
    assert.ok(n.subject.length <= 70, `${n.key}: subject fits an inbox line`);
    assert.ok(n.preheader.length <= 110, `${n.key}: preheader fits the preview`);
    assert.ok(Date.parse(n.availableFrom) < Date.parse(n.availableUntil), `${n.key}: a real send window`);
    assert.equal(typeof n.loadAudience, 'function');
    assert.equal(typeof n.buildBody, 'function');
    assert.ok(Object.isFrozen(n), `${n.key}: the registry cannot be changed at runtime`);
  }
  assert.ok(inventory.has(EASER_NOTICE_TEST_TYPE), 'the owner test copy type is in the inventory');
  assert.equal(noticeNotificationKey('holiday-payout-dates-2026', u(1)), `easer-notice:holiday-payout-dates-2026:${u(1)}`);
  // The holiday note closes when its first date is in the past.
  assert.equal(noticeWindow(HOLIDAY, new Date('2026-12-24T23:00:00Z')), 'open');
  assert.equal(noticeWindow(HOLIDAY, new Date('2026-12-25T06:00:00Z')), 'closed');
  assert.equal(noticeWindow(TAX, new Date('2027-01-11T20:00:00Z')), 'open');
  assert.equal(noticeWindow(TAX, new Date('2027-01-12T06:00:00Z')), 'closed', 'TAX-5: closes days before its own update-by date');
  for (const n of EASER_NOTICES) {
    for (const v of notices.noticeSubjects(n)) assert.ok(v.subject.length > 10 && v.subject.length <= 70, `${n.key}: every subject variant fits an inbox line`);
  }
  console.log('PASS registry: two notices, unique keys, inventoried types, real send windows');
}

// ── 2. Audience rules ────────────────────────────────────────────────────────
{
  assert.ok(isTestEaserAccount({ email: 'testeaser@assembleatease.com' }));
  assert.ok(isTestEaserAccount({ email: 'luis+test@gmail.com' }));
  assert.ok(isTestEaserAccount({ email: 'a@example.com' }));
  assert.ok(isTestEaserAccount({ email: 'real@mail.co', full_name: 'Test Easer' }));
  assert.ok(!isTestEaserAccount({ email: 'testa@mail.co', full_name: 'Testa Rossi' }), 'a real name that starts with Test is not a test account');

  const rows = [
    profile(1),
    profile(2, { is_demo_account: true }),
    profile(3, { email: 'testeaser@assembleatease.com', full_name: 'Test Easer' }),
    profile(4, { email: null }),
    profile(5, { account_closure_status: 'completed' }),
    profile(6, { full_name: 'ANA LOPEZ' }),
    profile(7, { is_owner: true }),
    profile(1),
  ];
  const { recipients, excluded } = selectAudience(rows, { demoIds: new Set([u(9)]) });
  assert.deepEqual(recipients.map(r => r.id), [u(6), u(1)], 'demo, test, closed and email-less accounts are left out; duplicates once; sorted by name');
  // F6: each left-out number is a list of the accounts it counted.
  assert.deepEqual(Object.fromEntries(Object.entries(excluded).map(([k, v]) => [k, v.map(r => r.id)])), { owner: [u(7)], demo: [u(2)], test: [u(3)], noEmail: [u(4)], closed: [u(5)] });
  assert.deepEqual(excluded.noEmail[0], { id: u(4), name: 'Easer Number4' }, 'id and name only, never the address');
  assert.equal(recipients[0].firstName, 'Ana', 'greets by first name in ordinary casing');

  // Holiday: active and paused Easers only, demo flag honoured from its own query.
  const h = harness({
    profiles: [
      profile(1), profile(2, { status: 'suspended', stripe_connect_payouts_enabled: false }), profile(3, { status: 'deactivated' }),
      profile(4, { status: 'pending' }), profile(5, { is_demo_account: true }), profile(6, { role: 'customer' }),
      profile(7, { account_closure_status: 'reviewing' }), profile(8, { is_owner: true }),
    ],
    bookings: [
      { assembler_id: u(1), status: 'completed', completed_at: '2026-06-01T00:00:00Z', is_test_booking: false },
      { assembler_id: u(2), status: 'completed', completed_at: '2026-06-01T00:00:00Z', is_test_booking: true },
    ],
  });
  const audience = await HOLIDAY.loadAudience(h.sb, { isStripeConnectEnabled: () => true });
  assert.equal(audience.ok, true);
  assert.deepEqual(audience.recipients.map(r => r.id).sort(), [u(1), u(2), u(7)], 'only active and suspended Easers');
  assert.deepEqual(audience.excluded.owner.map(r => r.id), [u(8)], "the owner's own Easer account is left out and listed");
  const byId = Object.fromEntries(audience.recipients.map(r => [r.id, r.facts]));
  assert.deepEqual(byId[u(1)], { suspended: false, closing: false, bankPayouts: true, workedThisYear: true });
  assert.deepEqual(byId[u(2)], { suspended: true, closing: false, bankPayouts: false, workedThisYear: false }, 'a test booking is not a job worked');
  assert.equal(byId[u(7)].closing, true, 'HOL-3: a closure in review is closing');
  const offAudience = await HOLIDAY.loadAudience(h.sb, { isStripeConnectEnabled: () => false });
  assert.ok(offAudience.recipients.every(r => r.facts.bankPayouts === false), 'no bank-payout line when payouts are manual');

  // Tax: paid through Stripe in 2026, closed accounts included, demo/test excluded.
  const taxYear = {
    available: true,
    easers: [
      { assemblerId: u(1), stripePaidCents: 250000, ytdPaidCents: 260000, tipCents: 5000, ytdReimbursedCents: 0 },
      { assemblerId: u(2), stripePaidCents: 0, ytdPaidCents: 90000 },
      { assemblerId: u(3), stripePaidCents: 40000, ytdPaidCents: 40000 },
      { assemblerId: u(4), stripePaidCents: 10000, ytdPaidCents: 10000 },
      { assemblerId: u(6), stripePaidCents: 58217, ytdPaidCents: 58217 },
    ],
  };
  // TAX-2: paid $2,000 or more only by manual payout, never through Stripe.
  taxYear.easers.push({ assemblerId: u(5), stripePaidCents: 0, manualPaidCents: 240000, ytdPaidCents: 240000 });
  const t = harness({ profiles: [profile(1), profile(2), profile(3, { status: 'deactivated', account_closure_status: 'completed' }), profile(4, { email: 'x+test@mail.co' }), profile(5), profile(6, { is_owner: true })] });
  const taxDeps = { loadContractorTaxYear: async () => taxYear, isStripeConnectEnabled: () => true };
  const taxAudience = await TAX.loadAudience(t.sb, taxDeps);
  assert.deepEqual(taxAudience.recipients.map(r => r.id).sort(), [u(1), u(3), u(5)], 'paid through Stripe or paid the threshold any way; a closed account still gets its tax note; a test account does not');
  assert.deepEqual(taxAudience.excluded.owner.map(r => r.id), [u(6)], "the owner's own Easer account never gets the tax note");
  assert.deepEqual(taxAudience.recipients.find(r => r.id === u(1)).facts, { paidCents: 260000, tipCents: 5000, reimbursedCents: 0, formDue: true, payoutAccount: true });
  assert.equal(taxAudience.recipients.find(r => r.id === u(5)).facts.payoutAccount, false, 'TAX-2: no Stripe payments, so no payout-account step');
  assert.equal(taxAudience.recipients.find(r => r.id === u(5)).facts.formDue, true);
  assert.equal(taxAudience.recipients.find(r => r.id === u(3)).facts.payoutAccount, false, 'F1/TAX-3: a closed account cannot open payout management');
  const unavailable = await TAX.loadAudience(t.sb, { loadContractorTaxYear: async () => ({ available: false }) });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error, /could not be read/);
  assert.doesNotMatch(unavailable.error, /Nothing was sent/, 'F7: a load error does not claim a send was attempted');
  // F4 (tips): a tips lookup failure refuses the notice instead of under-stating every total.
  const noTips = await TAX.loadAudience(t.sb, { ...taxDeps, loadContractorTaxYear: async () => ({ ...taxYear, tipsAvailable: false }) });
  assert.equal(noTips.ok, false);
  assert.match(noTips.error, /tip totals could not be read/);
  console.log('PASS audience: active/suspended for payout dates, paid through Stripe or paid the threshold for tax; demo, test, closed, email-less left out and listed');
}

// ── 3 + 6. Idempotency and the owner endpoint ───────────────────────────────
{
  const h = harness({ profiles: [profile(1), profile(2), profile(3)], failFor: new Set([u(2)]) });
  const unauth = res();
  await h.handler({ method: 'GET', headers: {} }, unauth);
  assert.equal(unauth.statusCode, 401, 'owner only');

  let list = await h.call('GET');
  let holiday = list.body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(holiday.status, 'ready');
  assert.equal(holiday.audienceCount, holiday.audience.length, 'a count is the length of its list');
  assert.equal(holiday.pendingCount, holiday.pending.length);
  assert.equal(holiday.sentCount, holiday.sent.length);
  assert.equal(holiday.audienceCount, 3);
  assert.ok(!JSON.stringify(list.body).includes('@mail.co'), 'the panel payload carries names, not email addresses');

  // The confirmed number must be the number waiting now.
  const stale = await h.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 5 });
  assert.equal(stale.statusCode, 409);
  assert.equal(holiday.thisPressCount, 3, 'F5: one press sends to everyone waiting when under the cap');
  assert.match(stale.body.error, /The list changed: 3 Easers are waiting for this notice now, not 5/);
  assert.equal(h.provider.sent.length, 0, 'nothing sent on a stale confirmation');

  const first = await h.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 3 });
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.summary.sent, 2);
  assert.equal(first.body.summary.failed, 1);
  assert.deepEqual(first.body.failures, [{ name: 'Easer Number2', error: 'Mailbox unavailable' }], 'a failure names the Easer and the reason');
  assert.equal(first.body.notice.sentCount, 2);
  assert.equal(first.body.notice.pendingCount, 1);
  for (const m of h.provider.sent) {
    assert.equal(m.meta.notificationKey, noticeNotificationKey(HOLIDAY.key, m.meta.recipientUserId), 'durable per-Easer key');
    assert.equal(m.meta.recipientType, 'easer');
    assert.equal(m.meta.notificationType, HOLIDAY.notificationType);
    assert.equal(m.subject, HOLIDAY.subject);
    assert.notEqual(m.meta.routine, true, 'not deferred to quiet hours: the owner chose the moment');
  }
  assert.deepEqual(h.leases, [u(1), u(2), u(3)].map(id => noticeNotificationKey(HOLIDAY.key, id)), 'each send holds the per-Easer lease');
  const sentRow = h.activity.find(a => a.eventType === EASER_NOTICE_SENT_EVENT);
  assert.ok(sentRow && /Sent "Holiday payout dates/.test(sentRow.description) && /1 failed/.test(sentRow.description), 'the run is in the activity log');
  assert.equal(h.events[0].event_type, EASER_NOTICE_SENT_EVENT);
  assert.equal(h.events[0].reason_code, 'easer_notice_send_partial', 'a partial run is an operational event');

  // Second press: only the Easer not yet sent.
  h.provider.sent.length = 0;
  const failedAgain = await h.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 1 });
  assert.deepEqual(h.provider.sent.map(m => m.meta.recipientUserId), [u(2)], 'a second press sends only to the Easer not yet sent');
  assert.equal(failedAgain.body.summary.failed, 1);

  // Even a forced resend of an already-sent Easer is refused by the durable key.
  const again = await h.provider.send({ to: 'easer1@mail.co', subject: 's', html: '', meta: { notificationType: HOLIDAY.notificationType, recipientUserId: u(1), notificationKey: noticeNotificationKey(HOLIDAY.key, u(1)) } });
  assert.equal(again.suppressed, true);

  // Fix the mailbox; the last one goes; then there is nothing left to send.
  h.tables.notification_log.push({ channel: 'email', notification_type: HOLIDAY.notificationType, recipient_user_id: u(2), status: NOTIFICATION_SUCCESS_STATUSES[0], sent_at: '2026-12-22T19:00:00Z' });
  list = await h.call('GET');
  holiday = list.body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(holiday.status, 'complete');
  assert.equal(holiday.canSend, false);
  assert.equal(holiday.sendRefusal, 'Every Easer in this audience already has this notice.');
  const done = await h.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 0 });
  assert.equal(done.statusCode, 409);
  assert.equal(done.body.error, 'Every Easer in this audience already has this notice.', 'the refusal states its reason');

  // A lease held by another press: that Easer is skipped this time, not doubled.
  const l = harness({ profiles: [profile(1), profile(2)], leaseFails: new Set([noticeNotificationKey(HOLIDAY.key, u(1))]) });
  const leased = await l.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 2 });
  assert.deepEqual(l.provider.sent.map(m => m.meta.recipientUserId), [u(2)]);
  assert.equal(leased.body.summary.inProgress, 1);
  assert.match(leased.body.message, /1 not sent yet\. Press Send again/);

  // Closed window: refused with the date.
  const closed = harness({ profiles: [profile(1)], now: new Date('2026-12-26T12:00:00Z') });
  const late = await closed.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 1 });
  assert.equal(late.statusCode, 409);
  assert.match(late.body.error, /could be sent through December 24, 2026 \(Central time\)\. Its dates are now in the past, so it is closed\./);
  assert.equal(closed.provider.sent.length, 0);

  // Audience unreadable: refused, nothing sent, reason shown.
  const down = harness({ profiles: [profile(1)] });
  down.tables.__fail = { profiles: true };
  const downList = await down.call('GET');
  const downHoliday = downList.body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(downHoliday.status, 'unavailable');
  assert.match(downHoliday.reason, /could not be read/);
  assert.equal(downHoliday.audienceCount, null, 'F7: unknown is not zero');
  assert.equal(downHoliday.pending, null);
  const downSend = await down.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 1 });
  assert.equal(downSend.statusCode, 503);
  assert.match(downSend.body.error, /could not be read\. Nothing was sent\.$/, 'a refused send says nothing went out');
  assert.equal(down.provider.sent.length, 0);

  // Preview: the email one real Easer would get, first name only.
  const p = harness({ profiles: [profile(1, { full_name: 'Marcus Reed' })] });
  const preview = await p.call('POST', { action: 'preview', key: HOLIDAY.key });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.sampleFirstName, 'Marcus');
  assert.match(preview.body.html, /Hi Marcus,/);
  assert.doesNotMatch(preview.body.html + preview.body.note, /Reed|easer1@mail\.co/, 'first name only');
  assert.equal((preview.body.html.match(/The AssembleAtEase Team/g) || []).length, 1, 'the preview carries the one sign-off');
  assert.equal(p.provider.sent.length, 0, 'a preview sends nothing');

  // Test copy: to the owner's address only, never counted as sent.
  const test = await p.call('POST', { action: 'test', key: TAX.key });
  assert.equal(test.statusCode, 200);
  assert.deepEqual(p.provider.sent.map(m => m.to), [process.env.NOTIFY_EMAIL || 'service@assembleatease.com'], 'no tax audience here, so the sample is used and still only the owner gets it');
  const testPress = harness({ profiles: [profile(1)] });
  const testResult = await testPress.call('POST', { action: 'test', key: HOLIDAY.key });
  assert.equal(testResult.statusCode, 200);
  assert.equal(testPress.provider.sent.length, 1);
  const testMessage = testPress.provider.sent[0];
  assert.equal(testMessage.to, process.env.NOTIFY_EMAIL || 'service@assembleatease.com', 'the test copy goes to the owner only');
  assert.equal(testMessage.meta.notificationType, EASER_NOTICE_TEST_TYPE);
  assert.equal(testMessage.meta.recipientUserId, undefined, 'a test copy is never recorded against an Easer');
  assert.match(testMessage.subject, /^\[Test\] /);
  const afterTest = (await testPress.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(afterTest.sentCount, 0, 'a test copy does not count as sent');

  const unknown = await p.call('POST', { action: 'send', key: 'nope', confirmCount: 1 });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.body.error, 'Choose a notice from the list.');
  console.log('PASS idempotency: durable per-Easer key, leases, a second press sends only the rest; refusals state their reason');
}

// ── 4. Governor: paced, capped per press, fused by the 24-hour ceiling ──────
{
  process.env.EMAIL_MIN_SEND_INTERVAL_MS = '40';
  const paced = harness({ profiles: [profile(1), profile(2), profile(3)] });
  const at = [];
  const origSend = paced.provider.send;
  // Record when each send starts.
  const handler = createOwnerEaserNoticesHandler({
    getSb: () => paced.sb, verify: () => true,
    send: async m => { at.push(Date.now()); return origSend(m); },
    acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
    log: async () => ({ ok: true }), record: async () => ({ ok: true }), now: () => OPEN_NOW,
    audienceDeps: { isStripeConnectEnabled: () => true },
  });
  const r = res();
  await handler({ method: 'POST', headers: {}, body: { action: 'send', key: HOLIDAY.key, confirmCount: 3 } }, r);
  assert.equal(r.body.summary.sent, 3);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 35, `send ${i} waited its turn (${at[i] - at[i - 1]}ms)`);
  process.env.EMAIL_MIN_SEND_INTERVAL_MS = '1';

  const many = Array.from({ length: PER_RUN_CAP + 5 }, (_, i) => profile(100 + i));
  const capped = harness({ profiles: many });
  const cap = await capped.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: many.length });
  assert.equal(capped.provider.sent.length, PER_RUN_CAP, `one press sends at most ${PER_RUN_CAP}`);
  assert.equal(cap.body.summary.leftForNextPress, 5);
  assert.match(cap.body.message, /5 not sent yet\. Press Send again to continue; nobody gets it twice\./);
  const rest = await capped.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 5 });
  assert.equal(rest.body.summary.sent, 5, 'the next press finishes the list');
  assert.equal(new Set(capped.provider.sent.map(m => m.to)).size, many.length, 'nobody got it twice');

  process.env.EMAIL_DAILY_CEILING = '2';
  const fused = harness({ profiles: [profile(1), profile(2), profile(3)] });
  fused.tables.notification_log.push({ channel: 'email', status: 'provider_accepted', sent_at: new Date().toISOString(), notification_type: 'other' });
  const fuse = await fused.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 3 });
  assert.equal(fused.provider.sent.length, 1, 'the platform 24-hour ceiling is the last word');
  assert.match(fuse.body.message, /2 not sent yet: today's email limit \(2 in 24 hours\) is reached/);
  delete process.env.EMAIL_DAILY_CEILING;

  const src = await read('api/owner/easer-notices.js');
  assert.match(src, /governed\(state\._pendingRecipients/, 'every send goes through governedSend');
  assert.match(src, /acquireLease\(sb, leaseKey\)/, 'every send holds the per-Easer lease');
  console.log('PASS governor: paced, capped per press, resumable, fused by the 24-hour ceiling');
}

// ── 5. Copy and layout ───────────────────────────────────────────────────────
{
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;
  const PROCESSOR = /stripe|transfer|capture|authoriz|\bconnect\b|webhook|payment intent|ledger|acct_/i;
  const INTERNAL = /owner|admin|internal|dispatch|finance|operations|payment verification|payment collection|manual review|reconcil|release this earning/i;
  const variants = {
    [HOLIDAY.key]: [
      { suspended: false, closing: false, bankPayouts: true, workedThisYear: true },
      { suspended: true, closing: false, bankPayouts: false, workedThisYear: true },
      { suspended: false, closing: true, bankPayouts: true, workedThisYear: false },
    ],
    [TAX.key]: [
      { paidCents: 312450, tipCents: 4500, reimbursedCents: 1800, formDue: true, payoutAccount: true },
      { paidCents: 50000, tipCents: 0, reimbursedCents: 0, formDue: false, payoutAccount: true },
      { paidCents: 240000, tipCents: 0, reimbursedCents: 0, formDue: true, payoutAccount: false },
      { paidCents: 34000, tipCents: 0, reimbursedCents: 0, formDue: false, payoutAccount: false },
    ],
  };
  for (const n of EASER_NOTICES) {
    for (const facts of variants[n.key]) {
      for (const now of [OPEN_NOW, new Date('2027-01-05T15:00:00Z')]) {
        const doc = renderNotice(n, { id: u(1), email: 'e@mail.co', name: 'Marcus Reed', firstName: 'Marcus', facts }, { now });
        const sent = renderEmail({ html: doc.html, recipientType: 'easer', notificationType: n.notificationType });
        const text = sent.text;
        const label = `${n.key} ${JSON.stringify(facts)}`;
        assert.doesNotMatch(text + doc.html, EMOJI, `${label}: no emojis`);
        assert.doesNotMatch(text, /Travis|Gibson|\bI\b|\bI'm\b|\bmy\b/, `${label}: business voice, never the founder`);
        assert.doesNotMatch(text, /you must|you have to|required to|mandatory/i, `${label}: no commands`);
        assert.doesNotMatch(text, PROCESSOR, `${label}: no payment-processor mechanics`);
        assert.doesNotMatch(text, INTERNAL, `${label}: no internal words (AGENTS.md copy boundary)`);
        assert.doesNotMatch(text, /—/, `${label}: no em dash`);
        assert.doesNotMatch(text, /unsubscribe|email preferences/i, `${label}: an operational notice carries no unsubscribe`);
        assert.doesNotMatch(sent.html, /\/api\/unsubscribe/);
        assert.match(text, /^Hi Marcus,$/m, `${label}: greeting`);
        assert.equal((text.match(/The AssembleAtEase Team/g) || []).length, 1, `${label}: one sign-off in the text copy`);
        assert.equal((sent.html.match(/The AssembleAtEase Team/g) || []).length, 1, `${label}: one sign-off in the html`);
        assert.ok(!sent.html.includes(EMAIL_SIGN_OFF_SLOT), `${label}: the slot is filled`);
        assert.ok(sent.html.indexOf('The AssembleAtEase Team') < sent.html.indexOf(EASER_NOTICE_FOOTER), `${label}: signed before the footer`);
        // Footer: legal name, the Terms mailbox, phone, email, why it was sent.
        assert.match(text, new RegExp(`AssembleAtEase LLC · ${layout.footerPostalAddress().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), `${label}: LLC and postal address`);
        assert.match(text, /\(979\) 232-5139/);
        assert.match(text, /service@assembleatease\.com/);
        assert.ok(text.includes(EASER_NOTICE_FOOTER), `${label}: says why the Easer receives it`);
        assert.equal((text.match(/\((?:https:\/\/www\.assembleatease\.com\/assembler[^)]*|service@assembleatease\.com)\)/g) || []).length, 1, `${label}: one call to action, once in the text copy`);
        assert.match(sent.html, /<title>[^<]+<\/title>/);
        assert.ok(sent.html.includes(doc.preheader), `${label}: preheader`);
        assert.ok(doc.subject.length <= 70, `${label}: subject fits`);
      }
    }
  }

  // Holiday dates are the Federal Reserve's and the weekdays are real.
  const day = iso => new Date(`${iso}T12:00:00Z`).getUTCDay();
  assert.deepEqual(HOLIDAY_2026_CLOSURES.map(c => [c.date, day(c.date)]), [['2026-12-25', 5], ['2027-01-01', 5]], 'Christmas and New Year are Fridays');
  for (const c of HOLIDAY_2026_CLOSURES) {
    assert.equal(day(c.nextBusinessDay), 1, `${c.name}: arrives on a Monday`);
    assert.equal((Date.parse(c.nextBusinessDay) - Date.parse(c.date)) / 86400000, 3, `${c.name}: Fri closure, the weekend, then Monday`);
  }
  const holidayFor = facts => htmlToText(renderNotice(HOLIDAY, { firstName: 'Marcus', facts }, { now: OPEN_NOW }).html);
  const active = holidayFor({ suspended: false, closing: false, bankPayouts: true, workedThisYear: true });
  assert.match(active, /We send payouts as usual through the holidays\. Banks are closed on Friday, December 25 and Friday, January 1\. Payouts due on those days arrive the following Monday\./, 'opens with what continues, then the two closed days');
  assert.doesNotMatch(holidayFor({ suspended: false, closing: false, bankPayouts: false, workedThisYear: false }), /We send payouts as usual/, 'the as-usual line is only for Easers paid to a bank');
  assert.match(active, /Payouts due Dec 25 to Dec 27 arrive Mon, Dec 28/);
  assert.match(active, /Payouts due Jan 1 to Jan 3 arrive Mon, Jan 4/);
  // The note does not point to a date on the Payouts page until the website and the Easer app both show it (EASER-ARRIVAL-DATE in the backlog).
  assert.doesNotMatch(active, /Payouts page shows/, 'no Payouts-page date line until the website and the Easer app both show the date (EASER-ARRIVAL-DATE)');
  assert.match(active, /If you would like offers on those days, be Online in your dashboard\./, 'HOL-3: true for an Easer who is Offline today');
  assert.doesNotMatch(active, /stay Online/);
  assert.match(active, /switch to Offline/);
  assert.match(active, /Open your dashboard \(https:\/\/www\.assembleatease\.com\/assembler\)/);
  assert.match(active, /care you brought to customers’ homes this year/);
  // The week after Christmas is general seasonal demand, never our own numbers.
  assert.match(active, /Furniture and fitness equipment assembly are often in higher demand in the days after Christmas/);
  assert.doesNotMatch(active, /TV mounting/, 'HOL-5: no post-Christmas TV-mounting claim without a source');
  assert.doesNotMatch(active, /our bookings|we saw|we see|\d+%|usually book more/i, 'not stated as our own data');
  assert.doesNotMatch(active, /mark those days unavailable/i, 'there is no per-date availability, so the note does not offer one');
  const suspended = holidayFor({ suspended: true, closing: false, bankPayouts: false, workedThisYear: true });
  assert.doesNotMatch(suspended, /Online|Offline|week after Christmas/, 'a suspended Easer is not told about offers');
  assert.doesNotMatch(suspended, /Payouts page shows the date/, 'no expected-date line when payouts are manual');
  assert.match(suspended, /View your payouts \(https:\/\/www\.assembleatease\.com\/assembler\/payouts\)/);
  assert.doesNotMatch(suspended, /care you brought|Thank you/, 'HOL-1: a suspended Easer is never thanked for their work, even after jobs this year');
  assert.match(suspended, /We wish you a restful holiday\./);
  const quiet = holidayFor({ suspended: false, closing: false, bankPayouts: false, workedThisYear: false });
  assert.match(quiet, /Thank you for being part of AssembleAtEase/);
  const closing = holidayFor({ suspended: false, closing: true, bankPayouts: true, workedThisYear: true });
  assert.doesNotMatch(closing, /Online|Offline|week after Christmas/, 'HOL-3: an Easer closing their account cannot receive offers, so is not told how to get them');
  assert.match(closing, /View your payouts/);
  // HOL-2 / HOL-4: one subject for everyone, payout dates only, no demand topic.
  for (const facts of [{ suspended: true }, { suspended: false }, { closing: true }]) {
    const { subject, preheader } = renderNotice(HOLIDAY, { firstName: 'M', facts }, { now: OPEN_NOW });
    assert.equal(subject, 'Holiday payout dates for Christmas and New Year');
    assert.doesNotMatch(subject + preheader, /week after|demand|offers|busy/i, 'the subject is the operational purpose only');
  }
  assert.doesNotMatch(HOLIDAY.audienceLabel + HOLIDAY.title, /paused/i, 'HOL-1: a suspension is called a suspension');

  // Tax: threshold and dates from the agreement and the IRS calendar.
  assert.equal(necThresholdCents(TAX_YEAR), 200000);
  const agreement = await read('assembler/contractor-agreement.html');
  assert.match(agreement, /4\.3[\s\S]{0,200}Form 1099-NEC[\s\S]{0,200}equals or exceeds \$2,000\.00/, 'agreement 4.3 is the $2,000 threshold');
  assert.match(agreement, /4\.2[\s\S]{0,80}No Withholding/, 'agreement 4.2 is No Withholding');
  assert.equal(day('2027-01-31'), 0, 'Jan 31, 2027 is a Sunday');
  assert.equal(TAX_FORMS_BY, '2027-02-01', 'so recipient copies are due Monday, Feb 1, 2027');
  assert.equal(day(TAX_DETAILS_BY), 5, 'the update-by date is a Friday');
  assert.ok(Date.parse(TAX_DETAILS_BY) < Date.parse('2027-01-22'), 'details are due before the filing date in Stripe');
  // TAX-5 / F9: the last possible send still leaves at least three days before the update-by date.
  assert.ok(Date.parse(`${TAX_DETAILS_BY}T06:00:00Z`) - Date.parse(TAX.availableUntil) >= 3 * 86400000, 'the window closes days before the update-by date');
  assert.match(notices.windowRefusal(TAX, new Date('2027-01-13T15:00:00Z')), /could be sent through January 11, 2027 \(Central time\)\./);
  const taxText = htmlToText(renderNotice(TAX, { firstName: 'Marcus', facts: { paidCents: 312450, tipCents: 4500, reimbursedCents: 1800, formDue: true, payoutAccount: true } }, { now: OPEN_NOW }).html);
  assert.match(taxText, /We have paid you \$2,000 or more in 2026, so we will send you a Form 1099-NEC by Monday, February 1, 2027 \(contractor agreement, section 4\.3\)\./);
  assert.match(taxText, /choose Manage payout account\. If any of them has changed, update it by Friday, January 15, 2027\./);
  assert.match(taxText, /Your 2026 so far, as of December 22/);
  assert.match(taxText, /Paid to you[\s\S]*\$3,124\.50/);
  assert.match(taxText, /Reimbursed costs are not included\./);
  assert.match(taxText, /Of which tips[\s\S]*\$45\.00/);
  assert.match(taxText, /We do not withhold taxes from your pay \(section 4\.2\)\./);
  assert.match(taxText, /ask a tax professional or visit irs\.gov \(https:\/\/www\.irs\.gov\)/);
  assert.doesNotMatch(taxText, /you should|we recommend|deduct|estimated tax payments|owe \d/i, 'no tax advice');
  const noTips = htmlToText(renderNotice(TAX, { firstName: 'Ana', facts: { paidCents: 50000, tipCents: 0, reimbursedCents: 0, formDue: false, payoutAccount: true } }, { now: new Date('2027-01-05T15:00:00Z') }).html);
  assert.doesNotMatch(noTips, /Of which tips|Reimbursed/);
  assert.match(noTips, /Your 2026 payments/, 'after the year ends the table is the whole year');

  // TAX-1: an Easer paid $340 is never told a form is coming.
  const small = renderNotice(TAX, { firstName: 'Ana', facts: { paidCents: 34000, tipCents: 0, reimbursedCents: 0, formDue: false, payoutAccount: true } }, { now: OPEN_NOW });
  assert.equal(small.subject, 'Your 2026 payments and tax information');
  assert.doesNotMatch(small.subject + ' ' + small.preheader, /1099|\bforms?\b/i, 'TAX-1: subject and preheader make no form claim below the threshold');
  const smallText = htmlToText(small.html);
  assert.match(smallText, /If we paid you \$2,000 or more in 2026, we will send you a Form 1099-NEC by Monday, February 1, 2027 \(contractor agreement, section 4\.3\)\. Income below that amount is still yours to report\./);
  assert.doesNotMatch(smallText, /We have paid you/);
  // TAX-4 / F3: no promise that a form will NOT come (FILE_EVEN_IF_BELOW_THRESHOLD is undecided).
  for (const facts of variants[TAX.key]) {
    const text = htmlToText(renderNotice(TAX, { firstName: 'A', facts }, { now: OPEN_NOW }).html);
    assert.doesNotMatch(text, /do not send a form|will not (?:send|get|receive) a form|no form/i, 'TAX-4: never says no form is sent');
  }
  const big = renderNotice(TAX, { firstName: 'Ana', facts: { paidCents: 250000, tipCents: 0, reimbursedCents: 0, formDue: true, payoutAccount: true } }, { now: OPEN_NOW });
  assert.equal(big.subject, 'Confirm your tax information for your 2026 Form 1099-NEC');
  assert.match(big.preheader, /using the details in your payout account/);

  // TAX-2 / TAX-3 / F1: anyone who cannot open Manage payout account is given the one step they can take.
  const contact = renderNotice(TAX, { firstName: 'Ana', facts: { paidCents: 240000, tipCents: 0, reimbursedCents: 0, formDue: true, payoutAccount: false } }, { now: OPEN_NOW });
  const contactText = htmlToText(contact.html);
  assert.match(contactText, /legal name, address and tax ID number we have on file for you\. If any of them has changed, email service@assembleatease\.com by Friday, January 15, 2027 \(contractor agreement, section 4\.4\)\./);
  assert.doesNotMatch(contactText, /Manage payout account|Payouts page|\/assembler\/payouts/, 'no step the server would refuse');
  assert.match(contactText, /Email us \(service@assembleatease\.com\)/);
  assert.match(contact.html, /href="mailto:service@assembleatease\.com"/);
  assert.match(contact.preheader, /using the details we have on file/);
  assert.match(agreement, /4\.4[\s\S]{0,80}Form W-9[\s\S]{0,400}promptly notify the Company of any change in their tax identification number, legal name/, 'agreement 4.4 is the change-notice clause the note cites');

  // Every value is escaped.
  const hostile = { firstName: '<script>alert(1)</script>"\'', facts: { paidCents: 1, tipCents: 0, reimbursedCents: 0 } };
  for (const n of EASER_NOTICES) {
    const html = renderNotice(n, hostile, { now: OPEN_NOW }).html;
    assert.ok(!html.includes('<script>'), `${n.key}: a name cannot inject markup`);
    assert.ok(html.includes('Hi &lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;,'), `${n.key}: the name is escaped`);
  }
  assert.equal(layout.esc('<a href="x" onclick=\'y\'>&'), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;');
  assert.match(layout.link('a"b', 'https://x.test/?a=1&b="2"'), /href="https:\/\/x\.test\/\?a=1&amp;b=&quot;2&quot;"/);
  assert.match(layout.button('Go<now>', 'https://x.test/"'), /Go&lt;now&gt;/);
  assert.doesNotMatch(layout.button('Go', 'https://x.test/"'), /href="https:\/\/x\.test\/""/);

  // The layout: owner decisions and design rules.
  const src = await read('api/_email-layout.js');
  assert.doesNotMatch(src, /#006E94|#7FDBFF/i, 'links are ink, no new link hex (owner decision)');
  assert.match(layout.link('a', 'https://x.test'), new RegExp(`color:${layout.TOKENS.ink};text-decoration:underline`), 'links: ink, underlined');
  assert.match(src, /@font-face\{font-family:'DM Sans'/);
  assert.match(src, /@font-face\{font-family:'DM Serif Display'/);
  assert.match(layout.SERIF, /Georgia/);
  assert.match(layout.SANS, /Helvetica, Arial/);
  assert.match(layout.button('Go', 'https://x.test'), /color:#002B3A/, 'the button label is ink on the sky fill');
  assert.match(layout.button('Go', 'https://x.test'), /height:48px/, 'the Outlook button is 48px tall');
  assert.doesNotMatch(src, /The AssembleAtEase Team|Best regards/, 'the layout never writes its own sign-off');
  const doc = layout.renderEmailDocument({ title: 'T', preheader: 'P', body: '<p>x</p>' });
  assert.match(doc, /<html lang="en"/);
  assert.match(doc, /name="color-scheme" content="light dark"/);
  assert.match(doc, /prefers-color-scheme:dark/);
  assert.match(doc, /bgcolor="#FFFFFF"[^>]*><img src="https:\/\/www\.assembleatease\.com\/images\/favicon-96\.png"[^>]*alt="AssembleAtEase"/, 'the logo sits on its own white tile in dark mode');
  const tables = doc.match(/<table\b[^>]*>/g) || [];
  assert.ok(tables.every(t => /role="presentation"/.test(t)), 'every layout table is presentational');
  assert.ok(!/font-size:(?:[0-9]|1[01])px/.test(doc.replace(/font-size:1px;line-height:1px;max-height:0/, '').replace(/font-size:0;line-height:0/g, '')), 'nothing below 12px');
  assert.match(doc, new RegExp(`AssembleAtEase LLC · ${layout.footerPostalAddress().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(layout.footerPostalAddress(), /assembleatease llc/i, 'the company name is not printed twice');
  // Outlook's copy of the button is not in the text version.
  assert.equal((htmlToText(layout.button('Open your dashboard', 'https://x.test')).match(/Open your dashboard/g) || []).length, 1);
  console.log('PASS copy and layout: dates and threshold correct, contractor-safe wording, footer, escaping, one sign-off');
}

// ── Review round: delivery truth, retries, demo safety, press size ──────────
{
  process.env.EMAIL_MIN_SEND_INTERVAL_MS = '1';
  // F2: a final refusal (cancelled, bounced, failed with no retry) and the
  // owner's block list are "Cannot be sent", never "Waiting", with plain reasons.
  const h = harness({ profiles: [profile(1), profile(2), profile(3), profile(4), profile(5), profile(6)] });
  const row = (n, status, extra = {}) => ({ channel: 'email', notification_type: HOLIDAY.notificationType, recipient_user_id: u(n), status, sent_at: '2026-12-22T15:00:00Z', ...extra });
  h.tables.notification_log.push(
    row(1, 'cancelled', { error_text: 'Notification expired or retry limit reached; owner review required' }),
    row(2, 'bounced'),
    row(3, 'failed', { next_attempt_at: null, error_text: 'The to address is invalid' }),
    row(4, 'failed', { next_attempt_at: '2026-12-22T18:05:00Z', error_text: 'Email provider rejected the send (HTTP 429).' }),
  );
  h.tables.contact_blocks = [{ id: 'blk1', kind: 'email', value: 'easer5@mail.co' }];
  const state = (await h.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.deepEqual(state.pending.map(r => r.id), [u(4), u(6)], 'a retry still scheduled is waiting; final refusals are not');
  assert.deepEqual(state.notSendable.map(r => r.id).sort(), [u(1), u(2), u(3), u(5)]);
  assert.equal(state.notSendableCount, state.notSendable.length);
  assert.equal(state.audienceCount, state.sentCount + state.pendingCount + state.notSendableCount, 'every Easer in the audience is in exactly one list');
  const reasons = Object.fromEntries(state.notSendable.map(r => [r.id, r.reason]));
  assert.equal(reasons[u(1)], 'The email provider did not accept it after several tries.');
  assert.equal(reasons[u(2)], 'The email bounced. Check this Easer\'s email address.');
  assert.equal(reasons[u(3)], 'The email provider did not accept it (The to address is invalid).');
  assert.equal(reasons[u(5)], 'On your block list, so it is not sent.');
  assert.doesNotMatch(JSON.stringify(state), /expired_or_retry_limit|send_in_progress/, 'no internal reason code reaches the owner');
  const press = await h.call('POST', { action: 'send', key: HOLIDAY.key, confirmCount: 2 });
  assert.equal(press.statusCode, 200);
  assert.deepEqual(h.provider.sent.map(m => m.meta.recipientUserId).sort(), [u(4), u(6)], 'a press only tries Easers it can reach');

  // A reserve refusal during a press is "cannot be sent" with owner wording, not a failure.
  for (const [skipped, expected] of [
    ['expired_or_retry_limit', 'The email provider did not accept it after several tries.'],
    ['bounced', 'The email bounced. Check this Easer\'s email address.'],
    ['complained', 'This Easer marked an earlier email from us as spam.'],
    ['uncertain', 'It may have arrived: the email provider never confirmed it.'],
  ]) {
    const r = harness({ profiles: [profile(1)] });
    const handler = createOwnerEaserNoticesHandler({
      getSb: () => r.sb, verify: () => true,
      send: async () => ({ ok: false, deferred: false, skipped, error: skipped, logged: true }),
      acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
      log: async () => ({ ok: true }), record: async () => ({ ok: true }), now: () => OPEN_NOW,
      audienceDeps: { isStripeConnectEnabled: () => true },
    });
    const out = res();
    await handler({ method: 'POST', headers: {}, body: { action: 'send', key: HOLIDAY.key, confirmCount: 1 } }, out);
    assert.equal(out.body.ok, true, `${skipped}: not reported as a failure`);
    assert.equal(out.body.summary.failed, 0);
    assert.equal(out.body.summary.notSendable, 1);
    assert.deepEqual(out.body.cannotSend, [{ name: 'Easer Number1', error: expected }]);
    assert.doesNotMatch(out.body.message, /Press Send again/, `${skipped}: pressing again would not help, so the owner is not told to`);
  }
  assert.equal(undeliverableReason(null, null), 'It could not be sent. No reason was recorded.', 'an unknown reason is said to be unknown');

  // F3 / F1: the governor retries a 429; the last attempt is the outcome.
  for (const [label, second, expect] of [
    ['429 then accepted', { ok: true, providerAccepted: true }, { sent: 2, failed: 0, queued: 0 }],
    ['429 then deferred', { ok: false, deferred: true, skipped: 'deferred', error: 'deferred', logged: true }, { sent: 1, failed: 0, queued: 1 }],
  ]) {
    const r = harness({ profiles: [profile(1), profile(2)] });
    const calls = new Map();
    const activity = [];
    const events = [];
    const handler = createOwnerEaserNoticesHandler({
      getSb: () => r.sb, verify: () => true,
      send: async m => {
        const id = m.meta.recipientUserId;
        const n = (calls.get(id) || 0) + 1;
        calls.set(id, n);
        if (id === u(1) && n === 1) return { ok: false, error: 'Email provider rejected the send (HTTP 429).', retryScheduled: false };
        if (id === u(1)) return second;
        return { ok: true, providerAccepted: true };
      },
      acquireLease: async () => ({ ok: true, token: 't' }), releaseLease: async () => {},
      log: async (_sb, a) => { activity.push(a); return { ok: true }; },
      record: async (_sb, e) => { events.push(e); return { ok: true }; },
      now: () => OPEN_NOW,
      audienceDeps: { isStripeConnectEnabled: () => true },
    });
    const out = res();
    await handler({ method: 'POST', headers: {}, body: { action: 'send', key: HOLIDAY.key, confirmCount: 2 } }, out);
    assert.equal(calls.get(u(1)), 2, `${label}: the governor retried`);
    assert.equal(out.body.summary.sent, expect.sent, `${label}: sent`);
    assert.equal(out.body.summary.failed, expect.failed, `${label}: one Easer, one outcome`);
    assert.equal(out.body.summary.queued, expect.queued, `${label}: queued`);
    assert.equal(out.body.summary.leftForNextPress, 0, `${label}: nobody left over`);
    assert.equal(out.body.ok, true, `${label}: not shown to the owner as an error`);
    assert.deepEqual(out.body.failures, []);
    assert.doesNotMatch(activity[0].description, /failed/, `${label}: the activity log tells the truth`);
    assert.equal(events[0].reason_code, 'easer_notice_sent');
    const total = expect.sent + expect.queued;
    assert.equal(total, 2, `${label}: two Easers, two outcomes`);
  }

  // F4 (demo): a failed demo lookup does not let a demo account in.
  const demo = harness({ profiles: [profile(1), profile(2, { is_demo_account: true })] });
  const failOpen = { loadDemoEaserIds: async () => new Set(), isStripeConnectEnabled: () => true };
  const demoAudience = await HOLIDAY.loadAudience(demo.sb, failOpen);
  assert.deepEqual(demoAudience.recipients.map(r => r.id), [u(1)], 'the row flag keeps a demo account out');
  assert.deepEqual(demoAudience.excluded.demo.map(r => r.id), [u(2)]);
  const demoCall = demo.sb.calls.find(c => c.table === 'profiles');
  assert.match(demoCall.cols, /is_demo_account/, 'the audience query reads the flag itself');
  // The owner check reads profiles.is_owner off the row; a select without it would let the owner in silently.
  assert.match(demoCall.cols, /\bis_owner\b/, 'the holiday audience query selects is_owner');
  const ownerTax = harness({ profiles: [profile(1)] });
  await TAX.loadAudience(ownerTax.sb, { ...failOpen, loadContractorTaxYear: async () => ({ available: true, easers: [{ assemblerId: u(1), stripePaidCents: 300000, ytdPaidCents: 300000 }] }) });
  assert.match(ownerTax.sb.calls.find(c => c.table === 'profiles').cols, /\bis_owner\b/, 'the tax audience query selects is_owner');
  const taxDemo = await TAX.loadAudience(demo.sb, { ...failOpen, loadContractorTaxYear: async () => ({ available: true, easers: [{ assemblerId: u(2), stripePaidCents: 300000, ytdPaidCents: 300000 }] }) });
  assert.equal(taxDemo.recipients.length, 0, 'the tax audience too');
  // Before migration 106 the column is missing: the audience still loads.
  const old = harness({ profiles: [profile(1)] });
  old.tables.__missingColumns = { profiles: ['is_demo_account'] };
  const oldAudience = await HOLIDAY.loadAudience(old.sb, failOpen);
  assert.equal(oldAudience.ok, true);
  assert.deepEqual(oldAudience.recipients.map(r => r.id), [u(1)]);

  // F5: the confirmation states what one press sends.
  const many = Array.from({ length: PER_RUN_CAP + 7 }, (_, i) => profile(300 + i));
  const big = harness({ profiles: many });
  const bigState = (await big.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(bigState.pendingCount, PER_RUN_CAP + 7);
  assert.equal(bigState.thisPressCount, PER_RUN_CAP, 'one press sends at most the per-press cap');
  process.env.EMAIL_DAILY_CEILING = '3';
  const ceiling = harness({ profiles: [profile(1), profile(2), profile(3), profile(4)] });
  ceiling.tables.notification_log.push({ channel: 'email', status: 'provider_accepted', sent_at: new Date().toISOString(), notification_type: 'other' });
  const ceilingState = (await ceiling.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(ceilingState.thisPressCount, 2, 'and no more than is left of the 24-hour ceiling');
  ceiling.tables.notification_log.push({ channel: 'email', status: 'provider_accepted', sent_at: new Date().toISOString(), notification_type: 'other' }, { channel: 'email', status: 'provider_accepted', sent_at: new Date().toISOString(), notification_type: 'other' });
  const fullState = (await ceiling.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.equal(fullState.canSend, false);
  assert.match(fullState.sendRefusal, /^Today's email limit \(3 in 24 hours\) is reached\./, 'a spent ceiling disables Send with the reason');
  delete process.env.EMAIL_DAILY_CEILING;

  // F6: the owner payload carries the left-out lists (names, never addresses).
  const ex = harness({ profiles: [profile(1), profile(2, { email: 'not-an-email' }), profile(3, { is_demo_account: true })] });
  const exState = (await ex.call('GET')).body.notices.find(n => n.key === HOLIDAY.key);
  assert.deepEqual(exState.excluded.noEmail, [{ id: u(2), name: 'Easer Number2' }]);
  assert.deepEqual(exState.excluded.demo, [{ id: u(3), name: 'Easer Number3' }]);
  assert.ok(!JSON.stringify(exState).includes('not-an-email'));
  console.log('PASS review round: final refusals and block list are "Cannot be sent", one outcome per Easer, demo safe, press size stated');
}

// ── Wiring ───────────────────────────────────────────────────────────────────
{
  const html = await read('owner/index.html');
  assert.match(html, /<a data-view="easer-notices">/, 'the panel is in the owner menu');
  const easersGroup = html.slice(html.indexOf('<div class="sidebar-label">Easers</div>'), html.indexOf('<div class="sidebar-label">Money</div>'));
  assert.ok(easersGroup.includes('data-view="easer-notices"'), 'under Easers');
  assert.match(html, /<script src="\/owner\/assets\/easer-notices\.js" defer><\/script>/);
  assert.match(html, /\$easerNoticesView/);
  const panel = await read('owner/assets/easer-notices.js');
  assert.match(panel, /rows\.length/, 'the panel shows the length of the list the server sent');
  assert.doesNotMatch(panel, /\.filter\(/, 'the panel never rebuilds a list of its own');
  assert.match(panel, /n\.sendRefusal/, 'a disabled Send shows the server\'s reason');
  const vercel = JSON.parse(await read('vercel.json'));
  assert.equal(vercel.functions['api/owner/easer-notices.js']?.maxDuration, 300, 'a long send has time to finish its per-press cap');
  console.log('PASS wiring: owner menu under Easers, panel renders server lists, function time limit set');
}

console.log('Easer notices: PASS');

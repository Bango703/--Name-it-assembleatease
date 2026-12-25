// Consent to engagement email: a category link turns off that one category and
// nothing else; before migration 147 it stops all marketing email instead, so an
// unsubscribe always works; the link without c= behaves as it always has; the
// preference page opens only for its own address and saves what the person
// chose; a spam complaint stops all marketing email, turns off every commercial
// category and cannot be undone from a link; and a click is recorded once.
// Invented people only; the .test domain is reserved and never delivers.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Webhook } from 'svix';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import { loadHandler } from './lib/review-harness.mjs';

process.env.UNSUBSCRIBE_SECRET = 'engagement-preferences-test-secret';
process.env.SENTRY_DSN = 'off';
globalThis.fetch = async () => { throw new Error('network is off in engagement tests'); };

const broadcast = await import('../api/_broadcast.js');
const prefs = await import('../api/_email-preferences.js');
const page = await import('../api/_email-preferences-page.js');
const { createEmailPreferencesHandler } = await import('../api/email-preferences.js');
const {
  normalizeEmail, verifyUnsubToken, verifyScopedToken, categoryUnsubscribeScope, makeUnsubToken, makeScopedToken,
  emailPreferencesUrl, categoryUnsubscribeUrl, EMAIL_PREFERENCES_SCOPE,
} = broadcast;
const { PAGE_COPY } = page;

const DANA = 'dana@inbox.test';
const MARCUS = 'marcus@inbox.test';
const missing = { code: '42P01', message: 'relation "email_preferences" does not exist' };

const database = (tables = {}, options = {}) => createFakeSupabase({
  tables: { email_suppressions: [], email_preferences: [], email_marketing_optins: [], profiles: [], notification_log: [], ...tables },
  ...options,
});

const response = () => ({
  statusCode: 200, body: null, headers: {},
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; },
  send(value) { this.body = value; return this; },
  setHeader(name, value) { this.headers[name] = value; },
});

const paramsOf = url => Object.fromEntries(new URL(url.replace(/&amp;/g, '&')).searchParams);

// ---------------------------------------------------------------- unsubscribe
async function unsubscribe(db, method, params) {
  const { handler } = await loadHandler('api/unsubscribe.js', {
    getSupabase: () => db, normalizeEmail, verifyUnsubToken, verifyScopedToken, categoryUnsubscribeScope, makeUnsubToken,
    emailPreferencesUrl, isPreferenceCategory: prefs.isPreferenceCategory, setCategoryPreference: prefs.setCategoryPreference,
    unsubscribeAll: prefs.unsubscribeAll,
    categoryUnsubscribedPage: page.categoryUnsubscribedPage, messagePage: page.messagePage, allUnsubscribedPage: page.allUnsubscribedPage, PAGE_COPY,
  });
  const res = response();
  await handler(method === 'GET' ? { method, query: params, body: {} } : { method, query: params, body: {} }, res);
  return res;
}

// 1. A category link turns off that category only, GET or one-click POST.
for (const method of ['GET', 'POST']) {
  const db = database();
  const res = await unsubscribe(db, method, paramsOf(categoryUnsubscribeUrl(DANA, 'customer_updates')));
  assert.equal(res.statusCode, 200, method);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Robots-Tag'], 'noindex, nofollow');
  assert.equal(db.db.email_preferences.length, 1);
  assert.equal(db.db.email_preferences[0].category, 'customer_updates');
  assert.equal(db.db.email_preferences[0].source, 'one_click');
  assert.ok(db.db.email_preferences[0].opted_out_at);
  assert.equal(db.db.email_suppressions.length, 0, 'a category link does not stop all marketing email');
  assert.ok(res.body.includes('You will no longer receive project ideas and news from AssembleAtEase.'));
  assert.ok(res.body.includes(PAGE_COPY.bookingMailNote));
  const allToken = res.body.match(/name="t" value="([0-9a-f]+)"/)[1];
  assert.ok(verifyUnsubToken(DANA, allToken), 'the "stop all" button carries a working all-marketing token');
  const prefsLink = res.body.match(/href="(https:\/\/www\.assembleatease\.com\/api\/email-preferences[^"]+)"/)[1];
  const p = paramsOf(prefsLink);
  assert.ok(verifyScopedToken(DANA, EMAIL_PREFERENCES_SCOPE, p.t), 'the preference link opens this address only');
}
{
  const db = database();
  const again = paramsOf(categoryUnsubscribeUrl(DANA, 'customer_reminders'));
  await unsubscribe(db, 'GET', again);
  await unsubscribe(db, 'GET', again);
  assert.equal(db.db.email_preferences.length, 1, 'clicking twice is one opt-out');
  const reminders = await unsubscribe(db, 'GET', again);
  assert.ok(reminders.body.includes('You will no longer receive AssembleCash reminders from AssembleAtEase.'), 'a product name keeps its capital');
}

// 2. Tokens cannot be swapped between scopes, categories or addresses.
{
  const db = database();
  const cat = paramsOf(categoryUnsubscribeUrl(DANA, 'customer_updates'));
  for (const params of [
    { ...cat, c: 'customer_reminders' },
    { ...cat, t: makeUnsubToken(DANA) },
    { ...cat, t: makeScopedToken(DANA, EMAIL_PREFERENCES_SCOPE) },
    { ...cat, e: MARCUS },
    { ...cat, c: 'everything' },
    { ...cat, t: '' },
  ]) {
    const res = await unsubscribe(db, 'GET', params);
    assert.equal(res.statusCode, 400, JSON.stringify(params));
    assert.ok(res.body.includes(PAGE_COPY.invalidTitle));
  }
  assert.equal(db.db.email_preferences.length + db.db.email_suppressions.length, 0, 'nothing written for a bad link');
  // A category token does not work as the all-marketing token.
  const res = await unsubscribe(db, 'GET', { e: DANA, t: cat.t });
  assert.equal(res.statusCode, 400);
  assert.equal(db.db.email_suppressions.length, 0);
}

// 3. Before migration 147 a category link stops all marketing email.
{
  const db = database({}, { failOn: { email_preferences: { upsert: missing, select: missing } } });
  const res = await unsubscribe(db, 'GET', paramsOf(categoryUnsubscribeUrl(DANA, 'customer_updates')));
  assert.equal(res.statusCode, 200);
  assert.equal(db.db.email_suppressions.length, 1);
  assert.equal(db.db.email_suppressions[0].email, DANA);
  assert.equal(db.db.email_suppressions[0].source, 'one_click');
  assert.ok(res.body.includes(PAGE_COPY.allDoneTitle));
  assert.ok(res.body.includes(PAGE_COPY.allDoneBody));
}
// A write that fails for another reason says so and saves nothing.
{
  const db = database({}, { failOn: { email_preferences: { upsert: { code: '57014', message: 'canceling statement due to statement timeout' } } } });
  const res = await unsubscribe(db, 'GET', paramsOf(categoryUnsubscribeUrl(DANA, 'customer_updates')));
  assert.equal(res.statusCode, 500);
  assert.ok(res.body.includes(PAGE_COPY.errorBody));
  assert.equal(db.db.email_suppressions.length, 0);
}

// 4. Without c= the link behaves as before: all marketing email stops.
{
  const db = database({ email_marketing_optins: [{ email: DANA, name: 'Dana Whitfield', source: 'site' }] });
  const res = await unsubscribe(db, 'GET', paramsOf(broadcast.unsubscribeUrl(DANA)));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(db.db.email_suppressions.map(r => [r.email, r.reason, r.source]), [[DANA, 'unsubscribe', 'one_click']]);
  assert.equal(db.db.email_marketing_optins.length, 0);
  assert.ok(res.body.includes(PAGE_COPY.allDoneTitle), 'the stop-all link shows the same page as every other stop-all');
  assert.ok(res.body.includes(PAGE_COPY.allDoneBody));
  assert.ok(res.body.includes(PAGE_COPY.bookingMailNote));
  const bad = await unsubscribe(database(), 'GET', { e: DANA, t: 'nope' });
  assert.equal(bad.statusCode, 400);
  assert.ok(bad.body.includes(PAGE_COPY.invalidTitle));
  assert.ok(!/not valid/i.test(PAGE_COPY.invalidTitle), 'the invalid-link title names what happened in plain words');
  // A failed write says so.
  const failing = database({}, { failOn: { email_suppressions: { upsert: { code: '57014', message: 'timeout' } } } });
  const failed = await unsubscribe(failing, 'GET', paramsOf(broadcast.unsubscribeUrl(DANA)));
  assert.equal(failed.statusCode, 500);
  assert.ok(failed.body.includes(PAGE_COPY.errorBody));
  const put = await unsubscribe(database(), 'PUT', {});
  assert.equal(put.statusCode, 405);
}

// ---------------------------------------------------------- preference page
async function preferences(db, method, { query = {}, body = undefined } = {}) {
  const res = response();
  await createEmailPreferencesHandler({ getSb: () => db })({ method, query, body }, res);
  return res;
}
const prefsQuery = email => paramsOf(emailPreferencesUrl(email));
const form = (email, fields) => ({ e: email, t: makeScopedToken(email, EMAIL_PREFERENCES_SCOPE), form: '1', ...fields });
const checkbox = (html, key) => html.match(new RegExp(`<input type="checkbox" name="${key}"[^>]*>`))?.[0] || '';

// 5. The page opens only with this address's preference token.
{
  const db = database();
  const res = await preferences(db, 'GET', { query: prefsQuery(DANA) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Robots-Tag'], 'noindex, nofollow');
  assert.match(checkbox(res.body, 'keep_customer_updates'), / checked/);
  assert.match(checkbox(res.body, 'keep_customer_reminders'), / checked/);
  assert.equal(checkbox(res.body, 'keep_easer_weekly'), '', 'a customer sees customer emails only');
  assert.ok(res.body.includes('AssembleAtEase LLC'), 'the page carries the legal name');
  for (const query of [
    { e: DANA, t: makeUnsubToken(DANA) },
    { e: DANA, t: makeScopedToken(DANA, categoryUnsubscribeScope('customer_updates')) },
    { e: MARCUS, t: prefsQuery(DANA).t },
    {},
  ]) {
    const bad = await preferences(db, 'GET', { query });
    assert.equal(bad.statusCode, 400, JSON.stringify(query));
  }
  assert.equal((await preferences(db, 'DELETE', { query: prefsQuery(DANA) })).statusCode, 405);
  const easer = database({ profiles: [{ id: 'p1', role: 'assembler', email: MARCUS }] });
  const easerPage = await preferences(easer, 'GET', { query: prefsQuery(MARCUS) });
  assert.match(checkbox(easerPage.body, 'keep_easer_weekly'), / checked/, 'an Easer also sees Easer emails');
  assert.match(checkbox(easerPage.body, 'keep_easer_updates'), / checked/);
}

// 6. Saving: an unticked box turns that category off, a ticked box back on.
{
  const db = database();
  const off = await preferences(db, 'POST', { body: form(DANA, { keep_customer_reminders: '1' }) });
  assert.equal(off.statusCode, 200);
  assert.ok(off.body.includes(PAGE_COPY.prefsSaved));
  assert.deepEqual(db.db.email_preferences.map(r => [r.category, Boolean(r.opted_out_at), r.source]), [['customer_updates', true, 'preference_center']]);
  assert.doesNotMatch(checkbox(off.body, 'keep_customer_updates'), / checked/);
  const on = await preferences(db, 'POST', { body: new URLSearchParams(form(DANA, { keep_customer_updates: '1', keep_customer_reminders: '1' })).toString() });
  assert.equal(on.statusCode, 200, 'an unparsed form body works too');
  assert.equal(db.db.email_preferences[0].opted_out_at, null);
  assert.equal(db.db.email_suppressions.length, 0);
  // Form fields for a category this address is not shown are ignored.
  await preferences(db, 'POST', { body: form(DANA, { keep_customer_updates: '1', keep_customer_reminders: '1' }) });
  assert.ok(!db.db.email_preferences.some(r => r.category.startsWith('easer_')));
}

// 7. Stop all, then receive again.
{
  const db = database();
  const stop = await preferences(db, 'POST', { body: form(DANA, { keep_customer_updates: '1', keep_customer_reminders: '1', stop_all: '1' }) });
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(db.db.email_suppressions.map(r => [r.email, r.reason, r.source]), [[DANA, 'unsubscribe', 'preference_center']]);
  assert.ok(stop.body.includes(PAGE_COPY.prefsAllOff));
  assert.equal(checkbox(stop.body, 'keep_customer_updates'), '', 'no category box is offered while all marketing email is stopped');
  assert.equal(checkbox(stop.body, 'keep_customer_reminders'), '');
  assert.ok(stop.body.includes(PAGE_COPY.prefsAllOffCategories), 'the page says every category is off');
  assert.ok(stop.body.includes(prefs.PREFERENCE_CATEGORIES.customer_updates.label) && stop.body.includes(prefs.PREFERENCE_CATEGORIES.customer_reminders.label));
  assert.ok(stop.body.includes(PAGE_COPY.bookingMailNote));
  assert.ok(stop.body.includes(PAGE_COPY.prefsAllOn));
  const resume = await preferences(db, 'POST', { body: form(DANA, { resume_all: '1' }) });
  assert.equal(resume.statusCode, 200);
  assert.equal(db.db.email_suppressions.length, 0);
  assert.equal(db.db.email_preferences.length, 0, 'locked boxes are not read as unticked');
}

// 8. Before migration 147 the page still works; turning a category off stops all marketing email.
{
  const db = database({}, { failOn: { email_preferences: { select: missing, upsert: missing } } });
  const get = await preferences(db, 'GET', { query: prefsQuery(DANA) });
  assert.equal(get.statusCode, 200);
  const off = await preferences(db, 'POST', { body: form(DANA, { keep_customer_reminders: '1' }) });
  assert.equal(off.statusCode, 200);
  assert.equal(db.db.email_suppressions.length, 1);
  assert.ok(off.body.includes(PAGE_COPY.allDoneBody));
  const unreadable = database({}, { failOn: { email_suppressions: { select: { code: '57014', message: 'timeout' } } } });
  assert.equal((await preferences(unreadable, 'GET', { query: prefsQuery(DANA) })).statusCode, 503, 'an unreadable state is never shown as "all on"');
}

// ------------------------------------------------------------ Resend webhook
const SECRET = `whsec_${Buffer.from('engagement-preferences-webhook-secret').toString('base64')}`;
process.env.RESEND_WEBHOOK_SECRET = SECRET;
let eventSeq = 0;
async function webhook(db, type, data = {}, { svixId = `msg_${++eventSeq}`, rpcResult = null } = {}) {
  const { handler } = await loadHandler('api/webhooks/resend.js', {
    Webhook, getSupabase: () => db, normalizeEmail,
    suppressForComplaint: prefs.suppressForComplaint, isEngagementSchemaMissing: prefs.isEngagementSchemaMissing,
  });
  const created = new Date('2027-03-02T16:00:00Z');
  const body = JSON.stringify({ type, created_at: created.toISOString(), data: { email_id: 're_engagement_1', created_at: created.toISOString(), ...data } });
  const now = new Date();
  const signature = new Webhook(SECRET).sign(svixId, now, body);
  const req = Readable.from([Buffer.from(body)]);
  req.method = 'POST';
  req.headers = { 'svix-id': svixId, 'svix-timestamp': String(Math.floor(now.getTime() / 1000)), 'svix-signature': signature };
  db.rpcResult = rpcResult;
  const res = response();
  await handler(req, res);
  return res;
}
const hookDb = (tables = {}, options = {}) => {
  const db = database(tables, {
    ...options,
    rpc: { apply_resend_delivery_event_v1: () => ({ data: [db.rpcResult || { event_recorded: true, notification_found: true, notification_status: 'complained' }], error: null }) },
  });
  return db;
};

// 9. A complaint stops all marketing email and turns off every commercial category.
{
  const db = hookDb({ email_suppressions: [{ email: DANA, reason: 'unsubscribe', source: 'one_click' }] });
  const res = await webhook(db, 'email.complained', { to: ['Dana@Inbox.test'] });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(db.db.email_suppressions.map(r => [r.email, r.reason, r.source]), [[DANA, 'complaint', 'complaint']], 'a complaint overwrites an earlier unsubscribe');
  assert.deepEqual(db.db.email_preferences.map(r => [r.category, r.source]).sort(), [['customer_updates', 'complaint'], ['easer_updates', 'complaint']]);
  // A duplicate delivery of the event applies it again, harmlessly.
  const dup = await webhook(db, 'email.complained', { to: [DANA] }, { svixId: 'msg_dup', rpcResult: { event_recorded: false } });
  assert.equal(dup.statusCode, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(db.db.email_suppressions.length, 1);
  // Nothing a link does undoes it.
  await prefs.unsubscribeAll(db, DANA, { source: 'one_click' });
  assert.equal(db.db.email_suppressions[0].reason, 'complaint', 'a later unsubscribe does not overwrite a complaint');
  const resume = await preferences(db, 'POST', { body: form(DANA, { resume_all: '1' }) });
  assert.ok(resume.body.includes(PAGE_COPY.prefsComplaint));
  assert.equal(db.db.email_suppressions.length, 1, '"receive again" is refused after a complaint');
  db.db.email_suppressions = [];
  const keep = await preferences(db, 'POST', { body: form(DANA, { keep_customer_updates: '1', keep_customer_reminders: '1' }) });
  assert.equal(keep.statusCode, 200);
  assert.ok(db.db.email_preferences.find(r => r.category === 'customer_updates').opted_out_at, 'a complaint opt-out is not ticked back on');
  assert.match(checkbox(keep.body, 'keep_customer_updates'), / disabled/);
  const reopen = await prefs.setCategoryPreference(db, DANA, 'customer_updates', false);
  assert.equal(reopen.complaint, true);
  // A later category opt-out (link or page) never replaces the complaint row.
  const again = await prefs.setCategoryPreference(db, DANA, 'customer_updates', true, { source: 'one_click' });
  assert.equal(again.ok, true);
  assert.equal(db.db.email_preferences.find(r => r.category === 'customer_updates').source, 'complaint', 'a one-click opt-out keeps the complaint source');
  await unsubscribe(db, 'GET', paramsOf(categoryUnsubscribeUrl(DANA, 'customer_updates')));
  assert.equal(db.db.email_preferences.find(r => r.category === 'customer_updates').source, 'complaint', 'a category link keeps it too');
  assert.equal(db.db.email_preferences.filter(r => r.category === 'customer_updates').length, 1);
}
// The stop-all link after a complaint keeps the complaint reason.
{
  const db = hookDb({});
  await webhook(db, 'email.complained', { to: [DANA] });
  const res = await unsubscribe(db, 'GET', paramsOf(broadcast.unsubscribeUrl(DANA)));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(db.db.email_suppressions.map(r => [r.email, r.reason, r.source]), [[DANA, 'complaint', 'complaint']], 'a later stop-all click keeps the complaint');
}
// Without a recipient on the event, the logged address is used.
{
  const db = hookDb({ notification_log: [{ id: 'n1', channel: 'email', provider_id: 're_engagement_1', recipient_email: MARCUS }] });
  const res = await webhook(db, 'email.complained', {});
  assert.equal(res.statusCode, 200);
  assert.deepEqual(db.db.email_suppressions.map(r => r.email), [MARCUS]);
}
// Before migration 147 the suppression still holds; a failed write asks the provider to retry.
{
  const db = hookDb({}, { failOn: { email_preferences: { upsert: missing } } });
  assert.equal((await webhook(db, 'email.complained', { to: [DANA] })).statusCode, 200);
  assert.equal(db.db.email_suppressions[0].reason, 'complaint');
  const failing = hookDb({}, { failOn: { email_preferences: { upsert: { code: '57014', message: 'timeout' } } } });
  assert.equal((await webhook(failing, 'email.complained', { to: [DANA] })).statusCode, 503);
  const noSuppression = hookDb({}, { failOn: { email_suppressions: { upsert: { code: '57014', message: 'timeout' } } } });
  assert.equal((await webhook(noSuppression, 'email.complained', { to: [DANA] })).statusCode, 503);
  const noLookup = hookDb({}, { failOn: { notification_log: { select: { code: '57014', message: 'timeout' } } } });
  assert.equal((await webhook(noLookup, 'email.complained', {})).statusCode, 503);
}

// 10. A click is recorded once and never changes delivery status.
{
  const db = hookDb({ notification_log: [
    { id: 'n1', channel: 'email', provider_id: 're_engagement_1', recipient_email: DANA, status: 'delivered', clicked_at: null },
    { id: 'n2', channel: 'email', provider_id: 're_other', recipient_email: MARCUS, status: 'delivered', clicked_at: null },
  ] });
  const res = await webhook(db, 'email.clicked', { to: [DANA] }, { rpcResult: { event_recorded: true, notification_found: true, notification_status: 'delivered' } });
  assert.equal(res.statusCode, 200);
  assert.equal(db.db.notification_log[0].clicked_at, '2027-03-02T16:00:00.000Z');
  assert.equal(db.db.notification_log[0].status, 'delivered');
  assert.equal(db.db.notification_log[1].clicked_at, null);
  db.db.notification_log[0].clicked_at = '2027-03-01T10:00:00.000Z';
  await webhook(db, 'email.clicked', { to: [DANA] });
  assert.equal(db.db.notification_log[0].clicked_at, '2027-03-01T10:00:00.000Z', 'the first click is kept');
  assert.equal(db.db.email_suppressions.length, 0);
  const before147 = hookDb({ notification_log: [{ id: 'n1', channel: 'email', provider_id: 're_engagement_1' }] }, { missingColumns: { notification_log: ['clicked_at'] } });
  assert.equal((await webhook(before147, 'email.clicked', {})).statusCode, 200, 'before 147 a click is accepted and not stored');
  const failing = hookDb({}, { failOn: { notification_log: { update: { code: '57014', message: 'timeout' } } } });
  assert.equal((await webhook(failing, 'email.clicked', {})).statusCode, 503);
  const opened = await webhook(hookDb(), 'email.opened', {});
  assert.equal(opened.body.ignored, true);
}

console.log('engagement preferences: PASS (category link turns off one category, GET or one-click POST; tokens cannot be swapped; before 147 it stops all marketing email; the link without c= is unchanged; the preference page opens for its own address, saves, stops all and resumes; a complaint stops all marketing email, turns off commercial categories and cannot be undone from a link; a click is recorded once)');

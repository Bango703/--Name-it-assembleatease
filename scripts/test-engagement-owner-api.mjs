// The owner's engagement panel API (api/owner/engagement.js) and the cron
// (api/cron/engagement.js): owner-only, never cached; every count is the
// length of the list beside it; a test copy goes to the owner only and writes
// no send or run row; a pause stops a run; a failed copy check answers with
// the sentence; and without migration 147 the panel says to run it, writes
// refuse with that instruction, and the cron logs a skipped run.
// Invented people only; the .test domain is reserved and never delivers.
import assert from 'node:assert/strict';
import { createFakeSupabase } from './lib/fake-supabase.mjs';

process.env.UNSUBSCRIBE_SECRET = 'engagement-owner-api-test-secret';
process.env.SENTRY_DSN = 'off';
delete process.env.NOTIFY_EMAIL;
delete process.env.OWNER_PERSONAL_PHONE;
globalThis.fetch = async () => { throw new Error('network is off in engagement tests'); };

const { createOwnerEngagementHandler } = await import('../api/owner/engagement.js');
const { createEngagementCronHandler } = await import('../api/cron/engagement.js');
const { runEngagement, PREVIEW_CUSTOMER_LIMIT, SAMPLE_PREVIEW_NAME } = await import('../api/_engagement-run.js');
const { MODE_CHOICES, capsSummary } = await import('../api/owner/engagement.js');
const { CUSTOMER_CAPS, PROGRAM_MODES } = await import('../api/_engagement.js');
const { MIGRATION_147_MESSAGE, MIGRATION_147_REQUIRED, ENGAGEMENT_TEST_TYPE, ENGAGEMENT_PROGRAMS } = await import('../api/_engagement.js');
const { SEASONAL_NOTES } = await import('../api/_engagement-content.js');
const { verifyScopedToken, categoryUnsubscribeScope } = await import('../api/_broadcast.js');

const DAY = 86400000;
const NOW = new Date('2027-03-02T16:00:00Z');
const daysAgo = d => new Date(NOW.getTime() - d * DAY).toISOString();
let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const job = (email, name, completedDaysAgo, extra = {}) => ({
  id: nextId(), ref: `AAE-O${String(seq).padStart(7, '0')}`, status: 'completed', payment_status: 'captured', customer_email: email,
  customer_name: name, service: 'Furniture Assembly', date: daysAgo(completedDaysAgo).slice(0, 10), created_at: daysAgo(completedDaysAgo + 3),
  completed_at: daysAgo(completedDaysAgo), is_test_booking: false, return_visit_required: false, assembler_name: 'Marcus Reed',
  guest_mutation_token_hash: null, payout_paused_at: null, stripe_dispute_hold: false, damage_review_status: null, ...extra,
});
const programRows = modes => ENGAGEMENT_PROGRAMS.map(p => ({ key: p.key, mode: modes[p.key] || 'off', settings: {}, updated_by: null, updated_at: daysAgo(30) }));

function database({ migration = true, modes = {}, bookings = [], tables = {}, failOn = {} } = {}) {
  return createFakeSupabase({
    tables: {
      platform_schema_state: migration ? [{ migration_number: 147 }] : [],
      engagement_programs: migration ? programRows(modes) : [],
      bookings, profiles: [], email_suppressions: [], email_preferences: [], operations_cases: [], notification_log: [],
      engagement_sends: [], engagement_runs: [], engagement_content_blocks: [], engagement_calendar_overrides: [], contact_blocks: [],
      ...tables,
    },
    failOn: migration ? failOn : {
      engagement_programs: { select: { code: '42P01', message: 'relation "engagement_programs" does not exist' }, update: { code: '42P01', message: 'missing' } },
      engagement_content_blocks: { select: { code: '42P01', message: 'missing' } },
      engagement_calendar_overrides: { select: { code: '42P01', message: 'missing' } },
      engagement_sends: { select: { code: '42P01', message: 'missing' } },
      engagement_runs: { select: { code: '42P01', message: 'missing' } },
      email_preferences: { select: { code: '42P01', message: 'missing' } },
      ...failOn,
    },
    missingColumns: migration ? {} : { notification_log: ['clicked_at'] },
  });
}

const response = () => ({
  statusCode: 200, body: null, headers: {},
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; },
  setHeader(name, value) { this.headers[name] = value; },
});

function panel(db, { sent = [], reply = null, verify = () => true, env = {}, extraDeps = {} } = {}) {
  const deps = {
    budget: async () => ({ ceiling: 1000, used: 10, remaining: 990 }),
    loadCreditHolders: async () => new Map(),
    loadBookingItems: async () => new Map(),
    crewSizes: async ids => new Map(ids.map(id => [id, 1])),
    sendEmail: async message => { sent.push(message); return reply ? reply(message) : { ok: true, providerAccepted: true, providerId: 're_test' }; },
    ...extraDeps,
  };
  const handler = createOwnerEngagementHandler({ getSb: () => db, verify, env, clock: () => NOW, deps });
  return async (method, { query = {}, body = {} } = {}) => {
    const res = response();
    await handler({ method, query, body, headers: {} }, res);
    return res;
  };
}

// 1. Owner only, never cached.
{
  const call = panel(database(), { verify: () => false });
  const res = await call('GET');
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: 'Unauthorized' });
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
}

// 2. The overview: every figure opens its rows.
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const db = database({
    modes: { customer_seasonal: 'live' }, bookings: [priya],
    tables: { email_preferences: [{ email: 'omar@inbox.test', category: 'customer_updates', opted_out_at: daysAgo(2), source: 'one_click' }] },
  });
  await runEngagement(db, { now: NOW, env: { ENGAGEMENT_EMAILS_ENABLED: 'true' }, deps: {
    sendEmail: async () => ({ ok: true, providerAccepted: true, providerId: 're_1' }), governedSend: async (l, f) => { await f(l[0]); return { attempted: 1 }; },
    budget: async () => ({ remaining: 1000 }), minSendIntervalMs: () => 0, sleep: async () => {}, loadCreditHolders: async () => new Map(),
  } });
  const res = await panel(db)('GET');
  assert.equal(res.statusCode, 200);
  const body = res.body;
  assert.equal(body.ready, true);
  assert.equal(body.setupRequired, null);
  assert.equal(body.masterSwitch.enabled, false);
  assert.match(body.masterSwitch.message, /ENGAGEMENT_EMAILS_ENABLED/);
  assert.deepEqual(body.programs.map(p => p.key), ENGAGEMENT_PROGRAMS.map(p => p.key));
  const seasonal = body.programs.find(p => p.key === 'customer_seasonal');
  assert.equal(seasonal.mode, 'live');
  assert.equal(seasonal.nextSend.active, false, 'not active while the master switch is off');
  const runView = seasonal.lastRun;
  for (const name of ['eligible', 'sent', 'queued', 'failed', 'wouldSend']) {
    assert.equal(runView[name].count, runView[name].rows.length, `${name}: the count is the list`);
  }
  assert.equal(runView.sent.count, 1);
  assert.equal(runView.sent.rows[0].email, 'priya@inbox.test');
  for (const group of runView.skipped) assert.equal(group.count, group.rows.length, `skipped ${group.reason}: the count is the list`);
  assert.equal(body.optOuts.count, body.optOuts.rows.length);
  assert.equal(body.optOuts.rows[0].label, 'Project ideas and news');
  assert.ok(body.notBuilt.some(p => p.key === 'customer_referral'));
  assert.deepEqual(body.calendar.notes.map(n => n.noteKey).slice(0, 1), ['spring_outdoor']);
  assert.equal(body.budget.switchedOff, true, 'the master switch is off');
  assert.equal(body.budget.engagementAllowance, 0, 'nothing is allowed while the switch is off');
  const switchedOn = (await panel(db, { env: { ENGAGEMENT_EMAILS_ENABLED: 'true' } })('GET')).body;
  assert.equal(switchedOn.budget.switchedOff, false);
  assert.equal(switchedOn.budget.engagementAllowance, 200, 'min(200, 60% of 990)');
  assert.deepEqual(body.problems, []);
}

// 3. Without migration 147: the instruction, default modes, refused writes, working preview and test copy.
{
  const db = database({ migration: false, bookings: [job('priya@inbox.test', 'Priya Natarajan', 100)] });
  const sent = [];
  const call = panel(db, { sent });
  const res = await call('GET');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ready, false);
  assert.deepEqual(res.body.setupRequired, { code: MIGRATION_147_REQUIRED, message: MIGRATION_147_MESSAGE });
  assert.ok(res.body.programs.every(p => p.mode === 'off' && p.lastRun === null));
  for (const body of [
    { action: 'set_mode', program: 'customer_seasonal', mode: 'live' },
    { action: 'pause', program: 'customer_seasonal', paused: true },
    { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', fields: { subject: 'New subject' } },
    { action: 'calendar_override', eventKey: 'note:spring_outdoor', year: 2027, skip: true },
  ]) {
    const write = await call('POST', { body });
    assert.equal(write.statusCode, 409, `${body.action} refuses without 147`);
    assert.deepEqual(write.body, { error: MIGRATION_147_MESSAGE, code: MIGRATION_147_REQUIRED });
  }
  const history = await call('GET', { query: { view: 'history', program: 'customer_seasonal' } });
  assert.equal(history.statusCode, 409);
  const preview = await call('POST', { body: { action: 'preview', program: 'customer_seasonal', email: 'priya@inbox.test' } });
  assert.equal(preview.statusCode, 200);
  assert.ok(preview.body.html.includes('<!DOCTYPE html>'));
  assert.match(preview.body.note, /Migration 147 is not applied/);
  const test = await call('POST', { body: { action: 'test', program: 'customer_seasonal', email: 'priya@inbox.test' } });
  assert.equal(test.statusCode, 200);
  assert.equal(sent.length, 1);
  const blocks = await call('GET', { query: { view: 'blocks', program: 'customer_win_back' } });
  assert.equal(blocks.statusCode, 200);
  assert.equal(blocks.body.available, false);
  assert.equal(blocks.body.blocks[0].current.source, 'default');

  // The cron logs a skipped run and answers 200.
  process.env.CRON_SECRET = 'cron-test-secret';
  const logged = [];
  const cron = createEngagementCronHandler({ getSb: () => db, run: sb => runEngagement(sb, { now: NOW, env: { ENGAGEMENT_EMAILS_ENABLED: 'true' } }), log: async (name, row) => logged.push({ name, ...row }) });
  const unauthorized = response();
  await cron({ headers: {} }, unauthorized);
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(logged.length, 0, 'a refused call is not a run');
  const cronRes = response();
  await cron({ headers: { authorization: 'Bearer cron-test-secret' } }, cronRes);
  assert.equal(cronRes.statusCode, 200);
  assert.equal(cronRes.body.skipped, MIGRATION_147_MESSAGE);
  assert.equal(logged[0].name, 'engagement');
  assert.equal(logged[0].status, 'partial');
  assert.match(logged[0].errorText, /^Skipped: The engagement emails need database migration 147/);
  const offRes = response();
  await createEngagementCronHandler({ getSb: () => db, run: sb => runEngagement(sb, { now: NOW, env: {} }), log: async (name, row) => logged.push({ name, ...row }) })(
    { headers: { authorization: 'Bearer cron-test-secret' } }, offRes);
  assert.equal(offRes.body.disabled, true);
  assert.equal(logged[1].status, 'ok', 'the switch being off is not an alert');
}

// 4. Mode and pause.
{
  const db = database();
  const call = panel(db);
  assert.equal((await call('POST', { body: { action: 'set_mode', program: 'customer_seasonal', mode: 'loud' } })).statusCode, 400);
  assert.equal((await call('POST', { body: { action: 'set_mode', program: 'not_a_program', mode: 'live' } })).statusCode, 400);
  const live = await call('POST', { body: { action: 'set_mode', program: 'customer_seasonal', mode: 'live' } });
  assert.equal(live.statusCode, 200);
  assert.match(live.body.message, /Nothing sends until ENGAGEMENT_EMAILS_ENABLED is true/);
  assert.equal(db.db.engagement_programs.find(p => p.key === 'customer_seasonal').mode, 'live');
  const pause = await call('POST', { body: { action: 'pause', program: 'customer_seasonal', paused: true } });
  assert.equal(pause.statusCode, 200);
  assert.equal(db.db.engagement_programs.find(p => p.key === 'customer_seasonal').settings.paused, true);
  assert.equal((await call('POST', { body: { action: 'pause', program: 'customer_seasonal', paused: 'yes' } })).statusCode, 400);
  // A paused program does not run.
  db.db.bookings.push(job('priya@inbox.test', 'Priya Natarajan', 100));
  const sent = [];
  const out = await runEngagement(db, { now: NOW, env: { ENGAGEMENT_EMAILS_ENABLED: 'true' }, deps: { sendEmail: async m => { sent.push(m); return { ok: true, providerAccepted: true }; } } });
  assert.equal(out.body.disabled, true);
  assert.equal(sent.length, 0, 'pause stops a run');
}

// 5. Preview with a real customer, and the test copy to the owner only.
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const dana = job('dana@inbox.test', 'Dana Whitfield', 5);
  const db = database({ modes: { customer_seasonal: 'live' }, bookings: [priya, dana] });
  const sent = [];
  const call = panel(db, { sent });
  const preview = await call('POST', { body: { action: 'preview', program: 'customer_seasonal', email: 'Priya@Inbox.test' } });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.recipient.email, 'priya@inbox.test');
  assert.equal(preview.body.wouldSend, true);
  assert.equal(preview.body.subject, SEASONAL_NOTES.spring_outdoor.subject);
  assert.ok(preview.body.preheader);
  assert.ok(preview.body.html.includes('t=preview'), 'per-person links are switched off in a preview');
  assert.ok(!/t=[0-9a-f]{32}/.test(preview.body.html), 'no working token in a preview');
  assert.equal(preview.body.linksDisabled, true);
  const skipped = await call('POST', { body: { action: 'preview', program: 'customer_seasonal', email: 'dana@inbox.test' } });
  assert.equal(skipped.body.wouldSend, false);
  assert.equal(skipped.body.skip.reason, 'recent_job', 'the preview gives the skip reason');
  assert.ok(skipped.body.html, 'and still shows the email');
  const care = await call('POST', { body: { action: 'preview', program: 'customer_care_check_in' } });
  assert.equal(care.body.recipient.email, 'dana@inbox.test', 'without an address: the first person it goes to today');
  assert.equal(care.body.wouldSend, true);
  const notDue = await call('POST', { body: { action: 'preview', program: 'customer_care_check_in', email: 'priya@inbox.test' } });
  assert.equal(notDue.body.skip.reason, 'not_due');
  assert.equal((await call('POST', { body: { action: 'preview', program: 'customer_seasonal', email: 'nobody@inbox.test' } })).statusCode, 404);
  const noteChoice = await call('POST', { body: { action: 'preview', program: 'customer_seasonal', email: 'priya@inbox.test', noteKey: 'gift_assembly' } });
  assert.equal(noteChoice.body.subject, SEASONAL_NOTES.gift_assembly.subject, 'the owner can preview any note');
  assert.equal(noteChoice.body.skip.reason, 'not_due');

  const sendsBefore = db.db.engagement_sends.length;
  const runsBefore = db.db.engagement_runs.length;
  const test = await call('POST', { body: { action: 'test', program: 'customer_seasonal', email: 'priya@inbox.test' } });
  assert.equal(test.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'service@assembleatease.com', 'the owner address only');
  assert.ok(sent[0].subject.startsWith('[TEST] '));
  assert.equal(sent[0].meta.notificationType, ENGAGEMENT_TEST_TYPE);
  assert.equal(sent[0].meta.ownerInitiated, true);
  assert.equal(sent[0].meta.notificationKey, undefined, 'no engagement key');
  assert.equal(sent[0].meta.listUnsubscribe, undefined);
  const unsub = sent[0].html.match(/\/api\/unsubscribe\?e=([^&]+)&amp;c=customer_updates&amp;t=([0-9a-f]+)/);
  assert.equal(decodeURIComponent(unsub[1]), 'service@assembleatease.com', 'links in the test copy belong to the owner address');
  assert.ok(verifyScopedToken('service@assembleatease.com', categoryUnsubscribeScope('customer_updates'), unsub[2]));
  assert.ok(!sent[0].html.includes('priya%40inbox.test'), 'no working customer link reaches the owner');
  assert.match(test.body.message, /Priya Natarajan's details/);
  assert.equal(db.db.engagement_sends.length, sendsBefore, 'a test copy writes no send row');
  assert.equal(db.db.engagement_runs.length, runsBefore, 'and no run row');
  const careTest = await call('POST', { body: { action: 'test', program: 'customer_care_check_in', email: 'dana@inbox.test' } });
  assert.equal(careTest.statusCode, 200);
  assert.match(sent[1].html, /https:\/\/www\.assembleatease\.com\/track#bookingCommunication/, 'the care test links to the tracking page, not the customer booking');
  const failing = panel(db, { sent: [], reply: () => ({ ok: false, error: 'Email provider is not configured.' }) });
  const failed = await failing('POST', { body: { action: 'test', program: 'customer_seasonal', email: 'priya@inbox.test' } });
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.body.error, 'The test copy was not sent: Email provider is not configured.');
  // An empty platform still previews, with an invented sample.
  const empty = await panel(database())('POST', { body: { action: 'preview', program: 'customer_win_back' } });
  assert.equal(empty.body.recipient.sample, true);
  assert.equal(empty.body.wouldSend, false);
  assert.ok(empty.body.html);
}

// 6. The block editor: copy checks answer with the sentence, versions, revert.
{
  const db = database();
  const call = panel(db);
  const refused = await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90',
    fields: { body: 'We check in so that you remember us. Book any time.' } } });
  assert.equal(refused.statusCode, 422);
  assert.equal(refused.body.error, 'Say the fact without the reason. Remove "so that" from: "We check in so that you remember us."');
  assert.equal(refused.body.problems[0].rule, 'explains_rule');
  assert.equal(db.db.engagement_content_blocks.length, 0, 'nothing saved');
  assert.equal((await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', fields: { colour: 'blue' } } })).statusCode, 400);
  assert.equal((await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', year: 2027, fields: { subject: 'x' } } })).statusCode, 400,
    'a block that is the same every year takes no year');
  const saved = await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', baseVersion: 0,
    fields: { subject: 'Time for your next project?' } } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.block.version, 1);
  assert.equal(saved.body.block.fields.subject, 'Time for your next project?');
  assert.ok(saved.body.block.fields.body, 'unchanged fields are stored with it');
  const stale = await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', baseVersion: 0, fields: { subject: 'Another' } } });
  assert.equal(stale.statusCode, 409, 'a stale edit is refused');
  const second = await call('POST', { body: { action: 'save_block', program: 'customer_win_back', blockKey: 'intro:90', baseVersion: 1, fields: { subject: 'Second version' } } });
  assert.equal(second.body.block.version, 2);
  const reverted = await call('POST', { body: { action: 'revert_block', program: 'customer_win_back', blockKey: 'intro:90' } });
  assert.equal(reverted.statusCode, 200);
  assert.equal(reverted.body.block.fields.subject, 'Time for your next project?', 'revert retires the newest version');
  assert.deepEqual(reverted.body.versions.map(v => `${v.version}:${v.status}`), ['2:retired', '1:active']);
  const restored = await call('POST', { body: { action: 'revert_block', program: 'customer_win_back', blockKey: 'intro:90', version: 2 } });
  assert.equal(restored.body.block.version, 3, 'restoring an old version saves it as the newest');
  assert.equal(restored.body.block.fields.subject, 'Second version');
  await call('POST', { body: { action: 'revert_block', program: 'customer_win_back', blockKey: 'intro:90' } });
  await call('POST', { body: { action: 'revert_block', program: 'customer_win_back', blockKey: 'intro:90' } });
  const def = await call('POST', { body: { action: 'revert_block', program: 'customer_win_back', blockKey: 'intro:90' } });
  assert.equal(def.statusCode, 409);
  assert.equal(def.body.error, 'This text is already the default.');
  // A seasonal note for one year, with the photo rule across notes.
  const photo = await call('POST', { body: { action: 'save_block', program: 'customer_seasonal', blockKey: 'note:spring_outdoor', year: 2027,
    fields: { photo: SEASONAL_NOTES.big_game.photo } } });
  assert.equal(photo.statusCode, 422);
  assert.match(photo.body.error, new RegExp(`already used by "${SEASONAL_NOTES.big_game.label}"`));
  const year = await call('POST', { body: { action: 'save_block', program: 'customer_seasonal', blockKey: 'note:spring_outdoor', year: 2027,
    fields: { headline: 'Spring projects, set up in an afternoon' } } });
  assert.equal(year.statusCode, 200);
  assert.equal(year.body.block.year, 2027);
  const view = await call('GET', { query: { view: 'blocks', program: 'customer_seasonal' } });
  const spring = view.body.blocks.find(b => b.key === 'note:spring_outdoor');
  assert.equal(spring.current.fields.headline, 'Spring projects, set up in an afternoon');
  assert.equal(spring.next.source, 'default', 'next year keeps the default');
  assert.ok(view.body.photos.find(p => p.path === SEASONAL_NOTES.big_game.photo).usedBy.length === 1);
}

// 7. The calendar: move or skip for one year, within limits.
{
  const db = database();
  const call = panel(db);
  const bad = async (body, pattern) => {
    const res = await call('POST', { body: { action: 'calendar_override', ...body } });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.body.error, pattern);
  };
  await bad({ eventKey: 'note:spring_outdoor', year: 2030, skip: true }, /this year or next year/);
  await bad({ eventKey: 'thanksgiving', year: 2027, date: '2027-11-30' }, /Choose a date from the calendar/);
  await bad({ eventKey: 'super_bowl', year: 2027, skip: true }, /Only a customer note can be skipped/);
  await bad({ eventKey: 'note:spring_outdoor', year: 2027, date: '2027-06-01' }, /within 45 days of 2027-03-02/);
  await bad({ eventKey: 'note:spring_outdoor', year: 2027, date: '2027-02-30' }, /Choose a new date/);
  const moved = await call('POST', { body: { action: 'calendar_override', eventKey: 'super_bowl', year: 2027, date: '2027-02-21', note: 'NFL schedule' } });
  assert.equal(moved.statusCode, 200);
  assert.equal(db.db.engagement_calendar_overrides[0].updated_by, 'owner');
  const skip = await call('POST', { body: { action: 'calendar_override', eventKey: 'note:spring_outdoor', year: 2027, skip: true } });
  assert.equal(skip.statusCode, 200);
  assert.equal(skip.body.calendar.notes.find(n => n.noteKey === 'spring_outdoor').skipped, true);
  const cleared = await call('POST', { body: { action: 'calendar_clear', eventKey: 'note:spring_outdoor', year: 2027 } });
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.body.calendar.notes.find(n => n.noteKey === 'spring_outdoor').skipped, false);
  assert.equal(db.db.engagement_calendar_overrides.length, 1);
}

// 8. History and stats: every figure is its rows.
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const rebook = { ...job('priya@inbox.test', 'Priya Natarajan', 0), status: 'confirmed', completed_at: null, created_at: daysAgo(1), ref: 'AAE-REBOOK01' };
  const db = database({
    bookings: [priya, rebook],
    tables: {
      engagement_runs: [{ id: nextId(), program_key: 'customer_seasonal', period_key: '2027-02-25', mode: 'live', started_at: daysAgo(5), finished_at: daysAgo(5),
        eligible: 1, sent: 1, skipped: { recent_job: 1 }, detail: { eligible: [{ email: 'priya@inbox.test', periodKey: 'p' }], sent: [{ email: 'priya@inbox.test', periodKey: 'p' }], skipped: { recent_job: [{ email: 'dana@inbox.test', periodKey: 'p', reason: 'recent_job' }] } }, error: null }],
      engagement_sends: [{ id: nextId(), program_key: 'customer_seasonal', period_key: 'spring_outdoor:2027', email: 'priya@inbox.test', status: 'sent', category: 'customer_updates', sent_at: daysAgo(5) }],
      notification_log: [
        { id: nextId(), channel: 'email', notification_type: 'customer_seasonal', recipient_email: 'priya@inbox.test', status: 'delivered', sent_at: daysAgo(5), clicked_at: daysAgo(4) },
        { id: nextId(), channel: 'email', notification_type: 'customer_seasonal', recipient_email: 'kai@inbox.test', status: 'bounced', sent_at: daysAgo(5) },
        { id: nextId(), channel: 'email', notification_type: ENGAGEMENT_TEST_TYPE, recipient_email: 'service@assembleatease.com', status: 'delivered', sent_at: daysAgo(5) },
      ],
      email_preferences: [{ email: 'kai@inbox.test', category: 'customer_updates', opted_out_at: daysAgo(3), source: 'one_click' }],
    },
  });
  const call = panel(db);
  const res = await call('GET', { query: { view: 'history', program: 'customer_seasonal', days: '30' } });
  assert.equal(res.statusCode, 200);
  const h = res.body;
  for (const [name, value] of Object.entries({ runs: h.runs, sends: h.sends, ...h.stats })) {
    assert.equal(value.count, value.rows.length, `${name}: the count is the list`);
  }
  assert.equal(h.stats.sent.count, 2, 'the test copy is not counted');
  assert.equal(h.stats.delivered.count, 1);
  assert.equal(h.stats.bounced.count, 1);
  assert.equal(h.stats.clicked.count, 1);
  assert.equal(h.stats.unsubscribed.count, 1);
  assert.deepEqual(h.stats.bookingsWithin14Days.rows.map(r => r.bookingRef), ['AAE-REBOOK01']);
  assert.equal(h.basis.bookingsWithin14Days, 'email_match_14_days');
  assert.deepEqual(h.runs.rows[0].open, { view: 'run', program: 'customer_seasonal', runDay: '2027-02-25', mode: 'live' });
  const one = await call('GET', { query: h.runs.rows[0].open });
  assert.equal(one.statusCode, 200);
  assert.equal(one.body.run.sent.count, 1);
  assert.equal(one.body.run.skipped[0].count, one.body.run.skipped[0].rows.length);
  assert.equal((await call('GET', { query: { view: 'run', program: 'customer_seasonal', runDay: '2027-01-01', mode: 'live' } })).statusCode, 404);
  const care = await call('GET', { query: { view: 'history', program: 'customer_care_check_in' } });
  assert.equal(care.body.stats.unsubscribed, null, 'the care check-in cannot be turned off, so no figure is shown');
}

function createOwnerEngagementHandlerAt(db, at) {
  const handler = createOwnerEngagementHandler({ getSb: () => db, verify: () => true, env: {}, clock: () => at, deps: {
    budget: async () => ({ ceiling: 1000, used: 10, remaining: 990 }), loadCreditHolders: async () => new Map(),
  } });
  return async (method, { query = {}, body = {} } = {}) => { const res = response(); await handler({ method, query, body, headers: {} }, res); return res; };
}

// 9. What the panel renders comes from here: mode choices, the caps sentence,
// why nothing sends, the customer list, move windows, block scopes, and a
// live check of unsaved text that writes nothing and works without 147.
{
  assert.deepEqual(MODE_CHOICES.map(m => m.value), [...PROGRAM_MODES]);
  assert.deepEqual(MODE_CHOICES.filter(m => m.confirm).map(m => m.value), ['live'], 'only Live asks first');
  assert.ok(MODE_CHOICES.every(m => m.label && m.description));
  const caps = capsSummary();
  assert.ok(caps.includes(`one per ${CUSTOMER_CAPS.MIN_GAP_DAYS} days`) && caps.includes(`${CUSTOMER_CAPS.MAX_PER_RUN} emails`), 'the sentence is built from CUSTOMER_CAPS');
  assert.ok(capsSummary({ ...CUSTOMER_CAPS, MIN_GAP_DAYS: 21 }).includes('one per 21 days'), 'and follows it');

  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const elena = job('elena@inbox.test', 'Elena Vasquez', 200);
  const marcus = job('marcus@inbox.test', 'Marcus Reed', 30);
  const openOnly = { ...job('omar@inbox.test', 'Omar Haddad', 0), status: 'confirmed', completed_at: null, created_at: daysAgo(1) };
  const db = database({ modes: { customer_seasonal: 'shadow', customer_win_back: 'live' }, bookings: [elena, priya, marcus, openOnly] });
  const call = panel(db);
  const overview = (await call('GET')).body;
  assert.deepEqual(overview.modes, MODE_CHOICES);
  assert.equal(overview.capsSummary, caps);
  const byKey = Object.fromEntries(overview.programs.map(p => [p.key, p]));
  assert.equal(byKey.customer_assemblecash_expiring.nextSend.reason, 'Off: nothing is planned or sent.');
  assert.match(byKey.customer_seasonal.nextSend.reason, /ENGAGEMENT_EMAILS_ENABLED/, 'shadow with the switch off: the switch is why');
  assert.match(byKey.customer_win_back.nextSend.reason, /ENGAGEMENT_EMAILS_ENABLED/);
  const enabled = (await panel(db, { env: { ENGAGEMENT_EMAILS_ENABLED: 'true' } })('GET')).body;
  const on = Object.fromEntries(enabled.programs.map(p => [p.key, p]));
  assert.equal(on.customer_win_back.nextSend.active, true);
  assert.equal(on.customer_win_back.nextSend.reason, null);
  assert.equal(on.customer_seasonal.nextSend.reason, 'Shadow: the daily run lists who would get it and sends nothing.');
  assert.equal(byKey.customer_assemblecash_expiring.editable, false, 'no text to edit');
  assert.equal(byKey.customer_win_back.editable, true);
  for (const n of overview.calendar.notes) {
    assert.equal(n.canMove, true);
    assert.equal(n.moveRefusal, null);
    assert.ok(n.moveWindow.from < n.computedDate && n.moveWindow.to > n.computedDate, `${n.noteKey}: the window surrounds the computed date`);
  }

  const january = (await createOwnerEngagementHandlerAt(db, new Date('2027-01-02T16:00:00Z'))('GET')).body;
  // In January the 2026 fourth-quarter tax date (Jan 15, 2027) is in the window; its year is closed.
  const lastYear = january.calendar.events.find(e => e.key === 'est_tax_q4' && e.year === 2026);
  assert.ok(lastYear, 'the 2026 Q4 date is listed in January 2027');
  assert.equal(lastYear.canMove, false, 'a past year\'s date cannot be moved');
  assert.equal(lastYear.moveWindow, null);
  assert.equal(lastYear.moveRefusal, 'This belongs to 2026. Only 2027 and 2028 dates can be changed.', 'and says why');

  // The customer list: past customers only, newest job first, count is the list.
  const customers = await call('GET', { query: { view: 'customers', program: 'customer_seasonal' } });
  assert.equal(customers.statusCode, 200);
  assert.equal(customers.body.customers.count, customers.body.customers.rows.length);
  assert.deepEqual(customers.body.customers.rows.map(r => r.email), ['marcus@inbox.test', 'priya@inbox.test', 'elena@inbox.test'], 'no customer without a finished job');
  assert.equal(customers.body.customers.rows[0].name, 'Marcus Reed');
  assert.equal(customers.body.customers.rows[0].lastJobRef, marcus.ref);
  assert.equal(customers.body.truncated, false);
  assert.ok(PREVIEW_CUSTOMER_LIMIT >= 100);
  assert.equal(customers.body.choices.kind, 'noteKey');
  assert.deepEqual(customers.body.choices.options.map(o => o.value), Object.keys(SEASONAL_NOTES));
  const winBack = await call('GET', { query: { view: 'customers', program: 'customer_win_back' } });
  assert.deepEqual(winBack.body.choices.options.map(o => o.value), ['90', '180']);
  const care = await call('GET', { query: { view: 'customers', program: 'customer_care_check_in' } });
  assert.equal(care.body.choices, null);
  const holders = await panel(db, { extraDeps: { loadCreditHolders: async () => new Map([['elena@inbox.test', { balance: 1500 }]]) } })(
    'GET', { query: { view: 'customers', program: 'customer_assemblecash_expiring' } });
  assert.deepEqual(holders.body.customers.rows.map(r => r.email), ['elena@inbox.test'], 'the AssembleCash reminder lists credit holders only');
  assert.match(holders.body.note, /holding AssembleCash/);
  const broken = await panel(db, { extraDeps: { previewCustomers: async () => { throw new Error('boom'); } } })('GET', { query: { view: 'customers', program: 'customer_seasonal' } });
  assert.equal(broken.statusCode, 503);
  assert.equal(broken.body.error, 'The customer list could not be read. Try again.');

  // Block scopes: every year, this year, next year; each with the version a save must name.
  const blocks = (await call('GET', { query: { view: 'blocks', program: 'customer_seasonal' } })).body.blocks;
  const spring = blocks.find(b => b.key === 'note:spring_outdoor');
  assert.deepEqual(spring.scopes.map(s => s.year), [null, 2027, 2028]);
  assert.deepEqual(spring.scopes.map(s => s.label), ['Every year', '2027 only', '2028 only']);
  assert.ok(spring.scopes.every(s => s.baseVersion === 0 && s.canUndo === false && s.source === 'Default text.' && s.versions.length === 0));
  const saved = await call('POST', { body: { action: 'save_block', program: 'customer_seasonal', blockKey: 'note:spring_outdoor', baseVersion: 0, fields: { headline: 'Spring, sorted' } } });
  assert.equal(saved.statusCode, 200);
  const after = (await call('GET', { query: { view: 'blocks', program: 'customer_seasonal' } })).body.blocks.find(b => b.key === 'note:spring_outdoor');
  assert.equal(after.scopes[0].baseVersion, 1);
  assert.equal(after.scopes[0].canUndo, true);
  assert.equal(after.scopes[0].source, 'Saved version 1.');
  assert.equal(after.scopes[1].baseVersion, 0, 'a year has its own versions');
  assert.equal(after.scopes[1].source, 'The every-year text, version 1. Saving here makes a 2027 version.');
  assert.equal(after.scopes[1].block.fields.headline, 'Spring, sorted', 'a year with no text of its own sends the every-year text');
  const intro = (await call('GET', { query: { view: 'blocks', program: 'customer_win_back' } })).body.blocks.find(b => b.key === 'intro:90');
  assert.deepEqual(intro.scopes.map(s => s.label), ['This text']);

  // The live text check: the sentence, or the built email; nothing is written.
  const rowsBefore = db.db.engagement_content_blocks.length;
  const refused = await call('POST', { body: { action: 'preview_block', program: 'customer_win_back', blockKey: 'intro:90',
    fields: { body: 'We check in so that you remember us. Book any time.' } } });
  assert.equal(refused.statusCode, 200);
  assert.equal(refused.body.error, 'Say the fact without the reason. Remove "so that" from: "We check in so that you remember us."');
  assert.equal(refused.body.problems[0].rule, 'explains_rule');
  assert.equal(refused.body.html, null);
  const good = await call('POST', { body: { action: 'preview_block', program: 'customer_win_back', blockKey: 'intro:90', fields: { subject: 'Time for your next project?' } } });
  assert.equal(good.statusCode, 200);
  assert.deepEqual(good.body.problems, []);
  assert.equal(good.body.subject, 'Time for your next project?');
  assert.ok(good.body.html.includes('<!DOCTYPE html>'));
  assert.ok(good.body.html.includes(SAMPLE_PREVIEW_NAME.split(' ')[0]), 'built for the invented sample customer');
  assert.ok(!/t=[0-9a-f]{32}/.test(good.body.html), 'no working token in a text preview');
  assert.ok(good.body.note.startsWith('Not saved.'));
  const seasonalText = await call('POST', { body: { action: 'preview_block', program: 'customer_seasonal', blockKey: 'note:spring_outdoor', year: 2027, fields: { headline: 'Spring projects' } } });
  assert.deepEqual(seasonalText.body.problems, []);
  assert.ok(seasonalText.body.html.includes('Spring projects'));
  assert.equal((await call('POST', { body: { action: 'preview_block', program: 'customer_win_back', blockKey: 'nope', fields: { subject: 'x' } } })).statusCode, 400);
  assert.equal((await call('POST', { body: { action: 'preview_block', program: 'customer_win_back', blockKey: 'intro:90', fields: { colour: 'blue' } } })).statusCode, 400);
  assert.equal(db.db.engagement_content_blocks.length, rowsBefore, 'a text preview writes nothing');
  const unmigrated = await panel(database({ migration: false }))('POST', { body: { action: 'preview_block', program: 'customer_win_back', blockKey: 'intro:90', fields: { subject: 'Time for your next project?' } } });
  assert.equal(unmigrated.statusCode, 200, 'the text check works before migration 147');
  assert.ok(unmigrated.body.html);
}

// 10. The run hour the panel names is the hour vercel.json schedules.
{
  const { readFileSync } = await import('node:fs');
  const { ENGAGEMENT_CRON_HOUR_UTC } = await import('../api/_engagement.js');
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));
  const entry = (vercel.crons || []).find(c => c.path === '/api/cron/engagement');
  assert.ok(entry, 'the engagement cron is scheduled');
  const [minute, hour, ...rest] = entry.schedule.split(/\s+/);
  assert.equal(minute, '0', 'on the hour');
  assert.equal(Number(hour), ENGAGEMENT_CRON_HOUR_UTC, 'vercel.json and ENGAGEMENT_CRON_HOUR_UTC name the same hour');
  assert.deepEqual(rest, ['*', '*', '*'], 'once a day');
  const owner = readFileSync(new URL('../api/owner/engagement.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/CRON_HOUR_UTC = ENGAGEMENT_CRON_HOUR_UTC/.test(owner), 'the panel reads the hour from the one constant');
  assert.ok(!/NOTIFICATION_SUCCESS_STATUSES/.test(owner) && /SENT_LOG_STATUSES/.test(owner), 'sent statuses come from the run module');
}

console.log('engagement owner API: PASS (owner only, no-store; counts are lists; migration-missing instruction, refused writes, working preview/test, skipped cron run; mode, pause stops a run; preview with links off; test copy to the owner only, no send or run row; copy check answers with the sentence; versions and revert; calendar limits; history and stats; mode choices, caps sentence, why nothing sends, customer list, move windows, block scopes, live text check; run hour matches vercel.json)');

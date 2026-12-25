// Who gets an engagement email, and what the run does about it
// (api/_engagement.js decideEngagementSend and the exclusions; the run in
// api/_engagement-run.js). Drives the real run against an in-memory database:
// every exclusion, every cap, the day-5 window, the AssembleCash minimum, the
// win-back stages, shadow mode, the budget share, a pause mid-run, every
// delivery outcome, the queued reconcile and the migration-missing path.
// Invented people only; the .test domain is reserved and never delivers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase } from './lib/fake-supabase.mjs';

process.env.UNSUBSCRIBE_SECRET = 'engagement-eligibility-test-secret';
process.env.OWNER_PERSONAL_PHONE = '(512) 555-0199';
delete process.env.NOTIFY_EMAIL;
delete process.env.ENGAGEMENT_EMAILS_ENABLED;

const {
  decideEngagementSend, findProgram, CUSTOMER_CAPS, CREDIT_RULES, SKIP_REASONS, engagementDeliveryKey, engagementRetryEligibility,
  MIGRATION_147_MESSAGE, retryPeriod,
} = await import('../api/_engagement.js');
const { runEngagement, mergeRunDetail } = await import('../api/_engagement-run.js');
const { SEASONAL_NOTES } = await import('../api/_engagement-content.js');

const DAY = 86400000;
const NOW = new Date('2027-03-02T16:00:00Z'); // Tuesday, 10:00 Central: the spring note is due.
const ON = { ENGAGEMENT_EMAILS_ENABLED: 'true' };
const iso = ms => new Date(ms).toISOString();
const daysAgo = (d, from = NOW) => iso(from.getTime() - d * DAY);
let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function job(email, name, completedDaysAgo, extra = {}, from = NOW) {
  const id = nextId();
  return {
    id, ref: `AAE-T${String(seq).padStart(7, '0')}`, status: 'completed', payment_status: 'captured',
    customer_email: email, customer_name: name, customer_phone: null, service: 'Furniture Assembly',
    date: daysAgo(completedDaysAgo, from).slice(0, 10), time: '10:00', created_at: daysAgo(completedDaysAgo + 3, from),
    completed_at: daysAgo(completedDaysAgo, from), is_test_booking: false, return_visit_required: false,
    assembler_name: 'Marcus Reed', guest_mutation_token_hash: null, payout_paused_at: null,
    stripe_dispute_hold: false, damage_review_status: null, ...extra,
  };
}
const programs = modes => ['customer_care_check_in', 'customer_assemblecash_expiring', 'customer_seasonal', 'customer_win_back']
  .map(key => ({ key, mode: modes[key] || 'off', settings: {}, updated_by: null, updated_at: daysAgo(10) }));

function database({ modes = {}, bookings = [], tables = {}, migration = true, failOn = {} } = {}) {
  return createFakeSupabase({
    tables: {
      platform_schema_state: migration ? [{ migration_number: 147, migration_name: 'engagement_email_program' }] : [],
      engagement_programs: programs(modes),
      bookings,
      profiles: [
        { id: nextId(), email: 'jordan.ellis@inbox.test', full_name: 'Jordan Ellis', is_owner: true },
        { id: nextId(), email: 'demo.customer@inbox.test', full_name: 'Demo Customer', is_demo_account: true },
      ],
      email_suppressions: [], email_preferences: [], operations_cases: [], notification_log: [],
      engagement_sends: [], engagement_runs: [], engagement_content_blocks: [], engagement_calendar_overrides: [],
      contact_blocks: [],
      ...tables,
    },
    failOn,
  });
}

const passThrough = async (list, sendOne) => {
  const raw = await sendOne(list[0], 0);
  return { attempted: 1, sent: raw?.ok ? 1 : 0 };
};

async function run(db, { now = NOW, env = ON, deps = {}, reply = null } = {}) {
  const sent = [];
  const out = await runEngagement(db, {
    now, env,
    deps: {
      sendEmail: async message => {
        sent.push(message);
        return reply ? reply(message, sent.length) : { ok: true, providerAccepted: true, providerId: `re_${sent.length}` };
      },
      governedSend: passThrough,
      budget: async () => ({ ceiling: 1000, used: 0, remaining: 1000 }),
      minSendIntervalMs: () => 0,
      sleep: async () => {},
      loadCreditHolders: async () => new Map(),
      loadBookingItems: async () => new Map(),
      crewSizes: async ids => new Map(ids.map(id => [id, 1])),
      ...deps,
    },
  });
  return { out, sent };
}

const lastRun = (db, key, mode = 'live') => db.db.engagement_runs.find(r => r.program_key === key && r.mode === mode);
const skippedFor = (db, key, mode = 'live') => {
  const detail = lastRun(db, key, mode)?.detail || {};
  return Object.fromEntries(Object.values(detail.skipped || {}).flat().map(r => [r.email, r.reason]));
};
const emails = rows => (rows || []).map(r => r.email).sort();

/* ---------- 1. the pure decision ---------- */
{
  const seasonal = findProgram('customer_seasonal');
  const care = findProgram('customer_care_check_in');
  const credit = findProgram('customer_assemblecash_expiring');
  const base = { email: 'dana@inbox.test', optedOut: new Set(), lastCompletedAt: daysAgo(60), lastBookingAt: daysAgo(63) };
  const decide = (person, program = seasonal, history = {}, now = NOW) => decideEngagementSend({ ...base, ...person }, program, history, now);
  assert.equal(decide({}).send, true);
  assert.equal(decide({ email: 'not-an-address' }).reason, 'no_email');
  assert.equal(decide({ isOwner: true }).reason, 'owner_address');
  assert.equal(decide({ isDemo: true }).reason, 'demo_account');
  assert.equal(decide({ isTest: true }).reason, 'test_address');
  assert.equal(decide({ blocked: true }).reason, 'blocked');
  assert.equal(decide({ suppressed: true }).reason, 'suppressed');
  assert.equal(decide({ optedOut: new Set(['customer_updates']) }).reason, 'opted_out');
  assert.equal(decide({ optedOut: new Set(['customer_updates']) }, credit).send, true, 'turning notes off does not stop the AssembleCash reminder');
  assert.equal(decide({ optedOut: new Set(['customer_reminders']) }, credit).reason, 'opted_out');
  assert.equal(decide({}, seasonal, { alreadySent: true }).reason, 'already_sent');
  assert.equal(decide({ openCase: true }).reason, 'open_case');
  assert.equal(decide({ openCase: true }, care).reason, 'open_case');
  assert.equal(decide({ openBooking: true }).reason, 'open_booking');
  assert.equal(decide({ openBooking: true }, credit).reason, 'open_booking', 'the AssembleCash reminder waits while a booking is coming up (design 5.2)');
  assert.equal(decide({ openBooking: true }, care).send, true, 'only the care check-in ignores an upcoming booking');
  assert.equal(decide({ lastCompletedAt: daysAgo(6) }).reason, 'recent_job');
  assert.equal(decide({ lastCompletedAt: daysAgo(3) }, credit).reason, 'recent_job', 'the AssembleCash reminder keeps the post-job quiet too');
  assert.equal(decide({ lastCompletedAt: daysAgo(60), lastServiceAt: daysAgo(3) }).reason, 'recent_job',
    'a job completed 3 days ago and refunded in full still starts the quiet');
  // A hold on any job (dispute, damage review, return visit, payout pause) stops every note but the care check-in.
  const winBack = findProgram('customer_win_back');
  for (const reason of ['card_dispute', 'damage_review', 'return_visit', 'payout_paused']) {
    for (const program of [seasonal, winBack, credit]) {
      const held = decide({ jobHold: { reason, ref: 'AAE-HOLD001' } }, program);
      assert.equal(held.reason, 'job_on_hold', `${reason} holds ${program.key}`);
      assert.match(held.detail, /AAE-HOLD001/, 'the owner reads which job');
    }
  }
  assert.equal(decide({ jobHold: { reason: 'card_dispute', ref: 'AAE-HOLD001' } }, care).send, true, 'the care check-in is gated on its own job');
  // The care check-in is booking mail: a marketing opt-out does not stop it.
  assert.equal(decide({ suppressed: true }, care).send, true);
  assert.equal(decide({ suppressed: true }, credit).reason, 'suppressed');
  // An email that failed for good is named, never called sent.
  const failedBefore = decide({}, seasonal, { previousFailure: { detail: 'Mailbox does not exist.' } });
  assert.equal(failedBefore.reason, 'previous_attempt_failed');
  assert.equal(failedBefore.detail, 'Mailbox does not exist.');
  assert.equal(decide({ lastCompletedAt: daysAgo(7) }).send, true, 'day 7 after a job is allowed');
  assert.equal(decide({ lastCompletedAt: daysAgo(3) }, care).send, true, 'the care check-in is exempt from the post-job quiet');
  assert.equal(decide({ lastBookingAt: daysAgo(366), lastCompletedAt: daysAgo(366) }).reason, 'dormant');
  assert.equal(decide({ lastBookingAt: daysAgo(366), lastCompletedAt: daysAgo(366), lastClickAt: daysAgo(20) }).send, true, 'a click keeps them active');
  assert.equal(decide({}, seasonal, { updatesSentAt: [daysAgo(13)] }).reason, 'recent_update');
  assert.equal(decide({}, seasonal, { updatesSentAt: [daysAgo(14)] }).send, true, '14 days later is allowed');
  const lateMonth = new Date('2027-03-30T16:00:00Z');
  assert.equal(decide({}, seasonal, { updatesSentAt: ['2027-03-01T16:00:00Z', '2027-03-15T16:00:00Z'] }, lateMonth).reason, 'monthly_limit');
  assert.equal(decide({}, seasonal, { updatesSentAt: ['2027-02-27T16:00:00Z', '2027-03-15T16:00:00Z'] }, lateMonth).send, true, 'the month is the Central calendar month');
  assert.equal(decide({}, care, { bookingEmailsAt: [iso(NOW.getTime() - 3600000)] }).reason, 'care_recent_email');
  assert.equal(decide({}, care, { bookingEmailsAt: [iso(NOW.getTime() - 25 * 3600000)] }).send, true);
  assert.equal(decide({}, { key: 'made_up' }).reason, 'unknown_program');
  assert.deepEqual(CUSTOMER_CAPS, {
    MIN_GAP_DAYS: 14, MAX_PER_MONTH: 2, POST_JOB_QUIET_DAYS: 7, DORMANT_AFTER_DAYS: 365, CARE_SAME_BOOKING_HOURS: 24,
    BUDGET_SHARE: 0.6, MAX_PER_RUN: 200,
  }, 'the caps are the Chairman ruling: tighten, never loosen');
  for (const reason of ['no_email', 'owner_address', 'demo_account', 'test_address', 'blocked', 'suppressed', 'opted_out', 'already_sent',
    'previous_attempt_failed', 'job_on_hold', 'open_case', 'open_booking', 'recent_job', 'dormant', 'recent_update', 'monthly_limit',
    'care_recent_email', 'budget', 'paused', 'time_limit']) {
    assert.ok(SKIP_REASONS[reason], `${reason} has an owner label`);
  }
  // The labels state the caps from the one place they live.
  assert.ok(SKIP_REASONS.recent_job.includes(`${CUSTOMER_CAPS.POST_JOB_QUIET_DAYS} days`));
  assert.ok(SKIP_REASONS.recent_update.includes(`${CUSTOMER_CAPS.MIN_GAP_DAYS} days`));
  assert.ok(SKIP_REASONS.monthly_limit.includes(`${CUSTOMER_CAPS.MAX_PER_MONTH} update emails`));
  assert.ok(SKIP_REASONS.care_recent_email.includes(`${CUSTOMER_CAPS.CARE_SAME_BOOKING_HOURS} hours`));
  assert.ok(SKIP_REASONS.dormant.includes(`${Math.round(CUSTOMER_CAPS.DORMANT_AFTER_DAYS / 30.4)} months`));
  assert.ok(SKIP_REASONS.credit_below_minimum.includes(`$${(CREDIT_RULES.MIN_CENTS / 100).toFixed(2)}`));
  const source = readFileSync(new URL('../api/_engagement.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const labels = source.slice(source.indexOf('export const SKIP_REASONS'), source.indexOf('});', source.indexOf('export const SKIP_REASONS')));
  assert.ok(!/'[^'\n]*\b(?:7|14|24|365) (?:days|hours)\b/.test(labels) && !/'[^'\n]*\$1\.00/.test(labels), 'no cap value is typed into a label');
}

/* ---------- 2. C1 care check-in, live, with every exclusion ---------- */
{
  const dana = job('Dana@Inbox.test ', 'Dana Whitfield', 5);
  const sixth = job('felix@inbox.test', 'Felix Romero', 6);
  const day4 = job('lena@inbox.test', 'Lena Brooks', 4);
  const day7 = job('noah@inbox.test', 'Noah Kim', 7);
  const reported = job('ruth@inbox.test', 'Ruth Alvarez', 5);
  const openCase = job('sam@inbox.test', 'Sam Ortiz', 5);
  const paused = job('tara@inbox.test', 'Tara Quinn', 5, { payout_paused_at: daysAgo(1) });
  const testBooking = job('uma@inbox.test', 'Uma Patel', 5, { is_test_booking: true });
  const ownerAccount = job('jordan.ellis@inbox.test', 'Jordan Ellis', 5);
  const ownerName = job('jordan.second@inbox.test', 'Jordan Ellis', 5);
  const ownerPhone = job('vic@inbox.test', 'Vic Lane', 5, { customer_phone: '512-555-0199' });
  const staff = job('service@assembleatease.com', 'Front Desk', 5);
  const demo = job('demo.customer@inbox.test', 'Demo Customer', 5);
  const testName = job('wes@inbox.test', 'Test Customer', 5);
  const exampleDomain = job('xena@example.com', 'Xena Park', 5);
  const blocked = job('yuri@inbox.test', 'Yuri Stone', 5);
  const suppressed = job('zara@inbox.test', 'Zara Bell', 5);
  const recentEmail = job('abe@inbox.test', 'Abe Cole', 5);
  const partial = job('bea@inbox.test', 'Bea Long', 5, { payment_status: 'partially_refunded' });
  const db = database({
    modes: { customer_care_check_in: 'live' },
    bookings: [dana, sixth, day4, day7, reported, openCase, paused, testBooking, ownerAccount, ownerName, ownerPhone, staff, demo,
      testName, exampleDomain, blocked, suppressed, recentEmail, partial],
    tables: {
      operations_cases: [
        { id: nextId(), booking_id: reported.id, customer_email: 'ruth@inbox.test', case_type: 'quality', created_by_type: 'customer', status: 'resolved', resolved_at: daysAgo(1) },
        { id: nextId(), booking_id: openCase.id, customer_email: 'sam@inbox.test', case_type: 'support', created_by_type: 'system', status: 'open' },
      ],
      contact_blocks: [{ id: nextId(), kind: 'email', value: 'yuri@inbox.test' }],
      email_suppressions: [{ email: 'zara@inbox.test', reason: 'unsubscribe' }],
      notification_log: [{ id: nextId(), channel: 'email', recipient_email: 'abe@inbox.test', notification_type: 'review_request_2', status: 'delivered', sent_at: iso(NOW.getTime() - 2 * 3600000), booking_id: recentEmail.id }],
    },
  });
  const { out, sent } = await run(db);
  assert.equal(out.status, 200);
  assert.deepEqual(sent.map(m => m.to).sort(), ['dana@inbox.test', 'felix@inbox.test', 'zara@inbox.test'],
    'day 5 and its day-6 catch-up only; a marketing opt-out does not stop booking mail');
  const toDana = sent.find(m => m.to === 'dana@inbox.test');
  assert.equal(toDana.meta.bookingId, dana.id);
  assert.equal(toDana.meta.notificationType, 'customer_care_check_in');
  assert.equal(toDana.meta.notificationKey, `engagement:customer_care_check_in:${dana.id}:dana@inbox.test`);
  assert.match(toDana.html, /Marcus R\. completed your furniture assembly/);
  const skipped = skippedFor(db, 'customer_care_check_in');
  assert.deepEqual(skipped, {
    'ruth@inbox.test': 'issue_reported', 'sam@inbox.test': 'open_case', 'tara@inbox.test': 'job_on_hold',
    'jordan.ellis@inbox.test': 'owner_address', 'jordan.second@inbox.test': 'owner_address', 'vic@inbox.test': 'owner_address',
    'service@assembleatease.com': 'owner_address', 'demo.customer@inbox.test': 'demo_account', 'wes@inbox.test': 'test_address',
    'xena@example.com': 'test_address', 'yuri@inbox.test': 'blocked', 'abe@inbox.test': 'care_recent_email',
  });
  for (const absent of ['lena@inbox.test', 'noah@inbox.test', 'uma@inbox.test', 'bea@inbox.test']) {
    assert.ok(!(absent in skipped) && !sent.some(m => m.to === absent), `${absent} is not due a care check-in`);
  }
  const runRow = lastRun(db, 'customer_care_check_in');
  assert.equal(runRow.eligible, runRow.detail.eligible.length, 'count is the list');
  assert.equal(runRow.sent, runRow.detail.sent.length);
  assert.deepEqual(emails(runRow.detail.sent), ['dana@inbox.test', 'felix@inbox.test', 'zara@inbox.test']);
  assert.equal(runRow.skipped.owner_address, 4);
  assert.deepEqual(db.db.engagement_sends.map(r => `${r.email}:${r.period_key}:${r.status}:${r.category}`).sort(),
    [`dana@inbox.test:${dana.id}:sent:transactional`, `felix@inbox.test:${sixth.id}:sent:transactional`, `zara@inbox.test:${suppressed.id}:sent:transactional`].sort());
  assert.equal(db.db.engagement_sends[0].delivery_key, engagementDeliveryKey('customer_care_check_in', db.db.engagement_sends[0].period_key, db.db.engagement_sends[0].email));

  // A second run the same day sends nothing twice, and the run row keeps one line per person.
  const again = await run(db);
  assert.equal(again.sent.length, 0, 'dedup on (program, period, email)');
  const merged = lastRun(db, 'customer_care_check_in');
  assert.deepEqual(emails(merged.detail.sent), ['dana@inbox.test', 'felix@inbox.test', 'zara@inbox.test'], 'a re-run keeps the sends');
  assert.ok(!Object.values(merged.detail.skipped).flat().some(r => r.email === 'dana@inbox.test'), 'and does not list them as skipped');
  assert.equal(db.db.engagement_runs.filter(r => r.program_key === 'customer_care_check_in').length, 1);
}

/* ---------- 3. shadow mode sends nothing and writes no sends ---------- */
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const db = database({ modes: { customer_seasonal: 'shadow' }, bookings: [priya] });
  const { out, sent } = await run(db);
  assert.equal(sent.length, 0, 'shadow never sends');
  assert.equal(db.db.engagement_sends.length, 0, 'shadow writes no send rows');
  const row = lastRun(db, 'customer_seasonal', 'shadow');
  assert.deepEqual(emails(row.detail.wouldSend), ['priya@inbox.test']);
  assert.equal(row.sent, 0);
  assert.equal(row.detail.info.noteKey, 'spring_outdoor');
  assert.equal(out.body.programs[0].wouldSend, 1);
}

/* ---------- 4. C3 seasonal, live, with the caps ---------- */
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const kai = job('kai@inbox.test', 'Kai Turner', 90);
  const leo = job('leo@inbox.test', 'Leo Grant', 80);
  const leoNext = { ...job('leo@inbox.test', 'Leo Grant', 0), status: 'confirmed', payment_status: 'authorized', completed_at: null, date: '2027-03-20', created_at: daysAgo(2) };
  const ivy = job('ivy@inbox.test', 'Ivy Moss', 400);
  const ada = job('ada@inbox.test', 'Ada Fox', 400);
  const omar = job('omar@inbox.test', 'Omar Diaz', 70);
  const cancelledOnly = { ...job('cora@inbox.test', 'Cora Hill', 30), status: 'cancelled', payment_status: 'refunded', completed_at: null };
  const db = database({
    modes: { customer_seasonal: 'live' },
    bookings: [priya, kai, leo, leoNext, ivy, ada, omar, cancelledOnly],
    tables: {
      notification_log: [
        { id: nextId(), channel: 'email', recipient_email: 'kai@inbox.test', notification_type: 'followup', status: 'delivered', sent_at: daysAgo(10) },
        { id: nextId(), channel: 'email', recipient_email: 'ada@inbox.test', notification_type: 'customer_seasonal', status: 'delivered', sent_at: daysAgo(60), clicked_at: daysAgo(30) },
      ],
      email_preferences: [{ email: 'omar@inbox.test', category: 'customer_updates', opted_out_at: daysAgo(5), source: 'one_click' }],
    },
  });
  const { sent } = await run(db);
  assert.deepEqual(sent.map(m => m.to).sort(), ['ada@inbox.test', 'priya@inbox.test']);
  const toPriya = sent.find(m => m.to === 'priya@inbox.test');
  assert.equal(toPriya.meta.notificationKey, 'engagement:customer_seasonal:spring_outdoor:2027:priya@inbox.test');
  assert.match(toPriya.meta.listUnsubscribe, /\/api\/unsubscribe\?e=priya%40inbox\.test&c=customer_updates&t=[0-9a-f]{32}$/);
  assert.equal(toPriya.meta.priority, 'bulk');
  assert.equal(toPriya.subject, SEASONAL_NOTES.spring_outdoor.subject);
  assert.deepEqual(skippedFor(db, 'customer_seasonal'), {
    'kai@inbox.test': 'recent_update', 'leo@inbox.test': 'open_booking', 'ivy@inbox.test': 'dormant', 'omar@inbox.test': 'opted_out',
  });
  assert.ok(!sent.some(m => m.to === 'cora@inbox.test') && !('cora@inbox.test' in skippedFor(db, 'customer_seasonal')), 'a customer whose only booking was cancelled is not a past customer');
}

/* ---------- 5. a note that cannot be built is sent to no one ---------- */
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const db = database({
    modes: { customer_seasonal: 'live' },
    bookings: [priya],
    tables: {
      engagement_content_blocks: [{
        id: nextId(), program_key: 'customer_seasonal', block_key: 'note:spring_outdoor', year: 2027, version: 1, status: 'active',
        photo: SEASONAL_NOTES.big_game.photo, body_md: SEASONAL_NOTES.spring_outdoor.body, created_at: daysAgo(3),
      }],
    },
  });
  const { out, sent } = await run(db);
  assert.equal(sent.length, 0);
  assert.equal(skippedFor(db, 'customer_seasonal')['priya@inbox.test'], 'build_failed');
  assert.match(lastRun(db, 'customer_seasonal').error, /already used by/);
  assert.match(out.body.partial, /Seasonal notes: .*already used by/, 'cron health shows the refusal');
}

/* ---------- 6. win-back: 90, 180, only the later note once, booked since, credit ---------- */
{
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const owen = job('owen@inbox.test', 'Owen Castillo', 200);
  const zoe = job('zoe@inbox.test', 'Zoe Hart', 200);
  const eli = job('eli@inbox.test', 'Eli Ward', 120);
  const eliCancelled = { ...job('eli@inbox.test', 'Eli Ward', 0), status: 'cancelled', payment_status: 'refunded', completed_at: null, created_at: daysAgo(20) };
  const db = database({
    modes: { customer_win_back: 'live' },
    bookings: [priya, owen, zoe, eli, eliCancelled],
    tables: {
      engagement_sends: [
        { id: nextId(), program_key: 'customer_win_back', period_key: `90:${zoe.id}`, email: 'zoe@inbox.test', status: 'sent', category: 'customer_updates', sent_at: daysAgo(110) },
      ],
    },
  });
  const holders = new Map([['priya@inbox.test', [daysAgo(-60)]]]);
  const expiry = async (sb, email) => ({ email, balanceCents: 1250, lots: [{ lotId: nextId(), bookingRef: priya.ref, amountCents: 1250, expiresAt: daysAgo(-60) }] });
  const { sent } = await run(db, { deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.deepEqual(sent.map(m => `${m.to}:${m.meta.engagement.periodKey}`).sort(),
    [`owen@inbox.test:180:${owen.id}`, `priya@inbox.test:90:${priya.id}`, `zoe@inbox.test:180:${zoe.id}`].sort(),
    'a customer past both thresholds gets only the 180-day note; the 180 still follows an earlier 90');
  assert.match(sent.find(m => m.to === 'priya@inbox.test').html, /You have \$12\.50 of AssembleCash/);
  assert.ok(!/AssembleCash/.test(sent.find(m => m.to === 'owen@inbox.test').html.replace(/AssembleAtEase/g, '')), 'no credit, no credit line');
  assert.equal(skippedFor(db, 'customer_win_back')['eli@inbox.test'], 'booked_since');
  assert.equal(sent.find(m => m.to === 'owen@inbox.test').meta.engagement.snapshot.lastCompletedAt, owen.completed_at);
  const again = await run(db, { deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.equal(again.sent.length, 0, 'once');

  // The credit lookup failing stops the email: it would otherwise name money it could not read.
  const db2 = database({ modes: { customer_win_back: 'live' }, bookings: [job('priya@inbox.test', 'Priya Natarajan', 100)] });
  const failed = await run(db2, { deps: { loadCreditHolders: async () => { throw new Error('ledger down'); } } });
  assert.equal(failed.sent.length, 0);
  assert.equal(skippedFor(db2, 'customer_win_back')['priya@inbox.test'], 'credit_unavailable');
}

/* ---------- 7. C2 AssembleCash: the minimum, the stage keys, a failed read ---------- */
{
  const gina = job('gina@inbox.test', 'Gina Lopez', 160);
  const ginaNext = { ...job('gina@inbox.test', 'Gina Lopez', 0), status: 'confirmed', payment_status: 'authorized', completed_at: null, date: '2027-03-25', created_at: daysAgo(1) };
  const hal = job('hal@inbox.test', 'Hal Moore', 160);
  const iris = job('iris@inbox.test', 'Iris Bell', 160);
  const db = database({ modes: { customer_assemblecash_expiring: 'live' }, bookings: [gina, hal, iris] });
  const lot = { gina: nextId(), hal: nextId() };
  const holders = new Map(['gina@inbox.test', 'hal@inbox.test', 'iris@inbox.test'].map(e => [e, [daysAgo(-20)]]));
  const expiry = async (sb, email) => {
    if (email === 'iris@inbox.test') throw new Error('rpc failed');
    const cents = email === 'gina@inbox.test' ? 1840 : 80;
    return { email, balanceCents: cents, lots: [{ lotId: email === 'gina@inbox.test' ? lot.gina : lot.hal, bookingRef: 'AAE-X', amountCents: cents, expiresAt: daysAgo(-20) }] };
  };
  const heldDb = database({ modes: { customer_assemblecash_expiring: 'live' }, bookings: [gina, ginaNext] });
  const held = await run(heldDb, { deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.deepEqual(held.sent.map(m => m.to), [], 'an upcoming booking holds the reminder (design 5.2: no open booking that will use it)');
  assert.equal(skippedFor(heldDb, 'customer_assemblecash_expiring')['gina@inbox.test'], 'open_booking');
  const { sent } = await run(db, { deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.deepEqual(sent.map(m => m.to), ['gina@inbox.test'], 'once nothing is booked, the reminder goes');
  assert.match(sent[0].subject, /^\$18\.40 of AssembleCash expires on March 22$/);
  assert.equal(sent[0].meta.priority, 'bulk');
  assert.equal(sent[0].meta.listUnsubscribe, undefined, 'account mail carries no marketing unsubscribe');
  assert.deepEqual(sent[0].meta.engagement.snapshot, { lots: [{ lotId: lot.gina, expiringCents: 1840 }], balanceCents: 1840 });
  assert.deepEqual(db.db.engagement_sends.map(r => r.period_key), [`${lot.gina}:30`], 'one row per lot and stage');
  assert.deepEqual(skippedFor(db, 'customer_assemblecash_expiring'), { 'hal@inbox.test': 'credit_below_minimum', 'iris@inbox.test': 'credit_unavailable' });
  const again = await run(db, { deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.equal(again.sent.length, 0);
  // The 7-day reminder is a new stage of the same lot.
  const week = await run(db, { now: new Date(NOW.getTime() + 14 * DAY), deps: { loadCreditHolders: async () => holders, loadAssembleCashExpiry: expiry } });
  assert.deepEqual(week.sent.map(m => m.to), ['gina@inbox.test']);
  assert.ok(db.db.engagement_sends.some(r => r.period_key === `${lot.gina}:7`));
}

/* ---------- 8. the budget share, the per-run cap, a pause, the time limit ---------- */
{
  const many = n => Array.from({ length: n }, (_, i) => job(`person${i}@inbox.test`, `Person Number${i}`, 100));
  const db = database({ modes: { customer_seasonal: 'live' }, bookings: many(5) });
  const small = await run(db, { deps: { budget: async () => ({ ceiling: 100, used: 95, remaining: 5 }) } });
  assert.equal(small.sent.length, 3, '60% of the 5 left today');
  assert.equal(Object.values(skippedFor(db, 'customer_seasonal')).filter(r => r === 'budget').length, 2);

  const big = database({ modes: { customer_seasonal: 'live' }, bookings: many(205) });
  const capped = await run(big, { deps: { budget: async () => ({ ceiling: 100000, used: 0, remaining: 100000 }) } });
  assert.equal(capped.sent.length, 200, 'never more than 200 in a run');

  const unread = database({ modes: { customer_seasonal: 'live' }, bookings: many(2) });
  const noBudget = await run(unread, { deps: { budget: async () => { throw new Error('count failed'); } } });
  assert.equal(noBudget.sent.length, 0, 'an unreadable daily count sends nothing');

  const pausing = database({ modes: { customer_seasonal: 'live' }, bookings: many(4) });
  let reads = 0;
  const paused = await run(pausing, { deps: { readProgramState: async () => (++reads > 1 ? { ok: true, mode: 'live', paused: true } : { ok: true, mode: 'live', paused: false }) } });
  assert.equal(paused.sent.length, 1, 'a pause stops the run before its next email');
  assert.equal(Object.values(skippedFor(pausing, 'customer_seasonal')).filter(r => r === 'paused').length, 3);

  const slow = database({ modes: { customer_seasonal: 'live' }, bookings: many(3) });
  let tick = 0;
  const timed = await run(slow, { deps: { clock: () => (tick += 100_000) } });
  assert.ok(timed.sent.length < 3, 'the time limit stops new sends');
  assert.ok(Object.values(skippedFor(slow, 'customer_seasonal')).includes('time_limit'));
}

/* ---------- 9. every delivery outcome, and the queued reconcile ---------- */
{
  const people = ['q1', 'q2', 'q3', 'q4', 'q5'].map(k => job(`${k}@inbox.test`, `Quinn ${k.toUpperCase()}`, 100));
  const db = database({ modes: { customer_seasonal: 'live' }, bookings: people });
  const outcome = {
    'q1@inbox.test': { ok: false, deferred: true, skipped: 'quiet_hours', logged: true, nextAttemptAt: '2027-03-03T14:00:00Z' },
    'q2@inbox.test': { ok: false, error: 'Mailbox does not exist.', retryScheduled: false, logged: true },
    'q3@inbox.test': { ok: false, error: 'Notification safety checks unavailable.' },
    'q4@inbox.test': { ok: true, suppressed: true, reason: 'unsubscribed' },
    'q5@inbox.test': { ok: true, suppressed: true, reason: 'already_sent', logged: true },
  };
  await run(db, { reply: m => outcome[m.to] });
  const status = Object.fromEntries(db.db.engagement_sends.map(r => [r.email, r.status]));
  assert.deepEqual(status, { 'q1@inbox.test': 'queued', 'q2@inbox.test': 'failed', 'q5@inbox.test': 'sent' },
    'queued and refused keys are recorded; an unrecorded failure and an opt-out are not');
  const row = lastRun(db, 'customer_seasonal');
  assert.deepEqual(emails(row.detail.queued), ['q1@inbox.test']);
  assert.deepEqual(emails(row.detail.failed), ['q2@inbox.test', 'q3@inbox.test']);
  assert.deepEqual(emails(row.detail.sent), ['q5@inbox.test']);
  assert.equal(skippedFor(db, 'customer_seasonal')['q4@inbox.test'], 'suppressed');
  assert.match(row.detail.failed.find(r => r.email === 'q3@inbox.test').detail, /Tried again on the next run/);

  // The queued email went out after quiet hours: the next run records it as sent.
  const queued = db.db.engagement_sends.find(r => r.email === 'q1@inbox.test');
  db.db.notification_log.push({ id: nextId(), channel: 'email', notification_key: queued.delivery_key, recipient_email: 'q1@inbox.test',
    notification_type: 'customer_seasonal', status: 'delivered', sent_at: '2027-03-03T14:00:00Z', provider_accepted_at: '2027-03-03T14:00:05Z' });
  db.db.email_suppressions.push({ email: 'q4@inbox.test', reason: 'unsubscribe' }); // what sendEmail found
  const next = await run(db, { now: new Date('2027-03-03T16:00:00Z'), reply: () => ({ ok: true, providerAccepted: true, providerId: 're_x' }) });
  assert.equal(db.db.engagement_sends.find(r => r.email === 'q1@inbox.test').status, 'sent');
  assert.equal(next.out.body.settledQueued, 1);
  assert.deepEqual(next.sent.map(m => m.to), ['q3@inbox.test'], 'only the unrecorded failure is tried again');
}

/* ---------- 10. switches, the migration, an unreadable customer list ---------- */
{
  const db = database({ modes: { customer_seasonal: 'live' }, bookings: [job('priya@inbox.test', 'Priya Natarajan', 100)] });
  const off = await run(db, { env: {} });
  assert.equal(off.out.body.disabled, true);
  assert.equal(off.sent.length, 0);
  assert.equal(db.db.engagement_runs.length, 0, 'the master switch off writes nothing');

  const missing = database({ modes: { customer_seasonal: 'live' }, migration: false, bookings: [job('priya@inbox.test', 'Priya Natarajan', 100)] });
  const skipped = await run(missing);
  assert.equal(skipped.out.status, 200);
  assert.equal(skipped.out.body.skipped, MIGRATION_147_MESSAGE);
  assert.equal(skipped.out.body.code, 'MIGRATION_147_REQUIRED');
  assert.equal(skipped.sent.length, 0);

  const allOff = await run(database({ bookings: [job('priya@inbox.test', 'Priya Natarajan', 100)] }));
  assert.equal(allOff.out.body.disabled, true);
  assert.match(allOff.out.body.reason, /off or paused/);

  const broken = database({ modes: { customer_seasonal: 'live', customer_care_check_in: 'shadow' }, failOn: { bookings: { select: { message: 'timeout' } } } });
  const down = await run(broken);
  assert.equal(down.out.status, 503);
  assert.equal(down.sent.length, 0);
  assert.equal(broken.db.engagement_runs.length, 2, 'each active program records why nothing went');
  assert.ok(broken.db.engagement_runs.every(r => /could not be read/.test(r.error)));
}

/* ---------- 11. the merge keeps the strongest outcome ---------- */
{
  const a = { email: 'a@inbox.test', periodKey: 'p' };
  const merged = mergeRunDetail(
    { eligible: [a], sent: [a], skipped: { budget: [] } },
    { eligible: [a], skipped: [{ ...a, reason: 'already_sent', label: 'x' }] },
  );
  assert.equal(merged.sent.length, 1);
  assert.equal(Object.values(merged.skipped).flat().length, 0);
  const later = mergeRunDetail({ eligible: [a], skipped: { budget: [{ ...a, reason: 'budget' }] } }, { eligible: [a], sent: [a] });
  assert.equal(later.sent.length, 1);
  assert.deepEqual(later.skipped, {});
}

/* ---------- 12. the retry worker's re-check before a queued email goes late ---------- */
{
  process.env.ENGAGEMENT_EMAILS_ENABLED = 'true';
  const priya = job('priya@inbox.test', 'Priya Natarajan', 100);
  const live = { customer_seasonal: 'live', customer_win_back: 'live', customer_care_check_in: 'live', customer_assemblecash_expiring: 'live' };
  const check = (db, type, extra = {}, booking = null) => engagementRetryEligibility(db, { notification_type: type, recipient_email: 'priya@inbox.test', booking_id: booking?.id || null },
    { meta: { notificationType: type, engagement: { snapshot: extra } } }, booking, NOW);
  assert.deepEqual(await check(database({ modes: live, bookings: [priya] }), 'customer_seasonal'), { ok: true });
  assert.equal((await check(database({ modes: { ...live, customer_seasonal: 'shadow' }, bookings: [priya] }), 'customer_seasonal')).reason, 'engagement_program_not_live');
  assert.equal((await check(database({ modes: live, bookings: [priya], tables: { email_preferences: [{ email: 'priya@inbox.test', category: 'customer_updates', opted_out_at: daysAgo(1), source: 'one_click' }] } }), 'customer_seasonal')).reason,
    'engagement_category_opted_out');
  assert.equal((await check(database({ modes: live, bookings: [priya], tables: { operations_cases: [{ id: nextId(), customer_email: 'priya@inbox.test', status: 'open' }] } }), 'customer_seasonal')).reason, 'engagement_open_case');
  const rebooked = { ...job('priya@inbox.test', 'Priya Natarajan', 0), status: 'cancelled', payment_status: 'refunded', completed_at: null, created_at: daysAgo(1) };
  assert.equal((await check(database({ modes: live, bookings: [priya, rebooked] }), 'customer_win_back', { lastCompletedAt: priya.completed_at })).reason, 'engagement_booked_since');
  const care = job('priya@inbox.test', 'Priya Natarajan', 5);
  assert.deepEqual(await check(database({ modes: live, bookings: [care] }), 'customer_care_check_in', {}, care), { ok: true });
  assert.equal((await check(database({ modes: live, bookings: [care] }), 'customer_care_check_in', {}, { ...care, payout_paused_at: daysAgo(0) })).reason, 'care_check_in_no_longer_eligible');
  assert.equal((await check(database({ modes: live, bookings: [care] }), 'customer_care_check_in', {}, { ...care, completed_at: daysAgo(8) })).reason, 'care_check_in_window_ended');
  const lotId = nextId();
  const creditDb = createFakeSupabase({
    tables: { engagement_programs: programs(live), email_suppressions: [], email_preferences: [], operations_cases: [], bookings: [priya] },
    rpc: { assemblecash_expiring_lots_v1: () => ({ data: [{ lot_id: lotId, booking_ref: 'AAE-X', amount_cents: 900, expires_at: daysAgo(-5), balance_cents: 900 }], error: null }) },
  });
  assert.deepEqual(await check(creditDb, 'customer_assemblecash_expiring', { lots: [{ lotId, expiringCents: 900 }] }), { ok: true });
  assert.equal((await check(creditDb, 'customer_assemblecash_expiring', { lots: [{ lotId, expiringCents: 1840 }] })).reason, 'assemblecash_amount_changed',
    'the email names an amount; a changed amount stops it');
  assert.equal((await check(creditDb, 'customer_assemblecash_expiring', { lots: [{ lotId, expiringCents: 900 }], balanceCents: 1500 })).reason, 'assemblecash_amount_changed',
    'the balance the email shows is re-read too');
  // The late send re-checks every hold the planner applies.
  const suppressedCare = database({ modes: live, bookings: [care], tables: { email_suppressions: [{ email: 'priya@inbox.test', reason: 'unsubscribe' }] } });
  assert.deepEqual(await check(suppressedCare, 'customer_care_check_in', {}, care), { ok: true }, 'a marketing opt-out does not stop the care check-in');
  assert.equal((await check(database({ modes: live, bookings: [{ ...priya, stripe_dispute_hold: true }] }), 'customer_seasonal')).reason, 'engagement_job_on_hold');
  assert.equal((await check(database({ modes: live, bookings: [{ ...priya, damage_review_status: 'review_required' }] }), 'customer_win_back', { lastCompletedAt: priya.completed_at })).reason,
    'engagement_job_on_hold');
  const refundedRecently = job('priya@inbox.test', 'Priya Natarajan', 3, { payment_status: 'refunded' });
  assert.equal((await check(database({ modes: live, bookings: [priya, refundedRecently] }), 'customer_seasonal')).reason, 'engagement_recent_job');
  const upcoming = { ...job('priya@inbox.test', 'Priya Natarajan', 0), status: 'confirmed', payment_status: 'authorized', completed_at: null, date: '2027-03-20', created_at: daysAgo(40) };
  const creditOpen = createFakeSupabase({
    tables: { engagement_programs: programs(live), email_suppressions: [], email_preferences: [], operations_cases: [], bookings: [priya, upcoming] },
    rpc: { assemblecash_expiring_lots_v1: () => ({ data: [{ lot_id: lotId, booking_ref: 'AAE-X', amount_cents: 900, expires_at: daysAgo(-5), balance_cents: 900 }], error: null }) },
  });
  assert.equal((await check(creditOpen, 'customer_assemblecash_expiring', { lots: [{ lotId, expiringCents: 900 }] })).reason, 'engagement_open_booking');
  // A win-back that names AssembleCash names it as it is when it goes.
  const named = { balanceCents: 900, firstExpiresAt: daysAgo(-5).slice(0, 10), firstExpiringCents: 900 };
  const sameDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(daysAgo(-5)));
  assert.deepEqual(await check(creditDb, 'customer_win_back', { lastCompletedAt: priya.completed_at, credit: { ...named, firstExpiresAt: sameDay } }), { ok: true });
  assert.equal((await check(creditDb, 'customer_win_back', { lastCompletedAt: priya.completed_at, credit: { ...named, firstExpiresAt: sameDay, balanceCents: 2000 } })).reason,
    'assemblecash_amount_changed');
  const unreadable = database({ modes: live, bookings: [priya], failOn: { email_preferences: { select: { message: 'timeout' } } } });
  assert.deepEqual(await check(unreadable, 'customer_seasonal'), { ok: false, reason: 'preferences_unreadable', retryable: true });
  delete process.env.ENGAGEMENT_EMAILS_ENABLED;
  assert.equal((await check(database({ modes: live, bookings: [priya] }), 'customer_seasonal')).reason, 'engagement_switched_off');
}

/* ---------- 13. a hold on any job stops every note; a refunded job still starts the quiet ---------- */
{
  const dispute = job('elena@inbox.test', 'Elena Cruz', 95, { stripe_dispute_hold: true });
  const damage = job('omar@inbox.test', 'Omar Diaz', 95, { damage_review_status: 'review_required' });
  const returnVisit = job('rhea@inbox.test', 'Rhea Stone', 95, { return_visit_required: true });
  const paused = job('paul@inbox.test', 'Paul Reyes', 95, { payout_paused_at: daysAgo(20) });
  const clear = job('nina@inbox.test', 'Nina Shah', 95);
  const priyaPaid = job('priya@inbox.test', 'Priya Natarajan', 60);
  const priyaRefunded = job('priya@inbox.test', 'Priya Natarajan', 3, { payment_status: 'refunded' });
  for (const program of ['customer_seasonal', 'customer_win_back']) {
    const db = database({ modes: { [program]: 'live' }, bookings: [dispute, damage, returnVisit, paused, clear, priyaPaid, priyaRefunded] });
    const { sent } = await run(db);
    const skipped = skippedFor(db, program);
    for (const [email, ref] of [['elena@inbox.test', dispute.ref], ['omar@inbox.test', damage.ref], ['rhea@inbox.test', returnVisit.ref], ['paul@inbox.test', paused.ref]]) {
      assert.equal(skipped[email], 'job_on_hold', `${program}: ${email} has a hold on a job`);
      const row = lastRun(db, program).detail.skipped.job_on_hold.find(r => r.email === email);
      assert.ok(row.detail.includes(ref), `${program}: the owner reads which job holds ${email}`);
    }
    assert.deepEqual(sent.map(m => m.to), ['nina@inbox.test'], `${program}: only the customer with no hold`);
    if (program === 'customer_seasonal') assert.equal(skipped['priya@inbox.test'], 'recent_job', 'a job refunded in full 3 days ago still starts the quiet');
  }
}

/* ---------- 14. a care check-in whose job cannot be read is not sent, and goes the next day ---------- */
{
  const dana = job('dana@inbox.test', 'Dana Whitfield', 5);
  const db = database({ modes: { customer_care_check_in: 'live' }, bookings: [dana] });
  const down = await run(db, { deps: { loadBookingItems: async () => { throw new Error('items down'); } } });
  assert.equal(down.sent.length, 0, 'a loader that fails sends nothing');
  assert.equal(skippedFor(db, 'customer_care_check_in')['dana@inbox.test'], 'build_failed');
  const noCrew = database({ modes: { customer_care_check_in: 'live' }, bookings: [dana] });
  const crewDown = await run(noCrew, { deps: { crewSizes: async () => null } });
  assert.equal(crewDown.sent.length, 0, 'an unreadable crew size sends nothing');
  const next = await run(db, { now: new Date(NOW.getTime() + DAY) });
  assert.deepEqual(next.sent.map(m => m.to), ['dana@inbox.test'], 'day 6 tries again');
}

/* ---------- 15. an earlier attempt: sent or queued never again, failed named, cancelled planned again ---------- */
{
  const period = 'spring_outdoor:2027';
  const people = { priya: job('priya@inbox.test', 'Priya Natarajan', 100), kai: job('kai@inbox.test', 'Kai Turner', 100), ada: job('ada@inbox.test', 'Ada Fox', 100) };
  const row = (email, status, extra = {}) => ({
    id: nextId(), program_key: 'customer_seasonal', period_key: period, email, status, category: 'customer_updates',
    delivery_key: engagementDeliveryKey('customer_seasonal', period, email), sent_at: daysAgo(1), skip_reason: null, ...extra,
  });
  const kaiOld = row('kai@inbox.test', 'skipped', { skip_reason: 'Notification expired or retry limit reached; owner review required' });
  const db = database({
    modes: { customer_seasonal: 'live' }, bookings: Object.values(people),
    tables: { engagement_sends: [row('priya@inbox.test', 'failed', { skip_reason: 'Mailbox does not exist.' }), kaiOld, row('ada@inbox.test', 'queued', { sent_at: daysAgo(0.2) })] },
  });
  const { sent } = await run(db);
  assert.deepEqual(sent.map(m => m.to), ['kai@inbox.test'], 'an email cancelled before it was sent is planned again');
  const retry = retryPeriod(period, kaiOld.delivery_key);
  assert.notEqual(retry, period);
  assert.equal(sent[0].meta.notificationKey, `engagement:customer_seasonal:${retry}:kai@inbox.test`, 'under a new key: the old one is spent');
  assert.equal(db.db.engagement_sends.find(r => r.email === 'kai@inbox.test').status, 'sent');
  const skipped = lastRun(db, 'customer_seasonal').detail.skipped;
  const failed = skipped.previous_attempt_failed.find(r => r.email === 'priya@inbox.test');
  assert.equal(failed.detail, 'Mailbox does not exist.', 'a failure is named with its reason, never called sent');
  assert.equal(failed.label, SKIP_REASONS.previous_attempt_failed);
  assert.ok(skipped.already_sent.some(r => r.email === 'ada@inbox.test'), 'a queued email is never sent twice');
  const again = await run(db);
  assert.equal(again.sent.length, 0, 'the retry is once');
}

/* ---------- 16. a win-back never repeats the seasonal note the customer just had ---------- */
{
  const DEC = new Date('2027-12-21T16:00:00Z');
  const gwen = job('gwen@inbox.test', 'Gwen Avery', 100, {}, DEC);
  const hugo = job('hugo@inbox.test', 'Hugo Lane', 100, {}, DEC);
  const db = database({
    modes: { customer_win_back: 'live' }, bookings: [gwen, hugo],
    tables: { engagement_sends: [{ id: nextId(), program_key: 'customer_seasonal', period_key: 'gift_assembly:2027', email: 'gwen@inbox.test', status: 'sent', category: 'customer_updates', sent_at: '2027-12-07T16:00:00Z' }] },
  });
  const { sent } = await run(db, { now: DEC });
  const to = email => sent.find(m => m.to === email);
  assert.equal(to('hugo@inbox.test').meta.engagement.snapshot.ideaKey, 'gift_assembly');
  assert.equal(to('gwen@inbox.test').meta.engagement.snapshot.ideaKey, 'new_year_setup', 'the next idea, not the gift note again');
  assert.ok(!to('gwen@inbox.test').html.includes('Crib or toddler bed') && to('gwen@inbox.test').html.includes('Treadmill assembly'));
}

console.log('engagement eligibility: PASS (decision order and caps; C1 day 5-6 with 13 exclusions; shadow writes no sends; caps and opt-outs on notes; build refusal sends none; win-back 90/180 once; AssembleCash minimum and stages; 60% budget, 200 cap, pause, time limit; delivery outcomes and reconcile; switch, migration, unreadable list; retry re-check; job holds and the refunded-job quiet; loader failure retried; earlier attempts; no repeated idea)');

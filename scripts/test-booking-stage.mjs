#!/usr/bin/env node
// One answer to "where does this booking stand", on every surface.
// Owner, 2026-12-03: an unpaid Klarna checkout was "Payment not finished" on
// Market Demand, a booking "nobody is working on" in the owner's email, absent
// from Live Ops, and hidden from the customer's list, by four separate rules,
// two of them the same fact written twice.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bookingStage, describeBookingStage, BOOKING_STAGE, BOOKING_STAGE_INFO, BOOKING_STAGE_FIELDS } from '../api/booking/_booking-stage.js';
import { DISPATCH_HEALTH_BOOKING_SELECT } from '../api/owner/dispatch-health.js';
import { notConfirmedByStage } from '../api/cron/daily-summary.js';
import { activeJobStage, buildActiveJobs, ACTIVE_JOB_STAGE_ORDER } from '../api/owner/_active-jobs.js';
import { isStranded, strandedReason, findStrandedBookings } from '../api/_stranded-bookings-core.js';
import { bookingOutcome, demandRowTag, groupDemandOutcomes } from '../api/owner/market-demand.js';
import { customerCheckoutUnfinished } from '../api/booking/_customer-status.js';
import { needsCheckoutFollowUp } from '../api/cron/checkout-followup.js';

const read = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const held = { payment_status: 'authorized', stripe_payment_intent_id: 'pi_1', total_price: 11258 };
const S = BOOKING_STAGE;

// ── 1. Every stage, from the rules that own each fact ────────────────────────
const cases = [
  [{ status: 'completed' }, S.COMPLETED],
  [{ status: 'completed', return_visit_required: true }, S.RETURN_VISIT],
  [{ status: 'cancelled' }, S.CLOSED],
  [{ status: 'declined' }, S.CLOSED],
  [{ status: 'refunded' }, S.CLOSED],
  [{ status: 'in_progress', assembler_id: 'e1' }, S.IN_PROGRESS],
  [{ status: 'arrived', assembler_id: 'e1' }, S.ARRIVED],
  [{ status: 'en_route', assembler_id: 'e1' }, S.EN_ROUTE],
  [{ status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_1' }, S.PAYMENT_UNFINISHED],
  [{ status: 'pending', payment_status: 'failed', stripe_payment_intent_id: 'pi_1' }, S.PAYMENT_UNFINISHED],
  [{ status: 'pending', payment_status: 'card_saved' }, S.QUOTE_OPEN],
  [{ status: 'pending', payment_status: 'quote_pending_approval' }, S.QUOTE_OPEN],
  [{ status: 'confirmed', ...held, assembler_id: 'e1' }, S.AWAITING_ACCEPT],
  [{ status: 'confirmed', ...held, assembler_id: 'e1', assembler_accepted_at: 'now' }, S.SCHEDULED],
  [{ status: 'confirmed', ...held }, S.NEEDS_EASER],
  [{ status: 'confirmed', payment_status: 'card_saved', stripe_payment_method_id: 'pm_1', total_price: 11258 }, S.NEEDS_EASER],
  [{ status: 'confirmed', payment_status: 'offline_recorded', source: 'owner_manual', total_price: 11258 }, S.NEEDS_EASER],
  [{ status: 'confirmed', payment_status: 'failed', total_price: 11258 }, S.PAYMENT_HOLD],
  [{ status: 'pending', payment_status: 'not_required' }, S.RECEIVED],
];
for (const [row, stage] of cases) {
  assert.equal(bookingStage(row), stage, `${JSON.stringify(row)} -> ${stage}`);
  assert.ok(BOOKING_STAGE_INFO[stage]?.label, `${stage} has the owner's words`);
}
assert.deepEqual(Object.keys(BOOKING_STAGE_INFO).sort(), Object.values(BOOKING_STAGE).sort(), 'every stage has a label, and no label is orphaned');
assert.equal(describeBookingStage(cases[8][0]).label, 'Payment not finished');
assert.equal(describeBookingStage(cases[8][0]).waitingOn, 'customer');

// ── 2. Today's booking reads the same on every surface ───────────────────────
{
  const klarna = {
    id: 'b1', ref: 'AAE-SAMPLE0001', status: 'pending', payment_status: 'pending', payment_method_type: 'klarna',
    stripe_payment_intent_id: 'pi_1', customer_email: 'customer@example.com', date: '2026-12-04',
    created_at: '2026-12-03T20:57:00Z', is_test_booking: false, assembler_id: null,
  };
  const now = Date.parse('2026-12-03T21:50:00Z');
  assert.equal(bookingStage(klarna), S.PAYMENT_UNFINISHED);
  assert.equal(bookingOutcome(klarna.status, klarna.payment_status), 'unpaid', 'Market Demand');
  assert.equal(demandRowTag({ recordType: 'booking', outcome: 'unpaid' }).label, BOOKING_STAGE_INFO.payment_unfinished.label, 'Market Demand words are the stage words');
  assert.equal(customerCheckoutUnfinished(klarna), true, 'the customer list leaves it out');
  assert.equal(buildActiveJobs([klarna]).length, 0, 'Live Ops lists it with payments, not as a job');
  assert.equal(needsCheckoutFollowUp(klarna, { now }), true, 'the customer is emailed a link');
  assert.equal(isStranded(klarna, { now, paymentEmailReached: true }), false,
    'the customer has the link: not a booking nobody is working on');
  assert.equal(isStranded(klarna, { now, paymentEmailReached: false }), true, 'no email reached them: the owner hears');
  assert.match(strandedReason(klarna), /has not finished paying, and no payment email has reached them/);
  assert.doesNotMatch(strandedReason(klarna), /never reached confirmed|dispatch/i, 'never described as a job nobody staffed');
}

// ── 3. The stranded scan asks whether the payment email reached them ────────
{
  const rows = [
    { id: 'reached', ref: 'AAE-REACHED', status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_1', created_at: '2026-12-03T20:00:00Z' },
    { id: 'bounced', ref: 'AAE-BOUNCED', status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_2', created_at: '2026-12-03T20:00:00Z' },
    { id: 'retrying', ref: 'AAE-RETRY', status: 'pending', payment_status: 'failed', stripe_payment_intent_id: 'pi_3', created_at: '2026-12-03T20:00:00Z' },
    { id: 'never', ref: 'AAE-NEVER', status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_4', created_at: '2026-12-03T20:00:00Z' },
  ];
  const log = [
    { booking_id: 'reached', status: 'delivered', next_attempt_at: null },
    { booking_id: 'bounced', status: 'failed', next_attempt_at: null },
    { booking_id: 'retrying', status: 'failed', next_attempt_at: '2026-12-03T21:55:00Z' },
  ];
  let asked = null;
  const sb = { from(table) {
    const q = {
      select() { return q; }, not() { return q; }, is() { return q; }, order() { return q; }, limit() { return q; },
      eq(col, val) { if (table === 'notification_log') asked = [col, val]; return q; }, in() { return q; },
      then(resolve) { return Promise.resolve({ data: table === 'bookings' ? rows : log, error: null }).then(resolve); },
    };
    return q;
  } };
  const found = await findStrandedBookings(sb, { now: Date.parse('2026-12-03T21:50:00Z') });
  assert.deepEqual(asked, ['notification_type', 'payment_continuation']);
  assert.deepEqual(found.map(b => b.ref).sort(), ['AAE-BOUNCED', 'AAE-NEVER'],
    'a delivered or retrying payment email means the customer has it; a failed or missing one is reported');
  const broken = { from(table) { const q = { select() { return q; }, not() { return q; }, is() { return q; }, order() { return q; }, limit() { return q; }, eq() { return q; }, in() { return q; },
    then(resolve) { return Promise.resolve(table === 'bookings' ? { data: rows, error: null } : { data: null, error: { message: 'down' } }).then(resolve); } }; return q; } };
  await assert.rejects(findStrandedBookings(broken, { now: Date.parse('2026-12-03T21:50:00Z') }), /payment email lookup failed/,
    'an unreadable history is an error, never a guess either way');
}

// ── 4. Every surface takes the stage from the one module ─────────────────────
const consumers = {
  'api/owner/_active-jobs.js': /import \{ bookingStage, BOOKING_STAGE_INFO \} from '\.\.\/booking\/_booking-stage\.js'/,
  'api/_stranded-bookings-core.js': /import \{ bookingStage, BOOKING_STAGE \} from '\.\/booking\/_booking-stage\.js'/,
  'api/owner/market-demand.js': /import \{ bookingStage, BOOKING_STAGE, BOOKING_STAGE_INFO \} from '\.\.\/booking\/_booking-stage\.js'/,
  'api/booking/_customer-status.js': /import \{ bookingStage, BOOKING_STAGE \} from '\.\/_booking-stage\.js'/,
  'api/cron/checkout-followup.js': /import \{ bookingStage, BOOKING_STAGE \} from '\.\.\/booking\/_booking-stage\.js'/,
  // 2026-12-03, second pass (owner: "fix three"): Live Ops' own categories,
  // dispatch health and the daily summary.
  'api/owner/live-ops.js': /import \{ BOOKING_STAGE \} from '\.\.\/booking\/_booking-stage\.js'/,
  'api/owner/_dispatch-health.js': /import \{ bookingStage, BOOKING_STAGE \} from '\.\.\/booking\/_booking-stage\.js'/,
  'api/cron/daily-summary.js': /import \{ describeBookingStage, BOOKING_STAGE_FIELDS \} from '\.\.\/booking\/_booking-stage\.js'/,
};
for (const [file, pattern] of Object.entries(consumers)) {
  const src = read(file);
  assert.match(src, pattern, `${file} reads the shared stage`);
  assert.doesNotMatch(src, /\['pending', 'failed'\]\.includes\(/, `${file} does not decide "unpaid" for itself`);
}
assert.doesNotMatch(read('api/_stranded-bookings-core.js'), /isOpenCustomQuote/, 'the stranded rule takes "open quote" from the stage too');
assert.equal(activeJobStage({ status: 'confirmed', payment_status: 'failed', total_price: 100 }), S.PAYMENT_HOLD, 'Live Ops is the shared stage');
assert.ok(ACTIVE_JOB_STAGE_ORDER.includes(S.PAYMENT_HOLD));
{
  // Live Ops: every "needs an Easer" and pending panel starts from the stage.
  const liveOps = read('api/owner/live-ops.js');
  assert.match(liveOps, /const needsEaser = operationalBookings\.filter\(b => stageOf\(b\) === BOOKING_STAGE\.NEEDS_EASER\);/);
  for (const name of ['unassigned', 'awaitingDispatch', 'offersExpired', 'needsManual']) {
    assert.match(liveOps, new RegExp(`const ${name} = dispatchNeedsEaser`), `${name} starts from the stage`);
  }
  assert.match(liveOps, /const ownerManualNeedsAssignment = needsEaser/);
  assert.match(liveOps, /const todayUnassigned = needsEaser\.filter/);
  assert.match(liveOps, /dispatchNeedsEaser\.forEach\(b => \{\s*const age/, 'the stale-unassigned alert too');
  assert.match(liveOps, /const pendingPayment = pendingRows\.filter\(b => stageOf\(b\) === BOOKING_STAGE\.PAYMENT_UNFINISHED\);/);
  assert.match(liveOps, /const openQuotes = pendingRows\.filter\(b => stageOf\(b\) === BOOKING_STAGE\.QUOTE_OPEN\);/);
  assert.doesNotMatch(liveOps, /b\.status === 'confirmed' && isBookingPaymentReadyForStaffing\(b\) && !b\.assembler_id/,
    'no category re-derives "needs an Easer"');
}
{
  // Dispatch health: unassigned means waiting for an Easer, by the stage.
  assert.match(read('api/owner/_dispatch-health.js'), /\.filter\(b => bookingStage\(b\) === BOOKING_STAGE\.NEEDS_EASER\)/);
  // Daily summary: the not-confirmed number is split by stage, each line counted.
  const summary = notConfirmedByStage([
    { status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_1' },
    { status: 'pending', payment_status: 'card_saved' },
    { status: 'pending', payment_status: 'quote_pending_approval' },
  ]);
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.stages.map(g => [g.label, g.count]), [['Custom quote', 2], ['Payment not finished', 1]]);
  assert.equal(summary.stages.reduce((n, g) => n + g.count, 0), summary.total, 'the lines add up to the total');
  const dailySrc = read('api/cron/daily-summary.js');
  assert.doesNotMatch(dailySrc, /Pending Bookings \(total\)|pendingCount > 5/, 'no single mixed number, no arbitrary "Action needed"');
}

// ── 4b. A surface that uses a stage beyond "unpaid" selects what it reads ───
// (2026-09-22: a requirement computed from a column the query never selected
// was "unmet" for every Easer.) Live Ops tells payment_hold from needs_easer,
// so its query carries every payment field the staffing rule reads.
{
  // BOOKING_STAGE_FIELDS is complete: every booking column the stage's rules
  // read, taken from their source, is on the list.
  const bodyOf = (file, name) => {
    const src = read(file);
    const start = src.indexOf(`export function ${name}(`);
    assert.ok(start >= 0, `${name} in ${file}`);
    const end = src.indexOf('\n}\n', start);
    assert.ok(end > start, `end of ${name}`);
    return src.slice(start, end + 2).replace(/\/\/.*$/gm, '');
  };
  const ruleSources = [
    bodyOf('api/booking/_booking-stage.js', 'bookingStage'),
    bodyOf('api/_source-of-truth.js', 'describeDispatchPaymentBlock'),
    bodyOf('api/booking/_quote-state.js', 'isQuoteAwaitingPrice'),
    bodyOf('api/booking/_quote-state.js', 'isOpenCustomQuote'),
    bodyOf('api/_owner-easer.js', 'isOwnerManualBooking'),
    bodyOf('api/_owner-easer.js', 'isOwnerManualOfflineBooking'),
  ].join('\n');
  const read_ = new Set([...ruleSources.matchAll(/\bbooking\??\.([a-z_]+)/g)].map(m => m[1]));
  for (const field of read_) assert.ok(BOOKING_STAGE_FIELDS.includes(field), `BOOKING_STAGE_FIELDS lists ${field}, which the stage's rules read`);
  assert.ok(read_.size >= 15, 'the rules were found and read');

  // Every query whose rows are staged beyond "unpaid" selects all of them.
  const liveOps = read('api/owner/live-ops.js');
  const projection = (liveOps.match(/const bookingProjection = '([^']+)'/) || [])[1] || '';
  const selected = new Set(projection.split(',').map(f => f.trim()));
  for (const field of BOOKING_STAGE_FIELDS) assert.ok(selected.has(field), `Live Ops selects ${field}, which the stage reads`);
  const health = new Set(DISPATCH_HEALTH_BOOKING_SELECT.split(', '));
  for (const field of BOOKING_STAGE_FIELDS) assert.ok(health.has(field), `dispatch health selects ${field}`);
  assert.match(read('api/cron/daily-summary.js'), /select\(\['id', \.\.\.BOOKING_STAGE_FIELDS\]\.join\(', '\)\)/, 'the daily summary selects them');
  // ops-alert selects no payment fields, so it may only ask the unpaid-checkout question.
  const ops = read('api/cron/ops-alert.js');
  assert.match(ops, /bookingStage\(b\) === BOOKING_STAGE\.PAYMENT_UNFINISHED/);
  assert.doesNotMatch(ops, /BOOKING_STAGE\.(PAYMENT_HOLD|NEEDS_EASER)/, 'ops-alert never asks a question its query cannot answer');
}

// ── 5. The owner's email states what it knows ────────────────────────────────
const alert = read('api/cron/stranded-booking-alert.js');
assert.doesNotMatch(alert, /paid-intent/, 'no row is called paid when the customer has not paid');
assert.doesNotMatch(alert, /No Easer has been offered/, 'the email does not claim a cause for every row; each row says its own');

// ── 6. Market Demand: the row tag and the area line are one verdict ──────────
{
  const rows = [
    { recordType: 'booking', outcome: 'closed', status: 'cancelled', loss: { cause: 'easer_never_accepted', label: 'Easer never accepted', easerCaused: true } },
    { recordType: 'booking', outcome: 'closed', status: 'cancelled', loss: { cause: 'easer_never_accepted', label: 'Easer never accepted', easerCaused: true } },
    { recordType: 'booking', outcome: 'completed', status: 'completed' },
    { recordType: 'booking', outcome: 'unpaid', status: 'pending' },
    { recordType: 'request', status: 'new' },
  ];
  for (const row of rows) row.tag = demandRowTag(row);
  const groups = groupDemandOutcomes(rows);
  assert.deepEqual(groups.map(g => [g.label, g.count]), [
    ['Payment not finished', 1], ['Completed', 1], ['Easer never accepted', 2], ['Not booked', 1],
  ]);
  for (const group of groups) assert.equal(group.count, group.rows.length, 'a count is the length of the rows it opens');
  assert.equal(groups.reduce((n, g) => n + g.count, 0), rows.length, 'every request is on exactly one line');
}
const map = read('owner/assets/market-demand-map.js');
assert.match(map, /var tag = row\.tag && !inGroup \? chip\(row\.tag\.kind, row\.tag\.label\) : '';/, 'the row tag is the server verdict');
assert.doesNotMatch(map, /row\.outcome === 'unpaid' \? chip/, 'the browser keeps no outcome rules of its own');
assert.doesNotMatch(map, /'Payment not finished'|: 'Booked'/, 'nor the outcome words: the row chip and the map dot both draw row.tag');
assert.match(map, /market\.outcomeGroups/, 'the area panel draws the server groups');

console.log('PASS booking stage: one rule names where every booking stands; Live Ops and its alerts, dispatch health, the daily summary, the owner emails, Market Demand, the customer list and the checkout follow-up all read it, from queries that select every column it reads.');

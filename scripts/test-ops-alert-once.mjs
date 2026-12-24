#!/usr/bin/env node
// An issue emails the owner once, and once more at its deadline (owner,
// 2026-12-23). The ops-alert cron runs every 30 minutes and used to repeat any
// unresolved alert every six hours, for as long as it stayed unresolved: one
// unapproved quote could fill the inbox for days, and the alerts that mattered
// read like the ones that did not.
//
// This guard runs the REAL api/cron/ops-alert.js handler (its imports given
// the real helpers, with the database, email and clock replaced) and proves:
//   1. sixteen runs, six hours apart, on one unapproved quote send at most two
//      emails: the alert and the escalation 48 hours after the quote was sent;
//   2. a staffing issue escalates 24 hours before the appointment, once;
//   3. an issue first seen after its deadline emails once, not twice;
//   4. a changed fact (the quote re-sent for a new date) is a new issue;
//   5. a row written before this rule counts as the first email for six hours,
//      so the deploy does not re-send everything that is open;
//   6. a failed send is not recorded, so it is retried on the next run;
//   7. the email footer and the header say the new rule, and the daily summary
//      lists what is still open.
// Prints every failing check, then exits non-zero if any failed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { appointmentTimestampMs, chicagoTodayIso } from '../api/booking/_appt-date.js';
import { formatUsPhone } from '../api/_phone.js';
import { isOwnerManualOfflineBooking } from '../api/_owner-easer.js';
import { isOpenCustomQuote, isQuoteAwaitingPrice, quoteSlotStillOpen } from '../api/booking/_quote-state.js';
import { bookingStage, BOOKING_STAGE } from '../api/booking/_booking-stage.js';
import { householdHintLine, leadAlarmDue, leadDisplayName, LEAD_ALERT_EVENT, OVERDUE_REPEAT_HOURS } from '../api/_lead-queue.js';

const root = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8').replace(/\r\n/g, '\n');
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const HOUR = 3600000;

/** One cron world: a fixed booking list, an activity log that persists across runs, and a clock. */
function world(bookings, { priorLogs = [], sendOk = () => true } = {}) {
  const state = { clock: 0, logs: priorLogs.map(r => ({ ...r })), emails: [] };
  const sb = {
    from(table) {
      if (table === 'bookings') {
        const q = { select() { return q; }, or() { return q; }, limit: async () => ({ data: typeof bookings === 'function' ? bookings(state.clock) : bookings, error: null }) };
        return q;
      }
      if (table === 'activity_logs') {
        const filters = [];
        const q = {
          select() { return q; },
          in(col, vals) { filters.push(r => vals.includes(r[col])); return q; },
          eq(col, val) { filters.push(r => r[col] === val); return q; },
          order() { return q; },
          limit: async () => ({ data: state.logs.filter(r => filters.every(f => f(r))).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)), error: null }),
          insert: async (row) => { state.logs.push({ ...row, created_at: new Date(state.clock).toISOString() }); return { error: null }; },
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  class ClockDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(state.clock); }
    static now() { return state.clock; }
  }
  const source = read('api/cron/ops-alert.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/^export default async function handler/m, 'async function handler')
    .replace(/^export (async function|function|const)/gm, '$1');
  const handler = vm.runInNewContext(`${source}\nhandler`, {
    Date: ClockDate, process, Math, Number, String, JSON, Map, Set, Object, Array, Promise, console: { error() {}, log() {}, warn() {} },
    getSupabase: () => sb,
    sendEmail: async (args) => { state.emails.push({ at: state.clock, ...args }); return sendOk(state.clock) ? { ok: true, logged: true } : { ok: false, error: 'provider down' }; },
    ownerEmail: () => 'owner@example.test',
    esc: v => String(v ?? ''),
    logActivity: async (client, row) => client.from('activity_logs').insert({ booking_id: row.bookingId, event_type: row.eventType, description: row.description, metadata: row.metadata }),
    appointmentTimestampMs, chicagoTodayIso, formatUsPhone, isOwnerManualOfflineBooking,
    isOpenCustomQuote, isQuoteAwaitingPrice, quoteSlotStillOpen, bookingStage, BOOKING_STAGE,
    buildLeadQueue: async () => ({ paging: [], unavailable: [] }),
    householdHintLine, leadAlarmDue, leadDisplayName, LEAD_ALERT_EVENT, OVERDUE_REPEAT_HOURS,
    logCron: async () => {},
  }, { filename: 'ops-alert.js' });
  async function run(atMs) {
    state.clock = atMs;
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    process.env.CRON_SECRET = 'ops-once';
    await handler({ headers: { authorization: 'Bearer ops-once' } }, res);
    return res;
  }
  return { state, run };
}

// A quote sent Monday for Tuesday afternoon; nobody approved it.
const SENT = Date.parse('2026-10-26T15:00:00Z');
const QUOTE = {
  id: 'q1', ref: 'AAE-QUOTEONCE', service: 'Smart Home Setup', status: 'pending', payment_status: 'quote_pending_approval',
  payment_method_type: 'card', quote_amount_cents: 65000, quote_sent_at: new Date(SENT).toISOString(),
  date: '2026-10-27', time: '2:00 PM – 4:00 PM', customer_name: 'Pat Quote', customer_phone: '5125550100',
  needs_manual_dispatch: false, assembler_id: null, created_at: '2026-10-26T12:00:00Z',
};
const FIRST_RUN = Date.parse('2026-10-27T22:00:00Z'); // after the requested time

await check('sixteen runs six hours apart on one unapproved quote send two emails: the alert, then the escalation at 48 hours', async () => {
  const w = world([QUOTE]);
  for (let i = 0; i < 16; i++) await w.run(FIRST_RUN + i * 6 * HOUR);
  assert.equal(w.state.emails.length, 2, `sent ${w.state.emails.length} emails`);
  assert.equal(w.state.emails[0].at, FIRST_RUN, 'the first run alerts');
  assert.ok(w.state.emails[1].at >= SENT + 48 * HOUR, 'the second is at or after the deadline');
  assert.ok(w.state.emails[1].at - 6 * HOUR < SENT + 48 * HOUR, 'on the first run after it');
  assert.match(w.state.emails[1].html, /Still open: Quote not approved yet/);
  const stages = w.state.logs.map(r => r.metadata.stage);
  assert.deepEqual(stages, ['alert', 'escalation']);
  assert.deepEqual([...new Set(w.state.logs.map(r => r.metadata.issueCode))], ['quote_slot_passed']);
});

await check('the same quote every 30 minutes for eight hours sends one email', async () => {
  const w = world([QUOTE]);
  for (let i = 0; i < 16; i++) await w.run(FIRST_RUN + i * 0.5 * HOUR);
  assert.equal(w.state.emails.length, 1);
});

// A confirmed job auto-dispatch gave up on, four days out.
const APPT_DATE = '2026-11-06';
const STAFFING = {
  id: 's1', ref: 'AAE-STAFFONCE', service: 'Furniture Assembly', status: 'confirmed', payment_status: 'authorized',
  payment_method_type: 'card', date: APPT_DATE, time: '10:00 AM', customer_name: 'Sam Staff', customer_phone: null,
  needs_manual_dispatch: true, dispatch_status: 'manual_required', assembler_id: null, created_at: '2026-10-30T12:00:00Z',
};
await check('a job nobody is staffed on: one alert, one escalation 24 hours before it, then silence', async () => {
  const appt = appointmentTimestampMs(APPT_DATE, '10:00 AM');
  const start = appt - 96 * HOUR;
  const w = world([STAFFING]);
  for (let i = 0; i < 16; i++) await w.run(start + i * 6 * HOUR);
  assert.equal(w.state.emails.length, 2);
  assert.ok(w.state.emails[1].at >= appt - 24 * HOUR && w.state.emails[1].at < appt - 18 * HOUR, 'escalated on the first run inside 24 hours');
});

await check('an issue first seen after its deadline emails once, not twice', async () => {
  const appt = appointmentTimestampMs(APPT_DATE, '10:00 AM');
  const w = world([STAFFING]);
  for (let i = 0; i < 8; i++) await w.run(appt - 20 * HOUR + i * 0.5 * HOUR);
  assert.equal(w.state.emails.length, 1);
});

await check('re-sending the quote for a new date is a new issue, with its own two emails at most', async () => {
  const resentAt = FIRST_RUN + 3 * 24 * HOUR;
  const resent = { ...QUOTE, date: '2026-10-31', time: '9:00 AM – 11:00 AM', quote_sent_at: new Date(resentAt).toISOString() };
  const w = world(clock => (clock < resentAt ? [QUOTE] : [resent]));
  for (let i = 0; i < 32; i++) await w.run(FIRST_RUN + i * 6 * HOUR);
  const versions = new Set(w.state.logs.map(r => r.metadata.issueVersion));
  assert.equal(versions.size, 2, 'two versions of the issue');
  assert.ok(w.state.emails.length <= 4, `sent ${w.state.emails.length}`);
  for (const v of versions) assert.ok(w.state.logs.filter(r => r.metadata.issueVersion === v).length <= 2, `version ${v} emailed at most twice`);
});

await check('a row written before this rule counts as the first email while it is under six hours old', async () => {
  const legacy = { booking_id: QUOTE.id, event_type: 'ops_alert_sent', metadata: { severity: 'HIGH' }, created_at: new Date(FIRST_RUN - HOUR).toISOString() };
  let w = world([QUOTE], { priorLogs: [legacy] });
  await w.run(FIRST_RUN);
  assert.equal(w.state.emails.length, 0, 'the deploy does not re-send an alert the owner just got');
  w = world([QUOTE], { priorLogs: [{ ...legacy, created_at: new Date(FIRST_RUN - 7 * HOUR).toISOString() }] });
  await w.run(FIRST_RUN);
  assert.equal(w.state.emails.length, 1, 'an old legacy row does not silence a standing issue forever');
});

await check('a failed send is not recorded, so the next run tries again', async () => {
  const w = world([QUOTE], { sendOk: clock => clock > FIRST_RUN });
  await w.run(FIRST_RUN);
  assert.equal(w.state.logs.length, 0);
  await w.run(FIRST_RUN + 0.5 * HOUR);
  assert.equal(w.state.emails.length, 2, 'retried');
  assert.equal(w.state.logs.length, 1, 'recorded once it was accepted');
});

await check('the header comment, the email footer and the daily summary say the new rule', () => {
  const src = read('api/cron/ops-alert.js');
  assert.doesNotMatch(src, /Unresolved alerts may repeat after six hours/);
  assert.doesNotMatch(src, /deduped once per booking via an activity_logs/, 'the header no longer claims a rule the code never had');
  assert.match(src, /Each booking issue is emailed once, and once more at its deadline\./);
  assert.match(src, /metadata: \{ severity: sev, issueCode: code, issueVersion: version, stage \}/);
  assert.match(src, /payment_method_type, is_test_booking, created_at'\)/, 'the scan still selects is_test_booking');
  const summary = read('api/cron/daily-summary.js');
  assert.match(summary, /import \{ loadOpenOpsIssues \} from '\.\/ops-alert\.js';/);
  assert.match(summary, /\$\{openIssuesSummaryHtml\(openIssues\)\}/);
});

await check('the daily summary lists each open issue, and its count is the list', async () => {
  const { openIssuesSummaryHtml } = await import('../api/cron/daily-summary.js');
  const html = openIssuesSummaryHtml({ rows: [
    { b: { ref: 'AAE-A' }, sev: 'MEDIUM', label: 'Pat has not accepted' },
    { b: { ref: 'AAE-B' }, sev: 'CRITICAL', label: 'Today at 2 PM, no Pro assigned' },
  ], error: null });
  assert.match(html, /Open Issues \(2\)/);
  assert.ok(html.indexOf('AAE-B') < html.indexOf('AAE-A'), 'worst first');
  assert.equal(openIssuesSummaryHtml({ rows: [], error: null }), '');
  assert.match(openIssuesSummaryHtml({ rows: [], error: new Error('timeout') }), /could not be read: timeout/);
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nOps alert once: every check passed.');

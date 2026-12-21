#!/usr/bin/env node
// The reply-deadline clock (api/_business-hours.js).
//
// Owner, 2026-12-19: a contact-form request sat 46 days while the contact page
// promised a reply "usually within one business day", and nothing measured the
// promise. The lead queue now gives every request owed a reply a deadline of
// one business day of support time, and the alarm ladder pages at 75% of it.
// This file holds that arithmetic: the default hours, a bad SUPPORT_HOURS
// value never stopping the clock, nights and Sundays not counting, and the
// March daylight-saving change not moving a deadline by an hour.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_SUPPORT_HOURS,
  parseSupportHours,
  supportHours,
  isOpenAt,
  addBusinessMinutes,
  businessMinutesBetween,
  replyDeadline,
  formatDueLabel,
  zonedTime,
  localDateIso,
  calendarDaysBetween,
} from '../api/_business-hours.js';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/\r\n/g, '\n'));
const ct = iso => new Date(iso); // ISO strings below carry their offset
const at = (d, iso) => assert.equal(d.toISOString(), new Date(iso).toISOString());

// ── The default: Mon-Sat 8 AM-6 PM Central ─────────────────────────────────
{
  assert.equal(DEFAULT_SUPPORT_HOURS, 'Mon-Sat 08:00-18:00 America/Chicago');
  const h = supportHours({});
  assert.equal(h.valid, true);
  assert.equal(h.timeZone, 'America/Chicago');
  assert.equal(h.dayMinutes, 600, 'a business day is ten hours of support time');
  assert.deepEqual([...h.days].sort(), [1, 2, 3, 4, 5, 6], 'Monday to Saturday');
  assert.equal(h.label, 'Mon-Sat 8 AM-6 PM');

  const custom = parseSupportHours('Mon,Tue,Thu 09:00-17:00 America/Chicago');
  assert.equal(custom.valid, true);
  assert.deepEqual([...custom.days].sort(), [1, 2, 4]);
  assert.equal(custom.dayMinutes, 480);
  assert.equal(supportHours({ SUPPORT_HOURS: 'Mon-Fri 07:00-17:00 America/Chicago' }).dayMinutes, 600);
  console.log('PASS default hours: Mon-Sat 8 AM-6 PM Central, ten hours a day; SUPPORT_HOURS overrides');
}

// ── A typo in SUPPORT_HOURS never stops the alarms ─────────────────────────
{
  for (const bad of ['whenever', 'Mon-Sat 18:00-08:00 America/Chicago', 'Mon-Sat 08:00-18:00 Mars/Base', 'Funday 08:00-18:00 America/Chicago']) {
    const h = parseSupportHours(bad);
    assert.equal(h.valid, false, `${bad} is not readable`);
    assert.ok(h.reason, 'and says why');
    assert.equal(h.dayMinutes, 600, 'the default clock keeps running');
    assert.equal(h.timeZone, 'America/Chicago');
    assert.ok(replyDeadline(ct('2026-12-21T10:00:00-06:00'), { hours: h }).dueAt instanceof Date);
  }
  console.log('PASS unreadable SUPPORT_HOURS falls back to the default and says so');
}

// ── Deadlines: one business day, nights and Sundays do not count ───────────
{
  const h = parseSupportHours(DEFAULT_SUPPORT_HOURS);
  // Monday 10:00 AM: eight hours left today, two tomorrow.
  let d = replyDeadline(ct('2026-12-21T10:00:00-06:00'), { hours: h });
  at(d.dueAt, '2026-12-22T10:00:00-06:00');
  at(d.dueSoonAt, '2026-12-21T17:30:00-06:00');
  assert.equal(d.businessMinutes, 600);

  // Saturday 7:00 PM: closed tonight and Sunday; the clock starts Monday 8 AM.
  d = replyDeadline(ct('2026-12-19T19:00:00-06:00'), { hours: h });
  at(d.dueAt, '2026-12-21T18:00:00-06:00');
  at(d.dueSoonAt, '2026-12-21T15:30:00-06:00');

  // Friday 5:00 PM: one hour Friday, nine Saturday.
  d = replyDeadline(ct('2026-12-18T17:00:00-06:00'), { hours: h });
  at(d.dueAt, '2026-12-19T17:00:00-06:00');

  // Sunday afternoon counts nothing until Monday opens.
  d = replyDeadline(ct('2026-12-20T14:00:00-06:00'), { hours: h });
  at(d.dueAt, '2026-12-21T18:00:00-06:00');

  // Daylight saving starts Sunday March 14, 2027. Saturday 5 PM CST leaves
  // one hour; Monday's nine hours run on CDT, so due 5 PM CDT, not 4 or 6.
  d = replyDeadline(ct('2027-03-13T17:00:00-06:00'), { hours: h });
  at(d.dueAt, '2027-03-15T17:00:00-05:00');

  // And back in November: Saturday Nov 6, 2027 5 PM CDT, due Monday 5 PM CST.
  d = replyDeadline(ct('2027-11-06T17:00:00-05:00'), { hours: h });
  at(d.dueAt, '2027-11-08T17:00:00-06:00');

  assert.equal(replyDeadline('not a date', { hours: h }), null, 'no start, no deadline');
  assert.throws(() => addBusinessMinutes('not a date', 10, h), RangeError);
  console.log('PASS deadlines: one business day, 75% due-soon, nights and Sundays skipped, DST both ways');
}

// ── Open hours and counted time ────────────────────────────────────────────
{
  const h = parseSupportHours(DEFAULT_SUPPORT_HOURS);
  assert.equal(isOpenAt(ct('2026-12-21T08:00:00-06:00'), h), true, 'opens at 8:00');
  assert.equal(isOpenAt(ct('2026-12-21T07:59:00-06:00'), h), false);
  assert.equal(isOpenAt(ct('2026-12-21T18:00:00-06:00'), h), false, 'closed at 6:00');
  assert.equal(isOpenAt(ct('2026-12-20T12:00:00-06:00'), h), false, 'closed Sunday');
  assert.equal(isOpenAt(ct('2026-12-19T12:00:00-06:00'), h), true, 'open Saturday');

  assert.equal(businessMinutesBetween(ct('2026-12-19T17:00:00-06:00'), ct('2026-12-21T09:00:00-06:00'), h), 120,
    'Saturday 5 PM to Monday 9 AM is two support hours');
  assert.equal(businessMinutesBetween(ct('2026-12-21T09:00:00-06:00'), ct('2026-12-21T08:00:00-06:00'), h), 0);
  assert.equal(businessMinutesBetween('x', ct('2026-12-21T08:00:00-06:00'), h), 0);
  at(addBusinessMinutes(ct('2026-12-21T17:00:00-06:00'), 90, h), '2026-12-22T08:30:00-06:00');
  console.log('PASS open hours and counted support time');
}

// ── Labels the owner reads without converting zones ────────────────────────
{
  const now = ct('2026-12-21T09:00:00-06:00');
  assert.equal(formatDueLabel(ct('2026-12-21T15:00:00-06:00'), now, 'America/Chicago'), '3:00 PM today');
  assert.equal(formatDueLabel(ct('2026-12-22T09:30:00-06:00'), now, 'America/Chicago'), 'tomorrow 9:30 AM');
  assert.equal(formatDueLabel(ct('2026-12-20T09:30:00-06:00'), now, 'America/Chicago'), 'yesterday 9:30 AM');
  assert.equal(formatDueLabel(ct('2026-11-04T12:35:00-06:00'), now, 'America/Chicago'), 'Wed, Nov 4, 12:35 PM');
  assert.equal(formatDueLabel('nope', now, 'America/Chicago'), '');
  assert.doesNotMatch(formatDueLabel(ct('2026-12-21T15:00:00-06:00'), now, 'America/Chicago'), /[  ]/,
    'one plain space, whatever the ICU version');
  // Late evening UTC is still the same Central day.
  assert.equal(localDateIso(ct('2026-12-21T23:30:00-06:00'), 'America/Chicago'), '2026-12-21');
  assert.equal(calendarDaysBetween(ct('2026-12-21T23:30:00-06:00'), ct('2026-12-22T00:30:00-06:00'), 'America/Chicago'), 1);
  at(new Date(zonedTime(2026, 12, 21, 8 * 60, 'America/Chicago')), '2026-12-21T08:00:00-06:00');
  console.log('PASS labels: today, tomorrow, yesterday, dated; one plain space');
}

// ── One clock: nothing else does its own reply-hour math ───────────────────
{
  const queue = await read('api/_lead-queue.js');
  assert.match(queue, /from '\.\/_business-hours\.js'/, 'the lead queue asks this module for deadlines');
  assert.match(queue, /replyDeadline\(/);
  for (const file of ['api/owner/live-ops.js', 'api/cron/ops-alert.js', 'api/cron/daily-summary.js', 'api/cron/quote-lead-alert.js']) {
    const src = await read(file);
    assert.doesNotMatch(src, /SUPPORT_HOURS/, `${file} reads deadlines from the lead queue, never the hours itself`);
  }
  console.log('PASS one clock: the lead queue owns deadlines through api/_business-hours.js');
}

console.log('\nBusiness-hours tests passed.');

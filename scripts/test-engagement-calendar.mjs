// The engagement calendar (api/_engagement-calendar.js) is pure: every date a
// customer note goes, every bank closure and every overridable event is
// computed from the year, and the owner's move or skip for one year sits on
// top. Locks the dates in docs/engagement/seasonal-calendar.md section 4.
import assert from 'node:assert/strict';
import {
  federalReserveClosures, seasonalEvents, resolveEvent, customerNoteDate, CUSTOMER_NOTE_KEYS, CUSTOMER_NOTE_RULES,
  upcomingCustomerNotes, upcomingEvents, noteEventKey, formatLongDate, formatShortDate, centralDay, daysBetween,
  weekdayOf, isBankBusinessDay, nthWeekday, onOrNextBusinessDay, monthOf, addCalendarDays,
} from '../api/_engagement-calendar.js';
import { dueSeasonalNote } from '../api/_engagement.js';

const notesOf = (year, overrides = []) => Object.fromEntries(CUSTOMER_NOTE_KEYS.map(k => [k, customerNoteDate(k, year, overrides).date]));

// 1. The eight 2027 notes, by rule.
assert.deepEqual(notesOf(2027), {
  new_year_setup: '2027-01-05', big_game: '2027-01-26', spring_outdoor: '2027-03-02', move_in_season: '2027-05-04',
  school_year: '2027-07-13', smart_home_fall: '2027-09-07', holiday_hosting: '2027-11-02', gift_assembly: '2027-12-07',
});
assert.equal(CUSTOMER_NOTE_RULES.length, 8, 'eight customer notes a year');

// 2. A note that lands on a bank closure moves to the next business day (Jan 1, 2030 is a Tuesday).
assert.equal(customerNoteDate('new_year_setup', 2030).date, '2030-01-02');
for (let year = 2026; year <= 2045; year++) {
  const dates = Object.values(notesOf(year));
  for (const [key, date] of Object.entries(notesOf(year))) {
    assert.ok(isBankBusinessDay(date), `${key} ${year} (${date}) is a bank business day`);
    assert.equal(date.slice(0, 4), String(year), `${key} ${year} stays in its year`);
  }
  assert.deepEqual([...dates].sort(), dates, `${year}: the notes go in calendar order`);
  // At most two customer_updates notes in any month, so the cap never drops one by itself.
  const months = dates.map(monthOf);
  assert.ok(months.every(m => months.filter(x => x === m).length <= 2), `${year}: at most two notes a month`);
  // Notes are at least 14 days apart, so the 14-day gap never drops one by itself.
  for (let i = 1; i < dates.length; i++) assert.ok(daysBetween(dates[i - 1], dates[i]) >= 14, `${year}: notes ${i - 1} and ${i} are 14+ days apart`);
}

// 3. Federal Reserve closures for 2027: a Saturday holiday closes nothing.
assert.deepEqual(federalReserveClosures(2027).map(c => `${c.key}:${c.date}`), [
  'new_year:2027-01-01', 'mlk:2027-01-18', 'presidents:2027-02-15', 'memorial:2027-05-31', 'independence:2027-07-05',
  'labor:2027-09-06', 'columbus:2027-10-11', 'veterans:2027-11-11', 'thanksgiving:2027-11-25',
]);
assert.equal(federalReserveClosures(2027).find(c => c.key === 'independence').holidayDate, '2027-07-04', 'observed Monday for a Sunday holiday');
assert.ok(!federalReserveClosures(2027).some(c => c.key === 'juneteenth' || c.key === 'christmas'), 'Saturday holidays close nothing');

// 4. Overridable events and the tax dates.
assert.equal(resolveEvent('super_bowl', 2027).date, '2027-02-14');
assert.equal(resolveEvent('nec_due', 2027).date, '2027-02-01', 'Jan 31 2027 is a Sunday');
assert.equal(resolveEvent('est_tax_q4', 2027).date, '2028-01-18', 'Q4 estimate falls in the next January');
assert.equal(resolveEvent('unknown_event', 2027), null);
assert.ok(seasonalEvents(2027).some(e => e.key === 'black_friday' && e.date === '2027-11-26'));
assert.ok(seasonalEvents(2027).filter(e => e.overridable).every(e => ['super_bowl', 'nec_due', 'est_tax_q1', 'est_tax_q2', 'est_tax_q3', 'est_tax_q4'].includes(e.key)));

// 5. The owner's override: moving the Super Bowl moves the big-game note; a non-overridable event ignores it.
const sb21 = [{ event_key: 'super_bowl', year: 2027, event_date: '2027-02-21', skip: false }];
assert.equal(resolveEvent('super_bowl', 2027, sb21).date, '2027-02-21');
assert.equal(resolveEvent('super_bowl', 2027, sb21).computedDate, '2027-02-14');
assert.equal(resolveEvent('super_bowl', 2027, sb21).overridden, true);
assert.equal(customerNoteDate('big_game', 2027, sb21).date, '2027-02-02');
assert.equal(resolveEvent('thanksgiving', 2027, [{ event_key: 'thanksgiving', year: 2027, event_date: '2027-11-30' }]).date, '2027-11-25',
  'a bank holiday cannot be moved');
// For one year only.
assert.equal(resolveEvent('super_bowl', 2028, sb21).date, resolveEvent('super_bowl', 2028).date);

// 6. Moving and skipping a note.
const moved = [{ event_key: noteEventKey('spring_outdoor'), year: 2027, event_date: '2027-03-09', skip: false, note: 'Rain week' }];
assert.equal(customerNoteDate('spring_outdoor', 2027, moved).date, '2027-03-09');
assert.equal(customerNoteDate('spring_outdoor', 2027, moved).computedDate, '2027-03-02');
assert.equal(customerNoteDate('spring_outdoor', 2027, moved).note, 'Rain week');
const skipped = [{ event_key: noteEventKey('school_year'), year: 2027, event_date: null, skip: true }];
assert.equal(customerNoteDate('school_year', 2027, skipped).skipped, true);
assert.equal(customerNoteDate('school_year', 2027, skipped).date, '2027-07-13', 'a skipped note keeps its date for display');

// 7. The due note: the day itself and a 7-day catch-up, never a skipped note, never early.
const at = (day, hourUtc = 16) => new Date(`${day}T${String(hourUtc).padStart(2, '0')}:00:00Z`);
assert.equal(dueSeasonalNote(at('2027-03-02'))?.noteKey, 'spring_outdoor');
assert.equal(dueSeasonalNote(at('2027-03-08'))?.noteKey, 'spring_outdoor', 'day 7 of the catch-up');
assert.equal(dueSeasonalNote(at('2027-03-09')), null, 'past the catch-up');
assert.equal(dueSeasonalNote(at('2027-03-01')), null, 'never early');
assert.equal(dueSeasonalNote(at('2027-07-13'), skipped), null, 'a skipped note is never due');
assert.equal(dueSeasonalNote(at('2027-03-09'), moved)?.noteKey, 'spring_outdoor', 'a moved note is due on its new date');
assert.equal(dueSeasonalNote(at('2027-01-02'))?.noteKey, undefined, 'early January before the first note');
// Late December 2027's gift note is still due in its catch-up across the year end.
assert.equal(dueSeasonalNote(at('2027-12-10'))?.noteKey, 'gift_assembly');
assert.equal(dueSeasonalNote(at('2027-12-10')).year, 2027);

// 8. The 90-day window the panel shows.
const window = upcomingCustomerNotes('2026-12-24', 90);
assert.deepEqual(window.map(n => `${n.noteKey}:${n.date}`), ['new_year_setup:2027-01-05', 'big_game:2027-01-26', 'spring_outdoor:2027-03-02']);
assert.ok(upcomingEvents('2026-12-24', 90).some(e => e.key === 'nec_due' && e.date === '2027-02-01'));
assert.ok(upcomingEvents('2026-12-24', 90).some(e => e.key === 'super_bowl'));
assert.equal(upcomingCustomerNotes('2027-03-02', 0).length, 1, 'the window includes its first day');

// 9. Central time and the formats the emails print.
assert.equal(centralDay(new Date('2026-12-24T05:00:00Z')), '2026-12-23', 'before midnight in Central (CST)');
assert.equal(centralDay(new Date('2026-07-01T04:30:00Z')), '2026-06-30', 'before midnight in Central (CDT)');
assert.equal(formatLongDate('2026-12-10'), 'Thursday, December 10');
assert.equal(formatLongDate('2027-05-03', { withYear: true, weekday: false }), 'May 3, 2027');
assert.equal(formatShortDate('2026-12-17'), 'Thu, Dec 17, 2026');
assert.equal(weekdayOf('2027-01-05'), 2);
assert.equal(nthWeekday(2027, 11, 4, 4), '2027-11-25');
assert.equal(onOrNextBusinessDay('2027-01-31'), '2027-02-01');
assert.equal(addCalendarDays('2026-12-31', 1), '2027-01-01');

console.log('engagement calendar: PASS (8 notes a year 2026 to 2045 on business days, 14+ days apart; closures, overrides, catch-up, 90-day window)');

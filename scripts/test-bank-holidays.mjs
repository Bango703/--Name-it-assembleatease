#!/usr/bin/env node
// The bank calendar and the payout date an Easer is shown (backlog
// EASER-ARRIVAL-DATE, 2026-12-22).
//
// Two faults kept "Expect it by" from being true or visible:
//   1. expectedPayoutArrival skipped weekends but not bank holidays, so a 2-day
//      payout from Wed Dec 23, 2026 said Fri Dec 25, a day banks are closed.
//   2. The Easer earnings answer never carried expected_bank_arrival_at, so
//      assembler/payouts.html never showed the date at all.
// This holds the computed Federal Reserve calendar to the Fed's published
// table, the payout date to that calendar, the holiday notice to the same
// calendar, and the date's whole path from the bookings select to the screen.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.EASER_MEMBERSHIP_ENABLED = 'false';

const ROOT = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, ROOT), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');

const cal = await import('../api/_bank-holidays.js');
const {
  bankHolidaysForYear, isBankHoliday, isBankBusinessDay, nextBankBusinessDay, addBankBusinessDays,
  addCalendarDays, isoDay, isWeekend, bankHolidayOn,
} = cal;
const { expectedPayoutArrival, formatPayoutArrival, buildPayoutEmail } = await import('../api/booking/payout.js');
const { HOLIDAY_2026_CLOSURES } = await import('../api/_easer-notices.js');
const { toEaserEarningDto } = await import('../api/assembler/_earnings.js');
const { loadLedgerFirstFinanceRows } = await import('../api/owner/_finance-ledger.js');

const weekday = iso => new Date(`${iso}T00:00:00Z`).getUTCDay();
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ── 1. The Fed's own table (federalreserve.gov/aboutthefed/k8.htm) ───────────
{
  const table = year => bankHolidaysForYear(year).map(h => [h.name, h.date, h.closedOn]);
  assert.deepEqual(table(2026), [
    ["New Year's Day", '2026-01-01', '2026-01-01'],
    ['Birthday of Martin Luther King, Jr.', '2026-01-19', '2026-01-19'],
    ["Washington's Birthday", '2026-02-16', '2026-02-16'],
    ['Memorial Day', '2026-05-25', '2026-05-25'],
    ['Juneteenth National Independence Day', '2026-06-19', '2026-06-19'],
    // Saturday: the Reserve Banks are open Fri Jul 3; only the Board closes.
    ['Independence Day', '2026-07-04', null],
    ['Labor Day', '2026-09-07', '2026-09-07'],
    ['Columbus Day', '2026-10-12', '2026-10-12'],
    ['Veterans Day', '2026-11-11', '2026-11-11'],
    ['Thanksgiving Day', '2026-11-26', '2026-11-26'],
    ['Christmas Day', '2026-12-25', '2026-12-25'],
  ], '2026 is the Fed table, Jul 4 (a Saturday) closing no bank day');
  assert.deepEqual(table(2027), [
    ["New Year's Day", '2027-01-01', '2027-01-01'],
    ['Birthday of Martin Luther King, Jr.', '2027-01-18', '2027-01-18'],
    ["Washington's Birthday", '2027-02-15', '2027-02-15'],
    ['Memorial Day', '2027-05-31', '2027-05-31'],
    ['Juneteenth National Independence Day', '2027-06-19', null],   // Saturday: open Fri Jun 18
    ['Independence Day', '2027-07-04', '2027-07-05'],               // Sunday: closed Mon Jul 5
    ['Labor Day', '2027-09-06', '2027-09-06'],
    ['Columbus Day', '2027-10-11', '2027-10-11'],
    ['Veterans Day', '2027-11-11', '2027-11-11'],
    ['Thanksgiving Day', '2027-11-25', '2027-11-25'],
    ['Christmas Day', '2027-12-25', null],                          // Saturday: open Fri Dec 24
  ], '2027 is the Fed table, with its Saturday and Sunday rules');
  // The K.8 footnotes, day by day.
  for (const open of ['2026-07-03', '2027-06-18', '2027-12-24', '2027-12-31']) {
    assert.equal(isBankBusinessDay(open), true, `${open}: the Reserve Banks are open (a Saturday holiday closes only the Board)`);
  }
  assert.equal(bankHolidaysForYear(2028)[0].closedOn, null, "New Year's Day 2028 is a Saturday and closes no bank day");
  assert.equal(isBankHoliday('2027-07-05'), true, 'Sunday Jul 4, 2027 closes Monday Jul 5');

  const closed = year => bankHolidaysForYear(year).map(h => h.closedOn).filter(Boolean);
  assert.deepEqual(closed(2026), ['2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25']);
  assert.deepEqual(closed(2027), ['2027-01-01', '2027-01-18', '2027-02-15', '2027-05-31', '2027-07-05', '2027-09-06', '2027-10-11', '2027-11-11', '2027-11-25']);
  console.log('PASS the computed calendar is the Fed table for 2026 and 2027, footnotes included');
}

// ── 2. The rules hold every year, not just the two in the table ──────────────
{
  const RANGES = {
    martin_luther_king_jr_day: [1, 1, 15, 21], washingtons_birthday: [2, 1, 15, 21],
    memorial_day: [5, 1, 25, 31], labor_day: [9, 1, 1, 7], columbus_day: [10, 1, 8, 14],
    thanksgiving_day: [11, 4, 22, 28],
  };
  const FIXED = { new_years_day: '01-01', juneteenth: '06-19', independence_day: '07-04', veterans_day: '11-11', christmas_day: '12-25' };
  let checked = 0;
  for (let year = cal.BANK_CALENDAR_FIRST_YEAR; year <= cal.BANK_CALENDAR_LAST_YEAR; year++) {
    const holidays = bankHolidaysForYear(year);
    assert.equal(holidays.length, year >= 2021 ? 11 : 10, `${year}: eleven holidays once Juneteenth exists`);
    assert.ok(Object.isFrozen(holidays) && holidays.every(Object.isFrozen), `${year}: the calendar cannot be edited by a reader`);
    for (const h of holidays) {
      const dow = weekday(h.date);
      if (FIXED[h.key]) assert.equal(h.date, `${year}-${FIXED[h.key]}`, `${year} ${h.key}`);
      if (RANGES[h.key]) {
        const [month, wd, lo, hi] = RANGES[h.key];
        const [y, m, d] = h.date.split('-').map(Number);
        assert.ok(y === year && m === month && dow === wd && d >= lo && d <= hi, `${year} ${h.key} is ${h.date}`);
      }
      if (dow === 6) assert.equal(h.closedOn, null, `${h.date}: a Saturday holiday closes no bank day`);
      else if (dow === 0) assert.equal(h.closedOn, addCalendarDays(h.date, 1), `${h.date}: a Sunday holiday closes the Monday after`);
      else assert.equal(h.closedOn, h.date, `${h.date}: a weekday holiday closes that day`);
      if (h.closedOn) {
        assert.ok(weekday(h.closedOn) >= 1 && weekday(h.closedOn) <= 5, `${h.closedOn}: a closure is a weekday`);
        assert.equal(h.closedOn.slice(0, 4), String(year), `${h.closedOn}: a closure stays in its holiday's year`);
        assert.equal(bankHolidayOn(h.closedOn), h, `${h.closedOn}: names its holiday`);
      }
      checked++;
    }
  }
  assert.throws(() => bankHolidaysForYear(1999), RangeError);
  assert.throws(() => bankHolidaysForYear(2200), RangeError);
  assert.throws(() => bankHolidaysForYear(2026.5), RangeError);
  console.log(`PASS the Saturday, Sunday and nth-weekday rules hold for every year ${cal.BANK_CALENDAR_FIRST_YEAR}-${cal.BANK_CALENDAR_LAST_YEAR} (${checked} holidays)`);
}

// ── 3. Business days: weekends and closures, nothing else ────────────────────
{
  assert.equal(isBankBusinessDay('2026-12-24'), true, 'Christmas Eve is a bank day');
  assert.equal(isBankBusinessDay('2026-12-25'), false);
  assert.equal(isBankBusinessDay('2026-12-26'), false, 'Saturday');
  assert.equal(isWeekend('2026-12-27'), true);
  assert.equal(nextBankBusinessDay('2026-12-24'), '2026-12-28', 'Thu Dec 24 -> Mon Dec 28');
  assert.equal(nextBankBusinessDay('2026-12-31'), '2027-01-04', 'Thu Dec 31 -> Mon Jan 4');
  assert.equal(nextBankBusinessDay('2027-07-02'), '2027-07-06', 'Fri Jul 2, 2027 -> Tue Jul 6 (Jul 5 observed)');
  assert.equal(addBankBusinessDays('2026-12-24', 0), '2026-12-24', 'zero business days is the day itself');
  assert.equal(addBankBusinessDays('2026-12-24', 2), '2026-12-29');
  assert.equal(addBankBusinessDays('2026-12-30', 2), '2027-01-04');
  assert.equal(addBankBusinessDays('2026-11-25', 1), '2026-11-27', 'Thanksgiving is passed over');
  assert.equal(addBankBusinessDays('2026-01-16', 1), '2026-01-20', 'MLK Day is passed over');
  // A Date is read as its UTC day; anything ambiguous is refused, never guessed.
  assert.equal(isBankHoliday(new Date('2026-12-25T23:59:59Z')), true);
  assert.equal(isoDay(new Date('2026-12-25T05:00:00-06:00')), '2026-12-25');
  assert.equal(isoDay(new Date('2026-12-24T20:00:00-06:00')), '2026-12-25', 'UTC, the day Stripe dates payouts by');
  for (const bad of ['2026-12-25T00:00:00Z', '2026-02-30', '12/25/2026', '', null, undefined, 20261225, new Date('nope')]) {
    assert.throws(() => isBankHoliday(bad), `refuses ${String(bad)}`);
  }
  assert.throws(() => addBankBusinessDays('2026-12-24', -1), RangeError);
  assert.throws(() => addBankBusinessDays('2026-12-24', 1.5), RangeError);
  // Pure: the calendar never reads the clock.
  const src = read('api/_bank-holidays.js');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /Date\.now\(|new Date\(\)/, 'no clock inside the calendar');
  assert.doesNotMatch(code, /'20\d\d-\d\d-\d\d'/, 'computed from rules, never a hand-kept list of dates');
  console.log('PASS business days skip weekends and Fed closures; bad input is refused; no clock is read');
}

// ── 4. The payout date an Easer is told ─────────────────────────────────────
{
  const day = (iso, n) => expectedPayoutArrival(new Date(`${iso}T00:00:00Z`), n).toISOString().slice(0, 10);
  assert.equal(day('2026-12-24', 2), '2026-12-29', 'Thu Dec 24 + 2: Christmas and the weekend pass, Tue Dec 29');
  assert.equal(formatPayoutArrival(expectedPayoutArrival(new Date('2026-12-24T00:00:00Z'), 2)), 'Tuesday, December 29');
  assert.equal(day('2026-12-30', 2), '2027-01-04', "Wed Dec 30 + 2: Thu Dec 31, then New Year's Day and the weekend pass, Mon Jan 4");
  assert.equal(day('2026-12-23', 2), '2026-12-28', 'Wed Dec 23 + 2 was Fri Dec 25 before the fix; it is Mon Dec 28');
  assert.equal(day('2026-12-31', 1), '2027-01-04', 'Thu Dec 31 + 1 was Fri Jan 1 before the fix');
  assert.equal(day('2026-12-22', 3), '2026-12-28');
  assert.equal(day('2026-07-02', 1), '2026-07-03', 'Jul 4, 2026 is a Saturday: Fri Jul 3 is a bank day');
  assert.equal(day('2027-12-23', 1), '2027-12-24', 'Christmas 2027 is a Saturday: Fri Dec 24 is a bank day');
  assert.equal(day('2026-09-04', 1), '2026-09-08', 'Labor Day is passed over');
  // The time of day is kept: Stripe's available_on is midnight UTC, and the
  // stored estimate stays on the same clock.
  assert.equal(expectedPayoutArrival(new Date('2026-12-24T18:30:00Z'), 2).toISOString(), '2026-12-29T18:30:00.000Z');
  // The null contract is unchanged.
  assert.equal(expectedPayoutArrival(new Date('2026-12-24T00:00:00Z'), null), null);
  assert.equal(expectedPayoutArrival(new Date('2026-12-24T00:00:00Z'), 0), null);
  assert.equal(expectedPayoutArrival('not-a-date', 2), null);
  assert.equal(expectedPayoutArrival(new Date('2199-12-31T00:00:00Z'), 2), null, 'past the calendar: no date rather than a guess');

  // Ordinary weeks are unchanged. Against the old weekend-only count, every
  // start day of 2026 and 2027 at two times of day, delays 1 to 5: the answer
  // is identical unless a closure falls inside the old window, and then it is
  // later by exactly the business days that closure took away.
  const weekendOnly = (from, n) => {
    const d = new Date(from.getTime());
    for (let left = n; left > 0;) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left--; }
    return d;
  };
  let same = 0;
  let moved = 0;
  for (let iso = '2026-01-01'; iso <= '2027-12-31'; iso = addCalendarDays(iso, 1)) {
    for (const time of ['T00:00:00.000Z', 'T15:45:00.000Z']) {
      const from = new Date(iso + time);
      for (let n = 1; n <= 5; n++) {
        const now = expectedPayoutArrival(from, n);
        const old = weekendOnly(from, n);
        const oldDay = isoDay(old);
        let closures = 0;
        for (let d = addCalendarDays(iso, 1); d <= oldDay; d = addCalendarDays(d, 1)) if (isBankHoliday(d)) closures++;
        assert.equal(now.toISOString().slice(10), time, `${iso}${time} +${n}: time of day kept`);
        if (closures === 0) { assert.equal(now.getTime(), old.getTime(), `${iso} +${n}: an ordinary week is unchanged`); same++; continue; }
        moved++;
        assert.ok(now > old, `${iso} +${n}: a closure in the window moves the day later`);
        assert.equal(isBankBusinessDay(isoDay(now)), true, `${iso} +${n}: lands on a bank day`);
        let business = 0;
        for (let d = addCalendarDays(iso, 1); d <= isoDay(now); d = addCalendarDays(d, 1)) if (isBankBusinessDay(d)) business++;
        assert.equal(business, n, `${iso} +${n}: exactly ${n} bank days counted`);
      }
    }
  }
  assert.ok(same > 6000 && moved > 300, `sanity: ${same} unchanged, ${moved} moved by a closure`);

  // The email the cron sends reads the same value it stores.
  const plain = h => String(h).replace(/<[^>]*>/g, '');
  const email = buildPayoutEmail({
    firstName: 'Marcus', ref: 'AAE-HOLIDAY', service: 'Furniture Assembly', date: '', payoutDisplay: '$80.00',
    notes: '', method: 'stripe', viaStripeConnect: true, delayDays: 2,
    arrivalAt: expectedPayoutArrival(new Date('2026-12-24T00:00:00Z'), 2),
  });
  assert.match(plain(email), /Expected in your bank account by Tuesday, December 29\./);
  assert.doesNotMatch(plain(email), /December 25/);

  // One calendar: payout.js reads it, and the weekend-only loop is gone.
  const payoutSrc = read('api/booking/payout.js');
  assert.match(payoutSrc, /import \{ addBankBusinessDays, isoDay \} from '\.\.\/_bank-holidays\.js';/);
  assert.match(payoutSrc, /addBankBusinessDays\(startDay, Math\.round\(days\)\)/);
  assert.doesNotMatch(payoutSrc, /day !== 0 && day !== 6/, 'no second, weekend-only count');
  console.log(`PASS the payout date skips Fed holidays (Dec 24 + 2 = Dec 29, Dec 30 + 2 = Jan 4); ${same} ordinary cases unchanged, ${moved} moved`);
}

// ── 5. The holiday notice reads the same calendar ────────────────────────────
{
  assert.deepEqual(JSON.parse(JSON.stringify(HOLIDAY_2026_CLOSURES)), [
    { name: 'Christmas Day', date: '2026-12-25', windowEnd: '2026-12-27', nextBusinessDay: '2026-12-28' },
    { name: "New Year's Day", date: '2027-01-01', windowEnd: '2027-01-03', nextBusinessDay: '2027-01-04' },
  ], 'the notice keeps its exact dates');
  assert.ok(Object.isFrozen(HOLIDAY_2026_CLOSURES) && HOLIDAY_2026_CLOSURES.every(Object.isFrozen));
  for (const [i, [year, key]] of [[2026, 'christmas_day'], [2027, 'new_years_day']].entries()) {
    const h = bankHolidaysForYear(year).find(x => x.key === key);
    const c = HOLIDAY_2026_CLOSURES[i];
    assert.equal(c.name, h.name);
    assert.equal(c.date, h.closedOn, `${c.name}: the closure is the calendar's`);
    assert.equal(c.nextBusinessDay, nextBankBusinessDay(c.date), `${c.name}: the next bank day is the calendar's`);
    assert.equal(c.windowEnd, addCalendarDays(c.nextBusinessDay, -1), `${c.name}: the window runs to the day before`);
    // "Payouts due <date> to <windowEnd> arrive <nextBusinessDay>": for every
    // day in the window, the first bank day on or after it is that Monday.
    for (let d = c.date; d <= c.windowEnd; d = addCalendarDays(d, 1)) {
      assert.equal(nextBankBusinessDay(addCalendarDays(d, -1)), c.nextBusinessDay, `${c.name}: a payout due ${d} arrives ${c.nextBusinessDay}`);
    }
    assert.equal(addBankBusinessDays(addCalendarDays(c.date, -1), 1), c.nextBusinessDay, `${c.name}: a 1-day payout from the day before lands ${c.nextBusinessDay}`);
  }
  const notices = read('api/_easer-notices.js');
  assert.match(notices, /import \{ addCalendarDays, bankHolidaysForYear, nextBankBusinessDay \} from '\.\/_bank-holidays\.js';/);
  assert.doesNotMatch(notices, /nextBusinessDay: '|windowEnd: '/, 'no hand-kept closure dates beside the calendar');
  // No other file in api/ keeps its own holiday list.
  const { readdirSync } = await import('node:fs');
  const walk = (dir, acc = []) => {
    for (const e of readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      if (e.isDirectory()) walk(`${dir}${e.name}/`, acc);
      else if (e.name.endsWith('.js')) acc.push(`${dir}${e.name}`);
    }
    return acc;
  };
  const lists = walk('api/').filter(f => f !== 'api/_bank-holidays.js')
    .filter(f => /['"](Christmas Day|New Year's Day|Thanksgiving Day|Juneteenth[^'"]*|Labor Day|Memorial Day)['"]/.test(read(f)));
  assert.deepEqual(lists, [], 'bank holidays have one owner, api/_bank-holidays.js');
  console.log('PASS HOLIDAY_2026_CLOSURES is derived from the calendar, with the same values');
}

// ── 6. The date reaches the Easer: select -> finance row -> earnings -> screen ─
{
  // A fake database that returns ONLY the columns a select names, so a select
  // that drops expected_bank_arrival_at drops the date, as PostgREST would.
  const project = (row, cols) => (cols.includes('*') ? { ...row } : Object.fromEntries(cols.filter(c => c in row).map(c => [c, row[c]])));
  const mockSb = tables => ({
    from(name) {
      const filters = [];
      let cols = ['*'];
      const q = {
        select(text = '*') { cols = String(text).split(',').map(c => c.trim()).filter(Boolean); return q; },
        order: () => q, limit: () => q, range: () => q, not: () => q, is: () => q, gte: () => q, lte: () => q, or: () => q,
        in(col, vals) { filters.push(row => vals.includes(row[col])); return q; },
        eq(col, val) { filters.push(row => row[col] === val); return q; },
        then(resolve) {
          const rows = (tables[name] || []).filter(row => filters.every(f => f(row)));
          resolve({ data: name === 'bookings' ? rows.map(r => project(r, cols)) : rows, error: null });
        },
      };
      return q;
    },
  });
  assert.deepEqual(project({ a: 1, b: 2 }, ['a']), { a: 1 }, 'sanity: the fake database honours the select');

  const EID = 'easer-arrival';
  const base = over => ({
    ref: over.id, assembler_id: EID, assembler_name: 'Marcus', assembler_tier: 'starter', source: 'online',
    status: 'completed', payment_status: 'captured', total_price: 11000, amount_charged: 11000, tax_amount: 838,
    stripe_fee: 349, assembler_due: 7113, payout_amount: null, paid_out_at: null, completed_at: '2026-12-22T18:00:00.000Z',
    date: '2026-12-22', payout_review_status: 'not_required', payout_mode_snapshot: 'stripe_connect', payout_status: 'pending',
    customer_name: 'Must not leak', customer_email: 'must-not-leak@example.com', ...over,
  });
  const transferredRow = base({
    id: 'T', payout_status: 'transferred', payout_amount: 7113, stripe_transfer_id: 'tr_arrival',
    stripe_transfer_status: 'succeeded', stripe_bank_payout_status: 'pending',
    expected_bank_arrival_at: '2026-12-29T00:00:00+00:00',
  });
  const pendingRow = base({ id: 'P', expected_bank_arrival_at: '2026-12-29T00:00:00+00:00' });
  // Stripe's own date for a bank payout it created (payout.created writes the
  // payout id and arrival_date together). An instant payout can land on a holiday.
  const stripeDatedRow = base({
    id: 'S', payout_status: 'transferred', payout_amount: 7113, stripe_transfer_id: 'tr_stripe_dated',
    stripe_transfer_status: 'succeeded', stripe_bank_payout_status: 'pending', stripe_bank_payout_id: 'po_instant',
    expected_bank_arrival_at: '2026-12-25T00:00:00+00:00',
  });
  const sb = mockSb({ bookings: [transferredRow, pendingRow, stripeDatedRow], payout_ledger: [] });
  const finance = await loadLedgerFirstFinanceRows(sb, { assemblerId: EID });
  const byRef = new Map(finance.rows.map(r => [r.ref, r]));
  assert.equal(byRef.get('T').payoutDisposition, 'transferred', 'sanity: the Connect transfer is processing');
  assert.equal(byRef.get('T').expectedBankArrivalAt, '2026-12-29T00:00:00+00:00', 'the finance row carries the column the select fetched');
  assert.equal(byRef.get('S').stripeBankPayoutId, 'po_instant', 'the finance row carries the Stripe payout id the select fetched');
  assert.equal(byRef.get('T').stripeBankPayoutId, null, 'no Stripe payout yet: the stored date is our estimate');

  const now = new Date('2026-12-24T18:00:00Z');
  const dto = toEaserEarningDto(byRef.get('T'), { now });
  assert.equal(dto.payout.disposition, 'transferred');
  assert.equal(dto.expected_bank_arrival_at, '2026-12-29T00:00:00+00:00', 'the Easer earnings answer carries the day');
  assert.equal(toEaserEarningDto(byRef.get('P'), { now }).expected_bank_arrival_at, null, 'not yet sent: no day');
  const serialized = JSON.stringify(dto);
  for (const leak of ['Must not leak', 'must-not-leak', 'amount_charged', 'tax', 'stripe_fee', 'platform']) {
    assert.ok(!serialized.includes(leak), `Rule 3: the Easer DTO does not carry ${leak}`);
  }

  // Only a payout still processing, and only while the day is ahead (Central time).
  const row = byRef.get('T');
  const at = (when, over = {}) => toEaserEarningDto({ ...row, ...over }, { now: new Date(when) }).expected_bank_arrival_at;
  assert.equal(at('2026-12-29T23:30:00Z'), row.expectedBankArrivalAt, 'on the day itself it still shows');
  assert.equal(at('2026-12-30T04:00:00Z'), row.expectedBankArrivalAt, '10 PM Central on Dec 29 is still Dec 29');
  assert.equal(at('2026-12-30T07:00:00Z'), null, 'once the day has passed it is no longer a true "expect it by"');
  assert.equal(at('2026-12-24T18:00:00Z', { expectedBankArrivalAt: 'garbage' }), null);
  assert.equal(at('2026-12-24T18:00:00Z', { expectedBankArrivalAt: null }), null);
  assert.equal(at('2026-12-24T18:00:00Z', { paidOut: true, payoutStatus: 'paid', payoutDisposition: 'paid' }), null, 'paid: the paid date shows instead');
  assert.equal(at('2026-12-24T18:00:00Z', { stripeBankPayoutStatus: 'paid', stripeBankPayoutPaidAt: '2026-12-29T00:00:00Z' }), null, 'Stripe says paid: no "expect it by"');
  assert.equal(at('2026-12-24T18:00:00Z', { payoutDisposition: 'on_hold', payoutHoldCodes: ['payout_state_reconciliation'] }), null);

  // Stripe reported the bank payout failed. payout.failed sets only
  // stripe_bank_payout_status, so the payout is still the processing case,
  // but no day is coming until Stripe pays it again.
  const failedNow = new Date('2026-12-28T18:00:00Z');
  const failedDto = toEaserEarningDto({ ...row, stripeBankPayoutStatus: 'failed' }, { now: failedNow });
  assert.equal(failedDto.payout.disposition, 'transferred', 'sanity: a failed bank payout is still disposition transferred');
  assert.equal(failedDto.expected_bank_arrival_at, null, 'a failed bank payout shows no "expect it by"');
  assert.equal(at('2026-12-28T18:00:00Z', { stripeBankPayoutStatus: 'FAILED' }), null);
  assert.equal(at('2026-12-28T18:00:00Z', { stripeBankPayoutStatus: 'pending' }), row.expectedBankArrivalAt, 'sanity: pending still shows');

  // Our estimate stored before it skipped holidays (weekends only): Wed Dec 23
  // + 2 and Thu Dec 24 + 1 were stored as Fri Dec 25, Wed Dec 30 + 2 and
  // Thu Dec 31 + 1 as Fri Jan 1. Each reads as the next bank day.
  assert.equal(at('2026-12-23T18:00:00Z', { expectedBankArrivalAt: '2026-12-25T18:30:00.000Z' }), '2026-12-28T18:30:00.000Z', 'a stored Dec 25 estimate reads Mon Dec 28');
  assert.equal(at('2026-12-30T18:00:00Z', { expectedBankArrivalAt: '2027-01-01T18:30:00.000Z' }), '2027-01-04T18:30:00.000Z', 'a stored Jan 1 estimate reads Mon Jan 4');
  assert.equal(at('2026-12-27T18:00:00Z', { expectedBankArrivalAt: '2026-12-25T18:30:00.000Z' }), '2026-12-28T18:30:00.000Z', 'the bank day, not the stored day, decides whether it has passed');
  assert.equal(at('2026-12-29T18:00:00Z', { expectedBankArrivalAt: '2026-12-25T18:30:00.000Z' }), null, 'and once that bank day has passed, no line');
  assert.equal(at('2026-12-23T18:00:00Z', { expectedBankArrivalAt: '2026-12-26T00:00:00+00:00' }), '2026-12-28T00:00:00.000Z', 'a weekend estimate reads the next bank day too');
  assert.equal(at('2026-12-23T18:00:00Z', { expectedBankArrivalAt: '2200-01-01T00:00:00.000Z' }), null, 'past the calendar: no date rather than a guess');
  // Stripe's date stays exactly as Stripe wrote it.
  assert.equal(toEaserEarningDto(byRef.get('S'), { now: new Date('2026-12-23T18:00:00Z') }).expected_bank_arrival_at, '2026-12-25T00:00:00+00:00', "Stripe's arrival_date is never moved");
  assert.equal(at('2026-12-23T18:00:00Z', { expectedBankArrivalAt: '2026-12-25T18:30:00.000Z', stripeBankPayoutId: 'po_x' }), '2026-12-25T18:30:00.000Z');

  // The select itself: every column the loader reads off a booking is fetched.
  const ledgerSrc = read('api/owner/_finance-ledger.js');
  const body = name => {
    const m = new RegExp(`(?:^|\\n)(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(ledgerSrc);
    assert.ok(m, `${name} exists`);
    let i = m.index + m[0].length;
    for (let depth = 1; depth > 0; i++) depth += ledgerSrc[i] === '(' ? 1 : ledgerSrc[i] === ')' ? -1 : 0;
    const open = ledgerSrc.indexOf('{', i);
    for (let j = open, depth = 0; j < ledgerSrc.length; j++) {
      if (ledgerSrc[j] === '{') depth++;
      else if (ledgerSrc[j] === '}' && --depth === 0) return ledgerSrc.slice(open, j + 1);
    }
    throw new Error(`unbalanced ${name}`);
  };
  const loader = body('loadLedgerFirstFinanceRows');
  const select = /\.from\('bookings'\)\s*\.select\('([^']*)'\)/.exec(loader);
  assert.ok(select, 'the loader selects bookings with a literal column list');
  const selected = new Set(select[1].split(',').map(c => c.trim()));
  const readOff = (text, v) => [...text.matchAll(new RegExp(`\\b${v}\\??\\.([a-z][a-z0-9_]*)\\b`, 'g'))].map(m => m[1]);
  const needed = new Set([
    ...readOff(loader, 'b'),
    ...readOff(body('deriveManualPayoutReadiness'), 'booking'),
    ...readOff(body('hasVerifiedOfflineOwnerPayment'), 'booking'),
  ]);
  assert.ok(needed.has('expected_bank_arrival_at'), 'the finance row reads expected_bank_arrival_at off the booking');
  assert.ok(needed.size > 40, `sanity: ${needed.size} booking columns read`);
  const missing = [...needed].filter(c => !selected.has(c));
  assert.deepEqual(missing, [], `the finance select omits columns its rows read: ${missing.join(', ')}`);
  assert.match(ledgerSrc, /expectedBankArrivalAt: b\.expected_bank_arrival_at \|\| null,/);

  // The endpoint hands each row its own options, never Array#map's index.
  const endpoint = read('api/assembler/earnings.js');
  assert.match(endpoint, /\.map\(row => toEaserEarningDto\(row, \{ now \}\)\)/);

  // The screen: run the Payouts page's own arrival code on the DTO.
  const page = read('assembler/payouts.html');
  const startAt = page.indexOf("var arrivalNote = '';");
  const endAt = page.indexOf("return '<div class=\"earn-tx-row\">'", startAt);
  assert.ok(startAt > 0 && endAt > startAt, 'the Payouts page still builds the arrival line');
  const snippet = page.slice(startAt, endAt);
  assert.match(snippet, /isTransferred && b\.expected_bank_arrival_at/, 'the page reads the DTO key');
  const escape = s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
  const render = new Function('b', 'isTransferred', 'esc', `${snippet}; return arrivalNote;`);
  const text = html => html.replace(/<[^>]*>/g, '');
  assert.equal(text(render(dto, true, escape)), 'Expect it by Tuesday, December 29', 'the Easer sees the holiday-correct day');
  assert.equal(render({ ...dto, expected_bank_arrival_at: null }, true, escape), '', 'no day, no line');
  const movedDto = toEaserEarningDto({ ...row, expectedBankArrivalAt: '2026-12-25T18:30:00.000Z' }, { now: new Date('2026-12-23T18:00:00Z') });
  assert.equal(text(render(movedDto, true, escape)), 'Expect it by Monday, December 28', 'a stored Christmas estimate is never shown as Christmas');
  assert.equal(render(failedDto, true, escape), '', 'a failed bank payout shows no day');

  // The iPhone app decodes the same key and shows it only while processing.
  const models = read('mobile/ios/App/App/EaserModels.swift');
  const rowView = read('mobile/ios/App/App/EaserAccountViews.swift');
  assert.match(models, /expectedBankArrivalAt = c\.string\("expected_bank_arrival_at"\)/);
  assert.match(rowView, /guard earning\.disposition == "transferred",\s*!Format\.dayHasPassed\(earning\.expectedBankArrivalAt\) else \{ return nil \}\s*return Format\.day\(earning\.expectedBankArrivalAt\)/,
    'the app hides a saved day that has passed (earnings restored from the last launch, or kept when a refresh fails)');
  // The app's "passed" is the server's: before today in Central time, compared as a day.
  const foundation = read('mobile/ios/Shared/AppFoundation.swift');
  assert.match(foundation, /private static let dayIn: DateFormatter = \{[^}]*TimeZone\(identifier: "America\/Chicago"\)[^}]*"yyyy-MM-dd"/);
  assert.match(foundation, /static func dayHasPassed\(_ raw: String\?, now: Date = Date\(\)\) -> Bool \{\s*guard let raw, dayIn\.date\(from: String\(raw\.prefix\(10\)\)\) != nil else \{ return false \}\s*return String\(raw\.prefix\(10\)\) < dayIn\.string\(from: now\)/);
  assert.match(rowView, /Text\("Expect it by \\\(arrival\)"\)/);
  console.log('PASS expected_bank_arrival_at goes select -> finance row -> earnings DTO -> "Expect it by Tuesday, December 29"');
}

console.log('\nBank holidays and payout arrival dates: PASS');

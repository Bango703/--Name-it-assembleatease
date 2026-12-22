/**
 * US bank days: the Federal Reserve holiday calendar, computed from its rules.
 *
 * One owner for "is this a day a bank payout can land?" Every payout date we
 * tell an Easer (api/booking/payout.js expectedPayoutArrival) and every
 * holiday we name in a notice (api/_easer-notices.js HOLIDAY_2026_CLOSURES)
 * reads it from here, so the two can never disagree about a holiday.
 *
 * Why the Federal Reserve calendar. Stripe: "Payouts scheduled on weekends or
 * holidays arrive on the next business day", and business days "exclude public
 * holidays" (docs.stripe.com/payouts). Its payout docs say "bank holidays"
 * without naming a calendar. US standard payouts move over ACH, which does not
 * settle on a Federal Reserve holiday, so the Fed calendar is the model. That
 * is an inference, not something Stripe states, which is why a date built on
 * it is always shown as an estimate and Stripe's own payout.arrival_date
 * (api/assembler/stripe-webhook.js, payout.created) replaces it.
 *
 * The rules, from federalreserve.gov/aboutthefed/k8.htm (K.8, read 2026-12-22):
 *   - eleven holidays, each a fixed date or an nth weekday of a month (below);
 *   - a holiday on a Sunday closes the Reserve Banks the following Monday;
 *   - a holiday on a Saturday closes no Reserve Bank day: the Banks are open
 *     the Friday before, and only the Board of Governors closes. So Jul 4, 2026
 *     and Dec 25, 2027 close no bank day, and Fri Dec 31, 2027 (New Year's Day
 *     2028 is a Saturday) is a business day.
 *
 * Computed, never listed by hand: a list runs out at the end of a year and
 * nobody notices until a payout date is wrong. scripts/test-bank-holidays.mjs
 * holds the computed calendar to the Fed's published 2026 and 2027 table.
 *
 * Dates are ISO calendar days ('YYYY-MM-DD') in UTC, the way Stripe dates
 * payouts ("All payments and payouts are processed according to UTC time").
 * A Date is read as its UTC calendar day. Nothing here reads the clock.
 */

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The years these rules are kept for. Juneteenth was added in 2021. */
export const BANK_CALENDAR_FIRST_YEAR = 2000;
export const BANK_CALENDAR_LAST_YEAR = 2199;

// weekday is Date#getUTCDay (0 Sunday, 1 Monday, 4 Thursday); nth -1 is the last.
// Names are the Federal Reserve's. When Congress adds a holiday, add its rule here.
const FED_HOLIDAY_RULES = Object.freeze([
  { key: 'new_years_day', name: "New Year's Day", month: 1, day: 1 },
  { key: 'martin_luther_king_jr_day', name: 'Birthday of Martin Luther King, Jr.', month: 1, weekday: 1, nth: 3 },
  { key: 'washingtons_birthday', name: "Washington's Birthday", month: 2, weekday: 1, nth: 3 },
  { key: 'memorial_day', name: 'Memorial Day', month: 5, weekday: 1, nth: -1 },
  { key: 'juneteenth', name: 'Juneteenth National Independence Day', month: 6, day: 19, firstYear: 2021 },
  { key: 'independence_day', name: 'Independence Day', month: 7, day: 4 },
  { key: 'labor_day', name: 'Labor Day', month: 9, weekday: 1, nth: 1 },
  { key: 'columbus_day', name: 'Columbus Day', month: 10, weekday: 1, nth: 2 },
  { key: 'veterans_day', name: 'Veterans Day', month: 11, day: 11 },
  { key: 'thanksgiving_day', name: 'Thanksgiving Day', month: 11, weekday: 4, nth: 4 },
  { key: 'christmas_day', name: 'Christmas Day', month: 12, day: 25 },
]);

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

function isoFromParts(year, month, day) {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

function checkYear(year) {
  if (!Number.isInteger(year) || year < BANK_CALENDAR_FIRST_YEAR || year > BANK_CALENDAR_LAST_YEAR) {
    throw new RangeError(`The bank calendar covers ${BANK_CALENDAR_FIRST_YEAR} to ${BANK_CALENDAR_LAST_YEAR}; got ${year}.`);
  }
  return year;
}

/**
 * The ISO calendar day of a value: a 'YYYY-MM-DD' string as written, or a Date
 * as its UTC day. Anything else (a timestamp string, an impossible date such
 * as 2026-02-30, an invalid Date) is refused, never guessed at.
 */
export function isoDay(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError('An invalid Date has no calendar day.');
    const year = value.getUTCFullYear();
    if (year < 1 || year > 9999) throw new RangeError(`Year ${year} is outside the calendar.`);
    return isoFromParts(year, value.getUTCMonth() + 1, value.getUTCDate());
  }
  if (typeof value === 'string') {
    const match = ISO_DAY.exec(value);
    if (match) {
      const [year, month, day] = match.slice(1).map(Number);
      const probe = new Date(Date.UTC(year, month - 1, day));
      if (probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day) {
        return value;
      }
    }
  }
  throw new TypeError(`Expected a 'YYYY-MM-DD' day or a Date, got ${JSON.stringify(value)}.`);
}

function utcDate(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/** The ISO day `count` calendar days after (or, negative, before) a day. */
export function addCalendarDays(value, count) {
  if (!Number.isInteger(count)) throw new RangeError(`A whole number of days is required, got ${count}.`);
  const d = utcDate(isoDay(value));
  d.setUTCDate(d.getUTCDate() + count);
  return isoDay(d);
}

function weekdayOf(iso) {
  return utcDate(iso).getUTCDay();
}

export function isWeekend(value) {
  const weekday = weekdayOf(isoDay(value));
  return weekday === 0 || weekday === 6;
}

function nthWeekdayOfMonth(year, month, weekday, nth) {
  if (nth > 0) {
    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return isoFromParts(year, month, 1 + ((weekday - firstWeekday + 7) % 7) + (nth - 1) * 7);
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastWeekday = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return isoFromParts(year, month, lastDay - ((lastWeekday - weekday + 7) % 7));
}

// The Reserve Bank closure for a holiday, or null when it falls on a Saturday.
function reserveBankClosure(date) {
  const weekday = weekdayOf(date);
  if (weekday === 6) return null;                        // Saturday: the Banks stay open the Friday before
  if (weekday === 0) return addCalendarDays(date, 1);    // Sunday: closed the following Monday
  return date;
}

const yearCache = new Map();

/**
 * The Federal Reserve holidays of a year, in date order:
 *   { key, name, date, closedOn }
 * `date` is the holiday as the Fed's table lists it. `closedOn` is the weekday
 * the Reserve Banks are closed for it (the date itself, or the Monday after a
 * Sunday), or null when it falls on a Saturday and closes no bank day.
 */
export function bankHolidaysForYear(year) {
  checkYear(year);
  if (!yearCache.has(year)) {
    const holidays = FED_HOLIDAY_RULES
      .filter(rule => !rule.firstYear || year >= rule.firstYear)
      .map(rule => {
        const date = rule.nth
          ? nthWeekdayOfMonth(year, rule.month, rule.weekday, rule.nth)
          : isoFromParts(year, rule.month, rule.day);
        return Object.freeze({ key: rule.key, name: rule.name, date, closedOn: reserveBankClosure(date) });
      })
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    yearCache.set(year, Object.freeze(holidays));
  }
  return yearCache.get(year);
}

/** The holiday a bank closure is for, or null when banks are open that day for every holiday. */
export function bankHolidayOn(value) {
  const iso = isoDay(value);
  // A closure is always in its holiday's own year: a Sunday moves to the
  // Monday after (Dec 25 to Dec 26, Jan 1 to Jan 2) and a Saturday closes nothing.
  return bankHolidaysForYear(Number(iso.slice(0, 4))).find(h => h.closedOn === iso) || null;
}

/** True when the Reserve Banks are closed that weekday for a holiday. */
export function isBankHoliday(value) {
  return bankHolidayOn(value) !== null;
}

/** Monday to Friday, and not a Federal Reserve holiday closure. */
export function isBankBusinessDay(value) {
  return !isWeekend(value) && !isBankHoliday(value);
}

/** The first bank business day strictly after a day. */
export function nextBankBusinessDay(value) {
  let day = addCalendarDays(value, 1);
  while (!isBankBusinessDay(day)) day = addCalendarDays(day, 1);
  return day;
}

/**
 * The day `count` bank business days after a day: each step moves to the next
 * business day, so weekends and holidays are passed over and never counted.
 * A count of 0 is the day itself.
 */
export function addBankBusinessDays(value, count) {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`A whole, non-negative number of business days is required, got ${count}.`);
  }
  let day = isoDay(value);
  for (let i = 0; i < count; i++) day = nextBankBusinessDay(day);
  return day;
}

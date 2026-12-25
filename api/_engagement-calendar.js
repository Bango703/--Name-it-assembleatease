/**
 * The engagement calendar: every date the engagement program sends on, computed
 * for any year (docs/engagement/seasonal-calendar.md, sections 1 and 4).
 *
 * Pure. No clock, no network, no database: callers pass the day and the owner's
 * overrides (engagement_calendar_overrides, migration 147). Bank closures are
 * read from the one bank calendar (api/_bank-holidays.js), never recomputed
 * here, so a payout date and a note date can never disagree about a holiday.
 *
 * Days are ISO calendar days ('YYYY-MM-DD'). "Today" for a customer is the
 * Central day (centralDay); every customer note date is a Central day.
 */
import {
  bankHolidaysForYear, isBankHoliday, isBankBusinessDay, nextBankBusinessDay, addBankBusinessDays,
  addCalendarDays, isoDay, isWeekend,
} from './_bank-holidays.js';

export const CENTRAL = 'America/Chicago';

export { isBankBusinessDay, isWeekend, addCalendarDays, isoDay };

/** The Central calendar day of an instant. */
export function centralDay(instant = new Date()) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) throw new TypeError('centralDay needs a valid instant.');
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: CENTRAL, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function utc(iso) {
  const [y, m, d] = isoDay(iso).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Whole calendar days from a to b (b later is positive). */
export function daysBetween(a, b) {
  return Math.round((utc(b) - utc(a)) / 86400000);
}

/** 0 Sunday ... 6 Saturday. */
export function weekdayOf(iso) {
  return new Date(utc(iso)).getUTCDay();
}

/** The nth weekday of a month (nth -1 is the last). */
export function nthWeekday(year, month, weekday, nth) {
  if (nth > 0) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return isoDay(new Date(Date.UTC(year, month - 1, 1 + ((weekday - first + 7) % 7) + (nth - 1) * 7)));
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastWeekday = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return isoDay(new Date(Date.UTC(year, month - 1, lastDay - ((lastWeekday - weekday + 7) % 7))));
}

/** The first bank business day strictly after a day. */
export const nextBusinessDay = nextBankBusinessDay;
/** The day n bank business days after a day. */
export const addBusinessDays = addBankBusinessDays;
/** The day itself when banks are open, else the next bank business day. */
export function onOrNextBusinessDay(iso) {
  return isBankBusinessDay(iso) ? isoDay(iso) : nextBankBusinessDay(iso);
}

// The calendar doc's keys for the Federal Reserve holidays.
const HOLIDAY_KEYS = Object.freeze({
  new_years_day: 'new_year',
  martin_luther_king_jr_day: 'mlk',
  washingtons_birthday: 'presidents',
  memorial_day: 'memorial',
  juneteenth: 'juneteenth',
  independence_day: 'independence',
  labor_day: 'labor',
  columbus_day: 'columbus',
  veterans_day: 'veterans',
  thanksgiving_day: 'thanksgiving',
  christmas_day: 'christmas',
});

/**
 * The days the Federal Reserve Banks are closed in a year:
 * [{ key, name, date (the weekday closed), holidayDate }]. A holiday on a
 * Saturday closes no day (the Banks are open the Friday before); a Sunday
 * holiday closes the Monday after.
 */
export function federalReserveClosures(year) {
  return bankHolidaysForYear(year)
    .filter(h => h.closedOn)
    .map(h => ({ key: HOLIDAY_KEYS[h.key] || h.key, name: h.name, date: h.closedOn, holidayDate: h.date }));
}

/**
 * Every dated event of a year, before overrides:
 *   [{ key, name, date, kind: 'holiday'|'event'|'tax', bankClosedOn?, overridable }]
 * Holidays carry the day the banks close for them (null on a Saturday).
 * est_tax_q4 falls in the next year: it belongs to the tax year that starts in
 * `year`. Seasonal windows are not events: the campaign registry owns them
 * (api/_campaign-registry.js, read through api/_campaigns.js), and this module
 * gives it the dates they hang from (campaignAnchor).
 */
export function seasonalEvents(year) {
  const holidays = bankHolidaysForYear(year).map(h => ({
    key: HOLIDAY_KEYS[h.key] || h.key, name: h.name, date: h.date, kind: 'holiday', bankClosedOn: h.closedOn, overridable: false,
  }));
  const thanksgiving = nthWeekday(year, 11, 4, 4);
  const events = [
    ...holidays,
    { key: 'black_friday', name: 'Black Friday', date: addCalendarDays(thanksgiving, 1), kind: 'event', overridable: false },
    { key: 'cyber_monday', name: 'Cyber Monday', date: addCalendarDays(thanksgiving, 4), kind: 'event', overridable: false },
    // The NFL sets the date; the second Sunday of February is the default the owner can move.
    { key: 'super_bowl', name: 'Super Bowl Sunday', date: nthWeekday(year, 2, 0, 2), kind: 'event', overridable: true },
    { key: 'nec_due', name: '1099-NEC to recipients', date: onOrNextBusinessDay(`${year}-01-31`), kind: 'tax', overridable: true },
    { key: 'est_tax_q1', name: 'Estimated tax, Q1', date: onOrNextBusinessDay(`${year}-04-15`), kind: 'tax', overridable: true },
    { key: 'est_tax_q2', name: 'Estimated tax, Q2', date: onOrNextBusinessDay(`${year}-06-15`), kind: 'tax', overridable: true },
    { key: 'est_tax_q3', name: 'Estimated tax, Q3', date: onOrNextBusinessDay(`${year}-09-15`), kind: 'tax', overridable: true },
    { key: 'est_tax_q4', name: 'Estimated tax, Q4', date: onOrNextBusinessDay(`${year + 1}-01-15`), kind: 'tax', overridable: true },
  ];
  return events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.key.localeCompare(b.key)));
}

/** The override for a key and year, from rows of engagement_calendar_overrides. */
export function overrideFor(overrides, key, year) {
  return (overrides || []).find(o => o && o.event_key === key && Number(o.year) === Number(year)) || null;
}

/**
 * One event of a year with the owner's override on top:
 * { key, year, name, date, computedDate, skipped, overridden, note } or null for
 * an unknown key. A skipped event keeps its computed date for display.
 */
export function resolveEvent(key, year, overrides = []) {
  const event = seasonalEvents(year).find(e => e.key === key);
  if (!event) return null;
  const o = event.overridable ? overrideFor(overrides, key, year) : null;
  const moved = o?.event_date ? isoDay(String(o.event_date).slice(0, 10)) : null;
  return {
    key, year, name: event.name, kind: event.kind,
    date: moved || event.date, computedDate: event.date,
    skipped: o?.skip === true, overridden: Boolean(moved), note: o?.note || null,
  };
}

/**
 * The dates a campaign window hangs from (docs/decisions/2026-12-25-seasonal-campaigns.md,
 * section 4.2): 'YYYY-MM-DD' of the anchor in `year`, or null for an unknown key.
 *   new_year      Jan 1
 *   super_bowl    the owner's date when moved, else the second Sunday of February
 *   thanksgiving  from the bank calendar (bankHolidaysForYear), never recomputed
 *   christmas     Dec 25
 */
export const CAMPAIGN_ANCHOR_KEYS = Object.freeze(['new_year', 'super_bowl', 'thanksgiving', 'christmas']);

export function campaignAnchor(key, year, overrides = []) {
  const y = Number(year);
  if (!Number.isInteger(y)) return null;
  if (key === 'new_year') return `${y}-01-01`;
  if (key === 'christmas') return `${y}-12-25`;
  if (key === 'super_bowl' || key === 'thanksgiving') return resolveEvent(key, y, overrides)?.date || null;
  return null;
}

/* ---------- customer seasonal notes (seasonal-calendar.md section 4) ---------- */

// The last Tuesday strictly before a day.
function tuesdayBefore(iso) {
  let day = addCalendarDays(iso, -1);
  while (weekdayOf(day) !== 2) day = addCalendarDays(day, -1);
  return day;
}

/**
 * When each customer note goes, as a rule of the year. A rule that lands on a
 * Federal Reserve closure moves to the next bank business day (only the first
 * Tuesday of January can: Jan 1 in 2030, 2036 and 2041).
 */
export const CUSTOMER_NOTE_RULES = Object.freeze([
  { key: 'new_year_setup', rule: 'First Tuesday of January', date: year => nthWeekday(year, 1, 2, 1) },
  { key: 'big_game', rule: 'Third Tuesday before the Super Bowl',
    date: (year, overrides) => addCalendarDays(tuesdayBefore(resolveEvent('super_bowl', year, overrides).date), -14) },
  { key: 'spring_outdoor', rule: 'First Tuesday of March', date: year => nthWeekday(year, 3, 2, 1) },
  { key: 'move_in_season', rule: 'First Tuesday of May', date: year => nthWeekday(year, 5, 2, 1) },
  { key: 'school_year', rule: 'Second Tuesday of July', date: year => nthWeekday(year, 7, 2, 2) },
  { key: 'smart_home_fall', rule: 'Tuesday after Labor Day', date: year => addCalendarDays(nthWeekday(year, 9, 1, 1), 1) },
  { key: 'holiday_hosting', rule: 'First Tuesday of November', date: year => nthWeekday(year, 11, 2, 1) },
  { key: 'gift_assembly', rule: 'First Tuesday of December', date: year => nthWeekday(year, 12, 2, 1) },
]);

export const CUSTOMER_NOTE_KEYS = Object.freeze(CUSTOMER_NOTE_RULES.map(r => r.key));

/** The calendar key a customer note's override is stored under. */
export const noteEventKey = noteKey => `note:${noteKey}`;

/**
 * One customer note of a year, with the owner's move or skip:
 * { noteKey, year, date, computedDate, rule, skipped, overridden, note }.
 */
export function customerNoteDate(noteKey, year, overrides = []) {
  const rule = CUSTOMER_NOTE_RULES.find(r => r.key === noteKey);
  if (!rule) return null;
  const raw = rule.date(year, overrides);
  const computedDate = isBankHoliday(raw) ? nextBankBusinessDay(raw) : raw;
  const o = overrideFor(overrides, noteEventKey(noteKey), year);
  const moved = o?.event_date ? isoDay(String(o.event_date).slice(0, 10)) : null;
  return {
    noteKey, year, rule: rule.rule,
    date: moved || computedDate, computedDate,
    skipped: o?.skip === true, overridden: Boolean(moved), note: o?.note || null,
  };
}

/**
 * Customer notes whose date falls from `fromDay` through `fromDay + days`
 * (inclusive), in date order. Skipped notes are listed, marked skipped.
 */
export function upcomingCustomerNotes(fromDay, days = 90, overrides = []) {
  const from = isoDay(fromDay);
  const to = addCalendarDays(from, days);
  const out = [];
  for (let year = Number(from.slice(0, 4)) - 1; year <= Number(to.slice(0, 4)); year++) {
    for (const key of CUSTOMER_NOTE_KEYS) {
      const note = customerNoteDate(key, year, overrides);
      if (note && note.date >= from && note.date <= to) out.push(note);
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.noteKey.localeCompare(b.noteKey)));
}

/** Overridable events (Super Bowl and the tax dates) in the same window. */
export function upcomingEvents(fromDay, days = 90, overrides = []) {
  const from = isoDay(fromDay);
  const to = addCalendarDays(from, days);
  const out = [];
  for (let year = Number(from.slice(0, 4)) - 1; year <= Number(to.slice(0, 4)); year++) {
    for (const event of seasonalEvents(year)) {
      if (!event.overridable) continue;
      const resolved = resolveEvent(event.key, year, overrides);
      if (resolved.date >= from && resolved.date <= to) out.push(resolved);
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * "Sunday, February 14" (with the year when asked). month: 'short' gives
 * "Sunday, Feb 14"; locale 'es' gives "domingo, 14 de febrero".
 */
export function formatLongDate(iso, { withYear = false, weekday = true, month = 'long', locale = 'en-US' } = {}) {
  const [y, m, d] = isoDay(iso).split('-').map(Number);
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC', ...(weekday ? { weekday: 'long' } : {}), month, day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** "Thu, Jan 21, 2027". */
export function formatShortDate(iso) {
  const [y, m, d] = isoDay(iso).split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

/** 'YYYY-MM' of a day (the calendar month a cap counts in). */
export const monthOf = iso => isoDay(iso).slice(0, 7);

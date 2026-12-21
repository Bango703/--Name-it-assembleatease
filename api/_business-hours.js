// The reply-deadline clock (Quote and Case Agent, design section 1).
//
// Owner, 2026-12-19: a contact-form request from Fischer sat unanswered for 46
// days while the contact page promised a reply "usually within one business
// day". Nothing measured that promise. This module is the one place that says
// when the support day opens and closes, and when a reply is due. The lead
// queue (api/_lead-queue.js) asks it; nothing else does its own hour math.
//
// SUPPORT_HOURS (env) sets the clock: "<days> <HH:MM>-<HH:MM> <IANA zone>",
// for example "Mon-Sat 08:00-18:00 America/Chicago" (the default) or
// "Mon,Tue,Thu 09:00-17:00 America/Chicago". A value that cannot be read falls
// back to the default and says so (valid: false), so a typo in an env var can
// never stop the alarms.
//
// Not handled: public holidays. A holiday counts as an open day.

export const DEFAULT_SUPPORT_HOURS = 'Mon-Sat 08:00-18:00 America/Chicago';

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MINUTE_MS = 60 * 1000;

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return Date.parse(value);
}
const DAY_MS = 24 * 60 * MINUTE_MS;

function parseDays(text) {
  const days = new Set();
  for (const part of String(text || '').toLowerCase().split(',')) {
    const range = part.trim().split('-').map(s => s.trim().slice(0, 3));
    if (range.length === 1) {
      const d = DAY_NAMES.indexOf(range[0]);
      if (d < 0) return null;
      days.add(d);
    } else if (range.length === 2) {
      const from = DAY_NAMES.indexOf(range[0]);
      const to = DAY_NAMES.indexOf(range[1]);
      if (from < 0 || to < 0) return null;
      for (let d = from; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === to) break;
      }
    } else {
      return null;
    }
  }
  return days.size ? days : null;
}

function parseClock(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

function validTimeZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function clockLabel(minutes) {
  const h24 = Math.floor(minutes / 60);
  const m = minutes % 60;
  const suffix = h24 >= 12 && h24 < 24 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${suffix}`;
}

function daysLabel(days) {
  const sorted = [...days].sort((a, b) => a - b);
  // Collapse a run like Mon..Sat into "Mon-Sat".
  const runs = [];
  for (const d of sorted) {
    const last = runs[runs.length - 1];
    if (last && last[1] === d - 1) last[1] = d;
    else runs.push([d, d]);
  }
  return runs.map(([a, b]) => (a === b ? DAY_LABELS[a] : `${DAY_LABELS[a]}-${DAY_LABELS[b]}`)).join(', ');
}

/**
 * Read a SUPPORT_HOURS value. Returns { spec, days, openMinutes, closeMinutes,
 * timeZone, dayMinutes, label, valid }. An unreadable value returns the default
 * with valid: false and the reason.
 */
export function parseSupportHours(spec = DEFAULT_SUPPORT_HOURS) {
  const raw = String(spec || '').trim();
  const fallback = (reason) => ({ ...parseSupportHours(DEFAULT_SUPPORT_HOURS), valid: false, invalidValue: raw, reason });
  const m = /^(\S+)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s+(\S+)$/.exec(raw);
  if (!m) {
    if (raw === DEFAULT_SUPPORT_HOURS) throw new Error('DEFAULT_SUPPORT_HOURS is unreadable');
    return fallback('Use the form "Mon-Sat 08:00-18:00 America/Chicago".');
  }
  const days = parseDays(m[1]);
  const openMinutes = parseClock(m[2]);
  const closeMinutes = parseClock(m[3]);
  const timeZone = m[4];
  if (!days) return fallback(`"${m[1]}" is not a list of days.`);
  if (openMinutes == null || closeMinutes == null || closeMinutes <= openMinutes) return fallback('The closing time must be after the opening time.');
  if (!validTimeZone(timeZone)) return fallback(`"${timeZone}" is not a time zone.`);
  return {
    spec: raw,
    days,
    openMinutes,
    closeMinutes,
    timeZone,
    dayMinutes: closeMinutes - openMinutes,
    label: `${daysLabel(days)} ${clockLabel(openMinutes)}-${clockLabel(closeMinutes)}`,
    valid: true,
  };
}

/** The clock in force: SUPPORT_HOURS, or the default. */
export function supportHours(env = process.env) {
  const value = env?.SUPPORT_HOURS;
  return value ? parseSupportHours(value) : parseSupportHours(DEFAULT_SUPPORT_HOURS);
}

// ── Time-zone arithmetic without a library ───────────────────────────────────

const formatters = new Map();
function partsFormatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(timeZone);
}

/** Local calendar parts of an instant: { year, month, day, weekday, minutes, ms }. */
export function localParts(date, timeZone) {
  const ms = toMs(date);
  const p = Object.fromEntries(partsFormatter(timeZone).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    weekday: DAY_NAMES.indexOf(String(p.weekday).toLowerCase().slice(0, 3)),
    minutes: hour * 60 + Number(p.minute),
    second: Number(p.second),
  };
}

// Offset of the zone from UTC at an instant, in ms (local minus UTC).
function zoneOffsetMs(ms, timeZone) {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, Math.floor(p.minutes / 60), p.minutes % 60, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant a local wall time happens. DST gaps resolve forward. */
export function zonedTime(year, month, day, minutes, timeZone) {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0) + minutes * MINUTE_MS;
  let result = guess - zoneOffsetMs(guess, timeZone);
  const second = guess - zoneOffsetMs(result, timeZone);
  if (second !== result) result = second;
  return result;
}

function nextLocalDay(p) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// The open window [openMs, closeMs) of the local day holding `ms`, or null.
function dayWindow(p, hours) {
  if (!hours.days.has(p.weekday)) return null;
  return {
    openMs: zonedTime(p.year, p.month, p.day, hours.openMinutes, hours.timeZone),
    closeMs: zonedTime(p.year, p.month, p.day, hours.closeMinutes, hours.timeZone),
  };
}

function startOfNextLocalDay(ms, timeZone) {
  const p = localParts(ms, timeZone);
  const n = nextLocalDay(p);
  return zonedTime(n.year, n.month, n.day, 0, timeZone);
}

/** Is support open at this instant? */
export function isOpenAt(date, hours = supportHours()) {
  const ms = toMs(date);
  const w = dayWindow(localParts(ms, hours.timeZone), hours);
  return Boolean(w && ms >= w.openMs && ms < w.closeMs);
}

/** The instant `minutes` of open support time have passed after `start`. */
export function addBusinessMinutes(start, minutes, hours = supportHours()) {
  let cursor = toMs(start);
  if (!Number.isFinite(cursor)) throw new RangeError('addBusinessMinutes needs a valid start time');
  let remaining = Math.max(0, Number(minutes) || 0) * MINUTE_MS;
  for (let guard = 0; guard < 4000; guard += 1) {
    const w = dayWindow(localParts(cursor, hours.timeZone), hours);
    if (w && cursor < w.closeMs) {
      if (cursor < w.openMs) cursor = w.openMs;
      const available = w.closeMs - cursor;
      if (remaining <= available) return new Date(cursor + remaining);
      remaining -= available;
    }
    cursor = startOfNextLocalDay(cursor, hours.timeZone);
  }
  throw new Error('addBusinessMinutes did not converge');
}

/** Minutes of open support time between two instants (0 when end <= start). */
export function businessMinutesBetween(start, end, hours = supportHours()) {
  let cursor = toMs(start);
  const endMs = toMs(end);
  if (!Number.isFinite(cursor) || !Number.isFinite(endMs)) return 0;
  let total = 0;
  for (let guard = 0; cursor < endMs && guard < 4000; guard += 1) {
    const w = dayWindow(localParts(cursor, hours.timeZone), hours);
    if (w && cursor < w.closeMs) {
      const from = Math.max(cursor, w.openMs);
      const to = Math.min(endMs, w.closeMs);
      if (to > from) total += to - from;
    }
    cursor = startOfNextLocalDay(cursor, hours.timeZone);
  }
  return total / MINUTE_MS;
}

/**
 * The reply deadline for a wait that started at `start`: one business day of
 * open support time by default. Returns { startsAt, dueAt, dueSoonAt,
 * businessMinutes } as Dates; dueSoonAt is when `dueSoonFraction` of that time
 * has passed (the alarm ladder's "reply due by" step).
 */
export function replyDeadline(start, { hours = supportHours(), businessDays = 1, dueSoonFraction = 0.75 } = {}) {
  const startMs = toMs(start);
  if (!Number.isFinite(startMs)) return null;
  const businessMinutes = hours.dayMinutes * businessDays;
  return {
    startsAt: new Date(startMs),
    dueAt: addBusinessMinutes(startMs, businessMinutes, hours),
    dueSoonAt: addBusinessMinutes(startMs, businessMinutes * dueSoonFraction, hours),
    businessMinutes,
  };
}

/** YYYY-MM-DD of an instant in the zone. */
export function localDateIso(date, timeZone = supportHours().timeZone) {
  const p = localParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Whole calendar days from one instant to another, in the zone. */
export function calendarDaysBetween(from, to, timeZone = supportHours().timeZone) {
  const a = localDateIso(from, timeZone);
  const b = localDateIso(to, timeZone);
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/**
 * "3:00 PM today", "tomorrow 9:30 AM", "Mon, Dec 21, 3:00 PM": a time the owner
 * reads without converting zones.
 */
export function formatDueLabel(date, now = new Date(), timeZone = supportHours().timeZone) {
  const ms = toMs(date);
  if (!Number.isFinite(ms)) return '';
  // Some ICU versions put a narrow no-break space before AM/PM; one space everywhere.
  const plain = text => text.replace(/[\u202f\u00a0]/g, ' ');
  const time = plain(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)));
  const days = calendarDaysBetween(now, ms, timeZone);
  if (days === 0) return `${time} today`;
  if (days === 1) return `tomorrow ${time}`;
  if (days === -1) return `yesterday ${time}`;
  const day = plain(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms)));
  return `${day}, ${time}`;
}

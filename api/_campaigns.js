/**
 * Which campaign is live on a day, and how each surface words it
 * (docs/decisions/2026-12-25-seasonal-campaigns.md, section 4.3).
 *
 * The only reader of api/_campaign-registry.js. Pure apart from
 * loadCampaignOverrides: callers pass the day (a Central 'YYYY-MM-DD') and the
 * owner's overrides (engagement_calendar_overrides rows). Dates come from the
 * calendar module's anchors (campaignAnchor), never a second calendar.
 *
 * Readers: api/booking/catalog.js (the app's season card), api/season.js (the
 * website), api/chat.js (the assistant), api/_attribution.js (known slugs).
 * The catalog endpoint is on the booking path: it calls this inside try/catch
 * and sends season: null on any error (scripts/test-campaign-registry.mjs, G11).
 */
import { CAMPAIGNS } from './_campaign-registry.js';
import { campaignAnchor, centralDay, addCalendarDays, daysBetween, formatLongDate, isoDay } from './_engagement-calendar.js';
import { getBookingCatalog } from './_pricing.js';
import { bookingWindow } from './booking/_booking-window.js';
import { openBookingSlots } from './booking/_booking-slots.js';
import { appointmentTimestampMs } from './booking/_appt-date.js';
import { SAME_DAY_MIN_LEAD_MINUTES } from './_source-of-truth.js';
import { isEngagementSchemaMissing } from './_email-preferences.js';
import { recordOperationalEvents } from './_observability.js';

export const CAMPAIGN_SLUGS = Object.freeze(CAMPAIGNS.map(c => c.slug));
const BY_SLUG = new Map(CAMPAIGNS.map(c => [c.slug, c]));

/** The registry entry for a slug, or null. */
export function campaignBySlug(slug) {
  return BY_SLUG.get(String(slug || '')) || null;
}

/** True for a slug the registry defines. */
export function isCampaignSlug(slug) {
  return BY_SLUG.has(String(slug || ''));
}

/** The calendar key an owner's move, extension or skip is stored under. */
export const campaignEventKey = slug => `campaign:${slug}`;

/** Moment limits the owner's overrides must respect (section 4.3). */
export const MOMENT_MAX_DAYS = 92;
export const MOMENT_MAX_START_SHIFT_DAYS = 45;

/* ---------- items ---------- */

function catalogLine(catalog, ref) {
  for (const group of catalog?.subcategories?.[ref.service] || []) {
    for (const item of group.items || []) if (item.name === ref.name) return item;
  }
  return null;
}

function crewOf(catalog, item) {
  const labor = typeof catalog?.laborFor === 'function' ? catalog.laborFor(item) : null;
  const crew = Number(labor?.crew ?? item?.crew ?? 1);
  return Number.isInteger(crew) && crew >= 1 ? crew : 1;
}

/**
 * A campaign's items that the catalog sells as bookable main items for one pro,
 * in display order: [{ service, name, item }], and the ones it does not.
 */
export function campaignItems(campaign, catalog = getBookingCatalog()) {
  const items = [];
  const missing = [];
  for (const ref of campaign?.items || []) {
    const item = catalogLine(catalog, ref);
    const bookable = item && item.addon !== true && item.customQuote !== true && Number(item.price) > 0 && crewOf(catalog, item) === 1;
    if (bookable) items.push({ service: ref.service, name: ref.name, item });
    else missing.push(`${ref.service}: ${ref.name}`);
  }
  return { items, missing };
}

/* ---------- windows ---------- */

const mmdd = iso => isoDay(iso).slice(5);

function baseHolds(campaign, day) {
  const d = mmdd(day);
  return campaign.from <= campaign.to ? (campaign.from <= d && d <= campaign.to) : (d >= campaign.from || d <= campaign.to);
}

function anchorDay(rule, year, overrides) {
  const anchor = campaignAnchor(rule.anchor, year, overrides);
  return anchor ? addCalendarDays(anchor, rule.offset || 0) : null;
}

/** A real 'YYYY-MM-DD' day (February 29, 2027 is not one). */
function isCalendarDay(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || ''));
  if (!m) return false;
  const at = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return at.getUTCFullYear() === Number(m[1]) && at.getUTCMonth() === Number(m[2]) - 1 && at.getUTCDate() === Number(m[3]);
}

const dayOf = value => (value == null || value === '' ? null : String(value).slice(0, 10));

function overrideRow(overrides, slug, year) {
  return (overrides || []).find(o => o && o.event_key === campaignEventKey(slug) && Number(o.year) === Number(year)) || null;
}

/** A moment's computed window for a campaign year. */
function computedMomentWindow(campaign, year, overrides) {
  return { start: anchorDay(campaign.start, year, overrides), end: anchorDay(campaign.end, year, overrides) };
}

/**
 * Why the owner's move, extension or skip of a campaign for one year cannot be
 * saved, or null when it can. One rule set for the resolver (which ignores a row
 * that breaks it) and the owner's writer. row: { event_key 'campaign:<slug>',
 * year, event_date (new start), end_date (new end), skip }.
 */
export function campaignOverrideProblem(row, { overrides = [] } = {}) {
  const key = String(row?.event_key || '');
  const campaign = key.startsWith('campaign:') ? campaignBySlug(key.slice('campaign:'.length)) : null;
  if (!campaign) return 'Choose a campaign from the calendar.';
  const year = Number(row.year);
  if (!Number.isInteger(year)) return 'Choose this year or next year.';
  const skip = row.skip === true;
  const rawStart = dayOf(row.event_date);
  const rawEnd = dayOf(row.end_date);
  if (campaign.kind === 'base') {
    if (skip) return 'Base seasons cannot be skipped.';
    return 'Base seasons cannot be moved. Edit their copy instead.';
  }
  if (skip) return null;
  if (!rawStart && !rawEnd) return 'Choose a new date, or skip this campaign.';
  if (campaign.moveWith && (rawStart || rawEnd)) return 'Move the big game date instead.';
  if ((rawStart && !isCalendarDay(rawStart)) || (rawEnd && !isCalendarDay(rawEnd))) return 'Choose a real date.';
  const computed = computedMomentWindow(campaign, year, overrides);
  const start = rawStart || computed.start;
  const end = rawEnd || computed.end;
  if (start > end) return 'Start is after the end.';
  if (daysBetween(start, end) + 1 > MOMENT_MAX_DAYS) return `A moment can run at most ${MOMENT_MAX_DAYS} days.`;
  if (Math.abs(daysBetween(computed.start, start)) > MOMENT_MAX_START_SHIFT_DAYS) {
    return `Choose a start within ${MOMENT_MAX_START_SHIFT_DAYS} days of ${computed.start}.`;
  }
  const { minStart, maxEnd } = campaign.edges || {};
  if (minStart && start < anchorDay(minStart, year, overrides)) return `${minStart.refusal}.`;
  if (maxEnd && end > anchorDay(maxEnd, year, overrides)) return `${maxEnd.refusal}.`;
  return null;
}

/**
 * A moment's window for one campaign year, the owner's override applied:
 * { start, end, computedStart, computedEnd, skipped, overridden, ignored }.
 * An override that breaks a rule is ignored (computed dates) and named in
 * `ignored`.
 */
export function momentWindow(campaign, year, overrides = []) {
  const computed = computedMomentWindow(campaign, year, overrides);
  const out = { start: computed.start, end: computed.end, computedStart: computed.start, computedEnd: computed.end, skipped: false, overridden: false, ignored: null };
  const row = overrideRow(overrides, campaign.slug, year);
  if (!row) return out;
  const problem = campaignOverrideProblem(row, { overrides });
  if (problem) return { ...out, ignored: problem };
  if (row.skip === true) return { ...out, skipped: true, overridden: true };
  return { ...out, start: dayOf(row.event_date) || computed.start, end: dayOf(row.end_date) || computed.end, overridden: true };
}

/**
 * The resolution context for a set of overrides and a catalog: moment windows
 * by year and each campaign's bookable items, computed once.
 */
function context({ overrides = [], catalog = getBookingCatalog() } = {}) {
  const items = new Map(CAMPAIGNS.map(c => [c.slug, campaignItems(c, catalog)]));
  const windows = new Map();
  const windowsFor = year => {
    if (!windows.has(year)) {
      windows.set(year, CAMPAIGNS.filter(c => c.kind === 'moment').map(c => ({ campaign: c, year, ...momentWindow(c, year, overrides) })));
    }
    return windows.get(year);
  };
  return { overrides, catalog, items, windowsFor };
}

// A moment with fewer than this many bookable items is passed over (section 4.3).
export const CAMPAIGN_ITEM_FLOOR = 3;

/** The campaign that wins a day: { campaign, campaignYear } (never null: the bases cover every day). */
function winnerOn(day, ctx) {
  const year = Number(day.slice(0, 4));
  let best = null;
  for (const y of [year - 1, year, year + 1]) {
    for (const w of ctx.windowsFor(y)) {
      if (w.skipped || !w.start || !w.end || day < w.start || day > w.end) continue;
      if (ctx.items.get(w.campaign.slug).items.length < CAMPAIGN_ITEM_FLOOR) continue;
      if (!best || w.campaign.priority < best.campaign.priority) best = { campaign: w.campaign, campaignYear: y };
    }
  }
  if (best) return best;
  const base = CAMPAIGNS.find(c => c.kind === 'base' && baseHolds(c, day));
  // A base's campaign year is the year its window starts (winter-furniture
  // starts Dec 25, so Jan 1 belongs to the year before).
  const campaignYear = base.from > base.to && mmdd(day) <= base.to ? year - 1 : year;
  return { campaign: base, campaignYear };
}

const sameWinner = (a, b) => a.campaign.slug === b.campaign.slug && a.campaignYear === b.campaignYear;
// The longest run a campaign can win: a moment is capped at MOMENT_MAX_DAYS and
// the longest base runs 82 days.
const RUN_LIMIT = 120;

/**
 * The campaign live on a Central day, or null when its campaign has no
 * bookable item left:
 *   { day, slug, kind, campaign, campaignYear, effectiveStart, effectiveEnd,
 *     items: [{ service, name, item }], passedOver: [{ slug, missing }] }
 * effectiveStart and effectiveEnd bound the run of days this campaign wins
 * around `day`, after priorities and overrides ("Through X" is effectiveEnd).
 */
export function activeCampaign(day, { overrides = [], catalog } = {}) {
  const today = isoDay(day);
  const ctx = context({ overrides, catalog: catalog || getBookingCatalog() });
  return resolve(today, ctx);
}

function resolve(today, ctx) {
  const winner = winnerOn(today, ctx);
  let effectiveEnd = today;
  for (let i = 0; i < RUN_LIMIT; i++) {
    const next = addCalendarDays(effectiveEnd, 1);
    if (!sameWinner(winnerOn(next, ctx), winner)) break;
    effectiveEnd = next;
  }
  let effectiveStart = today;
  for (let i = 0; i < RUN_LIMIT; i++) {
    const prev = addCalendarDays(effectiveStart, -1);
    if (!sameWinner(winnerOn(prev, ctx), winner)) break;
    effectiveStart = prev;
  }
  const { items } = ctx.items.get(winner.campaign.slug);
  if (!items.length) return null;
  const year = Number(today.slice(0, 4));
  const passedOver = [];
  for (const y of [year - 1, year, year + 1]) {
    for (const w of ctx.windowsFor(y)) {
      const own = ctx.items.get(w.campaign.slug);
      if (!w.skipped && w.start <= today && today <= w.end && own.items.length < CAMPAIGN_ITEM_FLOOR) {
        passedOver.push({ slug: w.campaign.slug, missing: own.missing });
      }
    }
  }
  return {
    day: today, slug: winner.campaign.slug, kind: winner.campaign.kind, campaign: winner.campaign,
    campaignYear: winner.campaignYear, effectiveStart, effectiveEnd, items, passedOver,
  };
}

/**
 * Every campaign run from `fromDay` for `days` days (inclusive), in order:
 * [{ slug, kind, title, campaignYear, start, end }]. The timeline the owner
 * panel, the blog engine, the seasonal notes, social and the owner's reminders
 * read (seasonal PRs 2b to 5).
 */
export function campaignSchedule(fromDay, days = 365, { overrides = [], catalog } = {}) {
  const ctx = context({ overrides, catalog: catalog || getBookingCatalog() });
  const from = isoDay(fromDay);
  const last = addCalendarDays(from, days);
  const runs = [];
  for (let day = from; day <= last; day = addCalendarDays(day, 1)) {
    const w = winnerOn(day, ctx);
    const open = runs[runs.length - 1];
    if (open && open.slug === w.campaign.slug && open.campaignYear === w.campaignYear) open.end = day;
    else runs.push({ slug: w.campaign.slug, kind: w.campaign.kind, title: w.campaign.title, campaignYear: w.campaignYear, start: day, end: day });
  }
  return runs;
}

/**
 * Nominal and effective windows for one campaign year:
 * [{ slug, kind, year, start, end, computedStart, computedEnd, skipped, overridden, ignored, effective: [{ start, end }] }].
 * A base's year is the year its window starts.
 */
export function campaignWindows(year, { overrides = [], catalog } = {}) {
  const y = Number(year);
  const ctx = context({ overrides, catalog: catalog || getBookingCatalog() });
  return CAMPAIGNS.map((c) => {
    const nominal = c.kind === 'moment'
      ? ctx.windowsFor(y).find(w => w.campaign.slug === c.slug)
      : { start: `${y}-${c.from}`, end: `${c.from > c.to ? y + 1 : y}-${c.to}`, skipped: false, overridden: false, ignored: null };
    const start = nominal.start;
    const end = nominal.end;
    const effective = [];
    if (!nominal.skipped && start && end) {
      for (let day = start; day <= end; day = addCalendarDays(day, 1)) {
        const w = winnerOn(day, ctx);
        if (w.campaign.slug !== c.slug || w.campaignYear !== y) continue;
        const open = effective[effective.length - 1];
        if (open && addCalendarDays(open.end, 1) === day) open.end = day;
        else effective.push({ start: day, end: day });
      }
    }
    return {
      slug: c.slug, kind: c.kind, year: y, start, end,
      computedStart: nominal.computedStart || start, computedEnd: nominal.computedEnd || end,
      skipped: Boolean(nominal.skipped), overridden: Boolean(nominal.overridden), ignored: nominal.ignored || null, effective,
    };
  });
}

/* ---------- words ---------- */

const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
const MESES = Object.freeze(['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic']);

/** "Jan 3" (English) or "3 ene" (Spanish): the app shows "Through %@" / "Hasta %@". */
export function throughText(iso, lang = 'en') {
  const [, m, d] = isoDay(iso).split('-').map(Number);
  return lang === 'es' ? `${d} ${MESES[m - 1]}` : `${MONTHS[m - 1]} ${d}`;
}

/** The campaign's words in a language; Spanish falls back to English field by field. */
export function campaignCopy(campaign, lang = 'en') {
  const es = lang === 'es' ? (campaign.es || {}) : {};
  return {
    title: es.title || campaign.title,
    headline: es.headline || campaign.headline,
    support: es.support || campaign.support,
    ctaLabel: es.ctaLabel || campaign.cta?.label || '',
  };
}

/** Whether a request gets Spanish campaign copy: the switch is on and the first language asked for is Spanish. */
export function seasonLanguage(acceptLanguage, env = process.env) {
  if (String(env.SEASON_ES_ENABLED || '').toLowerCase() !== 'true') return 'en';
  const first = String(acceptLanguage || '').split(',')[0].trim().toLowerCase();
  return /^es(?:-|$)/.test(first) ? 'es' : 'en';
}

/* ---------- the date cue ---------- */

const LEAD_MS = SAME_DAY_MIN_LEAD_MINUTES * 60000;

/**
 * The instant a Central day ends (the next midnight, America/Chicago).
 * appointmentTimestampMs reads the offset at noon, which is an hour off at
 * midnight on the two nights the clocks change, so the hour either side is
 * checked against the Central calendar itself.
 */
export function nextCentralMidnight(now = new Date()) {
  const tomorrow = addCalendarDays(centralDay(now), 1);
  const guess = appointmentTimestampMs(tomorrow, '12:00 AM');
  for (const t of [guess - 3600000, guess, guess + 3600000]) {
    if (centralDay(new Date(t)) === tomorrow && centralDay(new Date(t - 1)) !== tomorrow) return new Date(t);
  }
  return new Date(guess);
}

/**
 * The date line under a campaign ("The big game is Sunday, Feb 14."), or null.
 * Shown only when the anchor date is inside the booking window and each of
 * the first three items has an open window on a day before the anchor that
 * fits it (outdoor items by the daylight rule, as /book offers them). "Open"
 * means the booking calendar offers the window, not that a pro is free.
 *   { text, anchorDate, validUntil } — validUntil is the last moment every one
 *   of the three still has a fitting window (its start less the same-day lead
 *   time), capped at the next Central midnight.
 */
export function cueFor(resolution, now = new Date(), { lang = 'en', overrides = [], catalog = getBookingCatalog() } = {}) {
  const cue = resolution?.campaign?.cue;
  if (!cue) return null;
  const anchorDate = campaignAnchor(cue.anchor, resolution.campaignYear, overrides);
  if (!anchorDate) return null;
  const window = bookingWindow(now);
  if (anchorDate < window.firstDate || anchorDate > window.lastDate) return null;
  const shown = (resolution.items || []).slice(0, 3);
  if (shown.length < 3) return null;
  const days = [];
  for (let day = window.firstDate; day < anchorDate && day <= window.lastDate; day = addCalendarDays(day, 1)) days.push(day);
  const slotsByDay = days.map(day => ({ day, slots: openBookingSlots(day, now) }));
  let validUntil = nextCentralMidnight(now).getTime();
  for (const line of shown) {
    const labor = line.item?.outdoor === true && typeof catalog.laborFor === 'function' ? catalog.laborFor(line.item) : null;
    let lastCutoff = null;
    for (const { day, slots } of slotsByDay) {
      for (const slot of slots) {
        const fits = !labor || catalog.outdoorCartFits(day, slot, [{ item: line.item, qty: 1, highHours: labor.highHours }]);
        if (!fits) continue;
        const cutoff = appointmentTimestampMs(day, slot) - LEAD_MS;
        if (lastCutoff == null || cutoff > lastCutoff) lastCutoff = cutoff;
      }
    }
    if (lastCutoff == null) return null;
    validUntil = Math.min(validUntil, lastCutoff);
  }
  const template = lang === 'es' ? cue.es : cue.text;
  if (!template) return null;
  const anchorLong = lang === 'es'
    ? formatLongDate(anchorDate, { locale: 'es' }).replace(',', '')
    : formatLongDate(anchorDate, { month: 'short' });
  return { text: template.replace('{anchor_long}', anchorLong), anchorDate, validUntil: new Date(validUntil) };
}

/* ---------- what each surface is sent ---------- */

const imagePath = file => `/images/${file}`;
const stemOf = path => String(path || '').replace(/^.*\//, '').replace(/(?:-\d+)?\.(?:webp|jpe?g|png)$/i, '');

/** The photo's paths: { webp (the smallest derivative, or null), fallback (the master) }. */
export function photoPaths(photo) {
  if (!photo) return null;
  const width = [...(photo.webp || [])].sort((a, b) => a - b)[0];
  return {
    webp: width ? imagePath(`${photo.file}-${width}.webp`) : null,
    fallback: imagePath(`${photo.file}.${photo.ext}`),
  };
}

/**
 * The season object of GET /api/booking/catalog. The keys app 1.0.1 reads are
 * unchanged ({ slug, title, symbol, through, items: [{ service, name }] }); the
 * rest are optional and ignored by it. No prices: the app shows them from the
 * catalog. dropPhotoStems: photos the app already shows (its service tiles), so
 * the same photo never sits twice on Home.
 */
export function appSeason(resolution, { lang = 'en', now = new Date(), overrides = [], catalog, dropPhotoStems = [] } = {}) {
  if (!resolution) return null;
  const { campaign } = resolution;
  const copy = campaignCopy(campaign, lang);
  const paths = photoPaths(campaign.photo);
  const dropped = paths && dropPhotoStems.includes(campaign.photo.file);
  const cue = cueFor(resolution, now, { lang, overrides, catalog: catalog || getBookingCatalog() });
  return {
    slug: campaign.slug,
    title: copy.title,
    symbol: campaign.symbol || null,
    through: throughText(resolution.effectiveEnd, lang),
    items: resolution.items.map(line => ({ service: line.service, name: line.name })),
    subtitle: copy.support,
    cue: cue ? cue.text : null,
    photo: paths && !dropped ? (paths.webp || paths.fallback) : null,
    focus: paths && !dropped ? campaign.photo.focus : null,
    cta_label: copy.ctaLabel,
  };
}

/** The stem of an image path: the file name without its folder, width suffix or extension. */
export const photoStem = stemOf;

/**
 * The campaign object of GET /api/season (the website): English copy, the
 * first three items with their catalog prices and /book?add= links, the cue.
 */
export function websiteSeason(resolution, { now = new Date(), overrides = [], catalog } = {}) {
  if (!resolution) return null;
  const { campaign } = resolution;
  const cat = catalog || getBookingCatalog();
  const cue = cueFor(resolution, now, { overrides, catalog: cat });
  const paths = photoPaths(campaign.photo);
  return {
    campaign: {
      slug: campaign.slug,
      kind: campaign.kind,
      title: campaign.title,
      through: throughText(resolution.effectiveEnd),
      ends: resolution.effectiveEnd,
      headline: campaign.headline,
      support: campaign.support,
      cue: cue ? cue.text : null,
      photo: paths ? { webp: paths.webp, fallback: paths.fallback, focus: campaign.photo.focus, alt: campaign.photo.alt } : null,
      cta: { label: campaign.cta.label, href: campaign.cta.path },
      items: resolution.items.slice(0, 3).map(line => ({
        service: line.service,
        name: line.name,
        price: Number(line.item.price),
        href: `/book?${new URLSearchParams([['add', `${line.service}|${line.name}|1`]]).toString()}`,
      })),
    },
    validUntil: cue ? cue.validUntil : null,
  };
}

/* ---------- the owner's overrides ---------- */

const OVERRIDE_MEMO_MS = 5 * 60000;
const OVERRIDE_FAILURE_MEMO_MS = 60000;
const OVERRIDE_ALERT_EVERY_MS = 60 * 60000;
// The outage row is awaited for at most this long, and never past
// timeoutMs + OVERRIDE_ALERT_GRACE_MS from the start of the read, so a stuck
// database still costs the booking catalog under a second (G11).
const OVERRIDE_ALERT_WAIT_MS = 300;
const OVERRIDE_ALERT_GRACE_MS = 100;
let overrideMemo = null;
let lastOverrideAlertAt = 0;
let overrideAlertInFlight = false;
let unavailableSince = null;

/** For tests: forget the memo and the last alert. */
export function resetCampaignOverrideMemo() {
  overrideMemo = null;
  lastOverrideAlertAt = 0;
  overrideAlertInFlight = false;
  unavailableSince = null;
}

/** Since when the overrides could not be read (a Date), or null while they can. */
export function campaignOverridesUnavailableSince() {
  return unavailableSince;
}

/**
 * The owner's campaign moves and big game date: rows of
 * engagement_calendar_overrides whose key is super_bowl or campaign:<slug>.
 * Never throws and never waits longer than timeoutMs for the read: on any
 * failure it returns [] (the computed dates), remembers that for a minute, and
 * records one campaign_overrides_unavailable event per instance per hour,
 * filed under the caller's route and method. Before migration 147 the table
 * does not exist; that is [] with no alert.
 * getClient: () => a Supabase client (api/_supabase.js getSupabase).
 * route, method: the endpoint asking, e.g. '/api/season' and 'GET'. Every
 * caller passes both (scripts/test-campaign-calendar.mjs reads each call).
 */
export async function loadCampaignOverrides({ getClient, timeoutMs = 800, now = Date.now(), logger = console, route = null, method = null } = {}) {
  const at = Number(now);
  if (overrideMemo && overrideMemo.until > at) return overrideMemo.rows;
  const started = Date.now();
  let client = null;
  try {
    client = typeof getClient === 'function' ? getClient() : null;
    if (!client) throw new Error('no database client');
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs); });
    let result;
    try {
      result = await Promise.race([client.from('engagement_calendar_overrides').select('*'), timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (result?.error) {
      if (isEngagementSchemaMissing(result.error)) {
        overrideMemo = { rows: [], until: at + OVERRIDE_MEMO_MS };
        unavailableSince = null;
        return [];
      }
      throw new Error(result.error.message || String(result.error));
    }
    const rows = (result?.data || []).filter(r => r && (r.event_key === 'super_bowl' || String(r.event_key || '').startsWith('campaign:')));
    overrideMemo = { rows, until: at + OVERRIDE_MEMO_MS };
    unavailableSince = null;
    return rows;
  } catch (error) {
    overrideMemo = { rows: [], until: at + OVERRIDE_FAILURE_MEMO_MS };
    if (!unavailableSince) unavailableSince = new Date(at);
    // No client at all is a machine with no database configured (a test, a
    // local run): computed dates, nothing to report.
    if (client && !overrideAlertInFlight && at - lastOverrideAlertAt >= OVERRIDE_ALERT_EVERY_MS) {
      overrideAlertInFlight = true;
      logger.warn?.('[campaigns] overrides unavailable, using computed dates:', error?.message || error);
      const write = Promise.resolve().then(() => recordOperationalEvents(client, {
        event_type: 'campaign_overrides_unavailable',
        route,
        method,
        actor_role: 'system',
        stage: 'campaign_overrides',
        reason_code: 'campaign_overrides_unavailable',
        reason_detail: String(error?.message || error).slice(0, 200),
        mutation_result: 'computed_dates_used',
      }, { logger })).catch(() => null);
      const wait = Math.max(0, Math.min(OVERRIDE_ALERT_WAIT_MS, started + timeoutMs + OVERRIDE_ALERT_GRACE_MS - Date.now()));
      let timer;
      try {
        await Promise.race([write, new Promise(resolve => { timer = setTimeout(resolve, wait); })]);
      } finally {
        clearTimeout(timer);
        lastOverrideAlertAt = at;
        overrideAlertInFlight = false;
      }
    }
    return [];
  }
}

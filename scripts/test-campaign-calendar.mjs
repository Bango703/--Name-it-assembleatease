#!/usr/bin/env node
// The campaign calendar (docs/decisions/2026-12-25-seasonal-campaigns.md,
// section 6, guards G1, G2 and G16). api/_campaigns.js decides which campaign
// is live on a Central day; this holds what it decides.
//
// G1  every Central day 2026-2035 resolves to exactly one campaign; no two
//     moments share a priority; the bases cover every MM-DD once (Feb 29 and
//     the Dec 25 wrap included); Central midnight decides the day; no hosting
//     or gift campaign on Dec 25-31 even with after-christmas skipped, moved
//     later or passed over for want of items.
// G2  the effective windows 2026-2030 equal the decision's table (3.7); moving
//     the big game moves big-game and the new-year end together; a move,
//     extension or skip holds for one year only; every refusal fires and the
//     resolver ignores a refused row; a failed overrides read is the computed
//     calendar, and its outage row is written (awaited, briefly) under the
//     route and method of the endpoint that asked. (The seasonal notes and
//     Easer Topic 5 follow the campaign from seasonal PR 4.)
// G16 the date line is shown only while each of the first three items has a
//     fitting open window before the date, matching outdoorCartFits.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CAMPAIGNS } from '../api/_campaign-registry.js';
import {
  activeCampaign, campaignWindows, campaignSchedule, campaignOverrideProblem, cueFor, loadCampaignOverrides,
  resetCampaignOverrideMemo, campaignOverridesUnavailableSince, CAMPAIGN_ITEM_FLOOR, MOMENT_MAX_DAYS,
} from '../api/_campaigns.js';
import { addCalendarDays, centralDay, customerNoteDate } from '../api/_engagement-calendar.js';
import { getBookingCatalog } from '../api/_pricing.js';
import { openBookingSlots } from '../api/booking/_booking-slots.js';
import { liveSeason } from '../api/booking/catalog.js';
import seasonHandler from '../api/season.js';
import { seasonPromptLine } from '../api/chat.js';

const catalog = getBookingCatalog();
const moments = CAMPAIGNS.filter(c => c.kind === 'moment');
const bases = CAMPAIGNS.filter(c => c.kind === 'base');
const fmt = iso => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}`;
const runsOf = (from, to, opts = {}) => campaignSchedule(from, Math.round((Date.parse(to) - Date.parse(from)) / 86400000), opts);

// ── G1 ──────────────────────────────────────────────────────────────────────
{
  assert.equal(moments.length, 5, 'five moments');
  assert.equal(bases.length, 6, 'six base seasons');
  assert.equal(new Set(moments.map(m => m.priority)).size, moments.length, 'no two moments share a priority');
  assert.ok(moments.every(m => Number.isInteger(m.priority) && m.priority > 0), 'priorities are whole numbers');

  // Every MM-DD of a leap year, exactly one base (winter-furniture wraps the year).
  const holds = (b, d) => (b.from <= b.to ? b.from <= d && d <= b.to : d >= b.from || d <= b.to);
  for (let day = '2028-01-01'; day <= '2028-12-31'; day = addCalendarDays(day, 1)) {
    const mmdd = day.slice(5);
    const found = bases.filter(b => holds(b, mmdd)).map(b => b.slug);
    assert.equal(found.length, 1, `${mmdd} belongs to exactly one base (found ${found.join(', ') || 'none'})`);
  }

  // Every day 2026-2035: the runs tile the decade with no gap and no overlap,
  // and each day's winner is the lowest-priority moment covering it, else its base.
  const runs = runsOf('2026-01-01', '2035-12-31');
  assert.equal(runs[0].start, '2026-01-01');
  assert.equal(runs[runs.length - 1].end, '2035-12-31');
  for (let i = 1; i < runs.length; i++) {
    assert.equal(runs[i].start, addCalendarDays(runs[i - 1].end, 1), `no gap or overlap at ${runs[i].start}`);
  }
  let days = 0;
  for (const run of runs) for (let day = run.start; day <= run.end; day = addCalendarDays(day, 1)) {
    days++;
    const live = activeCampaign(day);
    assert.equal(live.slug, run.slug, `${day}: the day resolves to the run it sits in`);
    assert.equal(live.effectiveStart <= day && day <= live.effectiveEnd, true, `${day}: inside its own effective window`);
  }
  assert.equal(days, 3652, 'every day of 2026-2035 resolved once');

  // Central midnight decides the day.
  assert.equal(centralDay(new Date('2027-01-01T03:00:00Z')), '2026-12-31');
  assert.equal(activeCampaign(centralDay(new Date('2027-01-01T03:00:00Z'))).day, '2026-12-31', 'Jan 1 03:00 UTC is still Dec 31 in Austin');
  assert.equal(activeCampaign(centralDay(new Date('2026-12-25T05:59:00Z'))).slug, 'holiday-gifts');
  assert.equal(activeCampaign(centralDay(new Date('2026-12-25T06:00:00Z'))).slug, 'after-christmas');

  // No hosting or gift copy after Christmas, whatever happens to after-christmas.
  const REMOVE = new Set(['Trampoline assembly (11–14 ft)', 'Treadmill assembly', 'Basketball hoop assembly (portable)', 'TV 56"–65" (standard wall)']);
  const thin = {
    ...catalog,
    subcategories: Object.fromEntries(Object.entries(catalog.subcategories).map(([service, groups]) => [service,
      groups.map(group => ({ ...group, items: group.items.filter(item => !REMOVE.has(item.name)) }))])),
  };
  for (let year = 2026; year <= 2035; year++) {
    const scenarios = {
      computed: {},
      skipped: { overrides: [{ event_key: 'campaign:after-christmas', year, skip: true }] },
      'moved later': { overrides: [{ event_key: 'campaign:after-christmas', year, event_date: `${year}-12-28`, skip: false }] },
      'passed over': { catalog: thin },
      'gifts pushed past Christmas Eve': { overrides: [{ event_key: 'campaign:holiday-gifts', year, end_date: `${year}-12-28`, skip: false }] },
    };
    for (const [name, opts] of Object.entries(scenarios)) {
      for (let d = 25; d <= 31; d++) {
        const live = activeCampaign(`${year}-12-${d}`, opts);
        assert.ok(!['holiday-hosting', 'holiday-gifts', 'new-tv-week'].includes(live.slug), `${year}-12-${d} (${name}) shows no pre-Christmas campaign (got ${live.slug})`);
      }
    }
  }
  const floored = activeCampaign('2026-12-26', { catalog: thin });
  assert.equal(floored.slug, 'winter-furniture', 'a moment with fewer than three items gives way to its base');
  assert.ok(floored.passedOver.some(p => p.slug === 'after-christmas' && p.missing.length === CAMPAIGNS.find(c => c.slug === 'after-christmas').items.length - 2),
    'the passed-over moment is named with its missing items');
  assert.equal(CAMPAIGN_ITEM_FLOOR, 3);
}
console.log('PASS G1 campaign calendar: every day 2026-2035 resolves once, priorities unique, bases cover every MM-DD, Central midnight decides, nothing pre-Christmas after Dec 24.');

// ── G2 ──────────────────────────────────────────────────────────────────────
{
  // The decision's table (section 3.7), calendar years 2026-2030.
  const FIXTURE = {
    2026: 'after-christmas Jan 1-Jan 3, new-year Jan 4-Jan 24, big-game Jan 25-Feb 7, winter-furniture Feb 8-Feb 21, backyard Feb 22-May 14, summer-outdoor May 15-Jul 5, back-to-school Jul 6-Aug 31, fall-at-home Sep 1-Oct 31, holiday-hosting Nov 1-Nov 25, new-tv-week Nov 26-Dec 3, holiday-gifts Dec 4-Dec 24, after-christmas Dec 25-Dec 31',
    2027: 'after-christmas Jan 1-Jan 3, new-year Jan 4-Jan 30, big-game Jan 31-Feb 13, winter-furniture Feb 14-Feb 21, backyard Feb 22-May 14, summer-outdoor May 15-Jul 5, back-to-school Jul 6-Aug 31, fall-at-home Sep 1-Oct 31, holiday-hosting Nov 1-Nov 24, new-tv-week Nov 25-Dec 2, holiday-gifts Dec 3-Dec 24, after-christmas Dec 25-Dec 31',
    2028: 'after-christmas Jan 1-Jan 3, new-year Jan 4-Jan 29, big-game Jan 30-Feb 12, winter-furniture Feb 13-Feb 21, backyard Feb 22-May 14, summer-outdoor May 15-Jul 5, back-to-school Jul 6-Aug 31, fall-at-home Sep 1-Oct 31, holiday-hosting Nov 1-Nov 22, new-tv-week Nov 23-Nov 30, holiday-gifts Dec 1-Dec 24, after-christmas Dec 25-Dec 31',
    2029: 'after-christmas Jan 1-Jan 3, new-year Jan 4-Jan 27, big-game Jan 28-Feb 10, winter-furniture Feb 11-Feb 21, backyard Feb 22-May 14, summer-outdoor May 15-Jul 5, back-to-school Jul 6-Aug 31, fall-at-home Sep 1-Oct 31, holiday-hosting Nov 1-Nov 21, new-tv-week Nov 22-Nov 29, holiday-gifts Nov 30-Dec 24, after-christmas Dec 25-Dec 31',
    2030: 'after-christmas Jan 1-Jan 3, new-year Jan 4-Jan 26, big-game Jan 27-Feb 9, winter-furniture Feb 10-Feb 21, backyard Feb 22-May 14, summer-outdoor May 15-Jul 5, back-to-school Jul 6-Aug 31, fall-at-home Sep 1-Oct 31, holiday-hosting Nov 1-Nov 27, new-tv-week Nov 28-Dec 5, holiday-gifts Dec 6-Dec 24, after-christmas Dec 25-Dec 31',
  };
  const yearRuns = (year, opts) => runsOf(`${year}-01-01`, `${year}-12-31`, opts)
    .map(r => `${r.slug} ${fmt(r.start)}-${fmt(r.end)}`).join(', ');
  for (const [year, expected] of Object.entries(FIXTURE)) assert.equal(yearRuns(year), expected, `${year} effective windows`);

  // campaignWindows agrees with the day-by-day answer.
  const w2027 = Object.fromEntries(campaignWindows(2027).map(w => [w.slug, w]));
  assert.deepEqual(w2027['new-year'].effective, [{ start: '2027-01-04', end: '2027-01-30' }]);
  assert.equal(w2027['new-year'].start, '2027-01-01', 'nominal start Jan 1; after-christmas holds Jan 1-3');
  assert.deepEqual(w2027['after-christmas'].effective, [{ start: '2027-12-25', end: '2028-01-03' }]);
  assert.deepEqual(w2027['winter-furniture'].effective, [{ start: '2028-02-13', end: '2028-02-21' }], 'the 2027 winter base runs into 2028');

  // The big game date moves big-game and the new-year end together.
  const sb21 = [{ event_key: 'super_bowl', year: 2027, event_date: '2027-02-21', skip: false }];
  assert.equal(yearRuns(2027, { overrides: sb21 }).split(', ').slice(1, 4).join(', '),
    'new-year Jan 4-Feb 6, big-game Feb 7-Feb 20, winter-furniture Feb 21-Feb 21');
  assert.equal(activeCampaign('2027-02-10', { overrides: sb21 }).effectiveEnd, '2027-02-20');
  assert.equal(customerNoteDate('big_game', 2027, sb21).date, '2027-02-02', 'the big game note moves with the same date');
  assert.equal(yearRuns(2028, { overrides: sb21 }), FIXTURE[2028], 'a big game date holds for its own year only');

  // Move, extend and skip hold for one year only.
  const skipTv = [{ event_key: 'campaign:new-tv-week', year: 2027, skip: true }];
  assert.equal(activeCampaign('2027-11-27', { overrides: skipTv }).slug, 'holiday-hosting', 'a skipped moment gives way to its base');
  assert.equal(activeCampaign('2027-11-27', { overrides: skipTv }).effectiveEnd, '2027-12-02');
  assert.equal(activeCampaign('2028-11-27', { overrides: skipTv }).slug, 'new-tv-week', 'the skip is for 2027 only');
  const moveGifts = [{ event_key: 'campaign:holiday-gifts', year: 2027, event_date: '2027-11-28', skip: false }];
  assert.equal(activeCampaign('2027-11-28', { overrides: moveGifts }).slug, 'holiday-gifts', 'moved earlier, the higher-priority moment wins');
  assert.equal(activeCampaign('2027-11-27', { overrides: moveGifts }).effectiveEnd, '2027-11-27');
  assert.equal(activeCampaign('2028-11-28', { overrides: moveGifts }).slug, 'new-tv-week');
  const extendAfter = [{ event_key: 'campaign:after-christmas', year: 2027, end_date: '2028-01-06', skip: false }];
  assert.equal(activeCampaign('2027-12-26', { overrides: extendAfter }).effectiveEnd, '2028-01-06');
  assert.equal(activeCampaign('2028-01-07', { overrides: extendAfter }).slug, 'new-year');
  assert.equal(activeCampaign('2028-12-26', { overrides: extendAfter }).effectiveEnd, '2029-01-03', 'the extension is for 2027 only');

  // Every refusal reason, and the resolver ignores a refused row.
  const refusals = [
    [{ event_key: 'campaign:backyard', year: 2027, skip: true }, 'Base seasons cannot be skipped.'],
    [{ event_key: 'campaign:backyard', year: 2027, event_date: '2027-03-01' }, 'Base seasons cannot be moved. Edit their copy instead.'],
    [{ event_key: 'campaign:new-tv-week', year: 2027, event_date: '2027-12-05' }, 'Start is after the end.'],
    [{ event_key: 'campaign:new-year', year: 2027, end_date: '2027-04-30' }, `A moment can run at most ${MOMENT_MAX_DAYS} days.`],
    [{ event_key: 'campaign:new-tv-week', year: 2027, event_date: '2027-10-01' }, 'Choose a start within 45 days of 2027-11-25.'],
    [{ event_key: 'campaign:after-christmas', year: 2027, event_date: '2027-12-20' }, 'Unwrapped gifts starts on Christmas Day.'],
    [{ event_key: 'campaign:holiday-gifts', year: 2027, end_date: '2027-12-27' }, 'Holiday gifts ends on Christmas Eve.'],
    [{ event_key: 'campaign:big-game', year: 2027, event_date: '2027-02-01' }, 'Move the big game date instead.'],
    [{ event_key: 'campaign:new-year', year: 2027, end_date: '2027-02-29' }, 'Choose a real date.'],
    [{ event_key: 'campaign:new-year', year: 2027 }, 'Choose a new date, or skip this campaign.'],
    [{ event_key: 'campaign:no-such-campaign', year: 2027, skip: true }, 'Choose a campaign from the calendar.'],
  ];
  for (const [row, reason] of refusals) {
    assert.equal(campaignOverrideProblem(row), reason, `${row.event_key} ${JSON.stringify(row)} is refused`);
  }
  for (const [row] of refusals.slice(0, 9)) {
    const year = row.year;
    assert.equal(yearRuns(year, { overrides: [row] }), FIXTURE[year], `a refused ${row.event_key} row is ignored`);
  }
  assert.equal(campaignWindows(2027, { overrides: [refusals[6][0]] }).find(w => w.slug === 'holiday-gifts').ignored, 'Holiday gifts ends on Christmas Eve.');
  assert.equal(campaignOverrideProblem({ event_key: 'campaign:big-game', year: 2027, skip: true }), null, 'the big game campaign can be skipped');
  assert.equal(campaignOverrideProblem({ event_key: 'campaign:after-christmas', year: 2027, end_date: '2028-01-06' }), null);

  // A failed read is the computed calendar, and says so once an hour.
  const inserted = [];
  const failing = (selectResult) => () => ({
    from(table) {
      if (table === 'engagement_calendar_overrides') return { select: () => (typeof selectResult === 'function' ? selectResult() : Promise.resolve(selectResult)) };
      return { insert: async (rows) => { inserted.push(rows); return { error: null }; } };
    },
  });
  const quiet = { warn() {}, error() {} };
  const t0 = Date.parse('2027-01-10T18:00:00Z');
  resetCampaignOverrideMemo();
  assert.deepEqual(await loadCampaignOverrides({ getClient: failing({ data: null, error: { message: 'connection reset' } }), now: t0, logger: quiet, route: '/api/season', method: 'GET' }), []);
  assert.ok(campaignOverridesUnavailableSince() instanceof Date, 'the time the reads started failing is kept');
  assert.equal(inserted.length, 1, 'one operational event, written before the loader returns');
  assert.equal(inserted[0][0].event_type, 'campaign_overrides_unavailable');
  assert.equal(inserted[0][0].route, '/api/season', 'filed under the endpoint that asked');
  assert.equal(inserted[0][0].method, 'GET');
  assert.deepEqual(await loadCampaignOverrides({ getClient: failing({ error: { message: 'again' } }), now: t0 + 2 * 60000, logger: quiet }), []);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(inserted.length, 1, 'not twice inside the hour');
  await loadCampaignOverrides({ getClient: failing({ error: { message: 'still' } }), now: t0 + 61 * 60000, logger: quiet });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(inserted.length, 2, 'again after an hour');
  resetCampaignOverrideMemo();
  assert.deepEqual(await loadCampaignOverrides({ getClient: () => { throw new Error('no client'); }, now: t0, logger: quiet }), []);
  resetCampaignOverrideMemo();
  assert.deepEqual(await loadCampaignOverrides({ getClient: failing({ data: null, error: { code: 'PGRST205', message: 'Could not find the table' } }), now: t0, logger: quiet }), [], 'before migration 147: computed dates');
  assert.equal(campaignOverridesUnavailableSince(), null, 'a missing table is not an outage');
  resetCampaignOverrideMemo();
  const started = Date.now();
  assert.deepEqual(await loadCampaignOverrides({ getClient: failing(() => new Promise(() => {})), now: t0, logger: quiet }), []);
  assert.ok(Date.now() - started < 1000, `a read that never answers gives up in time (${Date.now() - started} ms)`);
  resetCampaignOverrideMemo();
  const rows = [
    { event_key: 'super_bowl', year: 2027, event_date: '2027-02-21' },
    { event_key: 'campaign:new-tv-week', year: 2027, skip: true },
    { event_key: 'note:big_game', year: 2027, event_date: '2027-02-03' },
    { event_key: 'est_tax_q1', year: 2027, event_date: '2027-04-16' },
  ];
  const kept = await loadCampaignOverrides({ getClient: failing({ data: rows, error: null }), now: t0, logger: quiet });
  assert.deepEqual(kept.map(r => r.event_key), ['super_bowl', 'campaign:new-tv-week'], 'only the big game and campaign rows are read');
  assert.equal(await loadCampaignOverrides({ getClient: () => { throw new Error('not asked'); }, now: t0 + 60000, logger: quiet }), kept, 'remembered for five minutes');
  resetCampaignOverrideMemo();

  // The outage row is awaited: a slow insert lands before the loader returns,
  // a stuck one costs at most 300 ms, and a stuck database (read and insert)
  // costs at most the read limit plus 100 ms.
  const slowly = (ms, selectResult) => () => ({
    from(table) {
      if (table === 'engagement_calendar_overrides') return { select: () => (typeof selectResult === 'function' ? selectResult() : Promise.resolve(selectResult)) };
      return { insert: rows => (ms === Infinity ? new Promise(() => {}) : new Promise(r => setTimeout(() => { inserted.push(rows); r({ error: null }); }, ms))) };
    },
  });
  inserted.length = 0;
  resetCampaignOverrideMemo();
  await loadCampaignOverrides({ getClient: slowly(40, { error: { message: 'reset' } }), now: t0, logger: quiet, route: '/api/chat', method: 'POST' });
  assert.equal(inserted.length, 1, 'a 40 ms insert is written before the loader returns');
  resetCampaignOverrideMemo();
  let since = Date.now();
  await loadCampaignOverrides({ getClient: slowly(Infinity, { error: { message: 'reset' } }), now: t0, logger: quiet, route: '/api/chat', method: 'POST' });
  const stuckInsert = Date.now() - since;
  assert.ok(stuckInsert >= 250 && stuckInsert < 1000, `a stuck insert is waited on about 300 ms (${stuckInsert} ms)`);
  inserted.length = 0;
  await loadCampaignOverrides({ getClient: failing({ error: { message: 'again' } }), now: t0 + 2 * 60000, logger: quiet, route: '/api/chat', method: 'POST' });
  assert.equal(inserted.length, 0, 'a stuck insert still counts as this hour\'s alert');
  resetCampaignOverrideMemo();
  since = Date.now();
  await loadCampaignOverrides({ getClient: slowly(Infinity, () => new Promise(() => {})), now: t0, logger: quiet, route: '/api/booking/catalog', method: 'GET' });
  const stuckDb = Date.now() - since;
  assert.ok(stuckDb < 1000, `a stuck read and a stuck insert cost ${stuckDb} ms, under a second`);
  resetCampaignOverrideMemo();

  // Every endpoint files the outage under its own route.
  const routeOf = async (call) => {
    inserted.length = 0;
    resetCampaignOverrideMemo();
    const { warn, error } = console; console.warn = () => {}; console.error = () => {};
    try { await call(failing({ error: { message: 'reset' } })); } finally { console.warn = warn; console.error = error; }
    return inserted.map(rows => `${rows[0].method} ${rows[0].route}`);
  };
  const at = new Date('2027-01-10T18:00:00Z');
  const sink = { setHeader() {}, status() { return this; }, json() { return this; } };
  assert.deepEqual(await routeOf(getClient => liveSeason({ headers: {} }, catalog, { now: at, getClient })), ['GET /api/booking/catalog']);
  assert.deepEqual(await routeOf(getClient => seasonHandler({ method: 'GET', headers: {}, query: {} }, sink, { now: at, getClient })), ['GET /api/season']);
  assert.deepEqual(await routeOf(getClient => seasonPromptLine({ now: at, getClient })), ['POST /api/chat']);
  resetCampaignOverrideMemo();

  // And every call in api/ names its own file's route and a method.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'migrations') walk(path); } else if (entry.name.endsWith('.js')) files.push(path.replace(/\\/g, '/'));
    }
  };
  walk('api');
  let calls = 0;
  for (const file of files) {
    const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const m of src.matchAll(/(?<!function )loadCampaignOverrides\(\{([^}]*)\}\)/g)) {
      calls += 1;
      const route = `/${file.replace(/\.js$/, '')}`;
      assert.ok(m[1].includes(`route: '${route}'`), `${file}: loadCampaignOverrides is told its route ${route}`);
      assert.match(m[1], /method: '(?:GET|POST)'/, `${file}: and its method`);
    }
  }
  assert.equal(calls, 3, 'the catalog, /api/season and the chat assistant read the overrides');
}
console.log('PASS G2 campaign overrides: the 2026-2030 table holds, the big game moves its campaigns together, overrides hold one year, every refusal fires, a failed read is the computed calendar and its outage row is written under the asking endpoint.');

// ── G16 ─────────────────────────────────────────────────────────────────────
{
  const at = iso => new Date(iso);
  const fitting = (live, now) => live.items.slice(0, 3).every((line) => {
    const labor = line.item.outdoor === true ? catalog.laborFor(line.item) : null;
    const today = centralDay(now);
    return openBookingSlots(today, now).some(slot => !labor || catalog.outdoorCartFits(today, slot, [{ item: line.item, qty: 1, highHours: labor.highHours }]));
  });
  const eve = activeCampaign('2026-12-24');
  assert.equal(eve.slug, 'holiday-gifts');
  const early = cueFor(eve, at('2026-12-24T14:30:00Z'));
  assert.equal(early?.text, 'Christmas is Friday, Dec 25.', 'at 8:30 AM the noon window still fits every gift item');
  assert.equal(early.validUntil.toISOString(), '2026-12-24T15:00:00.000Z', 'until 9:00 AM, three hours before the noon window');
  assert.equal(fitting(eve, at('2026-12-24T14:30:00Z')), true);
  assert.equal(cueFor(eve, at('2026-12-24T15:30:00Z')), null, 'at 9:30 AM no daylight window fits the trampoline, so no date line');
  assert.equal(fitting(eve, at('2026-12-24T15:30:00Z')), false);
  // Every half hour of Christmas Eve: the line is there exactly when every item fits.
  for (let ms = Date.parse('2026-12-24T06:00:00Z'); ms < Date.parse('2026-12-25T06:00:00Z'); ms += 30 * 60000) {
    const now = new Date(ms);
    const cue = cueFor(eve, now);
    assert.equal(Boolean(cue), fitting(eve, now), `Dec 24 at ${now.toISOString()}`);
    if (cue) assert.ok(cue.validUntil >= now, 'a date line is never already expired (the cutoff itself still books)');
  }
  const bigGame = activeCampaign('2027-02-01');
  assert.equal(cueFor(bigGame, at('2027-02-01T18:00:00Z'))?.text, 'The big game is Sunday, Feb 14.');
  assert.equal(cueFor(bigGame, at('2027-02-01T18:00:00Z'), { lang: 'es' })?.text, 'El gran partido es el domingo 14 de febrero.');
  const hosting = activeCampaign('2027-11-10');
  assert.equal(cueFor(hosting, at('2027-11-10T18:00:00Z'))?.text, 'Thanksgiving is Thursday, Nov 25.');
  assert.equal(cueFor(hosting, at('2027-10-20T18:00:00Z')), null, 'no date line while the date is past the 30-day booking window');
  assert.equal(cueFor(activeCampaign('2027-01-10'), at('2027-01-10T18:00:00Z')), null, 'campaigns without a date line show none');
  const moved = [{ event_key: 'super_bowl', year: 2027, event_date: '2027-02-21' }];
  assert.equal(cueFor(activeCampaign('2027-02-12', { overrides: moved }), at('2027-02-12T18:00:00Z'), { overrides: moved })?.text,
    'The big game is Sunday, Feb 21.', 'the line names the owner\'s date');
}
console.log('PASS G16 date line: shown only while every displayed item has a fitting open window before the date, as /book offers them.');

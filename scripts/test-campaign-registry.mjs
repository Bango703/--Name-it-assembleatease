#!/usr/bin/env node
// The campaign registry and what each surface is sent
// (docs/decisions/2026-12-25-seasonal-campaigns.md, section 6).
//
// G3  a change to the registry leaves the booking catalog alone
//     (scripts/check-campaign-registry-diff.mjs, run against the base branch
//     on pull requests; its comparison is tested here).
// G3b every campaign: 3-6 bookable one-pro main items, none repeated, never a
//     bundle again; titles of 32 characters or fewer; an SF Symbol name;
//     "Through" wording; no price, colour or hex field; real photos; CTA paths
//     that /book understands, with no UTM.
// G5  no price anywhere in the app's season payload.
// G6  only api/_campaigns.js imports the registry; no MM-DD list outside it;
//     seasons gone from the pricing catalog; the old season windows gone from
//     the engagement calendar.
// G7  every registry string passes the copy rules, in English and Spanish.
// G8  /api/season and the app catalog name the same campaign and end date on
//     every day 2026-2035. (Social, the owner panel and the seasonal notes join
//     the check in seasonal PRs 4 and 5.)
//     Both handlers pick the Central day: the last second of one and the first
//     of the next, in standard and in daylight time.
// D14 the chat assistant's season line names the Central day's campaign, only
//     the surfaces that render it, no offer word, and is empty on any error.
// G11 the catalog is on the booking path: a resolver error is season: null in
//     a 200 catalog, and an overrides read that never answers costs under 1 s.
//     /api/season answers a resolver error with campaign: null and no-store.
// G12 /api/season's cache never outlives the Central day or the date line.
// G14 the two attribution files keep the same lists and promotion pattern; a
//     campaign tap survives the server's cleaning and an unknown one does not.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { CAMPAIGNS } from '../api/_campaign-registry.js';
import {
  activeCampaign, appSeason, websiteSeason, throughText, campaignItems, resetCampaignOverrideMemo, nextCentralMidnight, photoStem,
} from '../api/_campaigns.js';
import { campaignCopyProblems, CAMPAIGN_COPY_LIMITS } from '../api/_campaign-copy.js';
import { CAMPAIGN_ANCHOR_KEYS, seasonalEvents, addCalendarDays, centralDay } from '../api/_engagement-calendar.js';
import { getBookingCatalog } from '../api/_pricing.js';
import { loadBookingSource } from './lib/catalog-prices.mjs';
import { cleanAcquisitionAttribution } from '../api/_attribution.js';
import catalogHandler from '../api/booking/catalog.js';
import seasonHandler, { seasonCacheControl } from '../api/season.js';
import { seasonPromptLine, SEASON_SURFACES } from '../api/chat.js';
import { findCustomerLanguageViolations } from '../api/_customer-language.js';
import { withoutSeasons, registryDiffProblem } from './check-campaign-registry-diff.mjs';

const ROOT = process.cwd();
const read = rel => readFileSync(rel, 'utf8').replace(/\r\n/g, '\n');
const catalog = getBookingCatalog();
const quiet = { warn() {}, error() {}, log() {} };
const noClient = () => null;

// ── G3b ─────────────────────────────────────────────────────────────────────
{
  assert.equal(CAMPAIGNS.length, 11, 'six base seasons and five moments');
  const slugs = CAMPAIGNS.map(c => c.slug);
  assert.equal(new Set(slugs).size, slugs.length, 'slugs are unique');
  const usedPhotos = new Map();
  for (const c of CAMPAIGNS) {
    assert.match(c.slug, /^[a-z0-9-]{1,40}$/, `${c.slug}: slug shape`);
    assert.ok(['base', 'moment'].includes(c.kind), `${c.slug}: kind`);
    if (c.kind === 'base') {
      assert.match(c.from, /^\d{2}-\d{2}$/); assert.match(c.to, /^\d{2}-\d{2}$/);
    } else {
      for (const rule of [c.start, c.end]) {
        assert.ok(CAMPAIGN_ANCHOR_KEYS.includes(rule.anchor), `${c.slug}: dated from a calendar anchor (${rule.anchor})`);
        assert.ok(Number.isInteger(rule.offset), `${c.slug}: whole-day offset`);
      }
    }
    assert.ok([...c.title].length <= 32, `${c.slug}: title of 32 characters or fewer`);
    assert.ok([...c.es.title].length <= 32, `${c.slug}: Spanish title of 32 characters or fewer`);
    assert.match(c.symbol, /^[a-z0-9]+(?:\.[a-z0-9]+)*$/, `${c.slug} names an SF Symbol`);
    assert.ok(c.items.length >= 3 && c.items.length <= 6, `${c.slug} has 3 to 6 items`);
    const keys = c.items.map(l => `${l.service}|${l.name}`);
    assert.equal(new Set(keys).size, keys.length, `${c.slug} repeats no item`);
    const { items, missing } = campaignItems(c, catalog);
    assert.deepEqual(missing, [], `${c.slug}: every item is a bookable main item for one pro`);
    for (const line of items) {
      assert.ok(!line.item.addon && !line.item.customQuote && Number(line.item.price) > 0, `${c.slug}: ${line.name} is a priced main item`);
      assert.equal(catalog.laborFor(line.item)?.crew ?? line.item.crew ?? 1, 1, `${c.slug}: ${line.name} is one pro`);
    }
    for (const bundle of catalog.bundles || []) {
      const inBundle = new Set((bundle.included || []).map(l => `${l.service}|${l.name}`));
      assert.ok(!keys.every(k => inBundle.has(k)), `${c.slug} is not the ${bundle.slug} bundle again`);
    }
    // No price, colour or hex anywhere in the entry.
    const walk = (value, path) => {
      if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          assert.doesNotMatch(k, /price|cost|fee|colou?r|hex/i, `${c.slug}: no ${path}.${k} field`);
          walk(v, `${path}.${k}`);
        }
      } else if (typeof value === 'string') {
        assert.doesNotMatch(value, /#[0-9a-f]{3,8}\b|\$\s?\d/i, `${c.slug}: ${path} holds no hex or price`);
      }
    };
    walk(c, c.slug);
    // CTA: an existing /book path, no tracking tags.
    assert.match(c.cta.path, /^\/book(?:\?service=[a-z-]+)?$/, `${c.slug}: CTA is /book or /book?service=`);
    assert.ok([...c.cta.label].length <= CAMPAIGN_COPY_LIMITS.ctaLabel, `${c.slug}: CTA label length`);
    // Photo: a real job photo, its files present, not used by another campaign.
    if (c.photo) {
      assert.match(c.photo.file, /^real-[a-z0-9-]+$/, `${c.slug}: a real AssembleAtEase photo`);
      assert.ok(['jpg', 'png'].includes(c.photo.ext), `${c.slug}: the master is a JPG or PNG`);
      assert.ok(existsSync(`images/${c.photo.file}.${c.photo.ext}`), `${c.slug}: images/${c.photo.file}.${c.photo.ext} exists`);
      for (const width of c.photo.webp) assert.ok(existsSync(`images/${c.photo.file}-${width}.webp`), `${c.slug}: the ${width} webp exists`);
      assert.match(c.photo.focus, /^\d{1,3}% \d{1,3}%$/, `${c.slug}: focus is an object-position`);
      assert.equal(typeof c.photo.heroEligible, 'boolean');
      assert.ok(c.photo.alt && c.photo.alt.length >= 20, `${c.slug}: the photo has alt text`);
      assert.ok(!usedPhotos.has(c.photo.file), `${c.slug}: photo already used by ${usedPhotos.get(c.photo.file)}`);
      usedPhotos.set(c.photo.file, c.slug);
    }
  }
  // Every ?service= value is one /book resolves (book.html resolveServiceSelection).
  const book = read('book.html');
  const aliasBlock = book.slice(book.indexOf('function resolveServiceSelection'), book.indexOf('if (aliases[normalized])'));
  const aliases = new Set([...aliasBlock.matchAll(/^\s*([a-z]+): '/gm)].map(m => m[1]));
  for (const c of CAMPAIGNS) {
    const service = new URLSearchParams(c.cta.path.split('?')[1] || '').get('service');
    if (service) assert.ok(aliases.has(service.replace(/[^a-z0-9]/g, '')), `${c.slug}: /book understands service=${service}`);
  }
  // Hard edges.
  const edge = slug => CAMPAIGNS.find(c => c.slug === slug).edges;
  assert.deepEqual({ ...edge('after-christmas').minStart }, { anchor: 'christmas', offset: 0, refusal: 'Unwrapped gifts starts on Christmas Day' });
  assert.deepEqual({ ...edge('holiday-gifts').maxEnd }, { anchor: 'christmas', offset: -1, refusal: 'Holiday gifts ends on Christmas Eve' });
  assert.equal(CAMPAIGNS.find(c => c.slug === 'holiday-hosting').to, '12-24', 'hosting copy ends on Christmas Eve, structurally');
  // "Through" wording.
  assert.equal(throughText('2027-01-03'), 'Jan 3');
  assert.equal(throughText('2027-01-03', 'es'), '3 ene');
  assert.equal(throughText('2027-02-28'), 'Feb 28');
  assert.equal(throughText('2028-02-29'), 'Feb 29');
  assert.equal(throughText('2027-09-30', 'es'), '30 sept');
  assert.equal(throughText(activeCampaign('2026-12-26').effectiveEnd), 'Jan 3', 'across the year');
}
console.log('PASS G3b campaign registry: 11 campaigns, 3-6 bookable one-pro items each, no repeats, no bundle again, short titles, SF Symbols, real photos, /book CTAs, hard edges, through wording.');

// ── G3 ──────────────────────────────────────────────────────────────────────
{
  const head = read('assets/js/booking-source-of-truth.js');
  assert.ok(!/^ {2}seasons: \[/m.test(head), 'the booking catalog has no seasons list');
  assert.equal(withoutSeasons(head), head, 'nothing to strip from the catalog now');
  const seasonsBlock = "  // Seasonal picks for the app's Home.\n  // from/to are MM-DD.\n  seasons: [\n    {\n      slug: 'x', items: [\n        { service: 'Fitness Equipment', name: 'Treadmill assembly' },\n      ],\n    },\n  ],\n";
  const base = head.replace('  subcategories: {', `${seasonsBlock}  subcategories: {`);
  assert.notEqual(base, head);
  assert.equal(withoutSeasons(base), head, 'the old seasons list and its comment strip cleanly');
  const registry = read('api/_campaign-registry.js');
  const same = { baseRegistry: null, headRegistry: registry };
  assert.equal(registryDiffProblem({ ...same, baseCatalog: base, headCatalog: head }), '', 'removing seasons is the one allowed catalog change');
  assert.equal(registryDiffProblem({ ...same, baseCatalog: head, headCatalog: head }), '');
  const repriced = head.replace(/price: (\d+)/, (m, n) => `price: ${Number(n) + 1}`);
  assert.match(registryDiffProblem({ ...same, baseCatalog: head, headCatalog: repriced }), /also changes assets\/js\/booking-source-of-truth\.js/, 'a price change in a registry PR fails');
  assert.match(registryDiffProblem({ ...same, baseCatalog: base, headCatalog: repriced }), /own pull request/, 'also alongside the seasons removal');
  assert.match(registryDiffProblem({ ...same, baseCatalog: head, headCatalog: base }), /own pull request/, 'a seasons list cannot come back');
  assert.equal(registryDiffProblem({ baseRegistry: registry, headRegistry: registry.replace(/\n/g, '\r\n'), baseCatalog: head, headCatalog: repriced }), '', 'a catalog PR that leaves the registry alone is not this check');
}
console.log('PASS G3 registry diff: a registry change that also changes the booking catalog fails; removing the old seasons list is the one exception.');

// ── G5 ──────────────────────────────────────────────────────────────────────
{
  const noPrice = (value, where) => {
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
      assert.doesNotMatch(k, /price|cents|cost/i, `${where}: no ${k} in the app's season`);
      noPrice(v, `${where}.${k}`);
    } else if (typeof value === 'string') assert.ok(!value.includes('$'), `${where}: no $ in "${value}"`);
  };
  for (let day = '2027-01-01'; day <= '2027-12-31'; day = addCalendarDays(day, 1)) {
    for (const lang of ['en', 'es']) noPrice(appSeason(activeCampaign(day), { lang, now: new Date(`${day}T18:00:00Z`) }), `${day} ${lang}`);
  }
}
console.log('PASS G5 app season: no price field and no $ on any day of 2027, in English or Spanish.');

// ── G6 ──────────────────────────────────────────────────────────────────────
{
  const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)
    .filter(rel => /\.(?:js|mjs|html)$/.test(rel) && !/^(?:node_modules|docs|business-artifacts|tests)\//.test(rel) && existsSync(rel));
  const importers = tracked.filter(rel => !/^scripts\/test-[^/]+\.mjs$/.test(rel) && /(?:\bfrom\s*|\bimport\s*\(\s*)['"][^'"]*_campaign-registry(?:\.js)?['"]/.test(read(rel)));
  assert.deepEqual(importers, ['api/_campaigns.js'], 'only api/_campaigns.js reads the registry');
  const MMDD = /['"`](?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])['"`]/;
  const mmddFiles = tracked.filter(rel => /^(?:api|assets\/js)\//.test(rel) && rel !== 'api/_campaign-registry.js' && MMDD.test(read(rel)));
  assert.deepEqual(mmddFiles, [], 'no MM-DD date list outside the registry');
  assert.ok(!('seasons' in catalog), 'the server catalog has no seasons');
  assert.ok(!('seasons' in loadBookingSource(ROOT)), 'the browser catalog has no seasons');
  for (let year = 2026; year <= 2035; year++) {
    const events = seasonalEvents(year);
    assert.ok(!events.some(e => e.kind === 'season' || ['move_in', 'back_to_school', 'post_holiday'].includes(e.key)), `${year}: no season windows in the engagement calendar`);
  }
}
console.log('PASS G6 single reader: only the resolver imports the registry; no MM-DD lists elsewhere; no seasons in the catalog or the engagement calendar.');

// ── G7 ──────────────────────────────────────────────────────────────────────
{
  const problems = [];
  for (const c of CAMPAIGNS) {
    const en = { title: c.title, headline: c.headline, support: c.support, ctaLabel: c.cta.label, cue: c.cue?.text };
    const es = { title: c.es.title, headline: c.es.headline, support: c.es.support, ctaLabel: c.es.ctaLabel, cue: c.cue?.es };
    for (const [lang, fields] of [['en', en], ['es', es]]) {
      for (const p of campaignCopyProblems(fields, { lang })) problems.push(`${c.slug} ${lang} ${p.field}: ${p.message}`);
    }
    for (const field of ['title', 'headline', 'support', 'ctaLabel']) assert.ok(c.es[field], `${c.slug}: Spanish ${field}`);
  }
  assert.deepEqual(problems, [], 'every campaign string passes the copy rules');
  const caught = (text, lang, rule) => assert.ok(campaignCopyProblems({ support: text }, { lang }).some(p => p.rule === rule), `${rule} catches "${text}"`);
  caught('Get your TV mounted before the big game.', 'en', 'before_promise');
  caught('Ready before your guests arrive.', 'en', 'before_promise');
  caught('Mounted before Christmas.', 'en', 'before_promise');
  caught('Lista antes de Navidad.', 'es', 'before_promise');
  caught('Tu TV antes del partido.', 'es', 'before_promise');
  caught('Super Bowl TV mounting.', 'en', 'event_mark');
  caught('Prime Day picks, assembled.', 'en', 'event_mark');
  caught('Cyber Monday TVs, mounted.', 'en', 'event_mark');
  caught('Holiday sale on assembly.', 'en', 'offer');
  caught('20% off TV mounting.', 'en', 'offer');
  caught('Hurry, last chance.', 'en', 'offer');
  caught('Descuento en armado.', 'es', 'offer');
  caught('Oferta de temporada.', 'es', 'offer');
  caught('Rebaja de fiestas.', 'es', 'offer');
  caught('Promoción de año nuevo.', 'es', 'offer');
  caught('Book before spots fill up.', 'en', 'customer_language');
  caught('Travis builds your gifts.', 'en', 'first_person');
  caught('I will mount it for you.', 'en', 'first_person');
  caught('Mounts included with every TV.', 'en', 'hardware');
  caught('Book today because spots are limited.', 'en', 'explains_rule');
  caught('Treadmills from $219.', 'en', 'money');
  caught('Austin playsets, built.', 'en', 'city');
  caught('Gifts, assembled \u{1F381}', 'en', 'emoji');
  // Every completion promise, however it is worded: before, by, in time for, ahead of.
  caught('Your TV mounted before game day.', 'en', 'before_promise');
  caught("Set up before New Year's Day.", 'en', 'before_promise');
  caught('Built before kickoff.', 'en', 'before_promise');
  caught('Mounted in time for Christmas.', 'en', 'before_promise');
  caught('Ready by Christmas morning.', 'en', 'before_promise');
  caught('Ready ahead of the holidays.', 'en', 'before_promise');
  caught('Done by Thanksgiving.', 'en', 'before_promise');
  caught('Tu TV lista a tiempo para Navidad.', 'es', 'before_promise');
  // Spanish: words that start or end on a letter \b does not know (ú, ñ), and
  // the hardware, supply and first-person rules in Spanish.
  caught('Última oportunidad para armar.', 'es', 'offer');
  caught('Es la última oportunidad.', 'es', 'offer');
  caught('Por tiempo limitado.', 'es', 'offer');
  caught('Incluimos el soporte de pared y los tornillos.', 'es', 'hardware');
  caught('Llevamos el soporte para tu TV.', 'es', 'hardware');
  caught('Soporte de pared incluido.', 'es', 'hardware');
  caught('TV montada con soporte incluido.', 'es', 'hardware');
  caught('Quedan pocos lugares.', 'es', 'customer_language');
  caught('Pocos horarios disponibles, reserva ya.', 'es', 'customer_language');
  caught('Yo armo tus regalos.', 'es', 'first_person');
  caught('Mi equipo arma tus regalos.', 'es', 'first_person');
  assert.ok(campaignCopyProblems({ title: 'x'.repeat(33) }).some(p => p.rule === 'length'), 'a long title is caught');
  for (const [text, lang] of [
    ['You see your price before you book.', 'en'], ['Find the stud before drilling.', 'en'], ['Built by a pro who brings the tools.', 'en'],
    ['Your TV on the wall for the big game.', 'en'], ['Ten tu soporte de pared en casa.', 'es'], ['Tu profesional trae las herramientas.', 'es'],
    ['Ten todas las piezas incluidas en la caja a la mano.', 'es'], ['Tu TV en la pared para el gran partido.', 'es'],
  ]) assert.deepEqual(campaignCopyProblems({ support: text }, { lang }), [], `"${text}" is ordinary copy`);
}
console.log('PASS G7 campaign copy: every registry string passes in English and Spanish; the rules catch completion promises (before, by, in time for, ahead of), event marks, offer words, supply words, the founder, hardware, reasons, prices, cities and emoji, the Spanish ones included.');

// ── G8 ──────────────────────────────────────────────────────────────────────
{
  for (let day = '2026-01-01'; day <= '2035-12-31'; day = addCalendarDays(day, 1)) {
    const live = activeCampaign(day);
    const app = appSeason(live, { now: new Date(`${day}T18:00:00Z`) });
    const web = websiteSeason(live, { now: new Date(`${day}T18:00:00Z`) }).campaign;
    assert.equal(app.slug, web.slug, `${day}: the app and the website show one campaign`);
    assert.equal(app.through, web.through, `${day}: one end date`);
    assert.equal(app.title, web.title, `${day}: one name`);
  }
  // The real handlers agree on the boundary days and a sample of ordinary ones.
  const days = ['2026-12-24', '2026-12-25', '2027-01-01', '2027-01-03', '2027-01-04', '2027-01-30', '2027-01-31', '2027-02-13', '2027-02-14',
    '2027-02-21', '2027-02-22', '2027-05-15', '2027-07-06', '2027-09-01', '2027-11-01', '2027-11-24', '2027-11-25', '2027-12-03', '2028-02-29'];
  for (const day of days) {
    const now = new Date(`${day}T18:00:00Z`);
    resetCampaignOverrideMemo();
    let app = null; let web = null;
    await catalogHandler({ method: 'GET', headers: {} }, { setHeader() {}, status() { return this; }, json(b) { app = b; return this; } }, { now, getClient: noClient });
    resetCampaignOverrideMemo();
    await seasonHandler({ method: 'GET', headers: {}, query: {} }, { setHeader() {}, status() { return this; }, json(b) { web = b; return this; } }, { now, getClient: noClient });
    assert.equal(app.season.slug, web.campaign.slug, `${day}: catalog and /api/season agree`);
    assert.equal(app.season.through, web.campaign.through);
    assert.equal(web.day, day);
    // Prices on the website are the catalog's (G9b's half that exists now).
    for (const line of web.campaign.items) {
      const item = campaignItems({ items: [line] }, catalog).items[0]?.item;
      assert.equal(line.price, Number(item.price), `${day}: ${line.name} at the catalog price`);
      assert.equal(new URLSearchParams(line.href.split('?')[1]).get('add'), `${line.service}|${line.name}|1`, 'the chip adds the item through /book?add=');
    }
    assert.equal(web.campaign.items.length, 3, 'three items on the website');
  }
  // The Central day decides on both handlers, at the switch between campaigns.
  for (const [iso, slug] of [
    ['2026-12-25T05:59:59Z', 'holiday-gifts'], ['2026-12-25T06:00:00Z', 'after-christmas'],
    ['2027-07-06T04:59:59Z', 'summer-outdoor'], ['2027-07-06T05:00:00Z', 'back-to-school'],
    ['2027-11-01T04:59:59Z', 'fall-at-home'], ['2027-11-01T05:00:00Z', 'holiday-hosting'],
  ]) {
    const now = new Date(iso);
    resetCampaignOverrideMemo();
    let app = null; let web = null;
    await catalogHandler({ method: 'GET', headers: {} }, { setHeader() {}, status() { return this; }, json(b) { app = b; return this; } }, { now, getClient: noClient });
    resetCampaignOverrideMemo();
    await seasonHandler({ method: 'GET', headers: {}, query: {} }, { setHeader() {}, status() { return this; }, json(b) { web = b; return this; } }, { now, getClient: noClient });
    assert.equal(web.day, centralDay(now), `${iso}: /api/season names the Central day`);
    assert.equal(web.campaign.slug, slug, `${iso}: /api/season shows ${slug}`);
    assert.equal(app.season.slug, slug, `${iso}: the catalog shows ${slug}`);
  }
  // A photo the app's service tiles show is not sent again on the season card.
  const tiles = [...read('api/booking/catalog.js').matchAll(/'(\/images\/real-[^']+)'/g)].map(m => photoStem(m[1]));
  for (const c of CAMPAIGNS.filter(c => c.photo)) {
    const live = activeCampaign(CAMPAIGNS.indexOf(c) >= 0 ? firstDayOf(c.slug) : '2027-01-10');
    const app = appSeason(live, { dropPhotoStems: tiles });
    assert.equal(Boolean(app.photo), !tiles.includes(c.photo.file), `${c.slug}: photo ${tiles.includes(c.photo.file) ? 'left out (a service tile shows it)' : 'sent'}`);
  }
}
function firstDayOf(slug) {
  for (let day = '2027-01-01'; day <= '2027-12-31'; day = addCalendarDays(day, 1)) if (activeCampaign(day).slug === slug) return day;
  throw new Error(`${slug} never shows in 2027`);
}
console.log('PASS G8 surface parity: the app and the website name one campaign, one title and one end date on every day 2026-2035, and switch at the same Central midnight; website prices are the catalog\'s.');

// ── D14 ─────────────────────────────────────────────────────────────────────
{
  const quietly = async (fn) => {
    const { error } = console; console.error = () => {};
    try { return await fn(); } finally { console.error = error; }
  };
  const line = async (iso, deps = {}) => {
    resetCampaignOverrideMemo();
    return quietly(() => seasonPromptLine({ now: new Date(iso), getClient: noClient, ...deps }));
  };
  const eve = await line('2026-12-25T05:59:59Z');
  const day = await line('2026-12-25T06:00:00Z');
  assert.match(eve, /THIS SEASON: Through Dec 24, .* features "Holiday gifts, assembled": Trampoline assembly/, 'the last second of Christmas Eve, Central');
  assert.match(day, /THIS SEASON: Through Jan 3, .* features "Unwrapped gifts, assembled": Trampoline assembly/, 'the first second of Christmas Day, Central');
  assert.match(await line('2027-07-06T04:59:59Z'), /"Grills, patios and move-ins"/, 'daylight time');
  assert.match(await line('2027-07-06T05:00:00Z'), /"Move-in and back to school"/, 'daylight time');
  assert.equal(await line('2027-01-10T18:00:00Z', { resolve: () => { throw new Error('resolver failed'); } }), '', 'a resolver error is no season line');
  assert.equal(await line('2027-01-10T18:00:00Z', { resolve: () => null }), '', 'no campaign, no line');
  // The loader never throws: a broken database is the computed calendar.
  const broken = await line('2027-01-10T18:00:00Z', { getClient: () => { throw new Error('Missing SUPABASE_URL'); } });
  assert.match(broken, /"New year: home gym and office"/);
  for (const text of [eve, day, broken]) {
    assert.deepEqual(findCustomerLanguageViolations(text), [], 'no customer-forbidden term in the season line');
    assert.doesNotMatch(text, /\b(?:discount(?:s|ed)?|sales?|deals?|cheap\w*|bargains?|coupons?|promo\w*|percent|savings?)\b|%/i, 'no offer word for the assistant to repeat');
    assert.doesNotMatch(text, /super\s*bowl|prime\s+day|cyber\s+monday/i);
    assert.ok(text.includes(SEASON_SURFACES));
  }
  // The line names only the surfaces that render the campaign: the website
  // joins when a page reads /api/season (seasonal PR 3), never before.
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.html', 'assets/js/*.js'], { encoding: 'utf8' })
    .split('\n').filter(Boolean).filter(f => existsSync(f));
  const websiteReaders = tracked.filter(f => read(f).includes('/api/season'));
  assert.equal(/website|homepage|site\b/i.test(SEASON_SURFACES), websiteReaders.length > 0,
    websiteReaders.length ? `pages read /api/season (${websiteReaders.join(', ')}): SEASON_SURFACES in api/chat.js must name the website` : 'no page reads /api/season yet, so the assistant must not say the website shows a campaign');
  assert.match(read('api/chat.js'), /system: SYSTEM \+ await seasonPromptLine\(\)/, 'the assistant reads the line on every request');
}
console.log('PASS D14 chat assistant: the season line names the Central day\'s campaign and only the surfaces that show it, carries no offer or forbidden word, and is empty on a resolver error.');

// ── G11 ─────────────────────────────────────────────────────────────────────
{
  const call = async (deps) => {
    resetCampaignOverrideMemo();
    const res = { headers: {}, status(c) { this.code = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.body = b; return this; } };
    const started = Date.now();
    const { error, warn } = console; console.error = () => {}; console.warn = () => {};
    try { await catalogHandler({ method: 'GET', headers: {} }, res, { now: new Date('2027-01-10T18:00:00Z'), ...deps }); } finally { console.error = error; console.warn = warn; }
    return { ...res, ms: Date.now() - started };
  };
  const broken = await call({ getClient: noClient, resolve: () => { throw new Error('resolver failed'); } });
  assert.equal(broken.code, 200, 'the catalog still answers 200');
  assert.equal(broken.body.season, null, 'season: null');
  assert.ok(broken.body.services.length >= 6 && broken.body.slots.length === 6, 'the rest of the catalog is whole');
  const recorded = async () => ({ error: null });
  const hanging = () => ({ from: () => ({ select: () => new Promise(() => {}), insert: recorded }) });
  const slow = await call({ getClient: hanging });
  assert.equal(slow.code, 200);
  assert.ok(slow.ms < 1000, `an overrides read that never answers costs ${slow.ms} ms`);
  assert.equal(slow.body.season?.slug, 'new-year', 'with the computed dates');
  const throwing = await call({ getClient: () => { throw new Error('Missing SUPABASE_URL'); } });
  assert.equal(throwing.body.season?.slug, 'new-year');
  const rejected = await call({ getClient: () => ({ from: () => ({ select: async () => { throw new Error('socket hang up'); }, insert: recorded }) }) });
  assert.equal(rejected.body.season?.slug, 'new-year');
  resetCampaignOverrideMemo();
  const res = { status(c) { this.code = c; return this; }, setHeader() {}, json(b) { this.body = b; return this; } };
  const started = Date.now();
  const { warn } = console; console.warn = () => {};
  try { await seasonHandler({ method: 'GET', headers: {} }, res, { now: new Date('2027-01-10T18:00:00Z'), getClient: hanging }); } finally { console.warn = warn; }
  assert.ok(Date.now() - started < 1000 && res.body.campaign?.slug === 'new-year', '/api/season too');
  assert.match(read('api/booking/catalog.js'), /\} catch \(error\) \{\n\s+console\.error\('\[catalog\] season left out:'/, 'the season call is wrapped');
  // /api/season: a resolver error is campaign: null that no cache keeps.
  resetCampaignOverrideMemo();
  const web = { headers: {}, status(c) { this.code = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.body = b; return this; } };
  const { error } = console; console.error = () => {};
  try {
    await seasonHandler({ method: 'GET', headers: {}, query: {} }, web, { now: new Date('2027-01-10T18:00:00Z'), getClient: noClient, resolve: () => { throw new Error('resolver failed'); } });
  } finally { console.error = error; }
  assert.equal(web.code, 200, '/api/season still answers 200');
  assert.equal(web.body.campaign, null, 'campaign: null');
  assert.equal(web.body.day, '2027-01-10');
  assert.equal(web.headers['Cache-Control'], 'no-store', 'an error answer is never cached');
}
console.log('PASS G11 booking path: a resolver error is season: null in a 200 catalog and campaign: null with no-store on /api/season; a stuck overrides read costs under a second.');

// ── G12 ─────────────────────────────────────────────────────────────────────
{
  const parse = header => Object.fromEntries(header.split(',').map(p => p.trim().split('=')).map(([k, v]) => [k, v === undefined ? true : Number(v)]));
  const check = (now, validUntil = null) => {
    const cc = parse(seasonCacheControl(now, validUntil));
    let boundary = Math.floor((nextCentralMidnight(now).getTime() - now.getTime()) / 1000);
    if (validUntil) boundary = Math.min(boundary, Math.floor((validUntil.getTime() - now.getTime()) / 1000));
    assert.ok(cc.public === true, 'public');
    assert.ok(cc['max-age'] <= Math.min(60, boundary), `${now.toISOString()}: max-age ${cc['max-age']} within ${boundary}s`);
    assert.ok(cc['s-maxage'] <= Math.min(900, boundary), `${now.toISOString()}: s-maxage ${cc['s-maxage']} within ${boundary}s`);
    assert.ok(cc['s-maxage'] + cc['stale-while-revalidate'] <= Math.max(boundary, 0), `${now.toISOString()}: nothing served stale past the boundary`);
    assert.ok(cc['max-age'] + cc['stale-while-revalidate'] <= Math.max(boundary, 0), `${now.toISOString()}: not in the browser either`);
    if (boundary <= 16 * 60) assert.equal(cc['stale-while-revalidate'], 0, `${now.toISOString()}: no stale copy inside 16 minutes`);
    assert.equal(cc['stale-if-error'], cc['stale-while-revalidate'], 'stale-if-error capped the same way');
  };
  // Every minute of the last 20 before midnight, and the hours around it, on
  // an ordinary night and both nights the clocks change.
  for (const night of ['2026-12-24', '2027-03-13', '2027-11-06']) {
    const midnight = nextCentralMidnight(new Date(`${night}T18:00:00Z`)).getTime();
    for (let s = -3 * 3600; s < 600; s += 60) check(new Date(midnight + s * 1000));
  }
  assert.equal(nextCentralMidnight(new Date('2027-11-06T12:00:00Z')).toISOString(), '2027-11-07T05:00:00.000Z', 'fall-back night: midnight is still CDT');
  assert.equal(nextCentralMidnight(new Date('2027-03-13T12:00:00Z')).toISOString(), '2027-03-14T06:00:00.000Z', 'spring-forward night: midnight is still CST');
  // A date line caps the cache at its own cutoff.
  const now = new Date('2026-12-24T14:50:00Z');
  check(now, new Date('2026-12-24T15:00:00Z'));
  assert.equal(seasonCacheControl(now, new Date('2026-12-24T15:00:00Z')), 'public, max-age=60, s-maxage=600, stale-while-revalidate=0, stale-if-error=0');
  // Through the handler: the header follows the cue, and query strings change nothing.
  const run = async (req) => {
    resetCampaignOverrideMemo();
    const res = { headers: {}, status(c) { this.code = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.body = b; return this; } };
    await seasonHandler({ method: 'GET', headers: {}, ...req }, res, { now, getClient: noClient });
    return res;
  };
  const plain = await run({ query: {}, url: '/api/season' });
  assert.equal(plain.body.campaign.cue, 'Christmas is Friday, Dec 25.');
  assert.equal(plain.headers['Cache-Control'], 'public, max-age=60, s-maxage=600, stale-while-revalidate=0, stale-if-error=0');
  const travel = await run({ query: { day: '2027-07-04', now: '2027-07-04' }, url: '/api/season?day=2027-07-04&now=2027-07-04' });
  assert.deepEqual(travel.body, plain.body, 'the query string is ignored');
  assert.equal((await run({ method: 'POST' })).code, 405);
}
console.log('PASS G12 cache: max-age and s-maxage never pass the Central midnight or the date line, nothing stale inside 16 minutes, clock-change nights included, query strings ignored.');

// ── G14 ─────────────────────────────────────────────────────────────────────
{
  const server = read('api/_attribution.js');
  const browser = read('assets/js/attribution.js');
  const quoted = text => [...text.replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map(m => m[1]);
  const serverSources = quoted(server.slice(server.indexOf('const UTM_SOURCES = new Set(['), server.indexOf(']);', server.indexOf('const UTM_SOURCES'))));
  const serverMedia = quoted(server.slice(server.indexOf('const UTM_MEDIA = new Set(['), server.indexOf(']);', server.indexOf('const UTM_MEDIA'))));
  const browserSources = quoted(browser.match(/result\.utmSource = \[([^\]]+)\]\.indexOf\(source\)/)[1]);
  const browserMedia = quoted(browser.match(/result\.utmMedium = \[([^\]]+)\]\.indexOf\(medium\)/)[1]);
  assert.deepEqual([...browserSources].sort(), [...serverSources].sort(), 'one source list');
  assert.deepEqual([...browserMedia].sort(), [...serverMedia].sort(), 'one medium list');
  const serverPrefix = server.match(/const CAMPAIGN_PREFIX = \/\^\(\?:([^)]+)\)/)[1];
  const browserPrefix = browser.match(/result\.utmCampaign = result\.utmSource && \(\/\^\(\?:([^)]+)\)/)[1];
  assert.equal(browserPrefix, serverPrefix, 'one campaign prefix list');
  assert.ok(serverPrefix.split('|').includes('season'), 'season campaigns are accepted');
  const serverPromotion = server.match(/const PROMOTION = (\/.+\/);/)[1];
  const browserPromotion = browser.match(/var PROMOTION = (\/.+\/);/)[1];
  assert.equal(browserPromotion, serverPromotion, 'one promotion pattern');

  // The server keeps a known campaign tap and drops the rest.
  const clean = value => cleanAcquisitionAttribution(value);
  assert.equal(clean({ promotion: 'season_band:after-christmas' }).promotion, 'season_band:after-christmas', 'a booking keeps its campaign tap');
  for (const slot of ['season_band', 'book_row', 'gift_page', 'season']) assert.equal(clean({ promotion: `${slot}:big-game` }).promotion, `${slot}:big-game`);
  for (const bad of ['season_band:no-such-campaign', 'banner:after-christmas', 'season_band:', 'season_band:After Christmas', 'x'.repeat(90), 42, null]) {
    assert.equal(clean({ promotion: bad }).promotion, undefined, `${String(bad).slice(0, 30)} is dropped`);
  }
  assert.equal(clean({ promotion: ' SEASON_BAND:after-christmas ' }).promotion, 'season_band:after-christmas', 'case and spaces are normalised');
  assert.equal(clean({ utmSource: 'facebook', utmMedium: 'social', utmCampaign: 'season_after-christmas' }).utmCampaign, 'season_after-christmas');
  assert.equal(clean({ utmSource: 'google', utmMedium: 'organic', utmCampaign: 'gbp_season_after-christmas' }).utmCampaign, 'gbp_season_after-christmas');
  assert.equal(clean({ utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'season_holiday-gifts' }).utmCampaign, 'season_holiday-gifts');
  assert.equal(clean({ landingPath: '/holiday-gift-assembly' }).landingPath, '/holiday-gift-assembly');
  assert.equal(clean({ landingPath: '/holiday-gift-assembly.html' }).landingPath, '/holiday-gift-assembly');
  assert.equal(clean({ utmSource: 'facebook', utmMedium: 'social', utmCampaign: 'offer' }).utmCampaign, 'offer', 'existing campaigns are still kept');

  // The browser: notePromotion is consent-gated, and capture() carries it.
  const page = ({ consent = 'accepted' } = {}) => {
    const values = new Map(); const local = new Map(consent ? [['cookie-consent', consent]] : []);
    const store = map => ({ getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) });
    const context = vm.createContext({
      URL, URLSearchParams, console,
      location: new URL('https://www.assembleatease.com/'),
      document: { readyState: 'complete', referrer: '', querySelector: () => ({ href: 'https://www.assembleatease.com/' }), addEventListener() {} },
      navigator: {}, localStorage: store(local), sessionStorage: store(values),
    });
    context.window = context;
    vm.runInContext(browser, context);
    return { api: context.AAEAcquisition, session: values };
  };
  const yes = page();
  assert.equal(yes.api.notePromotion('season_band:after-christmas'), true);
  assert.equal(yes.api.capture().promotion, 'season_band:after-christmas', 'the next booking carries the tap');
  assert.equal(yes.api.notePromotion('season_band:after christmas'), false, 'a malformed value is refused');
  assert.equal(yes.api.capture().promotion, 'season_band:after-christmas', 'the last good tap stays');
  assert.equal(yes.api.notePromotion('book_row:big-game'), true);
  assert.equal(yes.api.capture().promotion, 'book_row:big-game', 'the last tap wins');
  yes.api.clear();
  assert.equal(yes.api.capture().promotion, undefined, 'clear() forgets it');
  const no = page({ consent: 'declined' });
  assert.equal(no.api.notePromotion('season_band:after-christmas'), false, 'nothing is kept without consent');
  assert.equal(no.api.capture().promotion, undefined);
  assert.equal(no.session.size, 0, 'and nothing is stored');
}
console.log('PASS G14 attribution: one source, medium, campaign and promotion list in both files; season campaigns and the gift page kept; a campaign tap survives the server and an unknown one does not; the browser keeps it only with consent.');

// ── Wiring ──────────────────────────────────────────────────────────────────
{
  const pkg = JSON.parse(read('package.json'));
  const recent = pkg.scripts['test:launch:recent'].split(' && ');
  for (const guard of ['node scripts/test-campaign-calendar.mjs', 'node scripts/test-campaign-registry.mjs']) assert.ok(recent.includes(guard), `${guard} runs in test:launch:recent`);
  assert.ok(pkg.scripts['test:launch'].includes('test:launch:recent'), 'which test:launch runs');
  assert.equal(pkg.scripts['test:launch'].length, 8123, 'test:launch itself is untouched');
  const workflow = read('.github/workflows/guards.yml');
  const step = workflow.slice(workflow.indexOf('- name: Campaign registry leaves the booking catalog alone'));
  assert.match(step, /^- name: Campaign registry leaves the booking catalog alone\n\s+if: github\.event_name == 'pull_request'/, 'the G3 step runs on pull requests');
  assert.match(step.split('\n      - name:')[0], /node scripts\/check-campaign-registry-diff\.mjs --base "origin\/\$\{BASE_REF\}"/, 'against the base branch');
}
console.log('PASS wiring: both campaign guards run in test:launch:recent; the registry diff check runs on every pull request.');

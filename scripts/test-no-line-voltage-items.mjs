#!/usr/bin/env node
// No line-voltage electrical work is sold (owner decision 2026-10-18, backlog
// P0 LICENSE-REGULATED-SERVICES). Smart home services are battery-powered,
// plug-in and low-voltage. Smart switches, smart dimmers, the hardwired
// floodlight camera and outdoor smart lighting fixtures were taken out of the
// catalog on 2026-12-23 (branch fix/remove-line-voltage-items).
//
// Fails when:
//   - the catalog the browser loads, the catalog the server prices against, or
//     the catalog the customer app is sent offers a line-voltage item (in a
//     service, a bundle or a recommendation), by any obvious name, or a
//     seasonal campaign (api/_campaign-registry.js) features or names one;
//   - the checkout engine prices one of the removed item names instead of
//     refusing it with a plain reason;
//   - a customer page, llms.txt, a blog post, or the copy that generates them
//     puts a price beside a line-voltage item, in one sentence or in one
//     table row, list item or offer card;
//   - a smart home page, or what the generator writes for it, says switches,
//     dimmers or floodlights at all, priced or not;
//   - the quote agent or the social post check stops treating switches,
//     dimmers, fixtures, fans and floodlights as work we do not do;
//   - the low-voltage doorbell replacement, the cameras or the smart locks
//     disappear with them (the owner kept those).
//
// Historical bookings keep their item names; nothing here reads or changes them.

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { loadBookingSource } from './lib/catalog-prices.mjs';
import { ALL_TEXAS_CITIES } from './lib/texas-cities.mjs';
import { SERVICES, AUSTIN, applyFlagshipToPage } from './build-flagship-service-pages.mjs';
import { getBookingCatalog, calculateBookingPricing } from '../api/_pricing.js';
import { unavailableItemsMessage } from '../api/booking/_checkout.js';
import { findClaimViolations } from '../api/_social-claims.js';
import { quoteSystemPrompt, triageSystemPrompt } from '../api/_quote-agent.js';
import { CAMPAIGNS } from '../api/_campaign-registry.js';

const ROOT = process.cwd();
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

// The item names removed on 2026-12-23, with the prices they were sold at.
const REMOVED = [
  { service: 'Smart Home', name: 'Smart switch install (per switch)', price: 89 },
  { service: 'Smart Home', name: 'Smart dimmer install (per switch)', price: 99 },
  { service: 'Smart Home', name: 'Floodlight camera (hardwired replacement)', price: 169 },
  { service: 'Smart Home', name: 'Outdoor smart lighting (per fixture)', price: 109 },
];

// Line-voltage work as customer copy names it: switches, dimmers, floodlights,
// light fixtures and fans, outdoor and landscape lighting, outlets. A plain
// "switch" (the Nintendo console, "switch services", "switch the system off")
// and the low-voltage doorbell are not.
const LINE_VOLTAGE = [
  /\bsmart\s+(?:light\s+)?switch(?:es)?\b/i,
  /\blight\s+switch(?:es)?\b/i,
  /\bswitches\b/i,
  /\bswitch(?:es)?\s+install/i,
  /\binstall\w*\s+(?:(?:an?|new|the)\s+)*(?:smart\s+)?(?:light\s+)?switch(?:es)?\b/i,
  /\b(?:lutron|caseta)\b/i,
  /\bdimmers?\b/i,
  /\bflood\s?lights?\b/i,
  /\b(?:outdoor|exterior)\s+(?:smart\s+)?light(?:s|ing)?\b/i,
  /\b(?:landscape|porch|pendant|security)\s+light(?:s|ing)?\b/i,
  /\b(?:hard-?wired|wired)\s+(?:outdoor\s+|smart\s+)?(?:light|lighting|fixture)s?\b/i,
  /\blight(?:ing)?\s+fixtures?\b/i,
  /\bper\s+fixture\b/i,
  /\b(?:chandeliers?|sconces?)\b/i,
  /\bceiling\s+fans?\b/i,
  /\b(?:outlet|receptacle)s?\s+(?:install|replace)/i,
  /\binstall\w*\s+(?:(?:an?|new|the)\s+)*(?:outlet|receptacle)s?\b/i,
];
const isLineVoltage = (text) => LINE_VOLTAGE.some((re) => re.test(String(text || '')));

// A catalog line is held to a stricter test: no catalog item, bundle line or
// recommendation may carry any of these words at all. The one hardwired item
// left is the doorbell, which runs on a low-voltage (Class 2) transformer.
const CATALOG_TOKEN = /\b(?:switch(?:es)?|dimmers?|flood\s?lights?|fixtures?|outlets?|receptacles?|ceiling\s+fans?|chandeliers?|sconces?|pendants?|lutron|caseta|wired|wiring|electrical|line[- ]voltage)\b/i;
const HARDWIRED_KEPT = new Set(['Smart doorbell (hardwired replacement)']);
const isLineVoltageCatalogText = (text, itemName) => {
  const value = String(text || '');
  if (isLineVoltage(value) || CATALOG_TOKEN.test(value)) return true;
  return /\bhard-?wired\b/i.test(value) && !HARDWIRED_KEPT.has(itemName);
};

// The smart home pages may not say these at all, priced or not.
const SMART_HOME_WORDS = /\b(?:switch(?:es)?|dimmers?|flood\s?lights?)\b/i;

// Kept on purpose: a doorbell runs on a low-voltage (Class 2) transformer, and
// the owner chose the Easer-holds-the-license model for cameras and locks.
const KEPT = [
  'Smart doorbell (hardwired replacement)',
  'Smart doorbell — wireless / battery-powered',
  'Indoor security camera (plug-in)',
  'Indoor camera (mount + cable manage)',
  'Outdoor camera — eave / soffit mount',
  'Outdoor camera — brick / concrete',
  'Camera system — 2 cameras',
  'Camera system — 4 cameras',
  'Camera system — 6+ cameras',
  'NVR / DVR setup + camera config',
  'Smart lock — deadbolt replacement',
  'Smart lock — lever handle',
  'Smart lock + deadbolt combo',
];

// The old smart home FAQ answer, which ran on all 54 smart home pages.
const OLD_FAQ = 'Thermostats, video doorbells, cameras, smart locks, plugs, switches and hubs. If it connects to an app, we can usually mount it, wire it, and set it up.';

// ── The detectors must be able to fail ─────────────────────────────────────
for (const bad of [
  ...REMOVED.map((item) => item.name),
  OLD_FAQ,
  'Smart switches are $89 each, dimmers $99',
  'A floodlight camera that replaces a wired fixture is $169.',
  'Light switch install', 'Ceiling fan installation', 'Install a new outlet',
  'Lutron Caseta switch', 'Exterior lighting (per fixture)', 'Porch light install',
  'Pendant light install', 'Landscape lighting', 'Motion-sensor security light',
  'Wired floodlight camera', 'Outdoor smart lights', 'Smart Switch (per switch)',
]) assert.ok(isLineVoltage(bad), `the detector catches "${bad}"`);
for (const good of [
  ...KEPT,
  'LED strip lighting — per 10 ft run', 'Smart plug install + setup (per 2 plugs)',
  'Smart bulb install + app setup (per room, up to 4 bulbs)', 'Smart garage door opener / controller',
  'Switch services in this visit.', 'Replacing a hardwired doorbell is $119.',
  'Nintendo Switch console stand', 'connected lighting', 'Switch the system off at the thermostat',
  'That can make the system switch on and off unexpectedly.',
  'The work uses existing low-voltage wiring, such as doorbell and thermostat wires; new circuits or outlets are for a licensed electrician.',
  'Thermostats, video doorbells, cameras, smart locks, garage door controllers, smart plugs, smart bulbs, sensors, Wi-Fi routers and hubs. We mount each device and set it up in its app.',
]) assert.ok(!isLineVoltage(good), `the detector leaves "${good}" alone`);
for (const bad of ['Smart Switch (per switch)', 'Dimmer kit', 'Light fixture swap', 'Outlet upgrade', 'Hardwired floodlight cam', 'Wired security light', 'Hardwired doorbell camera combo'])
  assert.ok(isLineVoltageCatalogText(bad, bad), `the catalog check catches "${bad}"`);
for (const good of KEPT) assert.ok(!isLineVoltageCatalogText(good, good), `the catalog check keeps "${good}"`);
assert.ok(SMART_HOME_WORDS.test(OLD_FAQ), 'the smart home page check catches the old FAQ answer');

// ── 1-3. Every catalog ─────────────────────────────────────────────────────
// Every string a catalog item carries that a customer may read or that links it.
function itemStrings(item) {
  return [item.name, item.recoLabel, item.recoWhy, ...(item.appliesTo || []), ...(item.tags || [])];
}

function offeredLineVoltage(source, label) {
  const found = [];
  for (const [service, groups] of Object.entries(source.subcategories || {})) {
    for (const group of groups || []) {
      if (isLineVoltageCatalogText(group.group, '')) found.push(`${label} ${service} group: ${group.group}`);
      for (const item of group.items || []) {
        if (itemStrings(item).some((text) => isLineVoltageCatalogText(text, item.name))) found.push(`${label} ${service} > ${group.group}: ${item.name}`);
      }
    }
  }
  for (const bundle of source.bundles || []) {
    for (const line of [...(bundle.included || []), ...(bundle.optionalAddons || [])]) {
      if (isLineVoltageCatalogText(line.name, line.name)) found.push(`${label} bundle ${bundle.slug}: ${line.name}`);
    }
    for (const text of [bundle.name, bundle.outcome, bundle.seoTitle, bundle.seoDescription]) {
      if (isLineVoltage(text)) found.push(`${label} bundle ${bundle.slug} copy: ${text}`);
    }
  }
  return found;
}

// Seasonal campaigns: the registry the app's season card and the website read.
function campaignLineVoltage() {
  const found = [];
  for (const campaign of CAMPAIGNS) {
    const words = [campaign.title, campaign.headline, campaign.support, campaign.cta?.label, campaign.cue?.text,
      campaign.es?.title, campaign.es?.headline, campaign.es?.support, campaign.cue?.es];
    for (const text of words) if (text && isLineVoltage(text)) found.push(`campaign ${campaign.slug} copy: ${text}`);
    for (const line of campaign.items || []) {
      if (isLineVoltageCatalogText(line.name, line.name)) found.push(`campaign ${campaign.slug}: ${line.name}`);
    }
  }
  return found;
}

function catalogNames(source) {
  const names = new Map();
  for (const [service, groups] of Object.entries(source.subcategories || {})) {
    for (const group of groups || []) for (const item of group.items || []) names.set(item.name, { service, ...item });
  }
  return names;
}

// 1. The browser catalog, evaluated the way book.html loads it.
const browser = loadBookingSource(ROOT);
assert.deepEqual(offeredLineVoltage(browser, 'browser catalog'), [], 'the booking page offers no line-voltage item');

// 2. The catalog the server prices against (api/_pricing.js).
const server = getBookingCatalog();
assert.deepEqual(offeredLineVoltage(server, 'server catalog'), [], 'the server prices no line-voltage item');
assert.ok(!('seasons' in server), 'seasonal picks live in the campaign registry, not the pricing catalog');
assert.ok(CAMPAIGNS.length >= 11, `the campaign registry is read (${CAMPAIGNS.length} campaigns)`);
assert.deepEqual(campaignLineVoltage(), [], 'no seasonal campaign features or names a line-voltage item');

// 3. The catalog the customer app is sent (GET /api/booking/catalog).
{
  const { default: handler } = await import('../api/booking/catalog.js');
  const res = { status(c) { this.code = c; return this; }, setHeader() {}, json(b) { this.body = b; return this; } };
  await handler({ method: 'GET' }, res);
  assert.equal(res.code, 200);
  const shipped = res.body.services.flatMap((s) => s.groups.flatMap((g) => g.items.map((i) => ({ label: `${s.name} > ${g.name}: ${i.name}`, name: i.name }))));
  assert.ok(shipped.length > 100, `the app catalog has items (${shipped.length})`);
  assert.deepEqual(shipped.filter((i) => isLineVoltageCatalogText(i.name, i.name)).map((i) => i.label), [], 'the customer app is sent no line-voltage item');
  // Spread: these arrays come from the catalog's sandbox, another realm.
  const bundled = [...(res.body.bundles || [])].flatMap((b) => [...b.included].map((l) => l.name));
  assert.deepEqual([...bundled.filter((name) => isLineVoltageCatalogText(name, name))], [], 'no bundle the app shows includes a line-voltage item');
  assert.deepEqual([...(res.body.season?.items || [])].map((l) => l.name).filter((name) => isLineVoltageCatalogText(name, name)), [], 'no season pick is line-voltage');
}
console.log('PASS catalogs: the booking page, the server, the customer app and the seasonal campaigns offer no line-voltage item');

// 4. A new booking that names a removed item is refused, in plain words.
for (const item of REMOVED) {
  const pricing = calculateBookingPricing({
    services: [item.service],
    itemsByService: { [item.service]: [{ name: item.name, qty: 1 }] },
    zip: '78701',
  });
  assert.deepEqual(pricing.invalidItems, [`${item.service}: ${item.name}`], `${item.name} is refused at checkout`);
  assert.equal(pricing.itemSubtotalCents, 0, `${item.name} is not priced`);
  assert.equal(unavailableItemsMessage(pricing.invalidItems), `${item.name} is no longer offered. Remove it to continue.`,
    'the customer is told which item and what to do, nothing else');
}
{
  const booking = read('api/booking.js');
  assert.match(booking, /if \(pricing\.invalidItems\.length\) \{\s*return res\.status\(400\)\.json\(\{\s*error: unavailableItemsMessage\(pricing\.invalidItems\),\s*code: 'ITEMS_UNAVAILABLE'/,
    'api/booking.js refuses a cart with an item the catalog does not have before any card step');
}
console.log('PASS checkout: a removed item name is refused with "<item> is no longer offered. Remove it to continue."');

// 5. What the owner kept is still sold, and priced by the server.
{
  const names = catalogNames(server);
  const browserNames = catalogNames(browser);
  for (const name of KEPT) {
    const item = names.get(name);
    assert.ok(item && browserNames.has(name), `${name} is still in the catalog`);
    assert.equal(item.service, 'Smart Home', `${name} stays under Smart Home`);
    const pricing = calculateBookingPricing({ services: ['Smart Home'], itemsByService: { 'Smart Home': [{ name, qty: 1 }] }, zip: '78701' });
    assert.deepEqual(pricing.invalidItems, [], `${name} still books`);
    assert.ok(pricing.itemSubtotalCents > 0, `${name} is still priced`);
  }
}
console.log(`PASS kept: the hardwired doorbell replacement, ${KEPT.filter((n) => /camera|NVR/i.test(n)).length} camera items and 3 smart lock items still book`);

// ── 6. No page prices a line-voltage item ──────────────────────────────────
// A price counts as beside an item when both sit in one sentence, or in one
// small element (a table row, a list item, an offer card: anything whose text
// is a line or two). Any JSON-LD that names one fails, priced or not.
const decode = (text) => text
  .replace(/&#36;|&dollar;/g, '$').replace(/&nbsp;|&#160;/g, ' ')
  .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&rsquo;|&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&');
const PRICE = /\$\s?\d/;
const SMALL_ELEMENT = 240;
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q', 's', 'samp',
  'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'del', 'ins', 'label', 'output', 'font']);

// The visible text of a page, with a line break at every block boundary, and the
// text of every small element. Scripts, styles and comments are not text.
function htmlText(html) {
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, '\n');
  let text = '';
  const stack = [];
  const small = [];
  const close = (el) => { if (text.length - el.start <= SMALL_ELEMENT * 2) small.push(text.slice(el.start).replace(/\s+/g, ' ').trim()); };
  for (const [token, rawName] of src.matchAll(/<\/?([a-zA-Z][\w:-]*)\b[^>]*>|[^<]+|</g)) {
    if (!rawName) { text += decode(token); continue; }
    const name = rawName.toLowerCase();
    if (!INLINE.has(name)) text += '\n';
    if (token[1] === '/') {
      const at = stack.map((el) => el.name).lastIndexOf(name);
      while (at !== -1 && stack.length > at) close(stack.pop());
    } else if (!VOID.has(name) && !token.endsWith('/>')) {
      stack.push({ name, start: text.length });
    }
  }
  while (stack.length) close(stack.pop());
  return { text, small: small.filter((value) => value.length <= SMALL_ELEMENT) };
}

function pricedLines(rel, text) {
  return text.split(/\n|(?<=[.!?])\s+/)
    .filter((segment) => isLineVoltage(segment) && PRICE.test(segment))
    .map((segment) => `${rel}: ${segment.trim().slice(0, 160)}`);
}

function pricedMentions(rel, raw) {
  const found = [];
  if (/\.html$/.test(rel)) {
    const { text, small } = htmlText(raw);
    found.push(...pricedLines(rel, text));
    for (const value of small) if (isLineVoltage(value) && PRICE.test(value)) found.push(`${rel}: ${value.slice(0, 160)}`);
    for (const [, content] of raw.matchAll(/<meta\b[^>]*\bcontent="([^"]*)"/gi)) found.push(...pricedLines(`${rel} (meta)`, decode(content)));
  } else {
    found.push(...pricedLines(rel, decode(raw.replace(/<[^>]+>/g, '\n'))));
  }
  for (const block of raw.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || []) {
    if (isLineVoltage(decode(block))) found.push(`${rel}: JSON-LD names a line-voltage item`);
  }
  return [...new Set(found)];
}

// The page check must be able to fail, on the shapes a price list takes.
for (const fixture of [
  '<table><tr><td>Smart switch install</td><td>$89</td></tr></table>',
  '<div class="offer"><span class="n">Smart dimmer install</span><span class="p">$99</span></div>',
  '<div class="card"><div class="n">Outdoor smart lighting</div><div class="p">$109</div></div>',
  '<ul><li>Ceiling fan install <strong>$129</strong></li></ul>',
  '<p>Smart switches are <strong>$89</strong> each.</p>',
  '<meta name="description" content="Smart switch install from &#36;89."/>',
  `<script type="application/ld+json">{"@type":"FAQPage","text":"${OLD_FAQ}"}</script>`,
]) assert.ok(pricedMentions('fixture.html', fixture).length, `the page check catches ${fixture}`);
for (const fixture of [
  '<table><tr><td>Smart bulb install</td><td>$69</td></tr><tr><td>Smart plug install</td><td>$69</td></tr></table>',
  '<div class="card"><div class="n">Smart doorbell (hardwired replacement)</div><div class="p">$119</div></div>',
  `<section><h2>Lighting</h2><p>Ceiling fans need a separate visit.</p><p>${'Bring the device and everything from its box. '.repeat(6)}</p><p>Smart bulbs are $69.</p></section>`,
  '<p>Switch services in this visit.</p><p>$89 total</p>',
]) assert.deepEqual(pricedMentions('fixture.html', fixture), [], `the page check leaves ${fixture} alone`);

const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
const INTERNAL = /^(?:owner|assembler|docs|business-artifacts|tests|tmp|node_modules|\.claude|\.github)\//;
const customerFiles = tracked.filter((rel) => (
  (/\.html$/.test(rel) && !INTERNAL.test(rel))
  || rel === 'llms.txt' || rel === 'llms-full.txt'
  || /^blog\/data\/[^/]+\.json$/.test(rel)
)).filter((rel) => existsSync(join(ROOT, rel)));
const copySources = [
  'scripts/build-flagship-service-pages.mjs',
  'scripts/generate-location-pages.js',
  'scripts/generate-llms.mjs',
  'scripts/cleanup-blog-pages.mjs',
  'scripts/lib/blog-article-page.mjs',
  'api/chat.js',
  'api/_public-facts.js',
].filter((rel) => existsSync(join(ROOT, rel)));
assert.ok(customerFiles.length > 300, `customer pages found (${customerFiles.length})`);

const priced = [...customerFiles, ...copySources].flatMap((rel) => pricedMentions(rel, read(rel)));
assert.deepEqual(priced, [], 'no customer page or page-copy source prices a line-voltage item');
console.log(`PASS pages: ${customerFiles.length} customer pages and ${copySources.length} copy sources price no line-voltage item`);

// ── 7. The smart home pages say nothing about switches, dimmers or floodlights ──
// Checked on each committed page and on what the generator writes for it now,
// so a sentence added to the generator fails before anyone regenerates.
{
  const cfg = SERVICES.find((service) => service.prefix === 'smart-home-installation');
  assert.ok(cfg, 'the smart home page config exists');
  const configText = JSON.stringify(cfg);
  assert.doesNotMatch(configText, SMART_HOME_WORDS, 'the smart home page config names no switch, dimmer or floodlight');
  assert.ok(!isLineVoltage(configText), 'the smart home page config names no line-voltage work');

  const citiesByName = new Map(ALL_TEXAS_CITIES.map((city) => [city.name, city.slug]));
  const pages = tracked.filter((rel) => /^smart-home-installation-[a-z0-9-]+-tx\.html$/.test(rel));
  assert.ok(pages.length >= 54, `smart home pages found (${pages.length})`);
  // Page text, attributes and JSON-LD; not scripts or styles.
  const outside = (html) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<script\b(?![^>]*application\/ld\+json)[\s\S]*?<\/script\s*>/gi, '');
  const mentions = [];
  for (const rel of pages) {
    const slug = rel.slice('smart-home-installation-'.length, -'-tx.html'.length);
    const html = read(rel);
    let city = AUSTIN;
    if (slug !== 'austin') {
      const source = ALL_TEXAS_CITIES.find((entry) => entry.slug === slug);
      assert.ok(source, `${rel} is a known Texas city`);
      let nearby = (source.nearby || []).filter((name) => citiesByName.has(name)).slice(0, 4);
      const linksAreNearby = nearby.length > 0;
      if (!linksAreNearby) nearby = ['Austin', 'San Antonio', 'Houston', 'Dallas', 'Fort Worth'].filter((name) => name !== source.name).slice(0, 4);
      city = { ...source, citySlug: slug, linksAreNearby, nearby: nearby.map((name) => ({ name, slug: citiesByName.get(name) })) };
    }
    for (const [label, page] of [['page', html], ['generator output', applyFlagshipToPage(html, cfg, city)]]) {
      const match = decode(outside(page)).match(SMART_HOME_WORDS);
      if (match) mentions.push(`${rel} (${label}): "${match[0]}"`);
      else if (isLineVoltage(htmlText(page).text)) mentions.push(`${rel} (${label}): names line-voltage work`);
    }
  }
  assert.deepEqual(mentions, [], 'no smart home page says switches, dimmers or floodlights');
  console.log(`PASS smart home pages: ${pages.length} pages and the generator's output for each name no switch, dimmer or floodlight`);
}

// ── 8. The booking search has no words left for the removed items ─────────
// (scripts/test-catalog-search.mjs fails on a key that matches no item.)
{
  const search = read('assets/js/catalog-search.js');
  assert.doesNotMatch(search, /\[\[[^\]]*'(?:switch|dimmer|floodlight)'/, 'no search key points at a removed item');
}

// ── 9. A request for the work is out of scope, and no post offers it ───────
{
  for (const [label, prompt] of [['quote', quoteSystemPrompt()], ['triage', triageSystemPrompt()]]) {
    assert.match(prompt, /- out_of_scope: work we do not do, for example repairs, plumbing, electrical wiring \(light switches, dimmers, light fixtures, ceiling fans, new outlets, hardwired floodlights\)/,
      `the ${label} prompt names switches, dimmers, fixtures, fans, outlets and floodlights as work we do not do`);
  }
  for (const text of ['We install smart switches and dimmers.', 'Ceiling fan and light fixture installs this week.', 'Floodlight installs at your home.'])
    assert.ok(findClaimViolations(text).some((v) => v.code === 'electrical_work'), `a social post offering "${text}" is blocked`);
  for (const text of ['A smart lock that replaces the deadbolt is set up in its app before we leave.', 'Smart bulbs and plugs, set up in one visit.'])
    assert.deepEqual(findClaimViolations(text), [], `a social post about "${text}" may go out`);
}
console.log('PASS scope: the quote agent treats switches, dimmers, fixtures, fans and floodlights as out of scope; social posts cannot offer them');

console.log('PASS no line-voltage items: removed from every catalog, refused at checkout, unpriced on every page; doorbell, cameras and locks kept');

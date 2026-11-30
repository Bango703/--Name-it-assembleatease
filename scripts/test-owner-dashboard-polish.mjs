#!/usr/bin/env node
// Owner dashboard audit (owner, 2026-11-27: "i need a full audit on dashboard.
// layout, duplicates and everything ... see if dashbaord looks professional").
// Locks the fixes from that audit:
//   - one Refresh per screen (the header one reloads the screen you are on),
//     and it keeps its icon after a refresh;
//   - the Financial Report (PDF) button only on Financials;
//   - one "Create Booking" button with a plus icon (it opens a form here);
//   - Marketing never calls the social queue healthy with no channel connected;
//   - Phone Calls shows one date style and phone numbers like the rest;
//   - pop-up titles use the console type, not the old serif.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const page = read('owner/index.html');

for (const id of ['voice-calls-refresh', 'inbox-refresh', 'partners-refresh', 'giftcards-refresh', 'site-chat-refresh-btn', 'mk-social-refresh']) {
  assert.doesNotMatch(page, new RegExp(`id="${id}"`), `${id}: one Refresh per screen, the header one`);
}
const handler = page.slice(page.indexOf("document.getElementById('refresh-btn').addEventListener"), page.indexOf("if (ownerSessionToken) showDashboard();"));
for (const view of ['voice-calls', 'messages', 'partners', 'giftcards', 'marketing', 'intelligence']) {
  assert.match(handler, new RegExp(`currentView === '${view}'`), `the header Refresh reloads ${view}`);
}
assert.match(handler, /var label = btn\.innerHTML;[\s\S]*btn\.innerHTML = label;/, 'the header Refresh keeps its icon');
for (const file of ['owner/assets/voice-calls.js', 'owner/assets/messages.js', 'owner/assets/partners.js']) {
  assert.doesNotMatch(read(file), /el\('(voice-calls|inbox|partners)-refresh'\)\.disabled/, `${file}: no crash when the in-screen Refresh is gone`);
}

const syncStart = page.indexOf('function syncPrimaryOwnerAction(view) {');
const sync = page.slice(syncStart, page.indexOf('\n  }\n', syncStart));
assert.match(sync, /report\.style\.display = view === 'analytics' \? '' : 'none';/, 'the Financial Report button is on Financials only');
assert.doesNotMatch(page, /Add Customer \+ Booking/, 'one name for the one create form');
assert.doesNotMatch(page, /id="new-booking-btn"[^>]*><svg[^>]*><path d="M14 3h7v7"/, 'no "opens a new page" icon on a button that opens a form');
assert.match(page, /id="new-booking-btn" type="button"><svg[^>]*><path d="M12 5v14"\/><path d="M5 12h14"\/><\/svg> Create Booking/);
assert.match(page, /placeholder="Search bookings"/, 'the search placeholder fits its box');

const social = page.slice(page.indexOf("var note = document.getElementById('mk-social-note');"), page.indexOf('Queue coverage is healthy.'));
assert.match(social, /else if \(!channels\.length\) \{\n\s+note\.textContent = 'No social channels are connected yet\.';/, 'no "healthy" with nothing connected');

const calls = read('owner/assets/voice-calls.js');
assert.match(calls, /function time\(value\) \{[^}]*year: 'numeric'/, 'one date style in Phone Calls');
assert.match(calls, /fact\('From', call\.from \? phone\(call\.from\)/, 'phone numbers formatted in the call detail');
assert.match(calls, /esc\(party \? phone\(party\) : 'Number unavailable'\)/, 'phone numbers formatted in the call list');

assert.match(read('owner/assets/console.css'), /\.modal h3 \{ font-family: inherit; font-weight: 700; \}/, 'pop-up titles use the console type');

console.log('PASS owner dashboard polish: one Refresh, report on Financials, one create button, honest social note, call formats, console type in pop-ups');

// ── Market Demand map (owner, 2026-11-27 "marketdemand is just messy"; 2026-11-30
// "can you just do like a mapping thing with an actual real map with information?") ──
{
  const view = page.slice(page.indexOf('<div id="market-demand-view"'), page.indexOf('<!-- ─── WAITLIST VIEW ─── -->'));
  assert.match(view, /id="md-map"/, 'a real map');
  assert.match(view, /id="md-panel-body"/, 'one panel beside it');
  for (const gone of ['md-stats-row', 'md-trend', 'md-coverage', 'md-top-markets', 'md-requests-table', 'md-reconciliation', 'dispatch-health-card', 'acquisition-report', 'acquisition-internal']) {
    assert.doesNotMatch(view, new RegExp(`id="${gone}"`), `${gone}: removed from the map screen, not moved around on it`);
  }
  assert.equal((view.match(/class="(?:v2-card|fin-card)[^"]*"/g) || []).length, 2, 'two cards: the map and the panel');
  // The acquisition report and the analytics setting live on Marketing, and load there.
  const marketing = page.slice(page.indexOf('<div id="marketing-view"'), page.indexOf('<div id="marketing-view"') + 12000);
  assert.match(marketing, /id="acquisition-report"[\s\S]*id="acquisition-internal"/, 'acquisition and the browser setting are on Marketing');
  assert.match(page, /view === 'marketing'\)[^\n]*window\.OwnerAcquisition\.load\(\)/, 'Marketing loads the acquisition report');
  assert.doesNotMatch(page.slice(page.indexOf('function startMarketDemand()'), page.indexOf('function refreshMarketAfterEaserChange()')), /OwnerAcquisition/, 'the map does not load the acquisition report');
  // Leaflet is self-hosted (the CSP allows no outside stylesheet) and loads before the module.
  assert.ok(page.indexOf('/owner/assets/vendor/leaflet/leaflet.js') > 0 && page.indexOf('/owner/assets/vendor/leaflet/leaflet.js') < page.indexOf('/owner/assets/market-demand-map.js'));
  assert.match(page, /href="\/owner\/assets\/vendor\/leaflet\/leaflet\.css"/);
  assert.match(read('owner/assets/vendor/leaflet/LICENSE'), /BSD 2-Clause/i, 'Leaflet ships with its licence');
  const map = read('owner/assets/market-demand-map.js');
  assert.match(map, /OpenStreetMap<\/a> contributors/, 'map data is attributed');
  // Live, 2026-11-30: a fractional zoom (zoomSnap 0.25) scaled tiles by part of a
  // pixel and Chrome drew white lines where tiles meet. Whole zoom steps only.
  assert.doesNotMatch(map, /zoomSnap|zoomDelta/, 'whole zoom steps, so no white lines between map tiles');
  assert.doesNotMatch(map, /#[0-9a-fA-F]{3,6}\b/, 'colours come from the console tokens');
  assert.doesNotMatch(map, /fetch\(/, 'the module draws the snapshot it is given; it fetches nothing');
  const css = read('owner/assets/console.css');
  assert.doesNotMatch(css, /\.md-kpis|\.md-row2|\.md-market-card|#md-requests-table/, 'no rules left for the old report');
  // Houston dispatch block reads as compact rows inside the Houston area.
  const dh = page.slice(page.indexOf('function dhList('), page.indexOf('function renderMarketDemand('));
  assert.match(dh, /<details class="dh-checks"><summary>All recruitment checks/, 'the rule list is folded');
  assert.match(dh, /None in this window: /, 'empty lists fold into one line');
  assert.match(dh, /formatDate\(r\.date\)/, 'readable dates');
  assert.doesNotMatch(dh, /<table/, 'no wide tables in the side panel');
  assert.doesNotMatch(page.slice(page.indexOf('async function loadDispatchHealth()'), page.indexOf('function dhPct(')), /'Last ' \+ d\.windowDays \+ ' days, ZIPs '/, 'never prints "undefined"');
  assert.doesNotMatch(read('api/owner/_dispatch-health.js'), /\(s\)/, 'plain plurals in the recruitment checks');
  assert.doesNotMatch(read('api/owner/market-demand.js'), /\w\(s\)/, 'plain plurals in the Market Demand warnings');
}
console.log('PASS Market Demand: a real map beside one panel, acquisition on Marketing, Houston dispatch as compact rows');

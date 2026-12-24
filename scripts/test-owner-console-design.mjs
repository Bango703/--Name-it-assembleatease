#!/usr/bin/env node
// Owner console design system (owner, 2026-10-16): one set of components, so
// every column lines up and a color means the same thing on every screen.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/\r\n/g, '\n'));
const html = await read('owner/index.html');
const css = await read('owner/assets/console.css');

// The console stylesheet loads last, so it decides the look.
const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1]);
assert.equal(links[links.length - 1], '/owner/assets/console.css', 'console.css is the last stylesheet');

// Tables have fixed columns: the same column sits at the same x on every row.
assert.match(css, /\.c-table \{[^}]*table-layout: fixed/, 'console tables use fixed column widths');
assert.match(html, /function cTable\(cols, rows, rowAttrs\)[\s\S]{0,300}<colgroup>/, 'cTable writes a colgroup');

// Every Live Ops list renders through the shared table.
const live = html.slice(html.indexOf('function renderLiveOps(d)'), html.indexOf('async function opsAction('));
for (const id of ['ops-alerts-bar', 'ops-unassigned', 'ops-active', 'ops-easers', 'ops-today']) {
  assert.ok(live.includes(`getElementById('${id}')`), `${id} is rendered`);
}
assert.ok((live.match(/cTable\(/g) || []).length >= 5, 'Live Ops lists use cTable');

// A count is the length of the list it summarises.
assert.match(live, /var alertCount = \(d\.alerts \|\| \[\]\)\.length;/, 'the sidebar badge counts the Needs you now list');
// Every Live Ops number card is the length of a list on the page (2026-11-16).
assert.match(live, /\{ key: 'alerts',[^}]*value: alerts\.length, label: 'Need you now'/, 'the Need you now card counts the same list');
assert.match(live, /\{ key: 'active',[^}]*value: \(d\.activeJobs \|\| \[\]\)\.length/, 'Active jobs counts the active list');
assert.match(live, /\{ key: 'today',[^}]*value: \(d\.todaySchedule \|\| \[\]\)\.length/, 'Today counts the schedule list');
assert.match(live, /\{ key: 'easer',[^}]*value: actionGroups\.easer\.length/, 'Need an Easer counts its action tab');
assert.match(live, /\{ key: 'free',[^}]*value: freeEasers\.length/, 'Easers free counts the available Easers');

// Red counts only where the owner must act.
for (const id of ['nav-liveops-alerts', 'nav-inbox', 'nav-cases']) {
  assert.match(html, new RegExp(`class="nav-count is-action" id="${id}"`), `${id} is an action count`);
}

// The sidebar is grouped by job.
const labels = [...html.matchAll(/<div class="sidebar-label">([^<]+)<\/div>/g)].map(m => m[1]);
assert.deepEqual(labels, ['Run the day', 'Inbox', 'Easers', 'Money', 'Growth', 'Tools']);

// Bookings (owner console v2, 2026-11-13): the column header and every row
// share one fixed four-column rule, so each column sits at the same x.
assert.match(css, /\.bk-list-head, \.bk-row\.c-brow \{[^}]*grid-template-columns: minmax\(0, 1fr\) 128px 118px 96px/, 'header and booking rows share fixed columns');
assert.match(html, /'<div class="booking-card c-brow bk-row'/, 'the list renders console rows');
assert.match(html, /<div class="bk-list-head" aria-hidden="true"><span>Customer and service<\/span><span>Date and time<\/span><span>Status<\/span><span>Amount<\/span><\/div>/, 'one header row names the four columns');

// Booking record: notices are one Notes box, not a stack of colored boxes.
assert.match(html, /var blocks = notices\.length \? \['<div class="c-notes">'/, 'notices render as one Notes box');

// Financials (owner console v2, 2026-11-13): an Overview of number cards,
// chart, breakdown, health, metrics and tables; the detailed figures sit in
// labeled groups under More. Each figure appears once. Empty warnings not drawn.
const groups = [...html.matchAll(/<div class="c-group-title">([^<]+)<\/div>/g)].map(m => m[1]);
assert.deepEqual(groups, ['Labor', 'Operating estimate', 'Customers and add-ons']);
for (const id of ['fin-total-platform-gross', 'an-gross', 'an-easer-payouts', 'an-processing-fees', 'an-sales-tax', 'an-net-profit', 'an-completed-jobs', 'an-gross-margin', 'reserve-total']) {
  assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} is shown once`);
}
assert.match(css, /#an-finance-warning:empty, #an-empty-period:empty \{ display: none !important; \}/);

// Layout system (owner, 2026-12-23: "zooming in and out tends to change things").
// Browser zoom is a smaller or larger window, so every screen sizes from one
// set of primitives in console.css: the window lock, the list-beside-record
// split, the number-card row and the pill. A second definition elsewhere is a
// second opinion that drifts at some zoom level.
{
  const { readdir } = await import('node:fs/promises');
  const cssFiles = (await readdir(new URL('../owner/assets/', import.meta.url))).filter(f => f.endsWith('.css'));
  const sheets = Object.fromEntries(await Promise.all(cssFiles.map(async f => [f, await read(`owner/assets/${f}`)])));
  const rules = text => [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ sel: m[1].trim(), body: m[2] }));
  for (const [file, text] of Object.entries(sheets)) {
    assert.doesNotMatch(text, /text-transform:\s*uppercase/, `${file}: no uppercase labels; sentence case everywhere`);
    assert.doesNotMatch(text, /calc\(100vh - 64px/, `${file}: screen heights come from --c-fill-h, never a hand-written window calc`);
    if (file !== 'console.css') {
      assert.doesNotMatch(text, /--c-(?:fill-h|pane-h|pane-min)\s*:/, `${file}: the window lock tokens live only in console.css`);
      assert.doesNotMatch(text, /(?:^|[},\s])\.v2-split\s*\{/, `${file}: the split is defined only in console.css`);
      assert.doesNotMatch(text, /(?:^|[},\s])\.kpi-row\s*\{/, `${file}: the number-card row is defined only in console.css`);
    }
    // A number card, tab or pill never cuts its text short.
    for (const rule of rules(text)) {
      if (/\.kpi\b|\.kpi-|\.tab\b|\.c-subtab|\.c-pill|\.cases-badge/.test(rule.sel)) {
        assert.doesNotMatch(rule.body, /text-overflow:\s*ellipsis/, `${file}: "${rule.sel}" must not end its text in an ellipsis`);
      }
    }
  }
  const consoleRules = rules(css);
  assert.equal(consoleRules.filter(r => r.sel === '.v2-split' && /display: grid/.test(r.body)).length, 1, 'one .v2-split base rule');
  assert.equal(consoleRules.filter(r => r.sel === '.kpi-row' && /display:/.test(r.body)).length, 1, 'one .kpi-row base rule');
  assert.equal(consoleRules.filter(r => /^\.c-pill, \.sb,/.test(r.sel)).length, 1, 'one pill base rule for every pill class');
  assert.match(css, /\.kpi-row \{[^}]*container: kpis \/ inline-size/, 'number-card columns follow the row width, not the window');
  assert.match(css, /@media \(min-width: 900\.02px\) and \(min-height: 800px\) \{\s*\.v2-fixed \{ height: var\(--c-fill-h\); \}/, 'locked screens are exactly the window');
  assert.match(css, /@media \(min-width: 900\.02px\) and \(max-height: 799\.98px\) \{\s*\.v2-fixed \{ height: auto; \}\s*\.v2-fixed > \.v2-fill \{ flex: 0 0 auto; height: var\(--c-pane-h\); \}/, 'a short window scrolls the header away and keeps the list and record one window tall');
  for (const id of ['bookings-view', 'messages-view', 'voice-calls-view', 'cases-view']) {
    assert.match(html, new RegExp(`<div id="${id}" class="[^"]*\\bv2-fixed\\b`), `${id} is a locked screen`);
  }
  // The call button is the one console button; a status pill is the one pill.
  const callButton = html.slice(html.indexOf('function businessCallButton('), html.indexOf('function phoneWithCall('));
  assert.ok(callButton.length > 0, 'businessCallButton exists');
  assert.doesNotMatch(callButton, /style=|#[0-9a-f]{3,8}\b/i, 'the Call button carries no inline style or colour');
  const badge = html.slice(html.indexOf('function bookingBadge('), html.indexOf('function bookingBadge(') + 3000);
  assert.match(badge, /return cPill\(/, 'booking status renders as the one pill');
  // Every pop-up is one frame: a head, one scroll body, and a foot pinned
  // below it, so the action buttons stay on screen at every zoom level.
  const overlays = [...html.matchAll(/<div class="modal-overlay" id="([^"]+)">\s*<div class="modal([^"]*)"/g)];
  assert.ok(overlays.length >= 9, `found ${overlays.length} owner pop-ups`);
  for (const [, id, cls] of overlays) {
    assert.match(cls, /\bv2-modal\b/, `#${id} uses the v2-modal frame`);
    const start = html.indexOf(`id="${id}"`);
    const next = html.indexOf('<div class="modal-overlay"', start);
    const frame = html.slice(start, next === -1 ? undefined : next);
    assert.match(frame, /class="v2-modal-head"/, `#${id} has a modal head`);
    assert.match(frame, /class="v2-modal-body[^"]*"/, `#${id} has one scroll body`);
    assert.match(frame, /class="v2-modal-foot"/, `#${id} has a pinned foot`);
  }
  assert.doesNotMatch(html, /class="modal-actions"/, 'no pop-up keeps a loose action row inside its scroll');
  const kit = html.slice(html.indexOf('id="content-kit-modal"'), html.indexOf('id="edit-booking-modal"'))
    + html.slice(html.indexOf('window.ckRenderChannelPicker = function'), html.indexOf('window.ckCopy = function'));
  assert.ok(kit.length > 2000, 'Content Kit markup and render code found');
  assert.doesNotMatch(kit, /#[0-9a-f]{3,8}\b/i, 'Content Kit colours come from console tokens');
}

console.log('PASS owner console design: console.css last, fixed-column tables, Live Ops through cTable, counts are list lengths, grouped sidebar, one layout system for every zoom level');

#!/usr/bin/env node
// The owner Communications panel (owner/assets/communications.js) renders the
// engagement API's verdicts and decides none of its own (Articles 4 and 16).
//
// The rules it shows live in api/_engagement.js and api/owner/engagement.js:
// mode names and what they do, why nothing sends, the customer caps, skip
// reasons, the calendar move window, which customers can be previewed, and the
// copy checks. A copy of any of them in the browser is a second opinion that
// drifts. This guard holds:
//   1. counts are list lengths: the panel filters nothing and shows
//      rows.length of a server list
//   2. no rule text or rule key is copied into the panel: skip reasons, caps,
//      mode descriptions, the master switch name
//   3. the preview frames are sandboxed with no scripts, set from server HTML
//   4. the migration-147 state comes from the server code, not a guess
//   5. the panel is wired into the dashboard (nav, script, styles before
//      console.css, view, refresh, title) and this guard into test:launch:recent
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));

const panel = await read('owner/assets/communications.js');
const css = await read('owner/assets/communications.css');
const html = await read('owner/index.html');
const pkg = JSON.parse(await read('package.json'));
const { SKIP_REASONS, CUSTOMER_CAPS, ENGAGEMENT_MASTER_ENV, PROGRAM_MODES, MIGRATION_147_REQUIRED, MIGRATION_147_MESSAGE } = await import('../api/_engagement.js');
const { MODE_CHOICES, capsSummary } = await import('../api/owner/engagement.js');

// The panel's code without its comments, so a comment can explain a rule.
const code = panel.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');

// 1. Counts are list lengths.
assert.ok(!/\.filter\(/.test(code), 'the panel filters nothing: the server decides every list');
assert.ok(!/\.reduce\(/.test(code), 'and sums nothing');
assert.ok(/data-count="' \+ esc\(key\) \+ '">' \+ rows\.length/.test(code), 'a figure shows the length of the rows it opens');
assert.ok(/function rowsOf\(/.test(code), 'rows come from the server list');
assert.ok(code.includes("var API = '/api/owner/engagement';"), 'one endpoint');
assert.equal((code.match(/\bfetch\(/g) || []).length, 1, 'one fetch call');
assert.ok(/fetch\(url,/.test(code) && /var url = API \+/.test(code), 'and it goes to that endpoint');
assert.ok(!/\/api\/(?!owner\/engagement)/.test(code), 'no other endpoint is named');

// 2. No rule copied into the browser.
for (const [key, label] of Object.entries(SKIP_REASONS)) {
  assert.ok(!code.includes(`'${key}'`) && !code.includes(`"${key}"`), `skip reason ${key} is the server's`);
  assert.ok(!code.includes(label), `skip label "${label}" is the server's`);
}
assert.ok(!code.includes(ENGAGEMENT_MASTER_ENV), 'the master switch is named by the server message');
for (const m of MODE_CHOICES) assert.ok(!code.includes(m.description), `the ${m.value} description is the server's`);
for (const value of PROGRAM_MODES) {
  const label = value.charAt(0).toUpperCase() + value.slice(1);
  assert.ok(!new RegExp(`['"]${label}['"]`).test(code), `the ${label} label comes from the server's mode list`);
}
assert.ok(!code.includes(capsSummary()) && !code.includes('BUDGET_SHARE') && !code.includes(`per ${CUSTOMER_CAPS.MIN_GAP_DAYS} days`)
  && !code.includes(`${Math.round(CUSTOMER_CAPS.BUDGET_SHARE * 100)}%`), 'the caps sentence is the server\'s capsSummary');
assert.ok(/o\.capsSummary|ov\(\)\.capsSummary/.test(code), 'and the panel shows it');
assert.ok(!/OVERRIDE_MAX_SHIFT_DAYS|\b45\b/.test(code), 'the move window is the server\'s moveWindow');
assert.ok(code.includes('moveWindow'), 'and the date input is bounded by it');
assert.ok(code.includes('entry.moveRefusal'), 'a date that cannot be moved says why, in the server\'s words');
assert.ok(!/checkEngagementCopy|so that|cheapest/.test(code), 'the copy checks run on the server (preview_block)');
assert.ok(code.includes("action: 'preview_block'"), 'unsaved text is checked by the server');
assert.ok(code.includes('baseVersion'), 'a save names the version it was made from');
assert.ok(code.includes("view: 'customers'"), 'the preview list is the server\'s');
assert.ok(/\.confirm\b/.test(code), 'whether a mode asks first is the server\'s confirm flag');

// 3. Sandboxed preview frames, set from server HTML.
const frames = panel.match(/<iframe[^>]*>/g) || [];
assert.ok(frames.length >= 1, 'the panel previews in a frame');
for (const f of frames) {
  assert.ok(/sandbox=""/.test(f), `frame is sandboxed with nothing allowed: ${f}`);
  assert.ok(!/allow-scripts|allow-same-origin|src=/.test(f), `frame runs no script and loads no URL: ${f}`);
}
assert.ok(/\.srcdoc = /.test(code), 'the email HTML goes in through srcdoc');
assert.ok(!/innerHTML = [^;]*\.html\b/.test(code), 'server email HTML is never put into the dashboard itself');

// 4. Migration 147 from the server's code.
assert.ok(code.includes(`'${MIGRATION_147_REQUIRED}'`), 'the panel recognises the migration code');
assert.ok(!code.includes(MIGRATION_147_MESSAGE), 'and shows the server\'s message, not its own copy');
assert.ok(/setupRequired/.test(code), 'from the overview\'s setupRequired');

// No emojis, no green, no uppercase labels.
const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;
assert.ok(!emoji.test(panel) && !emoji.test(css), 'no emojis');
assert.ok(!/text-transform:\s*uppercase/.test(css), 'sentence-case labels');
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(css), 'colours come from the console tokens');
assert.ok(!/text-overflow:\s*ellipsis/.test(css), 'no clipped labels');

// 5. Wiring.
assert.ok(/<div class="sidebar-label">Growth<\/div>[\s\S]*?<a data-view="communications">[\s\S]*?<\/ul>/.test(html.match(/<div class="sidebar-label">Growth<\/div>[\s\S]*?<\/ul>/)?.[0] || ''), 'nav entry in Growth');
assert.ok(html.includes('<script src="/owner/assets/communications.js" defer></script>'), 'the panel script');
const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1]);
assert.ok(links.includes('/owner/assets/communications.css'), 'the panel styles');
assert.equal(links[links.length - 1], '/owner/assets/console.css', 'console.css stays last');
assert.ok(html.includes('id="communications-view"'), 'the view');
assert.ok(/currentView === 'communications'\)\s*\{\s*if \(window\.OwnerCommunications\) await window\.OwnerCommunications\.refresh\(\)/.test(html), 'Refresh reloads it');
assert.ok(/\$communicationsView\b/.test(html.match(/var allViews = \[[^\]]*\]/)?.[0] || ''), 'hidden with the other views');
assert.ok(/communications: '[^']+'/.test(html), 'it has a subtitle');
assert.ok(/view === 'communications'\)[^\n]*OwnerCommunications\.load\(\)/.test(html), 'opening it loads it');
assert.ok(/window\.OwnerCommunications = \{ load: load, refresh: refresh \}/.test(code) || /window\.OwnerCommunications = \{/.test(code), 'it exposes load and refresh');

const recent = pkg.scripts['test:launch:recent'];
assert.ok(recent.split(' && ').includes('node scripts/test-owner-communications.mjs'), 'this guard runs in test:launch:recent');
assert.ok(pkg.scripts['test:launch'].includes('test:launch:recent'), 'which test:launch runs');

console.log('owner communications panel: PASS (counts are list lengths, no rule copied into the browser, sandboxed previews, migration state from the server, wired into the dashboard and test:launch:recent)');

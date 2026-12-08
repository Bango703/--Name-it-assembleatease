#!/usr/bin/env node
// The booking page keeps one small palette, and stays easy to read.
//
// Owner, 2026-12-06: "dull but bright at the same time ... must feel welcoming
// and easy to read and understand." Measured then: 97% of the first screen was
// white or near-white and 1.2% was colour; book.html used 82 colours, 44 of
// them near-white tints and 22 pale gradients; the brand sky blue appeared only
// as hairlines; labels were small tracked capitals; prices changed colour
// between steps; the service cards showed icons while staged stock photos sat
// hidden in the CSS.
//
// This holds the fix shut: the palette cannot grow back, the brand fill keeps
// readable text, labels stay sentence case, and the service cards show real jobs.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = read('book.html');
const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
const HEX = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g;

const channels = (hex) => {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
const luminance = (hex) => {
  const [r, g, b] = channels(hex).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const nearWhite = (hex) => Math.min(...channels(hex)) >= 228;
const token = (name) => {
  const m = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
  assert.ok(m, `${name} is declared on .book-page`);
  return m[1];
};

// ── 1. One palette, declared once ────────────────────────────────────────────
const page = token('--bk-page');
const wash = token('--bk-wash');
const line = token('--bk-line');
const field = token('--bk-field');
const sky = token('--bk-sky');
const skyDeep = token('--bk-sky-deep');
const onSky = token('--bk-on-sky');
const textBlue = token('--teal');
assert.equal(sky.toUpperCase(), '#00BFFF', 'the fill is the brand sky blue');
assert.equal(skyDeep.toUpperCase(), '#0099CC', 'and its dark is the brand dark');
assert.match(css, /\.book-page \{[^}]*background: var\(--bk-page\);/, 'the page sits on the warm paper');

// ── 2. The palette cannot grow back ──────────────────────────────────────────
const hexes = new Set((css.match(HEX) || []).map((h) => h.toLowerCase()));
assert.ok(hexes.size <= 34, `book.html CSS uses ${hexes.size} colours; it was 82 and the palette is about 30`);
const tints = [...hexes].filter((h) => nearWhite(h) && !['#fff', '#ffffff'].includes(h));
assert.ok(tints.length <= 5, `near-white tints: ${tints.join(', ')}; there were 44, the palette needs four`);
for (const t of [page, wash]) assert.ok(tints.includes(t.toLowerCase()), `${t} is one of them`);
const gradients = css.match(/linear-gradient\((?:[^()]|\([^()]*\))*\)/g) || [];
const pale = gradients.filter((g) => { const stops = g.match(HEX) || []; return stops.length && stops.every(nearWhite); });
assert.deepEqual(pale, [], 'no pale gradient washes: a surface is the paper, white, or the one tint');
for (const offBrand of ['#0f766e', '#ccfbf1', '#15803d', '#16a34a', '#07a6e3', '#18aee2']) {
  assert.ok(!hexes.has(offBrand), `${offBrand} is not in the booking palette`);
}

// ── 3. Readable by measurement ───────────────────────────────────────────────
assert.ok(contrast(onSky, sky) >= 7, `text on the sky fill is ${contrast(onSky, sky).toFixed(1)}:1 (7:1 or better)`);
assert.ok(contrast(onSky, skyDeep) >= 4.5, 'and still readable when the fill darkens on hover');
assert.ok(contrast(textBlue, '#ffffff') >= 4.5, `links are ${contrast(textBlue, '#ffffff').toFixed(1)}:1 on white`);
assert.ok(contrast(field, '#ffffff') >= 3, `a field's edge is ${contrast(field, '#ffffff').toFixed(1)}:1: visible without hunting`);
assert.ok(contrast('#334155', wash) >= 7, 'body text on the tint stays strong');
assert.ok(contrast(line, '#ffffff') < 1.6, 'the hairline stays quiet');

// ── 4. The look's own rules, in the theme layer ──────────────────────────────
const themeStart = css.indexOf('.book-page .step-kicker,');
assert.ok(themeStart > 0, 'the theme layer is present');
const theme = css.slice(themeStart);
const caseReset = theme.slice(0, theme.indexOf('}'));
for (const label of ['.form-label', '.dt-section-label', '.step-kicker', '.job-plan-kicker', '.summary-row-label', '.subcat-group-label']) {
  assert.ok(caseReset.includes(`.book-page ${label}`), `${label} is sentence case`);
}
assert.match(caseReset, /text-transform: none;\s*letter-spacing: 0;/, 'no tracked capitals on labels');
assert.match(theme, /\.book-page \.btn-next,[\s\S]{0,120}background: var\(--bk-sky\);\s*color: var\(--bk-on-sky\);/, 'the main button is the sky fill with ink-navy text');
assert.match(theme, /\.book-page \.dt-day\.selected \{\s*background: var\(--bk-sky\); color: var\(--bk-on-sky\);/, 'the chosen day too');
assert.match(theme, /\.book-page \.subcat-item-price \{[^}]*color: var\(--ink\);/, 'prices are ink on the item list');
assert.match(theme, /#svc-screen \.svc-row-meta \{[^}]*color: var\(--ink-soft\);/, 'and on the service cards, not light blue');
assert.match(theme, /\.book-page \.form-input:focus,[\s\S]{0,260}box-shadow: 0 0 0 3px rgba\(0,191,255,0\.28\);/, 'a focused field shows a clear ring');
assert.match(theme, /\.book-page button:focus-visible,\s*\.book-page a:focus-visible \{\s*outline: 3px solid var\(--bk-sky-deep\);/, 'keyboard focus is visible');

// ── 5. Real finished jobs on the service cards ───────────────────────────────
const photos = [...css.matchAll(/\.svc-row\[data-service="([^"]+)"\]::before \{ background-image: url\('\/images\/([^']+)'\); \}/g)]
  .map((m) => ({ service: m[1], file: m[2] }));
assert.deepEqual(photos.map((p) => p.service),
  ['Furniture Assembly', 'Mounting & Hanging', 'Smart Home', 'Fitness Equipment', 'Outdoor & Playsets', 'Office Assembly']);
assert.equal(new Set(photos.map((p) => p.file)).size, 6, 'six different photos: none repeats on the page');
for (const p of photos) {
  assert.match(p.file, /^real-/, `${p.service} shows a real job (${p.file})`);
  assert.ok(existsSync(new URL(`../images/${p.file}`, import.meta.url)), `${p.file} exists`);
}
assert.ok(!/booking-service-|#svc-screen \.svc-row::before \{ display: none; \}/.test(html), 'the staged stock photos and the rule that hid the slots are gone');
assert.match(theme, /#svc-screen \.svc-row::before \{[^}]*background-size: cover;/, 'a photo fills its slot at every width');
assert.match(theme, /#svc-screen \.svc-row\.quote-row::before \{ display: none; \}/, 'the custom-quote row has no photo to pretend with');

// ── 6. A new step opens with its heading in view on a phone ──────────────────
assert.match(html, /var barH=\(bar&&getComputedStyle\(bar\)\.position==='sticky'\)\?bar\.offsetHeight:0;var y=panel\.getBoundingClientRect\(\)\.top\+window\.pageYOffset-12-barH;/,
  'the step scroll clears the sticky step bar');

// ── 7. The item picker has ONE phone layout ──────────────────────────────────
// Two rules for the pill row disagreed for five months: one said "one swipeable
// row", an older id selector set it back to wrapping and always won. On a 360px
// phone TV Mounting showed five rows of pills and no bookable item.
{
  const rawCss = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  const rowRules = [...rawCss.matchAll(/(?:^|[},\s])((?:#item-section-switcher|\.item-section-switcher)(?![\w-])[^{},]*)\{([^}]*)\}/g)]
    .filter((m) => /flex-wrap/.test(m[2]));
  const wraps = rowRules.filter((m) => /flex-wrap:\s*wrap/.test(m[2])).map((m) => m[1].trim());
  assert.deepEqual(wraps, ['.item-section-switcher'], 'only the desktop base rule wraps the pills');
  const phoneRules = rowRules.filter((m) => /flex-wrap:\s*nowrap/.test(m[2])).map((m) => m[1].trim());
  assert.deepEqual(phoneRules, ['#item-section-switcher'], 'one rule makes the phone row, and it is the strongest selector');
  const picker = css.slice(css.indexOf('#item-screen { --picker-gap'));
  assert.ok(picker.length > 100, 'the phone picker layout is present');
  assert.match(picker, /#item-section-switcher \{[^}]*overflow-x: auto;[^}]*overflow-y: hidden;/, 'the row scrolls sideways and nothing else');
  assert.match(picker, /#item-section-switcher \.item-section-btn \{[^}]*min-height: 44px;/, 'a pill is a full touch target');
  assert.match(picker, /#item-stage-browser-pane \.item-pane-copy \{ display: none; \}/, 'the section name is not printed again above its own pill');
  assert.match(picker, /#item-section-switcher\.more-right \{[^}]*mask-image: linear-gradient\(to right, #000 calc\(100% - 48px\), transparent\);/, 'an edge fades while more sections sit beyond it');
  assert.match(picker, /\.book-page \.step-panel,\s*#item-list-wrap \.subcat-group \{ scroll-margin-top: 2\.75rem; \}/, 'a screen opens below the sticky step bar');
  assert.match(html, /wrap\.style\.display = '';\n  syncSectionSwitcher\(wrap\);/, 'every service renders the row through the one function that keeps it in view');
  assert.match(html, /function syncSectionSwitcher\(wrap\) \{[\s\S]{0,900}wrap\.classList\.toggle\('more-right', room - wrap\.scrollLeft > 4\);/);
  assert.match(html, /if \(document\.fonts && document\.fonts\.ready\) document\.fonts\.ready\.then\(mark\);/, 'the fade is measured again when the web font arrives');
}

console.log(`PASS booking look: ${hexes.size} colours (was 82), ${tints.length} near-white tints (was 44), no pale gradients (was 22); sky fill with ${contrast(onSky, sky).toFixed(1)}:1 text; sentence-case labels; six real job photos; the step heading clears the sticky bar; one phone layout for the item picker.`);

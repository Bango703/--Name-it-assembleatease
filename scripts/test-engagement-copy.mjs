// The engagement email text (api/_engagement-content.js): every default block
// passes the copy checks the owner's editor runs, each rule refuses with the
// exact sentence and what to do, and the limits are the migration's own.
// Covers the customer-facing pages after an email link too.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  BLOCK_SPECS, BLOCK_FIELDS, ENGAGEMENT_PHOTOS, SEASONAL_NOTES, WIN_BACK_COPY, CARE_TIPS, checkEngagementCopy,
  findBlockSpec, fillTokens, renderBodyMarkdown, markdownText, resolveBlock, photosInUse, blockVersions,
} from '../api/_engagement-content.js';
import { PAGE_COPY } from '../api/_email-preferences-page.js';
import { PREFERENCE_CATEGORIES } from '../api/_email-preferences.js';
import { findCustomerLanguageViolations, findJustifyingCopy } from '../api/_customer-language.js';
import { FOUNDER_VOICE } from '../api/_easer-custom-notices.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const migration = read('api/migrations/147_engagement_email_program.sql');
const EMOJI = /\p{Extended_Pictographic}/u;

// 1. Every default block passes its own checks.
const year = 2027;
let blocks = 0;
for (const [programKey, specs] of Object.entries(BLOCK_SPECS)) {
  for (const spec of specs) {
    blocks += 1;
    const usedPhotos = programKey === 'customer_seasonal' ? photosInUse([], year, spec.key.replace(/^note:/, '')) : new Map();
    const problems = checkEngagementCopy(spec.defaults, { tokens: spec.tokens, required: spec.required, bulletsOnly: spec.bulletsOnly, usedPhotos });
    assert.deepEqual(problems, [], `${programKey} ${spec.key} default text passes: ${problems.map(p => p.message).join(' | ')}`);
    assert.deepEqual(Object.keys(spec.defaults).sort(), [...spec.fields].sort(), `${spec.key}: a default for every field`);
    for (const field of spec.fields) assert.ok(BLOCK_FIELDS[field], `${spec.key}.${field} is a stored field`);
    for (const text of Object.values(spec.defaults)) {
      assert.ok(!EMOJI.test(String(text)), `${spec.key}: no emoji`);
      assert.deepEqual(findJustifyingCopy(markdownText(text)), [], `${spec.key}: fact and action, no reasons`);
    }
  }
}
assert.equal(BLOCK_SPECS.customer_seasonal.length, 8, 'eight seasonal notes are editable');
assert.equal(BLOCK_SPECS.customer_win_back.length, 2, 'the 90 and 180 day introductions are editable');
assert.equal(BLOCK_SPECS.customer_care_check_in.length, Object.keys(CARE_TIPS).length, 'one care-tips block per service, plus general');
assert.deepEqual(Object.keys(WIN_BACK_COPY).sort(), ['180', '90']);

// 2. Each rule refuses, naming the sentence and what to do.
const tokens = ['super_bowl_long', 'thanksgiving_long'];
const rule = (fields, name, options = {}) => {
  const problems = checkEngagementCopy(fields, { tokens, ...options });
  const hit = problems.find(p => p.rule === name);
  assert.ok(hit, `${name} is caught in ${JSON.stringify(fields)} (got ${problems.map(p => p.rule).join(', ') || 'nothing'})`);
  return hit.message;
};
assert.match(rule({ subject: '' }, 'required', { required: ['subject'] }), /Subject is empty/);
assert.match(rule({ subject: 'x'.repeat(121) }, 'length'), /121 characters\. Keep it to 120/);
assert.match(rule({ preheader: 'y'.repeat(91) }, 'length'), /Keep it to 90/);
assert.match(rule({ subject: 'Two\nlines' }, 'one_line'), /must be one line/);
assert.match(rule({ body: 'Great news for your home \u{1F389}' }, 'emoji'), /Remove the emoji/);
assert.match(rule({ body: 'Last week I assembled a desk.' }, 'first_person'), /"Last week I assembled a desk\."/);
assert.match(rule({ body: 'Call me with questions.' }, 'first_person'), /as we, the team/);
assert.match(rule({ body: 'Your card is authorized for the visit.' }, 'customer_language'), /"authorized" is not shown to customers/);
assert.match(rule({ body: 'We check the bolts so that your desk stays steady for years.' }, 'explains_rule'),
  /Remove "so that" from: "We check the bolts so that your desk stays steady for years\."/);
assert.match(rule({ body: 'Your pro brings the wall mount for your TV.' }, 'hardware'), /Pros bring tools only/);
assert.match(rule({ body: 'A big discount on desks this week.' }, 'discount'), /Keep the tone premium/);
assert.match(rule({ body: 'We help homes in Houston every week.' }, 'city'), /Remove "Houston"/);
assert.equal(checkEngagementCopy({ body: 'A desk for the temple of your home office.' }, { tokens }).filter(p => p.rule === 'city').length, 0,
  'ordinary words that are also city names are not refused');
assert.match(rule({ body: 'Desks from $99 this week.' }, 'money'), /Prices come from the catalog/);
assert.match(rule({ body: 'Ready to start — book now.' }, 'dash'), /instead of the dash/);
assert.match(rule({ body: 'See https://example.com for more.' }, 'link'), /Links and HTML are added by the email itself/);
assert.match(rule({ body: 'Read <b>this</b>.' }, 'link'), /Remove them from the text/);
assert.match(rule({ body: 'Before {christmas_long}.' }, 'token'), /\{christmas_long\} is not a placeholder/);
assert.match(rule({ body: 'Plain line, not a tip.' }, 'bullets', { bulletsOnly: true }), /starting with "- "/);
assert.match(rule({ body: Array.from({ length: 6 }, (_, i) => `- Tip number ${i + 1}.`).join('\n') }, 'bullets', { bulletsOnly: true }), /6 tips\. Keep it to 5/);
assert.match(rule({ photo: 'images/stock-photo.jpg' }, 'photo'), /real job photos/);
assert.match(rule({ photo: SEASONAL_NOTES.big_game.photo }, 'photo_reused', { usedPhotos: photosInUse([], year, 'spring_outdoor') }),
  new RegExp(`already used by "${SEASONAL_NOTES.big_game.label}"`));
assert.match(rule({ colour: 'blue' }, 'unknown_field'), /no field called colour/);
assert.deepEqual(checkEngagementCopy({ body: 'The big game is on {super_bowl_long}.' }, { tokens }), [], 'a listed placeholder is allowed');

// Reviewer cases (2026-12): wording that slipped past the first checks.
const refused = (name, texts) => {
  for (const body of texts) {
    const problems = checkEngagementCopy({ body }, { tokens });
    assert.ok(problems.some(p => p.rule === name), `${name}: "${body}" is refused (got ${problems.map(p => p.rule).join(', ') || 'nothing'})`);
  }
};
const allowed = (name, texts) => {
  for (const body of texts) {
    assert.ok(!checkEngagementCopy({ body }, { tokens }).some(p => p.rule === name), `${name}: "${body}" is allowed`);
  }
};
refused('discount', [
  'Special offer on desk builds this month.', 'Limited time: book your setup.', 'Last chance to book before spring.',
  'Half price on the second item.', 'Half off shelving this week.', 'BOGO on nightstands.', 'Buy one, get one assembled.',
  'Save on your next booking.', 'Big savings this season.', 'Get 20% back.', 'Take 15 percent on mounting.', 'Get 10 off your desk.',
  'A free assembly with every bundle.', 'Prices are going up next month.',
]);
allowed('discount', ['Keep the area free of dust before the visit.', 'Your desk, built and ready.', 'Clear a path to the room.']);
refused('customer_language', [
  'Spots are limited this weekend.', 'Times are filling up fast.', 'Availability is going fast.',
  'High demand this season, so book fast.', 'Book before we fill up.', 'While spots last.', 'Book early for December.',
  'We may not have a pro for that date.', 'There are no pros in your area yet.',
]);
refused('hardware', ['Mounts included with every TV visit.', 'Hardware included.', 'Wall brackets included in the price.', 'Free anchors included.']);
allowed('hardware', ['Use the hardware included in the box.', 'Keep the parts that came in the box together.']);
refused('emoji', ['A new desk ✨', 'Your new room ❤', 'Spring setup \u{1F33C}']);
allowed('emoji', ['AssembleAtEase® setup.', 'Copyright © AssembleAtEase LLC.']);
refused('link', ['Visit assembleatease.com today.', 'Read more at example.org.', 'Call 512-555-0134 to book.', 'Call (512) 555 0134.']);
allowed('link', ['Measure the wall before the visit.', 'Book 2 to 3 days ahead.']);

// 3. The stored limits are the migration's CHECKs, and the photo rule is the migration's pattern.
for (const [name, def] of Object.entries(BLOCK_FIELDS)) {
  if (name === 'photo') continue;
  const check = migration.match(new RegExp(`\\b${def.column}\\s+TEXT[^\\n]*char_length\\(${def.column}\\)\\s*<=\\s*(\\d+)`));
  assert.ok(check, `migration 147 limits ${def.column}`);
  assert.equal(Number(check[1]), def.max, `${def.column}: the editor's limit is the database's`);
}
const photoPattern = migration.match(/photo ~ '([^']+)'/);
assert.ok(photoPattern, 'migration 147 has the photo pattern');
const photoRe = new RegExp(photoPattern[1].replace(/\\\\/g, '\\'));
const usedBy = new Map();
for (const [path, alt] of Object.entries(ENGAGEMENT_PHOTOS)) {
  assert.match(path, photoRe, `${path} is a path the database accepts`);
  assert.match(path, /^images\/real-/, `${path} is a real job photo`);
  assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${path} exists`);
  assert.ok(String(alt).length >= 10, `${path} has alt text`);
}
for (const [key, note] of Object.entries(SEASONAL_NOTES)) {
  assert.ok(Object.hasOwn(ENGAGEMENT_PHOTOS, note.photo), `${key} uses a listed photo`);
  assert.ok(!usedBy.has(note.photo), `${key} and ${usedBy.get(note.photo)} share ${note.photo}`);
  usedBy.set(note.photo, key);
  assert.ok(!/hero-/.test(note.photo), `${key}: not the homepage hero`);
}

// 4. Restricted Markdown escapes everything; placeholders never send with a gap.
assert.equal(renderBodyMarkdown('<script>x</script>').includes('<script>'), false);
assert.match(renderBodyMarkdown('**Bold** line'), /<strong[^>]*>Bold<\/strong>/);
assert.match(renderBodyMarkdown("- one\n- two"), />one<\/td>[\s\S]*>two<\/td>/, "tips render as a bullet list");
assert.equal(fillTokens('On {super_bowl_long}.', { super_bowl_long: 'Sunday, February 14' }), 'On Sunday, February 14.');
assert.throws(() => fillTokens('On {super_bowl_long}.', {}), err => err.code === 'token_missing');

// 5. Saved versions: the newest active one wins, a year's own beats every-year, retired ones fall back.
const rows = [
  { program_key: 'customer_win_back', block_key: 'intro:90', year: null, version: 1, subject: 'Saved subject', status: 'active', body_md: 'Saved body.', created_at: '2026-12-01' },
  { program_key: 'customer_win_back', block_key: 'intro:90', year: null, version: 2, subject: 'Retired subject', status: 'retired', body_md: 'Retired.', created_at: '2026-12-02' },
  { program_key: 'customer_seasonal', block_key: 'note:big_game', year: 2027, version: 1, subject: 'Only 2027', status: 'active', body_md: 'Body.', created_at: '2026-12-03' },
];
assert.equal(resolveBlock(rows, 'customer_win_back', 'intro:90').fields.subject, 'Saved subject');
assert.equal(resolveBlock(rows, 'customer_win_back', 'intro:90').fields.headline, WIN_BACK_COPY[90].headline, 'unsaved fields keep their default');
assert.equal(resolveBlock(rows, 'customer_win_back', 'intro:180').source, 'default');
assert.equal(resolveBlock(rows, 'customer_seasonal', 'note:big_game', 2027).fields.subject, 'Only 2027');
assert.equal(resolveBlock(rows, 'customer_seasonal', 'note:big_game', 2028).fields.subject, SEASONAL_NOTES.big_game.subject);
assert.deepEqual(blockVersions(rows, 'customer_win_back', 'intro:90').map(v => v.version), [2, 1]);
assert.equal(findBlockSpec('customer_seasonal', 'note:nope'), null);

// 6. The pages after an email link speak plainly.
for (const [key, text] of Object.entries(PAGE_COPY)) {
  assert.deepEqual(findCustomerLanguageViolations(text), [], `page copy ${key}`);
  assert.deepEqual(findJustifyingCopy(text), [], `page copy ${key}: no reasons`);
  assert.ok(!FOUNDER_VOICE.test(text) && !EMOJI.test(text), `page copy ${key}: business voice, no emoji`);
}
for (const c of Object.values(PREFERENCE_CATEGORIES)) {
  assert.deepEqual(findCustomerLanguageViolations(`${c.label}. ${c.description}`), [], `category ${c.key}`);
}

console.log(`engagement copy: PASS (${blocks} default blocks pass; ${17} copy rules refuse with the sentence; limits and photo pattern match migration 147; ${Object.keys(ENGAGEMENT_PHOTOS).length} real photos, none shared between notes)`);

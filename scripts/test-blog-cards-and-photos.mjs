#!/usr/bin/env node
// Blog cards and site photos (owner, 2026-12-16, with four screenshots):
//   - the Blogs page shows the same cards its source data produces, so running
//     the generator never undoes a live change;
//   - no photo appears twice on the Blogs page or in the homepage blog row;
//   - every card photo has a light version, for the articles the weekly writer
//     will add as well as the ones here now;
//   - no page asks for an image that is not in the repository. Two homepage cards
//     did, from 2026-12-07, when a cleanup deleted photos the homepage still used.
// The layout itself is measured in a browser: tests/e2e/blog-about-layout.spec.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATIC_PHOTOS, buildEngineArticle } from '../api/_blog-engine.js';
import { indexOrder } from './cleanup-blog-pages.mjs';
import { bannerAppFor, withBanner } from './app-banner-sync.mjs';
import { cardPhoto, guideCard } from './lib/blog-article-page.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const inRepo = (src) => existsSync(join(ROOT, src.split('?')[0]));
const photoName = (src) => src.split('?')[0].replace(/-\d{3,4}\.webp$|\.(?:jpe?g|png|webp)$/i, '');

const index = read('blog/index.html');
for (const post of indexOrder) assert.ok(index.includes(guideCard(post)), `blog/index.html shows the current card for ${post.slug}; run node scripts/cleanup-blog-pages.mjs`);
assert.equal((index.match(/class="guide-card"/g) || []).length, indexOrder.length, 'one card per article');
console.log(`PASS cards: all ${indexOrder.length} match their source`);

const cardPhotos = (html) => [...html.matchAll(/<span class="guide-thumb"><img src="([^"]+)"/g)].map((m) => m[1]);
for (const [page, html] of [['blog/index.html', index], ['index.html', read('index.html')]]) {
  const photos = cardPhotos(html);
  assert.ok(photos.length >= 6, `${page}: found its blog cards`);
  const names = photos.map(photoName);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], `${page}: no photo twice`);
}
console.log('PASS photos: none repeated on the Blogs page or in the homepage row');

for (const src of cardPhotos(index).slice(1)) assert.ok(statSync(join(ROOT, src)).size < 100 * 1024, `${src} is light enough for a card`);
for (const src of Object.values(STATIC_PHOTOS).flat()) assert.ok(inRepo(cardPhoto(src)), `${cardPhoto(src)} exists for the next article that uses ${src}`);
assert.equal(cardPhoto('/images/a-photo.png'), '/images/a-photo-640.webp');
assert.equal(cardPhoto('/images/a-photo-1200.webp'), '/images/a-photo-640.webp');
assert.equal(cardPhoto('/images/a-photo-356.webp'), '/images/a-photo-356.webp', 'already small');
assert.equal(cardPhoto('https://example.com/job.jpg'), 'https://example.com/job.jpg', 'an uploaded job photo stays as it is');
console.log('PASS weight: every card photo is the light version');

// A new article arrives with the iPhone app banner the banner check requires.
{
  const html = buildEngineArticle({
    topic: { slug: 'x', service: 'Furniture Assembly' },
    article: { title: 'T', description: 'D', metaDescription: 'M', paragraphs: ['a', 'b'], quickAnswer: 'Q', sections: [{ title: 'S', paragraphs: ['p'] }], faq: [{ q: 'q', a: 'a' }] },
    image: { image: '/images/real-furniture-dresser-wood.jpg', alt: 'A' }, today: '2026-12-16',
  }).html;
  assert.equal(withBanner(html, bannerAppFor('blog/x.html')), html, 'the weekly writer adds the app banner itself');
}
console.log('PASS new articles: carry the app banner');

const pages = execFileSync('git', ['ls-files', '*.html', 'assets/*', 'api/*.js'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/).filter((f) => /\.(html|css|js)$/.test(f));
const missing = [];
for (const page of pages) {
  for (const [, src] of read(page).matchAll(/(?:https:\/\/www\.assembleatease\.com)?\/(images\/[\w./-]+?\.(?:jpe?g|png|webp|svg|ico|gif))/g)) if (!inRepo(src)) missing.push(`${page}: /${src}`);
}
assert.deepEqual([...new Set(missing)], [], 'every image a page asks for exists');
console.log(`PASS images: nothing missing across ${pages.length} files`);

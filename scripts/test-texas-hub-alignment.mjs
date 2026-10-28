import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const locations = readFileSync(new URL('../locations.html', import.meta.url), 'utf8');
const sitemap = readFileSync(new URL('../sitemap.xml', import.meta.url), 'utf8');
const hubs = [
  ['Austin', 'austin'],
  ['Houston', 'houston'],
  ['San Antonio', 'san-antonio'],
  ['Dallas', 'dallas'],
];

assert.match(locations, /<title>Texas Service Areas: Austin, Houston, San Antonio &amp; Dallas<\/title>/);
assert.match(locations, /<link rel="canonical" href="https:\/\/www\.assembleatease\.com\/locations"\s*\/>/);
assert.doesNotMatch(locations, /<meta\s+name="robots"[^>]*\bnoindex\b/i);
assert.match(sitemap, /<loc>https:\/\/www\.assembleatease\.com\/locations<\/loc><lastmod>2026-10-27<\/lastmod>/);
assert.match(locations, /Online booking remains open across Texas/);
assert.match(locations, /an eligible local Easer is confirmed before the visit is assigned/);

const hubLinks = locations.match(/<p class="city-tier">Major Texas booking hubs<\/p>[\s\S]*?<\/div>/)?.[0];
assert.ok(hubLinks, 'The four metro links must appear in the visible major-hub section.');
const pageSchema = [...locations.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map((match) => JSON.parse(match[1]))
  .find((schema) => schema['@type'] === 'CollectionPage');
assert.ok(pageSchema, 'Locations page must retain its CollectionPage structured data.');
const servedCities = pageSchema.mainEntity.areaServed
  .filter((area) => area['@type'] === 'City')
  .map((area) => area.name);

for (const [city, slug] of hubs) {
  const route = `/furniture-assembly-${slug}-tx`;
  assert.ok(hubLinks.includes(`href="${route}"`), `${city} must have a visible primary hub link.`);
  assert.ok(sitemap.includes(`<loc>https://www.assembleatease.com${route}</loc>`), `${city} furniture page must remain in the sitemap.`);
  assert.ok(servedCities.includes(city), `${city} must be represented in locations structured data.`);

  const page = readFileSync(new URL(`../furniture-assembly-${slug}-tx.html`, import.meta.url), 'utf8');
  assert.match(page, new RegExp(`<link rel="canonical" href="https:\\/\\/www\\.assembleatease\\.com${route}"\\s*\\/>`), `${city} page must keep its self canonical.`);
  assert.match(page, new RegExp(`<h1[^>]*>[\\s\\S]*?Furniture Assembly in ${city}`), `${city} page must retain its city-specific service heading.`);
  assert.match(page, /href="\/book\?service=Furniture\+Assembly"/, `${city} page must keep its existing booking path.`);
}

const confirmedEaserMarkets = [
  ['Lubbock', 'lubbock'],
  ['Tyler', 'tyler'],
];

for (const [city, slug] of confirmedEaserMarkets) {
  const customerRoute = `/furniture-assembly-${slug}-tx`;
  const easerRoute = `/easer-jobs-${slug}-tx`;
  assert.ok(sitemap.includes(`<loc>https://www.assembleatease.com${customerRoute}</loc>`), `${city} customer page must remain in the sitemap.`);
  assert.ok(sitemap.includes(`<loc>https://www.assembleatease.com${easerRoute}</loc>`), `${city} Easer page must remain in the sitemap.`);

  const customerPage = readFileSync(new URL(`../furniture-assembly-${slug}-tx.html`, import.meta.url), 'utf8');
  assert.doesNotMatch(customerPage, /<meta\s+name="robots"[^>]*\bnoindex\b/i, `${city} customer page must remain indexable.`);
  assert.match(customerPage, /href="\/book\?service=Furniture\+Assembly"/, `${city} customer page must keep its booking path.`);

  const easerPage = readFileSync(new URL(`../easer-jobs-${slug}-tx.html`, import.meta.url), 'utf8');
  assert.match(easerPage, /<meta name="robots" content="index, follow"\s*\/>/, `${city} Easer page must remain indexable.`);
  assert.match(easerPage, new RegExp(`href="/assembler/apply\\?city=${city.replace(' ', '%20')}"`), `${city} Easer page must keep its city application path.`);
}

console.log('Texas market alignment passed: major hubs plus Lubbock and Tyler remain visible, indexable, and keep their booking/application paths.');

// Large fitness machines are priced by type, not as one "home gym" line.
//
// Until 2026-12-10 the catalog sold every weight-stack machine as
// "Home gym / cable machine" at $399. A REP Ares 2.0 (about 7 hours of work)
// and a Major Fitness B17 all-in-one (8 to 9 hours) both landed on that line;
// the B17 job never found an Easer, and the Ares job paid about $36 an hour
// before a 37-mile drive. The one machine of this kind that was completed,
// a Rogue FM-6 in Lubbock, went through as a $599 custom quote.
//
// This test holds three things shut:
//   1. the ambiguous line does not come back,
//   2. the three machine types rise in price with the work,
//   3. every page that quotes them quotes the catalog's number.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const sandbox = { window: {} };
vm.runInNewContext(read('assets/js/booking-source-of-truth.js'), sandbox);
const fitness = sandbox.window.AAE_BOOKING_SOURCE.subcategories['Fitness Equipment'];
const items = fitness.flatMap((group) => group.items);
const priceOf = (name) => {
  const item = items.find((i) => i.name === name);
  assert.ok(item, `The fitness catalog must list "${name}".`);
  return item.price;
};

// 1. One line for every weight-stack machine is how the underpricing started.
assert.ok(
  !items.some((i) => /^home gym \/ cable machine$/i.test(i.name)),
  'The catalog must not sell every weight-stack machine as one "Home gym / cable machine" line.',
);

// 2. The tiers rise with the work, and the top one stays a custom quote.
const singleStack = priceOf('Home gym, single weight stack');
const dualStack = priceOf('Functional trainer / dual-stack cable machine');
const allInOne = priceOf('Smith machine / all-in-one trainer');
assert.ok(singleStack > 0 && dualStack > singleStack && allInOne > dualStack,
  `Machine prices must rise with the work: single stack $${singleStack}, dual stack $${dualStack}, all-in-one $${allInOne}.`);
assert.ok(priceOf('Power rack / squat rack') < singleStack,
  'A rack alone must cost less than a weight-stack machine.');
const multiStation = items.find((i) => i.name === 'Multi-station gym');
assert.equal(multiStation?.customQuote, true, 'A multi-station gym stays a custom quote.');

// Safety anchoring must still be offered on every weight-stack machine.
const anchoring = items.find((i) => i.name === 'Safety anchoring / wall securing');
for (const name of ['Home gym, single weight stack', 'Functional trainer / dual-stack cable machine', 'Smith machine / all-in-one trainer']) {
  assert.ok(anchoring.appliesTo.some((k) => name.toLowerCase().includes(k)),
    `Safety anchoring must be suggested for "${name}".`);
}

// An incline trainer (NordicTrack X-series: about 445 lb boxed, two people to
// assemble) is its own line. Josh Bhatia's X16 request on 2026-12-10 had no
// honest catalog price; the plain treadmill line is for standard treadmills.
const treadmill = priceOf('Treadmill assembly');
const inclineTrainer = priceOf('Incline trainer treadmill (NordicTrack X-series)');
assert.ok(inclineTrainer > treadmill,
  `An incline trainer must cost more than a standard treadmill: $${inclineTrainer} vs $${treadmill}.`);
assert.ok(inclineTrainer < singleStack,
  `An incline trainer must cost less than a weight-stack machine: $${inclineTrainer} vs $${singleStack}.`);

// 3. Every page that quotes these machines quotes the catalog.
const pricingPage = read('pricing.html');
for (const [name, price] of [
  ['Incline trainer treadmill (NordicTrack X-series)', inclineTrainer],
  ['Home gym, single weight stack', singleStack],
  ['Functional trainer / dual-stack cable machine', dualStack],
  ['Smith machine / all-in-one trainer', allInOne],
]) {
  assert.ok(pricingPage.includes(`<li><span>${name}</span><strong>$${price}</strong></li>`),
    `pricing.html must list "${name}" at the catalog's $${price}.`);
}

const pageClaims = [
  ['fitness-equipment-assembly-austin-tx.html', [['incline trainer such as a NordicTrack X-series $', inclineTrainer], ['single-stack home gym is $', singleStack], ['dual-stack cable machine $', dualStack], ['all-in-one trainer $', allInOne]]],
  ['fitness-equipment-assembly-dallas-tx.html', [['dual-stack cable machine is $', dualStack], ['all-in-one trainer $', allInOne]]],
  ['fitness-equipment-assembly-houston-tx.html', [['incline trainer such as a NordicTrack X-series $', inclineTrainer], ['single-stack home gym is $', singleStack], ['dual-stack cable machine $', dualStack], ['home gyms from $', singleStack]]],
  ['fitness-equipment-assembly-san-antonio-tx.html', [['incline trainer such as a NordicTrack X-series $', inclineTrainer], ['single-stack home gym is $', singleStack], ['all-in-one trainer $', allInOne]]],
  ['scripts/build-flagship-service-pages.mjs', [['incline trainer such as a NordicTrack X-series $', inclineTrainer], ['single-stack home gym is $', singleStack], ['dual-stack cable machine is $', dualStack], ['all-in-one trainer $', allInOne], ['home gyms from $', singleStack]]],
];
for (const [file, claims] of pageClaims) {
  const text = read(file);
  assert.ok(!/(home gym or cable machine|a cable machine) is \$\d+/.test(text),
    `${file} still prices every cable machine as one line.`);
  for (const [lead, price] of claims) {
    assert.ok(text.includes(`${lead}${price}`), `${file} must say "${lead}${price}".`);
  }
}

const llms = read('llms-full.txt');
assert.ok(llms.includes(`- Functional trainer / dual-stack cable machine: $${dualStack}`),
  'llms-full.txt is stale: run node scripts/generate-llms.mjs.');

console.log(`fitness machine tiers: single stack $${singleStack}, dual stack $${dualStack}, all-in-one $${allInOne}; pricing page, 4 service pages and llms-full.txt agree.`);

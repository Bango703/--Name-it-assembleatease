// What both iPhone apps' App Store frame specs must hold (store-captions.json,
// laid out by scripts/app-store-frames.py v3). Read by test-customer-native-app
// and test-easer-native-app so the two sets follow one rule.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

/** Every raw screen a frame shows, in any language. */
export function screensUsed(spec) {
  const names = new Set();
  for (const frame of Object.values(spec.frames)) {
    for (const variant of [frame, ...Object.values(frame.override || {})]) {
      if (variant.phone?.screen) names.add(variant.phone.screen);
      for (const lift of variant.lift || []) if (lift.screen) names.add(lift.screen);
    }
  }
  return names;
}

/** Every word a frame puts on screen in one language: headline, subline, pills, promises, labels. */
export function frameWords(frame, lang) {
  return [
    frame[lang]?.headline,
    frame[lang]?.subline,
    ...(frame.pills || []).map((pill) => pill[lang]),
    ...(frame.trust?.[lang] || []),
    ...(frame.stack || []).map((item) => item.label?.[lang]),
  ].filter(Boolean);
}

/**
 * Real job photos only, each once, except across the frames of one panorama,
 * which sit side by side in App Store order. Never a screen showing a league or app logos.
 */
export function assertPhotos(spec, { extension = /\.(jpg|png)$/, noCameraData = false } = {}) {
  const uses = new Map();
  spec.order.forEach((name, position) => {
    const frame = spec.frames[name];
    if (frame.photo) uses.set(frame.photo, [...(uses.get(frame.photo) || []), { position, pano: frame.pano || null }]);
    for (const item of frame.stack || []) uses.set(item.photo, [...(uses.get(item.photo) || []), { position, pano: null }]);
  });
  for (const [photo, where] of uses) {
    assert.match(photo, /^images\/real-[a-z0-9-]+\.[a-z]+$/, `${photo}: a real job photo`);
    assert.match(photo, extension, `${photo}: an allowed file type`);
    assert.ok(existsSync(photo), `${photo} exists`);
    assert.ok(!/hero-real-tv-console|real-tv-mount-console|real-tv-dawg-days/.test(photo), `${photo}: no screen showing a sports league or app logos`);
    if (noCameraData) assert.ok(!readFileSync(photo).includes(Buffer.from('Exif\0\0')), `${photo}: no camera or location data`);
    if (where.length === 1) continue;
    const count = where[0].pano?.[1];
    assert.ok(where.every((w) => w.pano && w.pano[1] === count) && where.length === count, `${photo}: used twice only as one panorama`);
    assert.deepEqual(where.map((w) => w.pano[0]).sort(), [...Array(count).keys()], `${photo}: each part of the panorama once`);
    assert.deepEqual(where.map((w) => w.position), [...Array(count).keys()].map((i) => where[0].position + i), `${photo}: the panorama's frames sit side by side`);
  }
}

/** The structure every frame needs: the order lists each frame once, and the first frame is a real job with the app. */
export function assertFrameSpec(spec, savedScreens) {
  assert.deepEqual([...spec.order].sort(), Object.keys(spec.frames).sort(), 'the App Store order lists each frame once');
  const first = spec.frames[spec.order[0]];
  assert.ok(first.photo && first.phone, 'the first frame shows a real job and the app');
  for (const screen of screensUsed(spec)) {
    assert.ok(savedScreens.includes(screen), `${screen}: every screen a frame shows is one the test takes`);
  }
  for (const [name, frame] of Object.entries(spec.frames)) {
    for (const lang of ['en', 'es']) {
      assert.ok(frame[lang]?.headline && frame[lang].headline.length <= 34, `${name} ${lang}: a headline of at most 34 characters (two lines)`);
      for (const words of frameWords(frame, lang)) {
        assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(words), `${name} ${lang}: no emojis`);
        assert.ok(!/\b(cheap|cheapest|discount|bargain|budget|barato|descuento|ganga)\b/i.test(words), `${name} ${lang}: premium positioning`);
      }
    }
    for (const lift of [...(frame.lift || []), ...Object.values(frame.override || {}).flatMap((v) => v.lift || [])]) {
      const [x0, y0, x1, y1] = lift.box;
      assert.ok(x0 >= 0 && y0 >= 0 && x1 <= 1320 && y1 <= 2868 && x1 > x0 && y1 > y0, `${name}: a lifted box inside the 1320 x 2868 screen`);
    }
  }
}

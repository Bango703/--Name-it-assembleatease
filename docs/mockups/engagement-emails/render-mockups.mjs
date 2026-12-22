/**
 * Renders every mockup to PNG at 640px (desktop client) and 390px (phone).
 *
 *   node docs/mockups/engagement-emails/render-mockups.mjs <outDir> [--dark]
 *
 * Images under https://www.assembleatease.com/images/ are served from the local
 * images/ folder, so a render never depends on the live site being deployed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { buildAll, writeGallery } from './build-mockups.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const outDir = path.resolve(process.argv[2] || path.join(HERE, 'png'));
const dark = process.argv.includes('--dark');
fs.mkdirSync(outDir, { recursive: true });

const mockups = buildAll();
writeGallery(path.join(HERE, 'index.html'), { built: mockups });
writeGallery(path.join(outDir, 'index.html'), { built: mockups, mode: 'srcdoc' });
const browser = await chromium.launch();
try {
  for (const [label, width] of [['desktop', 640], ['mobile', 390]]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: dark ? 'dark' : 'light',
    });
    await context.route('https://www.assembleatease.com/images/**', (route) => {
      const name = decodeURIComponent(new URL(route.request().url()).pathname.replace(/^\/images\//, ''));
      const file = path.join(ROOT, 'images', name);
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
      const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      return route.fulfill({ status: 200, contentType: type, body: fs.readFileSync(file) });
    });
    const page = await context.newPage();
    for (const m of mockups) {
      await page.goto(`file:///${m.file.replace(/\\/g, '/')}`, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      const shot = path.join(outDir, `${m.slug}-${label}${dark ? '-dark' : ''}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      console.log(shot);
    }
    await context.close();
  }
} finally {
  await browser.close();
}

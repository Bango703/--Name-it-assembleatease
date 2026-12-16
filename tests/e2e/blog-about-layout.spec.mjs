// Blogs and About pages (owner, 2026-12-16, with four screenshots): photos sat in
// blue boxes, the last blog card stood alone on its row, and "Texas-based" and
// "Same-day" broke across two lines. In a real browser:
//   - every row of blog cards ends full for any number of articles, because the
//     weekly writer adds them one at a time;
//   - card photos fill their space;
//   - each About phrase stays on one line inside its box, down to a small phone.
import { test, expect } from '@playwright/test';

for (const width of [1440, 1000, 820]) {
  test(`blog card rows end full for 1 to 13 articles at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/blog/index.html');
    const problems = await page.evaluate(() => {
      const grid = document.querySelector('#furniture-guides .guides-grid');
      const card = grid.querySelector('.guide-card');
      const out = [];
      for (let n = 1; n <= 13; n += 1) {
        grid.replaceChildren(...Array.from({ length: n }, () => card.cloneNode(true)));
        const edge = grid.getBoundingClientRect();
        const rows = new Map();
        for (const el of grid.children) {
          const r = el.getBoundingClientRect();
          const row = rows.get(Math.round(r.top)) || { left: Infinity, right: 0 };
          rows.set(Math.round(r.top), { left: Math.min(row.left, r.left), right: Math.max(row.right, r.right) });
          const photo = el.querySelector('.guide-thumb').getBoundingClientRect();
          if (photo.width < photo.height) out.push(`${n} articles: a photo is taller than it is wide`);
        }
        for (const row of rows.values()) if (Math.abs(row.left - edge.left) > 1 || Math.abs(row.right - edge.right) > 1) out.push(`${n} articles: a row is not full`);
      }
      return out;
    });
    expect(problems).toEqual([]);
  });
}

for (const path of ['/blog/index.html', '/index.html']) {
  test(`blog card photos fill their space and load on ${path}`, async ({ page }) => {
    await page.goto(path);
    const photos = await page.evaluate(async () => {
      const imgs = [...document.querySelectorAll('.guide-thumb img')];
      return Promise.all(imgs.map(async (img) => {
        img.loading = 'eager';
        await img.decode().catch(() => {});
        return { src: img.getAttribute('src'), loaded: img.naturalWidth > 0, fit: getComputedStyle(img).objectFit };
      }));
    });
    expect(photos.length).toBeGreaterThan(5);
    expect(photos.filter((p) => !p.loaded || p.fit !== 'cover')).toEqual([]);
  });
}

for (const width of [1440, 1024, 390, 320]) {
  test(`About phrases stay on one line at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/about.html');
    await page.evaluate(() => document.fonts.ready);
    const broken = await page.locator('.about-stat-big').evaluateAll((els) => els.filter((el) => {
      const box = el.parentElement.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const text = range.getBoundingClientRect();
      return range.getClientRects().length !== 1 || text.left < box.left || text.right > box.right;
    }).map((el) => el.textContent));
    expect(broken).toEqual([]);
  });
}

// The item picker of /book on a phone: one layout for every service.
//
// Owner, 2026-12-08, with five phone screenshots: the category pills wrapped
// into two to five rows depending on the service, the section's name was
// printed three times, and the search box sat at a different height on every
// service. Measured at 360px before the fix: TV Mounting showed five rows of
// pills and not one bookable item on the first screen; the first item started
// between 348px and 559px down, depending on the service.
//
// The cause was two CSS rules for the one pill row that disagreed; the older
// one, an id selector, always won and put the wrapping back. These tests hold
// the single layout: one row of pills that scrolls sideways, the same order and
// positions on every service, items on the first screen, nothing broken.
// No request leaves this machine: /api/* is answered with empty JSON.
import { test, expect } from '@playwright/test';

const SERVICES = ['Furniture Assembly', 'Mounting & Hanging', 'Smart Home', 'Fitness Equipment', 'Outdoor & Playsets', 'Office Assembly'];
const PHONES = [{ width: 390, height: 844 }, { width: 360, height: 740 }];

async function open(page, viewport, service) {
  await page.setViewportSize(viewport);
  await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.goto('/book?service=' + encodeURIComponent(service));
  await page.waitForFunction((name) => window.BOOK && BOOK.currentSvc === name && BOOK.itemStage === 'items', service);
  // The screen scrolls itself into place, and the row is measured again once
  // the web font has arrived (the pills change width with it).
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
}

function measure(page) {
  return page.evaluate(() => {
    const box = (el) => (el ? el.getBoundingClientRect() : null);
    const shown = (el) => !!el && el.getBoundingClientRect().height > 0;
    const row = document.getElementById('item-section-switcher');
    const pills = [...row.querySelectorAll('.item-section-btn')];
    const firstItem = document.querySelector('#item-list-wrap .subcat-item');
    const note = document.querySelector('#item-list-wrap .subcat-group-note');
    return {
      pills: pills.length,
      pillRows: new Set(pills.map((p) => Math.round(p.getBoundingClientRect().top))).size,
      pillHeights: [...new Set(pills.map((p) => Math.round(p.getBoundingClientRect().height)))],
      rowHeight: Math.round(box(row).height),
      // The same 4px the page uses before it calls the row scrollable.
      rowScrolls: row.scrollWidth - row.clientWidth > 4,
      rowClasses: row.className,
      firstPillLeft: pills[0] ? Math.round(box(pills[0]).left) : null,
      headingLeft: Math.round(box(document.getElementById('item-screen-heading')).left),
      sectionTitleShown: shown(document.getElementById('item-browser-title')),
      groupNoteShown: shown(note),
      searchTop: Math.round(box(document.getElementById('item-search-wrap')).top),
      searchBelowRow: box(document.getElementById('item-search-wrap')).top >= box(row).bottom - 1,
      firstItemTop: Math.round(box(firstItem).top),
      itemsOnFirstScreen: [...document.querySelectorAll('#item-list-wrap .subcat-item')].filter((i) => {
        const r = i.getBoundingClientRect();
        return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight;
      }).length,
      backTop: Math.round(box(document.querySelector('.item-back-btn')).top),
      stepBarBottom: Math.round(box(document.querySelector('.book-progress')).bottom),
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

for (const phone of PHONES) {
  test(`phone ${phone.width}px: every service has the same picker layout, with items on the first screen`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const seen = [];
    for (const service of SERVICES) {
      await open(page, phone, service);
      const m = await measure(page);
      seen.push({ service, ...m });

      expect(m.pills, `${service}: has sections to switch between`).toBeGreaterThanOrEqual(2);
      expect(m.pillRows, `${service}: the pills are one row, however many there are`).toBe(1);
      expect(m.pillHeights, `${service}: every pill is a full touch target`).toEqual([44]);
      expect(m.rowHeight, `${service}: the row stays compact`).toBeLessThanOrEqual(58);
      expect(m.firstPillLeft, `${service}: the first pill starts on the page's left line`).toBe(m.headingLeft);
      expect(m.sectionTitleShown, `${service}: the section name is not printed a third time`).toBe(false);
      expect(m.groupNoteShown, `${service}: a group is one line on a phone`).toBe(false);
      expect(m.searchBelowRow, `${service}: search sits directly under the pills`).toBe(true);
      expect(m.backTop, `${service}: "Back to services" opens below the sticky step bar`).toBeGreaterThanOrEqual(m.stepBarBottom);
      // 316px with "Back to services" in view; it was 391px to 602px, by service.
      expect(m.firstItemTop, `${service}: the first bookable item is near the top`).toBeLessThanOrEqual(330);
      expect(m.itemsOnFirstScreen, `${service}: bookable items are on the first screen`).toBeGreaterThanOrEqual(2);
      expect(m.pageOverflow, `${service}: the page itself never scrolls sideways`).toBeLessThanOrEqual(1);
      // A row with more sections than fit says so at its right edge.
      expect(m.rowClasses.includes('more-right'), `${service}: the fade matches whether more is off-screen`).toBe(m.rowScrolls);
    }
    // The same positions on every service: that is the layout being one component.
    for (const key of ['searchTop', 'firstItemTop', 'rowHeight', 'backTop']) {
      expect(new Set(seen.map((s) => s[key])).size, `${key} is identical on every service: ${seen.map((s) => `${s.service}=${s[key]}`).join(', ')}`).toBe(1);
    }
    expect(errors).toEqual([]);
  });
}

test('phone: a far section is reachable, stays in view once chosen, and booking still adds up', async ({ page }) => {
  await open(page, PHONES[0], 'Furniture Assembly');
  const row = page.locator('#item-section-switcher');
  await expect(row).toHaveClass(/more-right/);
  await expect(row).not.toHaveClass(/more-left/);

  await page.getByText('Sectional sofa (L-shape)', { exact: false }).first().click();
  await expect(page.getByTestId('running-subtotal')).toHaveText('$159');

  // Swipe to the end of the row and choose the last section.
  await row.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  await expect(row).toHaveClass(/more-left/);
  await expect(row).not.toHaveClass(/more-right/);
  const last = row.locator('.item-section-btn').last();
  const lastName = (await last.innerText()).trim();
  await last.click();
  await page.waitForFunction((name) => BOOK.currentGroup === name, lastName);
  const chosen = await page.evaluate(() => {
    const r = document.querySelector('#item-section-switcher .item-section-btn.is-active').getBoundingClientRect();
    return { left: r.left, right: r.right, width: window.innerWidth };
  });
  expect(chosen.left, 'the chosen pill is on screen').toBeGreaterThanOrEqual(0);
  expect(chosen.right, 'the chosen pill is on screen').toBeLessThanOrEqual(chosen.width);

  // A second item from another section: the total and the per-section counts follow.
  await page.locator('#item-list-wrap .subcat-item').first().click();
  const total = await page.getByTestId('running-subtotal').innerText();
  expect(Number(total.replace(/[^0-9.]/g, ''))).toBeGreaterThan(159);
  const badges = await page.evaluate(() => {
    const rowBox = document.getElementById('item-section-switcher').getBoundingClientRect();
    return [...document.querySelectorAll('.item-section-count')].map((b) => ({ text: b.textContent, clipped: b.getBoundingClientRect().top < rowBox.top - 0.5 }));
  });
  expect(badges.map((b) => b.text)).toEqual(['1', '1']);
  expect(badges.some((b) => b.clipped), 'the selected-count badge is not cut off by the scrolling row').toBe(false);

  // Search still looks through every section, from the same place.
  await page.fill('#item-search', 'desk');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('#item-list-wrap .subcat-item')]
    .filter((i) => i.getBoundingClientRect().height > 0).length), { message: 'a search from Storage & Entryway finds desks in other sections' }).toBeGreaterThan(0);
});

test('desktop: the picker is unchanged in kind (section title shown, no edge fade)', async ({ page }) => {
  await open(page, { width: 1440, height: 900 }, 'Mounting & Hanging');
  const m = await measure(page);
  expect(m.sectionTitleShown).toBe(true);
  expect(m.rowClasses).not.toMatch(/more-left|more-right/);
  expect(m.pageOverflow).toBeLessThanOrEqual(1);
  await page.getByText('TV 41"–55" (standard wall)', { exact: false }).first().click();
  await expect(page.locator('#s1-next')).toBeEnabled();
});

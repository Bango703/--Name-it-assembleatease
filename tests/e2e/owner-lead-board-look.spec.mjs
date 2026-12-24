// The Leads board's look (owner, 2026-12-24: "dont like the way it look",
// about four equal lanes where three said "No requests" and two tall cards
// stacked a full-width "Open case" button under a line that repeated the lane).
//
// In a real browser, at the owner's 1920x1080 and at 125% and 150% zoom
// (1536x864, 1280x720), with boards the server builds
// (tests/e2e/fixtures/lead-board-fixtures.mjs): none open, two waiting on the
// customer, and about a dozen across every lane with long titles and excerpts.
// It holds:
//   - each lane shows its name and count, and the count is the cards drawn in
//     it, which are the server's list;
//   - a lane with no requests is a thin line, shorter than any lane with one;
//     with nothing open the lanes sit in one row of zeros above one message;
//   - the excerpt is two lines at most, so no card grows with a long request;
//   - the card is the one target that opens its record, by click anywhere on
//     it and by Enter, with a visible focus ring; there is no separate Open
//     button; the card's other controls, the gaps between them, the ref and a
//     text selection never open it, and every hover title still shows;
//   - a board that was only partly read never shows a lane as a confirmed
//     zero (as on the chip: "unknown", or "at least N");
//   - a step that only repeats the lane (the server's nextStepIsLane) is not
//     drawn, and every other step is;
//   - nothing in a lane spills out of it.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import { BOARDS, NOW, liveOpsFor, partialEmptyBoard, partialPairBoard } from './fixtures/lead-board-fixtures.mjs';

const VIEWPORTS = [{ width: 1920, height: 1080 }, { width: 1536, height: 864 }, { width: 1280, height: 720 }];
const SHOTS = process.env.LEAD_BOARD_SHOTS || '';

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openBoard(page, name, viewport = VIEWPORTS[0], build = BOARDS[name]) {
  const leads = build();
  const sent = [];
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    sent.push(url.pathname + url.search);
    if (url.pathname === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (url.pathname === '/api/owner/live-ops') return json(route, liveOpsFor(leads));
    if (url.pathname === '/api/owner/cases') {
      const caseId = url.searchParams.get('caseId');
      if (caseId) {
        const lead = leads.laneOrder.flatMap(l => leads.lanes[l]).find(l => l.caseId === caseId);
        return json(route, {
          case: { id: caseId, ref: lead ? lead.ref : 'AAE-CS-UNKNOWN', status: 'open', type: 'support', typeLabel: 'Support Request', statusLabel: 'open', customer: { name: 'Fixture Person', email: '' }, availableActions: [] },
          events: [],
        });
      }
      return json(route, { summary: {}, views: {}, cases: [], hiddenTestCases: 0 });
    }
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await expect(page.locator('#ops-leads .lead-board')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { leads, sent };
}

// Everything the checks measure, read in the page.
function measure() {
  const box = el => el.getBoundingClientRect();
  const lanes = [...document.querySelectorAll('#ops-leads .lead-lane')].map(lane => {
    const r = box(lane);
    const spills = [...lane.querySelectorAll('*')].filter(el => {
      const e = box(el);
      if (e.width < 1 || e.height < 1 || el.closest('.sr-only')) return false;
      return e.left < r.left - 1 || e.right > r.right + 1;
    }).map(el => `${el.tagName.toLowerCase()}.${el.className}`);
    return {
      lane: lane.dataset.lane,
      label: lane.querySelector('.lead-lane-head').textContent,
      count: lane.querySelector('.lead-lane-count').textContent,
      cards: [...lane.querySelectorAll('.lead-card')].map(c => c.dataset.leadKey),
      height: r.height,
      width: r.width,
      sideScroll: lane.scrollWidth - lane.clientWidth,
      spills,
    };
  });
  const details = [...document.querySelectorAll('#ops-leads .lead-detail')].map(el => ({
    lines: Math.round(box(el).height / parseFloat(getComputedStyle(el).lineHeight)),
  }));
  const cards = [...document.querySelectorAll('#ops-leads .lead-card')].map(c => ({ key: c.dataset.leadKey, height: box(c).height }));
  return { lanes, details, cards, pageSideScroll: document.documentElement.scrollWidth - window.innerWidth };
}

for (const viewport of VIEWPORTS) {
  for (const name of Object.keys(BOARDS)) {
    test(`${name} board at ${viewport.width}x${viewport.height}: counts are the cards, empty lanes are thin, nothing spills`, async ({ page }) => {
      const { leads } = await openBoard(page, name, viewport);
      await page.locator('#ops-leads-panel').scrollIntoViewIfNeeded();
      const m = await page.evaluate(measure);
      if (SHOTS) await page.locator('#ops-leads-panel').screenshot({ path: `${SHOTS}/lead-board-${name}-${viewport.width}.png` });

      // Every lane the server sent, in its order, named, counted by its own cards.
      expect(m.lanes.map(l => l.lane)).toEqual(leads.laneOrder);
      for (const lane of m.lanes) {
        const list = leads.lanes[lane.lane];
        expect(lane.label, `${lane.lane} shows its name`).toContain(leads.laneLabels[lane.lane]);
        expect(lane.count, `${lane.lane} count`).toBe(String(lane.cards.length));
        expect(lane.cards, `${lane.lane} cards are the server's list`).toEqual(list.map(l => l.key));
        expect(lane.sideScroll, `${lane.lane} scrolls sideways`).toBeLessThanOrEqual(0);
        expect(lane.spills, `${lane.lane}: elements outside the lane`).toEqual([]);
      }
      expect(m.pageSideScroll).toBeLessThanOrEqual(0);

      const empty = m.lanes.filter(l => !l.cards.length);
      const full = m.lanes.filter(l => l.cards.length);
      for (const lane of empty) expect(lane.height, `${lane.lane} is one thin line`).toBeLessThanOrEqual(48);
      if (full.length) {
        const shortestFull = Math.min(...full.map(l => l.height));
        for (const lane of empty) expect(lane.height, `${lane.lane} is shorter than a lane with requests`).toBeLessThan(shortestFull);
      } else {
        // Nothing open: one row of zeros, then one message for the whole board.
        await expect(page.locator('#ops-leads .lead-board')).toHaveClass(/is-quiet/);
        const tops = new Set(await page.locator('#ops-leads .lead-lane').evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top))));
        expect(tops.size, 'the empty lanes sit in one row').toBe(1);
        await expect(page.locator('#ops-leads .c-empty')).toHaveText('No requests are waiting. Quote, contact-form and phone requests appear here as they arrive.');
        await expect(page.locator('#ops-leads .lead-lane-empty')).toHaveCount(0);
      }

      // Two lines of the customer's words at most, so a long request never grows its card.
      for (const d of m.details) expect(d.lines).toBeLessThanOrEqual(2);
      const plain = await page.locator('#ops-leads .lead-card').evaluateAll(els => els
        .filter(el => !el.querySelector('.lead-risk, .lead-match, .lead-actions'))
        .map(el => ({ key: el.dataset.leadKey, height: el.getBoundingClientRect().height })));
      for (const c of plain) expect(c.height, `${c.key} is compact`).toBeLessThanOrEqual(240);

      // One way in: no Open button beside a card that already opens.
      await expect(page.locator('#ops-leads .lead-card').getByRole('button', { name: /^Open (case|booking)$/ })).toHaveCount(0);
    });
  }
}

test('the owner\'s two waiting requests: one row, compact cards, no line that repeats the lane', async ({ page }) => {
  const { leads } = await openBoard(page, 'pair');
  const lane = page.locator('#ops-leads [data-lane="waiting_customer"]');
  await expect(lane.locator('.lead-card')).toHaveCount(2);
  for (const lead of leads.lanes.waiting_customer) expect(lead.nextStepIsLane).toBe(true);
  await expect(page.locator('#ops-leads .lead-next')).toHaveCount(0);
  await expect(page.locator('#ops-leads')).not.toContainText('Waiting for their reply.');
  const tops = await lane.locator('.lead-card').evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top)));
  expect(new Set(tops).size, 'the two cards share one row').toBe(1);
  // Name and age on one line; source and ref on one quiet line.
  const card = lane.locator('.lead-card').first();
  const head = await card.locator('.lead-card-head').evaluate(el => ({ name: el.querySelector('.lead-name').getBoundingClientRect().top, age: el.querySelector('.lead-age').getBoundingClientRect().top }));
  expect(Math.abs(head.name - head.age)).toBeLessThan(4);
  await expect(card.locator('.lead-meta .lead-source')).toHaveText('Contact form');
  await expect(card.locator('.lead-meta .lead-ref')).toHaveText(leads.lanes.waiting_customer[0].ref);
  // The reply-deadline footer stays.
  await expect(page.locator('#ops-leads .lead-foot')).toContainText('America/Chicago');
});

test('a step that says more than its lane is drawn: a sent quote, a held request, a likely booked one', async ({ page }) => {
  const { leads } = await openBoard(page, 'spread');
  for (const laneName of leads.laneOrder) {
    for (const lead of leads.lanes[laneName]) {
      const next = page.locator(`#ops-leads .lead-card[data-lead-key="${lead.key}"] .lead-next`);
      if (lead.nextStepIsLane) await expect(next, lead.key).toHaveCount(0);
      else await expect(next, lead.key).toHaveText(lead.nextStep);
    }
  }
  await expect(page.locator('#ops-leads .lead-card', { hasText: 'AAE-LOOKSENT01' }).locator('.lead-next')).toHaveText('Quote sent. Waiting for their approval.');
});

test('the card opens its case on a click anywhere on it, and on Enter, with a visible focus ring', async ({ page }) => {
  const { leads, sent } = await openBoard(page, 'pair');
  const lead = leads.lanes.waiting_customer[0];
  const card = page.locator(`#ops-leads .lead-card[data-lead-key="${lead.key}"]`);
  await expect(card).toHaveClass(/is-openable/);
  // A click on the customer's words, away from the title, opens the case.
  await card.scrollIntoViewIfNeeded();
  const words = await card.locator('.lead-detail').boundingBox();
  await page.mouse.click(words.x + words.width / 2, words.y + words.height / 2);
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
  await expect.poll(() => sent.includes(`/api/owner/cases?caseId=${lead.caseId}`)).toBe(true);

  // Back to Live Ops; reach the card from the keyboard and press Enter.
  const second = leads.lanes.waiting_customer[1];
  await page.evaluate(() => document.querySelector('.sidebar-nav a[data-view="liveops"]').click());
  await expect(page.locator('#ops-leads .lead-board')).toBeVisible();
  const open = page.locator(`#ops-leads .lead-card[data-lead-key="${second.key}"] .lead-open`);
  await expect(open).toHaveAccessibleName(`Open case: ${second.item}`);
  await page.locator(`#ops-leads .lead-card[data-lead-key="${lead.key}"] .lead-open`).focus();
  await page.keyboard.press('Tab');
  // The ref between the two titles is not a stop; the next title is.
  await expect(open).toBeFocused();
  const ring = await page.locator(`#ops-leads .lead-card[data-lead-key="${second.key}"]`).evaluate(el => getComputedStyle(el).outlineStyle);
  expect(ring).toBe('solid');
  await page.keyboard.press('Enter');
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
  await expect.poll(() => sent.includes(`/api/owner/cases?caseId=${second.caseId}`)).toBe(true);
});

test('a card\'s own controls take their own clicks; a request with no record keeps Email', async ({ page }) => {
  const { leads } = await openBoard(page, 'spread');
  // Every control on an openable card is the element under the pointer.
  const covered = await page.locator('#ops-leads .lead-card.is-openable').evaluateAll(cards => cards.flatMap(card => [...card.querySelectorAll('.lead-actions .btn, .lead-link')].filter(el => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !(hit && el.contains(hit));
  }).map(el => `${card.dataset.leadKey}: ${el.textContent}`)));
  expect(covered).toEqual([]);
  // A booking quote opens its booking; a case opens its case.
  const quote = leads.lanes.needs_you.find(l => l.ref === 'AAE-LOOKQUOTE1');
  await expect(page.locator(`#ops-leads .lead-card[data-lead-key="${quote.key}"] .lead-open`)).toHaveAttribute('data-lead-open-booking', quote.bookingId);
  // A started quote has no record: no card target, and Email is its action.
  const started = leads.lanes.needs_you.find(l => l.ref === 'MR-LOOK1');
  const startedCard = page.locator(`#ops-leads .lead-card[data-lead-key="${started.key}"]`);
  await expect(startedCard).not.toHaveClass(/is-openable/);
  await expect(startedCard.locator('.lead-open')).toHaveCount(0);
  await expect(startedCard.getByRole('link', { name: 'Email' })).toHaveAttribute('href', /^mailto:lindsay@example\.test\?subject=/);
  // Review draft still opens the draft window, not the booking.
  await page.locator(`#ops-leads .lead-card[data-lead-key="${quote.key}"]`).getByRole('button', { name: 'Review draft' }).click();
  await expect(page.locator('.topbar-title')).not.toHaveText('Bookings');
});

test('a near miss between buttons, the ref, or selecting the words never opens the case; hover titles show', async ({ page }) => {
  const { sent } = await openBoard(page, 'spread');
  const opened = () => sent.filter(p => p.startsWith('/api/owner/cases?caseId=')).length;
  const stays = async what => {
    await expect(page.locator('.topbar-title'), what).not.toHaveText('Cases');
    expect(opened(), what).toBe(0);
  };

  // Every element that carries a hover title is the element under the
  // pointer, so its title shows (the exact time, the full words, the due time).
  const hidden = await page.locator('#ops-leads .lead-card.is-openable').evaluateAll(cards => cards.flatMap(card => [...card.querySelectorAll('[title]')].filter(el => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
    return !(hit && el.contains(hit));
  }).map(el => `${card.dataset.leadKey}: ${el.className}`)));
  expect(hidden).toEqual([]);

  // The gap between two buttons in a row of actions.
  const gaps = await page.locator('#ops-leads .lead-card.is-openable .lead-actions').evaluateAll(rows => rows.flatMap(row => {
    const kids = [...row.children];
    const out = [];
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i - 1].getBoundingClientRect();
      const b = kids[i].getBoundingClientRect();
      if (Math.abs(a.top - b.top) < 2 && b.left - a.right >= 2) out.push({ key: row.closest('.lead-card').dataset.leadKey, i });
    }
    return out;
  }));
  expect(gaps.length, 'the spread board has buttons side by side').toBeGreaterThan(0);
  for (const gap of gaps) {
    const row = page.locator(`#ops-leads .lead-card[data-lead-key="${gap.key}"] .lead-actions`);
    await row.scrollIntoViewIfNeeded();
    const point = await row.evaluate((el, i) => {
      const a = el.children[i - 1].getBoundingClientRect();
      const b = el.children[i].getBoundingClientRect();
      return { x: (a.right + b.left) / 2, y: (a.top + a.bottom) / 2 };
    }, gap.i);
    await page.mouse.click(point.x, point.y);
    await stays(`the gap before button ${gap.i} on ${gap.key}`);
  }

  // The ref is selected for copying, not opened.
  const ref = page.locator('#ops-leads .lead-card.is-openable .lead-ref').first();
  await ref.click();
  await stays('a click on the ref');
  expect(await page.evaluate(() => String(window.getSelection()))).toMatch(/^AAE-/);

  // Dragging across the customer's words selects them and stays on the board.
  const words = page.locator('#ops-leads .lead-card.is-openable .lead-detail').first();
  await words.scrollIntoViewIfNeeded();
  const r = await words.boundingBox();
  await page.mouse.move(r.x + 2, r.y + 6);
  await page.mouse.down();
  await page.mouse.move(r.x + r.width / 2, r.y + 6, { steps: 5 });
  await page.mouse.up();
  await stays('a text selection on the words');
  expect((await page.evaluate(() => String(window.getSelection()))).length).toBeGreaterThan(3);
});

test('a board that was only partly read never shows a lane as a confirmed zero', async ({ page }) => {
  const { leads } = await openBoard(page, 'partial-empty', VIEWPORTS[0], partialEmptyBoard);
  expect(leads.complete).toBe(false);
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText('Needs you: unknown');
  for (const lane of leads.laneOrder) {
    const count = page.locator(`#ops-leads [data-lane-count="${lane}"]`);
    await expect(count, lane).toHaveText('unknown');
    await expect(count, lane).toHaveAttribute('data-count', '0');
  }
  await expect(page.locator('#ops-leads .c-empty')).toHaveText('No requests found in the lists that loaded. This is not a confirmed zero.');
  if (SHOTS) await page.locator('#ops-leads-panel').screenshot({ path: `${SHOTS}/lead-board-partial-empty-1920.png` });
});

test('a partly read board with requests counts each lane as at least its cards', async ({ page }) => {
  const { leads } = await openBoard(page, 'partial-pair', VIEWPORTS[0], partialPairBoard);
  for (const lane of leads.laneOrder) {
    const list = leads.lanes[lane];
    const count = page.locator(`#ops-leads [data-lane-count="${lane}"]`);
    await expect(count, lane).toHaveText(list.length ? `at least ${list.length}` : 'unknown');
    await expect(count, lane).toHaveAttribute('data-count', String(list.length));
    await expect(page.locator(`#ops-leads [data-lane="${lane}"] .lead-card`)).toHaveCount(list.length);
  }
});

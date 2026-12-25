// Every owner screen at every zoom width (owner, 2026-12-23: "i work on web so
// zooming in and out tends to change things ... when you put them in place it's
// not laid out and sized correctly so i have to change the zoom").
//
// Browser zoom changes the CSS viewport: on the owner's 1920x1080 monitor, 67%
// zoom is a 2880x1620 window and 200% is 960x540. Each test opens one screen at
// one of those sizes with full-length data (tests/e2e/fixtures/
// owner-layout-fixtures.mjs) and checks, in the page:
//   a. the page never scrolls sideways;
//   b. no text in a number card, header, tab, button, pill or field label is
//      cut short by an ellipsis or by clipping (a table cell or list row may
//      shorten its text only when it carries the full text as a title);
//   c. every visible button, input, textarea and select is fully inside the
//      window and inside every box that clips it, and nothing covers it;
//   d. no two visible controls overlap.
// It also records, without failing: inner scroll boxes, number-card rows that
// leave a gap wider than a card, tiles in one row with unequal heights, row
// actions that sit at different x positions, controls that wrapped alone onto
// a line, short labels that broke onto a second line, text printed over other
// text, and large boxes that hold almost nothing. When one box cuts a whole
// list, the first two rows are named and the rest are folded into one line
// with the count.
//
// Environment:
//   OWNER_LAYOUT_VIEWPORTS  comma list of WxH (default: the guard set below)
//   OWNER_LAYOUT_SHOTS      folder for <screen>-<width>.png window screenshots
//   OWNER_LAYOUT_REPORT     folder for <screen>-<w>x<h>.json findings
// No request leaves this machine: /api/* is answered from the fixtures.
import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOW, createOwnerLayoutApi } from './fixtures/owner-layout-fixtures.mjs';

// The committed guard set keeps CI time reasonable. The full zoom set is
// 2880x1620,2400x1350,2133x1200,1920x1080,1745x982,1536x864,1440x900,1366x768,1280x720,1097x617,960x540.
const GUARD_VIEWPORTS = '2400x1350,1920x1080,1536x864,1280x720,1097x617';
const VIEWPORTS = (process.env.OWNER_LAYOUT_VIEWPORTS || GUARD_VIEWPORTS).split(',').map(s => s.trim()).filter(Boolean).map(s => {
  const [width, height] = s.toLowerCase().split('x').map(Number);
  if (!width || !height) throw new Error(`OWNER_LAYOUT_VIEWPORTS: "${s}" is not WIDTHxHEIGHT`);
  return { width, height };
});
const SHOTS = process.env.OWNER_LAYOUT_SHOTS || '';
const REPORT = process.env.OWNER_LAYOUT_REPORT || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (REPORT) mkdirSync(REPORT, { recursive: true });

const LIVE_READY = ['#ops-summary .kpi', '#ops-leads .lead-board', '#ops-quote-agent .qa-agent-row [data-qa-agent-details]'];
const clickFinTab = tab => async page => { await page.click(`.fin-tabbar [data-fin-tab="${tab}"]`); };

// Every sidebar destination, plus the sub-views and records that change the
// layout. scope: the parts the checks read (default: the topbar and the open
// screen); exclude: parts another entry already checks.
const SCREENS = [
  { name: 'liveops', view: 'liveops', ready: LIVE_READY, exclude: ['#ops-leads-panel'], scope: ['.main', '.sidebar'] },
  { name: 'leads', view: 'liveops', ready: LIVE_READY, scope: ['#ops-leads-panel'], reveal: '#ops-leads-panel' },
  { name: 'leads-agent-details', view: 'liveops', ready: LIVE_READY, scope: ['#ops-quote-agent'], reveal: '#ops-leads-panel',
    act: async page => { await page.click('#ops-quote-agent [data-qa-agent-details]'); }, then: ['#ops-quote-agent [data-qa-agent-panel-details]'] },
  { name: 'today', view: 'today', ready: ['#today-list .today-job-card'] },
  { name: 'bookings', view: 'bookings', ready: ['#stats-row .kpi', '#bookings-view .booking-card'] },
  { name: 'bookings-record', view: 'bookings', ready: ['#bookings-view .booking-card'], scope: ['#detail-panel'],
    act: async page => { await page.locator('#bookings-view .booking-card').first().click(); }, then: ['#detail-panel.open'] },
  { name: 'messages', view: 'messages', ready: ['#inbox-kpis .kpi', '#inbox-list .inbox-row'],
    act: async page => { await page.locator('#inbox-list .inbox-row').first().click(); }, then: ['#sms-panel #sms-thread-body .msg', '#sms-ai .ai-card'] },
  { name: 'cases', view: 'cases', ready: ['#cases-list .cases-row', '#cases-detail [data-case-pane="overview"]', '#cases-ai .ai-card'] },
  { name: 'cases-communication', view: 'cases', ready: ['#cases-detail [data-case-pane="overview"]', '#cases-ai .ai-card'], scope: ['#cases-detail'],
    act: async page => { await page.click('#cases-detail [data-case-tab="communication"]'); }, then: ['#cases-contact-form'] },
  { name: 'cases-timeline', view: 'cases', ready: ['#cases-detail [data-case-pane="overview"]', '#cases-ai .ai-card'], scope: ['#cases-detail'],
    act: async page => { await page.click('#cases-detail [data-case-tab="timeline"]'); }, then: ['#cases-detail .cases-timeline'] },
  { name: 'phone-calls', view: 'voice-calls', ready: ['#voice-calls-kpis .kpi', '#voice-calls-list .voice-call-row'],
    act: async page => { await page.locator('#voice-calls-list .voice-call-row').first().click(); } },
  { name: 'easers', view: 'assemblers', ready: ['#asm-stats-row .kpi', '#asm-tbody tr [data-view-asm]'] },
  { name: 'easer-record', view: 'assemblers', ready: ['#asm-tbody tr [data-view-asm]'], scope: ['#asm-detail-modal'],
    act: async page => { await page.locator('#asm-tbody [data-view-asm]').first().click(); }, then: ['#asm-detail-modal.open #asm-detail-body'] },
  { name: 'easer-waitlist', view: 'waitlist', ready: ['#wl-stats-row .kpi', '#wl-tbody tr'] },
  { name: 'easer-notices', view: 'easer-notices', ready: ['#easer-notices-body [data-notice]', '#easer-history-body tr', '#easer-custom-notice [data-count="audience"]'] },
  // The composer at its longest: a 120-character subject and a long message.
  { name: 'easer-notices-compose', view: 'easer-notices', ready: ['#easer-notices-body [data-notice]', '#easer-custom-notice [data-count="audience"]'], scope: ['#easer-custom-notice'],
    act: async page => {
      await page.fill('#easer-compose-subject', 'Holiday hours, offers, payouts and customer messages for the week between Christmas and New Year, all in one place');
      await page.fill('#easer-compose-message', Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: offers come in as usual between Christmas and New Year, and payouts follow the bank holiday calendar. Switch to Offline in your dashboard when you take time off.`).join('\n\n'));
      await page.click('#easer-custom-notice [data-list="audience"]');
    }, then: ['#easer-custom-notice [data-open-list]'] },
  // A list opened inside a built-in card: the cards beside it keep their size.
  { name: 'easer-notices-open-list', view: 'easer-notices', ready: ['#easer-notices-body [data-notice] [data-list]'], scope: ['#easer-notices-body'],
    act: async page => { await page.locator('#easer-notices-body [data-notice] [data-list]').first().click(); }, then: ['#easer-notices-body [data-open-list]'] },
  // A sent notice opened from the history: read-only, with its delivery figures.
  { name: 'easer-notices-sent', view: 'easer-notices', ready: ['#easer-history-body [data-compose-open]'], scope: ['#easer-custom-notice', '#easer-notices-history'],
    act: async page => { await page.locator('#easer-history-body [data-compose-open]').first().click(); }, then: ['#easer-custom-notice [data-compose-locked]'] },
  { name: 'communications', view: 'communications', ready: ['#comms-kpis .kpi', '#comms-body [data-program] [data-comms-mode]'],
    act: async page => { await page.locator('#comms-body [data-program="customer_seasonal"] [data-list="wouldSend"]').click(); }, then: ['#comms-body [data-open-list]'] },
  { name: 'communications-calendar', view: 'communications', ready: ['#comms-body [data-program] [data-comms-mode]'], exclude: ['#comms-kpis'],
    act: async page => { await page.click('#comms-tabs [data-comms-tab="calendar"]'); await page.locator('#comms-body [data-cal-move]').first().click(); }, then: ['#comms-body [data-cal-form]'] },
  { name: 'communications-preview', view: 'communications', ready: ['#comms-body [data-program] [data-comms-mode]'], exclude: ['#comms-kpis'],
    act: async page => { await page.click('#comms-tabs [data-comms-tab="preview"]'); }, then: ['#comms-body [data-pv-subject]', '#comms-body [data-pv-test]'] },
  { name: 'communications-text', view: 'communications', ready: ['#comms-body [data-program] [data-comms-mode]'], exclude: ['#comms-kpis'],
    act: async page => { await page.click('#comms-tabs [data-comms-tab="text"]'); }, then: ['#comms-body [data-tx-ok]', '#comms-body [data-tx-save]'] },
  { name: 'communications-history', view: 'communications', ready: ['#comms-body [data-program] [data-comms-mode]'], exclude: ['#comms-kpis'],
    act: async page => { await page.click('#comms-tabs [data-comms-tab="history"]'); }, then: ['#comms-body [data-hs-figures]'] },
  { name: 'financials', view: 'analytics', ready: ['#fin-chart svg', '#fin-breakdown .fin-parts li', '#fin-easers tbody tr'] },
  { name: 'financials-ledger', view: 'analytics', ready: ['#fin-chart svg'], exclude: ['#fin-subtabs'], act: clickFinTab('ledger'), then: ['#an-ledger'] },
  { name: 'financials-expenses', view: 'analytics', ready: ['#fin-chart svg'], exclude: ['#fin-subtabs'], act: clickFinTab('expenses'), then: ['#owner-expenses-panel #expense-list'] },
  { name: 'financials-tax', view: 'analytics', ready: ['#fin-chart svg'], exclude: ['#fin-subtabs'], act: clickFinTab('tax'), then: ['#tax-rem-body tr'] },
  { name: 'financials-more', view: 'analytics', ready: ['#fin-chart svg'], exclude: ['#fin-subtabs'], act: clickFinTab('more'), then: ['#fin-formula .c-st-col'] },
  { name: 'customers', view: 'customers', ready: ['#cust-stats-row .kpi', '#cust-tbody tr'] },
  { name: 'partners', view: 'partners', ready: ['#partners-kpis .kpi', '#partners-list .partners-row', '#partners-detail h3', '#partners-outreach .po-counts', '#partners-thread details'] },
  { name: 'gift-cards', view: 'giftcards', ready: ['#giftcards-kpis .kpi', '#giftcards-body .v2-empty'] },
  { name: 'market-demand', view: 'market-demand', ready: ['#market-demand-view .kpi, #market-demand-view .md-map'] },
  { name: 'reviews', view: 'reviews', ready: ['#reviews-stats-row .kpi', '#reviews-list > .v2-item'] },
  { name: 'reviews-not-saved', view: 'reviews', ready: ['#reviews-stats-row .kpi', '#reviews-list > .v2-item'],
    act: async page => { await page.click('#reviews-tabs [data-review-tab="notsaved"]'); }, then: ['#reviews-list [data-not-saved]'] },
  { name: 'reviews-by-job', view: 'reviews', ready: ['#reviews-stats-row .kpi', '#reviews-list > .v2-item'],
    act: async page => { await page.click('#reviews-tabs [data-review-tab="byjob"]'); }, then: ['#reviews-list [data-job-status]', '#reviews-easer'] },
  { name: 'website-photos', view: 'website-photos', ready: ['#website-photos-view .kpi', '.wp-card'] },
  { name: 'marketing', view: 'marketing', ready: ['#marketing-stats-row .kpi', '#marketing-view .v2-card-head h3'] },
  { name: 'ai-intelligence', view: 'intelligence', ready: ['#intel-stats-row .kpi', '#site-chat-list .site-chat-row'] },
  { name: 'create-booking', view: 'bookings', ready: ['#bookings-view .booking-card'], scope: ['#owner-create-booking-modal'],
    act: async page => { await page.click('#new-booking-btn'); }, then: ['#owner-create-booking-modal.open'] },
  { name: 'content-kit', view: 'liveops', ready: LIVE_READY, scope: ['#content-kit-modal'],
    act: async page => { await page.evaluate(() => window.openContentKit()); }, then: ['#content-kit-modal.open'] },
  // The other pop-ups, opened on their static frame: head, scroll body, pinned foot.
  ...['edit-booking', 'quote', 'change-order', 'rebook-preview', 'add-easer', 'reason'].map(name => ({
    name: `${name}-modal`, view: 'bookings', ready: ['#bookings-view .booking-card'], scope: [`#${name}-modal`],
    act: async page => { await page.evaluate(id => document.getElementById(id).classList.add('open'), `${name}-modal`); },
    then: [`#${name}-modal.open`],
  })),
];

// ── The in-page audit ─────────────────────────────────────────────────────
// Runs inside the browser. Returns { failures, report }. Every finding names
// the element by a selector path and its text, so a builder can act on it.
function layoutAudit({ scope, exclude }) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const se = document.scrollingElement;
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const docScrollsY = se.scrollHeight > H + 1 && rootStyle.overflowY !== 'hidden' && bodyStyle.overflowY !== 'hidden';
  const roots = [...new Set(scope.flatMap(s => [...document.querySelectorAll(s)]))];
  const excluded = exclude.flatMap(s => [...document.querySelectorAll(s)]);
  const SKIP = 'svg, svg *, script, style, noscript, template, option, optgroup, iframe, canvas, .leaflet-container *, .sr-only, .sr-only *, br, wbr';
  const isExcluded = el => excluded.some(x => x.contains(el));
  const seen = new Set();
  const elements = [];
  for (const root of roots) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.matches(SKIP) || isExcluded(el)) continue;
      elements.push(el);
    }
  }
  const styles = new Map();
  const css = el => { let s = styles.get(el); if (!s) { s = getComputedStyle(el); styles.set(el, s); } return s; };
  const round = n => Math.round(n);
  const shown = el => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const textOf = el => {
    const t = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '');
    return t.length > 90 ? t.slice(0, 87) + '...' : t;
  };
  const pathOf = el => {
    if (!el || el.nodeType !== 1) return String(el);
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.body && parts.length < 7) {
      let part = n.tagName.toLowerCase();
      if (n.id) { parts.unshift(`${part}#${CSS.escape(n.id)}`); break; }
      const cls = [...n.classList].filter(c => !/^(active|open|selected|is-active)$/.test(c)).slice(0, 3);
      if (cls.length) part += '.' + cls.map(c => CSS.escape(c)).join('.');
      const data = [...n.attributes].find(a => a.name.startsWith('data-') && a.value && a.value.length < 40);
      if (data) part += `[${data.name}="${data.value}"]`;
      const parent = n.parentElement;
      if (parent) {
        const same = [...parent.children].filter(c => c.tagName === n.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(part);
      n = parent;
    }
    return parts.join(' > ');
  };
  const isClip = v => v === 'hidden' || v === 'clip';
  const isScroll = v => v === 'auto' || v === 'scroll';
  const boxOf = a => {
    const r = a.getBoundingClientRect();
    const left = r.left + a.clientLeft;
    const top = r.top + a.clientTop;
    return { left, top, right: left + a.clientWidth, bottom: top + a.clientHeight };
  };
  const rectOf = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
  const intersect = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const area = r => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
  const VIEWPORT = { left: 0, top: 0, right: W, bottom: H };

  // Walks the boxes that clip a subject on its way to the window. Inside a
  // scroll box the subject can be scrolled into view, so past it the subject
  // becomes that box. Returns the problems and the part actually on screen.
  function reach(el, subject) {
    const problems = [];
    let subj = { ...subject };
    let visible = { ...subject };
    // The size that has to fit in each scroll box on the way out: the
    // subject itself, or the part of an inner scroll box that shows it.
    let needW = subject.right - subject.left;
    let needH = subject.bottom - subject.top;
    let fixed = css(el).position === 'fixed';
    for (let a = el.parentElement; a && !fixed && a !== document.documentElement; a = a.parentElement) {
      const s = css(a);
      const ox = s.overflowX;
      const oy = s.overflowY;
      if (ox !== 'visible' || oy !== 'visible') {
        const b = boxOf(a);
        visible = intersect(visible, b);
        if (isScroll(oy)) {
          if (needH > b.bottom - b.top + 1) problems.push({ by: a, axis: 'y', what: `taller (${round(needH)}px) than its scroll box (${round(b.bottom - b.top)}px)` });
        } else if (isClip(oy) && (subj.top < b.top - 1 || subj.bottom > b.bottom + 1)) {
          problems.push({ by: a, axis: 'y', what: `cut off by ${pathOf(a)} (y ${round(subj.top)}..${round(subj.bottom)} outside ${round(b.top)}..${round(b.bottom)})` });
        }
        if (isScroll(ox)) {
          if (needW > b.right - b.left + 1) problems.push({ by: a, axis: 'x', what: `wider (${round(needW)}px) than its scroll box (${round(b.right - b.left)}px)` });
        } else if (isClip(ox) && (subj.left < b.left - 1 || subj.right > b.right + 1)) {
          problems.push({ by: a, axis: 'x', what: `cut off by ${pathOf(a)} (x ${round(subj.left)}..${round(subj.right)} outside ${round(b.left)}..${round(b.right)})` });
        }
        if (isScroll(oy)) { subj.top = b.top; subj.bottom = b.bottom; needH = Math.min(needH, b.bottom - b.top); }
        if (isScroll(ox)) { subj.left = b.left; subj.right = b.right; needW = Math.min(needW, b.right - b.left); }
      }
      if (s.position === 'fixed') fixed = true;
    }
    if (subj.left < -1 || subj.right > W + 1) problems.push({ by: null, axis: 'x', what: `runs past the window edge (x ${round(subj.left)}..${round(subj.right)} of ${W})` });
    if ((fixed || !docScrollsY) && (subj.top < -1 || subj.bottom > H + 1)) problems.push({ by: null, axis: 'y', what: `runs past the window ${subj.bottom > H + 1 ? 'bottom' : 'top'} (y ${round(subj.top)}..${round(subj.bottom)} of ${H})` });
    visible = intersect(visible, fixed || !docScrollsY ? VIEWPORT : { left: 0, top: -1e6, right: W, bottom: 1e6 });
    return { problems, visible };
  }

  const failures = [];
  const report = { pageScroll: { x: se.scrollWidth - W, y: se.scrollHeight - H }, innerScrolls: [], rowGaps: [], unequalHeights: [], rowActionX: [], wrapOrphans: [], wrappedLabels: [], textOverlaps: [], emptyBoxes: [], sparseBoxes: [], otherCuts: [] };
  const fail = (check, el, detail, by) => failures.push({ check, path: pathOf(el), text: el && el.nodeType === 1 ? textOf(el) : '', detail, by: by ? pathOf(by) : null });

  // a. No page-level sideways scroll: name the outermost things past the edge.
  if (se.scrollWidth > W + 1) {
    const offenders = [];
    for (const el of document.querySelectorAll('.layout *')) {
      if (el.matches(SKIP) || !shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right <= W + 1) continue;
      const p = el.parentElement;
      if (p && p.getBoundingClientRect().right > W + 1) continue;
      if (reach(el, rectOf(el)).problems.some(pr => pr.axis === 'x' && pr.by)) continue;
      offenders.push(el);
      if (offenders.length >= 6) break;
    }
    if (!offenders.length) fail('a-horizontal-scroll', document.documentElement, `page is ${se.scrollWidth}px wide in a ${W}px window`);
    for (const el of offenders) fail('a-horizontal-scroll', el, `page is ${se.scrollWidth}px wide in a ${W}px window; this ends at x ${round(el.getBoundingClientRect().right)}`);
  }

  // b. Cut text.
  const CUT_SCOPE = [
    '.kpi', '.topbar', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', '[class*="head"]', '[class*="title"]',
    '.tab', '.tabs', '[role="tab"]', '[role="tablist"]', '.cases-tab', 'button', '.btn', 'summary', '[role="button"]',
    '[class*="pill"]', '[class*="badge"]', '[class*="chip"]', '.c-tag', '[class*="-tag"]', 'label', 'dt', 'th', '[class*="label"]', 'legend',
  ].join(', ');
  const ROW = 'button, a, li, [role="row"], [role="option"], .site-chat-row, .booking-card, .v2-item, .lead-card, .partners-row, .cases-row, .inbox-row';
  const rowOf = el => {
    if (el.closest('.kpi, .tabs, [role="tablist"], .topbar, .cases-tabs')) return null;
    const td = el.closest('td');
    if (td && td.closest('tbody')) return td;
    const r = el.closest(ROW);
    if (!r || !r.parentElement) return null;
    const sig = n => `${n.tagName}.${n.classList[0] || ''}`;
    return [...r.parentElement.children].filter(n => sig(n) === sig(r)).length >= 3 ? r : null;
  };
  const hasFullTitle = (el, row) => {
    const full = clean(el.textContent);
    for (let n = el; n; n = n.parentElement) {
      const t = n.getAttribute && n.getAttribute('title');
      if (t && clean(t).includes(full)) return true;
      if (n === row) break;
    }
    return false;
  };
  const ownText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
  const textRect = el => {
    let box = null;
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 1) continue;
        box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) } : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
    }
    return box;
  };
  const FORM = 'input, textarea, select';
  // scrollWidth is rounded to whole pixels, but an ellipsis appears as soon as
  // the text is a fraction of a pixel too wide, and then eats whole letters.
  // So single-line text is measured exactly, in a copy with the same font.
  const ruler = document.createElement('span');
  ruler.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;white-space:pre;padding:0;border:0;margin:0';
  document.body.appendChild(ruler);
  const overflowsLine = (el, s) => {
    if (el.scrollWidth > el.clientWidth + 1) return el.scrollWidth;
    if (!/nowrap|pre/.test(s.whiteSpace)) return 0;
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'fontVariantCaps', 'fontKerning', 'fontSizeAdjust']) ruler.style[k] = s[k];
    ruler.style.letterSpacing = s.letterSpacing;
    ruler.style.wordSpacing = s.wordSpacing;
    ruler.style.textTransform = s.textTransform;
    ruler.style.fontFeatureSettings = s.fontFeatureSettings;
    ruler.style.fontVariantNumeric = s.fontVariantNumeric;
    ruler.textContent = (el.innerText || el.textContent).replace(/\s+/g, ' ').trim();
    const need = ruler.getBoundingClientRect().width;
    const r = el.getBoundingClientRect();
    const has = r.width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth);
    return need > has + 0.01 ? Math.round(need * 100) / 100 : 0;
  };
  // Two kinds of cut. A shortened line (ellipsis, a line clamp, a box too small
  // for its own text) is allowed in a list row or table cell that carries the
  // full text as a title. Text hidden past the edge of a box that clips it is
  // never reachable, so it fails in a row too; it is reported once per row.
  const clippedGroups = new Set();
  for (const el of elements) {
    if (el.matches(FORM) || !ownText(el) || !shown(el)) continue;
    const s = css(el);
    let truncated = null;
    let clippedBy = null;
    const need = s.display !== 'inline' && s.textOverflow === 'ellipsis' && s.overflowX !== 'visible' ? overflowsLine(el, s) : 0;
    if (need) {
      truncated = `ends in "..." (text needs ${need}px, has ${el.clientWidth}px)`;
    } else if (s.display !== 'inline' && s.webkitLineClamp && s.webkitLineClamp !== 'none' && el.scrollHeight > el.clientHeight + 2) {
      truncated = `clamped to ${s.webkitLineClamp} lines (text needs ${el.scrollHeight}px, has ${el.clientHeight}px)`;
    } else if (s.display !== 'inline' && ((isClip(s.overflowX) && el.scrollWidth > el.clientWidth + 1) || (isClip(s.overflowY) && el.scrollHeight > el.clientHeight + 2))) {
      truncated = `clipped by its own box (text ${el.scrollWidth}x${el.scrollHeight}px, box ${el.clientWidth}x${el.clientHeight}px)`;
    } else {
      const tr = textRect(el);
      const hit = tr && reach(el, tr).problems.find(p => p.by && !/scroll box/.test(p.what));
      if (hit) clippedBy = hit;
    }
    if (!truncated && !clippedBy) continue;
    const row = rowOf(el);
    const inScope = !!el.closest(CUT_SCOPE);
    if (truncated) {
      if (row) { if (!hasFullTitle(el, row)) fail('b-cut-text', el, `${truncated}; in a list row or table cell with no title holding the full text`); }
      else if (inScope) fail('b-cut-text', el, truncated);
      else report.otherCuts.push({ path: pathOf(el), text: textOf(el), detail: truncated });
      continue;
    }
    if (row || inScope) {
      const subject = row || el;
      const key = `${pathOf(clippedBy.by)}|${pathOf(subject)}`;
      if (clippedGroups.has(key)) continue;
      clippedGroups.add(key);
      fail('b-cut-text', subject, `text ${clippedBy.what}`, clippedBy.by);
    } else {
      const key = `other|${pathOf(clippedBy.by)}`;
      const known = report.otherCuts.find(x => x.key === key);
      if (known) known.elements += 1;
      else report.otherCuts.push({ key, path: pathOf(el), text: textOf(el), detail: `text ${clippedBy.what}`, elements: 1 });
    }
  }

  ruler.remove();

  // c. Controls fully visible and uncovered.
  const CONTROL = 'button, input:not([type="hidden"]), textarea, select, summary, a.btn, [role="button"]';
  const controls = elements.filter(el => el.matches(CONTROL) && shown(el));
  const visibleRects = new Map();
  const scrollBoxProblems = new Set();
  for (const c of controls) {
    const { problems, visible } = reach(c, rectOf(c));
    visibleRects.set(c, visible);
    for (const p of problems) {
      const key = `${p.what}`;
      if (/scroll box/.test(p.what)) { if (!scrollBoxProblems.has(key + pathOf(c))) { scrollBoxProblems.add(key + pathOf(c)); fail('c-control-cut', c, p.what, p.by); } continue; }
      fail('c-control-cut', c, p.what, p.by);
    }
    if (problems.length || area(visible) < 4) continue;
    const pts = [[0.5, 0.5], [0.2, 0.25], [0.8, 0.25], [0.2, 0.75], [0.8, 0.75]];
    const covering = [];
    let centerCovered = false;
    pts.forEach(([fx, fy], i) => {
      const r = c.getBoundingClientRect();
      const x = r.left + r.width * fx;
      const y = r.top + r.height * fy;
      // The visible box is half-open, and hit testing works in whole pixels:
      // a point within 1px of its right or bottom edge is already outside the
      // clip (a row cut by its scroll box at that edge).
      if (x < visible.left || x >= visible.right - 1 || y < visible.top || y >= visible.bottom - 1 || x < 0 || y < 0 || x >= W || y >= H) return;
      const hit = document.elementFromPoint(x, y);
      if (!hit || hit === c || c.contains(hit) || hit.contains(c)) return;
      if (hit.tagName === 'LABEL' && hit.control === c) return;
      covering.push(hit);
      if (i === 0) centerCovered = true;
    });
    if (centerCovered || covering.length >= 2) fail('c-control-cut', c, `covered by ${pathOf(covering[0])} "${textOf(covering[0])}"`);
  }

  // d. Overlapping controls.
  const INTERACTIVE = `${CONTROL}, a[href], [role="tab"]`;
  const inter = elements.filter(el => el.matches(INTERACTIVE) && shown(el)).map(el => ({ el, r: visibleRects.get(el) || reach(el, rectOf(el)).visible }))
    .filter(x => area(x.r) >= 4).sort((a, b) => a.r.left - b.r.left);
  for (let i = 0; i < inter.length; i++) {
    for (let j = i + 1; j < inter.length; j++) {
      const a = inter[i], b = inter[j];
      if (b.r.left >= a.r.right - 2) break;
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const o = intersect(a.r, b.r);
      const ow = o.right - o.left, oh = o.bottom - o.top;
      if (ow > 2 && oh > 2) fail('d-overlap', a.el, `overlaps ${pathOf(b.el)} "${textOf(b.el)}" by ${round(ow)}x${round(oh)}px`);
    }
  }

  // e. Report only.
  for (const el of elements) {
    if (el.matches(FORM) || !shown(el)) continue;
    const s = css(el);
    if ((isScroll(s.overflowY) && el.scrollHeight > el.clientHeight + 1) || (isScroll(s.overflowX) && el.scrollWidth > el.clientWidth + 1)) {
      report.innerScrolls.push({ path: pathOf(el), box: `${el.clientWidth}x${el.clientHeight}`, content: `${el.scrollWidth}x${el.scrollHeight}` });
    }
  }
  const TILE_ROWS = '.kpi-row, .po-counts, .partners-stats, .stats-row, .lead-board, [class*="kpis"], [class*="tiles"], .dp-steps, .notices-grid';
  for (const row of elements.filter(el => el.matches(TILE_ROWS) && shown(el))) {
    const kids = [...row.children].filter(k => shown(k) && !['absolute', 'fixed'].includes(css(k).position));
    if (kids.length < 2) continue;
    const lines = [];
    for (const k of kids) {
      const r = k.getBoundingClientRect();
      const line = lines.find(l => Math.abs(l.top - r.top) < 4);
      if (line) line.items.push({ k, r }); else lines.push({ top: r.top, items: [{ k, r }] });
    }
    const pad = parseFloat(css(row).paddingRight) || 0;
    const right = boxOf(row).right - pad;
    const widths = lines[0].items.map(x => x.r.width).sort((a, b) => a - b);
    const cardW = widths[Math.floor(widths.length / 2)];
    lines.forEach((line, li) => {
      const end = Math.max(...line.items.map(x => x.r.right));
      const gap = right - end;
      if (gap > cardW + 2) report.rowGaps.push({ path: pathOf(row), line: li + 1, cards: line.items.length, gapPx: round(gap), cardPx: round(cardW) });
      const hs = line.items.map(x => round(x.r.height));
      if (Math.max(...hs) - Math.min(...hs) > 2) report.unequalHeights.push({ path: pathOf(row), line: li + 1, heights: hs });
    });
  }
  // A short label that breaks onto a second line inside a tile, a legend,
  // a pill or a button reads as broken even when nothing is cut.
  const LABELLED = `${TILE_ROWS}, .kpi, [class*="legend"], [class*="pill"], [class*="badge"], [class*="chip"], button, .btn, th, [role="tab"], li, label, dt`;
  for (const el of elements) {
    if (!shown(el) || !ownText(el) || el.matches(FORM) || !el.closest(LABELLED)) continue;
    const text = clean([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' '));
    if (!text || text.length > 40 || !/\s/.test(text)) continue;
    const tops = [];
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.width >= 1 && !tops.some(t => Math.abs(t - r.top) < 3)) tops.push(r.top);
    }
    if (tops.length > 1) report.wrappedLabels.push({ path: pathOf(el), text, lines: tops.length });
  }
  // Two pieces of text printed on top of each other (a wrapped legend label
  // running into its amount, say).
  // Each line of text, trimmed to the middle of its line box so that tall
  // fonts sitting close above a caption do not count as touching.
  // Only the part of each line that is on screen counts: text scrolled out of
  // its box is hidden, not overprinted.
  const clipMemo = new Map();
  const clipOf = el => {
    if (!el || el === document.documentElement) return { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 };
    if (clipMemo.has(el)) return clipMemo.get(el);
    const up = clipOf(el.parentElement);
    const s = css(el);
    const c = s.overflowX !== 'visible' || s.overflowY !== 'visible' ? intersect(up, boxOf(el)) : up;
    clipMemo.set(el, c);
    return c;
  };
  const texts = [];
  for (const el of elements) {
    if (!shown(el) || !ownText(el) || el.matches(FORM)) continue;
    const clip = clipOf(el);
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 2 || r.height < 2) continue;
        const cut = r.height * 0.2;
        const line = intersect({ left: r.left, right: r.right, top: r.top + cut, bottom: r.bottom - cut }, clip);
        if (line.right - line.left >= 2 && line.bottom - line.top >= 1) texts.push({ el, r: line });
      }
    }
  }
  texts.sort((a, b) => a.r.left - b.r.left);
  const overlapSeen = new Set();
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length && texts[j].r.left < texts[i].r.right - 2; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const o = intersect(a.r, b.r);
      if (o.right - o.left <= 2 || o.bottom - o.top <= 1) continue;
      const key = `${pathOf(a.el)}|${pathOf(b.el)}`;
      if (overlapSeen.has(key) || report.textOverlaps.length >= 40) continue;
      overlapSeen.add(key);
      report.textOverlaps.push({ a: `${pathOf(a.el)} "${textOf(a.el)}"`, b: `${pathOf(b.el)} "${textOf(b.el)}"` });
    }
  }
  for (const table of elements.filter(el => el.tagName === 'TABLE' && shown(el))) {
    const heads = [...table.querySelectorAll('thead th')].map(th => clean(th.textContent));
    const cols = new Map();
    for (const tr of table.querySelectorAll('tbody tr')) {
      if (!shown(tr)) continue;
      [...tr.children].forEach((td, ci) => {
        const btn = [...td.querySelectorAll('button, a.btn, [role="button"]')].find(shown);
        if (!btn) return;
        const list = cols.get(ci) || [];
        list.push(btn.getBoundingClientRect().left);
        cols.set(ci, list);
      });
    }
    for (const [ci, xs] of cols) {
      if (xs.length < 2) continue;
      const spread = Math.max(...xs) - Math.min(...xs);
      if (spread > 2) report.rowActionX.push({ path: pathOf(table), column: heads[ci] || `column ${ci + 1}`, rows: xs.length, spreadPx: round(spread) });
    }
  }
  for (const box of elements) {
    const s = css(box);
    if (!(s.display === 'flex' || s.display === 'inline-flex') || s.flexWrap !== 'wrap' || !shown(box)) continue;
    const kids = [...box.children].filter(k => shown(k) && !['absolute', 'fixed'].includes(css(k).position));
    if (kids.length < 3) continue;
    const tops = [];
    for (const k of kids) { const t = k.getBoundingClientRect().top; if (!tops.some(x => Math.abs(x - t) < 4)) tops.push(t); }
    if (tops.length < 2) continue;
    const lastTop = Math.max(...tops);
    const last = kids.filter(k => Math.abs(k.getBoundingClientRect().top - lastTop) < 4);
    if (last.length === 1) report.wrapOrphans.push({ path: pathOf(box), lines: tops.length, alone: `${pathOf(last[0])} "${textOf(last[0])}"` });
  }
  const painted = el => {
    const s = css(el);
    const bg = s.backgroundColor;
    const hasBg = bg && bg !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(bg);
    const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].filter(sd => parseFloat(s[`border${sd}Width`]) >= 1 && s[`border${sd}Style`] !== 'none').length >= 3;
    return hasBg || hasBorder;
  };
  const MEDIA = 'img, svg, canvas, iframe, video, picture, input, textarea, select, button, .leaflet-container';
  for (const el of elements) {
    if (!shown(el) || el.matches(`${MEDIA}, hr, [role="progressbar"], [class*="bar"], [class*="track"], [class*="dot"], [class*="stripe"], [class*="seg"], [class*="skeleton"]`)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 12 || !painted(el)) continue;
    const text = clean(el.innerText);
    const media = el.querySelector(MEDIA);
    if (!text && !media) report.emptyBoxes.push({ path: pathOf(el), size: `${round(r.width)}x${round(r.height)}` });
    else if (!media && text.length < 60 && r.width * r.height > 0.12 * W * H) report.sparseBoxes.push({ path: pathOf(el), size: `${round(r.width)}x${round(r.height)}`, text });
  }
  // One box that cuts a whole list is one defect: keep the first two rows it
  // cuts and fold the rest into a single line that says how many.
  const folded = [];
  const foldCount = new Map();
  for (const f of failures) {
    if (!f.by) { folded.push(f); continue; }
    const key = `${f.check}|${f.by}`;
    const n = (foldCount.get(key) || 0) + 1;
    foldCount.set(key, n);
    if (n <= 2) folded.push(f);
  }
  for (const [key, n] of foldCount) {
    if (n <= 2) continue;
    const [check, by] = key.split('|');
    folded.push({ check, path: by, text: '', detail: `${n - 2} more ${check === 'b-cut-text' ? 'rows of text' : 'controls'} cut off by this box (${n} in all)`, by });
  }
  for (const f of folded) delete f.by;
  return { failures: folded, report };
}

// ── Opening a screen ──────────────────────────────────────────────────────
function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openScreen(page, screen, viewport) {
  const answer = createOwnerLayoutApi();
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(String(e && e.message || e).slice(0, 200)));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (method !== 'GET' && url.pathname !== '/api/owner/session' && url.pathname !== '/api/owner/engagement') return json(route, {});
    const body = method === 'GET' ? undefined : JSON.parse(route.request().postData() || '{}');
    return json(route, await answer(url.pathname, url.searchParams, { method, body }));
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  if (screen.view !== 'liveops') {
    // A script click: at narrow widths the sidebar sits behind the menu button.
    await page.evaluate(view => document.querySelector(`.sidebar-nav a[data-view="${view}"]`).click(), screen.view);
  }
  for (const sel of screen.ready || []) await expect(page.locator(sel).first(), `waiting for ${sel}`).toBeVisible({ timeout: 15_000 });
  if (screen.act) {
    await screen.act(page);
    for (const sel of screen.then || []) await expect(page.locator(sel).first(), `waiting for ${sel}`).toBeVisible({ timeout: 15_000 });
  }
  await page.waitForLoadState('networkidle').catch(() => {});
  if (screen.reveal) {
    await page.evaluate(sel => {
      const el = document.querySelector(sel);
      const bar = document.querySelector('.topbar');
      if (el) window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - (bar ? bar.getBoundingClientRect().height : 0) - 12));
    }, screen.reveal);
  }
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))));
  await page.waitForTimeout(250);
  return jsErrors;
}

function describe(failures) {
  const byCheck = {};
  for (const f of failures) (byCheck[f.check] = byCheck[f.check] || []).push(f);
  return Object.entries(byCheck).map(([check, list]) => `${check}: ${list.length}\n`
    + list.slice(0, 30).map(f => `  - ${f.path}${f.text ? ` "${f.text}"` : ''}\n      ${f.detail}`).join('\n')
    + (list.length > 30 ? `\n  ... and ${list.length - 30} more` : '')).join('\n');
}

test.describe.configure({ mode: 'parallel' });

for (const screen of SCREENS) {
  for (const viewport of VIEWPORTS) {
    test(`${screen.name} at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      test.setTimeout(90_000);
      const jsErrors = await openScreen(page, screen, viewport);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${screen.name}-${viewport.width}.png`) });
      const result = await page.evaluate(layoutAudit, { scope: screen.scope || ['.topbar', `#${screen.view}-view`], exclude: screen.exclude || [] });
      if (REPORT) {
        writeFileSync(join(REPORT, `${screen.name}-${viewport.width}x${viewport.height}.json`), JSON.stringify({
          screen: screen.name, viewport, failures: result.failures, report: result.report, jsErrors,
        }, null, 2));
      }
      expect(result.failures, `${screen.name} at ${viewport.width}x${viewport.height}\n${describe(result.failures)}`).toEqual([]);
    });
  }
}

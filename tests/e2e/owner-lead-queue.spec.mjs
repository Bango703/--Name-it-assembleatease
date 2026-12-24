// The Leads board on Live Ops (owner, 2026-12-19), in a real browser.
//
// The board's data is built here by the SERVER's own code: api/_lead-queue.js
// computeLeadQueue decides every lane from masked rows, and api/owner/live-ops.js
// leadBoardPayload ships it exactly as Live Ops does. So each test checks that
// the browser draws the server's decision and decides nothing itself:
//   - every lane shows the server's list, and its count is that list's length;
//   - the "Needs you" chip is the number of cards in the Needs you lane;
//   - a held request shows why it is held, and "Real customer" releases it
//     through POST /api/owner/quote-agent (no card moves until the server says so);
//   - "Scam" on a held contact-form request is decided by the server's own
//     markLeadVerdict: the case closes with no message to the sender, the card
//     leaves the board, and the board offers the sender block in Cases; a
//     booking quote gets no Spam or Scam button;
//   - a request the same customer already booked (the same phone or email,
//     the same job) sits in Likely booked and closes in one tap through the
//     audited case path, with the booking the server matched;
//   - a request that may be booked by the household (a hint) stays in Needs
//     you, keeps paging, says "Already booked? AAE-..., R. family, same city
//     Fischer, same items", and closes only when the owner taps it;
//   - a board that could not load says unknown, never zero.
// Review, 2026-12-19, also held here: a partly read board is a floor, never a
// green zero; Needs you now carries one row that opens the board; a held card
// is never drawn overdue unless counted; a hint stays in Needs you; the card
// shows what was asked for, without contact details; the
// board fits 1366 and 1440 wide and its buttons hold their labels.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import { computeLeadQueue, describeError } from '../../api/_lead-queue.js';
import { supportHours } from '../../api/_business-hours.js';
import { leadBoardPayload, leadNeedsYouAlert } from '../../api/owner/live-ops.js';
import { markLeadVerdict, normalizeLeadAction } from '../../api/owner/quote-agent.js';
import { createFakeSupabase } from '../../scripts/lib/fake-supabase.mjs';

const SHOTS = process.env.HYBRID_SHOTS || '';
// Monday Dec 21, 2026, 11:00 AM Central.
const NOW = new Date('2026-12-21T17:00:00Z');
const NOW_MS = NOW.getTime();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ago = ms => new Date(NOW_MS - ms).toISOString();
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = 'owner@example.test';

// ── Masked rows, as the queue reads them ────────────────────────────────────
const quoteBooking = {
  id: u(1), ref: 'AAE-QUOTEE2E01', status: 'pending', payment_status: 'not_required', payment_method_type: 'card',
  is_test_booking: false, service: 'Custom quote', details: 'Wall unit, 3 pieces', customer_name: 'Toby Fenwick',
  customer_email: 'toby@example.test', customer_phone: '+15125550111', service_city: 'Austin', service_zip: '78701',
  date: '2026-12-28', time: '10:00 AM – 12:00 PM', quote_sent_at: null, created_at: ago(3 * HOUR),
};
const sentQuote = { ...quoteBooking, id: u(2), ref: 'AAE-QUOTEE2E02', payment_status: 'quote_pending_approval', customer_name: 'Katt Tran', quote_sent_at: ago(20 * HOUR), created_at: ago(30 * HOUR) };
const testQuote = { ...quoteBooking, id: u(3), ref: 'AAE-QUOTETEST01', customer_name: 'Test Customer', is_test_booking: true };

const contactCase = over => ({
  case_type: 'support', source: 'contact_form', source_ref: 'fixture', status: 'open', severity: 'normal',
  booking_id: null, customer_phone: null, created_by_type: 'customer', last_public_update_at: null, ...over,
  created_by_name: over.customer_name,
});
const joshCase = contactCase({
  id: u(11), case_ref: 'AAE-CS-E2EJOSH', subject: 'Treadmill assembly', description: 'Can you assemble a NordicTrack treadmill? Call 512-555-0177 or josh.fixture@example.test.',
  customer_name: 'Josh Brown', customer_email: 'josh.fixture@example.test', created_at: ago(3 * DAY),
});
const phoneCase = contactCase({
  id: u(12), case_ref: 'AAE-CS-E2EPHONE', source: 'system', source_ref: 'telnyx-ai:call-1', created_by_type: 'system',
  subject: 'Phone request', description: 'Topic: New service request\nSummary: Wants a gazebo built\nCity: Austin\nZIP code: 78745',
  customer_name: 'Dana Lee', customer_email: '', customer_phone: '+15125550100', created_at: ago(5 * HOUR),
});
phoneCase.created_by_name = 'Sora (AI intake)';
const heldCase = contactCase({
  id: u(13), case_ref: 'AAE-CS-E2EHELD', subject: 'Grow your business', description: 'We help businesses get more calls. Book a call this week.',
  customer_name: 'Sam Pitchford', customer_email: 'sam@pitch.example.test', created_at: ago(2 * HOUR),
});
// Mark's case, masked: first name only on the form, the family name inside his
// email, and a booking made the next day in the same town for the same kind of
// items under that family name and another first name. A hint, never a
// silence (round 3; every rule is held in scripts/test-lead-queue-truth.mjs).
const markCase = contactCase({
  id: u(14), case_ref: 'AAE-CS-E2EMARK', subject: 'Pricing and appointment in Fischer texas',
  description: 'I have a small outdoor playhouse for a 2 year old and a dome climbing structure I need put up\n\n'
    + 'Can someone reach out to me to discuss and I can provide links/details to the two pieces for better clarity on the scope of work',
  customer_name: 'Mark', customer_email: 'mark.rowe.fixture@gmail.com', created_at: '2026-11-03T18:35:47.444Z',
});
// A request from the phone number the booking was later made with, for the
// same job: the exact same customer, the one link that moves a request to
// Likely booked and stops its alarm.
const bookedCase = contactCase({
  id: u(15), case_ref: 'AAE-CS-E2EBOOKD', subject: 'Playset in Fischer', description: 'A backyard playset and a climbing frame. Text me.',
  customer_name: 'Rosa', customer_email: '', customer_phone: '512-555-0123', created_at: '2026-11-03T20:00:00.000Z',
});
const householdBooking = {
  id: u(21), ref: 'AAE-WWWTOIWDQH', status: 'completed', payment_status: 'captured', payment_method_type: 'card',
  is_test_booking: false, customer_name: 'Bianca Rowe', customer_email: 'bianca.fixture@gmail.com', customer_phone: '+15125550123',
  service: 'Outdoor & Playsets', service_city: 'Fischer', service_zip: '78623', created_at: '2026-11-05T00:03:00.000Z',
  items: ['Swing set or playset (manual says 4 to 8 hours)', 'Monkey bars / climbing frame'],
  itemText: 'Swing set or playset (manual says 4 to 8 hours) / Monkey bars / climbing frame',
};
const startedQuote = {
  id: u(31), request_ref: 'MR-E2E1', source: 'quote_started', status: 'new', customer_name: 'Lindsay Phillips',
  customer_email: 'lindsay@example.test', customer_phone: '', requested_service: 'Office Assembly', services: [],
  details: 'Six desks', city: 'Austin', zip_code: '78701', created_at: ago(5 * HOUR), last_contacted_at: null,
};
const heldRisk = () => ({
  id: u(41), case_id: heldCase.id, booking_id: null, market_request_id: null, intent: 'pitch', score: 65, level: 'hold',
  signals: [
    { code: 'sales_pitch', label: 'A sales pitch to us that asks for no service', points: 35, hard: false, evidence: '"Book a call"' },
    { code: 'repeat_sender', label: 'More than one request from this sender in 14 days', points: 30, hard: false, evidence: '2 requests from this address in 14 days.' },
  ],
  hold_expires_at: new Date(NOW_MS + 20 * HOUR).toISOString(), owner_verdict: null, superseded_at: null, created_at: ago(2 * HOUR),
});
const reviewRisk = () => ({
  id: u(42), case_id: phoneCase.id, booking_id: null, market_request_id: null, intent: 'quote', score: 30, level: 'review',
  signals: [{ code: 'duplicate_text', label: 'The same words as another request in the last 30 days', points: 30, hard: false, evidence: 'Same words as a request on 2026-12-10.' }],
  hold_expires_at: null, owner_verdict: null, superseded_at: null, created_at: ago(5 * HOUR),
});

// The world the fake server reads; the POST handlers below change it the way
// the real routes would, so the next Live Ops load is the server's new answer.
function world() {
  return {
    bookings: [quoteBooking, sentQuote, testQuote],
    cases: [joshCase, phoneCase, heldCase, markCase, bookedCase],
    risks: [heldRisk(), reviewRisk()],
    startedQuotes: [startedQuote],
    candidates: [householdBooking],
  };
}

function leadsFor(w) {
  return leadBoardPayload(computeLeadQueue({
    now: NOW_MS,
    hours: supportHours({}),
    ownerAddress: OWNER,
    bookings: w.bookings,
    cases: w.cases.filter(c => ['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer'].includes(c.status)),
    caseEvents: [],
    startedQuotes: w.startedQuotes,
    candidates: w.candidates,
    risks: w.risks,
    proposals: [],
    migration145: { applied: true, missing: [] },
  }));
}

// Live Ops as api/owner/live-ops.js sends it: one Needs you now row for the
// Leads board (leadNeedsYouAlert), never a second list of its requests.
function liveOps(leads) {
  const alert = leadNeedsYouAlert(leads);
  return {
    businessDate: '2026-12-21',
    summary: { leadsNeedYou: leads.counts.needs_you, leadsOverdue: leads.counts.overdue, leadsTotal: leads.counts.total },
    alerts: alert ? [alert] : [],
    activeJobs: [], todaySchedule: [], onlineEasers: [], recentFailures: [], damageReports: [],
    // Still in the payload for older readers; the board, not this group, shows it.
    quoteNeedsPricing: [{ id: quoteBooking.id, ref: quoteBooking.ref, service: 'Custom quote', customer_name: 'Toby Fenwick', created_at: quoteBooking.created_at }],
    leads,
  };
}

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// answers: { [path]: (request) => body | { __status, body } } for POSTs.
async function openLiveOps(page, { w = world(), live = null, posts = {}, ready = '#ops-leads .lead-board' } = {}) {
  const sent = [];
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && posts[url.pathname]) {
      const body = JSON.parse(request.postData() || '{}');
      sent.push({ path: url.pathname, body });
      const answer = await posts[url.pathname](body, w);
      if (answer && answer.__status) return json(route, answer.body, answer.__status);
      return json(route, answer);
    }
    if (url.pathname === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (url.pathname === '/api/owner/live-ops') return json(route, live ? live(w) : liveOps(leadsFor(w)));
    if (url.pathname === '/api/owner/cases') {
      const caseId = url.searchParams.get('caseId');
      sent.push({ path: url.pathname + url.search, body: null });
      if (caseId) {
        const found = w.cases.find(c => c.id === caseId);
        return json(route, {
          case: { ...found, ref: found.case_ref, type: 'support', typeLabel: 'Support Request', statusLabel: found.status, customer: { name: found.customer_name, email: found.customer_email }, availableActions: [] },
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
  await expect(page.locator(ready)).toBeVisible();
  return sent;
}

const lane = (page, name) => page.locator(`#ops-leads [data-lane="${name}"]`);
const cardsIn = (page, name) => lane(page, name).locator('.lead-card');
const cardFor = (page, ref) => page.locator('#ops-leads .lead-card', { hasText: ref });
// December in Austin is CST; the zone follows the clock time.
const centralLabel = label => label.replace(/(\d{1,2}:\d{2}\s?[AP]M)/, '$1 CST');

test('every lane is the server\'s list, and the Needs you chip is the cards it counts', async ({ page }) => {
  const leads = leadsFor(world());
  await openLiveOps(page);

  // The server decided these; the fixtures cover every lane.
  expect(leads.lanes.needs_you.length).toBeGreaterThanOrEqual(3);
  for (const name of ['waiting_customer', 'held', 'likely_booked']) expect(leads.lanes[name].length).toBe(1);

  await expect(page.locator('#ops-leads .lead-lane')).toHaveCount(leads.laneOrder.length);
  expect(await page.locator('#ops-leads .lead-lane').evaluateAll(els => els.map(el => el.dataset.lane))).toEqual(leads.laneOrder);
  for (const name of leads.laneOrder) {
    const list = leads.lanes[name];
    await expect(cardsIn(page, name)).toHaveCount(list.length);
    await expect(lane(page, name).locator('.lead-lane-count')).toHaveText(String(list.length));
    await expect(lane(page, name).locator('.lead-lane-head')).toContainText(leads.laneLabels[name]);
    // The cards are the server's rows, in the server's order.
    expect(await cardsIn(page, name).evaluateAll(els => els.map(el => el.dataset.leadKey))).toEqual(list.map(l => l.key));
  }
  const needsYou = await cardsIn(page, 'needs_you').count();
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText(`Needs you: ${needsYou}`);
  await expect(page.locator('#ops-leads-chips [data-lead-chip="overdue"]')).toHaveText(`Overdue: ${leads.overdueKeys.length}`);
  expect(leads.overdueKeys.length).toBe(await page.locator('#ops-leads .lead-card.is-overdue').count());

  // A test booking never appears; names are first name and last initial only.
  const board = page.locator('#ops-leads');
  await expect(board).not.toContainText('AAE-QUOTETEST01');
  for (const surname of ['Fenwick', 'Brown', 'Pitchford', 'Phillips', 'Tran', 'Fixture', 'Rowe', 'Bianca']) await expect(board).not.toContainText(surname);
  await expect(board).not.toContainText('@example.test');
  await expect(board).not.toContainText('@gmail.com');
  await expect(cardFor(page, 'AAE-QUOTEE2E01')).toContainText('Toby F.');

  // Deadlines read in Central time, worded by the server.
  const josh = leads.lanes.needs_you.find(l => l.ref === 'AAE-CS-E2EJOSH');
  expect(josh.overdue).toBe(true);
  await expect(cardFor(page, 'AAE-CS-E2EJOSH')).toContainText(`Was due ${centralLabel(josh.dueLabel)}`);
  await expect(cardFor(page, 'AAE-CS-E2EJOSH').locator('.c-pill--bad')).toHaveText('Overdue');
  const toby = leads.lanes.needs_you.find(l => l.ref === 'AAE-QUOTEE2E01');
  await expect(cardFor(page, 'AAE-QUOTEE2E01')).toContainText(`Reply due ${centralLabel(toby.dueLabel)}`);
  await expect(page.locator('#ops-leads .lead-foot')).toContainText('America/Chicago');

  // A flagged request says why, in the intake check's words.
  const phone = cardFor(page, 'AAE-CS-E2EPHONE');
  await expect(phone).toContainText('Check before sending');
  await expect(phone).toContainText('The same words as another request in the last 30 days');
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await expect(held.locator('.c-pill--bad')).toHaveText('Held');
  await expect(held).toContainText('A sales pitch to us that asks for no service');
  await expect(held).toContainText('"Book a call"');

  // The same customer booked the same job: the booking is named once, in the
  // header, with the server's evidence; one button closes it (review,
  // 2026-12-19: the ref was on the card four times and its status twice).
  const booked = cardFor(page, 'AAE-CS-E2EBOOKD');
  const bookedLead = leads.lanes.likely_booked[0];
  expect(bookedLead.ref).toBe('AAE-CS-E2EBOOKD');
  expect(bookedLead.household.strength).toBe('exact');
  expect(leads.lanes.likely_booked.every(l => l.household && l.household.strength === 'exact')).toBe(true);
  await expect(booked.locator('.lead-match-head')).toContainText('Booked as AAE-WWWTOIWDQH');
  await expect(booked).toContainText(bookedLead.household.evidence);
  await expect(booked.getByRole('button', { name: 'Already booked, close' })).toBeVisible();
  expect((await booked.innerText()).split('AAE-WWWTOIWDQH').length - 1).toBe(1);
  expect((await booked.innerText()).toLowerCase().split('completed').length - 1).toBe(1);
  await expect(booked.locator('.lead-next')).toHaveText('No reply needed.');

  // Mark's form links to that booking by the family name in his email, the
  // town and the items: a hint. It stays in Needs you, its alarm still runs,
  // and the owner may close it in one tap.
  const markLead = leads.lanes.needs_you.find(l => l.ref === 'AAE-CS-E2EMARK');
  expect(markLead.hint.strength).toBe('hint');
  expect(markLead.pages).toBe(true);
  const mark = lane(page, 'needs_you').locator('.lead-card', { hasText: 'AAE-CS-E2EMARK' });
  await expect(mark.locator('.lead-match.is-hint .lead-match-head')).toHaveText('Already booked? AAE-WWWTOIWDQH, R. family, same city Fischer, same items completed');
  await expect(mark.locator('.lead-match.is-hint')).toContainText(markLead.hint.evidence);
  await expect(mark.getByRole('button', { name: 'Already booked, close' })).toBeVisible();
  await expect(mark.locator('.c-pill--bad')).toHaveText('Overdue');
  await expect(mark.locator('.lead-next')).toHaveText('Reply with a price, a question or a decline. If AAE-WWWTOIWDQH already covers it, tap Already booked, close.');

  // What the customer asked for is on the card, without their contact details.
  const joshCard = cardFor(page, 'AAE-CS-E2EJOSH');
  await expect(joshCard.locator('.lead-detail')).toHaveText('Can you assemble a NordicTrack treadmill? Call [phone] or [email].');
  await expect(board).not.toContainText('512-555-0177');
  await expect(joshCard.locator('.lead-ref')).toHaveText('AAE-CS-E2EJOSH');

  // The quote waiting for its price is on the board, not a second time under
  // Bookings needing action.
  await expect(page.locator('#ops-action-tabs [data-ops-tab="payment"] .tab-count')).toHaveText('0');
  await expect(page.locator('#ops-unassigned')).not.toContainText('AAE-QUOTEE2E01');
  // Needs you now carries ONE row for the board: the lane's length, and a
  // button that opens the board. No request is listed a second time.
  const rows = page.locator('#ops-alerts-bar tbody tr');
  await expect(rows).toHaveCount(1);
  const alert = leadNeedsYouAlert(leads);
  expect(alert.hintKeys).toEqual(leads.lanes.needs_you.filter(l => l.hint).map(l => l.key));
  expect(alert.message).toBe(`${needsYou} requests need you on the Leads board, ${leads.overdueKeys.length} overdue. ${alert.hintKeys.length} may already be booked.`);
  await expect(rows.first()).toContainText(alert.message);
  await expect(rows.first().getByRole('button', { name: 'Open Leads' })).toBeVisible();
  await expect(page.locator('#ops-alerts-bar')).not.toContainText('AAE-CS-E2EJOSH');
  // The Agent working lane is not drawn while it is empty.
  await expect(lane(page, 'agent_working')).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-leads-board.png`, fullPage: true });
});

test('the card of a request waiting for a reply opens that case', async ({ page }) => {
  const sent = await openLiveOps(page);
  // The card's title is its one button (owner/assets/leads.js openTarget).
  await cardFor(page, 'AAE-CS-E2EJOSH').getByRole('button', { name: 'Open case: Treadmill assembly', exact: true }).click();
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
  await expect.poll(() => sent.some(s => s.path === `/api/owner/cases?caseId=${joshCase.id}`)).toBe(true);
});

test('Open Leads in Needs you now brings the board into view', async ({ page }) => {
  await openLiveOps(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('#ops-alerts-bar').getByRole('button', { name: 'Open Leads' }).click();
  await expect(page.locator('#ops-leads-panel')).toBeInViewport();
  await expect(page.locator('#ops-leads-panel')).toHaveClass(/v2-flash/);
});

test('Real customer releases a held request; it moves only when the server says so', async ({ page }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sent = await openLiveOps(page, {
    posts: {
      '/api/owner/quote-agent': async (body, w) => {
        await gate;
        const risk = w.risks.find(r => r.id === body.riskId);
        risk.owner_verdict = 'legit';
        risk.owner_verdict_at = NOW.toISOString();
        return { success: true, verdict: 'legit', riskId: risk.id, leadKey: body.leadKey, previousLevel: 'hold', warning: null };
      },
    },
  });
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(1);
  const before = await cardsIn(page, 'needs_you').count();
  await held.getByRole('button', { name: 'Real customer' }).click();

  // In flight: the button says so and cannot be pressed again; the card stays put.
  await expect(held.getByRole('button', { name: 'Releasing...' })).toBeDisabled();
  await expect(held).toContainText('Waiting for the server');
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(1);
  release();

  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(0);
  await expect(cardsIn(page, 'needs_you')).toHaveCount(before + 1);
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText(`Needs you: ${before + 1}`);
  const released = lane(page, 'needs_you').locator('.lead-card', { hasText: 'AAE-CS-E2EHELD' });
  await expect(released).toContainText('You marked this a real customer');
  await expect(released.getByRole('button', { name: 'Real customer' })).toHaveCount(0);

  const posted = sent.filter(s => s.path === '/api/owner/quote-agent');
  expect(posted).toHaveLength(1);
  expect(posted[0].body).toEqual({ action: 'release', riskId: u(41), leadKey: `case:${heldCase.id}` });
});

// The Spam and Scam route as api/owner/quote-agent.js runs it, against the
// world's rows; the case-status RPC is a compare-and-set like migration 130's.
async function verdictRoute(body, w, transitions) {
  const sb = createFakeSupabase({
    tables: { operations_cases: w.cases, intake_risk_assessments: w.risks, activity_logs: [] },
    rpc: {
      transition_operations_case_v1(args, db) {
        transitions.push(args);
        const row = db.operations_cases.find(c => c.id === args.p_case_id);
        if (!row || row.status !== args.p_expected_status) return { data: null, error: { message: 'The case changed.' } };
        row.status = args.p_target_status;
        return { data: [{ ...row }], error: null };
      },
    },
  });
  const result = await markLeadVerdict(sb, normalizeLeadAction(body), { now: NOW });
  w.cases = sb.db.operations_cases;
  w.risks = sb.db.intake_risk_assessments;
  const { ok, status, ...rest } = result;
  return ok ? { success: true, ...rest } : { __status: status, body: { error: result.error, code: result.code } };
}

test('Scam closes a held request through the server, sends nothing, and offers the sender block', async ({ page }) => {
  const transitions = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sent = await openLiveOps(page, {
    posts: { '/api/owner/quote-agent': async (body, w) => { await gate; return verdictRoute(body, w, transitions); } },
  });
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await expect(held.getByRole('button', { name: 'Spam' })).toBeVisible();
  // A booking quote is declined from Bookings: no Spam or Scam on it.
  await expect(cardFor(page, quoteBooking.ref).getByRole('button', { name: 'Scam' })).toHaveCount(0);
  await held.getByRole('button', { name: 'Scam' }).click();
  await expect(held.getByRole('button', { name: 'Marking scam...' })).toBeDisabled();
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(1);
  release();

  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(0);
  await expect(page.locator('#ops-leads .lead-card', { hasText: 'AAE-CS-E2EHELD' })).toHaveCount(0);
  const notice = page.locator('#ops-leads [data-lead-notice]');
  await expect(notice).toContainText('Marked AAE-CS-E2EHELD scam and closed. Nothing was sent. Block the sender in Cases so they cannot write again.');
  const posted = sent.filter(s => s.path === '/api/owner/quote-agent');
  expect(posted).toHaveLength(1);
  expect(posted[0].body).toEqual({ action: 'scam', riskId: u(41), leadKey: `case:${heldCase.id}` });
  // The case closed through its domain service with no message to the sender.
  expect(transitions).toHaveLength(1);
  expect([transitions[0].p_target_status, transitions[0].p_public_message]).toEqual(['closed', null]);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-leads-scam.png`, fullPage: true });

  await notice.getByRole('button', { name: 'Open case to block the sender' }).click();
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
  await expect.poll(() => sent.some(s => s.path === `/api/owner/cases?caseId=${heldCase.id}`)).toBe(true);
});

test('Spam on a request the owner already released is refused with the server\'s reason', async ({ page }) => {
  const transitions = [];
  const w = world();
  await openLiveOps(page, { w, posts: { '/api/owner/quote-agent': (body, cur) => verdictRoute(body, cur, transitions) } });
  // Released on another screen after this board loaded.
  w.risks.find(r => r.id === u(41)).owner_verdict = 'legit';
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await held.getByRole('button', { name: 'Spam' }).click();
  await expect(page.locator('#ops-leads .lead-error').first()).toHaveText('You already marked this request a real customer. Nothing was changed. To drop it, close it in Cases.');
  expect(transitions).toHaveLength(0);
});

test('a refused release shows the server\'s reason and leaves the request held', async ({ page }) => {
  await openLiveOps(page, {
    posts: {
      '/api/owner/quote-agent': () => ({ __status: 409, body: { error: 'A newer check replaced this one. Refresh Live Ops.', code: 'RISK_SUPERSEDED' } }),
    },
  });
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await held.getByRole('button', { name: 'Real customer' }).click();
  await expect(held.locator('.lead-error')).toHaveText('A newer check replaced this one. Refresh Live Ops.');
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(1);
  await expect(held.getByRole('button', { name: 'Real customer' })).toBeEnabled();
});

test('a request the same customer booked closes in one tap through the audited case path', async ({ page }) => {
  const leads = leadsFor(world());
  const close = leads.lanes.likely_booked[0].close;
  const sent = await openLiveOps(page, {
    posts: {
      '/api/owner/case-action': (body, w) => {
        w.cases = w.cases.map(c => (c.id === body.caseId ? { ...c, status: 'resolved' } : c));
        return { success: true, caseId: body.caseId, status: 'resolved', household: { bookingRef: body.bookingRef, evidence: 'matched' }, warning: null, moneyMovementCreated: false };
      },
    },
  });
  await expect(cardsIn(page, 'likely_booked')).toHaveCount(1);
  await cardFor(page, 'AAE-CS-E2EBOOKD').getByRole('button', { name: 'Already booked, close' }).click();
  await expect(cardsIn(page, 'likely_booked')).toHaveCount(0);
  await expect(lane(page, 'likely_booked').locator('.lead-lane-count')).toHaveText('0');

  const posted = sent.filter(s => s.path === '/api/owner/case-action');
  expect(posted).toHaveLength(1);
  // Exactly the server's close object, minus the route: no note, no amount, no
  // message to the customer.
  expect(posted[0].body).toEqual({
    caseId: close.caseId, expectedStatus: close.expectedStatus, action: 'resolve',
    reason: 'booked_by_household', bookingRef: 'AAE-WWWTOIWDQH', confirmed: true,
  });
  expect(posted[0].body).not.toHaveProperty('publicMessage');
});

test('a hinted request stays in Needs you until the owner taps Already booked, close', async ({ page }) => {
  const leads = leadsFor(world());
  const markLead = leads.lanes.needs_you.find(l => l.ref === 'AAE-CS-E2EMARK');
  const sent = await openLiveOps(page, {
    posts: {
      '/api/owner/case-action': (body, w) => {
        w.cases = w.cases.map(c => (c.id === body.caseId ? { ...c, status: 'resolved' } : c));
        return { success: true, caseId: body.caseId, status: 'resolved', household: { bookingRef: body.bookingRef, matchKind: 'hint', evidence: 'matched' }, warning: null, moneyMovementCreated: false };
      },
    },
  });
  const before = await cardsIn(page, 'needs_you').count();
  await expect(cardsIn(page, 'likely_booked')).toHaveCount(1);
  await cardFor(page, 'AAE-CS-E2EMARK').getByRole('button', { name: 'Already booked, close' }).click();
  await expect(cardsIn(page, 'needs_you')).toHaveCount(before - 1);
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText(`Needs you: ${before - 1}`);
  await expect(cardsIn(page, 'likely_booked')).toHaveCount(1, { timeout: 1000 });
  const posted = sent.filter(s => s.path === '/api/owner/case-action');
  expect(posted).toHaveLength(1);
  expect(posted[0].body).toEqual({
    caseId: markLead.close.caseId, expectedStatus: 'open', action: 'resolve',
    reason: 'booked_by_household', bookingRef: 'AAE-WWWTOIWDQH', confirmed: true,
  });
});

test('a close the server no longer confirms shows its reason and keeps the card', async ({ page }) => {
  await openLiveOps(page, {
    posts: {
      '/api/owner/case-action': () => ({ __status: 409, body: { error: 'AAE-WWWTOIWDQH no longer matches this request. Refresh it, or close it with a note.', code: 'HOUSEHOLD_MATCH_NOT_CONFIRMED' } }),
    },
  });
  const mark = cardFor(page, 'AAE-CS-E2EBOOKD');
  await mark.getByRole('button', { name: 'Already booked, close' }).click();
  await expect(mark.locator('.lead-error')).toHaveText('AAE-WWWTOIWDQH no longer matches this request. Refresh it, or close it with a note.');
  await expect(cardsIn(page, 'likely_booked')).toHaveCount(1);
});

test('a board that could not load says unknown, never zero; a missing migration is named', async ({ page }) => {
  const empty = leadBoardPayload(null);
  await openLiveOps(page, { live: () => ({ businessDate: '2026-12-21', summary: {}, alerts: [], leads: empty }), ready: '#ops-leads-chips [data-lead-chip="needs_you"]' });
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText('Needs you: unknown');
  await expect(page.locator('#ops-leads')).toContainText('This is not a count of zero');
  await expect(page.locator('#ops-leads .lead-card')).toHaveCount(0);
});

test('before migration 145 the board says so and still lists every request', async ({ page }) => {
  const w = world();
  await openLiveOps(page, {
    w,
    live: cur => {
      const leads = leadBoardPayload(computeLeadQueue({
        now: NOW_MS, hours: supportHours({}), ownerAddress: OWNER, bookings: cur.bookings, cases: cur.cases, caseEvents: [],
        startedQuotes: cur.startedQuotes, candidates: cur.candidates, risks: [], proposals: [],
        migration145: { applied: false, missing: ['intake_risk_assessments', 'ai_quote_proposals'] },
      }));
      return liveOps(leads);
    },
  });
  await expect(page.locator('#ops-leads')).toContainText('Migration 145 is not applied');
  // Nothing can be held without the risk table, so the pitch waits for a reply like the rest.
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(0);
  await expect(lane(page, 'needs_you').locator('.lead-card', { hasText: 'AAE-CS-E2EHELD' })).toHaveCount(1);
});

// ── Review, 2026-12-19 ──────────────────────────────────────────────────────

function queueFor(w, over = {}) {
  return computeLeadQueue({
    now: NOW_MS, hours: supportHours({}), ownerAddress: OWNER, bookings: w.bookings,
    cases: w.cases, caseEvents: [], startedQuotes: w.startedQuotes, candidates: w.candidates,
    risks: w.risks, proposals: [], migration145: { applied: true, missing: [] }, ...over,
  });
}
const casesUnread = () => [{ source: 'contact-form and phone cases', reason: describeError({ code: '57014', message: 'canceling statement due to statement timeout' }) }];

test('a partly read board is a floor: never a green zero, never a database code', async ({ page }) => {
  // Cases could not be read and no booking quote waits: zero is unknown.
  await openLiveOps(page, {
    live: cur => liveOps(leadBoardPayload(queueFor(cur, { bookings: [], cases: [], startedQuotes: [], unavailable: casesUnread() }))),
  });
  const chip = page.locator('#ops-leads-chips [data-lead-chip="needs_you"]');
  await expect(chip).toHaveText('Needs you: unknown');
  await expect(chip).toHaveClass(/c-pill--bad/);
  const board = page.locator('#ops-leads');
  await expect(board).toContainText('No requests found in the lists that loaded. This is not a confirmed zero.');
  await expect(board).not.toContainText('No requests are waiting');
  await expect(board).toContainText('Not read: contact-form and phone cases (The database took too long to answer.)');
  for (const raw of ['57014', 'canceling statement', 'statement timeout']) await expect(board).not.toContainText(raw);
});

test('a partly read board with requests says "at least"', async ({ page }) => {
  const w = world();
  await openLiveOps(page, {
    w,
    live: cur => liveOps(leadBoardPayload(queueFor(cur, { cases: [], unavailable: casesUnread() }))),
  });
  const leads = leadBoardPayload(queueFor(w, { cases: [], unavailable: casesUnread() }));
  expect(leads.complete).toBe(false);
  const n = leads.lanes.needs_you.length;
  expect(n).toBeGreaterThan(0);
  await expect(page.locator('#ops-leads-chips [data-lead-chip="needs_you"]')).toHaveText(`Needs you: at least ${n}`);
  await expect(page.locator('#ops-alerts-bar tbody tr').first()).toContainText(`At least ${n} request`);
  await expect(cardsIn(page, 'needs_you')).toHaveCount(n);
});

test('a held request is never drawn overdue: "Overdue: N" is the red cards', async ({ page }) => {
  const w = world();
  // Held for five days: older than any reply deadline, but not owed a reply until released.
  w.cases = w.cases.map(c => (c.id === heldCase.id ? { ...c, created_at: ago(5 * DAY) } : c));
  w.risks = w.risks.map(r => (r.id === u(41) ? { ...r, created_at: ago(5 * DAY) } : r));
  await openLiveOps(page, { w });
  const leads = leadsFor(w);
  const held = cardFor(page, 'AAE-CS-E2EHELD');
  await expect(lane(page, 'held').locator('.lead-card')).toHaveCount(1);
  await expect(held).not.toHaveClass(/is-overdue/);
  await expect(held.locator('.lead-due')).toHaveCount(0);
  const red = await page.locator('#ops-leads .lead-card.is-overdue').evaluateAll(els => els.map(el => el.dataset.leadKey));
  expect(red.sort()).toEqual([...leads.overdueKeys].sort());
  await expect(page.locator('#ops-leads-chips [data-lead-chip="overdue"]')).toHaveText(`Overdue: ${red.length}`);
});

for (const width of [1366, 1440]) {
  test(`the board fits ${width}px wide with a row for each of the five lanes, and every button holds its label`, async ({ page }) => {
    const w = world();
    // An agent draft in progress, so the fifth lane is drawn too.
    const withAgent = cur => liveOps(leadBoardPayload(queueFor(cur, {
      proposals: [{ id: u(51), booking_id: quoteBooking.id, status: 'pending', updated_at: ago(5 * 60 * 1000) }],
    })));
    await openLiveOps(page, { w, live: withAgent });
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#ops-leads .lead-lane')).toHaveCount(5);
    const fit = await page.locator('#ops-leads .lead-board').evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(fit.scroll, `lanes overflow by ${fit.scroll - fit.client}px`).toBeLessThanOrEqual(fit.client);
    const pageFit = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(pageFit).toBeLessThanOrEqual(0);
    const spills = await page.locator('#ops-leads .lead-actions .btn').evaluateAll(els => els
      .filter(el => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)
      .map(el => el.textContent));
    expect(spills, 'a button label spills out of its button').toEqual([]);
    // A label that wraps grows its button (console.css .btn.c-sm fixes 28px and
    // loads after leads.css; the board's rule must outrank it).
    const wrapped = await page.locator('#ops-leads .lead-actions .btn').first().evaluate(el => {
      el.textContent = 'Already booked, close and keep the note for the record';
      el.style.maxWidth = '120px';
      return { scroll: el.scrollHeight, client: el.clientHeight, lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)) };
    });
    expect(wrapped.scroll, 'a two-line label stays inside its button').toBeLessThanOrEqual(wrapped.client + 1);
    expect(wrapped.lines).toBeGreaterThanOrEqual(2);
    // A ref is one line, never split across two.
    const splitRefs = await page.locator('#ops-leads .lead-ref').evaluateAll(els => els.filter(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = new Set([...range.getClientRects()].map(r => Math.round(r.top)));
      return lines.size !== 1 || el.scrollWidth > el.clientWidth;
    }).map(el => el.textContent));
    expect(splitRefs).toEqual([]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-leads-board-${width}.png`, fullPage: true });
  });
}

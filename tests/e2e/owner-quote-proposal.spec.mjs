// The quote agent's draft on the owner dashboard (design 2026-12-19 section 6;
// PR 2), in a real browser.
//
// Every answer the browser gets is the SERVER's own code run against an
// in-memory database (scripts/lib/quote-agent-fixtures.mjs):
//   GET  /api/owner/quote-agent?leadKey  api/_quote-agent.js loadLeadProposals,
//        which re-prices the draft with today's catalog through priceQuoteDraft;
//   GET  /api/owner/quote-agent?view=agent  agentStatus;
//   POST /api/owner/quote-agent  agentAction / rerunLead;
//   GET  /api/owner/live-ops  computeLeadQueue + leadBoardPayload.
// So each test checks that the page draws the server's numbers and decides
// nothing itself:
//   - the draft window shows the server's total, its lines, Easer pay and the
//     sources as links; a stored total that no longer matches is flagged;
//   - "Use this price" fills the owner's quote window with the server's total
//     and lines, and sends nothing;
//   - Dismiss (with a reason and the card's updatedAt) and Re-run post exactly
//     those actions, and the card shows the server's answer;
//   - a failed draft states its reason in plain words, never a code;
//   - the Agent panel's Pause and Resume are the server's switch;
//   - in a case, "Use this reply" fills the update box with the server's message.
// Names, emails and phones are invented. No request leaves this machine.
import { test, expect } from '@playwright/test';
import { computeLeadQueue } from '../../api/_lead-queue.js';
import { supportHours } from '../../api/_business-hours.js';
import { leadBoardPayload, leadNeedsYouAlert } from '../../api/owner/live-ops.js';
import { loadLeadProposals, agentStatus, rerunLead, failureText } from '../../api/_quote-agent.js';
import { agentAction, normalizeAgentAction, validateAgentAction } from '../../api/owner/quote-agent.js';
import { agentDb, caseRow, ENABLED_ENV, NOW, CASE_ID, X16 } from '../../scripts/lib/quote-agent-fixtures.mjs';

const SHOTS = process.env.HYBRID_SHOTS || '';
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
const iso = t => new Date(t).toISOString();
const OWNER = 'owner@example.test';
const BOOKING_ID = '33333333-3333-4333-8333-333333333333';
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555';
const CASE_PROPOSAL_ID = '77777777-7777-4777-8777-777777777777';
const RUN_ID = '88888888-8888-4888-8888-888888888888';
const BOOKING_KEY = `booking:${BOOKING_ID}`;
const CASE_KEY = `case:${CASE_ID}`;

const quoteBooking = {
  id: BOOKING_ID, ref: 'AAE-QAE2E00001', status: 'pending', payment_status: 'not_required', payment_method_type: 'card',
  is_test_booking: false, service: 'Custom quote', details: 'NordicTrack X16 incline trainer, garage', customer_name: 'Dana Okafor',
  customer_email: 'dana.okafor@example.com', customer_phone: '+15125550161', service_city: 'Austin', service_zip: '78701',
  date: '2026-12-28', time: '10:00 AM – 12:00 PM', quote_sent_at: null, created_at: iso(NOW - 3 * HOUR),
};
const contactCase = {
  ...caseRow(), case_type: 'support', severity: 'normal', booking_id: null, created_by_type: 'customer',
  created_by_name: 'Sam Rivera', last_public_update_at: null, source_ref: 'fixture',
};

// The X16 draft as the agent stores it. The money columns are what
// priceQuoteDraft gave when it was drafted; the card shows today's price.
const drafted = (over = {}) => ({
  id: PROPOSAL_ID, source_kind: 'booking', booking_id: BOOKING_ID, case_id: null, market_request_id: null,
  status: 'drafted', outcome: 'priced', catalog_lines: [{ ...X16 }], labor: null, crew_size: 2,
  onsite_minutes_low: 60, onsite_minutes_high: 120, zip: '78701',
  subtotal_cents: 30400, tax_cents: 2508, total_cents: 32908, easer_due_cents: 21280,
  scope_included: ['Assemble the incline trainer in the room it will stay in', 'Break down the packaging'],
  price_changes_if: ['It has to go up a flight of stairs'],
  questions: ['Is the trainer in the garage or upstairs?'],
  easer_notes: ['Two people; the crate is heavy.'],
  product_facts: [{ fact: 'Boxed weight', value: '445', unit: 'lb', urls: ['https://maker.example.com/x16'], estimate: false, via: 'fetch' }],
  market_anchors: [{ label: 'A retailer\'s assembly service', amount_text: '$189.99', scope: 'Treadmill assembly over 150 lbs', url: 'https://market.example.com/assembly', comparable: true, check: 'opened_price_found', low_cents: 18999, high_cents: 18999 }],
  sources: [
    { url: 'https://maker.example.com/x16', via: 'fetch', title: 'X16 incline trainer specifications' },
    { url: 'https://market.example.com/assembly', via: 'fetch', title: 'Treadmill assembly service' },
  ],
  rationale: 'The catalog lists this exact model line.',
  customer_message: null,
  confidence: 'medium', confidence_reasons: ['More than 15% above the highest comparable price.', 'It asks the customer a question.'],
  autosend_blockers: ['Automatic sending is off.', 'Confidence is not high.'],
  attempts: 1, next_attempt_at: null, error_code: null, error_text: null, model: 'claude-opus-5-5', run_id: RUN_ID,
  created_at: iso(NOW - 40 * MIN), updated_at: iso(NOW - 40 * MIN),
  ...over,
});
const caseDraft = (over = {}) => drafted({
  id: CASE_PROPOSAL_ID, source_kind: 'case', booking_id: null, case_id: CASE_ID, run_id: null,
  customer_message: 'Hi Sam, thanks for reaching out. Assembling your incline trainer is {total}, packaging breakdown included. Book it here: {book_link}',
  ...over,
});

function world({ proposals = [drafted()], controls } = {}) {
  const sb = agentDb({
    tables: {
      bookings: [quoteBooking],
      operations_cases: [contactCase],
      ai_quote_proposals: proposals,
      ai_runs: [{
        id: RUN_ID, agent: 'quote_agent', step: 'research', status: 'ok', model_requested: 'claude-opus-5-5', model_used: 'claude-opus-5-5',
        cost_microusd: 420000, web_search_requests: 2, booking_id: BOOKING_ID, case_id: null, market_request_id: null,
        started_at: iso(NOW - 41 * MIN), finished_at: iso(NOW - 40 * MIN), error_code: null,
      }],
      cron_log: [{ cron_name: 'quote-agent', ran_at: iso(NOW - 3 * MIN), status: 'ok', records_processed: 1, error_text: null }],
    },
    ...(controls ? { controls } : {}),
  });
  return sb;
}

function queueOf(sb) {
  return computeLeadQueue({
    now: NOW,
    hours: supportHours({}),
    ownerAddress: OWNER,
    bookings: sb.db.bookings,
    cases: sb.db.operations_cases.filter(c => ['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer'].includes(c.status)),
    caseEvents: [],
    startedQuotes: [],
    candidates: [],
    risks: sb.db.intake_risk_assessments,
    proposals: sb.db.ai_quote_proposals.filter(p => ['pending', 'drafted', 'failed'].includes(p.status)),
    migration145: { applied: true, missing: [] },
  });
}

function liveOps(sb) {
  const leads = leadBoardPayload(queueOf(sb));
  const alert = leadNeedsYouAlert(leads);
  return {
    businessDate: '2026-12-21',
    summary: { leadsNeedYou: leads.counts.needs_you, leadsOverdue: leads.counts.overdue, leadsTotal: leads.counts.total },
    alerts: alert ? [alert] : [],
    activeJobs: [], todaySchedule: [], onlineEasers: [], recentFailures: [], damageReports: [],
    leads,
  };
}

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The route's reply() (api/owner/quote-agent.js): the server's refusal, or its body.
function reply(result) {
  if (!result.ok) return { status: result.status, body: { error: result.error, code: result.code } };
  const { ok, status, ...body } = result;
  return { status: 200, body: { success: true, ...body } };
}

async function openLiveOps(page, sb, { gate = null } = {}) {
  const posts = [];
  const gets = [];
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.install({ time: new Date(NOW) });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (url.pathname === '/api/owner/live-ops') return json(route, liveOps(sb));
    if (url.pathname === '/api/owner/quote-agent' && request.method() === 'GET') {
      gets.push(url.search);
      const result = url.searchParams.get('view') === 'agent'
        ? await agentStatus(sb, { env: ENABLED_ENV, now: NOW })
        : await loadLeadProposals(sb, url.searchParams.get('leadKey'), { env: ENABLED_ENV, now: NOW });
      const r = reply(result);
      return json(route, r.body, r.status);
    }
    if (url.pathname === '/api/owner/quote-agent' && request.method() === 'POST') {
      const body = JSON.parse(request.postData() || '{}');
      posts.push(body);
      if (gate) await gate;
      const input = normalizeAgentAction(body);
      const invalid = validateAgentAction(input);
      if (invalid) return json(route, { error: invalid }, 400);
      // Each action a minute after the last, as the owner's taps would be.
      const at = NOW + (posts.length) * MIN;
      const result = input.action === 'rerun'
        ? await rerunLead(sb, { leadKey: input.leadKey }, { env: ENABLED_ENV, now: at, loadQueue: async () => queueOf(sb) })
        : await agentAction(sb, input, { env: ENABLED_ENV, now: at });
      const r = reply(result);
      return json(route, r.body, r.status);
    }
    if (url.pathname === '/api/owner/quote-approve') {
      posts.push({ path: url.pathname });
      return json(route, { error: 'This test sends nothing.' }, 500);
    }
    if (url.pathname === '/api/owner/cases') {
      const caseId = url.searchParams.get('caseId');
      if (caseId) {
        const found = sb.db.operations_cases.find(c => c.id === caseId);
        return json(route, {
          case: {
            ...found, ref: found.case_ref, type: 'support', typeLabel: 'Support Request', statusLabel: found.status,
            customer: { name: found.customer_name, email: found.customer_email }, availableActions: [],
          },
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
  return { posts, gets };
}

const cardFor = (page, ref) => page.locator('#ops-leads .lead-card', { hasText: ref });
const drawer = page => page.locator('#qa-modal');

test('the draft window shows the server\'s total, its lines, Easer pay and the sources as links', async ({ page }) => {
  const sb = world({ proposals: [drafted({ total_cents: 30000, subtotal_cents: 27713, tax_cents: 2287 })] });
  const server = (await loadLeadProposals(world({ proposals: [drafted({ total_cents: 30000 })] }), BOOKING_KEY, { env: ENABLED_ENV, now: NOW })).proposals[0];
  expect(server.now.total).toBe('$329.08');
  expect(server.now.easerDueCents).toBe(21280);
  expect(server.priceChanged).toBe(true);

  const { gets } = await openLiveOps(page, sb);
  const card = cardFor(page, 'AAE-QAE2E00001');
  // The board shows the stored draft and opens it; it prices nothing.
  await expect(card.locator('[data-lead-proposal="drafted"]')).toContainText('Drafted at $300.00');
  await card.getByRole('button', { name: 'Review draft' }).click();

  const modal = drawer(page);
  await expect(modal).toBeVisible();
  await expect(modal.locator('#qa-modal-sub')).toHaveText('Dana O. · Custom quote · AAE-QAE2E00001');
  expect(gets).toContain(`?leadKey=${encodeURIComponent(BOOKING_KEY)}`);
  const proposal = modal.locator(`[data-qa-proposal="${PROPOSAL_ID}"]`);
  await expect(proposal.locator('[data-qa-total]')).toHaveText(server.now.total);
  await expect(proposal.locator('[data-qa-subtotal]')).toHaveText('$304.00');
  await expect(proposal.locator('[data-qa-tax]')).toHaveText('$25.08');
  await expect(proposal).toContainText(X16.item);
  await expect(proposal).toContainText('Service-call fee');
  await expect(proposal.locator('[data-qa-easer-pay]')).toHaveText('Easer pay $212.80 (' + '$' + (server.now.perPersonHourCents / 100).toFixed(2) + ' per person-hour)');
  // The stored total no longer matches: both are named, the server's is used.
  await expect(proposal.locator('[data-qa-price-changed]')).toHaveText('The draft said $300.00. Today\'s price is $329.08.');
  // What the owner checks before using it, in the server's words.
  await expect(proposal.locator('[data-qa-checks]')).toContainText('More than 15% above the highest comparable price.');
  await expect(proposal.locator('[data-qa-confidence]')).toHaveText('Confidence medium');
  await expect(proposal.locator('[data-qa-questions]')).toContainText('Is the trainer in the garage or upstairs?');
  await expect(proposal).toContainText('2 people, 1 h to 2 h on site');
  // Sources are links that open the page the agent read.
  const sources = proposal.locator('[data-qa-sources] a');
  await expect(sources).toHaveCount(2);
  await expect(sources.first()).toHaveAttribute('href', 'https://maker.example.com/x16');
  await expect(sources.first()).toHaveAttribute('target', '_blank');
  await expect(sources.first()).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(proposal.locator('[data-qa-anchors]')).toContainText('Price confirmed on the page');
  await expect(proposal.locator('[data-qa-run-cost]')).toContainText('AI cost $0.42');
  await expect(proposal.locator('[data-qa-risk]')).toContainText('No risk check on record');
  // No send button anywhere on the card (sending a draft is PR 3).
  await expect(modal.getByRole('button', { name: /^Send/ })).toHaveCount(0);
  await expect(modal).toContainText('Nothing is sent to the customer until you send it yourself.');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-quote-proposal.png`, fullPage: false });
});

test('Use this price fills the quote window with the server\'s total and lines, and sends nothing', async ({ page }) => {
  const sb = world();
  const { posts } = await openLiveOps(page, sb);
  await cardFor(page, 'AAE-QAE2E00001').getByRole('button', { name: 'Review draft' }).click();
  const use = drawer(page).getByRole('button', { name: 'Use this price, $329.08' });
  await expect(use).toBeEnabled();
  await use.click();

  await expect(drawer(page)).toBeHidden();
  const quote = page.locator('#quote-modal');
  await expect(quote).toBeVisible();
  await expect(page.locator('#qm-id')).toHaveValue(BOOKING_ID);
  await expect(page.locator('#qm-amount')).toHaveValue('329.08');
  // The strip is the server's lines, not the browser's own total.
  const strip = page.locator('#qm-scope [data-qa-prefill]');
  await expect(strip).toHaveAttribute('data-qa-prefill', PROPOSAL_ID);
  await expect(strip).toContainText(X16.item);
  await expect(strip.locator('[data-qa-prefill-total]')).toHaveText('$329.08');
  // The quote window records no crew: the strip says how many people the job needs.
  await expect(strip.locator('[data-qa-prefill-crew]')).toContainText('The job needs 2 people on site.');
  await expect(page.locator('#qm-scope')).not.toContainText('Pre-filled below');
  await expect(page.locator('#qm-breakdown')).toHaveText('Customer sees $304.00 + $25.08 tax = $329.08, the server\'s price for the draft');
  // The draft card sits in the window too.
  await expect(page.locator('#qm-agent [data-qa-proposal]')).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-quote-prefill.png`, fullPage: false });
  // Changing the amount is the owner's own price: the usual breakdown applies.
  await page.fill('#qm-amount', '350.00');
  await page.locator('#qm-amount').dispatchEvent('input');
  await expect(page.locator('#qm-breakdown')).not.toContainText('the server\'s price');
  // Nothing was posted: no quote, no agent action.
  expect(posts).toEqual([]);
});

test('Dismiss posts the reason with the card\'s updatedAt; Re-run asks for a new draft', async ({ page }) => {
  const sb = world();
  const { posts } = await openLiveOps(page, sb);
  await cardFor(page, 'AAE-QAE2E00001').getByRole('button', { name: 'Review draft' }).click();
  const modal = drawer(page);
  await modal.getByRole('button', { name: 'Dismiss', exact: true }).click();
  // A reason is required before anything is posted.
  await modal.getByRole('button', { name: 'Dismiss draft' }).click();
  await expect(modal.locator('.qa-dismiss .qa-error')).toHaveText('Say why you are dismissing it.');
  expect(posts).toEqual([]);
  await modal.locator('.qa-dismiss textarea').fill('Priced it myself on the phone');
  await modal.getByRole('button', { name: 'Dismiss draft' }).click();

  await expect(modal.locator('[data-qa-status]')).toHaveText('Dismissed');
  await expect(modal).toContainText('Dismissed: Priced it myself on the phone');
  expect(posts).toEqual([{ action: 'dismiss', leadKey: BOOKING_KEY, proposalId: PROPOSAL_ID, reason: 'Priced it myself on the phone', updatedAt: drafted().updated_at }]);
  expect(sb.db.ai_quote_proposals[0].status).toBe('dismissed');
  // The board reloaded from the server: the card no longer offers the draft.
  await expect(cardFor(page, 'AAE-QAE2E00001').getByRole('button', { name: 'Review draft' })).toHaveCount(0);

  await modal.getByRole('button', { name: 'Re-run' }).click();
  await expect(modal.locator('[data-qa-status]')).toHaveText('The agent is working on it');
  expect(posts[1]).toEqual({ action: 'rerun', leadKey: BOOKING_KEY });
  expect(sb.db.ai_quote_proposals.filter(p => p.status === 'pending')).toHaveLength(1);
  await expect(modal.locator('.qa-history')).toContainText('Earlier drafts (1)');
});

test('a stale card is refused with the server\'s reason and changes nothing', async ({ page }) => {
  const sb = world();
  await openLiveOps(page, sb);
  await cardFor(page, 'AAE-QAE2E00001').getByRole('button', { name: 'Review draft' }).click();
  const modal = drawer(page);
  // The draft changes on the server after the owner's card read it.
  sb.db.ai_quote_proposals[0].updated_at = iso(NOW - 5 * MIN);
  await modal.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await modal.locator('.qa-dismiss textarea').fill('Wrong item');
  await modal.getByRole('button', { name: 'Dismiss draft' }).click();
  await expect(modal.locator('.qa-dismiss .qa-error')).toHaveText('This draft changed while you were looking. Refresh Live Ops.');
  expect(sb.db.ai_quote_proposals[0].status).toBe('drafted');
});

test('a failed draft states its reason in plain words, never a code', async ({ page }) => {
  const failed = caseDraft({
    status: 'failed', outcome: null, catalog_lines: [], total_cents: null, subtotal_cents: null, tax_cents: null, easer_due_cents: null,
    confidence: null, error_code: 'AI_CREDIT_EXHAUSTED', error_text: failureText('AI_CREDIT_EXHAUSTED'), next_attempt_at: iso(NOW + 2 * HOUR),
  });
  const sb = world({ proposals: [failed] });
  await openLiveOps(page, sb);
  const card = cardFor(page, 'AAE-CS-TEST-0001');
  await expect(card.locator('[data-lead-proposal="failed"]')).toContainText('The AI account is out of credit. The agent tries again once credit is added.');
  await card.getByRole('button', { name: 'Review draft' }).click();
  const modal = drawer(page);
  await expect(modal.locator('[data-qa-failure]')).toHaveText('The AI account is out of credit. The agent tries again once credit is added.');
  await expect(modal).toContainText('The agent tries again after 2026-12-21 2:00 PM CT.');
  for (const raw of ['AI_CREDIT_EXHAUSTED', 'HTTP', '402', 'error_code']) {
    await expect(page.locator('#ops-leads')).not.toContainText(raw);
    await expect(modal).not.toContainText(raw);
  }
  // A case is answered from the case: the window offers to open it.
  await expect(modal.getByRole('button', { name: 'Re-run' })).toBeEnabled();
});

test('the Agent panel shows today\'s spend against the cap, and Pause and Resume are the server\'s switch', async ({ page }) => {
  const sb = world();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { posts } = await openLiveOps(page, sb, { gate });
  const panel = page.locator('#ops-quote-agent');
  await expect(panel.locator('.c-pill').first()).toHaveText('On');
  await expect(panel.locator('[data-qa-agent-state]')).toHaveText('On. Drafts are prepared for you; nothing is sent without your tap.');
  await expect(panel.locator('[data-qa-agent-facts]')).toContainText('Today $0.42 of the $5.00 daily cap');
  await expect(panel.locator('[data-qa-agent-facts]')).toContainText('Web research on');

  // Every number opens its rows.
  await panel.getByRole('button', { name: 'Details' }).click();
  await expect(panel.locator('[data-qa-last-run]')).toContainText('Ran: 1 handled.');
  // The caps as the code applies them: per draft, checked after each call.
  await expect(panel).toContainText('Each draft stops once it has spent about $1.50.');
  await expect(panel).toContainText('Drafting stops for the day once about $5.00 is spent (Central time).');
  await expect(panel.locator('[data-qa-runs-today] tbody tr')).toHaveCount(1);
  await expect(panel.locator('[data-qa-runs-today]')).toContainText('$0.42');
  await expect(panel.locator('[data-qa-draft-group="drafted"]')).toContainText('Draft ready: 1');
  await expect(panel.locator('[data-qa-draft-group="drafted"] li')).toHaveCount(1);
  await expect(panel.locator('[data-qa-draft-group="drafted"]')).toContainText('AAE-QAE2E00001');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/owner-quote-agent-panel.png`, fullPage: false });

  await panel.getByRole('button', { name: 'Pause' }).click();
  // In flight: the button says so; the pill has not changed.
  await expect(panel.getByRole('button', { name: 'Pausing...' })).toBeDisabled();
  await expect(panel.locator('.c-pill').first()).toHaveText('On');
  release();
  await expect(panel.locator('.c-pill').first()).toHaveText('Paused');
  await expect(panel.locator('[data-qa-agent-state]')).toHaveText('Paused from the dashboard.');
  expect(posts).toEqual([{ action: 'pause' }]);
  expect(sb.db.ai_agent_controls.find(c => c.agent === 'quote_agent').paused).toBe(true);

  await panel.getByRole('button', { name: 'Resume' }).click();
  await expect(panel.locator('.c-pill').first()).toHaveText('On');
  expect(posts[1]).toEqual({ action: 'resume' });
  expect(sb.db.ai_agent_controls.find(c => c.agent === 'quote_agent').paused).toBe(false);
});

test('in a case, Use this reply fills the update box with the server\'s message and sends nothing', async ({ page }) => {
  const sb = world({ proposals: [caseDraft()] });
  const server = (await loadLeadProposals(world({ proposals: [caseDraft()] }), CASE_KEY, { env: ENABLED_ENV, now: NOW })).proposals[0];
  expect(server.message).toContain('$329.08');
  const { posts } = await openLiveOps(page, sb);
  const card = cardFor(page, 'AAE-CS-TEST-0001');
  await card.getByRole('button', { name: 'Review draft' }).click();
  // On the board a reply is sent from its case.
  await drawer(page).getByRole('button', { name: 'Open case to reply' }).click();
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
  const box = page.locator('#cases-quote-agent');
  await expect(box.locator('[data-qa-total]')).toHaveText('$329.08');
  await expect(box.locator('[data-qa-message]')).toHaveText(server.message);
  await box.getByRole('button', { name: 'Use this reply' }).click();
  await expect(page.locator('#cases-contact-message')).toHaveValue(server.message);
  expect(posts).toEqual([]);
});

// A payout covered by money already on its way from the bank is not something
// waiting on the owner (backlog COVERED-PAYOUT-NOT-AN-ALARM, 2026-12-21).
// AAE-JMVJPSQXFJ: Luis's $352.37 was covered by $20.00 in Stripe and the
// owner's $332.37 Add funds (expected Dec 29), yet Live Ops counted it in
// "Need you now 1 - Waiting on you" until Dec 29.
//
// The Live Ops payload here is built by the server's own builder
// (buildEaserPayLiveOps in api/_easer-pay-in-stripe.js), so the page renders a
// real server verdict: the badge and the Need you now card count only alerts,
// and a covered payout is a plain line under Waiting on the bank.
// No request leaves this machine: /api/* is answered here.
import { test, expect } from '@playwright/test';
import { buildEaserPayLiveOps } from '../../api/_easer-pay-in-stripe.js';

const NOW = new Date('2026-12-21T21:45:00Z');
const TODAY = '2026-12-21';
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const LUIS = {
  id: u(1), ref: 'AAE-JMVJPSQXFJ', status: 'completed', assembler_id: u(9), assembler_name: 'Luis Munoz',
  assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
  payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', payout_review_status: null,
  stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
  evidence_requested_at: null, job_started_at: null, completed_at: '2026-12-15T18:00:00Z',
  financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
  financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
  // Waiting more than 72 hours: as an alert it would be critical by now.
  connect_transfer_waiting_since: '2026-12-18T20:00:00Z',
  connect_transfer_last_error: 'Stripe available $20.00 of $352.37', connect_transfer_revision: 0,
};
// The 20:30 run's top-up, refused (no bank-pull mandate): the latest bank transfer.
const REFUSED = {
  id: u(2), booking_id: LUIS.id, seq: 1, amount_cents: 33237, status: 'refused', stripe_topup_id: null,
  idempotency_key: `easer-pay-topup-${LUIS.id}-1`, failure_code: 'StripeInvalidRequestError',
  failure_message: 'BankAccount ba_1 must have an active mandate to be valid.',
  created_at: '2026-12-21T20:30:00Z', updated_at: '2026-12-21T20:30:00Z', resolved_at: '2026-12-21T20:30:00Z',
};
// readTopupCoverage's answer: $20.00 available and the owner's $332.37 on its way.
const coverage = (need) => ({
  ok: true, failed: null, tagged: new Map(),
  onItsWay: new Map([['tu_addfunds', '2026-12-29T18:00:00Z']]),
  needs: new Map([[LUIS.id, need]]),
});
const COVERED = { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 };
const SHORT = { dueCents: 35237, needCents: 33237, fromAvailableCents: 2000, fromOnItsWayCents: 0 };

function livePayload(need) {
  const view = buildEaserPayLiveOps({
    now: NOW.getTime(), bookings: [LUIS], funding: [REFUSED], availableCents: 2000,
    topupEnabled: true, floorActive: true, topupRetryHours: 24,
    topupMaxCents: 100000, topupWeeklyMaxCents: 200000, topupWeekCents: 0,
    coverage: coverage(need),
  });
  return { businessDate: TODAY, summary: {}, alerts: view.alerts, waitingOnBank: view.waitingOnBank };
}

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openLiveOps(page, live) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/owner/live-ops') return json(route, live);
    if (path === '/api/booking/list') return json(route, { bookings: [], count: 0 });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
}

test('A covered payout is not counted as waiting on the owner and shows under Waiting on the bank', async ({ page }) => {
  const live = livePayload(COVERED);
  expect(live.alerts).toEqual([]);
  expect(live.waitingOnBank).toHaveLength(1);
  await openLiveOps(page, live);

  // Need you now: 0, and the menu badge is not shown.
  await expect(page.locator('#ops-summary [data-kpi="alerts"] .kpi-value')).toHaveText('0');
  await expect(page.locator('#ops-summary [data-kpi="alerts"] .kpi-sub')).toHaveText('Nothing waiting');
  await expect(page.locator('#nav-liveops-alerts')).toBeHidden();
  await expect(page.locator('#ops-alerts-bar')).toContainText('Nothing needs you right now.');
  await expect(page.locator('#ops-alerts-bar')).not.toContainText('AAE-JMVJPSQXFJ');

  // Waiting on the bank: one plain line, the server's own words.
  const bank = page.locator('#ops-waiting-bank');
  await expect(bank).toBeVisible();
  await expect(bank.locator('.ops-panel-title')).toHaveText('Waiting on the bank');
  await expect(bank).toContainText('1 payout');
  await expect(bank).toContainText('nothing needed from you');
  await expect(bank.locator('tbody tr')).toHaveCount(1);
  await expect(bank.locator('tbody tr').first()).toContainText(
    "Luis Munoz's $352.37 for AAE-JMVJPSQXFJ is approved. Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest, expected Dec 29. Luis Munoz is paid when the money on its way arrives.");
  await expect(bank).not.toContainText('did not move');
  await expect(bank).not.toContainText('did not have your OK');
  // Not red, and not a call to act: a neutral pill and a plain Open booking.
  await expect(bank.locator('.c-pill--bad, .c-pill--warn, .btn-teal')).toHaveCount(0);
  await expect(bank.locator('.c-pill--info')).toHaveText('Covered');
  await expect(bank.getByRole('button', { name: 'Open booking' })).toHaveCount(1);
});

test('When the money on its way no longer covers it, the alert is back in Need you now', async ({ page }) => {
  const live = livePayload(SHORT);
  expect(live.waitingOnBank).toEqual([]);
  expect(live.alerts).toHaveLength(1);
  await openLiveOps(page, live);

  await expect(page.locator('#ops-summary [data-kpi="alerts"] .kpi-value')).toHaveText('1');
  await expect(page.locator('#nav-liveops-alerts')).toHaveText('1');
  await expect(page.locator('#ops-alerts-bar tbody tr')).toHaveCount(1);
  await expect(page.locator('#ops-alerts-bar tbody tr').first()).toContainText('AAE-JMVJPSQXFJ');
  await expect(page.locator('#ops-waiting-bank')).toBeHidden();
});

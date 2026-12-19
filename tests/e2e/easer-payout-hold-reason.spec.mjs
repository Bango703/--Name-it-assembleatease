// The Easer's Payouts screen states why a payout is held (owner, 2026-12-17,
// AAE-JMVJPSQXFJ). Contractor Agreement 3.10: "The Company will show the reason
// for a hold in the Easer dashboard."
// On a phone, in a real browser:
//   - a payout the owner paused shows the ground the owner chose, in plain
//     words, and what the Easer can do; never the owner's note;
//   - a photo the Easer still owes is added after the reason, not hidden by it.
// The earnings response is built by the real api/assembler/_earnings.js from
// the real ledger verdict, so this tests the words the server sends. Sign-in is
// a local stand-in for Supabase and /api/* is answered here.
import { test, expect, devices } from '@playwright/test';
import { toEaserEarningDto } from '../../api/assembler/_earnings.js';
import { deriveManualPayoutReadiness } from '../../api/owner/_finance-ledger.js';

const { defaultBrowserType, ...iphone } = devices['iPhone 13'];
test.use(iphone);
const SHOTS = process.env.PAUSE_SHOTS || '';
const EASER_ID = 'e0000000-0000-4000-8000-000000000001';
const OWNER_NOTE = 'Customer says the machine was not assembled correctly. Check the call.';

const SUPABASE_STUB = `
window.supabase = { createClient: function () {
  var session = { access_token: 'e2e-token', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: '${EASER_ID}' } };
  var profile = { id: '${EASER_ID}', role: 'assembler', full_name: 'Luis Example', status: 'active', tier: 'starter', identity_verified: true };
  function query() { var q = { select: function () { return q; }, eq: function () { return q; }, single: async function () { return { data: profile, error: null }; }, maybeSingle: async function () { return { data: profile, error: null }; } }; return q; }
  return {
    auth: {
      getSession: async function () { return { data: { session: session }, error: null }; },
      refreshSession: async function () { return { data: { session: session }, error: null }; },
      onAuthStateChange: function () { return { data: { subscription: { unsubscribe: function () {} } } }; },
      signOut: async function () { return { error: null }; },
    },
    from: function () { return query(); },
  };
} };`;

const BOOKING = {
  id: 'b-hold', ref: 'AAE-HOLD-E2E', status: 'completed', assembler_id: EASER_ID, assembler_name: 'Luis Example',
  assembler_due: 25487, easer_bonus_cents: 9750, easer_reimbursement_cents: 0,
  payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
  completed_at: '2026-12-16T22:50:53Z', payout_paused_at: '2026-12-17T19:46:51Z',
  payout_pause_reason: OWNER_NOTE, payout_paused_by: 'owner', payout_pause_category: 'work_problem',
};

// What /api/assembler/earnings sends for this booking: the ledger verdict,
// then the Easer DTO, exactly as api/assembler/earnings.js composes them.
function earningFor(booking, { hasCurrentCompletionEvidence = true } = {}) {
  const owed = 35237;
  const readiness = deriveManualPayoutReadiness(booking, { owed, hasCurrentCompletionEvidence });
  return toEaserEarningDto({
    bookingId: booking.id, ref: booking.ref, service: 'Fitness Equipment', eventAt: booking.completed_at,
    owed, payoutStatus: 'pending', payoutMode: 'stripe_connect', payoutDisposition: readiness.disposition,
    payoutHoldCodes: readiness.holdCodes, payoutHoldReasons: readiness.holdReasons,
    payoutPauseCategory: booking.payout_pause_category,
  });
}

async function openPayouts(page, earning) {
  await page.clock.install({ time: new Date('2026-12-17T21:00:00Z') });
  await page.addInitScript(SUPABASE_STUB);
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/assembler/earnings') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ earnings: [earning], tips: null }) });
    }
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });
  await page.goto('/assembler/payouts.html');
  await expect(page.locator('.earn-tx-row')).toHaveCount(1);
}

test('a paused payout states the ground the owner chose, never the owner note', async ({ page }) => {
  const earning = earningFor(BOOKING);
  expect(JSON.stringify(earning)).not.toContain('Check the call');
  await openPayouts(page, earning);
  const row = page.locator('.earn-tx-row');
  await expect(row.locator('.earn-tx-status')).toHaveText('On Hold');
  await expect(row.locator('.earn-tx-date')).toContainText('The customer reported a problem with the work on this job. Your payout is on hold while we review it. Use Contact Support on the job to tell us what happened.');
  await expect(page.locator('body')).not.toContainText('Check the call');
  await expect(page.locator('body')).not.toContainText('not assembled correctly');
  if (SHOTS) await row.screenshot({ path: `${SHOTS}/easer-paused.png` });
});

test('a photo the Easer owes is added after the reason', async ({ page }) => {
  const earning = earningFor({ ...BOOKING, job_started_at: '2026-12-16T15:00:00Z', evidence_requested_at: '2026-12-16T20:00:00Z' }, { hasCurrentCompletionEvidence: false });
  await openPayouts(page, earning);
  const row = page.locator('.earn-tx-row');
  await expect(row.locator('.earn-tx-status')).toHaveText('Action Required');
  await expect(row.locator('.earn-tx-date')).toContainText('The customer reported a problem with the work on this job.');
  await expect(row.locator('.earn-tx-date')).toContainText('Upload a completion photo to continue your payout.');
});

// Held-Pay Floor (2026-12-19): a resumed payout waiting for Stripe funds has
// its lock released and only the waiting columns set. The Easer is told the
// truth, that it is approved and waiting to be sent: "Pending", never
// "On Hold", and nothing about Stripe balances, banks or top-ups.
test('a payout waiting for Stripe funds shows Pending', async ({ page }) => {
  const waiting = {
    ...BOOKING,
    payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null, payout_pause_category: null,
    financial_operation_key: null,
    connect_transfer_waiting_since: '2026-12-17T20:00:00Z',
    connect_transfer_last_error: 'Stripe available $20.00 of $352.37',
  };
  const earning = earningFor(waiting);
  expect(earning.payout.status_label).toBe('Pending');
  await openPayouts(page, earning);
  const row = page.locator('.earn-tx-row');
  await expect(row.locator('.earn-tx-status')).toHaveText('Pending');
  await expect(row).not.toContainText('On Hold');
  await expect(row).not.toContainText(/stripe|balance|bank|top-?up|floor/i);
  if (SHOTS) await row.screenshot({ path: `${SHOTS}/easer-waiting.png` });
});

import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { isStripeConnectEnabled } from '../_stripe-connect.js';
import {
  approveTopup,
  loadBookingFundingLine,
  loadOwnerEaserPaySummary,
  retryTopup,
} from '../_easer-pay-in-stripe.js';

/**
 * Easer pay kept in Stripe (api/_easer-pay-in-stripe.js owns every rule).
 *
 * GET  /api/owner/easer-pay-in-stripe
 *   { availableCents, pendingCents, floor: { currentCents, enabled, lastRows },
 *     owed: { rows, count, owedCents }, shortfallCents, topups: { enabled, open },
 *     nextRunAt }. Every amount is the sum of the rows it ships with.
 * GET  /api/owner/easer-pay-in-stripe?bookingId=<id>
 *   { line }: the one sentence for that booking's Easer Payout section.
 * POST /api/owner/easer-pay-in-stripe { action: 'approve_topup', bookingId }
 *   The owner's OK to move a waiting payout's shortfall from the bank.
 * POST /api/owner/easer-pay-in-stripe { action: 'retry_topup', bookingId }
 *   Try again now: ask Stripe again after a bank transfer that moved no money
 *   (refused, failed, canceled or returned), or for the rest after one that
 *   arrived while the payout is still short. Stripe's own list is checked
 *   first; one it already made for the booking is recorded, not asked again.
 *   Both actions answer through topupActionResponse: { success, status,
 *   message } or { success: false, error } with the server's reason.
 * Owner only.
 */
export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader?.('Cache-Control', 'private, no-store');

  const connectEnabled = isStripeConnectEnabled() && Boolean(process.env.STRIPE_SECRET_KEY);
  const sb = getSupabase();
  const stripe = connectEnabled ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

  if (req.method === 'GET') {
    const bookingId = String(req.query?.bookingId || '').trim();
    if (bookingId) {
      if (!connectEnabled) return res.status(200).json({ connectEnabled: false, line: null });
      const result = await loadBookingFundingLine(sb, stripe, bookingId);
      return res.status(result.ok ? 200 : 503).json({ connectEnabled: true, line: result.line, error: result.error || undefined });
    }
    if (!connectEnabled) {
      return res.status(200).json({ connectEnabled: false, message: 'Automatic Easer payouts are off, so no Easer pay is kept in Stripe.' });
    }
    const summary = await loadOwnerEaserPaySummary(sb, stripe);
    return res.status(200).json({ connectEnabled: true, ...summary });
  }

  const action = String(req.body?.action || '').trim();
  const bookingId = String(req.body?.bookingId || '').trim();
  if (!['approve_topup', 'retry_topup'].includes(action)) return res.status(400).json({ error: 'action must be approve_topup or retry_topup' });
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  if (!connectEnabled) return res.status(409).json({ error: 'Automatic Easer payouts are off. Nothing was moved.' });

  const result = action === 'retry_topup'
    ? await retryTopup(sb, stripe, bookingId, 'owner')
    : await approveTopup(sb, stripe, bookingId, 'owner');
  const answer = topupActionResponse(result);
  return res.status(answer.code).json(answer.body);
}

/**
 * Pure: the HTTP answer to approve_topup or retry_topup, from the module's
 * result. The sentence is always the server's own.
 *   200  done: Stripe is moving or has the money, a transfer now waits for
 *        the owner's OK, or one Stripe already had was recorded;
 *   202  Stripe did not answer: the row keeps its key and is asked again
 *        (the module's sentence names when);
 *   502  Stripe refused the request;
 *   409  refused here (or Stripe answered failed), with the reason.
 */
export function topupActionResponse(result) {
  const r = result || {};
  if (!r.ok && r.status === 'requested') {
    return { code: 202, body: { success: false, status: 'requested', message: r.message || 'Stripe did not answer. It is asked again within the hour.' } };
  }
  if (!r.ok) {
    return {
      code: r.status === 'refused' ? 502 : 409,
      body: { success: false, status: r.status || null, error: r.error || 'Nothing was moved. The server gave no reason.' },
    };
  }
  return { code: 200, body: { success: true, status: r.status || null, message: r.message || 'The server gave no details. Live Ops shows the bank transfer.' } };
}

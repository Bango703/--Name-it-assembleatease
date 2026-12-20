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
 *   (refused, failed, canceled or returned). { success, status, message } or
 *   { success: false, error } with the server's reason.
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

  if (action === 'retry_topup') {
    const retried = await retryTopup(sb, stripe, bookingId, 'owner');
    if (!retried.ok && retried.status === 'requested') {
      return res.status(202).json({ success: false, status: 'requested', message: 'Stripe did not answer. It is asked again within the hour.' });
    }
    if (!retried.ok) {
      return res.status(retried.status === 'refused' ? 502 : 409).json({
        success: false,
        status: retried.status || null,
        error: retried.error || 'Nothing was moved. The server gave no reason.',
      });
    }
    return res.status(200).json({ success: true, status: retried.status, message: retried.message });
  }

  const result = await approveTopup(sb, stripe, bookingId, 'owner');
  if (!result.ok && result.status === 'requested') {
    return res.status(202).json({ success: false, status: 'requested', message: 'Stripe did not answer. It is asked again within the hour.' });
  }
  if (!result.ok) {
    const status = result.status === 'refused' ? 502 : 409;
    return res.status(status).json({ error: result.error || 'Stripe did not move the money. Nothing else changed.', status: result.status || null });
  }
  return res.status(200).json({
    success: true,
    status: result.status,
    message: result.status === 'succeeded'
      ? 'The money arrived in Stripe. The Easer is paid at the start of the next hour.'
      : 'Stripe is moving the money from your bank. The Easer is paid when it arrives.',
  });
}

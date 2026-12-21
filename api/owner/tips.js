import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { loadOwnerTips, summarizeOwnerTips, refundTip, money } from '../booking/_tips.js';

/**
 * /api/owner/tips: every tip, and the owner's refund.
 *
 *   GET   the tips list (ref, Easers and their shares, amount, status, date,
 *         Stripe link) and its totals. Tips are paid to Easers: never revenue.
 *   POST  { tipId, amountCents? } refunds a tip (all that is left, by default)
 *         and takes each Easer's share back in proportion (api/booking/_tips.js
 *         refundTip). Owner only; a repeated click refunds once.
 */
export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  const sb = getSupabase();

  if (req.method === 'GET') {
    let tips;
    try {
      tips = await loadOwnerTips(sb);
    } catch (error) {
      console.error('[owner-tips] load failed:', error?.message || error);
      return res.status(503).json({ error: 'Tips could not be loaded. Refresh to try again.' });
    }
    const testMode = String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test');
    return res.status(200).json({
      ok: true,
      summary: summarizeOwnerTips(tips),
      tips: tips.map(t => ({
        ...t,
        stripeUrl: t.paymentIntentId && t.platformCharge
          ? `https://dashboard.stripe.com/${testMode ? 'test/' : ''}payments/${t.paymentIntentId}`
          : null,
      })),
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { tipId, amountCents = null } = req.body || {};
  if (!tipId || typeof tipId !== 'string') return res.status(400).json({ error: 'Choose a tip to refund.' });
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ error: 'Stripe is not configured, so nothing was refunded.' });

  const { data: tip, error } = await sb.from('booking_tips')
    .select('id, booking_id, easer_id, amount_cents, stripe_fee_cents, easer_net_cents, stripe_account_id, stripe_payment_intent_id, status, refunded_cents, customer_email, created_at')
    .eq('id', tipId)
    .maybeSingle();
  if (error) return res.status(503).json({ error: 'The tip could not be read, so nothing was refunded. Try again.' });
  if (!tip) return res.status(404).json({ error: 'That tip was not found.' });

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let result;
  try {
    result = await refundTip({ sb, stripe, tip, amountCents: amountCents == null ? null : Number(amountCents) });
  } catch (err) {
    if (['LEGACY_DIRECT_CHARGE', 'TIP_NOT_PAID', 'TIP_REFUND_AMOUNT'].includes(err?.code)) {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    console.error('[owner-tips] refund failed:', err?.message || err);
    if (err?.code === 'STRIPE_REFUND_REFUSED') {
      return res.status(502).json({ error: `Stripe did not refund the tip: ${String(err.message).replace(/\.+$/, '')}. Nothing changed here.`, code: err.code });
    }
    // No answer from Stripe: the refund may or may not exist. A retry uses the
    // same idempotency key, so it can never refund twice.
    return res.status(502).json({
      error: 'Stripe did not answer, so whether the tip was refunded is not known. Refresh the Tips list in a minute before trying again; a retry never refunds twice.',
      code: err?.code || 'STRIPE_REFUND_UNKNOWN',
    });
  }

  await logActivity(sb, {
    bookingId: tip.booking_id, eventType: 'tip_refund_requested', actorType: 'owner', actorName: 'Owner',
    description: `Owner refunded ${money(result.refund?.amount || 0)} of the ${money(tip.amount_cents)} tip`,
    metadata: { tipId: tip.id, refundId: result.refund?.id || null },
  }).catch(() => {});

  if (result.syncError) {
    // The money went back to the customer; only our record is behind.
    return res.status(200).json({
      ok: true,
      syncPending: true,
      refundedCents: result.refundedCents,
      message: 'Refunded in Stripe. The tip record has not updated yet; the Stripe webhook and the daily Stripe check will record it and take back each Easer\'s share.',
    });
  }
  const waiting = result.reversal?.waiting || [];
  return res.status(200).json({
    ok: true,
    refundedCents: result.refundedCents,
    message: waiting.length
      ? `Refunded. ${waiting.length === 1 ? 'One Easer share' : `${waiting.length} Easer shares`} could not be taken back yet; the daily Stripe check retries.`
      : 'Refunded. Each Easer\'s share was taken back in proportion.',
  });
}

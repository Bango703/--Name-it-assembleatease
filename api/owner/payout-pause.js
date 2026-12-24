import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { easerPayoutDueCents } from '../_source-of-truth.js';
import {
  setPayoutPause,
  PAYOUT_PAUSE_CATEGORIES,
  PAYOUT_PAUSE_OUTCOMES,
  PAYOUT_PAUSE_REASON_MIN,
  PAYOUT_PAUSE_REASON_MAX,
  easerPauseMessage,
} from '../_payout-pause.js';
import { notifyEaserOfPayoutPause } from '../_payout-pause-notice.js';
import { deriveManualPayoutReadiness } from './_finance-ledger.js';
import { loadPayoutRouteHolds } from '../booking/_payout-route-hold.js';
import { loadCurrentCompletionEvidence } from '../booking/_completion-evidence.js';
import { isStripeConnectEnabled } from '../_stripe-connect.js';
import { previewReleaseFunding } from '../_easer-pay-in-stripe.js';

/**
 * GET  /api/owner/payout-pause
 *   The choices the owner's form shows: each hold ground with what the Easer
 *   is shown for it, and each way a pause can end. The form never keeps its
 *   own copy of these.
 * POST /api/owner/payout-pause
 *   { bookingId, action: 'pause', category, reason }  hold this Easer payout
 *   { bookingId, action: 'resume', outcome, note? }   let it go again
 * Owner only. Holds the Easer's money only: the customer's payment, the tax
 * and the platform fee are untouched. The rule lives in api/_payout-pause.js.
 */
export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method === 'GET') {
    return res.status(200).json({
      categories: PAYOUT_PAUSE_CATEGORIES.map(c => ({ key: c.key, label: c.label, easerMessage: easerPauseMessage(c.key) })),
      outcomes: PAYOUT_PAUSE_OUTCOMES.map(o => ({ key: o.key, label: o.label })),
      reasonMin: PAYOUT_PAUSE_REASON_MIN,
      reasonMax: PAYOUT_PAUSE_REASON_MAX,
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const bookingId = String(req.body?.bookingId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  if (!['pause', 'resume'].includes(action)) return res.status(400).json({ error: 'action must be pause or resume' });

  const sb = getSupabase();
  const result = await setPayoutPause(sb, {
    bookingId,
    pause: action === 'pause',
    category: req.body?.category,
    reason: req.body?.reason,
    outcome: req.body?.outcome,
    note: req.body?.note,
    actor: 'owner',
    // Anything else that still holds the money once the pause is lifted, so
    // "resumed" never reads as "on its way" when it is not.
    otherHoldsFor: async (booking) => {
      const readiness = deriveManualPayoutReadiness(booking, {
        owed: easerPayoutDueCents(booking),
        hasCurrentCompletionEvidence: await hasCurrentCompletionEvidence(sb, booking),
        routeHolds: (await loadPayoutRouteHolds(sb, [booking])).get(booking.id) || [],
      });
      return readiness.holdCodes.flatMap((code, i) => (
        ['stripe_connect_path', 'owner_payout_paused'].includes(code) ? [] : [readiness.holdReasons[i]]
      ));
    },
    notifyEaser: (booking, details) => notifyEaserOfPayoutPause(sb, booking, details),
    // After a resume: does Stripe have the money to send it now? Read only.
    fundingFor: async (booking) => {
      if (booking.payout_mode_snapshot !== 'stripe_connect' || !isStripeConnectEnabled() || !process.env.STRIPE_SECRET_KEY) return null;
      return previewReleaseFunding(sb, new Stripe(process.env.STRIPE_SECRET_KEY), booking);
    },
  });
  if (!result.ok) return res.status(result.status || 409).json({ error: result.error, code: result.code });
  return res.status(200).json({ success: true, paused: result.paused, easerNotified: result.easerNotified, message: result.message });
}

// The same evidence test the payout paths use (api/booking/payout.js), so the
// resume message names a missing photo instead of promising the money.
async function hasCurrentCompletionEvidence(sb, booking) {
  if (!booking.evidence_requested_at || booking.status !== 'completed') return true;
  const result = await loadCurrentCompletionEvidence(sb, booking, {
    select: 'id, evidence_type, uploaded_by, uploaded_on_behalf_of, created_at',
    allowHistoricalOwnerManual: true,
    requireAllPhotos: true,
    acceptSuppliedOnBehalf: true,
  });
  if (result.error) return false;
  return result.satisfied === true;
}

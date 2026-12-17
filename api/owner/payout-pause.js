import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { easerPayoutDueCents } from '../_source-of-truth.js';
import { setPayoutPause } from '../_payout-pause.js';
import { deriveManualPayoutReadiness } from './_finance-ledger.js';

/**
 * POST /api/owner/payout-pause
 *   { bookingId, action: 'pause', reason }  hold this Easer payout
 *   { bookingId, action: 'resume', note? }  let it go again
 * Owner only. Holds the Easer's money only: the customer's payment, the tax
 * and the platform fee are untouched. The rule lives in api/_payout-pause.js.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const bookingId = String(req.body?.bookingId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  if (!['pause', 'resume'].includes(action)) return res.status(400).json({ error: 'action must be pause or resume' });

  const result = await setPayoutPause(getSupabase(), {
    bookingId,
    pause: action === 'pause',
    reason: req.body?.reason,
    note: req.body?.note,
    actor: 'owner',
    // Anything else that still holds the money once the pause is lifted, so
    // "resumed" never reads as "on its way" when it is not.
    otherHoldsFor: (booking) => {
      const readiness = deriveManualPayoutReadiness(booking, {
        owed: easerPayoutDueCents(booking),
        hasCurrentCompletionEvidence: true,
      });
      return readiness.holdCodes.flatMap((code, i) => (
        ['stripe_connect_path', 'owner_payout_paused'].includes(code) ? [] : [readiness.holdReasons[i]]
      ));
    },
  });
  if (!result.ok) return res.status(result.status || 409).json({ error: result.error, code: result.code });
  return res.status(200).json({ success: true, paused: result.paused, message: result.message });
}

import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { instantPayoutsSwitchedOn, loadInstantPayoutStatus, resumeInstantPayouts } from '../_instant-payout.js';

/**
 * Instant payout, the owner's side (api/_instant-payout.js owns every rule).
 *
 * GET  /api/owner/instant-payouts
 *   { switchedOn, pauses: [{ scope, kind, since, until, message }] }: the
 *   refusals still keeping the offer from Easers, in the owner's words.
 * POST /api/owner/instant-payouts { action: 'resume' }
 *   Turn back on: after Stripe has activated the platform's Instant Payouts
 *   limit (or turned them on for an account). Every pause is lifted; if
 *   Stripe refuses again, the offer is withdrawn again and Live Ops says so.
 * Owner only.
 */
export function createOwnerInstantPayoutsHandler({ verify = verifyOwner, getSb = getSupabase, env = process.env, clock = () => new Date() } = {}) {
  return async function handler(req, res) {
    if (!verify(req)) return res.status(401).json({ error: 'Unauthorized' });
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
    res.setHeader?.('Cache-Control', 'private, no-store');
    const sb = getSb();

    if (req.method === 'GET') {
      try {
        return res.status(200).json(await loadInstantPayoutStatus(sb, { env, now: clock() }));
      } catch (err) {
        console.error('[owner/instant-payouts] status read failed:', err?.message || err);
        return res.status(503).json({ error: 'Instant payout status could not be read. Try again.' });
      }
    }

    const action = String(req.body?.action || '').trim();
    if (action !== 'resume') return res.status(400).json({ error: 'action must be resume' });

    const result = await resumeInstantPayouts(sb, { scopes: ['all'], by: 'owner', now: clock() });
    if (!result.ok) return res.status(503).json({ success: false, error: 'Instant payout could not be turned back on. Nothing changed. Try again.' });

    await logActivity(sb, {
      eventType: 'instant_payouts_resumed',
      actorType: 'owner',
      actorName: 'Owner',
      description: 'Instant payout turned back on for every Easer',
    });

    return res.status(200).json({
      success: true,
      message: instantPayoutsSwitchedOn(env)
        ? 'Instant payout is back on for every Easer. If Stripe refuses again, it turns off and Live Ops tells you.'
        : 'Instant payout stays off: INSTANT_PAYOUTS_ENABLED is set to false in Vercel. Remove it to offer instant payout again.',
    });
  };
}

export default createOwnerInstantPayoutsHandler();

import { getSupabase } from '../_supabase.js';
import { checkLimit, clientIp, sendRateLimited, RATE_LIMITS } from '../_ratelimit.js';
import { lookupBalance } from '../_gift-cards.js';

/**
 * POST /api/gift-cards/balance  { code }
 * What is left on a card. Shows no names or email addresses.
 */
export function createGiftCardBalanceHandler({ getSb = getSupabase, limit = (key, type) => checkLimit(type, key), lookup = lookupBalance } = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const key = `balance:${clientIp(req)}`;
    const checked = await limit(key, 'gift_card');
    if (checked === false || checked?.ok === false) {
      return sendRateLimited(req, res, { retryAfterSeconds: checked?.retryAfterSeconds || RATE_LIMITS.gift_card.seconds, type: 'gift_card', key, route: '/api/gift-cards/balance' });
    }
    try {
      const result = await lookup(getSb(), req.body?.code);
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      return res.status(200).json({ ok: true, card: result.card });
    } catch (error) {
      console.error('[gift-cards] balance failed:', error?.message || error);
      return res.status(503).json({ error: 'Balances are unavailable right now. Try again in a moment.' });
    }
  };
}

export default createGiftCardBalanceHandler();

import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { authenticateBearerUser, respondWithEaserAccessError } from '../_easer-access.js';
import { logActivity } from '../booking/_activity.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import {
  EASER_INSTANT_WORDS,
  INSTANT_PAYOUT_CODE,
  clearPausesAfterSuccess,
  findInstantPayout,
  handleInstantPayoutRefusal,
  instantPayoutGate,
  instantQuoteVerdict,
  readInstantBalance,
  settleInstantPayoutError,
} from '../_instant-payout.js';

/**
 * POST /api/assembler/instant-payout: the Easer moves their own earnings to
 * their bank in about thirty minutes instead of waiting for the standard
 * schedule.
 *
 *   { action: 'quote', rendersZeroFee? }   what can be sent now, priced by
 *                         Stripe (a fee-free offer only to apps that send
 *                         rendersZeroFee: true; see instantQuoteVerdict)
 *   { action: 'payout', acknowledgedFeeCents, acknowledgedNetCents? }
 *
 * WHOSE MONEY, WHOSE CHOICE
 * This pays out the EASER'S OWN Stripe balance to the EASER'S OWN bank. The
 * platform is not fronting anything and cannot initiate it: only the Easer can,
 * for themselves.
 *
 * EVERY RULE IS IN api/_instant-payout.js
 * What is offered, the fee (Stripe's own number, never ours), the words for a
 * refusal, and the pause that stops offering what Stripe would refuse. This
 * file only reads Stripe, asks the module, and moves the money.
 */

// What Stripe says this account can take instantly now, read live: what is
// genuinely withdrawable, and what the Easer would receive, are Stripe's
// facts; a stale mirror here would offer a pro money that is not there.
async function readStripeInstant(stripe, accountId) {
  // stripeAccount is an OPTIONS argument, not a parameter: in the params
  // position Stripe rejects the call with "Received unknown parameter".
  // net_available is what Stripe says each instant destination would
  // receive after any fee the platform set; Stripe returns it only when
  // expanded, and only for connected accounts.
  const balance = await stripe.balance.retrieve(
    { expand: ['instant_available.net_available'] },
    { stripeAccount: accountId },
  );
  const externals = await stripe.accounts.listExternalAccounts(accountId, { limit: 10 });
  return readInstantBalance(balance, externals.data || []);
}

// The quote fields an app reads. Nothing else from the verdict leaves the server.
function quoteBody(verdict, reading) {
  return {
    ok: true,
    action: 'quote',
    instantAvailable: verdict.instantAvailable,
    eligible: verdict.eligible,
    grossCents: verdict.grossCents,
    feeCents: verdict.feeCents,
    netCents: verdict.netCents,
    feePct: verdict.feePct,
    code: verdict.code,
    reason: verdict.reason,
    showReason: verdict.showReason,
    // What they get for free if they wait instead. Never sell speed without
    // showing the free alternative beside it.
    standard: { feeCents: 0, netCents: reading.availableCents, note: 'Free on the standard schedule' },
  };
}

/**
 * The handler, with its outside world passed in so the regression tests run the
 * real endpoint against a stand-in Stripe and database.
 */
export function createInstantPayoutHandler({
  authenticate = authenticateBearerUser,
  makeStripe = key => new Stripe(key),
  getSb = getSupabase,
  env = process.env,
  clock = () => new Date(),
  sendOwnerEmail,
} = {}) {
  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const authenticated = await authenticate(req);
    if (!authenticated.ok) return respondWithEaserAccessError(res, authenticated);
    const { user } = authenticated;

    if (!env.STRIPE_SECRET_KEY) {
      return res.status(503).json({ error: 'Payouts are temporarily unavailable. Your earnings are safe. Try again shortly.' });
    }
    const stripe = makeStripe(env.STRIPE_SECRET_KEY);
    const sb = getSb();
    const action = String(req.body?.action || 'quote');
    if (!['quote', 'payout'].includes(action)) return res.status(400).json({ error: `Unknown action: ${action}` });

    const { data: profile, error: profileErr } = await sb
      .from('profiles')
      .select('id, full_name, stripe_connect_account_id, stripe_connect_payouts_enabled')
      .eq('id', user.id)
      .maybeSingle();
    if (profileErr || !profile) return res.status(404).json({ error: 'Profile not found' });

    const accountId = profile.stripe_connect_account_id;
    if (!accountId || profile.stripe_connect_payouts_enabled !== true) {
      return res.status(409).json({
        error: 'Finish your payout setup before using instant payout.',
        code: 'CONNECT_NOT_READY',
      });
    }

    // The balance is read from Stripe, never from our own tables.
    let reading;
    try {
      reading = await readStripeInstant(stripe, accountId);
    } catch (err) {
      console.error('[instant-payout] balance read failed:', err?.code || '', err?.message || err);
      return res.status(502).json({ error: 'Your balance could not be checked just now. Your earnings are safe. Try again shortly.' });
    }

    const now = clock();
    const gate = await instantPayoutGate(sb, { easerId: user.id, reading, now, env });

    if (action === 'quote') {
      // Apps that show a zero fee as no fee line say so; older iPhone builds do not.
      const verdict = instantQuoteVerdict(reading, gate, { rendersZeroFee: req.body?.rendersZeroFee === true });
      return res.status(200).json(quoteBody(verdict, reading));
    }
    const verdict = instantQuoteVerdict(reading, gate);

    // A payout is sent only when the quote would offer one. An app holding an
    // old screen gets the same plain reason the quote would have shown.
    if (!verdict.instantAvailable || !verdict.eligible) {
      return res.status(409).json({
        error: verdict.reason || EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.UNAVAILABLE],
        code: verdict.code || INSTANT_PAYOUT_CODE.UNAVAILABLE,
        instantAvailable: false,
      });
    }

    // The Easer confirms the fee they were shown and, from apps that send it,
    // the amount they receive. Both are re-derived from Stripe here, so a posted
    // number can never change what is charged or sent (Rule 4).
    const acknowledgedFee = Math.round(Number(req.body?.acknowledgedFeeCents));
    const postedNet = req.body?.acknowledgedNetCents;
    const acknowledgedNet = postedNet == null ? null : Math.round(Number(postedNet));
    if (!Number.isFinite(acknowledgedFee) || acknowledgedFee !== verdict.feeCents
      || (acknowledgedNet !== null && acknowledgedNet !== verdict.netCents)) {
      return res.status(409).json({
        error: EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.QUOTE_STALE],
        code: INSTANT_PAYOUT_CODE.QUOTE_STALE,
        grossCents: verdict.grossCents,
        feeCents: verdict.feeCents,
        netCents: verdict.netCents,
      });
    }

    let payout;
    try {
      payout = await stripe.payouts.create({
        // Stripe's rule: the net amount, to the destination it was priced for.
        amount: verdict.payoutCents,
        currency: 'usd',
        method: 'instant',
        destination: verdict.destination,
        metadata: { easerId: user.id, initiatedBy: 'easer_self_service' },
      }, {
        stripeAccount: accountId,
        // One payout per easer per amount per minute. A double-tap on a slow
        // phone must not withdraw twice.
        idempotencyKey: `instant-${user.id}-${verdict.destination}-${verdict.payoutCents}-${Math.floor(now.getTime() / 60000)}`,
      });
    } catch (err) {
      // Before anyone is told anything, Stripe is asked again: a refused
      // amount is "changed" only if the balance really changed, and a payout
      // Stripe never answered for may exist (the SDK retried under our
      // idempotency key, and the first attempt may have gone through).
      const settled = await settleInstantPayoutError(err, {
        sent: { amountCents: verdict.payoutCents, feeCents: verdict.feeCents, destination: verdict.destination },
        recheck: () => readStripeInstant(stripe, accountId),
        findSent: () => findInstantPayout(stripe, {
          accountId, easerId: user.id, amountCents: verdict.payoutCents, destination: verdict.destination, since: now,
        }),
      });
      if (settled.payout) {
        console.error('[instant-payout] Stripe did not answer, but the payout exists:', settled.payout.id);
        payout = settled.payout;
      } else {
        // Never Stripe's words to the Easer: the module logs them, remembers the
        // refusal, audits it and tells the owner when it is the platform's to fix.
        const refused = await handleInstantPayoutRefusal(sb, {
          refusal: settled.refusal,
          easerId: user.id,
          easerName: profile.full_name,
          accountId,
          destination: verdict.destination,
          amountCents: verdict.payoutCents,
          // Stamped when Stripe answered, so a Turn back on pressed while this
          // request was in flight cannot erase the refusal it never saw.
          now: clock(),
        }, sendOwnerEmail ? { send: sendOwnerEmail } : {});
        return res.status(refused.status).json(refused.body);
      }
    }

    await writeFinancialAudit(sb, {
      eventType: 'easer_instant_payout',
      idempotencyKey: payout.id,
      metadata: {
        payoutId: payout.id,
        easerId: user.id,
        accountId,
        destination: verdict.destination,
        grossCents: verdict.grossCents,
        feeCents: verdict.feeCents,
        netCents: verdict.netCents,
        arrivalDate: payout.arrival_date || null,
      },
    }).catch(err => console.error('[instant-payout] audit write failed:', err?.message || err));

    await logActivity(sb, {
      eventType: 'easer_instant_payout',
      actorType: 'easer',
      actorId: user.id,
      actorName: profile.full_name || 'Easer',
      description: `Instant payout of $${(verdict.netCents / 100).toFixed(2)} requested (fee $${(verdict.feeCents / 100).toFixed(2)})`,
      metadata: { payoutId: payout.id, grossCents: verdict.grossCents, feeCents: verdict.feeCents },
    }).catch(() => {});

    // A payout Stripe accepted proves instant payouts work again.
    await clearPausesAfterSuccess(sb, { easerId: user.id, now: clock() });

    return res.status(200).json({
      ok: true,
      action: 'payout',
      payoutId: payout.id,
      grossCents: verdict.grossCents,
      feeCents: verdict.feeCents,
      netCents: verdict.netCents,
      feePct: verdict.feePct,
      status: payout.status,
      // Stripe's own estimate. Never promise a time the provider did not give.
      arrivalDate: payout.arrival_date || null,
      message: `$${(verdict.netCents / 100).toFixed(2)} is on its way to your bank. It usually arrives within 30 minutes.`,
    });
  };
}

export default createInstantPayoutHandler();

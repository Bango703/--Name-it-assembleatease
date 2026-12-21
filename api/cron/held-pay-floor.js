import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { isStripeConnectEnabled } from '../_stripe-connect.js';
import { logCron } from './_cron-logger.js';
import {
  applyHeldPayFloor,
  planAndCreateTopups,
  syncTopups,
} from '../_easer-pay-in-stripe.js';

/**
 * GET /api/cron/held-pay-floor: hourly at :30, between release-payouts runs.
 *
 * Keeps owed Easer pay in Stripe (api/_easer-pay-in-stripe.js owns the rules):
 *   1. syncTopups          mirror every open top-up from Stripe;
 *   2. planAndCreateTopups pull a waiting payout's shortfall back from the bank
 *                          (only when EASER_PAY_AUTO_TOPUP_ENABLED=true, and
 *                          only from the bank the owner allowed Stripe to pull
 *                          from: Allow bank pulls. This run reads that OK once
 *                          and never creates it);
 *   3. applyHeldPayFloor   set the platform's minimum balance to the owed pay
 *                          (writes to Stripe only when HELD_PAY_FLOOR_ENABLED=true,
 *                          except the one-time restore of a floor it wrote).
 *
 * A dead run leaves the floor at its last value, so money is held, not lost.
 */
export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const t = Date.now();
  if (!isStripeConnectEnabled() || !process.env.STRIPE_SECRET_KEY) {
    await logCron('held-pay-floor', { status: 'ok', records: 0, errorText: 'connect off', duration: Date.now() - t });
    return res.status(200).json({ ok: true, message: 'connect off' });
  }

  try {
    const sb = getSupabase();
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const result = await runHeldPayFloor({ sb, stripe });
    await logCron('held-pay-floor', {
      status: result.status,
      records: result.records,
      errorText: result.summary,
      duration: Date.now() - t,
    });
    return res.status(200).json(result);
  } catch (err) {
    await logCron('held-pay-floor', { status: 'error', error: err?.message || String(err), duration: Date.now() - t });
    return res.status(500).json({ error: 'Held-pay floor run failed' });
  }
}

/** The three steps, in order. Exported for tests and the test-mode proof. */
export async function runHeldPayFloor({ sb, stripe, now } = {}) {
  const sync = await syncTopups(sb, stripe, { now });
  const topups = await planAndCreateTopups(sb, stripe, { now });
  const floor = await applyHeldPayFloor(sb, stripe, { now });

  const problems = [];
  if (!sync.ok) problems.push(`top-up sync: ${sync.error}`);
  if (sync.reversed?.length) problems.push(`top-up reversed: ${sync.reversed.map(r => r.ref).join(', ')}`);
  if (sync.unchecked?.length) problems.push(`top-up request not resent, Stripe top-ups could not be read (${sync.unchecked[0].error || 'no reason'}): ${sync.unchecked.map(r => r.ref).join(', ')}`);
  // Money states the owner must see in the log: a resend Stripe refused, a
  // top-up that failed, and a request Stripe has not answered (whether money
  // moved is not known yet; the same key goes again).
  const syncRefused = (sync.updated || []).filter(r => r.status === 'refused');
  if (syncRefused.length) problems.push(`top-up resend refused: ${syncRefused.map(r => `${r.ref} (${r.error || 'no reason'})`).join(', ')}`);
  const syncFailed = (sync.updated || []).filter(r => r.status === 'failed');
  if (syncFailed.length) problems.push(`top-up failed: ${syncFailed.map(r => `${r.ref} (${r.error || 'no reason'})`).join(', ')}`);
  const unanswered = [
    ...(sync.updated || []).filter(r => r.resent && r.status === 'requested'),
    ...(topups.skipped || []).filter(r => r.why === 'stripe_no_answer'),
  ];
  if (unanswered.length) problems.push(`top-up request not answered by Stripe, so whether money moved is not known yet (the next run sends the same key again or reads Stripe's list): ${unanswered.map(r => r.ref).join(', ')}`);
  if (!topups.ok) problems.push(`top-ups: ${topups.error}`);
  if (topups.refused?.length) problems.push(`top-up refused: ${topups.refused.map(r => `${r.ref} (${r.error})`).join(', ')}`);
  if (topups.needsOk?.length) problems.push(`top-up needs owner OK: ${topups.needsOk.map(r => r.ref).join(', ')}`);
  const heldForFloor = (topups.skipped || []).filter(r => r.why === 'floor_not_active');
  if (heldForFloor.length) problems.push(`top-up not made, minimum balance not on: ${heldForFloor.map(r => r.ref).join(', ')}`);
  const unreadable = (topups.skipped || []).filter(r => r.why === 'stripe_unreadable');
  if (unreadable.length) problems.push(`top-up not made, Stripe top-ups could not be read (${unreadable[0].error || 'no reason'}): ${unreadable.map(r => r.ref).join(', ')}`);
  const balanceUnread = (topups.skipped || []).filter(r => r.why === 'balance_unreadable');
  if (balanceUnread.length) problems.push(`top-up not made, Stripe's balance could not be read (${balanceUnread[0].error || 'no reason'}): ${balanceUnread.map(r => r.ref).join(', ')}`);
  if (topups.adopted?.length) problems.push(`top-up found in Stripe and recorded: ${topups.adopted.map(r => `${r.ref} (${r.topupId})`).join(', ')}`);
  const bankBlocked = (topups.skipped || []).filter(r => r.why === 'bank_pulls_needed');
  if (bankBlocked.length) {
    const state = topups.bankPulls?.state;
    const why = [state, topups.bankPulls?.reason].filter(Boolean).join(', ') || 'not allowed';
    // What Stripe is waiting on, as the owner's screens say it.
    const until = state === 'confirming' ? 'until Stripe finishes confirming the owner\'s OK'
      : state === 'requires_action' ? 'until the owner presses Enter deposits'
        : 'until the owner presses Allow bank pulls';
    problems.push(`top-up not made, Stripe may not pull from the bank ${until} (${why}): ${bankBlocked.map(r => r.ref).join(', ')}`);
  }
  const bankUnchecked = (topups.skipped || []).filter(r => r.why === 'bank_pulls_unchecked');
  if (bankUnchecked.length) problems.push(`top-up not made, whether Stripe may pull from the bank could not be read (${bankUnchecked[0].error || 'no reason'}): ${bankUnchecked.map(r => r.ref).join(', ')}`);
  if (topups.bankPulls?.needsMigration) problems.push('migration 146 is not applied: the bank-pull OK is read from Stripe each run and not stored');
  const restBlocked = (topups.skipped || []).filter(r => r.why === 'needs_migration_142');
  if (restBlocked.length) problems.push(`top-up for the rest not made, migration 142 is not applied: ${restBlocked.map(r => r.ref).join(', ')}`);
  if (['refused', 'capped', 'skipped_read_error', 'error'].includes(floor.status)) {
    problems.push(`floor ${floor.status}${floor.error ? `: ${floor.error}` : ''}`);
  }

  return {
    status: problems.length ? 'partial' : 'ok',
    records: (topups.created?.length || 0) + (['applied', 'capped', 'restored'].includes(floor.status) ? 1 : 0),
    summary: problems.length ? problems.join('; ').slice(0, 1000) : null,
    floor: {
      status: floor.status,
      floorCents: floor.floorCents ?? null,
      currentCents: floor.currentCents ?? null,
      owedCents: floor.owedCents ?? null,
      enabled: floor.enabled ?? null,
    },
    topups: {
      enabled: topups.enabled,
      created: topups.created || [],
      needsOk: topups.needsOk || [],
      refused: topups.refused || [],
      adopted: topups.adopted || [],
      bankPulls: topups.bankPulls ? { state: topups.bankPulls.state, reason: topups.bankPulls.reason, needsMigration: topups.bankPulls.needsMigration } : null,
    },
    synced: sync.updated || [],
  };
}

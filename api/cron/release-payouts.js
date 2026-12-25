import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { buildPayoutEmail, expectedPayoutArrival } from '../booking/payout.js';
import { instantPayoutMayBeMentioned } from '../_instant-payout.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import { isStripeConnectEnabled, getAssemblerConnectAccount } from '../_stripe-connect.js';
import { logCron } from './_cron-logger.js';
import { PAYOUT_HOLD_HOURS, easerPayoutDueCents } from '../_source-of-truth.js';
import { loadPayoutRouteHolds } from '../booking/_payout-route-hold.js';
import { loadCrew } from '../booking/_crew.js';
import {
  CREW_TRANSFER_STATUS,
  LEAD_ROW_REVIEW_TEXT,
  MIGRATION_151_REQUIRED,
  chargeSourcesFor,
  crewPayoutCeiling,
  crewPayoutRouteReady,
  crewProPayouts,
  listBookingTransfers,
  perProRouteApplies,
  planCrewTransfers,
  proAlreadySettled,
  resolveCrewCharges,
  shortfallText,
} from '../booking/_crew-payout-route.js';
import {
  releaseBookingFinancialOperation,
  reserveBookingFinancialOperation,
} from '../booking/_financial-operation.js';
import { evidenceHoldActive } from '../booking/_completion-evidence.js';
import { payoutJobDay } from '../booking/_appt-date.js';
import { isPayoutPaused } from '../_payout-pause.js';
import {
  CONNECT_NOT_READY_TEXT,
  connectPaymentReleasable,
  inReleaseOrder,
  isDefinitiveStripeRefusal,
  money,
  ownerDayKey,
  payoutOperationLocked,
  readPlatformBalance,
  resolveChargeSettlement,
} from '../_easer-pay-in-stripe.js';

/**
 * GET /api/cron/release-payouts  — hourly.
 *
 * Releases held Easer payouts via Stripe Connect once the hold window has passed.
 * The hold (PAYOUT_HOLD_HOURS after completion) gives a dispute and
 * work-verification window before money leaves.
 *
 * Eligible booking: completed, payment captured (not refunded), payout still pending,
 * assembler_due > 0, completed_at older than the hold.
 *
 * Funding (migration 141, api/_easer-pay-in-stripe.js). A transfer that names
 * its charge (source_transaction) succeeds while that charge is still pending.
 * Once the charge has settled, the transfer draws on the platform's AVAILABLE
 * balance, and if Stripe's daily payout already sent that money to the bank it
 * is refused with balance_insufficient. So:
 *   - a settled charge with too little available is not sent to Stripe at all;
 *     the booking is marked waiting for funds, its lock is released, and the
 *     next run tries again;
 *   - a transfer Stripe refused (a 4xx) releases its lock and moves to a new
 *     idempotency key, after checking Stripe for a transfer that already exists;
 *   - an ambiguous failure (no answer, 5xx, 409, 429, our own write after the
 *     transfer) keeps the lock and the key, and a lock older than 24 hours is
 *     handed to the owner as a reconciliation hold.
 */
// Hold window before a payout is released. Defaults to 24h; override with the
// PAYOUT_HOLD_HOURS env var (e.g. set to 0 in test to release immediately).
// Imported, not redeclared: this number and the one an Easer is told must
// never be two separate values.


const CONNECT_PAYOUT_RECHECK_FIELDS = [
  'id', 'status', 'assembler_id', 'assembler_due',
  'cancellation_easer_due_cents', 'cancellation_easer_payout_status', 'easer_bonus_cents', 'easer_reimbursement_cents',
  'payment_status', 'payout_status', 'payout_mode_snapshot',
  'stripe_dispute_id', 'stripe_dispute_status',
  'payout_review_status', 'payout_reviewed_at', 'payout_reviewed_by', 'payout_review_notes',
  'paid_out_at', 'stripe_transfer_id', 'evidence_requested_at', 'job_started_at',
  'damage_review_status', 'damage_claim_opened_at', 'damage_reviewed_at',
  'damage_reviewed_by', 'damage_review_notes', 'financial_operation_key',
  'financial_operation_type', 'financial_operation_started_at',
  'payout_paused_at',
].join(', ');

const ACTIVE_FINANCIAL_LOCK_MINUTES = 15;
// An ambiguous transfer failure keeps its lock so the next run can resume it
// under the same key. A lock this old is handed to the owner instead.
const AMBIGUOUS_LOCK_HOLD_HOURS = 24;
const CONNECT_NOT_READY_ERROR = CONNECT_NOT_READY_TEXT;

// The release query, before migration 141.
const PENDING_PAYOUT_SELECT = 'id, ref, service, date, return_visit_date, return_visit_completed_at, status, assembler_id, assembler_name, assembler_due, cancellation_easer_due_cents, cancellation_easer_payout_status, easer_bonus_cents, easer_reimbursement_cents, completed_at, cancelled_at, payment_status, payout_status, payout_amount, payout_mode_snapshot, payout_review_status, payout_reviewed_at, payout_reviewed_by, payout_review_notes, stripe_dispute_id, stripe_dispute_status, paid_out_at, total_price, tax_amount, service_call_fee, amount_charged, refund_amount, is_deposit, deposit_amount, cancellation_fee, stripe_customer_id, stripe_payment_intent_id, stripe_deposit_intent_id, stripe_balance_payment_intent_id, stripe_balance_amount_captured, stripe_transfer_id, assemblecash_redeemed_cents, gift_card_applied_cents, reschedule_count, rescheduled_at, easer_fee_snapshot_easer_id, easer_fee_pct_snapshot, easer_estimated_due_snapshot, evidence_requested_at, job_started_at, damage_review_status, damage_claim_opened_at, damage_reviewed_at, damage_reviewed_by, damage_review_notes, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, payout_paused_at';
// Migration 141 columns. Missing columns never stop a payout: see the fallback.
const FUNDING_SELECT = 'stripe_source_charge_id, stripe_funds_available_at, connect_transfer_waiting_since, connect_transfer_last_error, connect_transfer_last_attempt_at, connect_transfer_revision';
const FUNDING_PATCH_COLUMNS = ['connect_transfer_waiting_since', 'connect_transfer_last_error'];

function isMissingColumnError(error) {
  const code = String(error?.code || '');
  return code === '42703' || code === 'PGRST204'
    || /column .* does not exist|could not find the .* column/i.test(String(error?.message || ''));
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const t = Date.now();
  if (!isStripeConnectEnabled() || !process.env.STRIPE_SECRET_KEY) {
    await logCron('release-payouts', { status: 'ok', records: 0, duration: Date.now() - t });
    return res.status(200).json({ released: 0, message: 'Connect disabled — payouts handled manually' });
  }

  const sb = getSupabase();
  const cutoff = new Date(Date.now() - PAYOUT_HOLD_HOURS * 3600000).toISOString();

  // The one release order (inReleaseOrder): the planner's FIFO and every
  // "paid at the start of the next hour" read it too.
  const selectPayouts = (columns, payoutStatus, limit) => inReleaseOrder(sb
    .from('bookings')
    .select(columns)
    .in('status', ['completed', 'cancelled'])
    .eq('payout_status', payoutStatus)
    .eq('payout_mode_snapshot', 'stripe_connect')
    .is('financial_reconciliation_required_at', null)
    // An owner pause (api/_payout-pause.js) holds this Easer's money only.
    .is('payout_paused_at', null))
    .limit(limit);
  // 'partial' is a crew job part-way through being paid one pro at a time;
  // only the per-pro route below ever takes one. Read on its own, so crew
  // jobs that wait never push a one-pro payout out of the first read.
  const selectPendingPayouts = async columns => {
    const pending = await selectPayouts(columns, 'pending', 100);
    if (pending.error) return pending;
    const partial = await selectPayouts(columns, 'partial', 25);
    if (partial.error) return partial;
    return { data: [...(pending.data || []), ...(partial.data || [])], error: null };
  };

  // Payouts must never stop because migration 141 is missing. Without it the
  // run uses the old select, writes no funding columns, and keeps revision 0.
  let fundingFeatures = true;
  let { data: pendingRows, error } = await selectPendingPayouts(`${PENDING_PAYOUT_SELECT}, ${FUNDING_SELECT}`);
  if (error && isMissingColumnError(error)) {
    console.warn('[release-payouts] migration 141 not applied; releasing without the funding columns:', error.message || error.code);
    fundingFeatures = false;
    ({ data: pendingRows, error } = await selectPendingPayouts(PENDING_PAYOUT_SELECT));
  }

  if (error) {
    console.error('release-payouts query error:', error);
    await logCron('release-payouts', { status: 'error', error: error.message, duration: Date.now() - t });
    return res.status(500).json({ error: 'Query failed' });
  }

  const eligible = (pendingRows || []).filter((booking) => {
    const cancellation = booking.status === 'cancelled';
    const dueCents = easerPayoutDueCents(booking);
    const eventAt = cancellation ? booking.cancelled_at : booking.completed_at;
    // The payment rule has one owner: api/_easer-pay-in-stripe.js.
    const paymentReady = connectPaymentReleasable(booking);
    return dueCents > 0
      && paymentReady
      && !isPayoutPaused(booking)
      && !(booking.stripe_dispute_id && !['won', 'warning_closed', 'prevented'].includes(String(booking.stripe_dispute_status || '').toLowerCase()))
      && booking.damage_review_status !== 'review_required'
      && eventAt
      && eventAt < cutoff;
  });

  // A job with a helper, or pay larger than the charge it would be drawn on,
  // cannot go out as one transfer to the lead (api/booking/_payout-route-hold.js).
  // Held before any reservation, so nothing is locked or sent; the owner sees
  // the reason on the payout.
  //
  // Once migration 151 is recorded, a job with a helper, or a one-pro job whose
  // pay is larger than its own charge, is paid one pro at a time instead
  // (releaseCrewConnectPayout). Before it, or when 151 cannot be read, those
  // holds stand and the run says why (MIGRATION_151_REQUIRED). A one-pro job
  // whose pay fits its own charge is never touched by either.
  const routeHolds = await loadPayoutRouteHolds(sb, eligible);
  const routeReady = routeHolds.size ? await crewPayoutRouteReady(sb) : null;
  const perPro = eligible.filter(b => routeHolds.has(b.id) && routeReady === true && perProRouteApplies(routeHolds.get(b.id)));
  const heldRows = eligible.filter(b => routeHolds.has(b.id) && !perPro.includes(b));
  const held = heldRows.map(b => `${b.ref} (${routeHolds.get(b.id).map(h => h.reason).join('; ')})`);
  const routeRefused = routeReady === true ? [] : heldRows.filter(b => perProRouteApplies(routeHolds.get(b.id))).map(b => b.ref);
  // A 'partial' job without a route hold is not the one-payee path's to send.
  const due = eligible.filter(b => !routeHolds.has(b.id) && b.payout_status === 'pending').slice(0, 25);

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  // Read once per run. Unreadable means the funds pre-check is skipped and the
  // transfer is attempted as before.
  let runBalance = null;
  try {
    runBalance = await readPlatformBalance(stripe);
  } catch (balanceErr) {
    console.error('[release-payouts] platform balance unreadable; skipping the funds pre-check:', balanceErr?.message || balanceErr);
    runBalance = null;
  }

  const run = { runBalance, fundingFeatures, released: [], waited: [], waitedUnmarked: [], failed: [], skipped: [], held, routeRefused };
  for (const b of due) {
    try {
      await releaseOneConnectPayout({ sb, stripe, booking: b, run });
    } catch (unexpected) {
      // releaseOneConnectPayout handles its own failures; this only stops one
      // booking's surprise from ending the whole run.
      console.error('[release-payouts] unexpected failure for ' + b.ref + ':', unexpected?.message || unexpected);
      run.failed.push(b.ref);
    }
  }
  // After the one-payee payouts, so a crew job never delays them.
  for (const b of perPro.slice(0, 10)) {
    try {
      await releaseCrewConnectPayout({ sb, stripe, booking: b, run });
    } catch (unexpected) {
      console.error('[release-payouts] unexpected crew failure for ' + b.ref + ':', unexpected?.message || unexpected);
      run.failed.push(b.ref);
    }
  }

  const { released, waited, failed, skipped } = run;
  const { status, note } = releaseRunLog(run);
  await logCron('release-payouts', {
    status,
    records: released.length,
    errorText: note,
    duration: Date.now() - t,
  });
  return res.status(200).json({
    released: released.length, refs: released, waiting: waited, waitingUnmarked: run.waitedUnmarked, failed, skipped, held,
    ...(routeRefused.length ? { routeRefused: { code: MIGRATION_151_REQUIRED.code, reason: MIGRATION_151_REQUIRED.reason, refs: routeRefused } } : {}),
  });
}

/**
 * Pure: what one run tells cron health. A payout waiting for Stripe funds is
 * an expected wait, not a failed run: its waiting mark gives it its own Live
 * Ops line (api/_easer-pay-in-stripe.js buildEaserPayLiveOps: an alert, or
 * Waiting on the bank when money on its way covers it), so cron health would
 * only repeat that fact as an error. Its refs stay in the note. A wait whose
 * mark could not be written (migration 141 missing, or the write failed) is
 * shown nowhere else, so it keeps the run partial, as a failure or an Easer
 * whose Stripe account is not ready does.
 * run: { released[], waited[], waitedUnmarked[], failed[], skipped[] }.
 * Returns { status: 'ok' | 'partial', note } (cron_log's error_text).
 */
export function releaseRunLog(run = {}) {
  const list = key => (Array.isArray(run[key]) ? run[key] : []);
  const waited = list('waited');
  const unmarked = list('waitedUnmarked');
  const failed = list('failed');
  const skipped = list('skipped');
  const held = list('held');
  const shown = waited.filter(ref => !unmarked.includes(ref));
  const note = [
    shown.length ? `waiting for Stripe funds (shown in Live Ops): ${shown.join(', ')}` : '',
    unmarked.length ? `waiting for Stripe funds, not marked for Live Ops: ${unmarked.join(', ')}` : '',
    failed.length ? `failed: ${failed.join(', ')}` : '',
    skipped.length ? `Easer Stripe account not ready: ${skipped.join(', ')}` : '',
    held.length ? `held for the owner: ${held.join(', ')}` : '',
    list('routeRefused').length ? `per-pro transfers need migration 151 (${MIGRATION_151_REQUIRED.code}): ${list('routeRefused').join(', ')}` : '',
  ].filter(Boolean).join('; ') || null;
  return { status: (failed.length || skipped.length || unmarked.length) ? 'partial' : 'ok', note };
}

/**
 * One booking's Connect payout. Exported so the tests can drive it with a fake
 * sb and stripe. run: { runBalance, fundingFeatures, released[], waited[], waitedUnmarked[], failed[], skipped[] }
 * (waitedUnmarked: a wait whose waiting mark could not be written, releaseRunLog).
 * Returns what happened: released | adopted | waiting_funds | refused |
 * connect_not_ready | evidence_hold | locked | stale_lock | held | failed.
 */
export async function releaseOneConnectPayout({ sb, stripe, booking: b, run }) {
  const fundingFeatures = run?.fundingFeatures !== false;
  const cancellationPayout = b.status === 'cancelled';
  // Earnings + owner-funded bonus + approved reimbursement, decided once in
  // _source-of-truth.js. A cancellation payout has neither: there was no job.
  const dueCents = easerPayoutDueCents(b);
  // The one completion-photo rule (api/booking/_completion-evidence.js), also
  // read by the bank top-up planner, so a top-up never funds a held payout.
  if (!cancellationPayout && b.evidence_requested_at) {
    const evidence = await evidenceHoldActive(sb, b);
    if (evidence.held) {
      console.error(`release-payouts evidence hold remains for ${b.ref}:`, evidence.error?.message || evidence.reason);
      return 'evidence_hold';
    }
  }
  // A refused transfer moves to a new key: Stripe answers a reused key with
  // its first answer, so the old key could never succeed.
  const rev = fundingFeatures ? Math.max(0, Math.round(Number(b.connect_transfer_revision) || 0)) : 0;
  const idem = rev === 0 ? `transfer-booking-${b.id}` : `transfer-booking-${b.id}-r${rev}`;
  const operationKey = `payout:connect:${b.id}`;
  const lockState = classifyConnectPayoutLock(b, operationKey);
  if (lockState === 'active_foreign') return 'locked';
  if (lockState === 'stale_foreign') {
    await holdStaleConnectPayoutLock(sb, b, { dueCents, cancellationPayout });
    return 'stale_lock';
  }
  // Our own lock from an earlier run whose transfer got no answer: Stripe may
  // already hold that transfer under this key.
  const resumingAmbiguous = lockState === 'resumable';
  let reservationHeld = false;
  // An early stop (a hold, an account not ready) normally lets go of the lock.
  // A resumed lock may guard a transfer Stripe already made, and letting go
  // would send the booking back at revision 0 with no adoption check, so a
  // retry after Stripe forgets the key would pay twice. Ask Stripe first: no
  // transfer means letting go is safe; a transfer keeps the lock and asks the
  // owner to reconcile; no answer keeps the lock for the next run, and after
  // AMBIGUOUS_LOCK_HOLD_HOURS it goes to the owner too.
  const releaseUnlessTransferMade = async () => {
    if (!resumingAmbiguous) {
      await releaseReservedConnectPayout(sb, b, operationKey);
      reservationHeld = false;
      return true;
    }
    let existing = null;
    try {
      existing = await findBookingTransfer(stripe, b, dueCents);
    } catch (lookupErr) {
      console.error('[release-payouts] transfer lookup before release failed for ' + b.ref + ':', lookupErr?.message || lookupErr);
      const startedMs = new Date(b.financial_operation_started_at || '').getTime();
      if (lookupErr?.code === 'existing_transfer_mismatch'
        || (Number.isFinite(startedMs) && Date.now() - startedMs > AMBIGUOUS_LOCK_HOLD_HOURS * 3600000)) {
        await holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout, operationKey, auditError: lookupErr?.message, reason: lookupErr?.code === 'existing_transfer_mismatch' ? lookupErr.message : undefined });
      }
      return false;
    }
    if (!existing) {
      await releaseReservedConnectPayout(sb, b, operationKey);
      reservationHeld = false;
      return true;
    }
    await holdAmbiguousConnectPayout(sb, b, {
      dueCents,
      cancellationPayout,
      operationKey,
      reason: `Stripe already holds transfer ${existing.id} of ${money(existing.amount)} for ${b.ref}, and the payout is now held or the Easer account is not ready. Record or reverse that transfer before paying again.`,
    });
    return false;
  };
  let transferAttempted = false;
  let transferCreated = false;
  let connectState = null;
  let fundsAvailableAt = null;
  try {
    await reserveBookingFinancialOperation(sb, {
      bookingId: b.id,
      operationKey,
      operationType: 'payout_connect',
      expectedStatuses: [b.status],
      expectedAssemblerId: b.assembler_id,
      expectedBooking: b,
    });
    reservationHeld = true;

    // Re-read every durable payout hold only after the row-locking reservation
    // commits. This catches stale cron query rows before any Connect lookup.
    const postReservation = await verifyConnectPayoutReleaseState(sb, b, operationKey, dueCents);
    if (!postReservation.ok) {
      console.error(`release-payouts post-reservation hold for ${b.ref}: ${postReservation.reason}`);
      await releaseUnlessTransferMade();
      return 'held';
    }

    connectState = await getAssemblerConnectAccount(sb, b.assembler_id);
    if (!connectState.ok) {
      const released = await releaseUnlessTransferMade();
      if (released) await recordConnectNotReady(sb, b, { dueCents, cancellationPayout, connectState, fundingFeatures });
      run?.skipped?.push(b.ref);
      return 'connect_not_ready';
    }

    // source_transaction is what stops an Easer waiting on OUR settlement.
    //
    // A plain transfer draws on the platform's AVAILABLE balance, and a card
    // charge sits in PENDING for two days first. Naming the originating charge
    // (latest_charge on the PaymentIntent) lets Stripe accept the transfer
    // while that charge is pending and execute it the moment it clears. Once
    // the charge has SETTLED, the transfer draws on available balance like any
    // other, so a settled charge whose money already left for the bank cannot
    // be transferred until the balance covers it: that is the pre-check below.
    //
    // Resolved before anything is attempted, and cached on the booking
    // (migration 141). A lookup failure falls through to a plain transfer,
    // which delays a payout but never loses it.
    const settlement = await resolveChargeSettlement(sb, stripe, b, { cache: fundingFeatures });
    const sourceCharge = settlement.chargeId;
    // available_on is when the customer's payment actually settles, which is
    // the real base for any date we promise the Easer.
    fundsAvailableAt = settlement.availableAt;

    // A transfer may already exist: from an earlier key whose booking write
    // never landed (revision >= 1), or from this key's own earlier attempt that
    // got no answer (the lock we are resuming). Adopt it rather than pay twice.
    // This runs before the funds pre-check, because that transfer is what made
    // the balance short.
    if (rev >= 1 || resumingAmbiguous) {
      const existing = await findBookingTransfer(stripe, b, dueCents);
      if (existing) {
        await recordConnectTransfer({ sb, stripe, b, run, transfer: existing, adopted: true, connectState, operationKey, idem, dueCents, cancellationPayout, fundsAvailableAt, fundingFeatures });
        reservationHeld = false;
        return 'adopted';
      }
    }

    // Funds pre-check. A settled charge with too little available would be
    // refused (balance_insufficient), so it is not sent to Stripe at all.
    // Never for a resumed ambiguous lock: releasing it would drop the key that
    // Stripe replays, and a run after the key expires would pay again. That
    // retry goes to Stripe with the same key; a real shortfall comes back as a
    // definitive refusal, which checks Stripe, releases and moves the key.
    if (!resumingAmbiguous && settlement.settled === true && run?.runBalance && run.runBalance.availableCents < dueCents) {
      await releaseReservedConnectPayout(sb, b, operationKey);
      reservationHeld = false;
      const marked = await recordWaitingForFunds(sb, b, {
        dueCents,
        availableCents: run.runBalance.availableCents,
        cancellationPayout,
        fundingFeatures,
      });
      run.waited?.push(b.ref);
      if (!marked) run.waitedUnmarked?.push(b.ref);
      return 'waiting_funds';
    }

    await writeFinancialAudit(sb, {
      eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
      bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: idem,
      status: 'processing', metadata: { ref: b.ref, destinationAccount: connectState.accountId, amount: dueCents, cancellationPayout, revision: rev },
    });

    // Keep this check immediately adjacent to the Stripe mutation. Evidence
    // and damage workflows row-lock against this reservation; the final read
    // also catches any out-of-band service-role write that ignored the lock.
    const immediatelyBeforeTransfer = await verifyConnectPayoutReleaseState(sb, b, operationKey, dueCents);
    if (!immediatelyBeforeTransfer.ok) {
      console.error(`release-payouts final payout hold for ${b.ref}: ${immediatelyBeforeTransfer.reason}`);
      await releaseReservedConnectPayout(sb, b, operationKey);
      reservationHeld = false;
      return 'held';
    }

    transferAttempted = true;
    const transfer = await stripe.transfers.create({
      amount: dueCents,
      currency: 'usd',
      destination: connectState.accountId,
      transfer_group: `booking_${b.id}`,
      ...(sourceCharge ? { source_transaction: sourceCharge } : {}),
      metadata: {
        bookingId: b.id,
        bookingRef: b.ref,
        type: 'assembler_payout',
        sourceCharge: sourceCharge || 'unresolved',
        // Part of this transfer that repays an approved expense, not pay.
        reimbursementCents: String(cancellationPayout ? 0 : Math.max(0, Number(b.easer_reimbursement_cents || 0))),
      },
    }, { idempotencyKey: idem });
    transferCreated = true;
    // A settled charge's transfer came out of available balance; later rows in
    // this run (oldest first) are pre-checked against what is left.
    if (settlement.settled === true && run?.runBalance) run.runBalance.availableCents -= dueCents;

    await recordConnectTransfer({ sb, stripe, b, run, transfer, adopted: false, connectState, operationKey, idem, dueCents, cancellationPayout, fundsAvailableAt, fundingFeatures });
    reservationHeld = false;
    return 'released';
  } catch (err) {
    // Stripe already holds a different transfer for this booking: never pay
    // again on top of it. The owner reconciles it.
    if (err?.code === 'existing_transfer_mismatch' && reservationHeld) {
      await holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout, operationKey, reason: err.message });
      run?.failed?.push(b.ref);
      return 'held';
    }
    // A resumed ambiguous lock keeps its lock and key on any error, even one
    // before the transfer call (the adoption check): the transfer it guards
    // may exist.
    if (reservationHeld && !transferAttempted && !resumingAmbiguous) {
      await releaseReservedConnectPayout(sb, b, operationKey);
      reservationHeld = false;
    }
    console.error('release-payouts transfer error for ' + b.ref + ':', err.message);
    const auditError = err?.cause?.message
      ? `${err.message} Database reason: ${err.cause.message}`
      : err?.message || 'transfer failed';
    const code = err?.code || err?.raw?.code || null;

    // Definitive: Stripe refused this exact request and will refuse it again
    // under this key. Ours ("Transfer created but booking state failed") is
    // never definitive: the money moved.
    const definitive = transferAttempted
      && !transferCreated
      && isDefinitiveStripeRefusal(err)
      && !/Transfer created but booking state failed/.test(String(err?.message || ''));

    if (definitive) {
      let existing = null;
      let listFailed = false;
      try {
        existing = await findBookingTransfer(stripe, b, dueCents);
      } catch (listErr) {
        listFailed = true;
        console.error('[release-payouts] transfer lookup failed for ' + b.ref + ':', listErr?.message || listErr);
        if (listErr?.code === 'existing_transfer_mismatch' && reservationHeld) {
          await holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout, operationKey, reason: listErr.message });
          run?.failed?.push(b.ref);
          return 'held';
        }
      }
      if (existing) {
        try {
          await recordConnectTransfer({ sb, stripe, b, run, transfer: existing, adopted: true, connectState, operationKey, idem, dueCents, cancellationPayout, fundsAvailableAt, fundingFeatures });
          return 'adopted';
        } catch (adoptErr) {
          console.error('[release-payouts] adopting an existing transfer failed for ' + b.ref + ':', adoptErr?.message || adoptErr);
        }
      } else if (!listFailed) {
        await releaseReservedConnectPayout(sb, b, operationKey);
        reservationHeld = false;
        const nowIso = new Date().toISOString();
        // Whether a funds refusal left its waiting mark (releaseRunLog).
        let waitMarked = false;
        if (fundingFeatures) {
          const patch = {
            connect_transfer_revision: Math.min(50, rev + 1),
            connect_transfer_last_error: String(code || err?.message || 'refused').slice(0, 500),
            connect_transfer_last_attempt_at: nowIso,
          };
          // Waiting for funds only when funds were the reason; any other
          // refusal clears an older waiting mark so no screen calls it a wait.
          patch.connect_transfer_waiting_since = code === 'balance_insufficient'
            ? (b.connect_transfer_waiting_since || nowIso)
            : null;
          const { error: revErr } = await sb.from('bookings').update(patch)
            .eq('id', b.id)
            .eq('payout_status', 'pending')
            .eq('connect_transfer_revision', rev);
          if (revErr) console.error('[release-payouts] could not record the refusal for ' + b.ref + ':', revErr.message || revErr);
          waitMarked = !revErr;
        }
        await writeFinancialAudit(sb, {
          eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
          bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: idem,
          status: 'failed',
          metadata: { ref: b.ref, amount: dueCents, cancellationPayout, code, definitive: true, revision: rev },
          error: auditError,
        });
        if (code === 'balance_insufficient') {
          run?.waited?.push(b.ref);
          if (!waitMarked) run?.waitedUnmarked?.push(b.ref);
        } else run?.failed?.push(b.ref);
        return 'refused';
      }
    }

    // Ambiguous: Stripe may have made the transfer. Keep the lock and the key
    // so the next run resumes this exact request.
    await writeFinancialAudit(sb, {
      eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
      bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: idem,
      status: 'failed',
      metadata: { ref: b.ref, amount: dueCents, cancellationPayout, code, definitive: false, revision: rev },
      error: auditError,
    });
    if (reservationHeld) {
      const startedMs = new Date(b.financial_operation_started_at || '').getTime();
      if (Number.isFinite(startedMs) && Date.now() - startedMs > AMBIGUOUS_LOCK_HOLD_HOURS * 3600000) {
        await holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout, operationKey, auditError });
      }
    }
    run?.failed?.push(b.ref);
    return 'failed';
  }
}

// ── Per-pro payouts (migration 151, api/booking/_crew-payout-route.js) ──────

const CREW_OPERATION_PREFIX = 'payout:crew:';
const money2 = c => `$${(Number(c || 0) / 100).toFixed(2)}`;

/**
 * One Connect transfer per pro (and per charge when one charge has no room for
 * all of a pro's pay), for a job with a helper or a one-pro job whose pay is
 * larger than its own charge. Exported for the tests.
 *
 * Every gate of the one-payee path runs first: the hold window and the
 * booking-level holds (the run's eligible filter), the photo rule, and the
 * same post-reservation re-read. Then each pro on their own: their Stripe
 * account must be ready, a settled charge must be covered by the available
 * balance, and a pro already recorded (by this run or by the owner) is never
 * sent again. A pro who cannot be sent waits with their own reason on their
 * own crew row; the others are still sent.
 *
 * Before any transfer, the booking's transfer group is read from Stripe. A
 * crew transfer Stripe already holds for a pro is adopted, so a run that
 * stopped between Stripe and the database never pays twice; a transfer that
 * does not fit the plan holds the job for the owner. The booking's lock is
 * released at the end of every run: the next run reads Stripe again, and an
 * unanswered request is retried under its same key, which Stripe replays.
 *
 * Returns released | partial | waiting | held | locked | stale_lock |
 * evidence_hold | nothing_owed | failed.
 */
export async function releaseCrewConnectPayout({ sb, stripe, booking: b, run }) {
  const operationKey = `${CREW_OPERATION_PREFIX}${b.id}`;
  const dueCents = easerPayoutDueCents(b);
  if (b.evidence_requested_at) {
    const evidence = await evidenceHoldActive(sb, b);
    if (evidence.held) return 'evidence_hold';
  }
  const lockState = classifyConnectPayoutLock(b, operationKey);
  if (lockState === 'active_foreign') return 'locked';
  if (lockState === 'stale_foreign') {
    await holdStaleConnectPayoutLock(sb, b, { dueCents, cancellationPayout: false });
    return 'stale_lock';
  }

  let reservationHeld = false;
  const letGo = async () => {
    if (!reservationHeld) return;
    await releaseReservedConnectPayout(sb, b, operationKey);
    reservationHeld = false;
  };
  let outcome = 'nothing_owed';
  try {
    await reserveBookingFinancialOperation(sb, {
      bookingId: b.id,
      operationKey,
      operationType: 'payout_connect',
      expectedStatuses: [b.status],
      expectedAssemblerId: b.assembler_id,
      expectedBooking: b,
    });
    reservationHeld = true;

    const verify = () => verifyConnectPayoutReleaseState(sb, b, operationKey, dueCents, { allowPartial: true });
    const post = await verify();
    if (!post.ok) {
      console.error(`release-payouts crew post-reservation hold for ${b.ref}: ${post.reason}`);
      await letGo();
      return 'held';
    }

    // The whole booking, the crew, its change orders and what is already
    // recorded, read under the lock.
    const { data: full, error: fullErr } = await sb.from('bookings').select('*').eq('id', b.id).maybeSingle();
    if (fullErr || !full) throw new Error(`booking unreadable: ${fullErr?.message || 'missing'}`);
    let crew = (await loadCrew([b.id], { sb, strict: true })).get(b.id) || [];
    // A one-pro job paid this way (its pay is larger than its own charge) has
    // no crew row unless migration 151's backfill wrote one. Its lead row is
    // written here, under the lock, so this pro's waiting state, refusal and
    // key revision are kept between runs (ensure_crew_payout_lead_row, 151).
    const hasHelper = crew.some(r => r.role === 'helper' && !r.removed_at && r.payout_status !== 'void');
    if (!hasHelper && full.assembler_id && !crew.some(r => r.role === 'lead' && r.easer_id === full.assembler_id && !r.removed_at)) {
      const { error: leadErr } = await sb.rpc('ensure_crew_payout_lead_row', { p_booking_id: b.id, p_operation_key: operationKey });
      if (leadErr) throw new Error(`lead row not written: ${leadErr.message || leadErr.code}`);
      crew = (await loadCrew([b.id], { sb, strict: true })).get(b.id) || [];
    }
    const { data: changeOrders, error: coErr } = await sb.from('booking_change_orders')
      .select('id, booking_id, status, stripe_payment_intent_id, total_cents, captured_amount_cents, refunded_cents, captured_at, created_at')
      .eq('booking_id', b.id);
    if (coErr && !['42P01', 'PGRST205'].includes(String(coErr.code || ''))) throw new Error(`change orders unreadable: ${coErr.message || coErr.code}`);
    // What each recorded pro was paid, not only who: a pro recorded under
    // other rules (the whole boost on the lead, or none on a helper) changes
    // the part of the boost the others are still owed (crewPayable).
    const { data: ledger, error: ledgerErr } = await sb.from('payout_ledger').select('assembler_id, payout_amount').eq('booking_id', b.id);
    if (ledgerErr) throw new Error(`payout ledger unreadable: ${ledgerErr.message || ledgerErr.code}`);
    const recorded = new Set((ledger || []).map(r => r.assembler_id).filter(Boolean));

    const everyone = crewProPayouts(full, crew, { splitBoost: true, ledger: ledger || [] });
    const pros = everyone
      .filter(p => p.amountCents > 0 && !proAlreadySettled(p) && !recorded.has(p.easerId));
    if (!pros.length) {
      await letGo();
      return 'nothing_owed';
    }
    // A lead with no crew row on a job with a helper: the lead's share is a
    // cap, not a recorded figure. Nobody on it is sent; the owner checks the
    // split and pays each pro.
    if (pros.some(p => p.reviewHold)) {
      await markCrewPros(sb, b, pros, { status: CREW_TRANSFER_STATUS.HELD, error: LEAD_ROW_REVIEW_TEXT });
      await letGo();
      run?.held?.push(`${b.ref} (${LEAD_ROW_REVIEW_TEXT})`);
      return 'held';
    }
    // Before any transfer: recorded plus planned never passes what the job
    // owes, and the lead row agrees with the booking. record_crew_payout
    // refuses both too, but only after the money has moved.
    const ceiling = crewPayoutCeiling(full, everyone, pros, ledger || []);
    if (!ceiling.ok) {
      await markCrewPros(sb, b, pros, { status: CREW_TRANSFER_STATUS.HELD, error: ceiling.reason });
      await writeFinancialAuditOnce(sb, {
        eventType: 'transfer_skipped_ceiling', eventSource: 'cron_release_payouts',
        bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id,
        idempotencyKey: `crew-transfer-ceiling-${b.id}-${ownerDayKey(new Date().toISOString())}`,
        status: 'deferred',
        metadata: { ref: b.ref, recordedCents: ceiling.recordedCents, plannedCents: ceiling.plannedCents, ceilingCents: ceiling.ceilingCents, crew: true },
      });
      await letGo();
      run?.held?.push(`${b.ref} (${ceiling.reason})`);
      return 'held';
    }

    const charges = await resolveCrewCharges(stripe, chargeSourcesFor(full, changeOrders || []));
    const unreadable = charges.filter(c => !c.chargeId);
    if (!charges.length || unreadable.length) {
      const why = `The card charges on this job could not be read from Stripe${unreadable[0]?.error ? ` (${unreadable[0].error})` : ''}. It is checked again on the next run.`;
      await markCrewPros(sb, b, pros, { error: why });
      await letGo();
      run?.failed?.push(b.ref);
      return 'held';
    }

    const existing = await listBookingTransfers(stripe, b.id);
    // A one-payee transfer on a job that is now paid per pro is the owner's to
    // reconcile, never something to pay on top of.
    const single = existing.find(t => t.type !== 'crew_payout');
    const plan = single
      ? { mismatch: `Stripe already holds transfer ${single.id} of ${money2(single.amountCents)} for ${b.ref} that was not sent to one pro. Reconcile it before paying the crew.` }
      : planCrewTransfers({
        bookingId: b.id,
        pros: pros.map(p => ({ easerId: p.easerId, amountCents: p.amountCents, revision: p.row?.transfer_revision || 0 })),
        charges,
        existing,
      });
    if (plan.mismatch) {
      await holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout: false, operationKey, reason: plan.mismatch });
      reservationHeld = false;
      run?.failed?.push(b.ref);
      return 'held';
    }
    if (plan.shortfallCents > 0) {
      // The charges on the job hold less than its pay: never drawn on someone
      // else's money. The owner decides.
      const why = shortfallText(plan.shortfallCents);
      await markCrewPros(sb, b, pros, { status: CREW_TRANSFER_STATUS.HELD, error: why });
      await letGo();
      run?.held?.push(`${b.ref} (${why})`);
      return 'held';
    }

    const chargeById = new Map(charges.map(c => [c.chargeId, c]));
    let sent = 0;
    let waiting = 0;
    for (const pro of pros) {
      const parts = plan.parts.filter(p => p.easerId === pro.easerId);
      const label = `${b.ref}/${pro.role}`;
      const connect = await getAssemblerConnectAccount(sb, pro.easerId);
      if (!connect.ok) {
        await markCrewPros(sb, b, [pro], { status: CREW_TRANSFER_STATUS.WAITING_CONNECT, error: CONNECT_NOT_READY_ERROR });
        await writeFinancialAuditOnce(sb, {
          eventType: 'transfer_skipped_connect_not_ready', eventSource: 'cron_release_payouts',
          bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id,
          idempotencyKey: `crew-transfer-skip-${b.id}-${pro.easerId}-${ownerDayKey(new Date().toISOString())}`,
          status: 'deferred',
          metadata: { ref: b.ref, easerId: pro.easerId, role: pro.role, amount: pro.amountCents, reason: connect.reason || 'not-ready' },
        });
        run?.skipped?.push(label);
        waiting++;
        continue;
      }
      const fresh = parts.filter(p => !p.existing);
      const settledNeed = fresh.filter(p => chargeById.get(p.chargeId)?.settled === true).reduce((sum, p) => sum + p.amountCents, 0);
      if (settledNeed > 0 && run?.runBalance && run.runBalance.availableCents < settledNeed) {
        await markCrewPros(sb, b, [pro], { status: CREW_TRANSFER_STATUS.WAITING_FUNDS, error: `Stripe available ${money(run.runBalance.availableCents)} of ${money(settledNeed)}` });
        run?.waited?.push(label);
        waiting++;
        continue;
      }

      const made = parts.filter(p => p.existing).map(p => ({ id: p.existing.id, chargeId: p.chargeId, amountCents: p.amountCents, created: p.existing.created }));
      let refused = false;
      for (const part of fresh) {
        await writeFinancialAudit(sb, {
          eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
          bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: part.key,
          status: 'processing',
          metadata: { ref: b.ref, easerId: pro.easerId, role: pro.role, destinationAccount: connect.accountId, amount: part.amountCents, sourceCharge: part.chargeId, crew: true },
        });
        // Immediately before the Stripe call, as on the one-payee path.
        const last = await verify();
        if (!last.ok) {
          console.error(`release-payouts crew final hold for ${b.ref}: ${last.reason}`);
          await letGo();
          return sent ? 'partial' : 'held';
        }
        let transfer;
        try {
          transfer = await stripe.transfers.create({
            amount: part.amountCents,
            currency: 'usd',
            destination: connect.accountId,
            transfer_group: `booking_${b.id}`,
            source_transaction: part.chargeId,
            metadata: {
              bookingId: b.id,
              bookingRef: b.ref,
              type: 'crew_payout',
              easerId: pro.easerId,
              role: pro.role,
              sourceCharge: part.chargeId,
              // Part of this pro's pay that repays an approved expense, not pay.
              reimbursementCents: String(pro.reimbursementCents || 0),
            },
          }, { idempotencyKey: part.key });
        } catch (err) {
          const code = err?.code || err?.raw?.code || null;
          const definitive = isDefinitiveStripeRefusal(err);
          await writeFinancialAudit(sb, {
            eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
            bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: part.key,
            status: 'failed',
            metadata: { ref: b.ref, easerId: pro.easerId, amount: part.amountCents, sourceCharge: part.chargeId, code, definitive, crew: true },
            error: err?.message || 'transfer failed',
          });
          if (!definitive) {
            // No answer: the next run reads Stripe and sends this same key,
            // which Stripe replays if the transfer was made.
            await letGo();
            run?.failed?.push(label);
            return 'failed';
          }
          // Refused for certain: a new key next time, after checking Stripe
          // holds nothing for this pro.
          const after = await listBookingTransfers(stripe, b.id);
          if (after.some(t => t.type === 'crew_payout' && t.easerId === pro.easerId && t.sourceChargeId === part.chargeId)) {
            await letGo();
            run?.failed?.push(label);
            return 'failed';
          }
          await markCrewPros(sb, b, [pro], {
            status: code === 'balance_insufficient' ? CREW_TRANSFER_STATUS.WAITING_FUNDS : CREW_TRANSFER_STATUS.REFUSED,
            error: String(code || err?.message || 'refused').slice(0, 500),
            bumpRevision: true,
          });
          if (code === 'balance_insufficient') run?.waited?.push(label); else run?.failed?.push(label);
          refused = true;
          waiting++;
          break;
        }
        if (chargeById.get(part.chargeId)?.settled === true && run?.runBalance) run.runBalance.availableCents -= part.amountCents;
        made.push({ id: transfer.id, chargeId: part.chargeId, amountCents: part.amountCents, created: transfer.created });
      }
      if (refused) continue;

      // Every part of this pro's pay is in Stripe: one ledger row, under the lock.
      const createdMs = Math.min(...made.map(m => (m.created ? m.created * 1000 : Date.now())));
      const ids = made.map(m => m.id).join(',');
      const { error: recErr } = await sb.rpc('record_crew_payout', {
        p_booking_id: b.id,
        p_easer_id: pro.easerId,
        p_amount_cents: pro.amountCents,
        p_notes: `Stripe Connect transfer ${ids} created after ${PAYOUT_HOLD_HOURS}h hold; bank payout not yet verified`,
        p_recorded_by: 'cron_release_payouts',
        p_payout_method: 'stripe_connect',
        p_bonus_cents: pro.bonusCents,
        p_operation_key: operationKey,
        p_transfer_id: ids,
        p_source_charge_id: made.map(m => m.chargeId).join(','),
        p_transfer_created_at: new Date(createdMs).toISOString(),
      });
      if (recErr) {
        const { data: now } = await sb.from('payout_ledger').select('assembler_id').eq('booking_id', b.id).eq('assembler_id', pro.easerId).maybeSingle();
        if (!now) {
          // The money moved and the record did not: the next run adopts the
          // transfers from Stripe and records them.
          await writeFinancialAudit(sb, {
            eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
            bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: `crew-payout-record-${b.id}-${pro.easerId}`,
            status: 'failed',
            metadata: { ref: b.ref, easerId: pro.easerId, transferIds: ids, amount: pro.amountCents, crew: true },
            error: `Transfer created but crew payout record failed: ${recErr.message || recErr.code}`,
          });
          await letGo();
          run?.failed?.push(label);
          return 'failed';
        }
      } else {
        await writeFinancialAudit(sb, {
          eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
          bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: `crew-payout-record-${b.id}-${pro.easerId}`,
          status: 'processed',
          metadata: { ref: b.ref, easerId: pro.easerId, role: pro.role, transferIds: ids, sourceCharges: made.map(m => m.chargeId), amount: pro.amountCents, transferStatus: 'succeeded', bankPayoutStatus: 'pending', crew: true },
        });
        await notifyCrewProTransferred({ sb, stripe, b: full, pro, accountId: connect.accountId, charges: made.map(m => chargeById.get(m.chargeId)) });
      }
      sent++;
      run?.released?.push(label);
    }
    outcome = waiting ? (sent ? 'partial' : 'waiting') : (sent ? 'released' : 'nothing_owed');
    await letGo();
    return outcome;
  } catch (err) {
    console.error('release-payouts crew payout error for ' + b.ref + ':', err?.message || err);
    if (reservationHeld) await letGo();
    run?.failed?.push(b.ref);
    return 'failed';
  }
}

/**
 * Each pro's own state on their crew row (migration 151). A failed write is
 * logged: the next run decides again, and the money has not moved.
 */
async function markCrewPros(sb, b, pros, { status = null, error = null, bumpRevision = false } = {}) {
  for (const pro of pros) {
    if (!pro.row?.id) continue;
    const patch = { transfer_last_error: error ? String(error).slice(0, 500) : null };
    if (status) patch.transfer_status = status;
    if (bumpRevision) patch.transfer_revision = Math.min(50, (Number(pro.row.transfer_revision) || 0) + 1);
    const { error: writeErr } = await sb.from('booking_crew').update(patch)
      .eq('id', pro.row.id)
      .eq('payout_status', 'owed');
    if (writeErr) console.error(`[release-payouts] could not record the crew state for ${b.ref}:`, writeErr.message || writeErr);
  }
}

/** The pro is told once, when their own pay reaches their Stripe account. Never the customer total. */
async function notifyCrewProTransferred({ sb, stripe, b, pro, accountId, charges }) {
  try {
    const { data: profile } = await sb.from('profiles').select('email, full_name').eq('id', pro.easerId).maybeSingle();
    if (!profile?.email) return;
    let delayDays = null;
    try {
      const acct = await stripe.accounts.retrieve(accountId);
      delayDays = acct?.settings?.payouts?.schedule?.delay_days ?? null;
    } catch { /* the copy stays non-specific rather than inventing a figure */ }
    const settleTimes = (charges || []).map(c => c?.availableAt?.getTime?.()).filter(Number.isFinite);
    const arrivalAt = settleTimes.length ? expectedPayoutArrival(new Date(Math.max(...settleTimes)), delayDays) : null;
    const payoutDisplay = money2(pro.amountCents);
    await sendEmail({
      to: profile.email,
      subject: `Your payment is on the way: ${payoutDisplay}` + (b.service ? ` for ${b.service}` : ''),
      html: buildPayoutEmail({
        firstName: (profile.full_name || 'there').split(' ')[0],
        ref: b.ref,
        service: b.service || 'your job',
        date: payoutJobDay(b),
        payoutDisplay,
        notes: '',
        method: 'stripe',
        viaStripeConnect: true,
        delayDays,
        arrivalAt,
        instantPayoutOffered: await instantPayoutMayBeMentioned(sb, { easerId: pro.easerId }),
      }),
      replyTo: ownerEmail(),
      meta: {
        bookingId: b.id,
        notificationType: 'easer_payout_transferred',
        recipientType: 'easer',
        recipientUserId: pro.easerId,
        disableDedupe: true,
      },
    });
  } catch (notifyErr) {
    console.error('[release-payouts] crew payout notice failed for ' + b.ref + ':', notifyErr?.message || notifyErr);
  }
}

/**
 * The transfer for this booking that Stripe already holds, if any. A
 * transfer with a different amount is not adopted: it is a reconciliation.
 */
export async function findBookingTransfer(stripe, b, dueCents) {
  const list = await stripe.transfers.list({ transfer_group: `booking_${b.id}`, limit: 10 });
  const live = (list?.data || []).filter(t => !t.reversed && t?.metadata?.bookingId === b.id);
  if (!live.length) return null;
  const match = live.find(t => Number(t.amount) === Number(dueCents));
  if (match) return match;
  const error = new Error(`Stripe already holds transfer ${live[0].id} of ${money(live[0].amount)} for ${b.ref}, not ${money(dueCents)}. Reconcile before paying again.`);
  error.code = 'existing_transfer_mismatch';
  throw error;
}

/** The success write: booking state, audit, and the Easer's email. */
async function recordConnectTransfer({ sb, stripe, b, run, transfer, adopted, connectState, operationKey, idem, dueCents, cancellationPayout, fundsAvailableAt, fundingFeatures }) {
  // What the Easer will be told, captured at transfer time from THEIR OWN
  // payout schedule. Stored rather than recomputed so the dashboard shows
  // the same date the email promised, and so a later schedule change cannot
  // silently rewrite history. Estimate only — Stripe's real arrival_date
  // does not exist until it creates the bank payout.
  let arrivalDelayDays = null;
  let expectedArrivalAt = null;
  try {
    const acctForSchedule = await stripe.accounts.retrieve(connectState.accountId);
    arrivalDelayDays = acctForSchedule?.settings?.payouts?.schedule?.delay_days ?? null;
    // Base it on when the money actually REACHES the platform, not on when
    // this cron ran. Stripe is explicit that a source_transaction transfer
    // succeeds immediately but does not execute until the source charge
    // settles, so counting from now() promised Trapper Tuesday when the
    // truth was Friday. Being three days early about someone's money is how
    // they stop believing anything else we tell them.
    expectedArrivalAt = fundsAvailableAt
      ? expectedPayoutArrival(fundsAvailableAt, arrivalDelayDays)
      : null;
  } catch (schedErr) {
    console.error('[release-payouts] payout schedule unreadable for ' + b.ref + ':', schedErr?.message || schedErr);
  }

  const notes = adopted
    ? `Stripe Connect transfer ${transfer.id} found in Stripe after a refused retry and recorded; bank payout not yet verified`
    : `Stripe Connect transfer ${transfer.id} created after ${PAYOUT_HOLD_HOURS}h hold; bank payout not yet verified`;
  const createdAt = adopted && transfer.created ? new Date(transfer.created * 1000) : new Date();
  const transferPatch = {
    payout_status: 'transferred',
    payout_amount: dueCents,
    payout_notes: notes,
    stripe_transfer_id: transfer.id,
    stripe_destination_account_id: connectState.accountId,
    stripe_transfer_status: 'succeeded',
    stripe_transfer_created_at: createdAt.toISOString(),
    stripe_bank_payout_status: 'pending',
    expected_bank_arrival_at: expectedArrivalAt ? expectedArrivalAt.toISOString() : null,
    cancellation_easer_payout_status: cancellationPayout ? 'transferred' : b.cancellation_easer_payout_status,
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
    // Migration 141: the payout is no longer waiting for Stripe funds.
    ...(fundingFeatures ? { connect_transfer_waiting_since: null, connect_transfer_last_error: null } : {}),
  };

  // expected_bank_arrival_at arrives with migration 086. If the code ships
  // first, naming it here makes PostgREST reject the WHOLE update — and the
  // transfer has already been created by this point, so the booking would be
  // left claiming the money never moved. Losing a nice-to-have date is fine;
  // losing the record of a real transfer is not. The migration 141 columns
  // are dropped the same way.
  const applyTransferState = patch => sb.from('bookings').update(patch)
    .eq('id', b.id)
    .eq('payout_status', 'pending')
    .eq('financial_operation_key', operationKey)
    .eq('financial_operation_type', 'payout_connect')
    .eq('assembler_id', b.assembler_id)
    .select('id');

  let { error: transferStateErr, data: transferredRows } = await applyTransferState(transferPatch);
  if (transferStateErr && /expected_bank_arrival_at|PGRST204|42703/i.test(String(transferStateErr.message || transferStateErr.code || ''))) {
    console.warn('[release-payouts] migration 086 or 141 not applied; recording the transfer without the optional columns');
    const withoutOptional = { ...transferPatch };
    delete withoutOptional.expected_bank_arrival_at;
    for (const column of FUNDING_PATCH_COLUMNS) delete withoutOptional[column];
    ({ error: transferStateErr, data: transferredRows } = await applyTransferState(withoutOptional));
  }
  if (transferStateErr || !transferredRows?.length) {
    throw new Error(`Transfer created but booking state failed: ${transferStateErr?.message || 'reservation changed'}`);
  }

  await writeFinancialAudit(sb, {
    eventType: 'transfer_attempt', eventSource: 'cron_release_payouts',
    bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id, idempotencyKey: idem,
    status: 'processed', metadata: {
      ref: b.ref,
      transferId: transfer.id,
      amount: dueCents,
      transferStatus: 'succeeded',
      bankPayoutStatus: 'pending',
      ...(adopted ? { adopted: true } : {}),
    },
  });


  // The Easer has just been paid and, until now, was told nothing: sendEmail
  // was imported in this file and never called, so the automated rail — the
  // one that actually pays people — was silent. Rule 10: an Easer must
  // always know when and how they get paid.
  //
  // This can never affect the payout. The transfer is already created and
  // recorded; a notification failure is logged and nothing more (Rule 7).
  try {
    const { data: easerProfile } = await sb
      .from('profiles')
      .select('email, full_name')
      .eq('id', b.assembler_id)
      .maybeSingle();
    if (easerProfile?.email) {
      // Read the real schedule off their own account rather than hardcoding
      // a number that belongs to Stripe and can differ per Easer.
      let delayDays = arrivalDelayDays;
      try {
        if (delayDays == null) {
          const acct = await stripe.accounts.retrieve(connectState.accountId);
          delayDays = acct?.settings?.payouts?.schedule?.delay_days ?? null;
        }
      } catch { /* copy stays non-specific rather than inventing a figure */ }

      const payoutDisplay = '$' + (dueCents / 100).toFixed(2);
      await sendEmail({
        to: easerProfile.email,
        subject: `Your payment is on the way — ${payoutDisplay}` + (!cancellationPayout && b.service ? ` for ${b.service}` : ''),
        html: buildPayoutEmail({
          firstName: (easerProfile.full_name || b.assembler_name || 'there').split(' ')[0],
          ref: b.ref,
          service: b.service || 'your job',
          date: payoutJobDay(b),
          payoutDisplay,
          notes: '',
          method: 'stripe',
          isCancellation: cancellationPayout,
          viaStripeConnect: true,
          delayDays,
          arrivalAt: expectedArrivalAt,
          instantPayoutOffered: await instantPayoutMayBeMentioned(sb, { easerId: b.assembler_id }),
        }),
        replyTo: ownerEmail(),
        meta: {
          bookingId: b.id,
          notificationType: 'easer_payout_transferred',
          recipientType: 'easer',
          recipientUserId: b.assembler_id,
          disableDedupe: true,
        },
      });
    }
  } catch (notifyErr) {
    console.error('[release-payouts] Easer payout notice failed for ' + b.ref + ':', notifyErr?.message || notifyErr);
  }
  run?.released?.push(b.ref);
}

/** Write a deferred audit row at most once per idempotency key. */
async function writeFinancialAuditOnce(sb, payload) {
  try {
    const { data } = await sb.from('financial_event_audit')
      .select('id')
      .eq('idempotency_key', payload.idempotencyKey)
      .limit(1);
    if (data?.length) return { ok: true, existed: true };
  } catch { /* write it; a duplicate row is better than none */ }
  return writeFinancialAudit(sb, payload);
}

/** Marks the booking waiting for funds and audits it. Returns whether the mark was written (Live Ops reads it). */
async function recordWaitingForFunds(sb, b, { dueCents, availableCents, cancellationPayout, fundingFeatures }) {
  const nowIso = new Date().toISOString();
  let marked = false;
  if (fundingFeatures) {
    const { error } = await sb.from('bookings').update({
      connect_transfer_waiting_since: b.connect_transfer_waiting_since || nowIso,
      connect_transfer_last_error: `Stripe available ${money(availableCents)} of ${money(dueCents)}`,
      connect_transfer_last_attempt_at: nowIso,
    })
      .eq('id', b.id)
      .eq('payout_status', 'pending');
    if (error) console.error('[release-payouts] could not mark ' + b.ref + ' waiting for funds:', error.message || error);
    marked = !error;
  }
  await writeFinancialAuditOnce(sb, {
    eventType: 'transfer_waiting_funds', eventSource: 'cron_release_payouts',
    bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id,
    idempotencyKey: `transfer-waiting-${b.id}-${ownerDayKey(nowIso)}`,
    status: 'deferred',
    metadata: { ref: b.ref, availableCents, dueCents, cancellationPayout },
  });
  return marked;
}

async function recordConnectNotReady(sb, b, { dueCents, cancellationPayout, connectState, fundingFeatures }) {
  const nowIso = new Date().toISOString();
  if (fundingFeatures && (b.connect_transfer_last_error !== CONNECT_NOT_READY_ERROR || b.connect_transfer_waiting_since)) {
    const { error } = await sb.from('bookings').update({
      connect_transfer_last_error: CONNECT_NOT_READY_ERROR,
      connect_transfer_last_attempt_at: nowIso,
      // Not a wait for funds: the Easer's account is what holds it.
      connect_transfer_waiting_since: null,
    })
      .eq('id', b.id)
      .eq('payout_status', 'pending');
    if (error) console.error('[release-payouts] could not record the Connect state for ' + b.ref + ':', error.message || error);
  }
  await writeFinancialAuditOnce(sb, {
    eventType: 'transfer_skipped_connect_not_ready', eventSource: 'cron_release_payouts',
    bookingId: b.id, paymentIntentId: b.stripe_payment_intent_id,
    idempotencyKey: `transfer-skip-${b.id}-${ownerDayKey(nowIso)}`,
    status: 'deferred',
    metadata: { ref: b.ref, amount: dueCents, cancellationPayout, reason: connectState?.reason || 'not-ready' },
  });
}

/**
 * An ambiguous failure whose lock is older than 24 hours: the owner decides.
 * The existing Live Ops financial_reconciliation_required alert shows it.
 */
async function holdAmbiguousConnectPayout(sb, b, { dueCents, cancellationPayout, operationKey, auditError, reason: givenReason }) {
  const reason = givenReason || `Automatic payout could not confirm a Stripe transfer for more than ${AMBIGUOUS_LOCK_HOLD_HOURS} hours. Last error: ${String(auditError || 'unknown').slice(0, 300)}. Check Stripe for a transfer in transfer group booking_${b.id} before retrying.`;
  let query = sb.from('bookings').update({
    financial_reconciliation_required_at: new Date().toISOString(),
    financial_reconciliation_reason: reason,
  })
    .eq('id', b.id);
  // A crew job part-way through being paid is 'partial' (releaseCrewConnectPayout).
  query = String(operationKey || '').startsWith(CREW_OPERATION_PREFIX)
    ? query.in('payout_status', ['pending', 'partial'])
    : query.eq('payout_status', 'pending');
  const { data, error } = await query
    .eq('financial_operation_key', operationKey)
    .is('financial_reconciliation_required_at', null)
    .select('id');
  if (error || !data?.length) {
    console.error(`release-payouts reconciliation hold failed for ${b.ref}:`, error?.message || 'lock changed');
    return false;
  }
  await writeFinancialAudit(sb, {
    eventType: 'transfer_reconciliation_required',
    eventSource: 'cron_release_payouts',
    bookingId: b.id,
    paymentIntentId: b.stripe_payment_intent_id,
    idempotencyKey: `transfer-ambiguous-hold-${b.id}-${b.financial_operation_started_at || 'unknown'}`,
    status: 'failed',
    metadata: { ref: b.ref, amount: dueCents, cancellationPayout },
    error: reason,
  });
  return true;
}


export function classifyConnectPayoutLock(booking, operationKey, nowMs = Date.now()) {
  // The one lock predicate (Article 3): the top-up planner reads it too, so no
  // bank transfer is asked for a payout this cron holds a lock on.
  if (!payoutOperationLocked(booking)) return 'unlocked';
  if (booking.financial_operation_key === operationKey
      && booking.financial_operation_type === 'payout_connect'
      && booking.financial_operation_started_at) {
    return 'resumable';
  }
  const startedAtMs = new Date(booking?.financial_operation_started_at || '').getTime();
  const activeAfterMs = nowMs - ACTIVE_FINANCIAL_LOCK_MINUTES * 60_000;
  return Number.isFinite(startedAtMs) && startedAtMs >= activeAfterMs
    ? 'active_foreign'
    : 'stale_foreign';
}

async function holdStaleConnectPayoutLock(sb, booking, { dueCents, cancellationPayout }) {
  const reason = `Automatic payout blocked by stale ${booking.financial_operation_type || 'malformed'} financial operation lock from ${booking.financial_operation_started_at || 'an unknown time'}. Reconcile the booking before retrying.`;
  let query = sb.from('bookings').update({
    financial_reconciliation_required_at: new Date().toISOString(),
    financial_reconciliation_reason: reason,
  })
    .eq('id', booking.id);
  query = booking.payout_status === 'partial'
    ? query.in('payout_status', ['partial'])
    : query.eq('payout_status', 'pending');
  query = query.is('financial_reconciliation_required_at', null);
  query = booking.financial_operation_key
    ? query.eq('financial_operation_key', booking.financial_operation_key)
    : query.is('financial_operation_key', null);
  query = booking.financial_operation_type
    ? query.eq('financial_operation_type', booking.financial_operation_type)
    : query.is('financial_operation_type', null);
  query = booking.financial_operation_started_at
    ? query.eq('financial_operation_started_at', booking.financial_operation_started_at)
    : query.is('financial_operation_started_at', null);
  const { data, error } = await query.select('id');
  if (error || !data?.length) {
    console.error(`release-payouts stale lock hold failed for ${booking.ref}:`, error?.message || 'lock changed');
    return false;
  }
  await writeFinancialAudit(sb, {
    eventType: 'transfer_reconciliation_required',
    eventSource: 'cron_release_payouts',
    bookingId: booking.id,
    paymentIntentId: booking.stripe_payment_intent_id,
    idempotencyKey: `transfer-lock-hold-${booking.id}-${booking.financial_operation_started_at || 'malformed'}`,
    status: 'failed',
    metadata: { ref: booking.ref, amount: dueCents, cancellationPayout },
    error: reason,
  });
  return true;
}

export async function verifyConnectPayoutReleaseState(sb, expected, operationKey, expectedDueCents, { allowPartial = false } = {}) {
  const { data: current, error } = await sb.from('bookings')
    .select(CONNECT_PAYOUT_RECHECK_FIELDS)
    .eq('id', expected.id)
    .maybeSingle();
  if (error || !current) {
    return { ok: false, reason: error?.message || 'booking_missing' };
  }
  if (current.status !== expected.status || current.assembler_id !== expected.assembler_id) {
    return { ok: false, reason: 'booking_or_assignee_changed' };
  }
  if (current.financial_operation_key !== operationKey
      || current.financial_operation_type !== 'payout_connect'
      || !current.financial_operation_started_at) {
    return { ok: false, reason: 'connect_payout_reservation_missing' };
  }
  // A crew job part-way through being paid is 'partial' (the per-pro route).
  const payoutOpen = current.payout_status === 'pending' || (allowPartial && current.payout_status === 'partial');
  if (!payoutOpen
      || current.payout_mode_snapshot !== 'stripe_connect'
      || current.stripe_transfer_id
      || current.paid_out_at) {
    return { ok: false, reason: 'payout_already_changed' };
  }
  if (isPayoutPaused(current)) {
    return { ok: false, reason: 'owner_payout_paused' };
  }
  if (!['not_required', 'resolved'].includes(current.damage_review_status)) {
    return { ok: false, reason: 'damage_review_hold' };
  }
  if (current.stripe_dispute_id && !['won', 'warning_closed', 'prevented'].includes(String(current.stripe_dispute_status || '').toLowerCase())) {
    return { ok: false, reason: 'stripe_dispute_payout_hold' };
  }
  if (current.damage_review_status === 'resolved'
      && (!current.damage_claim_opened_at
        || !current.damage_reviewed_at
        || !String(current.damage_reviewed_by || '').trim()
        || String(current.damage_review_notes || '').trim().length < 10)) {
    return { ok: false, reason: 'damage_review_truth_incomplete' };
  }

  const cancellation = current.status === 'cancelled';
  const currentDueCents = easerPayoutDueCents(current);
  if (currentDueCents <= 0 || currentDueCents !== Number(expectedDueCents)) {
    return { ok: false, reason: 'canonical_payout_amount_changed' };
  }

  if (cancellation) {
    if (current.payment_status !== 'cancellation_fee_captured'
        || ['paid', 'transferred'].includes(current.cancellation_easer_payout_status)) {
      return { ok: false, reason: 'cancellation_payout_not_ready' };
    }
  } else {
    const refundAffected = ['partially_refunded', 'refunded'].includes(current.payment_status);
    const paymentReady = current.payment_status === 'captured'
      ? current.payout_review_status !== 'review_required'
      : refundAffected && current.payout_review_status === 'approved_full';
    if (!paymentReady) return { ok: false, reason: 'payment_or_payout_review_hold' };
    if (current.payout_review_status === 'approved_full'
        && (!current.payout_reviewed_at
          || !String(current.payout_reviewed_by || '').trim()
          || String(current.payout_review_notes || '').trim().length < 10)) {
      return { ok: false, reason: 'payout_review_truth_incomplete' };
    }
    if (current.evidence_requested_at) {
      const evidence = await evidenceHoldActive(sb, current);
      if (evidence.held) {
        return { ok: false, reason: evidence.error?.message || evidence.reason || 'evidence_hold' };
      }
    }
  }

  return { ok: true, current };
}

async function releaseReservedConnectPayout(sb, booking, operationKey) {
  try {
    const released = await releaseBookingFinancialOperation(sb, {
      bookingId: booking.id,
      operationKey,
    });
    if (!released) console.error(`release-payouts could not release unused reservation for ${booking.ref}`);
    return released;
  } catch (error) {
    console.error(`release-payouts reservation cleanup failed for ${booking.ref}:`, error?.message || error);
    return false;
  }
}

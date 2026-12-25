import {
  allocateCollectedTaxCents,
  computeBookingFinancialSummary,
  easerPayoutDueCents,
} from '../_source-of-truth.js';
import {
  loadRequiredCompletionPhotoCounts,
  summarizeCurrentCompletionPhotos,
} from '../booking/_completion-evidence.js';
import { normalizeOwnerOfflinePaymentMethod } from './_offline-payment.js';
import { payoutPauseHoldReason } from '../_payout-pause.js';
import { usesOwnerCreatedStripePayment } from '../_owner-easer.js';
import { OWED_REASON_LABELS, loadConnectReadiness, waitingForStripeFunds } from '../_easer-pay-in-stripe.js';
import { loadPayoutRouteHolds } from '../booking/_payout-route-hold.js';
import {
  crewPayoutRouteReady,
  crewProPayouts,
  crewProState,
  effectiveRouteHolds,
  perProRouteApplies,
} from '../booking/_crew-payout-route.js';
import { loadCrew, CREW_ROLE, CREW_PAYOUT_STATUS } from '../booking/_crew.js';

const RESOLVED_DISPUTE_STATUSES = new Set(['won', 'warning_closed', 'prevented']);

export function hasVerifiedOfflineOwnerPayment(booking = {}) {
  return String(booking.source || '').trim().toLowerCase() === 'owner_manual'
    && String(booking.payment_status || '').trim().toLowerCase() === 'offline_recorded'
    && booking.payment_collected === true
    && Boolean(booking.payment_collected_at)
    && String(booking.payment_collected_by || '').trim().length > 0
    && Boolean(normalizeOwnerOfflinePaymentMethod(booking.payment_method))
    && Number(booking.amount_charged ?? booking.total_price ?? 0) > 0;
}

export function deriveManualPayoutReadiness(booking, {
  paidOut = false,
  owed = 0,
  hasCurrentCompletionEvidence = false,
  // api/booking/_payout-route-hold.js: a helper on the job, or pay larger than
  // its source charge. Facts about the job, read by the caller.
  routeHolds = [],
} = {}) {
  if (paidOut) return { disposition: 'paid', holdReasons: [], holdCodes: [] };
  if (Number(owed || 0) <= 0) {
    return { disposition: 'not_payable', holdReasons: [], holdCodes: [] };
  }

  const payoutStatus = String((booking.status === 'cancelled'
    ? (booking.cancellation_easer_payout_status || booking.payout_status)
    : booking.payout_status) || '').toLowerCase();
  const validConnectTransfer = payoutStatus === 'transferred'
    && booking.payout_mode_snapshot === 'stripe_connect'
    && Boolean(booking.stripe_transfer_id)
    && booking.stripe_transfer_status === 'succeeded';
  if (validConnectTransfer) {
    return { disposition: 'transferred', holdReasons: [], holdCodes: [] };
  }

  const holdReasons = [];
  const holdCodes = [];
  const hold = (code, reason) => {
    holdCodes.push(code);
    holdReasons.push(reason);
  };
  const isCancellationEarning = booking.status === 'cancelled';
  const paymentStatus = String(booking.payment_status || '').toLowerCase();
  const disputeStatus = String(booking.stripe_dispute_status || '').toLowerCase();

  // First, so the owner's Payouts tab (which shows the first reason) names the
  // pause they placed rather than the payout rail.
  if (booking.payout_paused_at) {
    hold('owner_payout_paused', payoutPauseHoldReason(booking));
  }
  if (booking.status === 'completed' && booking.return_visit_required === true) {
    hold('return_visit_open', 'The booking still has unfinished return-visit work.');
  }
  if (!booking.assembler_id) hold('easer_not_assigned', 'No Easer is assigned to this earning.');
  if (payoutStatus !== 'pending') hold('payout_state_reconciliation', 'Payout state must be reconciled to pending.');
  if (booking.stripe_transfer_id) hold('stripe_transfer_exists', 'A Stripe Connect transfer already exists.');
  if (booking.payout_mode_snapshot !== 'manual') {
    hold(booking.payout_mode_snapshot === 'stripe_connect' ? 'stripe_connect_path' : 'payout_mode_missing', booking.payout_mode_snapshot === 'stripe_connect'
      ? 'This earning belongs to the Stripe Connect payout path.'
      : 'Manual payout mode is missing; apply migration 037 and reconcile the booking.');
  }

  if (isCancellationEarning) {
    if (paymentStatus !== 'cancellation_fee_captured') {
      hold('cancellation_payment_uncaptured', 'The customer cancellation fee is not captured.');
    }
  } else if (paymentStatus === 'captured') {
    // Standard completed-job payout path.
  } else if (String(booking.source || '').trim().toLowerCase() === 'owner_manual'
      && paymentStatus === 'offline_recorded'
      && Number(booking.refund_amount || 0) > 0) {
    const reviewComplete = booking.payout_review_status === 'approved_full'
      && !!booking.payout_reviewed_at
      && String(booking.payout_reviewed_by || '').trim().length > 0
      && String(booking.payout_review_notes || '').trim().length >= 10;
    if (!reviewComplete) hold('refund_review_incomplete', 'Refund-affected Easer earnings require a completed owner review.');
  } else if (hasVerifiedOfflineOwnerPayment(booking)) {
    // Owner-recorded completed work may be paid only after an audited offline
    // customer collection exists. This remains distinct from Stripe capture.
  } else if (['partially_refunded', 'refunded'].includes(paymentStatus)) {
    const reviewComplete = booking.payout_review_status === 'approved_full'
      && !!booking.payout_reviewed_at
      && String(booking.payout_reviewed_by || '').trim().length > 0
      && String(booking.payout_review_notes || '').trim().length >= 10;
    if (!reviewComplete) hold('refund_review_incomplete', 'Refund-affected Easer earnings require a completed owner review.');
  } else if (String(booking.source || '').trim().toLowerCase() === 'owner_manual'
      && paymentStatus === 'offline_recorded') {
    hold(
      'offline_payment_not_verified',
      'Record the offline customer payment as collected from the booking before paying the Easer.',
    );
  } else {
    hold('customer_payment_uncaptured', 'Customer funds are not captured.');
  }

  if (booking.damage_review_status === 'review_required') {
    hold('damage_review_open', 'The damage payout review is still open.');
  } else if (booking.damage_review_status === 'resolved') {
    const damageReviewComplete = !!booking.damage_claim_opened_at
      && !!booking.damage_reviewed_at
      && String(booking.damage_reviewed_by || '').trim().length > 0
      && String(booking.damage_review_notes || '').trim().length >= 10;
    if (!damageReviewComplete) hold('damage_review_incomplete', 'The damage review record is incomplete.');
  }

  if (booking.stripe_dispute_hold === true
      || (booking.stripe_dispute_id && !RESOLVED_DISPUTE_STATUSES.has(disputeStatus))) {
    hold('customer_dispute_open', 'Stripe reports an unresolved customer dispute on these funds.');
  }
  if (booking.financial_operation_key || booking.financial_reconciliation_required_at) {
    hold('financial_reconciliation_open', 'A financial operation or reconciliation hold is still open.');
  }
  if (!isCancellationEarning && booking.evidence_requested_at && !hasCurrentCompletionEvidence) {
    hold('completion_evidence_missing', 'The requested current-Easer completion photo is missing.');
  }
  for (const routeHold of Array.isArray(routeHolds) ? routeHolds : []) {
    if (routeHold?.code) hold(routeHold.code, routeHold.reason);
  }

  return {
    disposition: holdReasons.length ? 'on_hold' : 'pending',
    holdReasons,
    holdCodes,
  };
}

export async function loadLedgerFirstFinanceRows(sb, { from, to, assemblerId } = {}) {
  let bookings = null;

  let bookingsQuery = sb
    .from('bookings')
    .select('id, ref, is_test_booking, source, payment_method, stripe_payment_intent_id, payment_collected, payment_collected_at, payment_collected_by, status, created_at, completed_at, cancelled_at, date, service, customer_name, customer_email, assembler_id, assembler_name, assembler_tier, amount_charged, total_price, assembler_due, easer_bonus_cents, easer_bonus_added_at, easer_reimbursement_cents, easer_fee_pct_snapshot, review_reward_discount_cents, payout_status, payout_amount, paid_out_at, payout_mode_snapshot, payout_review_status, payout_reviewed_at, payout_reviewed_by, payout_review_notes, damage_review_status, damage_claim_opened_at, damage_reviewed_at, damage_reviewed_by, damage_review_notes, evidence_requested_at, job_started_at, return_visit_required, return_visit_date, return_visit_time, return_visit_remaining_scope, financial_operation_key, financial_reconciliation_required_at, stripe_transfer_id, stripe_transfer_status, stripe_transfer_created_at, stripe_balance_payment_intent_id, stripe_balance_amount_captured, stripe_bank_payout_status, stripe_bank_payout_id, stripe_bank_payout_paid_at, expected_bank_arrival_at, stripe_dispute_id, stripe_dispute_status, stripe_dispute_hold, platform_fee, platform_revenue, payment_status, refund_amount, tax_amount, stripe_fee, bundle_slug, assemblecash_earned_cents, assemblecash_redeemed_cents, gift_card_applied_cents, cancellation_fee, cancellation_easer_due_cents, cancellation_easer_payout_status, payout_paused_at, payout_pause_reason, payout_paused_by, payout_pause_category')
    .in('status', ['completed', 'cancelled']);

  if (assemblerId) bookingsQuery = bookingsQuery.eq('assembler_id', assemblerId);

  const firstAttempt = await bookingsQuery;
  if (firstAttempt.error) {
    const migrationError = new Error('Finance schema is incomplete. Apply all required migrations before using owner financial reports.');
    migrationError.code = 'MIGRATION_REQUIRED';
    migrationError.cause = firstAttempt.error;
    throw migrationError;
  }
  bookings = (firstAttempt.data || [])
    .filter(booking => booking.status === 'completed'
      || (booking.status === 'cancelled' && Number(booking.cancellation_easer_due_cents || 0) > 0))
    .filter(booking => isBookingInEventRange(booking, { from, to }));

  const financeBookings = bookings || [];
  const bookingIds = financeBookings.map(b => b.id).filter(Boolean);

  // Migration 141: which Connect payouts are waiting for Stripe funds. Read on
  // its own and never required, so a database without 141 (or a failed read)
  // still loads every earning; the owner label is then simply absent.
  const connectWaitingSince = await loadConnectWaitingSince(sb, financeBookings);

  // Owner-created bookings do not have the website checkout/capture flow.
  // Their payment-event ledger is financial truth; the quoted booking total
  // must never be counted as revenue merely because the job says completed.
  const ownerManualPaymentByBooking = new Map();
  const ownerManualBookingIds = financeBookings
    .filter(booking => booking.source === 'owner_manual' && !usesOwnerCreatedStripePayment(booking))
    .map(booking => booking.id)
    .filter(Boolean);
  if (ownerManualBookingIds.length) {
    const { data: manualEvents, error: manualEventsError } = await sb
      .from('owner_manual_payment_events')
      .select('booking_id, amount_cents, refunded_cents, processing_fee_cents, payment_method')
      .in('booking_id', ownerManualBookingIds);
    if (manualEventsError) {
      const migrationError = new Error('Owner-manual payment ledger is unavailable. Apply all required migrations before using owner financial reports.');
      migrationError.code = 'MIGRATION_REQUIRED';
      migrationError.cause = manualEventsError;
      throw migrationError;
    }
    for (const bookingId of ownerManualBookingIds) {
      ownerManualPaymentByBooking.set(bookingId, {
        eventCount: 0,
        gross: 0,
        refunded: 0,
        processingFee: 0,
      });
    }
    for (const event of manualEvents || []) {
      const truth = ownerManualPaymentByBooking.get(event.booking_id);
      if (!truth) continue;
      truth.eventCount += 1;
      truth.gross += Number(event.amount_cents || 0);
      truth.refunded += Number(event.refunded_cents || 0);
      truth.processingFee += Number(event.processing_fee_cents || 0);
    }
  }

  const evidenceRequiredBookings = financeBookings.filter(booking =>
    booking.status === 'completed' && booking.evidence_requested_at);
  const currentEvidenceBookingIds = new Set();
  if (evidenceRequiredBookings.length) {
    const evidenceBookingIds = evidenceRequiredBookings.map(booking => booking.id);
    const { data: evidenceRows, error: evidenceError } = await sb
      .from('booking_evidence')
      .select('booking_id, evidence_type, uploaded_by, uploaded_on_behalf_of, created_at')
      .in('booking_id', evidenceBookingIds)
      .eq('evidence_type', 'completion_photo');
    if (evidenceError) throw evidenceError;
    const requiredCounts = await loadRequiredCompletionPhotoCounts(sb, evidenceBookingIds);
    const rowsByBooking = new Map();
    (evidenceRows || []).forEach(row => {
      if (!rowsByBooking.has(row.booking_id)) rowsByBooking.set(row.booking_id, []);
      rowsByBooking.get(row.booking_id).push(row);
    });
    for (const booking of evidenceRequiredBookings) {
      const summary = summarizeCurrentCompletionPhotos(
        rowsByBooking.get(booking.id) || [],
        booking,
        requiredCounts.get(booking.id),
        { acceptSuppliedOnBehalf: true },
      );
      if (summary.satisfied) currentEvidenceBookingIds.add(booking.id);
    }
  }

  // Only an earning still waiting to be paid can be held for its route. A crew
  // job part-way through being paid ('partial') still is.
  const routeHoldsByBooking = await loadPayoutRouteHolds(sb, financeBookings.filter(b =>
    b.status === 'completed' && ['pending', 'partial'].includes(String(b.payout_status || '').toLowerCase()) && !b.stripe_transfer_id));
  // Migration 151: on the Connect rail a crew job is then paid one pro at a
  // time by the hourly run, so its helper is a route rather than a hold.
  const routeReady = routeHoldsByBooking.size ? (await crewPayoutRouteReady(sb)) === true : false;

  // Who else is on each completed job (api/booking/_crew.js). A row here
  // describes the lead's earning; a helper's pay is carried beside it, so the
  // owner's totals count everyone on the job and the lead is never shown a
  // helper's pay as their own. A failed read leaves the job as one-pro here;
  // its payout is still held for its route (loadPayoutRouteHolds is strict).
  let crewByBooking = new Map();
  try {
    crewByBooking = await loadCrew(financeBookings.filter(b => b.status === 'completed').map(b => b.id), { sb });
  } catch (crewError) {
    console.error('[finance-ledger] crew read failed:', crewError?.message || crewError);
  }

  let ledgerRows = [];
  if (bookingIds.length) {
    const { data, error } = await sb
      .from('payout_ledger')
      .select('booking_id, assembler_id, payout_amount, platform_revenue, amount_charged, assembler_due, payout_method, payout_notes, recorded_by, recorded_at')
      .in('booking_id', bookingIds)
      .order('recorded_at', { ascending: false });
    if (error) throw error;
    ledgerRows = data || [];
  }

  const ledgerRowsByBooking = new Map();
  for (const row of ledgerRows) {
    const id = row.booking_id;
    if (!id) continue;
    if (!ledgerRowsByBooking.has(id)) ledgerRowsByBooking.set(id, []);
    ledgerRowsByBooking.get(id).push(row);
  }
  const bookingById = new Map(financeBookings.map(b => [b.id, b]));
  // Whether each pro on a job paid one pro at a time can take a transfer, so
  // the owner is never told a pro's pay sends automatically when the hourly
  // run will skip them.
  const connectByPro = routeReady
    ? await loadConnectReadiness(sb, [...new Set(financeBookings.filter(b => b.status === 'completed' && routeHoldsByBooking.has(b.id))
      .flatMap(b => [b.assembler_id, ...(crewByBooking.get(b.id) || []).map(r => r.easer_id)]).filter(Boolean))])
    : new Map();
  const crewFacts = new Map();
  for (const b of financeBookings) {
    const crew = crewByBooking.get(b.id) || [];
    const helpers = crew.filter(r => r.role === CREW_ROLE.HELPER && !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID);
    const crewIds = new Set(crew.map(r => r.easer_id));
    const rowsForBooking = ledgerRowsByBooking.get(b.id) || [];
    crewFacts.set(b.id, {
      helperIds: new Set(helpers.map(r => r.easer_id)),
      helperCount: helpers.length,
      helperDueCents: helpers.reduce((sum, r) => sum + Math.max(0, Number(r.due_cents || 0)), 0),
      helperOwedCents: helpers.filter(r => r.payout_status !== CREW_PAYOUT_STATUS.PAID)
        .reduce((sum, r) => sum + Math.max(0, Number(r.due_cents || 0)), 0),
      helperPaidCents: rowsForBooking.filter(r => r.assembler_id && r.assembler_id !== b.assembler_id)
        .reduce((sum, r) => sum + Math.max(0, Number(r.payout_amount || 0)), 0),
      // Each pro recorded on their own (record_crew_payout): one ledger row per
      // person on the job, never a duplicate.
      crewLedger: rowsForBooking.length > 1 && rowsForBooking.every(r => r.assembler_id && crewIds.has(r.assembler_id)),
    });
  }

  // The lead's ledger row is the booking's row. A one-pro job has only that.
  const ledgerByBooking = new Map();
  const duplicateLedgerCounts = new Map();
  for (const [id, rowsForBooking] of ledgerRowsByBooking) {
    const lead = bookingById.get(id)?.assembler_id;
    // A helper's row is never the lead's: a crew job whose lead is unpaid has
    // no row of its own here, whatever else was recorded.
    const helperIds = crewFacts.get(id)?.helperIds || new Set();
    const own = rowsForBooking.find(r => lead && r.assembler_id === lead)
      || (crewFacts.get(id)?.crewLedger ? null : rowsForBooking.find(r => !r.assembler_id || !helperIds.has(r.assembler_id)))
      || null;
    if (own) ledgerByBooking.set(id, own);
    if (!crewFacts.get(id)?.crewLedger) duplicateLedgerCounts.set(id, rowsForBooking.length);
  }

  const rows = financeBookings.map(b => {
    const isCancellationEarning = b.status === 'cancelled';
    const ownerManualOffline = b.source === 'owner_manual' && !usesOwnerCreatedStripePayment(b);
    const ledger = ledgerByBooking.get(b.id) || null;
    const ownerManualTruth = ownerManualOffline
      ? ownerManualPaymentByBooking.get(b.id)
      : null;
    const hasOwnerManualEvents = Number(ownerManualTruth?.eventCount || 0) > 0;
    const legacyOwnerManualCharged = ownerManualOffline && hasVerifiedOfflineOwnerPayment(b)
      ? Number(b.amount_charged ?? b.total_price ?? 0)
      : 0;
    const charged = ledger
      ? Number(ledger.amount_charged || 0)
      : Number(isCancellationEarning
        ? (b.cancellation_fee || b.amount_charged || 0)
        : ownerManualOffline
          ? (hasOwnerManualEvents ? ownerManualTruth.gross : legacyOwnerManualCharged)
          : (b.amount_charged || b.total_price || 0));
    const refund = Number(ownerManualOffline && hasOwnerManualEvents
      ? ownerManualTruth.refunded
      : (b.refund_amount || 0));
    const canonicalDue = easerPayoutDueCents(b);
    // Repays an approved cost: paid to the Easer, never counted as earnings.
    const reimbursementCents = isCancellationEarning ? 0 : Math.max(0, Number(b.easer_reimbursement_cents || 0));
    const payoutStatus = isCancellationEarning
      ? (b.cancellation_easer_payout_status || b.payout_status)
      : b.payout_status;

    const paidOut = !!ledger || payoutStatus === 'paid';
    const payoutAmount = ledger
      ? Number(ledger.payout_amount || 0)
      : Number(b.payout_amount || (paidOut ? canonicalDue : 0) || 0);

    const owed = ledger
      ? Number(ledger.payout_amount || 0)
      : canonicalDue;

    const isRefunded = ['refunded', 'partially_refunded'].includes(b.payment_status) || refund > 0;
    const crew = crewFacts.get(b.id) || { helperCount: 0, helperDueCents: 0, helperOwedCents: 0, helperPaidCents: 0 };
    const crewJob = crew.helperCount > 0;
    const rawRouteHolds = routeHoldsByBooking.get(b.id) || [];
    const perProAuto = routeReady && b.payout_mode_snapshot === 'stripe_connect' && perProRouteApplies(rawRouteHolds);
    const readinessRaw = deriveManualPayoutReadiness(b, {
      paidOut,
      owed,
      hasCurrentCompletionEvidence: !b.evidence_requested_at || currentEvidenceBookingIds.has(b.id),
      routeHolds: effectiveRouteHolds(b, rawRouteHolds, { routeReady }),
    });
    // 'partial' is a crew job part-way through being paid, not a payout state
    // to reconcile.
    const partialCrew = crewJob && String(payoutStatus || '').toLowerCase() === 'partial';
    const payoutReadiness = partialCrew
      ? (() => {
        const keep = readinessRaw.holdCodes.map((code, i) => ({ code, reason: readinessRaw.holdReasons[i] }))
          .filter(h => h.code !== 'payout_state_reconciliation');
        return {
          disposition: readinessRaw.disposition === 'on_hold' && !keep.length ? 'pending' : readinessRaw.disposition,
          holdCodes: keep.map(h => h.code),
          holdReasons: keep.map(h => h.reason),
        };
      })()
      : readinessRaw;
    const connectRailPending = b.payout_mode_snapshot === 'stripe_connect'
      && (payoutStatus === 'pending' || (perProAuto && payoutStatus === 'partial'))
      && payoutReadiness.disposition === 'on_hold'
      && payoutReadiness.holdCodes.length > 0
      && payoutReadiness.holdCodes.every(code => code === 'stripe_connect_path');
    const payoutDisposition = connectRailPending ? 'pending' : payoutReadiness.disposition;
    // Owner words only. The Easer's screen keeps "Pending" (api/assembler/_earnings.js).
    const waitingSince = connectWaitingSince.get(b.id) || null;
    const ownerPayoutLabel = connectRailPending && waitingSince
      ? OWED_REASON_LABELS.waiting_funds
      : null;
    const legacyDerived = !ledger;

    // Sales tax is a pass-through liability owed to the state — NOT platform revenue.
    // Exclude it from platform revenue so the books reconcile to true operating profit.
    const allocatedTaxCents = ownerManualOffline && hasOwnerManualEvents
      ? allocateCollectedTaxCents({
        invoiceTotalCents: b.total_price,
        invoiceTaxCents: b.tax_amount,
        grossCollectedCents: charged,
      })
      : b.tax_amount;
    const financial = computeBookingFinancialSummary({
      amountChargedCents: charged,
      totalPriceCents: ownerManualOffline ? 0 : b.total_price,
      giftCardAppliedCents: ownerManualOffline || isCancellationEarning ? 0 : (b.gift_card_applied_cents || 0),
      refundAmountCents: refund,
      taxAmountCents: isCancellationEarning ? 0 : allocatedTaxCents,
      stripeFeeCents: ownerManualOffline && hasOwnerManualEvents
        ? ownerManualTruth.processingFee
        : b.stripe_fee,
      // A crew job's Easer cost is everyone on it: the lead's pay and each
      // helper's row, counted from what is owed until every pro is recorded.
      assemblerDueCents: Math.max(0, owed - reimbursementCents) + (crewJob ? crew.helperDueCents : 0),
      payoutAmountCents: crewJob
        ? (String(payoutStatus || '').toLowerCase() === 'paid' ? payoutAmount + crew.helperPaidCents : 0)
        : (paidOut ? payoutAmount : 0),
      easerReimbursementCents: reimbursementCents,
    });

    return {
      bookingId: b.id,
      status: b.status,
      // Carried, never filtered here: an Easer's own earnings must reflect the
      // work they actually did, flag or not. Business metrics exclude these;
      // see financial-dashboard.js.
      isTestBooking: b.is_test_booking === true,
      eventType: isCancellationEarning ? 'cancellation_earnings' : 'completed_job',
      eventAt: isCancellationEarning ? b.cancelled_at : b.completed_at,
      ref: b.ref,
      createdAt: b.created_at,
      completedAt: b.completed_at,
      // Paired with completedAt this is how long the work actually took.
      // Already selected above; it was simply never carried to the dashboard.
      jobStartedAt: b.job_started_at,
      cancelledAt: b.cancelled_at,
      date: b.date,
      returnVisitRequired: b.return_visit_required === true,
      returnVisitDate: b.return_visit_date || null,
      returnVisitTime: b.return_visit_time || null,
      returnVisitRemainingScope: b.return_visit_remaining_scope || null,
      service: b.service,
      customerName: b.customer_name,
      customerEmail: b.customer_email,
      assemblerId: b.assembler_id,
      assemblerName: b.assembler_name,
      assemblerTier: b.assembler_tier,
      paymentStatus: b.payment_status,
      payoutStatus,
      payoutMode: b.payout_mode_snapshot || null,
      payoutReviewStatus: b.payout_review_status || 'not_required',
      payoutReviewedAt: b.payout_reviewed_at || null,
      payoutReviewNotes: b.payout_review_notes || null,
      payoutDisposition,
      payoutHoldReasons: connectRailPending ? [] : payoutReadiness.holdReasons,
      payoutHoldCodes: connectRailPending ? [] : payoutReadiness.holdCodes,
      ownerPayoutLabel,
      connectWaitingSince: waitingSince,
      // The ground of an owner pause; the Easer's Payouts screen states it.
      payoutPauseCategory: b.payout_paused_at ? (b.payout_pause_category || null) : null,
      cancellationEarnings: isCancellationEarning,
      bundleSlug: b.bundle_slug || null,
      assemblecashEarnedCents: Number(b.assemblecash_earned_cents || 0),
      assemblecashRedeemedCents: Number(b.assemblecash_redeemed_cents || 0),
      charged,
      refund,
      netCharged: financial.netChargedCents,
      // The card charge after refunds plus any gift card applied: the amount
      // sales tax and the Easer's split are figured on (migration 127).
      netCollected: financial.netChargedCents + financial.giftCardAppliedCents,
      paidOut,
      payoutAmount,
      owed,
      // Part of payoutAmount/owed that repays an approved cost, not earnings.
      reimbursementCents,
      // Part of payoutAmount/owed that is the owner's bonus (migration 085).
      // A cancellation pays no bonus (easerPayoutDueCents).
      easerBonusCents: isCancellationEarning ? 0 : Math.max(0, Number(b.easer_bonus_cents || 0)),
      // The helpers on a crew job, beside the lead's earning above. Owner
      // totals add them (summarizeFinanceRows); the lead's own view does not.
      crewHelperCount: crew.helperCount,
      crewHelperOwedCents: crewJob ? crew.helperOwedCents : 0,
      crewHelperPaidCents: crewJob ? crew.helperPaidCents : 0,
      // Paid one pro at a time by the hourly run (migration 151).
      crewPerProAuto: perProAuto,
      // Each pro on a job paid one pro at a time: their amount, where it comes
      // from, the transfer, and what happens next (crewProState).
      crewPros: (crewJob || rawRouteHolds.length) && b.status === 'completed'
        ? crewProPayouts(b, crewByBooking.get(b.id) || [], { splitBoost: routeReady, ledger: ledgerRowsByBooking.get(b.id) || [] }).map(p => ({
          easerId: p.easerId,
          role: p.role,
          amountCents: p.amountCents,
          bonusCents: p.bonusCents,
          paid: p.paid,
          transferStatus: p.row?.transfer_status || null,
          stripeTransferId: p.row?.stripe_transfer_id || null,
          sourceChargeId: p.row?.source_charge_id || null,
          waitingReason: p.row?.transfer_last_error || null,
          ...crewProState(p, { routeReady, connectMode: b.payout_mode_snapshot === 'stripe_connect', connectReady: connectByPro.has(p.easerId) ? connectByPro.get(p.easerId) : null }),
        }))
        : null,
      paidOutAt: b.paid_out_at || ledger?.recorded_at || null,
      // How the lead's own ledger row was paid. 'stripe_connect' is a per-pro
      // transfer (151): a transfer, not a bank payout (api/assembler/_earnings.js).
      ledgerPayoutMethod: ledger?.payout_method || null,
      stripeTransferStatus: b.stripe_transfer_status || null,
      stripeTransferCreatedAt: b.stripe_transfer_created_at || null,
      stripeBankPayoutStatus: b.stripe_bank_payout_status || null,
      stripeBankPayoutPaidAt: b.stripe_bank_payout_paid_at || null,
      // Set once Stripe creates the bank payout (stripe-webhook payout.created,
      // migration 032): expectedBankArrivalAt is then Stripe's date, not our estimate.
      stripeBankPayoutId: b.stripe_bank_payout_id || null,
      // When a Connect payout should reach the Easer's bank (migration 086):
      // our estimate at transfer time, replaced by Stripe's arrival_date once
      // Stripe creates the bank payout. The Easer's Payouts page shows it.
      expectedBankArrivalAt: b.expected_bank_arrival_at || null,
      source: b.source || null,
      paymentMethod: b.payment_method || null,
      paymentCollected: b.payment_collected === true,
      paymentCollectedAt: b.payment_collected_at || null,
      taxCollected: financial.taxCollectedCents,
      stripeFee: financial.processingFeeCents,
      stripeFeeIsActual: financial.processingFeeIsActual,
      // Platform gross profit — ONE definition shared across all finance surfaces:
      // revenue (net of refunds) MINUS Easer payout, sales tax (pass-through), and Stripe fee.
      platformRevenue: financial.platformGrossCents,
      isRefunded,
      hasLedger: !!ledger,
      legacyDerived,
      ledger,
    };
  });

  const mismatched = [];
  for (const row of rows) {
    if (!row.ledger) continue;
    const booking = bookingById.get(row.bookingId);
    if (!booking) continue;

    const bookingAmountCharged = Number(booking.status === 'cancelled'
      ? (booking.cancellation_fee || booking.amount_charged || 0)
      : (booking.amount_charged || booking.total_price || 0));
    const bookingPayout = Number(booking.payout_amount || 0);
    const bookingPlatform = Number(booking.platform_revenue || 0);

    // A crew job is recorded one pro at a time. Until the last is recorded it
    // is 'partial' and the booking's totals are not yet written; once it is
    // paid they are the sums of its ledger rows (record_crew_payout, 150).
    const facts = crewFacts.get(row.bookingId);
    const perPro = Boolean(facts?.crewLedger || facts?.helperCount);
    if (perPro && row.payoutStatus === 'partial') continue;
    const allRows = ledgerRowsByBooking.get(row.bookingId) || [row.ledger];
    const ledgerPayout = perPro
      ? allRows.reduce((sum, r) => sum + Number(r.payout_amount || 0), 0)
      : Number(row.ledger.payout_amount || 0);
    const ledgerPlatform = perPro
      ? allRows.reduce((sum, r) => sum + Number(r.platform_revenue || 0), 0)
      : Number(row.ledger.platform_revenue || 0);

    const mismatch =
      row.payoutStatus !== 'paid' ||
      bookingPayout !== ledgerPayout ||
      bookingPlatform !== ledgerPlatform ||
      bookingAmountCharged !== Number(row.ledger.amount_charged || 0);

    if (mismatch) mismatched.push(row.ref);
  }

  const duplicateBookingIds = Array.from(duplicateLedgerCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  return {
    rows,
    reconciliation: {
      financialRows: rows.length,
      completedRows: rows.filter(row => row.status === 'completed').length,
      cancellationEarningRows: rows.filter(row => row.cancellationEarnings).length,
      ledgerRows: ledgerRows.length,
      ledgerBackedRows: rows.filter(r => r.hasLedger).length,
      legacyRows: rows.filter(r => r.legacyDerived).length,
      mismatchedCount: mismatched.length,
      mismatchedRefs: mismatched.slice(0, 25),
      duplicateLedgerBookingCount: duplicateBookingIds.length,
      duplicateLedgerBookingIds: duplicateBookingIds,
    },
  };
}

async function loadConnectWaitingSince(sb, financeBookings) {
  const out = new Map();
  const ids = financeBookings
    .filter(b => b.payout_mode_snapshot === 'stripe_connect' && b.payout_status === 'pending' && !b.stripe_transfer_id)
    .map(b => b.id)
    .filter(Boolean);
  if (!ids.length) return out;
  try {
    const { data, error } = await sb.from('bookings')
      .select('id, connect_transfer_waiting_since, connect_transfer_last_error')
      .in('id', ids)
      .not('connect_transfer_waiting_since', 'is', null);
    if (error) return out;
    // A refusal for any other reason is not a wait for funds.
    for (const row of data || []) if (waitingForStripeFunds(row)) out.set(row.id, row.connect_transfer_waiting_since);
  } catch { /* the label is optional; the earning is not */ }
  return out;
}

export function classifyOutstandingPayout(row = {}) {
  if (row.payoutDisposition === 'on_hold') return 'on_hold';
  if (!['pending', 'transferred'].includes(row.payoutDisposition)) return null;
  return row.payoutMode === 'stripe_connect' ? 'connect_pending' : 'payable';
}

export function summarizeFinanceRows(rows) {
  let completedJobs = 0;
  let cancellationEarningEvents = 0;
  let paidOutJobs = 0;
  let pendingJobs = 0;
  let heldJobs = 0;
  let totalCharged = 0;
  let totalPaidOut = 0;
  let totalPlatformRevenue = 0;
  let pendingPayouts = 0;
  let heldPayouts = 0;
  let payablePayouts = 0;
  let connectPendingPayouts = 0;
  let totalTaxCollected = 0;
  let totalStripeFees = 0;
  let stripeFeesAllActual = true;

  for (const row of rows || []) {
    if (row.status === 'completed') completedJobs++;
    if (row.cancellationEarnings) cancellationEarningEvents++;
    totalCharged += Number(row.netCharged || 0);
    totalTaxCollected += Number(row.taxCollected || 0);
    totalStripeFees += Number(row.stripeFee || 0);
    if (!row.stripeFeeIsActual) stripeFeesAllActual = false;

    if (row.paidOut) {
      paidOutJobs++;
      totalPaidOut += Number(row.payoutAmount || 0);
    } else if (['pending', 'transferred'].includes(row.payoutDisposition) && Number(row.owed || 0) > 0) {
      pendingJobs++;
      pendingPayouts += Number(row.owed || 0);
      if (classifyOutstandingPayout(row) === 'connect_pending') connectPendingPayouts += Number(row.owed || 0);
      else payablePayouts += Number(row.owed || 0);
    } else if (row.payoutDisposition === 'on_hold' && Number(row.owed || 0) > 0) {
      heldJobs++;
      heldPayouts += Number(row.owed || 0);
      // A hold is still a potential contractor liability and must remain in
      // the owner's reserve total until explicitly reviewed.
      pendingPayouts += Number(row.owed || 0);
    }

    // A crew job's helpers: owed beside the lead and held until each one is
    // recorded (crew_payout_route_pending), or already paid.
    // With migration 151 on the Connect rail they are sent by the hourly run,
    // so they wait with the Connect payouts rather than in the held total.
    const helperOwed = Number(row.crewHelperOwedCents || 0);
    if (helperOwed > 0) {
      if (row.crewPerProAuto) connectPendingPayouts += helperOwed;
      else heldPayouts += helperOwed;
      pendingPayouts += helperOwed;
    }
    totalPaidOut += Number(row.crewHelperPaidCents || 0);

    totalPlatformRevenue += Number(row.platformRevenue || 0);
  }

  return {
    completedJobs,
    cancellationEarningEvents,
    paidOutJobs,
    pendingJobs,
    heldJobs,
    totalCharged,
    totalPaidOut,
    totalPlatformRevenue,
    totalTaxCollected,
    totalStripeFees,
    stripeFeesAllActual,
    pendingPayouts,
    heldPayouts,
    payablePayouts,
    connectPendingPayouts,
  };
}

function isBookingInEventRange(booking, { from, to } = {}) {
  const eventAt = booking.status === 'cancelled' ? booking.cancelled_at : booking.completed_at;
  const eventMs = new Date(eventAt || booking.date || booking.created_at || 0).getTime();
  if (!Number.isFinite(eventMs)) return false;

  if (from) {
    const fromMs = new Date(from).getTime();
    if (Number.isFinite(fromMs) && eventMs < fromMs) return false;
  }
  if (to) {
    const toText = String(to);
    const toMs = new Date(/^\d{4}-\d{2}-\d{2}$/.test(toText) ? `${toText}T23:59:59.999Z` : toText).getTime();
    if (Number.isFinite(toMs) && eventMs > toMs) return false;
  }
  return true;
}

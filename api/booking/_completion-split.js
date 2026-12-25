import { computeBookingSplitFromSnapshot, sameDaySplitParts, easerPayoutDueCents } from '../_source-of-truth.js';
import { capturedChangeOrderTaxCents } from './_change-orders.js';
import { loadCrew, laborPoolCents, splitBoostByShares, CREW_ROLE, CREW_PAYOUT_STATUS } from './_crew.js';
import { logActivity } from './_activity.js';

/**
 * THE completion split. Both completion paths (the Easer's,
 * api/booking/assembler-complete.js, and the owner's, api/booking/complete.js)
 * divide the captured money here, so the two can never disagree about what the
 * lead is owed.
 *
 * Two facts the split did not know before:
 *
 * 1. Change-order tax. A change order is its own PaymentIntent, captured with
 *    the job and added to amount_charged, but its tax was never added to the
 *    tax the split subtracts. The split then treated the change order's sales
 *    tax as revenue: 70% of it went to Easer pay and 30% to the platform fee,
 *    and the tax report under-stated what is owed to the state. The tax from
 *    the change orders captured in this pass is added to the booking's tax
 *    here, and written to bookings.tax_amount so every reader after completion
 *    (tax report, finance ledger, receipt, payment summary) sees the real tax.
 *
 * 2. Helpers. On a crew job the split's Easer share is the WHOLE labor pool.
 *    assembler_due is the lead's payout, so it is the pool minus what the
 *    helpers are owed, and the lead's crew row is written to match.
 *
 * A booking with no captured change order and no helper produces exactly the
 * numbers it always did (scripts/test-checkpoint3-financial-truth.mjs).
 *
 * @param {object}  args
 * @param {object}  args.booking                  The booking as loaded before completion.
 * @param {number}  args.amountChargedCents       Everything captured, change orders included.
 * @param {number}  args.feePct                   The Easer fee snapshot.
 * @param {Array}   [args.capturedChangeOrderRows] Rows captured in this pass (captureOrRecoverBookingPayment).
 * @param {Array}   [args.crew]                   Active crew rows (loadCompletionCrew).
 * @param {boolean} [args.applySameDay]           The Easer path applies the same-day layer; the owner path never has.
 */
export function computeCompletionSplit({
  booking,
  amountChargedCents,
  feePct,
  capturedChangeOrderRows = [],
  crew = [],
  applySameDay = false,
} = {}) {
  const baseTaxCents = Number(booking?.tax_amount || 0);
  const changeOrderTaxCents = (Array.isArray(capturedChangeOrderRows) ? capturedChangeOrderRows : [])
    .reduce((sum, row) => sum + capturedChangeOrderTaxCents(row), 0);
  const effectiveTaxCents = baseTaxCents + changeOrderTaxCents;

  const sameDay = applySameDay ? sameDaySplitParts(booking) : null;
  const split = computeBookingSplitFromSnapshot({
    amountChargedCents: sameDay ? amountChargedCents - sameDay.grossCents : amountChargedCents,
    taxCents: sameDay ? (booking.tax_amount || 0) + changeOrderTaxCents - sameDay.taxCents : (booking.tax_amount || 0) + changeOrderTaxCents,
    feePct,
    assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
    reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
    giftCardAppliedCents: booking.gift_card_applied_cents || 0,
  });
  if (sameDay) {
    // The same-day fee rides on top of the standard split (additive layer).
    split.platformFeeCents += sameDay.platformExtra;
    split.assemblerDueCents += sameDay.bonusCents;
  }

  const helpers = activeHelpers(crew);
  const helperDueCents = helpers.reduce((sum, row) => sum + Math.max(0, Number(row.due_cents) || 0), 0);
  const poolCents = split.assemblerDueCents;
  const leadDueCents = helpers.length ? Math.max(0, poolCents - helperDueCents) : poolCents;

  return {
    split,
    sameDay,
    feePct: split.feePct,
    platformFeeCents: split.platformFeeCents,
    poolCents,
    assemblerDueCents: leadDueCents,
    helperDueCents,
    helperCount: helpers.length,
    // Helpers promised more than the job's pool. Never negative pay: the lead
    // is owed 0 and the shortfall is surfaced for the owner to resolve.
    helperOverPoolCents: Math.max(0, helperDueCents - poolCents),
    baseTaxCents,
    changeOrderTaxCents,
    effectiveTaxCents,
  };
}

/**
 * Fields completion adds to its booking update. Empty unless a change order
 * was captured, so every other booking's update is exactly what it was.
 */
export function completionTaxPatch(result) {
  return result?.changeOrderTaxCents > 0 ? { tax_amount: result.effectiveTaxCents } : {};
}

/** The booking as the receipt must see it: with the tax actually charged. */
export function bookingForReceipt(booking, result) {
  return result?.changeOrderTaxCents > 0 ? { ...booking, tax_amount: result.effectiveTaxCents } : booking;
}

export function activeHelpers(crew) {
  return (Array.isArray(crew) ? crew : []).filter(row => row
    && row.role === CREW_ROLE.HELPER
    && !row.removed_at
    && row.payout_status !== CREW_PAYOUT_STATUS.VOID);
}

/**
 * What each pro on a completed job is paid: the one answer read by the owner's
 * crew panel (api/booking/list.js) and "Record payout for this pro"
 * (api/owner/_crew-payout.js), so the amount on the row is the amount recorded.
 *
 * A helper is paid their crew row. The lead is paid their share plus the job
 * boost and any approved reimbursement (easerPayoutDueCents). The share is
 * bookings.assembler_due, which completion writes as the pool less the
 * helpers. A job completed before that rule, whose lead has no crew row, still
 * carries the whole pool in assembler_due; its share is capped at the pool
 * less the helpers, so the lead and the helpers together never exceed it.
 *
 * splitBoost (migration 151, api/booking/_crew-payout-route.js): the Job Boost
 * is divided between the pros in the same proportions as their shares
 * (splitBoostByShares). Without it the whole boost rides on the lead, which is
 * what record_crew_payout before 151 requires. Only the pros on the job when
 * the boost was set share it (boostShareEligible): each of them was told their
 * part then (api/owner/easer-bonus.js), and a helper who joined later was told
 * of none.
 *
 * ledger (payout_ledger rows for this booking: assembler_id, payout_amount):
 * a pro already recorded keeps the part of the boost their record took, and
 * the pros still owed share what is left, so the boost is paid once in total
 * whatever rules an earlier record was made under (the whole boost on the
 * lead before 151, or none on a helper). Every reader that decides or shows
 * an amount for a pro still owed passes it.
 *
 * Returns { lead, helpers, leadRowMissing, shareCapped } where lead and each
 * helper are { easerId, role, row, shareCents, bonusCents, reimbursementCents,
 * payableCents, paid, reviewHold }. reviewHold: a job with a helper whose lead
 * has no crew row (completed before migration 150). The lead's share is then a
 * cap, not a recorded figure, so nobody on it is paid automatically; the owner
 * checks the split and pays each pro (backlog CREW-LEGACY-COMPLETED-REVIEW).
 */
export function crewPayable(booking, crew, { splitBoost = false, ledger = null } = {}) {
  const rows = (Array.isArray(crew) ? crew : []).filter(r => r && !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID);
  const helpers = activeHelpers(rows);
  const helperDueCents = helpers.reduce((sum, r) => sum + Math.max(0, Number(r.due_cents) || 0), 0);
  const leadId = booking?.assembler_id || null;
  const leadRow = leadId ? rows.find(r => r.easer_id === leadId && r.role === CREW_ROLE.LEAD) || null : null;
  const recordedShare = Math.max(0, Math.round(Number(booking?.assembler_due) || 0));
  let shareCents = recordedShare;
  let shareCapped = false;
  if (!leadRow && helpers.length) {
    const ceiling = Math.max(0, laborPoolCents(booking) - helperDueCents);
    if (ceiling < recordedShare) { shareCents = ceiling; shareCapped = true; }
  }
  const leadExtraCents = Math.max(0, easerPayoutDueCents(booking) - recordedShare);
  const bonusCents = Math.max(0, Math.round(Number(booking?.easer_bonus_cents) || 0));
  const reimbursementCents = Math.max(0, leadExtraCents - bonusCents);
  const shares = [
    ...(leadId ? [{ easerId: leadId, role: CREW_ROLE.LEAD, shareCents }] : []),
    ...helpers.filter(r => boostShareEligible(r, booking))
      .map(r => ({ easerId: r.easer_id, role: CREW_ROLE.HELPER, shareCents: Math.max(0, Number(r.due_cents) || 0) })),
  ];
  const boost = splitBoost && helpers.length ? splitBoostByShares(bonusCents, shares) : null;
  if (boost && Array.isArray(ledger)) {
    settleBoostAgainstLedger(boost, {
      bonusCents,
      reimbursementCents,
      ledger,
      lead: leadId ? { easerId: leadId, dueCents: leadRow ? Math.max(0, Number(leadRow.due_cents) || 0) : shareCents } : null,
      helpers: helpers.map(r => ({ easerId: r.easer_id, dueCents: Math.max(0, Number(r.due_cents) || 0), eligible: boostShareEligible(r, booking) })),
    });
  }
  const leadBonus = boost ? boost.get(leadId) || 0 : leadExtraCents - reimbursementCents;
  const reviewHold = Boolean(leadId && !leadRow && helpers.length);
  const lead = leadId ? {
    easerId: leadId,
    role: CREW_ROLE.LEAD,
    row: leadRow,
    shareCents,
    bonusCents: leadBonus,
    reimbursementCents,
    payableCents: shareCents + leadBonus + reimbursementCents,
    paid: leadRow?.payout_status === CREW_PAYOUT_STATUS.PAID,
    reviewHold,
  } : null;
  return {
    lead,
    helpers: helpers.map(r => {
      const share = Math.max(0, Number(r.due_cents) || 0);
      const bonus = boost ? boost.get(r.easer_id) || 0 : 0;
      return {
        easerId: r.easer_id,
        role: CREW_ROLE.HELPER,
        row: r,
        shareCents: share,
        bonusCents: bonus,
        reimbursementCents: 0,
        payableCents: share + bonus,
        paid: r.payout_status === CREW_PAYOUT_STATUS.PAID,
        reviewHold,
      };
    }),
    leadRowMissing: Boolean(leadId && !leadRow),
    shareCapped,
  };
}

/**
 * Pure. Whether a helper shares the Job Boost: they were on the job when it
 * was set. A boost set before a helper joined stays with the pros who were
 * told of it. When either time is unknown the helper shares it.
 */
export function boostShareEligible(row, booking) {
  const boostAt = Date.parse(booking?.easer_bonus_added_at || '');
  const joinedAt = Date.parse(row?.added_at || '');
  if (!Number.isFinite(boostAt) || !Number.isFinite(joinedAt)) return true;
  return joinedAt <= boostAt;
}

/**
 * Pure. Mutates parts (easerId -> boost cents). A pro with a ledger row keeps
 * the boost their record took (payout_amount less their crew row, and for the
 * lead less the reimbursement); the pros still owed keep their own parts, and
 * any difference from the whole boost is taken from, or given to, the lead
 * first if still owed, then the helpers in pay order who share it. Never below
 * zero, and never to a helper who joined after the boost was set.
 */
function settleBoostAgainstLedger(parts, { bonusCents, reimbursementCents, ledger, lead, helpers }) {
  const recorded = new Map();
  for (const row of ledger) {
    if (row?.assembler_id) recorded.set(row.assembler_id, Math.max(0, Math.round(Number(row.payout_amount) || 0)));
  }
  const pros = [
    ...(lead ? [{ ...lead, isLead: true, eligible: true }] : []),
    ...helpers.map(h => ({ ...h, isLead: false })),
  ];
  let taken = 0;
  const owed = [];
  for (const p of pros) {
    if (recorded.has(p.easerId)) {
      const took = Math.max(0, recorded.get(p.easerId) - p.dueCents - (p.isLead ? reimbursementCents : 0));
      parts.set(p.easerId, took);
      taken += took;
    } else if (p.eligible) {
      owed.push(p);
    } else {
      parts.set(p.easerId, 0);
    }
  }
  let diff = bonusCents - taken - owed.reduce((sum, p) => sum + (parts.get(p.easerId) || 0), 0);
  if (diff > 0 && owed.length) {
    parts.set(owed[0].easerId, (parts.get(owed[0].easerId) || 0) + diff);
    diff = 0;
  }
  for (const p of owed) {
    if (diff >= 0) break;
    const cut = Math.min(parts.get(p.easerId) || 0, -diff);
    parts.set(p.easerId, (parts.get(p.easerId) || 0) - cut);
    diff += cut;
  }
}

/**
 * The crew completion divides the pool by. Strict: a failed read throws,
 * because "no crew" would pay the lead the helpers' share as well. A missing
 * booking_crew table still answers "no crew" (there can be none).
 */
export async function loadCompletionCrew(sb, bookingId) {
  const byBooking = await loadCrew([bookingId], { sb, strict: true });
  return byBooking.get(bookingId) || [];
}

/**
 * Write the lead's crew row to the due completion computed. Only on a crew job,
 * only an unpaid active lead row. A failure leaves bookings.assembler_due (what
 * the lead is actually paid from) correct and is returned for the caller to log.
 */
export async function syncLeadCrewDue(sb, { booking, result }) {
  if (!result?.helperCount || !booking?.assembler_id) return { ok: true, skipped: true };
  try {
    const { error } = await sb.from('booking_crew')
      .update({ due_cents: result.assemblerDueCents })
      .eq('booking_id', booking.id)
      .eq('easer_id', booking.assembler_id)
      .eq('role', CREW_ROLE.LEAD)
      .is('removed_at', null)
      .eq('payout_status', CREW_PAYOUT_STATUS.OWED);
    if (error) return { ok: false, error: error.message || String(error) };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * After the completion update lands: write the lead's crew row and leave the
 * owner a timeline entry for anything that needs a person. Never throws; the
 * job is complete and assembler_due is already right.
 */
export async function recordCrewCompletion(sb, booking, result, { actorType = 'system', actorId = null } = {}) {
  if (!result?.helperCount) return { ok: true, skipped: true };
  const sync = await syncLeadCrewDue(sb, { booking, result });
  const money = cents => `$${(Number(cents || 0) / 100).toFixed(2)}`;
  const parts = [`Crew job completed. Lead paid ${money(result.assemblerDueCents)}; helpers owed ${money(result.helperDueCents)} from a pool of ${money(result.poolCents)}.`];
  if (result.helperOverPoolCents > 0) parts.push(`Helpers are owed ${money(result.helperOverPoolCents)} more than the pool. The lead is owed $0.00 until this is resolved.`);
  if (!sync.ok) parts.push(`The lead's crew row could not be updated (${sync.error}). The lead is paid from the booking.`);
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: result.helperOverPoolCents > 0 || !sync.ok ? 'crew_completion_needs_review' : 'crew_completion_split',
    actorType,
    actorId,
    description: parts.join(' '),
    metadata: {
      poolCents: result.poolCents,
      leadDueCents: result.assemblerDueCents,
      helperDueCents: result.helperDueCents,
      helperCount: result.helperCount,
      helperOverPoolCents: result.helperOverPoolCents,
      leadRowSynced: sync.ok,
    },
  }).catch(() => {});
  return sync;
}

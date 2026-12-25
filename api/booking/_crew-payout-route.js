import { CREW_ROLE, CREW_PAYOUT_STATUS } from './_crew.js';
import { crewPayable } from './_completion-split.js';
import { CHANGE_ORDER_STATUS } from './_change-orders.js';
import { PAYOUT_ROUTE_HOLD } from './_payout-route-hold.js';

/**
 * THE per-pro payout route (P0 CREW-PAYOUT-ROUTE, migration 151).
 *
 * A job is paid one pro at a time when it has a helper, or when one pro's pay
 * is larger than the booking's own card charge because approved extra work was
 * charged separately (api/booking/_payout-route-hold.js decides which jobs).
 * This module decides, once, for both payout rails and every owner view:
 *
 *   - what each pro on the job is paid (crewPayable, with the Job Boost split
 *     in the same proportions as the pay once 151 is applied);
 *   - which charge each Connect transfer is drawn from: the base charge first,
 *     then the balance charge, then each captured change order's charge, in
 *     capture order. A pro's pay is split across two charges only when no
 *     single charge has room for all of it. A charge's room is what Stripe
 *     says it captured, less what Stripe says was refunded, less every live
 *     transfer already drawn from it (planCrewTransfers);
 *   - the idempotency key of each transfer:
 *     crew-payout-{bookingId}-{easerId}-{chargeId}, with -r{n} after Stripe
 *     definitively refused an earlier attempt (Stripe answers a reused key with
 *     its first answer, so a refused key can never succeed);
 *   - what the owner sees next for each pro (crewProState).
 *
 * Until migration 151 is recorded in platform_schema_state, nothing here sends
 * money: the PR-0a holds stand, and per-pro transfers are refused with
 * MIGRATION_151_REQUIRED. A single-pro booking whose pay fits its own charge
 * never comes here, before or after 151: it is paid exactly as before, by the
 * one transfer api/cron/release-payouts.js has always sent.
 *
 * Payment captured is not the pro paid; a transfer created is not a bank
 * payout; a manual record is not Stripe paying anyone. Each pro's row says
 * which of those happened (transfer_status) and nothing more.
 */

export const CREW_PAYOUT_ROUTE_MIGRATION = 151;

/** booking_crew.transfer_status (migration 151 CHECK). */
export const CREW_TRANSFER_STATUS = Object.freeze({
  /** This pro's Stripe account cannot receive a transfer yet. */
  WAITING_CONNECT: 'waiting_connect',
  /** Stripe's available balance does not cover a settled charge's transfer. */
  WAITING_FUNDS: 'waiting_funds',
  /** Stripe refused the transfer; the next run tries under a new key. */
  REFUSED: 'refused',
  /** The hourly run cannot send it (the charges hold less than the pay); the owner pays it. */
  HELD: 'held',
  /** A Stripe transfer exists for all of this pro's pay. Not a bank payout. */
  TRANSFERRED: 'transferred',
  /** The owner recorded paying this pro outside Stripe. */
  MANUAL: 'manual',
});

export const MIGRATION_151_REQUIRED = Object.freeze({
  code: 'MIGRATION_151_REQUIRED',
  reason: 'Sending each pro their own transfer needs database migration 151. Nothing was sent.',
});

/** A job with a helper whose lead has no crew row: the owner checks the split first. */
export const LEAD_ROW_REVIEW_TEXT = 'The lead has no crew row on this job. Check the split, then pay each pro here.';

/** The owner's Pay on a pro the hourly run will send. */
export const SENDS_AUTOMATICALLY_TEXT = "The hourly run sends this pro's pay. Nothing was recorded.";

/** The card charges on a job hold less than its pay: nothing is sent, the owner pays each pro. */
export function shortfallText(shortfallCents) {
  return `The card charges on this job hold $${(cents(shortfallCents) / 100).toFixed(2)} less than the pay owed. Nothing was sent. Pay each pro by hand, then record it here.`;
}

const cents = value => Math.max(0, Math.round(Number(value) || 0));

/** Migration 151 is applied: true, false, or null when it could not be read. */
export async function crewPayoutRouteReady(sb) {
  try {
    const { data, error } = await sb.from('platform_schema_state')
      .select('migration_number')
      .eq('migration_number', CREW_PAYOUT_ROUTE_MIGRATION)
      .maybeSingle();
    if (error) return null;
    return Boolean(data);
  } catch {
    return null;
  }
}

/** The route holds that send a job here, as opposed to one that holds it for a read failure. */
export function perProRouteApplies(holds) {
  const list = Array.isArray(holds) ? holds : [];
  if (!list.length) return false;
  if (list.some(h => h?.code === PAYOUT_ROUTE_HOLD.UNCHECKED.code)) return false;
  return list.every(h => h?.code === PAYOUT_ROUTE_HOLD.CREW.code || h?.code === PAYOUT_ROUTE_HOLD.SOURCE_CHARGE.code);
}

/**
 * The holds that still stop a payout once per-pro transfers exist. On the
 * Connect rail with 151 applied, a helper or a source-charge shortfall is a
 * route, not a hold: the hourly run pays each pro. Everywhere else (the manual
 * rail, or before 151) the holds stand as PR-0a left them.
 */
export function effectiveRouteHolds(booking, holds, { routeReady = false } = {}) {
  const list = Array.isArray(holds) ? holds : [];
  if (routeReady !== true || booking?.payout_mode_snapshot !== 'stripe_connect') return list;
  if (!perProRouteApplies(list)) return list;
  return [];
}

/** The key for one transfer of one pro's pay from one charge. */
export function crewTransferIdempotencyKey(bookingId, easerId, chargeId, revision = 0) {
  const rev = Math.max(0, Math.round(Number(revision) || 0));
  const base = `crew-payout-${bookingId}-${easerId}-${chargeId}`;
  return rev === 0 ? base : `${base}-r${rev}`;
}

/**
 * Pure. What each pro on the job is owed, in pay order (lead first, then
 * helpers by when they joined). splitBoost once 151 is applied; ledger is the
 * booking's payout_ledger rows, so a pro still owed is paid only the part of
 * the boost that earlier records left (crewPayable).
 * reviewHold: the lead has no crew row on a job with a helper (crewPayable);
 * nobody on the job is sent automatically.
 * @returns Array<{ easerId, role, row, shareCents, bonusCents, reimbursementCents, amountCents, paid, reviewHold }>
 */
export function crewProPayouts(booking, crew, { splitBoost = false, ledger = null } = {}) {
  const payable = crewPayable(booking, crew, { splitBoost, ledger });
  return [payable.lead, ...payable.helpers].filter(Boolean).map(p => ({
    easerId: p.easerId,
    role: p.role,
    row: p.row || null,
    shareCents: p.shareCents,
    bonusCents: p.bonusCents,
    reimbursementCents: p.reimbursementCents,
    amountCents: p.payableCents,
    paid: Boolean(p.paid),
    reviewHold: Boolean(p.reviewHold),
  }));
}

/**
 * Pure. Checked before any money moves: what is already recorded on the job
 * plus what is about to be paid never passes what the job owes every pro
 * (each pro's share, the Job Boost and the reimbursement), and a lead row
 * agrees with the booking. record_crew_payout (151) refuses the same records,
 * but only after a Stripe transfer exists, so the run asks first.
 *
 * all: every pro on the job (crewProPayouts). sending: the pros about to be
 * paid. ledger: the booking's payout_ledger rows.
 * @returns {{ ok: true, recordedCents, plannedCents, ceilingCents } | { ok: false, reason, recordedCents, plannedCents, ceilingCents }}
 */
export function crewPayoutCeiling(booking, all, sending, ledger) {
  const pros = Array.isArray(all) ? all : [];
  const lead = pros.find(p => p.role === CREW_ROLE.LEAD) || null;
  const reimbursementCents = lead ? cents(lead.reimbursementCents) : 0;
  const ceilingCents = pros.reduce((sum, p) => sum + cents(p.shareCents), 0)
    + cents(booking?.easer_bonus_cents) + reimbursementCents;
  const recordedCents = (Array.isArray(ledger) ? ledger : []).reduce((sum, l) => sum + cents(l?.payout_amount), 0);
  const plannedCents = (Array.isArray(sending) ? sending : []).reduce((sum, p) => sum + cents(p.amountCents), 0);
  const facts = { recordedCents, plannedCents, ceilingCents };
  if (lead?.row && cents(lead.row.due_cents) !== cents(lead.shareCents)) {
    return { ok: false, ...facts, reason: `The lead's pay is $${(cents(lead.shareCents) / 100).toFixed(2)} on the booking and $${(cents(lead.row.due_cents) / 100).toFixed(2)} on the crew. Nothing was sent. Check the split, then pay each pro here.` };
  }
  if (recordedCents + plannedCents > ceilingCents) {
    return { ok: false, ...facts, reason: `Recorded pay on this job ($${(recordedCents / 100).toFixed(2)}) plus the pay still owed ($${(plannedCents / 100).toFixed(2)}) is more than the job owes its pros ($${(ceilingCents / 100).toFixed(2)}). Nothing was sent. Check each pro's payout here.` };
  }
  return { ok: true, ...facts };
}

/**
 * The payout_ledger rows of these bookings (one per pro paid), by booking.
 * Strict: a failed read throws, because "nothing recorded" would pay a
 * recorded pro's part of the boost a second time.
 * @returns {Promise<Map<string, Array<{ booking_id, assembler_id, payout_amount, payout_method }>>>}
 */
export async function loadCrewLedger(sb, bookingIds) {
  const ids = [...new Set((Array.isArray(bookingIds) ? bookingIds : []).filter(Boolean))];
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const { data, error } = await sb.from('payout_ledger')
    .select('booking_id, assembler_id, payout_amount, payout_method')
    .in('booking_id', ids);
  if (error) throw new Error(`payout ledger unreadable: ${error.message || error.code}`);
  for (const row of data || []) {
    if (out.has(row.booking_id)) out.get(row.booking_id).push(row);
  }
  return out;
}

/**
 * Pure. A booking payout status that means some Easer pay has been sent: a
 * one-payee payout ('paid', 'transferred'), or a crew job with at least one
 * pro recorded ('partial').
 */
export function payoutStatusMeansPayMoved(status) {
  return ['paid', 'transferred', 'partial'].includes(String(status || '').toLowerCase());
}

/**
 * Whether any Easer pay on this booking has left the platform, and how much:
 * a one-payee payout ('paid' or 'transferred'), or a crew job part-way
 * through being paid ('partial'), whose recorded rows are real transfers or
 * payments. The refund and dispute paths size what may need recovering
 * from it. A ledger that cannot be read on a partial job still counts as
 * moved, with the amount unknown.
 * @returns {Promise<{ moved: boolean, movedCents: number|null }>}
 */
export async function easerPayMovedOut(sb, booking) {
  const status = String(booking?.payout_status || '').toLowerCase();
  if (!payoutStatusMeansPayMoved(status)) return { moved: false, movedCents: 0 };
  if (status === 'paid' || status === 'transferred') {
    return { moved: true, movedCents: cents(booking.payout_amount || booking.assembler_due || 0) };
  }
  try {
    const { data, error } = await sb.from('payout_ledger').select('payout_amount').eq('booking_id', booking.id);
    if (error) return { moved: true, movedCents: null };
    const total = (data || []).reduce((sum, r) => sum + cents(r.payout_amount), 0);
    return { moved: total > 0, movedCents: total };
  } catch {
    return { moved: true, movedCents: null };
  }
}

/**
 * Pure. The charges a job's pay may be drawn from, in draw order, from facts
 * already read from Stripe. Missing a charge id means the charge is unknown,
 * and an unknown charge is never drawn on.
 * charges: [{ chargeId, kind: 'base'|'balance'|'change_order', amountCents, refundedCents, settled, availableAt, order }]
 */
export function orderCharges(charges) {
  const rank = { base: 0, balance: 1, change_order: 2 };
  return (Array.isArray(charges) ? charges : [])
    .filter(c => c?.chargeId)
    .map((c, i) => ({ ...c, _i: i }))
    .sort((a, b) => (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3)
      || String(a.order || '').localeCompare(String(b.order || ''))
      || a._i - b._i)
    .map(({ _i, ...c }) => c);
}

/**
 * Pure. Which charge each pro's transfers come from.
 *
 * pros:     [{ easerId, amountCents, revision }] still owed, in pay order.
 * charges:  ordered charges (orderCharges) with amountCents and refundedCents.
 * existing: live (unreversed) transfers Stripe already holds for this booking:
 *           [{ id, amountCents, sourceChargeId, easerId, type }]. Every one of
 *           them takes room from its charge; a crew transfer for an owed pro
 *           is adopted as that pro's part.
 *
 * Each pro takes the first charge with room for all of their remaining pay;
 * only when no single charge has room is it split, filling charges in order.
 * Never draws more than a charge's room, and a pro's existing parts are kept
 * as they are.
 *
 * Returns { parts, roomByCharge, shortfallCents, mismatch } where parts is
 * [{ easerId, chargeId, amountCents, existing: transfer|null, key }] and
 * mismatch names an existing crew transfer that does not fit the plan (the
 * owner reconciles it; nothing is sent).
 */
export function planCrewTransfers({ bookingId, pros, charges, existing = [] }) {
  const ordered = orderCharges(charges);
  const room = new Map(ordered.map(c => [c.chargeId, Math.max(0, cents(c.amountCents) - cents(c.refundedCents))]));
  const live = (Array.isArray(existing) ? existing : []).filter(t => t && t.id);
  // Every live transfer from one of these charges uses its room, whoever it paid.
  for (const t of live) {
    if (room.has(t.sourceChargeId)) room.set(t.sourceChargeId, room.get(t.sourceChargeId) - cents(t.amountCents));
  }
  for (const [id, left] of room) {
    if (left < 0) {
      return { parts: [], roomByCharge: room, shortfallCents: 0, mismatch: `Transfers already drawn from charge ${id} are larger than the charge.` };
    }
  }

  const parts = [];
  let shortfallCents = 0;
  for (const pro of Array.isArray(pros) ? pros : []) {
    const owed = cents(pro.amountCents);
    const mine = live.filter(t => t.type === 'crew_payout' && t.easerId === pro.easerId);
    const already = mine.reduce((sum, t) => sum + cents(t.amountCents), 0);
    if (already > owed) {
      return { parts: [], roomByCharge: room, shortfallCents: 0, mismatch: `Stripe already holds ${already} cents of transfers for one pro on this job, more than the ${owed} cents owed.` };
    }
    for (const t of mine) {
      parts.push({ easerId: pro.easerId, chargeId: t.sourceChargeId, amountCents: cents(t.amountCents), existing: t, key: null });
    }
    let left = owed - already;
    if (left <= 0) continue;
    const whole = ordered.find(c => room.get(c.chargeId) >= left);
    const draw = whole ? [whole] : ordered;
    for (const c of draw) {
      if (left <= 0) break;
      const take = Math.min(left, room.get(c.chargeId));
      if (take <= 0) continue;
      room.set(c.chargeId, room.get(c.chargeId) - take);
      left -= take;
      parts.push({
        easerId: pro.easerId,
        chargeId: c.chargeId,
        amountCents: take,
        existing: null,
        key: crewTransferIdempotencyKey(bookingId, pro.easerId, c.chargeId, pro.revision),
      });
    }
    shortfallCents += left;
  }
  return { parts, roomByCharge: room, shortfallCents, mismatch: null };
}

/**
 * Pure. Every captured charge a job's pay may come from, as ids to resolve:
 * the booking's own PaymentIntent, a separate balance PaymentIntent, and each
 * captured change order's PaymentIntent (oldest capture first).
 */
export function chargeSourcesFor(booking, changeOrderRows) {
  const out = [];
  if (booking?.stripe_payment_intent_id) out.push({ kind: 'base', paymentIntentId: booking.stripe_payment_intent_id, order: '' });
  if (booking?.stripe_balance_payment_intent_id && booking.stripe_balance_payment_intent_id !== booking.stripe_payment_intent_id) {
    out.push({ kind: 'balance', paymentIntentId: booking.stripe_balance_payment_intent_id, order: '' });
  }
  for (const co of Array.isArray(changeOrderRows) ? changeOrderRows : []) {
    if (co?.status !== CHANGE_ORDER_STATUS.CAPTURED || !co.stripe_payment_intent_id) continue;
    out.push({ kind: 'change_order', paymentIntentId: co.stripe_payment_intent_id, order: String(co.captured_at || co.created_at || co.id || '') });
  }
  return out;
}

/**
 * Read each charge from Stripe (financial truth, Rule 5): its id, what it
 * captured, what was refunded and whether it has settled. A charge that
 * cannot be read comes back without a chargeId, and the caller holds the job.
 */
export async function resolveCrewCharges(stripe, sources, { now = Date.now() } = {}) {
  const out = [];
  for (const src of sources) {
    try {
      const intent = await stripe.paymentIntents.retrieve(src.paymentIntentId, { expand: ['latest_charge.balance_transaction'] });
      const charge = intent?.latest_charge;
      const chargeId = typeof charge === 'string' ? charge : charge?.id || null;
      const obj = typeof charge === 'object' && charge ? charge : null;
      const bt = obj?.balance_transaction && typeof obj.balance_transaction === 'object' ? obj.balance_transaction : null;
      const availableAt = bt?.available_on ? new Date(bt.available_on * 1000) : null;
      const settled = bt ? (bt.status === 'available' || (availableAt ? availableAt.getTime() <= now : false)) : null;
      out.push({
        ...src,
        chargeId: obj ? chargeId : null,
        amountCents: cents(obj?.amount_captured ?? obj?.amount),
        refundedCents: cents(obj?.amount_refunded),
        settled,
        availableAt,
      });
    } catch (err) {
      out.push({ ...src, chargeId: null, error: err?.message || String(err) });
    }
  }
  return out;
}

/**
 * Pure. One live transfer from Stripe in the shape the planner reads. A partly
 * reversed transfer counts only what is still with the pro, so the rest of
 * their pay is sent rather than taken as paid.
 */
export function transferFact(t) {
  const source = typeof t?.source_transaction === 'string' ? t.source_transaction : t?.source_transaction?.id;
  return {
    id: t?.id,
    amountCents: Math.max(0, cents(t?.amount) - cents(t?.amount_reversed)),
    sourceChargeId: source || t?.metadata?.sourceCharge || null,
    easerId: t?.metadata?.easerId || null,
    type: t?.metadata?.type || null,
    created: t?.created || null,
  };
}

/** Every live transfer Stripe holds for this booking (its transfer group), every page. */
export async function listBookingTransfers(stripe, bookingId) {
  const all = [];
  let startingAfter = null;
  for (let page = 0; page < 20; page++) {
    const list = await stripe.transfers.list({
      transfer_group: `booking_${bookingId}`,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const data = list?.data || [];
    all.push(...data);
    if (!list?.has_more || !data.length) break;
    startingAfter = data[data.length - 1].id;
    if (page === 19) throw new Error(`more than 2000 transfers in group booking_${bookingId}`);
  }
  return all
    .filter(t => !t.reversed && t?.metadata?.bookingId === bookingId)
    .map(transferFact)
    .filter(t => t.amountCents > 0);
}

/** A transfer id written in the owner's reference, for a Stripe Dashboard payment. */
export function transferIdFromNotes(notes) {
  const m = /\btr_[A-Za-z0-9]{6,}\b/.exec(String(notes || ''));
  return m ? m[0] : null;
}

/**
 * The owner entered a Stripe transfer id for a pro they paid from the Stripe
 * Dashboard. It is stored as that pro's transfer only when Stripe has it, not
 * reversed, to this pro's account, for this pro's amount. Otherwise nothing is
 * recorded and the owner is told which fact did not match.
 * @returns {Promise<{ ok: true } | { ok: false, status, code, error }>}
 */
export async function verifyOwnerTransfer(stripe, transferId, { accountId, amountCents }) {
  const refuse = (status, code, error) => ({ ok: false, status, code, error });
  if (!accountId) {
    return refuse(409, 'TRANSFER_NOT_THIS_PRO', `This pro has no Stripe account, so ${transferId} cannot be their transfer. Nothing was recorded.`);
  }
  let client = stripe;
  if (!client) {
    if (!process.env.STRIPE_SECRET_KEY) {
      return refuse(503, 'STRIPE_UNAVAILABLE', `Stripe could not be asked about ${transferId}, so nothing was recorded. Try again in a minute.`);
    }
    const { default: Stripe } = await import('stripe');
    client = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  let t;
  try {
    t = await client.transfers.retrieve(transferId);
  } catch (err) {
    if (err?.statusCode === 404 || err?.code === 'resource_missing') {
      return refuse(409, 'TRANSFER_NOT_FOUND', `Stripe has no transfer ${transferId}. Check the transfer ID. Nothing was recorded.`);
    }
    return refuse(503, 'STRIPE_UNAVAILABLE', `Stripe could not be asked about ${transferId}, so nothing was recorded. Try again in a minute.`);
  }
  const destination = typeof t?.destination === 'string' ? t.destination : t?.destination?.id || null;
  if (destination !== accountId) {
    return refuse(409, 'TRANSFER_NOT_THIS_PRO', `Stripe sent ${transferId} to a different account than this pro's. Nothing was recorded.`);
  }
  const live = t?.reversed ? 0 : Math.max(0, cents(t?.amount) - cents(t?.amount_reversed));
  if (live !== cents(amountCents)) {
    return refuse(409, 'TRANSFER_AMOUNT_MISMATCH', `Stripe shows $${(live / 100).toFixed(2)} still sent on ${transferId}, and this pro is owed $${(cents(amountCents) / 100).toFixed(2)}. Nothing was recorded.`);
  }
  return { ok: true };
}

/**
 * Pure. What the owner sees for one pro: their amount, where the pay comes
 * from, the transfer, and the next step. Never "Sends automatically" for a
 * pro the hourly run will not send.
 *
 * pro: crewProPayouts entry. ctx: { routeReady, connectMode, connectReady, holds }
 * @returns {{ state, label, nextAction, ownerMayRecord }}
 */
export function crewProState(pro, { routeReady = false, connectMode = false, connectReady = null } = {}) {
  const row = pro?.row || {};
  const status = row.transfer_status || null;
  if (pro?.paid) {
    // A transfer id on the row is one Stripe confirmed: the hourly run's own,
    // or one the owner entered that Stripe was asked about.
    if (row.stripe_transfer_id) {
      return { state: 'transferred', label: 'Sent to their Stripe account', nextAction: 'None. Their bank payout follows on their Stripe schedule.', ownerMayRecord: false };
    }
    return { state: 'paid', label: 'Recorded as paid', nextAction: 'None.', ownerMayRecord: false };
  }
  if (!connectMode) {
    return { state: 'owner_records', label: 'Pay by hand', nextAction: 'Pay this pro, then record it here.', ownerMayRecord: true };
  }
  if (!routeReady) {
    return { state: 'held', label: 'Held for you to pay', nextAction: 'Send it from the Stripe Dashboard, then record it here.', ownerMayRecord: true };
  }
  if (pro?.reviewHold) {
    return { state: 'held', label: 'Held for you to pay', nextAction: LEAD_ROW_REVIEW_TEXT, ownerMayRecord: true };
  }
  if (status === CREW_TRANSFER_STATUS.WAITING_CONNECT || connectReady === false) {
    return { state: 'waiting_connect', label: "Their Stripe account is not ready", nextAction: 'It sends once their account is ready, or pay by hand and record it here.', ownerMayRecord: true };
  }
  if (status === CREW_TRANSFER_STATUS.WAITING_FUNDS) {
    return { state: 'waiting_funds', label: 'Waiting for Stripe funds', nextAction: 'It sends once the Stripe balance covers it.', ownerMayRecord: false };
  }
  if (status === CREW_TRANSFER_STATUS.HELD) {
    return { state: 'held', label: 'Held for you to pay', nextAction: `${row.transfer_last_error || 'The hourly run cannot send it.'}`, ownerMayRecord: true };
  }
  if (status === CREW_TRANSFER_STATUS.REFUSED) {
    return { state: 'refused', label: 'Stripe refused the transfer', nextAction: 'It is tried again at the next hourly run, or pay by hand and record it here.', ownerMayRecord: true };
  }
  return { state: 'sends_automatically', label: 'Sends automatically', nextAction: 'None. The hourly run sends it.', ownerMayRecord: false };
}

/** Pure. A pro's row is settled money: paid, or a Stripe transfer exists. */
export function proAlreadySettled(pro) {
  const row = pro?.row || {};
  return Boolean(pro?.paid || row.payout_status === CREW_PAYOUT_STATUS.PAID || row.stripe_transfer_id);
}

export { CREW_ROLE };

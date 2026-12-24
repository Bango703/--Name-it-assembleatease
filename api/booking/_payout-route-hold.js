import { easerPayoutDueCents } from '../_source-of-truth.js';
import { loadCrew, CREW_ROLE, CREW_PAYOUT_STATUS } from './_crew.js';
import { CHANGE_ORDER_STATUS } from './_change-orders.js';

/**
 * THE payout-route hold. Whether a completed job's Easer pay can go out through
 * the one-payee payout paths at all, decided once and read by the hourly
 * Connect release (api/cron/release-payouts.js), the manual payout record
 * (api/booking/payout.js) and the owner's finance views
 * (api/owner/_finance-ledger.js), so all three give the same answer.
 *
 * Both payout paths pay ONE person, assembler_id, the amount on the booking.
 *
 * crew_payout_route_pending: the job has a helper. The booking's payout is the
 *   lead's share only; paying it through the single-payee path would mark the
 *   booking paid while the helper is still owed. Each pro is recorded on their
 *   own (api/owner/crew.js record_payout) until per-pro transfers exist.
 *
 * payout_exceeds_source_charge: a Connect transfer is drawn on the booking's
 *   own card charge (source_transaction). Pay that includes approved extra work
 *   can be larger than that charge, because the extra work was charged
 *   separately, and the transfer would fail or draw on someone else's money.
 *   Manual payouts are not drawn on a charge, so this applies to the Connect
 *   rail only.
 *
 * payout_route_unchecked: the crew or the extra work could not be read. Held,
 *   not guessed; the next run reads again.
 *
 * This is never the owner's Payout Pause (api/_payout-pause.js): a pause is a
 * person's decision about one Easer, this is a fact about the job.
 */
export const PAYOUT_ROUTE_HOLD = Object.freeze({
  CREW: Object.freeze({ code: 'crew_payout_route_pending', reason: 'Pay each pro separately' }),
  SOURCE_CHARGE: Object.freeze({ code: 'payout_exceeds_source_charge', reason: 'Pay is larger than the charge it would be paid from' }),
  UNCHECKED: Object.freeze({ code: 'payout_route_unchecked', reason: 'The crew or extra work on this job could not be read. It is checked again on the next run.' }),
});

const cents = value => Math.max(0, Math.round(Number(value) || 0));

/** The part of amount_charged that is the booking's own charge (no change orders). */
export function sourceChargeCents(booking, changeOrderCapturedCents = 0) {
  const charged = cents(booking?.amount_charged);
  const balance = booking?.stripe_balance_payment_intent_id ? cents(booking?.stripe_balance_amount_captured) : 0;
  return Math.max(0, charged - cents(changeOrderCapturedCents) - balance);
}

/**
 * Pure. facts: { helperCount, changeOrderCapturedCents, unchecked } or null.
 * Returns the holds that apply, in display order (empty when none).
 */
export function payoutRouteHolds(booking, facts) {
  if (!booking || booking.status !== 'completed') return [];
  if (!facts || facts.unchecked) return [PAYOUT_ROUTE_HOLD.UNCHECKED];
  const holds = [];
  if (Number(facts.helperCount || 0) > 0) holds.push(PAYOUT_ROUTE_HOLD.CREW);
  if (booking.payout_mode_snapshot === 'stripe_connect' && cents(facts.changeOrderCapturedCents) > 0) {
    const due = easerPayoutDueCents(booking);
    if (due > sourceChargeCents(booking, facts.changeOrderCapturedCents)) holds.push(PAYOUT_ROUTE_HOLD.SOURCE_CHARGE);
  }
  return holds;
}

/**
 * Pure. The facts for one booking from rows already loaded: its crew
 * (loadCrew) and its change orders. The loader below and the owner's booking
 * list (api/booking/list.js) both build facts here.
 */
export function payoutRouteFactsFrom(crewRows, changeOrderRows) {
  const helperCount = (Array.isArray(crewRows) ? crewRows : [])
    .filter(r => r && r.role === CREW_ROLE.HELPER && !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID).length;
  const changeOrderCapturedCents = (Array.isArray(changeOrderRows) ? changeOrderRows : [])
    .filter(r => r && r.status === CHANGE_ORDER_STATUS.CAPTURED)
    .reduce((sum, r) => sum + cents(r.captured_amount_cents ?? r.total_cents), 0);
  return { helperCount, changeOrderCapturedCents, unchecked: false };
}

/**
 * Read the facts for many bookings in two queries. Never throws: a failed read
 * marks every booking it covers as unchecked, which holds it.
 * @returns {Promise<Map<string, {helperCount:number, changeOrderCapturedCents:number, unchecked:boolean}>>}
 */
export async function loadPayoutRouteFacts(sb, bookings) {
  const completed = (Array.isArray(bookings) ? bookings : []).filter(b => b?.id && b.status === 'completed');
  const facts = new Map(completed.map(b => [b.id, { helperCount: 0, changeOrderCapturedCents: 0, unchecked: false }]));
  if (!completed.length) return facts;
  const ids = [...facts.keys()];
  const markAll = () => { for (const f of facts.values()) f.unchecked = true; };

  try {
    const crew = await loadCrew(ids, { sb, strict: true });
    for (const [bookingId, rows] of crew) {
      const f = facts.get(bookingId);
      if (!f) continue;
      f.helperCount = payoutRouteFactsFrom(rows, []).helperCount;
    }
  } catch (err) {
    console.error('[payout-route-hold] crew read failed:', err?.message || err);
    markAll();
    return facts;
  }

  try {
    const { data, error } = await sb
      .from('booking_change_orders')
      .select('booking_id, status, total_cents, captured_amount_cents')
      .in('booking_id', ids)
      .eq('status', CHANGE_ORDER_STATUS.CAPTURED);
    if (error) {
      const missingTable = error.code === '42P01' || error.code === 'PGRST205';
      if (!missingTable) throw error;
    }
    for (const row of data || []) {
      const f = facts.get(row.booking_id);
      if (!f) continue;
      f.changeOrderCapturedCents += payoutRouteFactsFrom([], [row]).changeOrderCapturedCents;
    }
  } catch (err) {
    console.error('[payout-route-hold] change-order read failed:', err?.message || err);
    markAll();
  }
  return facts;
}

/** Holds per booking id, for the bookings that have any. */
export async function loadPayoutRouteHolds(sb, bookings) {
  const facts = await loadPayoutRouteFacts(sb, bookings);
  const holds = new Map();
  for (const b of bookings || []) {
    const list = payoutRouteHolds(b, facts.get(b?.id) || null);
    if (list.length) holds.set(b.id, list);
  }
  return holds;
}

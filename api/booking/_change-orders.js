import { getSupabase } from '../_supabase.js';
import { SALES_TAX_RATE, ACTIVE_BOOKING_STATUSES, BOOKING_STATUS } from '../_source-of-truth.js';
import { BOOKING_PAYMENT_METHOD } from './_payment-method.js';

/**
 * THE change-order domain. Every rule about additional scope on a live booking
 * lives here — statuses, eligibility, money, and what counts toward the total.
 *
 * A change order is work discovered after the booking was authorized: a wall
 * that needs anchoring, a floor that needs levelling, an extra item. Before this
 * existed the price was frozen once Stripe held money, so that work was either
 * done free or collected off-platform where it is untaxed, untracked, and never
 * reaches the Easer's payout.
 *
 * NON-NEGOTIABLES:
 *   - The customer approves BEFORE any charge exists (Rule 9).
 *   - Amounts are computed here from a server-side subtotal. The browser sends a
 *     subtotal to price; it never sends a total, tax, or split.
 *   - bookings.total_price is NEVER modified. Completion capture validates the
 *     original authorization against it, and raising it would break capture on
 *     every existing booking. Each change order carries its own PaymentIntent.
 */

export const CHANGE_ORDER_STATUS = Object.freeze({
  PENDING_CUSTOMER_APPROVAL: 'pending_customer_approval',
  AUTHORIZED: 'authorized',
  CAPTURED: 'captured',
  DECLINED: 'declined',
  VOIDED: 'voided',
  REFUNDED: 'refunded',
});

/** Counts toward what the customer owes and what the Easer is paid on. */
export const CHANGE_ORDER_BILLABLE_STATUSES = Object.freeze([
  CHANGE_ORDER_STATUS.AUTHORIZED,
  CHANGE_ORDER_STATUS.CAPTURED,
]);

/** Still needs someone to do something. */
export const CHANGE_ORDER_OPEN_STATUSES = Object.freeze([
  CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL,
  CHANGE_ORDER_STATUS.AUTHORIZED,
]);

// A change order may be raised while the job is live — that is the entire point.
// Not on a pending booking (nothing is authorized yet; re-quote instead), and not
// after completion (money is already captured; that is a separate correction).
export const CHANGE_ORDER_ELIGIBLE_STATUSES = Object.freeze([
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.EN_ROUTE,
  BOOKING_STATUS.ARRIVED,
  BOOKING_STATUS.IN_PROGRESS,
]);

// Before anyone has been to the home: the job is booked, or the pro is on the
// way. Decides the words the customer reads (a pro cannot have "found work
// while working on your job" before the visit), never money or eligibility.
// The same window the Easer app uses for a size report (my-assignments.html).
export const CHANGE_ORDER_PRE_VISIT_BOOKING_STATUSES = Object.freeze([
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.EN_ROUTE,
]);

/** Whether a change order raised at this booking status was asked for before the visit. */
export function changeOrderBeforeVisit(bookingStatus) {
  return CHANGE_ORDER_PRE_VISIT_BOOKING_STATUSES.includes(bookingStatus);
}

export const MAX_CHANGE_ORDER_SUBTOTAL_CENTS = 500000; // $5,000 — a sanity ceiling, not a policy
export const MIN_CHANGE_ORDER_SUBTOTAL_CENTS = 100;    // $1.00
export const CHANGE_ORDER_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Price a change order from a subtotal. Tax uses the same canonical rate as the
 * original booking, so a change order is taxed exactly like the work it extends.
 */
export function priceChangeOrder(subtotalCents) {
  const subtotal = Math.round(Number(subtotalCents));
  if (!Number.isFinite(subtotal) || subtotal < MIN_CHANGE_ORDER_SUBTOTAL_CENTS) {
    return { ok: false, error: `Enter an amount of at least $${(MIN_CHANGE_ORDER_SUBTOTAL_CENTS / 100).toFixed(2)}.` };
  }
  if (subtotal > MAX_CHANGE_ORDER_SUBTOTAL_CENTS) {
    return { ok: false, error: `A single change order is capped at $${(MAX_CHANGE_ORDER_SUBTOTAL_CENTS / 100).toFixed(2)}. Split it or rebook the extra work.` };
  }
  const taxCents = Math.round(subtotal * SALES_TAX_RATE);
  return { ok: true, subtotalCents: subtotal, taxCents, totalCents: subtotal + taxCents };
}

/**
 * Can this booking take a change order right now? Returns a reason when not, so
 * the owner is never shown a disabled control with no explanation (Article 16).
 */
export function changeOrderEligibility(booking) {
  if (!booking) return { ok: false, reason: 'Booking not found.' };
  if (!CHANGE_ORDER_ELIGIBLE_STATUSES.includes(booking.status)) {
    if (booking.status === BOOKING_STATUS.PENDING) {
      return { ok: false, reason: 'This booking is not authorized yet — change the quote instead of adding a change order.' };
    }
    if (booking.status === BOOKING_STATUS.COMPLETED) {
      return { ok: false, reason: 'The job is complete and payment is captured. Additional work needs a new booking.' };
    }
    return { ok: false, reason: `A ${booking.status} booking cannot take additional scope.` };
  }
  if (booking.financial_operation_key || booking.financial_operation_type || booking.financial_operation_started_at) {
    return { ok: false, reason: 'A payment, cancellation, or payout operation is in progress. Wait for it to finish.' };
  }
  if (booking.stripe_dispute_id) {
    return { ok: false, reason: 'This booking has an open Stripe dispute. Resolve it before charging anything further.' };
  }
  if (booking.payment_method_type === BOOKING_PAYMENT_METHOD.KLARNA) {
    return { ok: false, reason: 'Additional work cannot be added to this Klarna payment. Create a separate card booking for the extra work.' };
  }
  // The charge goes on the card already on file. Without it there is nothing to
  // authorize against and the customer would have to re-enter payment details.
  if (!booking.stripe_customer_id || !booking.stripe_payment_method_id) {
    return { ok: false, reason: 'No saved payment method on this booking, so additional work cannot be authorized. Collect it separately and record it as an offline payment.' };
  }
  return { ok: true };
}

/**
 * The customer said yes, Stripe made a payment attempt, and the card did not
 * authorize it (the bank asked to confirm, or declined). The row stays pending
 * with that attempt's PaymentIntent, so the owner's Withdraw can cancel it and
 * the customer's next approval replaces it (api/booking/change-order-approve.js).
 * Nothing is held: an attempt that authorized is `authorized`, not this.
 *
 * Told apart from an approval still in flight, which has approved_at and no
 * PaymentIntent yet. Migration 075 requires approved_at whenever a
 * PaymentIntent is stored, so no other pending row can carry one.
 */
export function changeOrderCardNotConfirmed(row) {
  return row?.status === CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL
    && Boolean(row.stripe_payment_intent_id)
    && Boolean(row.approved_at);
}

/**
 * Close the Stripe attempt a change order carries before it is withdrawn or
 * tried again. Reads the PaymentIntent first: Stripe, not the row, says whether
 * it is open. Never throws.
 *
 *   keepAuthorized: true  — an attempt that did authorize is kept, not
 *                           cancelled (the customer's retry adopts it).
 *
 * Returns { ok:true, outcome:'none'|'canceled'|'already_canceled'|'authorized', intent }
 * or { ok:false, reason } in the owner's words, with Stripe's own message.
 */
export async function closeChangeOrderAttempt(stripe, row, { keepAuthorized = false } = {}) {
  const intentId = row?.stripe_payment_intent_id;
  if (!intentId) return { ok: true, outcome: 'none', intent: null };
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(intentId);
  } catch (err) {
    return { ok: false, reason: `Stripe could not be read for this change order (${err?.message || 'no reason given'}). Nothing was changed.` };
  }
  const belongs = intent?.metadata?.changeOrderId === row.id
    && intent?.metadata?.type === 'customer_change_order'
    && (!row.booking_id || intent?.metadata?.bookingId === row.booking_id);
  if (!belongs) {
    return { ok: false, reason: 'The Stripe payment stored on this change order belongs to something else. Nothing was changed; check it in Stripe.' };
  }
  if (intent.status === 'canceled') return { ok: true, outcome: 'already_canceled', intent };
  // Kept only for the exact approved amount; capture refuses any other.
  if (intent.status === 'requires_capture' && keepAuthorized && Number(intent.amount) === Number(row.total_cents)) {
    return { ok: true, outcome: 'authorized', intent };
  }
  if (intent.status === 'succeeded' || intent.status === 'processing') {
    return { ok: false, reason: `Stripe shows this change order's payment as ${intent.status}. Nothing was changed; check it in Stripe.` };
  }
  try {
    const canceled = await stripe.paymentIntents.cancel(intentId, {}, { idempotencyKey: `change-order-attempt-cancel-${intentId}` });
    if (canceled?.status !== 'canceled') {
      return { ok: false, reason: `Stripe did not cancel this change order's payment (it is ${canceled?.status || 'in an unknown state'}). Nothing was changed.` };
    }
    return { ok: true, outcome: 'canceled', intent: canceled };
  } catch (err) {
    return { ok: false, reason: `Stripe did not cancel this change order's payment (${err?.message || 'no reason given'}). Nothing was changed.` };
  }
}

/**
 * Change orders whose card was not confirmed, oldest first, for Live Ops.
 * Returns { rows, error }; never throws.
 */
export async function loadChangeOrdersCardNotConfirmed(sb, { limit = 50 } = {}) {
  try {
    const { data, error } = await sb
      .from('booking_change_orders')
      .select('id, booking_id, description, total_cents, status, approved_at, stripe_payment_intent_id, updated_at')
      .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL)
      .not('stripe_payment_intent_id', 'is', null)
      .order('updated_at', { ascending: true })
      .limit(limit);
    if (error) return { rows: [], error };
    return { rows: (data || []).filter(changeOrderCardNotConfirmed), error: null };
  } catch (error) {
    return { rows: [], error };
  }
}

/**
 * Change orders still waiting whose last approval did not go through and that
 * kept no payment attempt (so loadChangeOrdersCardNotConfirmed does not list
 * them): a failure of ours before Stripe made a PaymentIntent, or a row that
 * could not be put back. Found from the failed change_order_authorize audit
 * rows (api/booking/change-order-approve.js), for Live Ops, so a customer told
 * "we will be in touch" is never left with nobody acting on it (Rule 16).
 *
 * Each row says, from the row itself, whether the approval link works:
 *   linkState 'open'        the token is back and the link has not expired;
 *             'expired'     the link has expired;
 *             'in_progress' approved_at is set (over two minutes ago) with no
 *                           PaymentIntent: the approval stopped part way and
 *                           Withdraw refuses it;
 *             'closed'      no token.
 * The token hash itself never leaves this function.
 * Returns { rows, error }; never throws.
 */
export const CHANGE_ORDER_APPROVAL_SETTLE_MS = 2 * 60 * 1000;
export const CHANGE_ORDER_FAILED_APPROVAL_LOOKBACK_MS = CHANGE_ORDER_APPROVAL_TTL_MS + 24 * 60 * 60 * 1000;

export async function loadChangeOrdersApprovalFailed(sb, { limit = 200, now = Date.now() } = {}) {
  try {
    const since = new Date(now - CHANGE_ORDER_FAILED_APPROVAL_LOOKBACK_MS).toISOString();
    const { data: audits, error } = await sb
      .from('financial_event_audit')
      .select('booking_id, metadata, created_at')
      .eq('event_type', 'change_order_authorize')
      .eq('status', 'failed')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) return { rows: [], error };
    const ids = [...new Set((audits || [])
      .map(a => String(a?.metadata?.changeOrderId || ''))
      .filter(id => /^[0-9a-f-]{36}$/i.test(id)))];
    if (!ids.length) return { rows: [], error: null };
    const { data, error: rowsError } = await sb
      .from('booking_change_orders')
      .select('id, booking_id, description, total_cents, status, approved_at, stripe_payment_intent_id, approval_token_hash, approval_expires_at, updated_at')
      .in('id', ids)
      .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);
    if (rowsError) return { rows: [], error: rowsError };
    const rows = (data || [])
      .filter(r => r.status === CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL && !changeOrderCardNotConfirmed(r))
      // An approval running right now is not stuck; give it two minutes.
      .filter(r => !r.approved_at || new Date(r.approved_at).getTime() <= now - CHANGE_ORDER_APPROVAL_SETTLE_MS)
      .map(r => {
        const expired = r.approval_expires_at && new Date(r.approval_expires_at).getTime() <= now;
        const linkState = r.approved_at ? 'in_progress'
          : !r.approval_token_hash ? 'closed'
            : expired ? 'expired' : 'open';
        return {
          id: r.id, booking_id: r.booking_id, description: r.description, total_cents: r.total_cents,
          approved_at: r.approved_at, updated_at: r.updated_at, linkState,
        };
      })
      .sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')));
    return { rows, error: null };
  } catch (error) {
    return { rows: [], error };
  }
}

/** Load change orders for one or many bookings, keyed by booking id. */
export async function loadChangeOrders(bookingIds, { sb: injected } = {}) {
  const sb = injected || getSupabase();
  const ids = (Array.isArray(bookingIds) ? bookingIds : [bookingIds]).filter(Boolean);
  if (!ids.length) return new Map();
  const { data, error } = await sb
    .from('booking_change_orders')
    .select('id, booking_id, description, item_name, subtotal_cents, tax_cents, total_cents, status, approved_at, declined_at, decline_reason, stripe_payment_intent_id, authorized_at, captured_at, captured_amount_cents, refunded_cents, approval_expires_at, created_by, created_at')
    .in('booking_id', ids)
    .order('created_at', { ascending: true });
  if (error) throw error;

  const byBooking = new Map();
  (data || []).forEach(row => {
    if (!byBooking.has(row.booking_id)) byBooking.set(row.booking_id, []);
    byBooking.get(row.booking_id).push(row);
  });
  return byBooking;
}

/**
 * What the change orders add to a booking. This is the ONE place that decides
 * what "extra" means for the customer total, the tax liability, and the amount
 * the Easer split is calculated on.
 */
export function summarizeChangeOrders(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const billable = list.filter(r => CHANGE_ORDER_BILLABLE_STATUSES.includes(r.status));
  const captured = list.filter(r => r.status === CHANGE_ORDER_STATUS.CAPTURED);
  const pending = list.filter(r => r.status === CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);

  const sum = (arr, key) => arr.reduce((total, r) => total + Number(r[key] || 0), 0);
  const refunded = sum(list, 'refunded_cents');

  return {
    count: list.length,
    // Approved and authorized — what the customer has agreed to pay on top.
    billableSubtotalCents: sum(billable, 'subtotal_cents'),
    billableTaxCents: sum(billable, 'tax_cents'),
    billableTotalCents: sum(billable, 'total_cents'),
    // Actually taken.
    capturedTotalCents: sum(captured, 'captured_amount_cents') || sum(captured, 'total_cents'),
    refundedCents: refunded,
    // Waiting on the customer — money that is NOT yet owed and must never be
    // counted as revenue or paid out on.
    pendingCount: pending.length,
    pendingTotalCents: sum(pending, 'total_cents'),
    openCount: list.filter(r => CHANGE_ORDER_OPEN_STATUSES.includes(r.status)).length,
    // Pending, and the card was not confirmed: the owner withdraws it or the
    // customer approves again. Counted inside pendingCount too.
    cardNotConfirmedCount: list.filter(changeOrderCardNotConfirmed).length,
    rows: list.map(r => (changeOrderCardNotConfirmed(r) ? { ...r, card_not_confirmed: true } : r)),
  };
}

/**
 * The booking total INCLUDING approved change orders. Use this anywhere the
 * customer's real obligation or the Easer's earnings base is needed — never
 * bookings.total_price alone once change orders exist.
 */
export function effectiveBookingTotals(booking, changeOrderRows) {
  const summary = summarizeChangeOrders(changeOrderRows);
  const baseTotal = Number(booking?.total_price || 0);
  const baseTax = Number(booking?.tax_amount || 0);
  return {
    baseTotalCents: baseTotal,
    baseTaxCents: baseTax,
    changeOrderTotalCents: summary.billableTotalCents,
    changeOrderTaxCents: summary.billableTaxCents,
    effectiveTotalCents: baseTotal + summary.billableTotalCents,
    effectiveTaxCents: baseTax + summary.billableTaxCents,
    summary,
  };
}

/**
 * What approved change orders add to the amount the Easer split is figured on,
 * BEFORE completion. The split takes the gross and the tax separately, so both
 * are returned: tax is a pass-through and never reaches Easer pay or the fee.
 *
 * Returns zeros once the booking is completed: completion adds the captured
 * change orders to amount_charged and their tax to tax_amount, so the stored
 * booking already carries them and adding them again would count them twice.
 */
export function changeOrderSplitAddition(booking, changeOrderRows) {
  const none = { subtotalCents: 0, taxCents: 0, totalCents: 0, count: 0 };
  if (!booking || booking.status === BOOKING_STATUS.COMPLETED) return none;
  // The one reader of what "extra" means (effectiveBookingTotals).
  const { summary } = effectiveBookingTotals(booking, changeOrderRows);
  const count = summary.rows.filter(r => CHANGE_ORDER_BILLABLE_STATUSES.includes(r.status)).length;
  if (!count) return none;
  return {
    subtotalCents: summary.billableSubtotalCents,
    taxCents: summary.billableTaxCents,
    totalCents: summary.billableTotalCents,
    count,
  };
}

/**
 * The tax on a change order that was just captured. Captures are for the full
 * approved amount (the capture refuses any other), so this is the row's tax;
 * the proportional branch exists only so a short capture can never claim more
 * tax than the money taken.
 */
export function capturedChangeOrderTaxCents(row) {
  const total = Math.max(0, Math.round(Number(row?.total_cents) || 0));
  const tax = Math.max(0, Math.round(Number(row?.tax_cents) || 0));
  const captured = row?.captured_amount_cents == null ? total : Math.max(0, Math.round(Number(row.captured_amount_cents) || 0));
  if (total <= 0 || captured >= total) return tax;
  return Math.round(tax * captured / total);
}

export function isBookingActiveForChangeOrders(booking) {
  return ACTIVE_BOOKING_STATUSES.includes(booking?.status);
}

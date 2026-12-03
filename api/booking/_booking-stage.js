import { BOOKING_STATUS, isTerminalBookingStatus, isBookingPaymentReadyForStaffing } from '../_source-of-truth.js';
import { isOwnerManualOfflineBooking } from '../_owner-easer.js';
import { isOpenCustomQuote } from './_quote-state.js';
import { isUnfinishedCheckout } from './_pending-payment-recovery.js';

/**
 * THE answer to "where does this booking stand, and whose move is it".
 *
 * Owner, 2026-12-03: "the system dont even understand that the customer hasnt
 * paid ... every area has its own thing going on." A customer stopped at Klarna.
 * Market Demand called it "Payment not finished", the owner's email called it a
 * booking "nobody is working on", Live Ops left it out, and the customer's own
 * list hid it — four surfaces, four rules, one booking. Two of those rules
 * were the same fact written twice (customerCheckoutUnfinished and
 * isUnfinishedCheckout).
 *
 * Every surface that names a booking's stage reads it from here: Live Ops
 * (owner/_active-jobs.js), the stranded-booking email (_stranded-bookings-core.js),
 * Market Demand (owner/market-demand.js), the customer's booking list
 * (booking/_customer-status.js) and the checkout follow-up
 * (cron/checkout-followup.js). Built from the rules that already own each
 * fact: terminal status, open custom quote, unfinished checkout, and payment
 * ready for staffing. It decides nothing new and writes nothing.
 */
export const BOOKING_STAGE = Object.freeze({
  COMPLETED: 'completed',
  CLOSED: 'closed',
  RETURN_VISIT: 'return_visit',
  IN_PROGRESS: 'in_progress',
  ARRIVED: 'arrived',
  EN_ROUTE: 'en_route',
  SCHEDULED: 'scheduled',
  AWAITING_ACCEPT: 'awaiting_accept',
  NEEDS_EASER: 'needs_easer',
  PAYMENT_HOLD: 'payment_hold',
  PAYMENT_UNFINISHED: 'payment_unfinished',
  QUOTE_OPEN: 'quote_open',
  RECEIVED: 'received',
});

/**
 * The owner's words for each stage, its pill colour, and who moves it next:
 * 'customer', 'owner', 'easer', or null when nothing is waiting.
 */
export const BOOKING_STAGE_INFO = Object.freeze({
  completed: Object.freeze({ label: 'Completed', kind: 'ok', waitingOn: null }),
  closed: Object.freeze({ label: 'Closed', kind: 'info', waitingOn: null }),
  return_visit: Object.freeze({ label: 'Return visit', kind: 'brand', waitingOn: 'easer' }),
  in_progress: Object.freeze({ label: 'In progress', kind: 'ok', waitingOn: 'easer' }),
  arrived: Object.freeze({ label: 'Arrived', kind: 'brand', waitingOn: 'easer' }),
  en_route: Object.freeze({ label: 'En route', kind: 'brand', waitingOn: 'easer' }),
  scheduled: Object.freeze({ label: 'Scheduled', kind: 'brand', waitingOn: null }),
  awaiting_accept: Object.freeze({ label: 'Awaiting accept', kind: 'info', waitingOn: 'easer' }),
  needs_easer: Object.freeze({ label: 'Needs Easer', kind: 'warn', waitingOn: 'owner' }),
  payment_hold: Object.freeze({ label: 'Payment needs fixing', kind: 'warn', waitingOn: 'customer' }),
  payment_unfinished: Object.freeze({ label: 'Payment not finished', kind: 'warn', waitingOn: 'customer' }),
  quote_open: Object.freeze({ label: 'Custom quote', kind: 'info', waitingOn: 'owner' }),
  received: Object.freeze({ label: 'Received', kind: 'info', waitingOn: 'owner' }),
});

/**
 * Every column bookingStage reads. A query whose rows are staged selects all of
 * them (2026-09-22: a rule read a column its query never selected, and was
 * wrong for every row). test-booking-stage checks each such query.
 */
export const BOOKING_STAGE_FIELDS = Object.freeze([
  'status', 'payment_status', 'payment_method_type', 'source',
  'assembler_id', 'assembler_accepted_at', 'return_visit_required',
  'total_price', 'confirmed_by', 'stripe_payment_intent_id', 'stripe_payment_method_id',
  'stripe_deposit_intent_id', 'deposit_amount',
  'financial_operation_key', 'financial_operation_type', 'financial_operation_started_at',
  'financial_reconciliation_required_at', 'cancellation_reconciliation_required_at',
  'stripe_dispute_id', 'stripe_dispute_status',
]);

/** The stage key for a booking row. */
export function bookingStage(booking) {
  const status = String(booking?.status || '').trim().toLowerCase();
  if (status === BOOKING_STATUS.COMPLETED) {
    return booking?.return_visit_required === true ? BOOKING_STAGE.RETURN_VISIT : BOOKING_STAGE.COMPLETED;
  }
  if (isTerminalBookingStatus(status)) return BOOKING_STAGE.CLOSED;
  if (status === BOOKING_STATUS.IN_PROGRESS) return BOOKING_STAGE.IN_PROGRESS;
  if (status === BOOKING_STATUS.ARRIVED) return BOOKING_STAGE.ARRIVED;
  if (status === BOOKING_STATUS.EN_ROUTE) return BOOKING_STAGE.EN_ROUTE;
  // The customer has not paid yet: nobody can work on it, and the customer moves it next.
  if (isUnfinishedCheckout(status, booking?.payment_status)) return BOOKING_STAGE.PAYMENT_UNFINISHED;
  if (isOpenCustomQuote(booking || {})) return BOOKING_STAGE.QUOTE_OPEN;
  if (booking?.assembler_id) {
    return booking?.assembler_accepted_at ? BOOKING_STAGE.SCHEDULED : BOOKING_STAGE.AWAITING_ACCEPT;
  }
  if (status === BOOKING_STATUS.CONFIRMED) {
    // Same payment gate as every assignment path: a held card, a deposit, a
    // saved card, or a job the owner recorded as paid offline.
    return isBookingPaymentReadyForStaffing(booking) || isOwnerManualOfflineBooking(booking)
      ? BOOKING_STAGE.NEEDS_EASER
      : BOOKING_STAGE.PAYMENT_HOLD;
  }
  return BOOKING_STAGE.RECEIVED;
}

/** Stage key plus the owner's words for it. */
export function describeBookingStage(booking) {
  const key = bookingStage(booking);
  return { key, ...BOOKING_STAGE_INFO[key] };
}

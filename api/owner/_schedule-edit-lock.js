// May the owner's Edit Booking dialog change this booking's date or time?
//
// One answer for both sides: api/owner/edit-booking.js refuses with it, and
// api/booking/list.js sends it with every booking as `schedule_edit_lock`, so
// the Edit dialog (owner/index.html) disables the date and time fields and
// shows this message instead of working the rule out for itself.
//
// A held payment covers one date (a card hold ends; a Klarna payment ends at
// its own deadline). Editing the fields checked nothing, so a date change on a
// held booking goes through a path that does: Move to a New Time
// (api/booking/reschedule.js) before the job, or the return visit after it.
// The message names the button the dashboard actually shows for this booking:
// api/booking/list.js sends owner_can_move and owner_can_update_return_visit,
// owner/index.html draws Move to a New Time and Update Return Visit from those
// two fields alone, and the lock below names a button only when its field is
// true. Under the dashboard's Financial hold (hasOpenPaymentAction) neither
// button is offered and the lock says so.

import { usesOwnerCreatedStripePayment } from '../_owner-easer.js';

export const OWNER_SCHEDULE_LOCK = Object.freeze({
  USE_MOVE: 'PAID_BOOKING_USE_MOVE',
  USE_RETURN_VISIT: 'PAID_BOOKING_USE_RETURN_VISIT',
  PAYMENT_ACTION_OPEN: 'PAID_BOOKING_PAYMENT_ACTION_OPEN',
  STARTED: 'PAID_BOOKING_SCHEDULE_LOCKED',
});

const STARTED_STATUSES = ['en_route', 'arrived', 'in_progress', 'completed'];
const RETURN_VISIT_STATUSES = ['confirmed', 'en_route', 'arrived', 'in_progress'];

/**
 * A payment step is running on this booking right now. The reschedule write
 * (api/booking/reschedule.js) refuses while any of these is set, so the
 * customer's Reschedule button (api/booking/track.js) and an Easer's time
 * proposal (api/booking/time-proposal.js) are refused by this same test.
 */
export function paymentOperationInFlight(booking = {}) {
  return Boolean(booking.financial_operation_key
    || booking.financial_operation_type
    || booking.financial_operation_started_at);
}

/**
 * The owner dashboard's Financial hold: a payment step running, or one that
 * needs reconciliation. The record draws no schedule button meanwhile, the
 * owner's Move and Edit refuse with openPaymentActionMessage, and
 * api/owner/schedule-return-visit.js refuses a return visit.
 */
export function hasOpenPaymentAction(booking = {}) {
  return paymentOperationInFlight(booking)
    || Boolean(booking.financial_reconciliation_required_at || booking.cancellation_reconciliation_required_at);
}

/** What the owner is told when hasOpenPaymentAction refuses a date change. */
export function openPaymentActionMessage(booking = {}) {
  return String(booking.financial_operation_type || '').startsWith('cancel_')
    ? 'A cancellation is in progress on this booking. Its date cannot be changed.'
    : 'This booking has a payment action open. Its date cannot be changed until that is resolved.';
}

/**
 * Which bookings can be continued on another day, and on what payment terms.
 *   owner-created, paid offline: no card involved.
 *   card booking: the card must be held (authorized); api/owner/schedule-return-visit.js
 *   then checks that the hold is still good when the return visit ends.
 *   An owner-created job with its money on our Stripe (usesOwnerCreatedStripePayment)
 *   is a card booking on every other path (completion, ledger), so it counts here too.
 */
export function returnVisitPaymentLane(booking = {}) {
  if (booking.source === 'owner_manual' && booking.payment_status === 'offline_recorded') return 'offline';
  if (booking.payment_status === 'authorized'
      && (booking.source !== 'owner_manual' || usesOwnerCreatedStripePayment(booking))) return 'card_hold';
  return null;
}

/**
 * Is "Move to a New Time" offered for this booking? api/booking/list.js sends
 * it as `owner_can_move` on every booking and owner/index.html draws the
 * button from that field alone, for owner-created and website bookings alike,
 * so the lock below never names a button that is not on the screen.
 */
export function ownerCanMoveAppointment(booking = {}) {
  return ['pending', 'confirmed'].includes(String(booking.status || ''))
    && !booking.return_visit_required
    && !hasOpenPaymentAction(booking);
}

/**
 * Is "Update Return Visit" offered for this booking's open return visit? Sent
 * as `owner_can_update_return_visit`; owner/index.html draws the button from
 * it on owner-created and website bookings alike. These are the bookings
 * api/owner/schedule-return-visit.js accepts.
 */
export function ownerCanUpdateReturnVisit(booking = {}) {
  return Boolean(booking.return_visit_required)
    && RETURN_VISIT_STATUSES.includes(String(booking.status || ''))
    && Boolean(returnVisitPaymentLane(booking))
    && !hasOpenPaymentAction(booking);
}

/** null when the date and time may be edited, else { code, message }. */
export function ownerScheduleEditLock(booking = {}) {
  if (String(booking.payment_status || '') !== 'authorized') return null;
  // A finished owner-created job: edits there only correct the record.
  if (booking.source === 'owner_manual' && booking.status === 'completed') return null;
  if (hasOpenPaymentAction(booking)) {
    return { code: OWNER_SCHEDULE_LOCK.PAYMENT_ACTION_OPEN, message: openPaymentActionMessage(booking) };
  }
  if (ownerCanMoveAppointment(booking)) {
    return { code: OWNER_SCHEDULE_LOCK.USE_MOVE, message: 'This booking has a payment hold. Use Move to a New Time to change its date or time.' };
  }
  if (ownerCanUpdateReturnVisit(booking)) {
    return { code: OWNER_SCHEDULE_LOCK.USE_RETURN_VISIT, message: 'This booking has a payment hold. Use Update Return Visit to change the return visit date.' };
  }
  return {
    code: OWNER_SCHEDULE_LOCK.STARTED,
    message: STARTED_STATUSES.includes(String(booking.status || ''))
      ? 'This booking has a payment hold and its job has started. Its date and time cannot be changed here.'
      : 'This booking has a payment hold. Its date and time cannot be changed here.',
  };
}

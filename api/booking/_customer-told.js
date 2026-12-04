// Has this customer ever been sent anything about this booking?
//
// Closing a booking the customer never heard of should stay silent: an email
// saying "cancelled" for a checkout they abandoned announces a booking they
// did not know they had. But once we have written to them about it (a payment
// link, a quote, a confirmation), closing it without a word leaves them
// holding a link to something that no longer exists. AAE-SWYEKDE7TW,
// 2026-12-04: the customer had our payment link, and the cancel path treated
// her as never notified because the booking was still unpaid.
//
// One answer, read by the owner cancel and by the unpaid-booking expiry.

export const CUSTOMER_REACHED_STATUSES = Object.freeze(['provider_accepted', 'sent', 'delivered', 'delivery_delayed']);

/**
 * { known: true, told: boolean } from the notification log, or
 * { known: false, told: null } when the log could not be read.
 */
export async function customerWasToldAboutBooking(sb, bookingId) {
  if (!sb || !bookingId) return { known: false, told: null };
  try {
    const { data, error } = await sb.from('notification_log')
      .select('id')
      .eq('booking_id', bookingId)
      .eq('recipient_type', 'customer')
      .in('status', CUSTOMER_REACHED_STATUSES)
      .limit(1);
    if (error) return { known: false, told: null };
    return { known: true, told: (data || []).length > 0 };
  } catch {
    return { known: false, told: null };
  }
}

/**
 * Does closing this booking send the customer an email?
 *
 * A booking that was confirmed, or one where money moved, always tells the
 * customer. A checkout that never finished tells them only if we already
 * wrote to them about it. An unreadable history keeps the older, silent rule.
 */
export async function closingEmailDecision(sb, booking, { moneyMoved = false } = {}) {
  const neverConfirmed = !booking?.confirmed_at
    && String(booking?.status || '') === 'pending'
    && ['pending', 'failed', 'not_required', 'card_saved', 'quote_pending_approval', 'quote_authorization_pending']
      .includes(String(booking?.payment_status || ''));
  if (!neverConfirmed || moneyMoved) return { send: true, reason: 'customer_knows' };
  const history = await customerWasToldAboutBooking(sb, booking.id);
  if (!history.known) return { send: false, reason: 'history_unknown' };
  return history.told
    ? { send: true, reason: 'customer_was_told' }
    : { send: false, reason: 'customer_never_told' };
}

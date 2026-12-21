/**
 * THE price breakdown a customer sees for their booking: a headline total with
 * its label, then rows that add up to it. Built from the fields
 * api/booking/track.js returns; the booking page (track.html) and the customer
 * app both render it and never do the math themselves.
 *
 * All amounts are cents.
 */
const CHARGED = new Set(['captured', 'partially_refunded', 'refunded', 'cancellation_fee_captured']);

export function customerPaymentSummary(b = {}) {
  const ownerManual = b.owner_manual_payment === true;
  const total = Math.max(0, Number(ownerManual
    ? b.total_price
    : (b.amount_charged != null ? b.amount_charged : b.total_price)) || 0);
  const paymentStatus = String(b.payment_status || '');
  // Sentence case, and no payment mechanics: before the job the figure is the
  // total, after it the total charged (owner, 2026-12-20).
  const totalLabel = ownerManual
    ? 'Total'
    : CHARGED.has(paymentStatus)
      ? 'Total charged'
      : (paymentStatus === 'deposit_paid' ? 'Deposit paid' : 'Total');

  if (total <= 0) return { total_label: totalLabel, total_cents: 0, rows: [], note: null };

  const rawRefunded = Math.max(0, Number(b.refund_amount) || 0);
  const refunded = ownerManual ? rawRefunded : Math.min(total, rawRefunded);
  const tax = Number(b.tax_amount) || 0;
  const call = Number(b.service_call_fee) || 0;
  // A gift card paid part of the price after tax; the total is the card's part.
  const giftCard = ownerManual ? 0 : Math.max(0, Number(b.gift_card_applied_cents) || 0);
  const rows = [{ label: 'Service & items', cents: Math.max(0, total + giftCard - tax - call), strong: false }];
  if (call > 0) rows.push({ label: 'Service call fee', cents: call, strong: false });
  if (tax > 0) rows.push({ label: 'Sales tax', cents: tax, strong: false });
  if (giftCard > 0) rows.push({ label: b.gift_card_last4 ? `Gift card ending ${b.gift_card_last4}` : 'Gift card', cents: -giftCard, strong: false });

  let note = null;
  if (ownerManual) {
    const gross = Math.max(0, Number(b.gross_payment_cents) || 0);
    const net = Math.max(0, Number(b.amount_collected_cents) || 0);
    // The headline already shows the total; it is not repeated as a row.
    if (gross > 0) rows.push({ label: 'Paid', cents: gross, strong: false });
    if (refunded > 0) rows.push({ label: 'Refunded', cents: -refunded, strong: false });
    if (gross > 0 || refunded > 0) rows.push({ label: 'Paid after refund', cents: net, strong: false });
    rows.push({ label: 'Balance due', cents: Number(b.remaining_balance_cents) || 0, strong: true });
    if (refunded > 0) note = 'Your refund does not add to the balance due.';
  } else if (refunded > 0) {
    rows.push({ label: 'Refunded', cents: -refunded, strong: false });
    rows.push({ label: 'Paid after refund', cents: total - refunded, strong: true });
  }
  return { total_label: totalLabel, total_cents: total, rows, note };
}

/**
 * The one sentence a booking confirmation says about paying, for every sender
 * of it (api/booking-confirmed.js when the page confirms, the Stripe webhook
 * when Stripe's notice lands first; one of the two sends, so they must say the
 * same thing). Plain text, from the booking row:
 *   card    "Nothing is charged today. We charge the $X total after the job is done."
 *   Klarna  "Klarna sends you your payment schedule. We finalize the charge after the job is done."
 * plus the gift card's part when one paid some of the price.
 */
export function customerConfirmationPaymentLine({ totalCents = 0, paymentMethodType = 'card', giftCardAppliedCents = 0, giftCardLast4 = '' } = {}) {
  const total = Math.max(0, Number(totalCents) || 0);
  if (total <= 0) return 'No payment has been collected for this request.';
  const klarna = String(paymentMethodType || '').toLowerCase() === 'klarna';
  const gift = Math.max(0, Number(giftCardAppliedCents) || 0);
  const last4 = String(giftCardLast4 || '').replace(/[^0-9]/g, '').slice(-4);
  return (klarna
    ? 'Klarna sends you your payment schedule. We finalize the charge after the job is done.'
    : `Nothing is charged today. We charge the $${(total / 100).toFixed(2)} total after the job is done.`)
    + (gift > 0 ? ` Your gift card${last4 ? ` ending ${last4}` : ''} paid $${(gift / 100).toFixed(2)} of the price.` : '');
}

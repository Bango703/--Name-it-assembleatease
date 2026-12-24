import { needsScheduledAuthorization } from './_booking-window.js';
import { SALES_TAX_RATE } from '../_source-of-truth.js';
import { appointmentTimestampMs } from './_appt-date.js';
import { meetsSameDayLeadTime, outdoorWindowProblem, sameDayLeadTimeMessage } from './_booking-slots.js';

/**
 * How a cart is paid for, decided by the server for any client that books
 * natively (the customer iPhone app). The three answers match what
 * api/booking.js requires of the same cart:
 *   quote      custom-quote item or nothing priced: card saved, price sent to approve
 *   save_card  appointment past the immediate window: card saved, held later
 *   pay_now    card held now, charged after the job
 */
export const CHECKOUT_PLAN = Object.freeze({ PAY_NOW: 'pay_now', SAVE_CARD: 'save_card', QUOTE: 'quote' });

// One sentence per plan, said once on the screen (owner, 2026-12-20: the
// price box said "Nothing is charged today. You pay after the job is done."
// and then the same thing again). For the customer the two card paths are
// the same: they pay after the job.
const PLAN_COPY = {
  [CHECKOUT_PLAN.PAY_NOW]: { button: 'Book now', note: 'You pay after the job is done.' },
  [CHECKOUT_PLAN.SAVE_CARD]: { button: 'Book now', note: 'You pay after the job is done.' },
  [CHECKOUT_PLAN.QUOTE]: { button: 'Request a quote', note: 'We send you a price to approve. Nothing is booked until you approve it.' },
};
// A cart with priced items and a custom-quote item: the total shown covers the
// priced items only, so the one note says the full price comes to approve.
const MIXED_QUOTE_NOTE = 'We send you the full price to approve. Nothing is booked until you approve it.';

export function checkoutPlan({ totalCents, hasCustomQuote, date, mixedQuote = false }) {
  const kind = (Number(totalCents) || 0) <= 0 || hasCustomQuote
    ? CHECKOUT_PLAN.QUOTE
    : (date && needsScheduledAuthorization(date) ? CHECKOUT_PLAN.SAVE_CARD : CHECKOUT_PLAN.PAY_NOW);
  const copy = PLAN_COPY[kind];
  return { kind, ...copy, ...(kind === CHECKOUT_PLAN.QUOTE && mixedQuote ? { note: MIXED_QUOTE_NOTE } : {}) };
}

/**
 * The names of items a cart asked for that the catalog no longer has, from
 * calculateBookingPricing's invalidItems ("Service: Item"), and the sentence.
 */
export function unavailableItemsMessage(invalidItems = []) {
  const names = [...new Set((invalidItems || []).map((entry) => {
    const [service, item] = String(entry).split(': ');
    return !item || /^unknown (?:service|item)$/i.test(item) ? service : item;
  }).filter(Boolean))];
  if (!names.length) return 'An item in your order is no longer offered. Remove it to continue.';
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} no longer offered. Remove ${names.length === 1 ? 'it' : 'them'} to continue.`;
}

/**
 * Refusals api/booking.js gives for a cart and time that are otherwise valid,
 * in one place so the price check (promo-preview) says them before any card
 * step instead of after the card is saved (owner, 2026-12-20). null when fine.
 * time is optional: a preview sent without one skips the time checks.
 */
export function bookingRequestProblem({ pricing, date, time = null, isQuoteRequest = false, now = Date.now() }) {
  const p = pricing || {};
  if (!isQuoteRequest && (Number(p.totalCents) || 0) > 0 && p.isAddonOnly) {
    return { code: 'ADDON_ONLY_NOT_ALLOWED', error: 'Add a main item to book an add-on.' };
  }
  if (date && time) {
    const startsAt = appointmentTimestampMs(date, time);
    if (startsAt == null || startsAt <= now) {
      return { code: 'APPOINTMENT_TIME_PASSED', error: 'That arrival window has started. Choose a later one.' };
    }
    // The lead time holds with the same-day fee on or off (api/booking/_booking-slots.js;
    // AAE-CVWDAVDADY, 2026-12-22). A quote request is exempt: nothing is booked
    // until the customer approves a price, and approval checks the time again
    // (quoteSlotStillOpen in api/booking/_quote-state.js).
    if (!isQuoteRequest && !meetsSameDayLeadTime(date, startsAt, now)) {
      return { code: 'SAME_DAY_LEAD_TIME', error: sameDayLeadTimeMessage() };
    }
    // Outdoor structures finish in daylight (quote requests included).
    const daylight = outdoorWindowProblem({ pricing: p, date, time, now: new Date(now) });
    if (daylight) return daylight;
  }
  return null;
}

function taxLabel() {
  return `Sales tax (${Number((SALES_TAX_RATE * 100).toFixed(2))}%)`;
}

/**
 * The price breakdown a customer reads before booking, in the order and words
 * book.html uses. Rows add up to the total.
 */
export function checkoutSummary(pricingWithPromo, promo, assemblecash = null, giftCard = null) {
  const p = pricingWithPromo || {};
  const cents = (value) => Math.max(0, Math.round(Number(value) || 0));
  // AssembleCash, when applied, replaces the tax and total (_assemblecash.js totalsAfterAssembleCash).
  const credit = assemblecash && cents(assemblecash.redeemCents) > 0 ? assemblecash : null;
  const fullTotal = credit ? cents(credit.totals.totalCents) : cents(p.totalCents);
  // A gift card pays part of the total after tax (api/_gift-cards.js).
  const giftCents = giftCard ? Math.min(fullTotal, cents(giftCard.appliedCents)) : 0;
  const total = fullTotal - giftCents;
  const customOnly = !!p.hasCustomQuote && cents(p.itemSubtotalCents) === 0;
  const rows = [];
  if (total > 0) {
    rows.push({ label: 'Subtotal', cents: cents(p.itemSubtotalCents) });
    if (cents(p.discountCents) > 0) rows.push({ label: `Bundle discount (${p.discountPct}%)`, cents: -cents(p.discountCents) });
    if (cents(p.promoDiscountCents) > 0) rows.push({ label: promo?.label || 'Promo discount', cents: -cents(p.promoDiscountCents) });
    if (credit) rows.push({ label: 'AssembleCash applied', cents: -cents(credit.redeemCents) });
    if (cents(p.serviceCallFeeCents) > 0) rows.push({ label: 'Service call fee', cents: cents(p.serviceCallFeeCents) });
    if (cents(p.sameDayFeeCents) > 0) rows.push({ label: 'Same-day service', cents: cents(p.sameDayFeeCents) });
    rows.push({ label: taxLabel(), cents: credit ? cents(credit.totals.taxCents) : cents(p.taxCents) });
    if (giftCents > 0) rows.push({ label: `Gift card ending ${giftCard.last4}`, cents: -giftCents });
  }
  return {
    rows,
    total_cents: total,
    // A mixed cart's total covers the priced items; the plan's one note says
    // the full price comes to approve, so the summary adds no second note.
    total_label: customOnly ? 'Custom quote' : (p.hasCustomQuote ? 'Priced items' : 'Total'),
    note: null,
  };
}

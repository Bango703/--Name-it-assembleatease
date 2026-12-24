import { BOOKING_STATUS } from '../_source-of-truth.js';
import { awaitingReplacementPro } from './_easer-no-show.js';
import { formatAppointmentDateShort } from './_appt-date.js';
import { bookingStage, BOOKING_STAGE } from './_booking-stage.js';
import { CUSTOMER_DECLINED_QUOTE_PREFIX, isOpenCustomQuote, isQuoteAwaitingPrice, QUOTE_SENT_PAYMENT_STATUSES } from './_quote-state.js';

// One sentence for a booked visit whose pro has not confirmed yet. Said the same
// way in the confirmation email and on the booking page: a promise the code
// keeps (a pro who never accepts means the customer gets the unassigned notice,
// never a name).
export const PRO_NAME_PROMISE = "We email you your pro's name when they confirm.";

// "Arriving Tue, Oct 20, between 10:00 AM and 12:00 PM." The whole window the
// customer booked, never only its start.
function arrivingText(b) {
  const day = formatAppointmentDateShort(b.date);
  const parts = String(b.time || '').split(/[-–—]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) return `Arriving ${day}, between ${parts[0]} and ${parts[parts.length - 1]}.`;
  if (parts.length === 1) return `Arriving ${day} at ${parts[0]}.`;
  return `Arriving ${day}.`;
}

/**
 * About how far away the pro is, while they share their location on the way
 * (api/_en-route-location.js arrivalMinutes decides the minutes and when there
 * are none). The owner's Live Ops line reuses it, so both read one sentence.
 * Null for anything that is not a positive number: the line is then absent,
 * never replaced by a reason.
 */
export function arrivalEstimateText(minutes) {
  const value = Number(minutes);
  if (minutes == null || !Number.isFinite(value) || value <= 0) return null;
  const m = Math.ceil(value);
  if (m <= 1) return 'Almost there.';
  if (m <= 10) return `About ${m} minutes away.`;
  if (m < 60) return `About ${Math.min(55, Math.max(10, Math.round(m / 5) * 5))} minutes away.`;
  return 'More than an hour away.';
}

/** A custom quote the owner has not priced yet (scripts/test-quote-customer-copy.mjs). */
export const QUOTE_REQUESTED_STATUS = Object.freeze({
  label: 'Quote requested',
  detail: "We'll email your price, usually within one business day.",
});

/**
 * The same quote after we wrote to the customer and they have not answered:
 * the owner's Leads board shows it as waiting on them (booking/_quote-turn.js).
 */
export const QUOTE_REPLY_NEEDED_STATUS = Object.freeze({
  label: 'Quote requested',
  detail: "We sent you a message about your request. Reply to it and we'll email your price.",
});

/**
 * A declined row is not always a booking the business turned away
 * (decline_reason, written by api/owner/quote-approve.js and
 * api/booking/_pending-expiry.js expiryDeclineReason; the test
 * scripts/test-customer-language.mjs holds the two in step):
 *   'quote_declined'  the customer turned the price down
 *   'quote_expired'   a quote or quote request closed without an answer
 *   'unfinished'      a checkout that was never paid closed
 *   'declined'        the business declined the booking
 */
export function declinedKind(b = {}) {
  const reason = String(b.decline_reason || '');
  if (reason.startsWith(CUSTOMER_DECLINED_QUOTE_PREFIX)) return 'quote_declined';
  if (/^Quote (?:expired|request expired)\b/.test(reason)) return 'quote_expired';
  if (QUOTE_SENT_PAYMENT_STATUSES.includes(String(b.payment_status || ''))) return 'quote_expired';
  if (/^(?:The appointment time passed before payment was finished|Card authorization was not completed|Request expired after)\b/.test(reason)) return 'unfinished';
  return 'declined';
}

const DECLINED_WORDS = Object.freeze({
  quote_declined: { label: 'Quote declined', detail: null },
  quote_expired: { label: 'Quote expired', detail: 'Request a new quote any time.' },
  unfinished: { label: 'Booking not finished', detail: 'Nothing was charged. Book again any time.' },
  declined: { label: 'Booking cancelled', detail: 'Call (979) 232-5139 to pick another time.' },
});

/**
 * THE words a customer sees for where their booking stands. Read by
 * api/booking/track.js (the booking page and the customer app's booking
 * screen) and api/booking/customer-bookings.js (the app's booking list), so a
 * booking never reads one way in the list and another when opened.
 *
 * Needs: status, payment_status, payment_method_type, payment_collected,
 * return_visit_required, return_visit_date, return_visit_time, assembler_id,
 * assembler_accepted_at, assembler_name, date, time, easer_no_show_confirmed_at,
 * decline_reason. (payment_method_type tells a custom quote waiting for its
 * price from any other pending booking: booking/_quote-state.js
 * isQuoteAwaitingPrice.)
 *
 * context.quoteWaitingOnCustomer: for a quote waiting for its price, whether
 * our last message is newer than theirs (booking/_quote-turn.js
 * quoteStatusContexts, the rule the Leads board uses). Unknown reads as no.
 *
 * Customer words only (owner, 2026-12-20): what is booked and what happens
 * next. Never matching, staffing, holds or bank checks.
 */
export function customerStatusLabel(b, context = {}) {
  if (b.status === BOOKING_STATUS.CANCELLED) return { label: 'Booking cancelled', detail: null };
  if (b.status === BOOKING_STATUS.DECLINED)  return { ...DECLINED_WORDS[declinedKind(b)] };
  if (b.return_visit_required) {
    const date = b.return_visit_date ? formatAppointmentDateShort(b.return_visit_date) : '';
    return {
      label: 'Return visit scheduled',
      detail: date
        ? `We return ${date}${b.return_visit_time ? `, ${b.return_visit_time}` : ''} to finish the job.`
        : 'We will confirm the day of your return visit with you.',
    };
  }
  if (b.status === BOOKING_STATUS.COMPLETED) {
    const paymentProcessed = b.payment_collected === true
      || ['captured', 'deposit_paid', 'partially_refunded', 'refunded'].includes(String(b.payment_status || '').toLowerCase());
    return { label: 'Job complete', detail: paymentProcessed ? 'Paid. Thank you.' : null };
  }
  if (b.status === BOOKING_STATUS.IN_PROGRESS) return { label: 'Work is underway', detail: null };
  if (b.status === BOOKING_STATUS.ARRIVED)     return { label: 'Your service pro has arrived', detail: null };
  if (b.status === BOOKING_STATUS.EN_ROUTE)    return { label: 'Your service pro is on the way', detail: null };
  if (awaitingReplacementPro(b)) {
    return { label: 'We are finding you a new pro', detail: 'We will confirm your pro and new time with you. You will not be charged for the missed visit.' };
  }
  if (b.assembler_accepted_at && b.assembler_name) {
    const first = (b.assembler_name || '').split(' ')[0];
    return { label: `${first} is confirmed for your job`, detail: arrivingText(b) };
  }
  // A custom quote waiting for its price is not an appointment yet. The reply
  // time is the one the owner's alarm ladder holds (api/_lead-queue.js); once
  // we wrote and wait on them, the board stops that clock and so do these words.
  if (isQuoteAwaitingPrice(b)) return { ...(context?.quoteWaitingOnCustomer === true ? QUOTE_REPLY_NEEDED_STATUS : QUOTE_REQUESTED_STATUS) };
  if (isOpenCustomQuote(b)) return { label: 'Your price is ready', detail: 'Approve it from the email we sent you.' };
  if (b.status === BOOKING_STATUS.CONFIRMED && b.payment_status === 'card_saved') {
    return { label: 'Booked', detail: 'Nothing has been charged. You pay after the job is done.' };
  }
  if (b.status === BOOKING_STATUS.CONFIRMED || b.assembler_id) return { label: 'Booked', detail: PRO_NAME_PROMISE };
  return { label: 'Booking received', detail: 'We will email you when it is confirmed.' };
}

/**
 * Where a booking is on its way to done, for the step tracker in the customer
 * app: Booked, Pro confirmed, On the way, Arrived, Done. Null when there is
 * nothing to track (cancelled, declined, or a return visit being arranged).
 * Same fields as customerStatusLabel.
 */
/**
 * A checkout that never completed: the booking row exists (the owner sees it
 * as "Payment not finished") but nothing was paid. The customer's own list
 * leaves it out; a booking only appears there once it is real. The stage is
 * the shared one (booking/_booking-stage.js), so the owner and the customer
 * are never told two different things.
 */
export function customerCheckoutUnfinished(b) {
  return bookingStage(b) === BOOKING_STAGE.PAYMENT_UNFINISHED;
}

export const CUSTOMER_PROGRESS_STEPS = Object.freeze(['Booked', 'Pro confirmed', 'On the way', 'Arrived', 'Done']);

export function customerProgress(b) {
  if (b.status === BOOKING_STATUS.CANCELLED || b.status === BOOKING_STATUS.DECLINED || b.return_visit_required) return null;
  // A quote is not a visit yet: nothing to track until it is approved.
  if (isOpenCustomQuote(b)) return null;
  let step = 0;
  if (b.status === BOOKING_STATUS.COMPLETED) step = 4;
  else if (b.status === BOOKING_STATUS.ARRIVED || b.status === BOOKING_STATUS.IN_PROGRESS) step = 3;
  else if (b.status === BOOKING_STATUS.EN_ROUTE) step = 2;
  else if (b.assembler_accepted_at && !awaitingReplacementPro(b)) step = 1;
  return { step, steps: CUSTOMER_PROGRESS_STEPS };
}

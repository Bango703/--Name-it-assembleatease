import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { esc, ownerEmail, sendEmail } from '../_email.js';
import { rateLimit } from '../_ratelimit.js';
import { logActivity } from './_activity.js';
import { sha256 } from '../_payment-security.js';
import { BOOKING_PAYMENT_METHOD, getKlarnaEligibility } from './_payment-method.js';
import { SCHEDULED_AUTHORIZATION_LEAD_DAYS } from './_booking-window.js';
import { formatAppointmentDate, formatCalendarDayLong } from './_appt-date.js';
import { prepareSavedCardSetup, savedCardSetupMatches, savesCardForRecovery, switchBookingToSavedCard } from './_saved-card-switch.js';
import {
  buildCustomerConsentRecord,
  CUSTOMER_TERMS_VERSION,
  PRIVACY_NOTICE_VERSION,
  validateCustomerLegalConsent,
} from '../_legal-consent.js';
import {
  canRecoverPaymentNow,
  hasValidGuestPaymentToken,
  hasValidPaymentRecoveryToken,
  isActivePaymentRecoveryBooking,
  isRecoverablePaymentIntentStatus,
  paymentClosedReason,
  validateBookingPaymentIntent,
} from './_pending-payment-recovery.js';

const BOOKING_SELECT = 'id, ref, source, service, date, time, amount_charged, status, payment_status, payment_method, external_platform, external_agreement_verified_at, external_payment_authorization_expires_at, dispatch_status, customer_name, customer_email, address, total_price, tax_amount, stripe_payment_intent_id, stripe_customer_id, guest_mutation_token_hash, payment_recovery_token_hash, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, cancellation_reconciliation_required_at, service_zip';

// The SetupIntent type this page creates; savedCardSetupMatches checks it at
// finalize, so a card saved for another flow can never finish this one.
const RECOVERY_CARD_SETUP_TYPE = 'payment_recovery_setup';

// When a saved card is checked, in the words /book uses (book.html, pinned by
// test-hold-timing-copy against SCHEDULED_AUTHORIZATION_LEAD_DAYS). The secure
// page and its confirmation email both say this sentence, so the customer is
// promised one thing. test-saved-card-switch holds it to the same number.
export const SAVED_CARD_TIMING_SENTENCE = 'We will verify it two days before your visit.';

// What a customer holding a link to a booking that can no longer be paid is
// told. Before this, a cancelled booking's link said "This page is busy for a
// moment ... Your booking and your place are unaffected" (AAE-SWYEKDE7TW).
export const CLOSED_PAYMENT_PAGES = Object.freeze({
  booking_closed: Object.freeze({ title: 'This booking is closed.', error: 'This booking is closed, so it can no longer be paid.', next: 'book' }),
  booking_completed: Object.freeze({ title: 'This booking is complete.', error: 'This booking is complete. No payment is needed here.', next: 'none' }),
  appointment_passed: Object.freeze({ title: 'This appointment time has passed.', error: 'This appointment time has passed, so this booking can no longer be paid.', next: 'book' }),
  appointment_passed_confirmed: Object.freeze({ title: 'This appointment time has passed.', error: 'This appointment time has passed. Contact us to choose a new time.', next: 'contact' }),
});

const CHARGED_PAYMENT_STATUSES = new Set(['captured', 'partially_refunded', 'refunded', 'cancellation_fee_captured', 'deposit_paid']);

export function closedPaymentPage(reason, booking = {}) {
  const page = CLOSED_PAYMENT_PAGES[reason];
  if (!page) return null;
  const nothingCharged = !(Number(booking.amount_charged || 0) > 0)
    && !CHARGED_PAYMENT_STATUSES.has(String(booking.payment_status || ''));
  const parts = [];
  if (nothingCharged && reason !== 'booking_completed') parts.push('Nothing was charged.');
  if (page.next === 'book') parts.push('<a href="https://www.assembleatease.com/book">Book a new time</a>');
  else if (page.next === 'contact') parts.push('Contact us to choose a new time.');
  else parts.push('No payment is needed here.');
  return { title: page.title, body: parts.join(' ') };
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method === 'GET') return renderRecoveryPage(req, res);
  if (req.method === 'POST') return startRecovery(req, res);
  return res.status(405).json({ error: 'Method not allowed' });
}

async function renderRecoveryPage(req, res) {
  const bookingId = String(req.query?.bookingId || '').trim();
  const token = String(req.query?.token || '').trim();
  if (!bookingId || !token) {
    return res.status(400).send(buildSimplePage('This payment link is incomplete.', 'Contact AssembleAtEase for a new secure link.'));
  }

  const state = await loadRecoveryState({ bookingId, token, allowAlreadyConfirmed: true });
  if (!state.ok && state.closedReason) {
    const page = closedPaymentPage(state.closedReason, state.booking);
    return res.status(410).send(buildSimplePage(page.title, page.body));
  }
  if (!state.ok) {
    const status = state.status || 410;
    // Only 410 means the link itself is finished. A 409 is something else
    // holding the booking for a second and a 5xx is us. Telling her the link
    // is dead in either of those cases is what had her asking for a new link
    // over and over, each one reporting the same thing.
    const temporary = status >= 500 || status === 409;
    return res.status(status).send(temporary
      ? buildSimplePage('This page is busy for a moment.', 'Refresh in a minute. Your booking and your place are unaffected.')
      : buildSimplePage('This payment link is no longer available.', 'Contact AssembleAtEase if your booking still needs payment.'));
  }
  if (state.alreadyConfirmed) {
    if (state.booking.external_platform === 'thumbtack') {
      const breakdown = formatThumbtackBreakdown(state.booking);
      return res.status(200).send(buildSimplePage('Card hold confirmed.', `Your card has a temporary hold for ${esc(breakdown.total)}. Nothing has been charged. AssembleAtEase will charge this amount after the job is marked complete.`));
    }
    if (state.booking.payment_status === 'card_saved') {
      return res.status(200).send(buildSimplePage('Your booking is confirmed.', `Your card is saved for booking ${esc(state.booking.ref)}. Nothing has been charged.`));
    }
    return res.status(200).send(buildSimplePage('Your booking is already confirmed.', `Booking ${esc(state.booking.ref)} does not need another card hold.`));
  }

  return res.status(200).send(buildRecoveryPage({ booking: state.booking, token, thumbtack: state.booking.external_platform === 'thumbtack' }));
}

async function startRecovery(req, res) {
  const ip = String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  try {
    if (!await rateLimit(ip, 'booking')) return res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
  } catch (rateError) {
    console.error('[payment-recovery] Rate limiter unavailable:', rateError?.message || rateError);
  }

  const bookingId = String(req.body?.bookingId || '').trim();
  const token = String(req.body?.token || '').trim();
  if (!bookingId || !token) return res.status(400).json({ error: 'Secure booking credentials are required.' });

  const state = await loadRecoveryState({ bookingId, token, allowAlreadyConfirmed: true });
  if (!state.ok) return res.status(state.status || 410).json({ error: state.publicError || 'This payment link is no longer available.' });
  if (state.alreadyConfirmed) return res.status(200).json({ confirmed: true, bookingRef: state.booking.ref });

  const { booking, intent, sb } = state;
  // The card this page saved for a later visit: confirm the booking with it.
  if (req.body?.action === 'finalize_card') return finalizeSavedCard(req, res, state);
  const thumbtackStripeFlow = booking.external_platform === 'thumbtack';
  if (thumbtackStripeFlow) {
    const consent = validateCustomerLegalConsent({
      termsAccepted: req.body?.termsAccepted,
      termsVersion: req.body?.termsVersion,
      privacyNoticeVersion: req.body?.privacyNoticeVersion,
    });
    if (!consent.ok) return res.status(consent.status).json({ error: consent.error, code: consent.code });
    const consentRecord = buildCustomerConsentRecord(req, 'online_checkout_checkbox', consent);
    const { data: consentRows, error: consentError } = await sb.from('bookings').update(consentRecord)
      .eq('id', booking.id)
      .eq('status', booking.status)
      .eq('payment_status', booking.payment_status)
      .eq('stripe_payment_intent_id', intent.id)
      .eq('payment_recovery_token_hash', booking.payment_recovery_token_hash)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null)
      .select('id');
    if (consentError || !consentRows?.length) {
      return res.status(consentError ? 503 : 409).json({ error: 'Your agreement could not be saved safely. No card hold was attempted.' });
    }
  }
  // booking-confirmed and the Stripe webhook only promote payment_status=pending.
  // Reset a prior failed row after live Stripe validation, including the case
  // where Stripe already reached requires_capture before the failed state was
  // recorded locally.
  if (booking.payment_status === 'failed') {
    const { data: resetRows, error: resetError } = await sb.from('bookings').update({ payment_status: 'pending' })
      .eq('id', booking.id)
      .eq('status', booking.status)
      .eq('payment_status', 'failed')
      .eq('stripe_payment_intent_id', intent.id)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null)
      .select('id');
    if (resetError) return res.status(503).json({ error: 'Payment recovery could not be prepared. Please try again.' });
    if (!resetRows?.length) {
      const { data: current } = await sb.from('bookings')
        .select('id, status, payment_status, stripe_payment_intent_id, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, cancellation_reconciliation_required_at')
        .eq('id', booking.id)
        .maybeSingle();
      const safelyResetByConcurrentRequest = current?.status === booking.status
        && current?.payment_status === 'pending'
        && current?.stripe_payment_intent_id === intent.id
        && !hasActiveFinancialOperation(current);
      if (!safelyResetByConcurrentRequest) {
        return res.status(409).json({ error: 'Booking payment state changed. Reload this secure link.' });
      }
    }
    booking.payment_status = 'pending';
  }

  const currentState = await verifyRecoveryStillUnlocked({ sb, booking, intent });
  if (!currentState.ok) {
    return res.status(currentState.status).json({
      error: currentState.status >= 500
        ? 'Booking payment state could not be verified. Please try again.'
        : 'Another payment or cancellation operation is in progress. Reload this secure link later.',
      code: currentState.status === 409 ? 'FINANCIAL_OPERATION_IN_PROGRESS' : 'PAYMENT_RECOVERY_STATE_UNAVAILABLE',
    });
  }

  if (intent.status === 'requires_capture') {
    return res.status(200).json({
      alreadyAuthorized: true,
      activeJob: isActivePaymentRecoveryBooking(booking),
      bookingId: booking.id,
      bookingRef: booking.ref,
    });
  }
  if (intent.status === 'canceled') {
    if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking);
    const replacement = await createReplacementIntent({ sb, booking, deadIntent: intent });
    if (!replacement.ok) return res.status(replacement.status).json({ error: replacement.error });
    return res.status(200).json({
      ready: true,
      replaced: true,
      activeJob: isActivePaymentRecoveryBooking(booking),
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      clientSecret: replacement.clientSecret,
      bookingId: booking.id,
      bookingRef: booking.ref,
    });
  }
  if (!isRecoverablePaymentIntentStatus(intent.status)) {
    return res.status(409).json({ error: 'This payment cannot be continued right now. Contact AssembleAtEase.' });
  }
  if (!intent.client_secret) {
    return res.status(409).json({ error: 'This payment link can no longer be used. Contact AssembleAtEase.' });
  }

  // A checkout left open on a method that is not a card (live, 2026-12-03: a
  // Klarna booking sat unfinished, and this page offered only a card form that
  // Stripe refuses on a Klarna payment). Klarna is offered again; a card, when
  // the customer asks for one, replaces the open payment under the lock.
  if (!paymentAcceptsCard(intent)) {
    // Klarna pays for visits inside its own window only (_booking-window.js).
    // A booking moved past it, or left open until it was, finishes by card.
    const klarnaDate = getKlarnaEligibility({ enabled: true, date: booking.date, amountCents: Number(booking.total_price) });
    const klarnaPastWindow = paymentOffersKlarna(intent) && klarnaDate.reason === 'future_booking';
    const notice = klarnaPastWindow
      ? `Klarna is available for appointments through ${formatCalendarDayLong(klarnaDate.lastDate)}. Pay by card for this date.`
      : null;
    const wantsCard = req.body?.method === 'card' || !paymentOffersKlarna(intent) || klarnaPastWindow;
    if (wantsCard) {
      // A visit past the card window: the card is saved now and the open
      // payment is cancelled only when the save finishes (finalize_card).
      if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking, { notice });
      const switched = await createReplacementIntent({ sb, booking, deadIntent: intent, cancelOpenIntent: true });
      if (switched.alreadyAuthorized) {
        return res.status(200).json({ alreadyAuthorized: true, bookingId: booking.id, bookingRef: booking.ref });
      }
      if (!switched.ok) return res.status(switched.status).json({ error: switched.error });
      return res.status(200).json({
        ready: true,
        replaced: true,
        method: 'card',
        ...(notice ? { notice } : {}),
        activeJob: isActivePaymentRecoveryBooking(booking),
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
        clientSecret: switched.clientSecret,
        bookingId: booking.id,
        bookingRef: booking.ref,
      });
    }
    return res.status(200).json({
      ready: true,
      method: 'klarna',
      activeJob: isActivePaymentRecoveryBooking(booking),
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      clientSecret: intent.client_secret,
      // Stripe's own reason for the last attempt: only Klarna refusing it is called a decline.
      klarnaDeclined: intent.last_payment_error?.code === 'payment_method_provider_decline',
      billing: {
        name: booking.customer_name || undefined,
        email: booking.customer_email || undefined,
        address: { country: 'US' },
      },
      bookingId: booking.id,
      bookingRef: booking.ref,
    });
  }

  // An open card payment for a visit past the card window is not confirmed
  // here: the card is saved instead, and that payment is cancelled when the
  // save finishes.
  if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking);

  return res.status(200).json({
    method: 'card',
    ready: true,
    thumbtackStripeFlow,
    activeJob: isActivePaymentRecoveryBooking(booking),
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
    clientSecret: intent.client_secret,
    bookingId: booking.id,
    bookingRef: booking.ref,
  });
}

async function loadRecoveryState({ bookingId, token, allowAlreadyConfirmed = false }) {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_PUBLISHABLE_KEY) {
    return { ok: false, status: 503, publicError: 'Secure payment recovery is not configured.' };
  }
  const sb = getSupabase();
  const { data: booking, error } = await sb.from('bookings')
    .select(BOOKING_SELECT)
    .eq('id', bookingId)
    .maybeSingle();
  if (error) return { ok: false, status: 503, publicError: 'Booking payment state could not be verified.' };
  if (!booking) return { ok: false, status: 410 };
  if (booking.external_platform === 'thumbtack') {
    const expiry = Date.parse(booking.external_payment_authorization_expires_at || '');
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      return { ok: false, status: 410, publicError: 'This payment link has expired. Contact AssembleAtEase for a new secure link.' };
    }
    if (booking.source !== 'owner_manual' || !booking.external_agreement_verified_at) {
      return { ok: false, status: 409, publicError: 'This payment request could not be matched to the booking. Contact AssembleAtEase.' };
    }
  }
  if (booking.payment_recovery_token_hash) {
    if (!recoveryLinkTokenAccepted(booking, token)) return { ok: false, status: 410 };
  } else {
    if (!hasValidGuestPaymentToken(booking, token)) return { ok: false, status: 410 };
    const legacyHash = sha256(token);
    const { data: initialized, error: initializeError } = await sb.from('bookings')
      .update({ payment_recovery_token_hash: legacyHash })
      .eq('id', booking.id)
      .eq('guest_mutation_token_hash', booking.guest_mutation_token_hash)
      .is('payment_recovery_token_hash', null)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null)
      .select('id');
    // A row that would not take the write is almost always momentary: another
    // request is holding the financial lock. Telling her the link is no longer
    // available is the exact wrong answer — it is the sentence that sent her
    // back asking for another link. Say try again, and mean it.
    if (initializeError) return { ok: false, status: 503, publicError: 'Secure payment could not be prepared. Please try again in a moment.' };
    if (!initialized?.length) {
      return { ok: false, status: 409, publicError: 'This payment is already being updated. Reload this page in a moment.' };
    }
    booking.payment_recovery_token_hash = legacyHash;
  }
  if (hasActiveFinancialOperation(booking)) {
    return {
      ok: false,
      status: 409,
      publicError: 'Another payment or cancellation operation is in progress. Try this secure link again later.',
    };
  }

  const fullyConfirmed = booking.status === 'confirmed' && booking.payment_status === 'authorized';
  // A card this page (or checkout) saved for a later visit owes nothing here
  // either; its hold is placed by the scheduled-payment job.
  const savedCardConfirmed = booking.status === 'confirmed' && booking.payment_status === 'card_saved';
  if (allowAlreadyConfirmed && (fullyConfirmed || savedCardConfirmed)) return { ok: true, alreadyConfirmed: true, booking, sb };
  // The shared gate deliberately excludes 'authorized', because Track and the
  // owner's send button must not offer payment on a booking that owes nothing.
  // Here we have the live intent, so we can allow the one case the gate cannot
  // see: a row that says authorized while the Stripe hold has actually died.
  const activeJobAlreadyAuthorized = isActiveWorkStatus(booking.status)
    && booking.payment_status === 'authorized'
    && !!booking.stripe_payment_intent_id;
  // A booking that is closed, or whose appointment has started before its
  // first payment, is final: say which, rather than "busy, try again".
  const closedReason = paymentClosedReason(booking);
  if (closedReason && !activeJobAlreadyAuthorized) {
    return {
      ok: false,
      status: 410,
      closedReason,
      booking,
      publicError: CLOSED_PAYMENT_PAGES[closedReason].error,
    };
  }
  if (!canRecoverPaymentNow(booking) && !activeJobAlreadyAuthorized) {
    return {
      ok: false,
      status: 409,
      publicError: 'This booking is not in a recoverable payment state. Contact AssembleAtEase.',
    };
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
  } catch (stripeError) {
    console.error('[payment-recovery] Stripe lookup failed:', stripeError?.message || stripeError);
    return { ok: false, status: 502, publicError: 'Payment status could not be confirmed. Please try again.' };
  }
  const validation = validateBookingPaymentIntent(booking, intent);
  if (!validation.ok) {
    console.error('[payment-recovery] PaymentIntent mismatch:', {
      bookingId: booking.id,
      paymentIntentId: intent?.id || null,
      errors: validation.errors,
    });
    return { ok: false, status: 409, publicError: 'Payment details do not match this booking. Contact AssembleAtEase.' };
  }

  if (intent.status !== 'requires_capture' && intent.status !== 'canceled' && !isRecoverablePaymentIntentStatus(intent.status)) {
    return { ok: false, status: 409, publicError: 'This payment can no longer be continued. Contact AssembleAtEase.' };
  }
  return { ok: true, booking, intent, stripe, sb };
}

/**
 * Does this token open the secure page for a booking that already has a
 * recovery token? The current recovery token always does. The checkout's own
 * guest token does too (not on a Thumbtack job, whose link is the only key):
 * /book sends a customer back from an unfinished Klarna payment with it, and
 * the checkout follow-up email (api/cron/checkout-followup.js, 15 minutes)
 * replaces the recovery token. Without this, a customer who spent longer than
 * that in Klarna came back to "This payment link is no longer available" on a
 * booking that could still be paid. The guest token already lets her cancel
 * or move this booking and confirm its payment (api/booking-confirmed.js).
 */
export function recoveryLinkTokenAccepted(booking = {}, token) {
  if (hasValidPaymentRecoveryToken(booking, token)) return true;
  return booking.external_platform !== 'thumbtack' && hasValidGuestPaymentToken(booking, token);
}

function isActiveWorkStatus(status) {
  return ['en_route', 'arrived', 'in_progress'].includes(String(status || ''));
}

export function paymentAcceptsCard(intent) {
  return (intent?.payment_method_types || []).includes('card');
}

export function paymentOffersKlarna(intent) {
  return (intent?.payment_method_types || []).includes('klarna');
}

async function sendSavedCardSetup(res, booking, { notice = null } = {}) {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let setupIntent;
  try {
    ({ setupIntent } = await prepareSavedCardSetup(booking, {
      stripe,
      type: RECOVERY_CARD_SETUP_TYPE,
      // One SetupIntent per open payment and appointment date, so a reload
      // returns the same one instead of a second card form.
      idempotencyKey: `recovery-card-setup-${booking.id}-${booking.stripe_payment_intent_id || 'none'}-${booking.date}`,
      customerSource: 'payment_recovery',
    }));
  } catch (error) {
    console.error('[payment-recovery] card setup could not be prepared:', error?.message || error);
    return res.status(502).json({ error: 'We could not open the card form just now. Please try again in a moment.' });
  }
  return res.status(200).json({
    ready: true,
    method: 'card',
    mode: 'save',
    ...(notice ? { notice } : {}),
    // A card saved earlier whose booking update did not finish goes straight
    // to finalize; the customer never enters the card twice.
    setupComplete: setupIntent.status === 'succeeded',
    activeJob: false,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
    clientSecret: setupIntent.client_secret,
    setupIntentId: setupIntent.id,
    bookingId: booking.id,
    bookingRef: booking.ref,
  });
}

/**
 * The card is saved (the page confirmed the SetupIntent). Confirm the booking
 * with it through the one saved-card switch: the open payment is cancelled
 * under the booking's financial lock, the row becomes confirmed / card_saved,
 * and the booking is offered to Easers. A payment the customer finished a
 * moment ago is kept and reported back instead.
 */
async function finalizeSavedCard(req, res, { booking, stripe, sb }) {
  if (booking.status !== 'pending' || booking.external_platform === 'thumbtack') {
    return res.status(409).json({ error: 'This booking changed a moment ago. Reload this page.', code: 'SAVED_CARD_NOT_AVAILABLE' });
  }
  const setupIntentId = String(req.body?.setupIntentId || '').trim();
  if (!setupIntentId.startsWith('seti_')) return res.status(400).json({ error: 'Your card was not saved. Reload this page and try again.' });
  let setupIntent;
  try {
    setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
  } catch (error) {
    console.error('[payment-recovery] SetupIntent lookup failed:', error?.message || error);
    return res.status(502).json({ error: 'Your card could not be checked just now. Please try again in a moment.' });
  }
  if (!savedCardSetupMatches(setupIntent, booking, { type: RECOVERY_CARD_SETUP_TYPE })) {
    return res.status(409).json({ error: 'This card does not match this booking. Reload this page and try again.', code: 'SAVED_CARD_SETUP_MISMATCH' });
  }

  const switched = await switchBookingToSavedCard({
    sb,
    stripe,
    booking,
    setupIntent,
    confirmedBy: 'payment_recovery_card_setup',
    actorName: booking.customer_name || 'Customer',
    match: { payment_recovery_token_hash: booking.payment_recovery_token_hash },
  });
  if (switched.alreadyPaid) {
    return res.status(200).json({ alreadyAuthorized: true, bookingId: booking.id, bookingRef: booking.ref });
  }
  if (!switched.ok) return res.status(switched.status || 409).json({ error: switched.error, code: switched.code });
  if (!switched.alreadyFinalized) await sendSavedCardEmails(booking, switched);
  return res.status(200).json({ confirmed: true, savedCard: true, bookingId: booking.id, bookingRef: booking.ref });
}

async function sendSavedCardEmails(booking, { automaticDispatch }) {
  const firstName = String(booking.customer_name || '').trim().split(/\s+/)[0] || 'there';
  const when = `${formatAppointmentDate(booking.date)}${booking.time ? `, ${booking.time}` : ''}`;
  const total = formatMoney(booking.total_price);
  const results = await Promise.all([
    sendEmail({
      to: booking.customer_email,
      subject: `Your booking is confirmed - ${booking.ref}`,
      replyTo: ownerEmail(),
      html: `<p>Hi ${esc(firstName)},</p><p>Your ${esc(booking.service)} on <strong>${esc(when)}</strong> is confirmed.</p><p>Your card is saved. Nothing has been charged. ${esc(SAVED_CARD_TIMING_SENTENCE)} Payment is processed only after the job is complete.</p><p>Booking reference: <strong>${esc(booking.ref)}</strong></p>`,
      meta: { bookingId: booking.id, notificationType: 'booking_confirmed', recipientType: 'customer' },
    }),
    sendEmail({
      to: ownerEmail(),
      subject: `Booking confirmed with a saved card - ${booking.ref}`,
      replyTo: booking.customer_email,
      html: `<p><strong>${esc(booking.ref)}</strong> (${esc(booking.service)}, ${esc(when)}) was finished on the secure payment page with a saved card. Any unfinished payment on it was cancelled.</p><p>The ${esc(total)} authorization runs ${SCHEDULED_AUTHORIZATION_LEAD_DAYS} days before the visit. ${automaticDispatch ? 'Offers went to Easers.' : 'Assign an Easer from the dashboard.'}</p>`,
      meta: { bookingId: booking.id, notificationType: 'booking_confirmed', recipientType: 'owner' },
    }),
  ]).catch(error => [{ ok: false, error: error?.message || String(error) }]);
  for (const result of results) {
    if (!result?.ok) console.error('[payment-recovery] saved-card email failed:', result?.error || result?.reason || 'unknown');
  }
}

async function createReplacementIntent({ sb, booking, deadIntent, cancelOpenIntent = false }) {
  const amount = Math.round(Number(booking.total_price || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, status: 409, error: 'This booking has no payment amount. Contact AssembleAtEase.' };
  }

  const operationKey = `payment-recovery-replace:${booking.id}:${deadIntent.id}`;
  const { data: lockRows, error: lockError } = await sb.from('bookings').update({
    financial_operation_key: operationKey,
    financial_operation_type: 'payment_recovery_replacement',
    financial_operation_started_at: new Date().toISOString(),
  })
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .eq('stripe_payment_intent_id', deadIntent.id)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null)
    .select('id');
  if (lockError) return { ok: false, status: 503, error: 'Payment could not be prepared. Please try again.' };
  if (!lockRows?.length) return { ok: false, status: 409, error: 'This payment is already being updated. Reload this page in a moment.' };

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  if (cancelOpenIntent) {
    // The lock is held, so the webhook leaves this booking alone while the open
    // payment is cancelled. If the customer finished it a moment ago, keep it.
    let live;
    try {
      live = await stripe.paymentIntents.retrieve(deadIntent.id);
      if (live.status === 'requires_capture') {
        await releaseReplacementLock(sb, booking.id, operationKey);
        return { ok: false, alreadyAuthorized: true };
      }
      if (live.status !== 'canceled') {
        if (!isRecoverablePaymentIntentStatus(live.status)) throw new Error(`payment is ${live.status}`);
        live = await stripe.paymentIntents.cancel(deadIntent.id);
      }
      if (live.status !== 'canceled') throw new Error(`Stripe returned ${live.status} after cancellation`);
    } catch (error) {
      console.error('[payment-recovery] open payment could not be switched to card:', error?.message || error);
      await releaseReplacementLock(sb, booking.id, operationKey);
      return { ok: false, status: 409, error: 'This payment could not be switched to a card. Reload this page, or contact AssembleAtEase at (979) 232-5139.' };
    }
  }
  const params = {
    amount,
    currency: 'usd',
    ...(booking.stripe_customer_id ? { customer: booking.stripe_customer_id } : {}),
    capture_method: 'manual',
    setup_future_usage: 'off_session',
    payment_method_types: ['card'],
    receipt_email: booking.customer_email,
    statement_descriptor_suffix: 'ASSEMBLEATEASE',
    description: `Payment recovery - ${booking.service} - ${booking.customer_name}`,
    metadata: {
      bookingRef: booking.ref,
      bookingId: booking.id,
      type: 'customer_booking',
      // Confirmation and the webhook both match this against the booking row.
      paymentMethodType: BOOKING_PAYMENT_METHOD.CARD,
      replacesPaymentIntentId: deadIntent.id,
    },
  };

  let created;
  try {
    created = await stripe.paymentIntents.create(params, {
      idempotencyKey: `recovery-replace-${booking.id}-${deadIntent.id}-${amount}`,
    });
  } catch (error) {
    await releaseReplacementLock(sb, booking.id, operationKey);
    console.error('[payment-recovery] replacement intent creation failed:', error?.message || error);
    return { ok: false, status: 502, error: 'We could not start a new payment just now. Please try again in a moment.' };
  }

  const validation = validateBookingPaymentIntent({ ...booking, stripe_payment_intent_id: created.id }, created);
  if (!created.client_secret || !validation.ok || !isRecoverablePaymentIntentStatus(created.status)) {
    await cancelUnlinkedIntent({ stripe, sb, bookingId: booking.id, paymentIntentId: created.id });
    await releaseReplacementLock(sb, booking.id, operationKey);
    return { ok: false, status: 502, error: 'We could not start a new payment just now. Please try again in a moment.' };
  }

  const { data: linked, error: linkError } = await sb.from('bookings').update({
    stripe_payment_intent_id: created.id,
    payment_status: 'pending',
    // The stored deadline described the hold that just died. Leaving it would
    // have the expiry monitor reporting a date that belongs to nothing. The
    // real one is recorded when this replacement is authorized.
    authorization_capture_before: null,
    // A Klarna checkout switched to card is a card booking from here on;
    // leaving 'klarna' would make confirmation reject the card hold.
    payment_method_type: BOOKING_PAYMENT_METHOD.CARD,
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
  })
    .eq('id', booking.id)
    .eq('financial_operation_key', operationKey)
    .eq('stripe_payment_intent_id', deadIntent.id)
    .select('id');
  if (linkError || !linked?.length) {
    const { data: current } = await sb.from('bookings')
      .select('stripe_payment_intent_id')
      .eq('id', booking.id)
      .maybeSingle();
    if (current?.stripe_payment_intent_id !== created.id) {
      await cancelUnlinkedIntent({ stripe, sb, bookingId: booking.id, paymentIntentId: created.id });
      await releaseReplacementLock(sb, booking.id, operationKey);
      return { ok: false, status: 503, error: 'Payment could not be saved safely. Contact AssembleAtEase.' };
    }
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'payment_intent_replaced',
    actorType: 'customer',
    actorName: booking.customer_name || 'Customer',
    description: 'A replacement payment authorization was prepared for the customer.',
    metadata: { previousPaymentIntentId: deadIntent.id, paymentIntentId: created.id },
  }).catch(() => {});
  return { ok: true, clientSecret: created.client_secret };
}

async function releaseReplacementLock(sb, bookingId, operationKey) {
  const { error } = await sb.from('bookings').update({
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
  }).eq('id', bookingId).eq('financial_operation_key', operationKey);
  if (error) console.error('[payment-recovery] replacement lock release failed:', error.message || error);
}

async function cancelUnlinkedIntent({ stripe, sb, bookingId, paymentIntentId }) {
  try {
    const latest = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (latest.status === 'canceled') return true;
    if (latest.status === 'succeeded') throw new Error('unlinked payment unexpectedly succeeded');
    const cancelled = await stripe.paymentIntents.cancel(paymentIntentId);
    if (cancelled?.status !== 'canceled') throw new Error(`Stripe returned ${cancelled?.status || 'unknown'} after cancellation`);
    return true;
  } catch (error) {
    console.error('[payment-recovery] unlinked intent needs reconciliation:', error?.message || error);
    await sb.from('bookings').update({
      dispatch_paused: true,
      needs_manual_dispatch: true,
      financial_reconciliation_required_at: new Date().toISOString(),
      financial_reconciliation_reason: 'An unlinked payment authorization could not be confirmed cancelled.',
    }).eq('id', bookingId).is('financial_reconciliation_required_at', null);
    await logActivity(sb, {
      bookingId,
      eventType: 'payment_recovery_unlinked_intent_reconciliation_required',
      actorType: 'system',
      actorName: 'payment-recovery',
      description: 'A newly created unlinked payment authorization could not be confirmed cancelled and requires owner review.',
      metadata: { paymentIntentId, error: error?.message || String(error) },
    }).catch(() => {});
    return false;
  }
}

async function verifyRecoveryStillUnlocked({ sb, booking, intent }) {
  const { data, error } = await sb.from('bookings')
    .select('id')
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .eq('stripe_payment_intent_id', intent.id)
    .eq('payment_recovery_token_hash', booking.payment_recovery_token_hash)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null)
    .maybeSingle();
  if (error) return { ok: false, status: 503 };
  return data ? { ok: true } : { ok: false, status: 409 };
}

function hasActiveFinancialOperation(booking) {
  return Boolean(
    booking?.financial_operation_key
    || booking?.financial_operation_type
    || booking?.financial_operation_started_at
    || booking?.financial_reconciliation_required_at
    || booking?.cancellation_reconciliation_required_at,
  );
}

function setSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src https://js.stripe.com 'unsafe-inline'; style-src 'unsafe-inline'; frame-src https://js.stripe.com https://hooks.stripe.com; connect-src 'self' https://api.stripe.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
}

function buildRecoveryPage({ booking, token, thumbtack = false }) {
  const amount = `$${(Number(booking.total_price || 0) / 100).toFixed(2)}`;
  const breakdown = thumbtack ? formatThumbtackBreakdown(booking) : null;
  const summary = thumbtack
    ? `<div class="row"><span>Service subtotal</span><span>${esc(breakdown.subtotal)}</span></div><div class="row"><span>Sales tax</span><span>${esc(breakdown.tax)}</span></div><div class="row total-row"><span>Total hold</span><strong class="total">${esc(breakdown.total)}</strong></div>`
    : `<div class="row"><span>Total</span><strong class="total">${esc(amount)}</strong></div>`;
  const bookingIdJson = jsonForScript(booking.id);
  const tokenJson = jsonForScript(token);
  const consentHtml = thumbtack
    ? `<div class="terms"><p>AssembleAtEase will place a temporary hold for <strong>${esc(amount)}</strong> on your card. Nothing is charged today. AssembleAtEase will charge this amount after the job is marked complete. Your bank controls how quickly a released hold disappears.</p><label><input id="consent" type="checkbox"> I authorize this card hold and the later charge for this amount. I have reviewed the <a href="/terms" target="_blank" rel="noreferrer">Terms</a> and <a href="/privacy" target="_blank" rel="noreferrer">Privacy Notice</a>.</label></div>`
    : '';
  const buttonLabel = thumbtack ? 'Authorize card hold' : 'Submit payment details';
  const title = thumbtack ? 'Secure your booking' : 'Continue your secure booking';
  const lead = thumbtack ? 'Payment is processed by AssembleAtEase. Your Easer does not collect payment.' : '';
  const script = `<script>const bookingId=${bookingIdJson};const token=${tokenJson};const thumbtack=${thumbtack ? 'true' : 'false'};const button=document.getElementById('continue');const msg=document.getElementById('msg');const consent=document.getElementById('consent');const useCard=document.getElementById('use-card');let stripe;let card;let startData;let prepared=false;let preparing=false;let klarna=false;let saveMode=false;const query=new URLSearchParams(location.search);const returned=query.has('payment_intent')||query.has('redirect_status')?(query.get('redirect_status')||'unknown'):'';const pageUrl=location.origin+location.pathname+'?bookingId='+encodeURIComponent(bookingId)+'&token='+encodeURIComponent(token);function mountCard(){klarna=false;saveMode=!!(startData&&startData.mode==='save');document.getElementById('card').style.display='';if(!card){card=stripe.elements().create('card');card.mount('#card');}prepared=true;useCard.style.display='none';button.textContent=saveMode?'Save card':(thumbtack?'Authorize card hold':'Submit payment details');button.disabled=false;msg.textContent=(startData&&startData.notice?startData.notice+' ':'')+(saveMode?${jsonForScript(`Save your card without a charge or temporary hold. ${SAVED_CARD_TIMING_SENTENCE}`)}:'Enter your card details.');}function showSavedDone(){msg.textContent='Booking confirmed. Nothing was charged. You will receive your booking confirmation by email.';button.style.display='none';useCard.style.display='none';document.getElementById('card').style.display='none';}async function finishSavedCard(){msg.textContent='Card saved. Updating your booking...';const response=await fetch('/api/booking/payment-recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bookingId,token,action:'finalize_card',setupIntentId:startData.setupIntentId})});const data=await response.json();if(data.alreadyAuthorized){msg.textContent='Your payment is already in place. Checking the booking...';await finishConfirmation();return;}if(!response.ok)throw new Error(data.error||'Your card is saved, but the booking could not be updated. Reload this page and do not enter the card again.');showSavedDone();}function klarnaMode(){klarna=true;prepared=true;document.getElementById('card').style.display='none';button.textContent='Continue with Klarna';button.disabled=false;useCard.style.display='';msg.textContent=startData.klarnaDeclined?'Klarna did not approve this payment. You can pay by card instead.':'Finish with Klarna, or pay by card instead.';}async function switchToCard(){useCard.disabled=true;button.disabled=true;msg.textContent='Preparing card payment...';try{const response=await fetch('/api/booking/payment-recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bookingId,token,method:'card'})});const data=await response.json();if(!response.ok)throw new Error(data.error||'Card payment could not be prepared.');if(data.alreadyAuthorized){msg.textContent='Your payment is already in place. Checking the booking...';await finishConfirmation();return;}startData=data;if(data.mode==='save'&&data.setupComplete){useCard.style.display='none';await finishSavedCard();return;}mountCard();}catch(error){msg.textContent=error.message;button.disabled=false;}finally{useCard.disabled=false;}}useCard.onclick=switchToCard;const termsVersion='${CUSTOMER_TERMS_VERSION}';const privacyNoticeVersion='${PRIVACY_NOTICE_VERSION}';async function finishConfirmation(){const body={bookingId};body[thumbtack?'paymentRecoveryToken':'guestMutationToken']=token;const response=await fetch('/api/booking-confirmed',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await response.json();if(!response.ok)throw new Error(data.error||'Your payment is in place, but the booking record could not be updated. Contact AssembleAtEase before trying again.');msg.textContent=thumbtack?'Card hold confirmed. Nothing was charged today. This amount will be charged after the job is marked complete.':'Booking confirmed. You will receive your booking confirmation by email.';button.style.display='none';if(card)document.getElementById('card').style.display='none';}async function start(){if(preparing||prepared)return;preparing=true;try{const payload={bookingId,token};if(thumbtack){payload.termsAccepted=true;payload.termsVersion=termsVersion;payload.privacyNoticeVersion=privacyNoticeVersion;}const response=await fetch('/api/booking/payment-recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});startData=await response.json();if(!response.ok)throw new Error(startData.error||'Secure payment could not be loaded.');if(startData.alreadyAuthorized){msg.textContent='Your card hold is already in place. Checking the booking record...';await finishConfirmation();return;}if(startData.confirmed){msg.textContent='Your booking is already confirmed.';button.style.display='none';return;}if(!startData.clientSecret)throw new Error('Secure payment could not be prepared. Contact AssembleAtEase.');stripe=Stripe(startData.publishableKey);if(startData.method==='klarna'){klarnaMode();return;}if(startData.mode==='save'&&startData.setupComplete){await finishSavedCard();return;}mountCard();}catch(error){msg.textContent=error.message;button.disabled=true;}finally{preparing=false;}}if(thumbtack){button.disabled=true;consent.addEventListener('change',function(){if(consent.checked){if(!prepared&&!preparing){msg.textContent='Preparing secure card entry...';start();}else if(prepared){button.disabled=false;msg.textContent='Enter your card details.';}}else{button.disabled=true;msg.textContent='Review and accept the payment terms to continue.';}});}else if(returned&&returned!=='failed'){button.disabled=true;msg.textContent='Checking your payment...';finishConfirmation().catch(function(){start();});}else{start();}button.onclick=async()=>{if(klarna){button.disabled=true;msg.textContent='Opening Klarna...';const opened=await stripe.confirmKlarnaPayment(startData.clientSecret,{payment_method:{billing_details:startData.billing},return_url:pageUrl});if(opened.error){msg.textContent=opened.error.message;button.disabled=false;}return;}if(thumbtack&&!consent.checked){msg.textContent='Review and accept the payment terms to continue.';return;}if(saveMode){button.disabled=true;msg.textContent='Saving your card...';try{const saved=await stripe.confirmCardSetup(startData.clientSecret,{payment_method:{card}});if(saved.error){const already=saved.error.setup_intent;if(already&&already.status==='succeeded'){await finishSavedCard();return;}throw new Error(saved.error.message);}if(!saved.setupIntent||saved.setupIntent.status!=='succeeded')throw new Error('Your card was not saved. Please try again.');await finishSavedCard();}catch(error){msg.textContent=error.message;button.disabled=false;}return;}button.disabled=true;msg.textContent=thumbtack?'Requesting a temporary card hold...':'Submitting securely...';try{const result=await stripe.confirmCardPayment(startData.clientSecret,{payment_method:{card}});if(result.error)throw new Error(result.error.message);if(!result.paymentIntent||result.paymentIntent.status!=='requires_capture')throw new Error('The card hold was not confirmed. Do not try again; contact AssembleAtEase at (979) 232-5139 so we can check the payment.');msg.textContent='Card hold confirmed. Updating the booking...';await finishConfirmation();}catch(error){msg.textContent=error.message;button.disabled=false;}};</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} - AssembleAtEase</title><script src="https://js.stripe.com/v3/"></script><style>body{margin:0;background:#f4f4f5;color:#18181b;font-family:Arial,sans-serif}.card{max-width:560px;margin:40px auto;background:#fff;border:1px solid #e4e4e7;border-radius:14px;padding:28px}.summary{background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;margin:18px 0}.row{display:flex;justify-content:space-between;gap:16px;padding:5px 0}.total-row{border-top:1px solid #e2e8f0;margin-top:6px;padding-top:11px}.total{font-size:20px;font-weight:800}.terms{font-size:13px;line-height:1.6;color:#52525b;margin:18px 0}.terms p{margin:0 0 12px}.stripe-box{border:1px solid #d4d4d8;border-radius:8px;padding:14px}.btn{width:100%;margin-top:16px;padding:14px;border:0;border-radius:8px;background:#00BFFF;color:#fff;font-size:16px;font-weight:800;cursor:pointer}.btn:disabled{opacity:.55}.btn-alt{background:#fff;color:#0099CC;border:1px solid #00BFFF}.msg{font-size:14px;line-height:1.6;margin-top:14px;color:#52525b}</style></head><body><main class="card"><h1>${title}</h1><p>Booking <strong>${esc(booking.ref)}</strong> for ${esc(booking.service)}</p>${lead ? `<p>${lead}</p>` : ''}<div class="summary">${summary}</div>${consentHtml}<div id="card" class="stripe-box"></div><button class="btn" id="continue" disabled>${buttonLabel}</button><button class="btn btn-alt" id="use-card" type="button" style="display:none">Pay by card instead</button><p class="msg" id="msg">${thumbtack ? 'Review the payment details and authorization terms to continue.' : 'Loading secure payment...'}</p></main>${script}</body></html>`;
}

function buildSimplePage(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AssembleAtEase secure payment</title><style>body{margin:0;background:#f4f4f5;color:#18181b;font-family:Arial,sans-serif}.card{max-width:540px;margin:50px auto;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px}p{line-height:1.7;color:#52525b}</style></head><body><main class="card"><h1>${esc(title)}</h1><p>${body}</p><p>Support: <a href="mailto:service@assembleatease.com">service@assembleatease.com</a> or (979) 232-5139.</p></main></body></html>`;
}

function jsonForScript(value) {
  return JSON.stringify(String(value || '')).replace(/</g, '\\u003c');
}

function formatMoney(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function formatThumbtackBreakdown(booking = {}) {
  const totalCents = Math.max(0, Number(booking.total_price || 0));
  const taxCents = Math.min(totalCents, Math.max(0, Number(booking.tax_amount || 0)));
  return {
    subtotal: formatMoney(totalCents - taxCents),
    tax: formatMoney(taxCents),
    total: formatMoney(totalCents),
  };
}

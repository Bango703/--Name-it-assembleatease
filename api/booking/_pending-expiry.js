// Closing a pending booking that was never paid or approved: the one place it
// happens, for every caller.
//
// Moved here from api/cron/stale-booking.js unchanged in its money handling
// (financial-operation lock, Stripe cleared or verified absent before the
// database changes, rollback to a reconciliation hold when either is unsure).
// Two callers now: the daily stale-booking job (a week-old request) and the
// checkout follow-up every ten minutes (an unfinished checkout whose
// appointment has started). AAE-SWYEKDE7TW, 2026-12-04: an unpaid Klarna
// checkout stayed open past its appointment, its payment link still worked,
// and nothing would have closed it for six more days.

import { formatAppointmentDate } from './_appt-date.js';
import { sendEmail, ownerEmail, esc, buildStatusEmail } from '../_email.js';
import { releasePendingRedemption } from '../_assemblecash.js';
import { releaseBookingGiftCard } from '../_gift-cards.js';
import { logActivity } from './_activity.js';
import { normalizePersonName } from '../_person-name.js';
import { classifyPendingExpiry, isRecoverablePaymentIntentStatus, validateBookingPaymentIntent } from './_pending-payment-recovery.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import { releaseBookingFinancialOperation, reserveBookingFinancialOperation } from './_financial-operation.js';
import { closingEmailDecision } from './_customer-told.js';

export const STALE_DAYS = 7;

const SITE = 'https://www.assembleatease.com';
const REBOOK_SERVICES = new Set([
  'Furniture Assembly', 'Mounting & Hanging', 'Smart Home',
  'Outdoor & Playsets', 'Office Assembly', 'Fitness Equipment',
]);

/** The reason stored on the booking and shown to the owner. */
export function expiryDeclineReason(expiry) {
  if (expiry.kind === 'quote') return 'Quote expired without customer approval';
  if (expiry.kind === 'quote_request') return 'Quote request expired before pricing was completed';
  if (expiry.kind === 'standard_payment') {
    return expiry.trigger === 'appointment_passed'
      ? 'The appointment time passed before payment was finished'
      : `Card authorization was not completed within ${STALE_DAYS} days`;
  }
  return `Request expired after ${STALE_DAYS} days without confirmation`;
}

/**
 * The customer's email when a pending booking closes. Plain words, nothing
 * charged stated as the fact it is, and one way back to booking.
 */
export function expiredBookingEmail(booking, expiry) {
  const firstName = normalizePersonName(String(booking.customer_name || '').trim().split(/\s+/)[0] || '') || 'there';
  const service = esc(booking.service || 'service');
  const when = booking.date ? esc(formatAppointmentDate(booking.date)) : null;
  const bookUrl = `${SITE}/book${REBOOK_SERVICES.has(booking.service) ? `?service=${encodeURIComponent(booking.service)}` : ''}`;
  let subject;
  let headline;
  let sentence;
  let label = 'Book a new time';
  if (expiry.kind === 'quote') {
    subject = `Quote expired — ${booking.ref}`;
    headline = `Your quote has expired, ${esc(firstName)}.`;
    sentence = `Your quote for <strong>${service}</strong> expired before it was approved. Nothing was charged.`;
    label = 'Book again';
  } else if (expiry.kind === 'standard_payment') {
    subject = `Booking closed — ${booking.ref}`;
    headline = `Your booking is closed, ${esc(firstName)}.`;
    sentence = expiry.trigger === 'appointment_passed' && when
      ? `Payment for your <strong>${service}</strong> on <strong>${when}</strong> was not finished before the appointment time, so this booking is closed. Nothing was charged.`
      : `Payment for your <strong>${service}</strong> booking was not finished, so it is closed. Nothing was charged.`;
  } else {
    subject = `Request closed — ${booking.ref}`;
    headline = `Your request is closed, ${esc(firstName)}.`;
    sentence = `Your <strong>${service}</strong> request has closed. Nothing was charged. Reply to this email if you still want it done.`;
    label = 'Book again';
  }
  const html = buildStatusEmail({
    customerName: booking.customer_name,
    ref: booking.ref,
    status: 'CLOSED',
    statusColor: '#71717a',
    statusBg: '#f4f4f5',
    headline,
    bodyHtml: `<p style="margin:0 0 16px;font-size:15px;color:#52525b;line-height:1.7">${sentence}</p>
      <p style="margin:0;font-size:14px;color:#52525b;line-height:1.7">Questions? Reply to this email.</p>`,
    button: { href: bookUrl, label },
  });
  return { subject, html };
}

export async function holdExpiryForReconciliation(sb, booking, operationKey, reason) {
  const { data, error } = await sb.from('bookings').update({
    financial_reconciliation_required_at: new Date().toISOString(),
    financial_reconciliation_reason: String(reason || 'Pending-payment expiration requires reconciliation.'),
  })
    .eq('id', booking.id)
    .eq('financial_operation_key', operationKey)
    .eq('financial_operation_type', 'expire_payment')
    .select('id');
  if (error || !data?.length) {
    console.error(`Stale expiry reconciliation marker failed for ${booking.ref}:`, error || 'state changed');
    return false;
  }
  return true;
}

export async function prepareExternalPaymentForExpiry({ booking, expiry, stripe }) {
  if (!booking.stripe_payment_intent_id) {
    if (booking.payment_status === 'quote_authorization_pending') {
      return { ok: false, reason: 'quote_authorization_missing_payment_intent', mutationAmbiguous: false };
    }
    return { ok: true, stripeStatus: null, mutationConfirmed: false };
  }
  if (!stripe) return { ok: false, reason: 'stripe_not_configured', mutationAmbiguous: false };

  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
  } catch (error) {
    return { ok: false, reason: 'stripe_lookup_failed', detail: error?.message || String(error), mutationAmbiguous: false };
  }

  const quotePayment = expiry.kind === 'quote';
  const validation = validateBookingPaymentIntent(booking, intent, {
    type: quotePayment ? 'customer_quote' : 'customer_booking',
    amountCents: quotePayment ? booking.quote_amount_cents : booking.total_price,
  });
  if (quotePayment && intent.metadata?.quoteTermsVersion !== booking.quote_terms_version) {
    validation.ok = false;
    validation.errors.push('quote_terms_version');
  }
  const expectedLiveMode = String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live_')
    ? true
    : (String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_') ? false : null);
  const intentCustomerId = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id || null;
  if (booking.stripe_customer_id && intentCustomerId !== booking.stripe_customer_id
      && !validation.errors.includes('stripe_customer_id')) {
    validation.ok = false;
    validation.errors.push('stripe_customer_id');
  }
  if (expectedLiveMode != null && intent.livemode !== expectedLiveMode
      && !validation.errors.includes('livemode')) {
    validation.ok = false;
    validation.errors.push('livemode');
  }
  if (!validation.ok) {
    return { ok: false, reason: `stripe_mismatch:${validation.errors.join(',')}`, stripeStatus: intent.status, mutationAmbiguous: false };
  }
  if (intent.status === 'requires_capture') {
    return { ok: false, reason: 'authorization_requires_confirmation_reconciliation', stripeStatus: intent.status, mutationAmbiguous: false };
  }
  if (intent.status === 'canceled') return { ok: true, stripeStatus: intent.status, mutationConfirmed: false };
  if (!isRecoverablePaymentIntentStatus(intent.status)) {
    return { ok: false, reason: 'stripe_state_not_expirable', stripeStatus: intent.status, mutationAmbiguous: false };
  }

  try {
    const cancelled = await stripe.paymentIntents.cancel(intent.id);
    if (cancelled.status !== 'canceled') {
      return { ok: false, reason: 'stripe_cancel_not_confirmed', stripeStatus: cancelled.status, mutationAmbiguous: true };
    }
    return { ok: true, stripeStatus: cancelled.status, mutationConfirmed: true };
  } catch (error) {
    try {
      const afterError = await stripe.paymentIntents.retrieve(intent.id);
      if (afterError.status === 'canceled') {
        return { ok: true, stripeStatus: afterError.status, mutationConfirmed: true, recoveredAfterError: true };
      }
      return {
        ok: false,
        reason: 'stripe_cancel_failed_but_intent_remains_open',
        stripeStatus: afterError.status,
        detail: error?.message || String(error),
        mutationAmbiguous: false,
      };
    } catch (verificationError) {
      return {
        ok: false,
        reason: 'stripe_cancel_outcome_unknown',
        stripeStatus: intent.status,
        detail: verificationError?.message || error?.message || String(error),
        mutationAmbiguous: true,
      };
    }
  }
}

/**
 * Close one pending booking that classifyPendingExpiry found eligible.
 *
 * Returns { expired: true } when the booking is closed, or
 * { expired: false, issue: { booking, reason, stripeStatus } } when Stripe or
 * the database was not safe to change and the booking was left for review.
 */
export async function expirePendingBooking(sb, b, { expiry, stripe, actorName = 'stale-booking' }) {
  const operationKey = `expire:pending:${b.id}`;
  try {
    try {
      await reserveBookingFinancialOperation(sb, {
        bookingId: b.id,
        operationKey,
        operationType: 'expire_payment',
        expectedStatuses: ['pending'],
        expectedAssemblerId: b.assembler_id ?? null,
        expectedBooking: b,
      });
    } catch (reservationError) {
      return { expired: false, issue: { booking: b, reason: reservationError.code || 'expiry_reservation_failed' } };
    }

    const externalState = await prepareExternalPaymentForExpiry({ booking: b, expiry, stripe });
    if (!externalState.ok) {
      if (externalState.mutationAmbiguous) {
        await holdExpiryForReconciliation(sb, b, operationKey, externalState.reason);
      } else {
        try {
          const released = await releaseBookingFinancialOperation(sb, { bookingId: b.id, operationKey });
          if (!released) {
            await holdExpiryForReconciliation(sb, b, operationKey, 'The pending-payment expiration lock could not be released after Stripe remained unchanged.');
          } else {
            await sb.from('bookings').update({
              financial_reconciliation_required_at: null,
              financial_reconciliation_reason: null,
            })
              .eq('id', b.id)
              .is('financial_operation_key', null)
              .is('financial_operation_type', null);
          }
        } catch (error) {
          console.error(`Stale expiry lock release failed for ${b.ref}:`, error);
          await holdExpiryForReconciliation(sb, b, operationKey, 'The pending-payment expiration lock could not be released after Stripe remained unchanged.');
        }
      }
      await logActivity(sb, {
        bookingId: b.id,
        eventType: 'pending_expiry_reconciliation_required',
        actorType: 'system',
        actorName,
        description: `Pending request was not expired because payment state needs reconciliation (${externalState.reason}).`,
        metadata: { paymentStatus: b.payment_status, stripeStatus: externalState.stripeStatus || null },
      });
      return { expired: false, issue: { booking: b, reason: externalState.reason, stripeStatus: externalState.stripeStatus || null } };
    }

    const declineReason = expiryDeclineReason(expiry);
    const nextPaymentStatus = expiry.kind === 'no_payment_request' ? b.payment_status : 'failed';
    let declineQuery = sb.from('bookings')
      .update({
        status: 'declined',
        payment_status: nextPaymentStatus,
        declined_at: new Date().toISOString(),
        decline_reason: declineReason,
        quote_token_hash: null,
        financial_operation_key: null,
        financial_operation_type: null,
        financial_operation_started_at: null,
        financial_reconciliation_required_at: null,
        financial_reconciliation_reason: null,
      })
      .eq('id', b.id)
      .eq('status', 'pending')
      .eq('payment_status', b.payment_status)
      .eq('created_at', b.created_at)
      .eq('financial_operation_key', operationKey)
      .eq('financial_operation_type', 'expire_payment');
    declineQuery = b.stripe_payment_intent_id
      ? declineQuery.eq('stripe_payment_intent_id', b.stripe_payment_intent_id)
      : declineQuery.is('stripe_payment_intent_id', null);
    declineQuery = b.quote_token_hash
      ? declineQuery.eq('quote_token_hash', b.quote_token_hash)
      : declineQuery.is('quote_token_hash', null);
    const { data: declinedRows, error: declineError } = await declineQuery.select('id');
    if (declineError) {
      console.error(`Stale decline update failed for ${b.ref}:`, declineError);
      await holdExpiryForReconciliation(sb, b, operationKey, 'Stripe was cleared, but the expired booking state could not be saved. The stale-booking job will retry this exact reservation.');
      return { expired: false, issue: { booking: b, reason: 'database_expiry_failed' } };
    }
    if (!declinedRows?.length) {
      console.warn(`Stale decline skipped for ${b.ref}: booking state changed.`);
      await holdExpiryForReconciliation(sb, b, operationKey, 'Stripe was cleared, but booking state changed before expiration could be saved. Review the timeline before releasing this hold.');
      return { expired: false, issue: { booking: b, reason: 'database_expiry_state_changed' } };
    }
    await releasePendingRedemption(sb, {
      bookingId: b.id,
      bookingRef: b.ref,
      customerEmail: b.customer_email,
      reason: 'reverse:stale_pending_declined',
    });
    await releaseBookingGiftCard(sb, b, 'returned: unpaid booking expired');
    await logActivity(sb, {
      bookingId: b.id,
      eventType: expiry.kind === 'quote' ? 'quote_expired' : 'pending_payment_expired',
      actorType: 'system',
      actorName,
      description: declineReason,
      metadata: { priorPaymentStatus: b.payment_status, stripeStatus: externalState.stripeStatus || null, trigger: expiry.trigger || null },
    });

    // Notify customer: only if we ever wrote to them about this booking, the
    // same rule as the owner's cancel. Always after the exact CAS above.
    const emailDecision = await closingEmailDecision(sb, b);
    if (emailDecision.send && b.customer_email) {
      const { subject, html } = expiredBookingEmail(b, expiry);
      await sendEmail({
        to: b.customer_email,
        subject,
        html,
        replyTo: ownerEmail(),
        meta: { bookingId: b.id, notificationType: expiry.kind === 'quote' ? 'quote_expired' : 'payment_expired', recipientType: 'customer' },
      }).catch(error => console.error(`Expired booking customer email failed for ${b.ref}:`, error?.message || error));
    } else {
      await logActivity(sb, {
        bookingId: b.id,
        eventType: 'expiry_email_skipped',
        actorType: 'system',
        actorName,
        description: emailDecision.reason === 'customer_never_told'
          ? 'No email sent: the customer was never sent anything about this booking.'
          : 'No email sent: the customer\'s email history could not be read.',
        metadata: { reason: emailDecision.reason },
      }).catch(() => {});
    }
    return { expired: true };
  } catch (err) {
    console.error('Stale booking error for ' + b.ref + ':', err);
    return { expired: false, issue: { booking: b, reason: err?.message || 'unexpected_expiry_error' } };
  }
}

/**
 * A payment that went through for an unpaid checkout after its appointment
 * had started. The link refuses payment from the start time and the checkout
 * follow-up closes the booking within ten minutes, but a customer already
 * inside Klarna in those minutes can still finish. Confirming it would offer
 * Easers, and email "Booking Confirmed", for a time already gone.
 *
 * The same rule as everywhere else: a first payment closes at the
 * appointment start. The hold is released at Stripe first, then the booking
 * closes through the expiry engine, which sees the payment cancelled and
 * tells the customer nothing was charged.
 *
 * Returns { ok, released, reason }.
 */
export async function releaseLateAuthorization(sb, { stripe, bookingId, paymentIntentId, eventSource = 'stripe_webhook', expire = expirePendingBooking, nowMs = Date.now() }) {
  const idempotencyKey = `late-authorization-release-${bookingId}-${paymentIntentId}`;
  let released = null;
  try {
    released = await stripe.paymentIntents.cancel(paymentIntentId, {}, { idempotencyKey });
  } catch (cancelError) {
    try {
      released = await stripe.paymentIntents.retrieve(paymentIntentId);
    } catch {
      return { ok: false, released: false, reason: `stripe_release_failed: ${cancelError?.message || 'reason unknown'}` };
    }
  }
  if (released?.status !== 'canceled') {
    return { ok: false, released: false, reason: `stripe_release_not_confirmed: ${released?.status || 'unknown'}` };
  }
  await writeFinancialAudit(sb, {
    eventType: 'capture_release',
    eventSource,
    bookingId,
    paymentIntentId,
    idempotencyKey,
    status: 'processed',
    metadata: { reason: 'authorization_after_appointment_start' },
  });

  const { data: booking, error } = await sb.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  if (error || !booking) return { ok: false, released: true, reason: 'booking_reload_failed' };
  const expiry = classifyPendingExpiry(booking, { nowMs, staleBeforeMs: nowMs - STALE_DAYS * 86400000 });
  if (!expiry.eligible) return { ok: false, released: true, reason: `not_closable: ${expiry.reason || 'unknown'}` };
  const outcome = await expire(sb, booking, { expiry, stripe, actorName: eventSource });
  return outcome.expired
    ? { ok: true, released: true, reason: null }
    : { ok: false, released: true, reason: outcome.issue?.reason || 'not_closed' };
}

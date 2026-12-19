import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { esc, sendEmail, ownerEmail, verifyOwner } from '../_email.js';
import { randomToken, sha256 } from '../_payment-security.js';
import { logActivity } from '../booking/_activity.js';
import {
  isRecoverablePaymentIntentStatus,
  canRecoverPaymentNow,
  paymentClosedReason,
  validateBookingPaymentIntent,
} from '../booking/_pending-payment-recovery.js';
import { BOOKING_PAYMENT_METHOD } from '../booking/_payment-method.js';
import { savesCardForRecovery } from '../booking/_saved-card-switch.js';

const SITE = String(process.env.PUBLIC_SITE_URL || 'https://www.assembleatease.com').replace(/\/$/, '');

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const bookingId = String(req.body?.bookingId || '').trim();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  const result = await sendPaymentContinuation({ sb: getSupabase(), bookingId, actor: 'owner' });
  return res.status(result.status).json(result.body);
}

const ACTORS = Object.freeze({
  owner: { actorType: 'owner', actorName: 'Owner' },
  // The automatic follow-up for a checkout left unfinished (cron/checkout-followup.js).
  system: { actorType: 'system', actorName: 'AssembleAtEase' },
});

/**
 * Email the customer a fresh secure link to finish paying. One implementation
 * for the owner's button and the automatic follow-up, so both carry the same
 * locks, token rotation and rollback. Returns { status, body }; never throws
 * for an expected refusal.
 */
export async function sendPaymentContinuation({ sb, bookingId, actor = 'owner' }) {
  const who = ACTORS[actor] || ACTORS.owner;
  const reply = (status, body) => ({ status, body });
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_PUBLISHABLE_KEY) {
    return reply(503, { error: 'Secure payment recovery is not configured.' });
  }

  const { data: booking, error: bookingError } = await sb.from('bookings')
    .select('id, ref, service, date, time, payment_method_type, source, external_platform, status, payment_status, dispatch_status, customer_name, customer_email, total_price, stripe_payment_intent_id, stripe_customer_id, guest_mutation_token_hash, payment_recovery_token_hash, created_at, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, cancellation_reconciliation_required_at')
    .eq('id', bookingId)
    .maybeSingle();

  if (bookingError) return reply(503, { error: 'Booking payment state could not be verified.' });
  if (!booking) return reply(404, { error: 'Booking not found' });
  if (booking.external_platform === 'thumbtack') {
    return reply(409, {
      error: 'Thumbtack customer communications stay in Thumbtack. Create a secure AAE authorization link and share it in that conversation.',
      code: 'THUMBTACK_EMAIL_PAYMENT_DISABLED',
    });
  }
  if (!booking.customer_email) return reply(409, { error: 'This booking has no customer email address.' });
  if (hasActiveFinancialOperation(booking)) {
    return reply(409, {
      error: 'Another payment or cancellation operation is in progress. Resolve it before contacting the customer.',
      code: 'FINANCIAL_OPERATION_IN_PROGRESS',
    });
  }
  if (!canRecoverPaymentNow(booking)) {
    // Say which: a booking whose time has passed is not the same refusal as
    // one that owes nothing (Article 16).
    const closed = paymentClosedReason(booking);
    return reply(409, {
      error: closed === 'appointment_passed' || closed === 'appointment_passed_confirmed'
        ? 'The appointment time has passed, so this booking can no longer be paid. Move the appointment first, or cancel it.'
        : 'Only an incomplete standard card authorization can receive a payment continuation email.',
      code: closed ? 'PAYMENT_CLOSED_' + closed.toUpperCase() : 'PAYMENT_RECOVERY_NOT_ALLOWED',
    });
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
  } catch (stripeError) {
    console.error('[send-payment-continuation] Stripe lookup failed:', stripeError?.message || stripeError);
    return reply(502, { error: 'Stripe payment state could not be verified. No email was sent.' });
  }

  // Declined (the bank or Klarna said no) or unfinished (the customer stopped
  // before paying). The email says which, never a decline that did not happen.
  const declined = booking.payment_status === 'failed' || Boolean(intent?.last_payment_error);
  let validation = validateBookingPaymentIntent(booking, intent);
  if (!validation.ok) {
    console.error('[send-payment-continuation] PaymentIntent mismatch:', {
      bookingId: booking.id,
      paymentIntentId: intent?.id || null,
      errors: validation.errors,
    });
    return reply(409, {
      error: 'Stripe payment details do not match this booking. Reconcile the booking before contacting the customer.',
      code: 'PAYMENT_RECOVERY_STRIPE_MISMATCH',
    });
  }
  // A visit past the card window: the secure page saves the card instead of
  // holding it now (savesCardForRecovery), so a released payment needs no
  // replacement here. The link goes out as it is and the page saves the card.
  const savesCard = savesCardForRecovery(booking);
  if (intent.status === 'canceled' && !savesCard) {
    const oldIntentId = intent.id;
    const preCreateState = await ownerRecoveryStillUnlocked({
      sb,
      booking,
      paymentIntentId: oldIntentId,
      paymentStatus: booking.payment_status,
    });
    if (!preCreateState.ok) {
      return reply(preCreateState.status, {
        error: preCreateState.status >= 500
          ? 'Booking payment state could not be verified. No new authorization was created.'
          : 'Booking payment state changed or another financial operation started. No new authorization was created.',
        code: preCreateState.status === 409 ? 'PAYMENT_RECOVERY_STATE_CONFLICT' : 'PAYMENT_RECOVERY_STATE_UNAVAILABLE',
      });
    }

    let replacement;
    try {
      replacement = await stripe.paymentIntents.create({
        amount: Number(booking.total_price || 0),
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
          // Confirmation and the webhook match this against the booking row.
          paymentMethodType: BOOKING_PAYMENT_METHOD.CARD,
          replacesPaymentIntentId: oldIntentId,
          paymentRecovery: 'true',
        },
      }, { idempotencyKey: `booking-payment-recovery-replace-${booking.id}-${oldIntentId}` });
    } catch (replacementError) {
      console.error('[send-payment-continuation] Replacement PaymentIntent failed:', replacementError?.message || replacementError);
      return reply(502, { error: 'A new secure card authorization could not be prepared. No email was sent.' });
    }

    const replacementValidation = validateBookingPaymentIntent({ ...booking, stripe_payment_intent_id: replacement.id }, replacement);
    if (!replacementValidation.ok || !isRecoverablePaymentIntentStatus(replacement.status)) {
      await cancelProvenUnlinkedPaymentIntent({
        stripe,
        sb,
        bookingId: booking.id,
        paymentIntentId: replacement.id,
        context: 'send-payment-continuation-invalid-replacement',
      });
      return reply(502, { error: 'Stripe returned an invalid replacement authorization. No email was sent.' });
    }
    const { data: linkedRows, error: linkError } = await sb.from('bookings').update({
      stripe_payment_intent_id: replacement.id,
      payment_status: 'pending',
      // A Klarna checkout finished by card is a card booking from here on;
      // leaving 'klarna' makes confirmation refuse the card hold.
      payment_method_type: BOOKING_PAYMENT_METHOD.CARD,
    })
      .eq('id', booking.id)
      .eq('status', booking.status)
      .eq('payment_status', booking.payment_status)
      .eq('stripe_payment_intent_id', oldIntentId)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null)
      .select('id');
    if (linkError || !linkedRows?.length) {
      const { data: current, error: currentError } = await sb.from('bookings')
        .select('id, status, payment_status, stripe_payment_intent_id, financial_operation_key, financial_operation_type, financial_operation_started_at')
        .eq('id', booking.id)
        .maybeSingle();
      if (currentError) {
        await logPaymentReconciliation(sb, {
          bookingId: booking.id,
          eventType: 'payment_recovery_linkage_ambiguous',
          description: 'A replacement PaymentIntent was created, but its booking linkage could not be verified. It was not cancelled automatically.',
          paymentIntentId: replacement.id,
        });
        return reply(503, {
          error: 'The new authorization linkage could not be verified. No email was sent; owner reconciliation is required.',
          code: 'PAYMENT_RECOVERY_LINKAGE_AMBIGUOUS',
        });
      }

      const replacementIsLinked = current?.stripe_payment_intent_id === replacement.id;
      const linkedByConcurrentRequest = replacementIsLinked
        && current?.status === booking.status
        && current?.payment_status === 'pending'
        && !hasActiveFinancialOperation(current);
      let linkedByRecoveryCas = false;
      const originalLinkStateStillPresent = current?.status === booking.status
        && current?.payment_status === booking.payment_status
        && current?.stripe_payment_intent_id === oldIntentId
        && !hasActiveFinancialOperation(current);
      if (!replacementIsLinked && originalLinkStateStillPresent) {
        const { data: recoveryRows, error: recoveryError } = await sb.from('bookings').update({
          stripe_payment_intent_id: replacement.id,
          payment_status: 'pending',
          payment_method_type: BOOKING_PAYMENT_METHOD.CARD,
        })
          .eq('id', booking.id)
          .eq('status', booking.status)
          .eq('payment_status', booking.payment_status)
          .eq('stripe_payment_intent_id', oldIntentId)
          .is('financial_operation_key', null)
          .is('financial_operation_type', null)
          .is('financial_operation_started_at', null)
          .is('financial_reconciliation_required_at', null)
          .is('cancellation_reconciliation_required_at', null)
          .select('id');
        linkedByRecoveryCas = !recoveryError && !!recoveryRows?.length;
        if (!linkedByRecoveryCas) {
          await logPaymentReconciliation(sb, {
            bookingId: booking.id,
            eventType: 'payment_recovery_linkage_ambiguous',
            description: 'A concurrent payment-recovery request may still link this PaymentIntent. It was not cancelled automatically.',
            paymentIntentId: replacement.id,
            error: recoveryError?.message || null,
          });
          return reply(recoveryError ? 503 : 409, {
            error: 'The new authorization linkage is still being resolved. No email was sent.',
            code: 'PAYMENT_RECOVERY_LINKAGE_AMBIGUOUS',
          });
        }
      }
      if (!linkedByConcurrentRequest && !linkedByRecoveryCas) {
        if (!replacementIsLinked) {
          await cancelProvenUnlinkedPaymentIntent({
            stripe,
            sb,
            bookingId: booking.id,
            paymentIntentId: replacement.id,
            context: 'send-payment-continuation-link-conflict',
          });
        }
        return reply(linkError ? 503 : 409, {
          error: 'Booking state changed before the new authorization could be linked. No email was sent.',
          code: 'PAYMENT_RECOVERY_LINK_CONFLICT',
        });
      }
    }
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'payment_recovery_intent_replaced',
      actorType: who.actorType,
      actorName: who.actorName,
      description: `${who.actorName} prepared a replacement secure card authorization after Stripe released the prior hold.`,
      metadata: { oldPaymentIntentId: oldIntentId, newPaymentIntentId: replacement.id },
    }).catch(error => console.error('[send-payment-continuation] Replacement activity log failed:', error?.message || error));
    booking.stripe_payment_intent_id = replacement.id;
    booking.payment_status = 'pending';
    intent = replacement;
    validation = replacementValidation;
  }

  if (intent.status === 'requires_capture') {
    return reply(409, {
      error: 'The card is already authorized. Reconcile booking confirmation instead of requesting payment again.',
      code: 'PAYMENT_ALREADY_AUTHORIZED',
    });
  }
  if (!isRecoverablePaymentIntentStatus(intent.status) && !(savesCard && intent.status === 'canceled')) {
    return reply(409, {
      error: `This Stripe payment cannot be continued from its current state (${intent.status}).`,
      code: 'PAYMENT_INTENT_NOT_RECOVERABLE',
    });
  }

  // booking-confirmed and the Stripe webhook only promote a pending payment.
  // Restore a failed attempt only after Stripe proves the same intent is safely
  // recoverable; never reset an authorized/captured/terminal booking.
  if (booking.payment_status === 'failed') {
    const { data: resetRows, error: resetError } = await sb.from('bookings').update({
      payment_status: 'pending',
    })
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
    if (resetError) return reply(503, { error: 'The recoverable payment state could not be saved. No email was sent.' });
    if (!resetRows?.length) {
      return reply(409, { error: 'Booking payment state changed. Refresh before sending a continuation email.' });
    }
    booking.payment_status = 'pending';
  }

  const previousPaymentTokenHash = booking.payment_recovery_token_hash || null;
  const guestToken = randomToken(32);
  const nextGuestTokenHash = sha256(guestToken);
  let tokenRotation = sb.from('bookings').update({
    payment_recovery_token_hash: nextGuestTokenHash,
  })
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .eq('stripe_payment_intent_id', intent.id)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null);
  tokenRotation = previousPaymentTokenHash
    ? tokenRotation.eq('payment_recovery_token_hash', previousPaymentTokenHash)
    : tokenRotation.is('payment_recovery_token_hash', null);
  const { data: tokenRows, error: tokenError } = await tokenRotation.select('id');
  if (tokenError || !tokenRows?.length) {
    return reply(tokenError ? 503 : 409, {
      error: tokenError
        ? 'A fresh secure payment link could not be saved. No email was sent.'
        : 'Booking state changed or another financial operation started. No email was sent.',
      code: tokenError ? 'PAYMENT_RECOVERY_TOKEN_ROTATION_FAILED' : 'PAYMENT_RECOVERY_STATE_CONFLICT',
    });
  }
  booking.payment_recovery_token_hash = nextGuestTokenHash;

  const continuationUrl = `${SITE}/api/booking/payment-recovery?bookingId=${encodeURIComponent(booking.id)}&token=${encodeURIComponent(guestToken)}`;
  const total = `$${(Number(booking.total_price || 0) / 100).toFixed(2)}`;
  const firstName = String(booking.customer_name || 'there').trim().split(/\s+/)[0] || 'there';
  const emailResult = await sendEmail({
    to: booking.customer_email,
    subject: continuationSubject(booking, declined),
    replyTo: ownerEmail(),
    html: buildContinuationEmail({ booking, continuationUrl, total, firstName, declined }),
    meta: {
      bookingId: booking.id,
      notificationType: 'payment_continuation',
      recipientType: 'customer',
      dedupeWindowMin: 2,
      // The retry queue resends this email only while its link is still the current one.
      paymentRecoveryTokenHash: nextGuestTokenHash,
    },
  }).catch(error => ({ ok: false, error: error?.message || String(error) }));

  const emailDelivered = emailResult?.ok === true && emailResult?.suppressed !== true;
  // A provider hiccup queues this same email for resending. Its link must keep
  // working, so the token stays; the retry queue checks it is still current.
  const emailQueued = !emailDelivered && emailResult?.retryScheduled === true;
  let tokenRollbackFailed = false;
  if (!emailDelivered && !emailQueued) {
    const { data: rollbackRows, error: rollbackError } = await sb.from('bookings').update({
      payment_recovery_token_hash: previousPaymentTokenHash,
    })
      .eq('id', booking.id)
      .eq('status', booking.status)
      .eq('payment_status', booking.payment_status)
      .eq('stripe_payment_intent_id', intent.id)
      .eq('payment_recovery_token_hash', nextGuestTokenHash)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null)
      .select('id');
    tokenRollbackFailed = !!rollbackError || !rollbackRows?.length;
    if (!tokenRollbackFailed) {
      booking.payment_recovery_token_hash = previousPaymentTokenHash;
    } else {
      await logPaymentReconciliation(sb, {
        bookingId: booking.id,
        eventType: 'payment_recovery_token_rollback_failed',
        description: 'The continuation email was not confirmed delivered, and the prior customer access token could not be restored safely.',
        paymentIntentId: intent.id,
        error: rollbackError?.message || null,
      });
    }
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: emailDelivered ? 'payment_continuation_sent' : (emailQueued ? 'payment_continuation_queued' : 'payment_continuation_failed'),
    actorType: who.actorType,
    actorName: who.actorName,
    description: emailDelivered
      ? 'Secure payment continuation email accepted for sending to the customer.'
      : emailQueued
        ? 'The email provider did not accept the payment continuation email yet. It is queued to resend automatically with the same secure link.'
        : 'Payment continuation was requested, but delivery was not confirmed and the new secure token was rolled back when possible.',
    metadata: {
      paymentIntentId: intent.id,
      stripeStatus: intent.status,
      emailError: emailResult?.error || null,
      emailSuppressed: emailResult?.suppressed === true,
      emailQueued,
      priorTokenRestored: !emailDelivered && !emailQueued && !tokenRollbackFailed,
      tokenRollbackFailed,
    },
  }).catch(error => console.error('[send-payment-continuation] Activity log failed:', error?.message || error));

  return reply(200, {
    success: true,
    bookingId: booking.id,
    bookingRef: booking.ref,
    paymentStatus: booking.payment_status,
    stripeStatus: intent.status,
    emailDelivered,
    emailQueued,
    warnings: emailDelivered
      ? []
      : emailQueued ? ['payment_continuation_email_queued'] : [
          'payment_continuation_email_failed',
          ...(tokenRollbackFailed ? ['payment_continuation_token_rollback_failed'] : []),
        ],
  });
}

async function ownerRecoveryStillUnlocked({ sb, booking, paymentIntentId, paymentStatus }) {
  let query = sb.from('bookings')
    .select('id')
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('payment_status', paymentStatus)
    .eq('stripe_payment_intent_id', paymentIntentId)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null);
  query = booking.guest_mutation_token_hash
    ? query.eq('guest_mutation_token_hash', booking.guest_mutation_token_hash)
    : query.is('guest_mutation_token_hash', null);
  const { data, error } = await query.maybeSingle();
  if (error) return { ok: false, status: 503 };
  return data ? { ok: true } : { ok: false, status: 409 };
}

async function cancelProvenUnlinkedPaymentIntent({ stripe, sb, bookingId, paymentIntentId, context }) {
  try {
    const latest = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (latest.status === 'canceled') return true;
    if (latest.status === 'succeeded') throw new Error('PaymentIntent unexpectedly succeeded');
    const cancelled = await stripe.paymentIntents.cancel(paymentIntentId);
    if (cancelled?.status === 'canceled') return true;
    throw new Error(`Stripe returned ${cancelled?.status || 'unknown'} after cancellation`);
  } catch (error) {
    console.error(`[${context}] Unlinked PaymentIntent needs reconciliation:`, error?.message || error);
    await sb.from('bookings').update({
      dispatch_paused: true,
      needs_manual_dispatch: true,
      financial_reconciliation_required_at: new Date().toISOString(),
      financial_reconciliation_reason: 'An unlinked Stripe PaymentIntent could not be confirmed cancelled.',
    })
      .eq('id', bookingId)
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null);
    await logPaymentReconciliation(sb, {
      bookingId,
      eventType: 'payment_recovery_unlinked_intent_reconciliation_required',
      description: 'A newly-created unlinked PaymentIntent could not be confirmed cancelled and requires owner reconciliation.',
      paymentIntentId,
      error: error?.message || String(error),
    });
    return false;
  }
}

async function logPaymentReconciliation(sb, {
  bookingId,
  eventType,
  description,
  paymentIntentId,
  error = null,
}) {
  await logActivity(sb, {
    bookingId,
    eventType,
    actorType: 'system',
    actorName: 'send-payment-continuation',
    description,
    metadata: { paymentIntentId, error },
  }).catch(activityError => console.error('[send-payment-continuation] Reconciliation log failed:', activityError?.message || activityError));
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

/**
 * Why the customer is being written to, in their words:
 *   'declined'   the bank or Klarna said no
 *   'unfinished' a checkout left before paying (status pending, nothing declined)
 *   'due'        any other payment still owed (a hold that died, an active job)
 */
export function continuationKind(booking, declined) {
  if (declined) return 'declined';
  return booking?.status === 'pending' ? 'unfinished' : 'due';
}

export function continuationSubject(booking, declined) {
  return continuationKind(booking, declined) === 'unfinished'
    ? `Finish your booking - ${booking.ref}`
    : `Continue your secure booking payment - ${booking.ref}`;
}

function appointmentText(booking) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(booking.date || ''))
    ? new Date(`${booking.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    : '';
  return [day, booking.time].filter(Boolean).join(', ');
}

/**
 * A FRAGMENT, not a document.
 *
 * The hand-rolled version was its own little design system: a text wordmark
 * where every other email has the logo, its own padding scale, and a
 * three-line footer in place of the real one. Side by side with a booking
 * confirmation it read as a different company asking for card details, which
 * is the last impression a payment email should give.
 *
 * As a fragment it inherits the logo, the spacing, the brand colour and the
 * full footer, and there is nothing left here to drift. Only an unfinished
 * checkout names the appointment (it is always before the job); the other
 * kinds go out whether the job is next week, happening now, or finished.
 */
export function buildContinuationEmail({ booking, continuationUrl, total, firstName, declined = false }) {
  const kind = continuationKind(booking, declined);
  const job = kind === 'unfinished' ? [booking.service, appointmentText(booking)].filter(Boolean).join(' on ') : '';
  const heading = kind === 'unfinished'
    ? `Finish your booking ${esc(booking.ref)}`
    : kind === 'declined'
      ? `We could not take payment for booking ${esc(booking.ref)}`
      : `Payment needed for booking ${esc(booking.ref)}`;
  const line = kind === 'unfinished'
    ? `Hi ${esc(firstName)}, your ${esc(job || 'booking')} is not confirmed yet. Finish paying to lock it in.`
    : kind === 'declined'
      ? `Hi ${esc(firstName)}, your payment did not go through.`
      : `Hi ${esc(firstName)}, the payment for this booking is not complete.`;
  const action = kind === 'unfinished' ? 'Finish booking' : 'Update payment details';
  return `
    <p style="margin:0 0 10px;font-size:22px;font-weight:700;color:#1a1a1a">${heading}</p>
    <p style="margin:0 0 20px;font-size:15px;color:#52525b;line-height:1.7">${line}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:8px;margin-bottom:22px"><tr><td style="padding:18px 20px">
      <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#71717a">Total</p>
      <p style="margin:0;font-size:28px;font-weight:700;color:#1a1a1a">${esc(total)}</p>
    </td></tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:18px"><tr><td style="text-align:center">
      <a href="${esc(continuationUrl)}" style="display:inline-block;background:#00BFFF;color:#ffffff;padding:14px 32px;border-radius:6px;text-decoration:none;font-size:15px;font-weight:700">${action}</a>
    </td></tr></table>
    <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Did not book this? Reply to this email or call (979) 232-5139.</p>`;
}

import Stripe from 'stripe';
import { formatAppointmentDate, formatAppointmentDateShort, formatSlotShort } from './booking/_appt-date.js';
import { getSupabase } from './_supabase.js';
import { completeReviewReward } from './_review-rewards.js';
import { sendEmail, ownerEmail, esc, formatAddress } from './_email.js';
import { sendSms } from './_sms.js';
import { CANCELLATION_POLICY, isAutomaticDispatchZip } from './_source-of-truth.js';
import { loadAutomaticDispatchMarkets } from './_dispatch-areas.js';
import { guardCustomerFacing } from './_customer-error-alert.js';
import { rateLimit } from './_ratelimit.js';
import { dispatchBooking } from './booking/_dispatch-internal.js';
import { logActivity } from './booking/_activity.js';
import { safeTokenHashMatch } from './_payment-security.js';
import { normalizeBookingPaymentMethod } from './booking/_payment-method.js';
import { fetchCaptureDeadline } from './booking/_authorization-window.js';
import { reportBookingToMeta } from './_meta-capi.js';
import { CUSTOMER_TERMS_VERSION, PRIVACY_NOTICE_VERSION } from './_legal-consent.js';

/**
 * POST /api/booking-confirmed
 * Called by the frontend after Stripe payment authorization succeeds.
 * Sends the customer confirmation email now that payment is on file.
 * Body: { bookingId: string }
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  guardCustomerFacing(req, res, 'booking confirmation');

  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  try {
    if (!await rateLimit(ip, 'booking')) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
  } catch (rlErr) {
    console.error('Rate limit error (Redis unavailable):', rlErr);
  }

  const { bookingId, guestMutationToken, paymentRecoveryToken } = req.body || {};
  if (!bookingId || (!guestMutationToken && !paymentRecoveryToken)) return res.status(400).json({ error: 'Missing secure booking confirmation credentials' });

  const sb = getSupabase();
  const { data: booking, error } = await sb
    .from('bookings')
    .select('id, ref, service, source, external_platform, customer_terms_version, customer_terms_accepted_at, customer_privacy_notice_version, customer_name, customer_phone, customer_email, sms_consent_at, sms_opted_out_at, address, date, time, details, total_price, gift_card_applied_cents, gift_card_last4, call_zone, service_zip, stripe_payment_intent_id, stripe_customer_id, payment_method_type, payment_status, status, dispatch_status, dispatch_paused, needs_manual_dispatch, assembler_id, guest_mutation_token_hash, payment_recovery_token_hash, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, cancellation_reconciliation_required_at')
    .eq('id', bookingId)
    .single();

  if (error || !booking) {
    console.error('booking-confirmed fetch error:', error);
    return res.status(404).json({ error: 'Booking not found' });
  }

  async function ensureDispatch() {
    if (booking.external_platform === 'thumbtack'
        || booking.status !== 'confirmed' || booking.assembler_id || booking.dispatch_paused || booking.needs_manual_dispatch) return;
    try {
      await dispatchBooking(bookingId);
    } catch (dispatchErr) {
      console.error('booking-confirmed dispatch error:', dispatchErr?.message || dispatchErr);
    }
  }

  const validGuestToken = !!guestMutationToken && safeTokenHashMatch(guestMutationToken, booking.guest_mutation_token_hash);
  const suppliedRecoveryToken = paymentRecoveryToken || guestMutationToken;
  const validRecoveryToken = !!suppliedRecoveryToken && safeTokenHashMatch(suppliedRecoveryToken, booking.payment_recovery_token_hash);
  if (!validGuestToken && !validRecoveryToken) {
    return res.status(403).json({ error: 'Invalid secure booking confirmation token.' });
  }
  const thumbtackStripeFlow = booking.external_platform === 'thumbtack' && validRecoveryToken && !validGuestToken;
  if (thumbtackStripeFlow
      && (!booking.customer_terms_accepted_at
        || booking.customer_terms_version !== CUSTOMER_TERMS_VERSION
        || booking.customer_privacy_notice_version !== PRIVACY_NOTICE_VERSION)) {
    return res.status(409).json({ error: 'Review and accept the current AssembleAtEase Terms and Privacy Notice before authorizing the card hold.', code: 'THUMBTACK_CUSTOMER_CONSENT_MISSING' });
  }
  // A job already under way must not be pushed back to 'confirmed' by paying.
  // 'authorized' belongs here even though it owes nothing: if this endpoint
  // ever runs against a live job in that state, the alternative is rewriting
  // its status and wiping the Easer's own progress.
  const activeRecovery = ['en_route', 'arrived', 'in_progress'].includes(booking.status)
    && ['pending', 'failed', 'authorized'].includes(booking.payment_status);
  if (booking.financial_operation_key || booking.financial_operation_type || booking.financial_operation_started_at
      || booking.financial_reconciliation_required_at || booking.cancellation_reconciliation_required_at) {
    return res.status(409).json({
      error: 'A cancellation or payment action is already being reconciled for this booking. Refresh the tracking page before continuing.',
      code: 'BOOKING_FINANCIAL_OPERATION_IN_PROGRESS',
    });
  }
  // Guard: already confirmed — idempotent, but still retry dispatch in case
  // a prior authorized request confirmed the booking and dispatch later failed.
  if (booking.payment_status === 'authorized' && booking.status === 'confirmed') {
    if (thumbtackStripeFlow) {
      await sb.from('bookings').update({
        payment_recovery_token_hash: null,
        external_payment_authorization_expires_at: null,
      }).eq('id', bookingId).eq('payment_recovery_token_hash', booking.payment_recovery_token_hash);
      return res.status(200).json({ success: true, alreadyAuthorized: true, thumbtackStripeFlow: true });
    }
    await completeReviewReward(sb, bookingId).catch(error => console.error('[booking-confirmed] review reward redemption finalization failed:', bookingId, error?.message || error));
    await ensureDispatch();
    return res.status(200).json({ success: true, alreadyConfirmed: true });
  }

  // Verify the PaymentIntent is genuinely authorized with Stripe before marking the booking.
  // This prevents IDOR abuse where anyone with a bookingId could call this endpoint.
  let verifiedPaymentMethodId = null;
  let verifiedPaymentMethodType = null;
  if (!booking.stripe_payment_intent_id || !process.env.STRIPE_SECRET_KEY) {
    return res.status(503).json({ error: 'Payment verification is unavailable. Your booking has not been confirmed.' });
  }
  // What Stripe says about when this hold stops being capturable. Read inside
  // the same block that already verified the intent; null when it cannot be
  // learned, never a guessed date.
  let captureDeadline = null;
  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const pi = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
    captureDeadline = await fetchCaptureDeadline(stripe, booking.stripe_payment_intent_id);
    const metadataMatches = pi.metadata?.bookingId === booking.id
      && pi.metadata?.type === 'customer_booking';
    const amountMatches = pi.currency === 'usd' && pi.amount === Number(booking.total_price || 0);
    const paymentIntentCustomerId = typeof pi.customer === 'string' ? pi.customer : pi.customer?.id || null;
    const customerMatches = !booking.stripe_customer_id || paymentIntentCustomerId === booking.stripe_customer_id;
    const expectedLiveMode = String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live_')
      ? true
      : (String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_') ? false : null);
    const modeMatches = expectedLiveMode == null || pi.livemode === expectedLiveMode;
    verifiedPaymentMethodType = normalizeBookingPaymentMethod(pi.metadata?.paymentMethodType || booking.payment_method_type);
    const methodMatches = !!verifiedPaymentMethodType
      && (!booking.payment_method_type || booking.payment_method_type === verifiedPaymentMethodType)
      && (!Array.isArray(pi.payment_method_types) || pi.payment_method_types.includes(verifiedPaymentMethodType));
    if (!metadataMatches || !amountMatches || !customerMatches || !modeMatches || !methodMatches || pi.capture_method !== 'manual') {
      console.error('[booking-confirmed] PaymentIntent/booking mismatch', {
        bookingId, paymentIntentId: pi.id, metadataMatches, amountMatches, customerMatches, modeMatches, methodMatches,
      });
      return res.status(409).json({
        error: 'Payment details do not match this booking. The booking was not confirmed.',
        code: 'PAYMENT_BOOKING_MISMATCH',
      });
    }
    if (pi.status !== 'requires_capture') {
      console.warn(`[booking-confirmed] PI ${pi.id} in unexpected state: ${pi.status} for booking ${bookingId}`);
      return res.status(402).json({ error: 'Payment is not authorized for later capture. Please complete payment before confirming.' });
    }
    verifiedPaymentMethodId = typeof pi.payment_method === 'string' ? pi.payment_method : null;
  } catch (piErr) {
    console.error('[booking-confirmed] Stripe PI verification error:', piErr);
    return res.status(502).json({ error: 'Could not verify payment status. Please try again.' });
  }

  // Confirm booking + mark payment authorized. Promotes status so dispatch can
  // run — except on a job already under way, where promoting would rewrite the
  // Easer's own progress. There the money is recorded and nothing else moves.
  const updatePayload = activeRecovery || thumbtackStripeFlow
    ? {
      payment_status: 'authorized',
      payment_authorized_at: new Date().toISOString(),
      authorization_capture_before: captureDeadline,
      ...(thumbtackStripeFlow ? {
        payment_recovery_token_hash: null,
        external_payment_authorization_expires_at: null,
      } : {}),
    }
    : {
      payment_status: 'authorized',
      payment_authorized_at: new Date().toISOString(),
      authorization_capture_before: captureDeadline,
      status: 'confirmed',
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'payment',
    };
  updatePayload.payment_method_type = verifiedPaymentMethodType;
  if (!activeRecovery && booking.dispatch_status === 'payment_hold') {
    // One rule decides automatic vs owner assignment: isAutomaticDispatchZip,
    // the same check api/booking.js applied when the booking was created.
    const requiresOwnerAssignment = !isAutomaticDispatchZip(booking.service_zip || '', await loadAutomaticDispatchMarkets(sb));
    updatePayload.dispatch_status = null;
    updatePayload.dispatch_paused = false;
    updatePayload.needs_manual_dispatch = requiresOwnerAssignment;
  }
  if (verifiedPaymentMethodId) updatePayload.stripe_payment_method_id = verifiedPaymentMethodId;

  let completionUpdate = sb
    .from('bookings')
    .update(updatePayload)
    .eq('id', bookingId)
    .eq('stripe_payment_intent_id', booking.stripe_payment_intent_id);
  if (validRecoveryToken && !validGuestToken) {
    completionUpdate = completionUpdate.eq('payment_recovery_token_hash', booking.payment_recovery_token_hash);
  }
  completionUpdate = activeRecovery
    ? completionUpdate.in('status', ['en_route', 'arrived', 'in_progress'])
    : completionUpdate.in('status', ['pending', 'confirmed']);
  const { error: updateErr, data: updatedRows } = await completionUpdate
    .in('payment_status', ['pending', 'failed', 'authorized'])
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null)
    .is('financial_reconciliation_required_at', null)
    .is('cancellation_reconciliation_required_at', null)
    .select('id');

  if (updateErr) {
    console.error('booking-confirmed status update error:', updateErr);
    return res.status(500).json({
      error: 'Your payment was authorized, but the booking could not be confirmed. Please retry; you will not be authorized twice.',
      code: 'CONFIRMATION_PERSIST_FAILED',
    });
  }
  if (!updateErr && (!updatedRows || updatedRows.length === 0)) {
    const { data: current } = await sb
      .from('bookings')
      .select('id, status, payment_status, assembler_id')
      .eq('id', bookingId)
      .maybeSingle();
    if (current?.payment_status === 'authorized' && current?.status === 'confirmed') {
      booking.payment_status = current.payment_status || 'authorized';
      booking.status = current.status || 'confirmed';
      booking.assembler_id = current.assembler_id || null;
      await completeReviewReward(sb, bookingId).catch(error => console.error('[booking-confirmed] review reward redemption finalization failed:', bookingId, error?.message || error));
      await ensureDispatch();
      return res.status(200).json({ success: true, alreadyConfirmed: true });
    }
    return res.status(409).json({
      error: 'Payment was verified, but booking state changed before confirmation. Please retry or review the booking.',
      code: 'CONFIRMATION_STATE_RACE',
    });
  }

  booking.payment_status = 'authorized';
  booking.status = 'confirmed';
  await completeReviewReward(sb, bookingId).catch(error => console.error('[booking-confirmed] review reward redemption finalization failed:', bookingId, error?.message || error));
  if (Object.prototype.hasOwnProperty.call(updatePayload, 'dispatch_paused')) {
    booking.dispatch_paused = updatePayload.dispatch_paused;
  }
  if (Object.prototype.hasOwnProperty.call(updatePayload, 'needs_manual_dispatch')) {
    booking.needs_manual_dispatch = updatePayload.needs_manual_dispatch;
  }

  await ensureDispatch();

  if (thumbtackStripeFlow) {
    await logActivity(sb, {
      bookingId,
      eventType: 'thumbtack_stripe_card_authorized',
      actorType: 'customer',
      actorName: 'Customer',
      description: 'Customer authorized the AAE Stripe card hold for the confirmed Thumbtack booking. The card has not been charged; capture will occur after completion.',
      metadata: {
        paymentIntentId: booking.stripe_payment_intent_id,
        amountCents: Number(booking.total_price || 0),
      },
    }).catch(error => console.error('[booking-confirmed] Thumbtack authorization activity log failed:', error?.message || error));
    return res.status(200).json({ success: true, authorized: true, thumbtackStripeFlow: true });
  }

  const { ref, service, customer_name: name, customer_email: email, address, date, time, details,
          total_price: amount } = booking;

  const sName    = esc(name);
  const sService = esc(service);
  const sAddress = esc(formatAddress(address));
  const sDate    = esc(formatAppointmentDate(date));
  const sTime    = esc(time);
  const sDetails = esc(details);

  const LOGO = 'https://www.assembleatease.com/images/logo.jpg';
  const SITE = 'https://www.assembleatease.com';
  const TO   = ownerEmail();
  // The request token was verified against the current database hash above.
  // Re-deriving the original deterministic token here would email an invalid
  // link after a secure token rotation (for example, a reschedule or recovery).
  const guestTrackUrl = validGuestToken
    ? `${SITE}/track?ref=${encodeURIComponent(ref)}&email=${encodeURIComponent(email)}&token=${encodeURIComponent(guestMutationToken)}`
    : `${SITE}/track?ref=${encodeURIComponent(ref)}&email=${encodeURIComponent(email)}`;

  const usesKlarna = verifiedPaymentMethodType === 'klarna';

  const paymentLine = amount > 0
    ? (usesKlarna
      ? `Klarna approved your payment method for this $${(amount / 100).toFixed(2)} booking. Klarna will provide your payment schedule; we finalize the service charge after the job is complete.`
      : `Nothing is charged today — we'll charge the $${(amount / 100).toFixed(2)} total only after your Easer completes the job to your satisfaction.`)
      + (Number(booking.gift_card_applied_cents || 0) > 0
        ? ` Your gift card${booking.gift_card_last4 ? ` ending ${esc(booking.gift_card_last4)}` : ''} paid $${(Number(booking.gift_card_applied_cents) / 100).toFixed(2)} of the price.`
        : '')
    : `No payment has been collected for this request.`;
  const customerPaymentHeading = usesKlarna
    ? 'Klarna approved — payment schedule provided by Klarna'
    : 'Card safely on file — charged after completion';
  const assignmentLine = booking.needs_manual_dispatch
    ? `Our team is reviewing local Easer availability for your requested appointment. We&rsquo;ll email you as soon as an Easer accepts the job; the appointment is not assigned until then.`
    : `We&rsquo;re matching you with a verified Easer and will email you again once they accept the job.`;
  const ownerActionLine = booking.needs_manual_dispatch
    ? `Automatic dispatch is not on for this address, so this booking waits for you to assign. Secure an eligible Easer near the service address, then confirm the appointment with <strong>${esc(name)}</strong>.`
    : `Monitor Easer acceptance and contact <strong>${esc(name)}</strong> if appointment details need clarification.`;

  const customerHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:1px solid #e4e4e7"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="44" height="44" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 0;font-size:17px;font-weight:700;color:#1a1a1a">AssembleAtEase</p>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:32px 24px 24px">
    <p style="margin:0 0 6px;font-size:24px;font-weight:700;color:#1a1a1a">Request received, ${sName}!</p>
    <p style="margin:0 0 24px;font-size:15px;color:#52525b;line-height:1.7">You're all set — nothing is charged today. We'll charge the full total only after your Easer completes the job to your satisfaction. ${assignmentLine}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:24px"><tr><td style="padding:18px 20px">
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a;padding-bottom:6px">Booking Reference</td><td style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a;padding-bottom:6px;text-align:right">Status</td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:#1a1a1a">${ref}</td><td style="text-align:right"><span style="display:inline-block;background:#dbeafe;color:#1d4ed8;font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px">MATCHING PRO</span></td></tr>
      </table>
    </td></tr></table>
    <p style="margin:0 0 12px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">Appointment Details</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin-bottom:24px">
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a;width:140px">Services</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${sService}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Date</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${sDate}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Time</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${sTime}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Address</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0">${sAddress}</td></tr>
      <tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Notes</td><td style="padding:10px 0;line-height:1.6">${sDetails || 'None'}</td></tr>
    </table>
    <p style="margin:0 0 12px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">What Happens Next</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px">
      <tr><td style="width:28px;vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">1</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">We match you with an Easer</strong> — We review availability for your address. You'll get a confirmation email when an eligible Easer accepts the job.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">2</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">Your Easer arrives</strong> — Once assigned, a reviewed Easer arrives on the confirmed date with the tools needed for the job.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">3</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">${customerPaymentHeading}</strong> — ${paymentLine}</td></tr>
            <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">4</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">Share your feedback</strong> — After your job is complete, we&rsquo;ll email you a short link to rate the work. It takes under a minute.</td></tr>
          </table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:13px;color:#52525b;line-height:1.6">
      <strong style="color:#1a1a1a">Need to reschedule or cancel?</strong> Do it yourself anytime from <strong>Track or manage your booking</strong> below — no need to email us. Rescheduling is free. Cancel at least ${CANCELLATION_POLICY.freeWindowHours} hours ahead at no charge; inside ${CANCELLATION_POLICY.freeWindowHours} hours a small late-cancel fee may apply once a pro has accepted your job.
    </td></tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:13px;color:#52525b;line-height:1.6">
      <strong style="color:#1a1a1a">What your booking includes.</strong> A reviewed pro, a tracked appointment, and AssembleAtEase standing behind the work &mdash; if something isn&rsquo;t right, we make it right. These protections come with booking through AssembleAtEase and don&rsquo;t apply to work arranged privately with a pro.
    </td></tr></table>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="text-align:center;padding:8px 0">
      <a href="${esc(guestTrackUrl)}" style="display:inline-block;background:#00BFFF;color:#ffffff;padding:12px 32px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600">Track or manage your booking</a>
    </td></tr></table>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="28" height="28" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 4px;font-size:12px;font-weight:600;color:#71717a">AssembleAtEase</p>
    <p style="margin:0 0 8px;font-size:11px;color:#a1a1aa;line-height:1.5">Professional Assembly &amp; Handyman Services<br/>Serving customers across Texas &bull; Reviewed pros &bull; Clear pricing</p>
    <p style="margin:0;font-size:11px;color:#a1a1aa"><a href="${SITE}" style="color:#71717a;text-decoration:none">assembleatease.com</a> &bull; <a href="mailto:service@assembleatease.com" style="color:#71717a;text-decoration:none">service@assembleatease.com</a></p>
    <p style="margin:10px 0 0;font-size:10px;color:#d4d4d8">You received this email because a booking was submitted at assembleatease.com. To cancel or reschedule, reply to this email.</p>
  </td></tr></table>
</div></body></html>`;

  const customerEmailResult = await sendEmail({
    to: email,
    subject: `Booking request received — ${ref}`,
    html: customerHtml,
    replyTo: TO,
    meta: { bookingId, notificationType: 'booking_confirmed', recipientType: 'customer' },
  });

  if (!customerEmailResult.ok) {
    console.error('booking-confirmed customer send error:', customerEmailResult.error);
  }

  const customerSmsResult = await sendSms({
    recipient: {
      phone: booking.customer_phone,
      sms_consent_at: booking.sms_consent_at,
      sms_opted_out_at: booking.sms_opted_out_at,
    },
    // Kept under 160 GSM-7 characters at worst case (longest catalog service
    // name, ISO date, longest ref) INCLUDING the ' Reply STOP to opt out.'
    // that _sms.js appends. The previous wording ran to 172 and billed as two
    // segments on every booking. scripts/test-sms-message-length.mjs holds it.
    body: `AssembleAtEase: ${service} booked for ${formatAppointmentDateShort(date)}${time ? ` ${formatSlotShort(time)}` : ''}. We'll text when your Easer is on the way. Ref ${ref}`,
    meta: { bookingId, notificationType: 'booking_confirmed', recipientType: 'customer' },
  }).catch(error => ({ ok: false, error: error?.message || String(error) }));

  if (!customerSmsResult.ok && !customerSmsResult.skipped) {
    console.error('booking-confirmed customer SMS error:', customerSmsResult.error);
  }

  // ── Owner notification — sent here (not in /api/booking) so it only fires
  //    after payment has been successfully authorized. If auth fails, owner
  //    gets no email and the booking stays in Supabase as 'pending' for cleanup.
  const paymentStatus = amount > 0
    ? `${usesKlarna ? 'KLARNA' : 'CARD'} AUTHORIZED — $${(amount / 100).toFixed(2)} held, charged after completion`
    : 'No payment required';
  const paymentMethodLabel = usesKlarna ? 'Klarna' : 'Card';

  const ownerHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:3px solid #00BFFF"><tr><td style="padding:20px 24px">
    <table cellpadding="0" cellspacing="0"><tr>
      <td><img src="https://www.assembleatease.com/images/logo.jpg" alt="AssembleAtEase" width="36" height="36" style="border-radius:50%;display:block"/></td>
      <td style="padding-left:12px;font-size:16px;font-weight:700;color:#1a1a1a">AssembleAtEase</td>
    </tr></table>
  </td><td style="padding:20px 24px;text-align:right;font-size:12px;color:#71717a">Internal Notification</td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">New Booking — ${paymentMethodLabel} Authorized</p>
    <p style="margin:0 0 20px;font-size:22px;font-weight:700;color:#1a1a1a">Ref: ${esc(ref)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:16px 18px">
      <p style="margin:0 0 2px;font-size:11px;font-weight:600;text-transform:uppercase;color:#71717a;letter-spacing:0.5px">Services</p>
      <p style="margin:0;font-size:15px;font-weight:700;color:#1a1a1a;line-height:1.5">${esc(service)}</p>
    </td></tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a;width:110px">Customer</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${esc(name)}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Address</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${esc(formatAddress(address))}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Date</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${esc(formatAppointmentDate(date))}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Time</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${esc(time)}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Payment</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0"><span style="display:inline-block;background:#d1fae5;color:#065f46;font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px">${paymentStatus}</span></td></tr>
      <tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Notes</td><td style="padding:10px 0;line-height:1.6">${esc(details) || 'None'}</td></tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px"><tr><td style="padding:14px 18px">
      <p style="margin:0 0 4px;font-size:13px;font-weight:700;color:#1e40af">Action Required</p>
      <p style="margin:0;font-size:13px;color:#1e40af;line-height:1.6">${ownerActionLine}</p>
    </td></tr></table>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:16px 24px;text-align:center;font-size:11px;color:#a1a1aa">
    AssembleAtEase &bull; Serving customers across Texas &bull; <a href="mailto:service@assembleatease.com" style="color:#71717a">service@assembleatease.com</a>
  </td></tr></table>
</div></body></html>`;

  const ownerEmailResult = await sendEmail({
    to: TO,
    subject: `New Booking (${paymentMethodLabel} Authorized) — ${ref} — ${service}`,
    html: ownerHtml,
    replyTo: email,
    meta: { bookingId, notificationType: 'booking_confirmed', recipientType: 'owner' },
  });

  if (!ownerEmailResult.ok) {
    console.error('booking-confirmed owner send error:', ownerEmailResult.error);
  }

  const sb2 = getSupabase();
  logActivity(sb2, { bookingId, eventType: 'booking_created', actorType: 'customer', actorName: booking.ref ? 'Customer' : 'Unknown', description: `Booking created — ${paymentMethodLabel.toLowerCase()} authorized. ${booking.service} on ${formatAppointmentDate(booking.date)}.`, metadata: { amount: booking.total_price, paymentMethodType: verifiedPaymentMethodType } });

  // Ad measurement only; off until configured, needs the customer's cookie
  // consent, and never changes this response.
  await reportBookingToMeta({ booking, milestone: 'booking_confirmed', req });

  return res.status(200).json({
    success: true,
    warnings: [
      !customerEmailResult.ok ? 'customer_confirmation_email_failed' : null,
      !ownerEmailResult.ok ? 'owner_notification_email_failed' : null,
    ].filter(Boolean),
  });
}

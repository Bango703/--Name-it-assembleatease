import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc, buildStatusEmail } from '../_email.js';
import { TX_TAX_RATE } from '../_pricing.js';
import { deriveGuestMutationToken, randomToken, guestMutationTokenHash } from '../_payment-security.js';
import { normalizeUsPhone } from '../_phone.js';
import { logActivity } from '../booking/_activity.js';
import { normalizeOwnerOfflinePaymentMethod, offlineMethodFeeCents } from './_offline-payment.js';
import { isMissingServiceLocationColumn, parseServiceLocation } from '../_booking-location.js';
import { buildCustomerConsentRecord, validateCustomerLegalConsent } from '../_legal-consent.js';
import { chicagoDateIso, getServiceCallZone, isAutomaticDispatchZip } from '../_source-of-truth.js';
import { loadAutomaticDispatchMarkets } from '../_dispatch-areas.js';
import { appointmentTimestampMs, formatAppointmentDate } from '../booking/_appt-date.js';
import { validateBookingWindowDate } from '../booking/_booking-window.js';
import { sendRebookPaymentEmail } from '../booking/_rebook-payment-email.js';
import { normalizeRebookSourceId, validateOwnerRebookSource } from './_rebook.js';

// Owner-created offline bookings never touch Stripe capture or automated
// dispatch. They can remain unassigned for the owner's direct completion path,
// be linked to the singular owner-Easer after completion for recordkeeping, or
// be explicitly assigned to that same account for the live status/evidence flow.
// Every payout remains manual and blocked until offline collection is audited.
const OVERRIDE_REASONS = ['added_scope', 'price_match', 'repeat_customer', 'goodwill', 'bundle', 'other'];
const PAYMENT_METHOD_LABELS = {
  stripe_manual: 'Manual Stripe payment (charged directly with AssembleAtEase)',
  cash: 'cash on completion',
  zelle: 'Zelle on completion',
  cashapp: 'Cash App on completion',
  card_on_site: 'card on-site on completion',
  invoice: 'invoice',
  thumbtack: 'Thumbtack (external payment pending)',
};
const MAX_PRICE_CENTS = 2_500_000;

function money(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const {
    service,
    firstName,
    lastName,
    phone: rawPhone,
    email,
    address,
    details,
    date,
    time,
    standardPriceCents,
    finalPriceCents,
    priceOverrideReason,
    paymentMethod,
    note,
    sendConfirmation,
    alreadyCompleted,
    customerTermsAcceptedByOwner,
    termsVersion,
    privacyNoticeVersion,
    rebookedFromBookingId,
    externalPlatform,
    externalAgreementVerified,
  } = req.body || {};

  const isThumbtackBooking = String(paymentMethod || '').trim().toLowerCase() === 'thumbtack';
  if (isThumbtackBooking) {
    if (String(externalPlatform || '').trim().toLowerCase() !== 'thumbtack' || externalAgreementVerified !== true) {
      return res.status(400).json({ error: 'Verify the customer agreement in Thumbtack before creating this booking.', code: 'THUMBTACK_AGREEMENT_REQUIRED' });
    }
    if (rebookedFromBookingId || alreadyCompleted) {
      return res.status(409).json({ error: 'A Thumbtack booking must be created as a new, scheduled job.', code: 'THUMBTACK_BOOKING_STATE_INVALID' });
    }
    if (sendConfirmation === true) {
      return res.status(400).json({ error: 'Customer communication for this booking stays in Thumbtack.', code: 'THUMBTACK_CUSTOMER_EMAIL_DISABLED' });
    }
  }
  let legalConsent = null;
  if (!isThumbtackBooking) {
    legalConsent = validateCustomerLegalConsent({
      termsAccepted: customerTermsAcceptedByOwner,
      termsVersion,
      privacyNoticeVersion,
    });
    if (!legalConsent.ok) {
      return res.status(legalConsent.status).json({ error: legalConsent.error, code: legalConsent.code });
    }
  }

  // ── Service (free text so the owner can log the exact job) ──
  const cleanService = String(service || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!cleanService) return res.status(400).json({ error: 'Service is required.' });

  // ── Customer name: first required, last optional (do not invent a last name) ──
  const cleanFirst = String(firstName || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!cleanFirst) return res.status(400).json({ error: 'Customer first name is required.' });
  const cleanLast = String(lastName || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const customerName = `${cleanFirst}${cleanLast ? ` ${cleanLast}` : ''}`;

  // ── Email optional but validated when present (drives reminders + reviews) ──
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) {
    return res.status(400).json({ error: 'Customer email is required.', code: 'CUSTOMER_EMAIL_REQUIRED' });
  }
  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Enter a valid email address or leave it blank.', code: 'INVALID_EMAIL' });
  }

  // ── Phone optional ──
  const phone = rawPhone ? normalizeUsPhone(rawPhone) : null;
  if (rawPhone && !phone) {
    return res.status(400).json({ error: 'Enter a valid 10-digit US phone number or leave it blank.', code: 'INVALID_PHONE' });
  }

  // ── Address required. Owner intentionally bypasses the active-market ZIP gate. ──
  const cleanAddress = String(address || '').trim().replace(/\s+/g, ' ').slice(0, 240);
  if (!cleanAddress) return res.status(400).json({ error: 'Service address is required.' });
  const serviceLocation = parseServiceLocation({ address: cleanAddress });
  const cleanDetails = String(details || '').trim().replace(/\s+/g, ' ').slice(0, 2000) || null;

  // ── Appointment date required (YYYY-MM-DD); time optional. Owner sets freely. ──
  const cleanDate = String(date || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return res.status(400).json({ error: 'Enter the appointment date as YYYY-MM-DD.', code: 'INVALID_DATE' });
  }
  const cleanTime = String(time || '').trim().slice(0, 40) || null;

  // ── Pricing (tax-inclusive: the final price is all-in, back out Texas tax) ──
  const finalCents = Number.parseInt(finalPriceCents, 10);
  if (!Number.isInteger(finalCents) || finalCents < 100 || finalCents > MAX_PRICE_CENTS) {
    return res.status(400).json({ error: 'Final price must be between $1.00 and $25,000.00.' });
  }
  let standardCents = null;
  if (standardPriceCents != null && String(standardPriceCents) !== '') {
    standardCents = Number.parseInt(standardPriceCents, 10);
    if (!Number.isInteger(standardCents) || standardCents < 0 || standardCents > MAX_PRICE_CENTS) {
      return res.status(400).json({ error: 'Standard price is out of range.' });
    }
  }
  const subtotalCents = Math.round(finalCents / (1 + TX_TAX_RATE));
  const taxCents = finalCents - subtotalCents;

  const methodInput = String(paymentMethod || '').trim();
  const method = methodInput ? normalizeOwnerOfflinePaymentMethod(methodInput) : null;
  if (methodInput && !method) {
    return res.status(400).json({ error: 'Unsupported payment method.' });
  }
  const reason = priceOverrideReason == null || priceOverrideReason === '' ? null : String(priceOverrideReason);
  if (reason != null && !OVERRIDE_REASONS.includes(reason)) {
    return res.status(400).json({ error: 'Unsupported price-override reason.' });
  }
  const cleanNote = String(note || '').trim().slice(0, 2000) || null;
  const isAlreadyCompleted = !!alreadyCompleted;
  if (isAlreadyCompleted && !method) {
    return res.status(400).json({
      error: 'Select how the customer paid before creating an already-completed booking.',
      code: 'OFFLINE_PAYMENT_METHOD_REQUIRED',
    });
  }
  if (isAlreadyCompleted && ['stripe_manual', 'card_on_site'].includes(method)) {
    return res.status(409).json({
      error: 'Create the booking as open, then use Record Customer Payment with the exact Stripe PaymentIntent before completion.',
      code: 'STRIPE_PAYMENT_INTENT_VERIFICATION_REQUIRED',
    });
  }

  const sb = getSupabase();
  let rebookSource = null;
  if (rebookedFromBookingId != null && String(rebookedFromBookingId).trim() !== '') {
    const sourceId = normalizeRebookSourceId(rebookedFromBookingId);
    if (!sourceId) {
      return res.status(400).json({
        error: 'The cancelled booking reference is invalid.',
        code: 'REBOOK_SOURCE_ID_INVALID',
      });
    }
    const { data: sourceBooking, error: sourceError } = await sb.from('bookings')
      .select('id, ref, status, source, payment_status, payment_collected, amount_charged, refund_amount, stripe_payment_intent_id, stripe_deposit_intent_id, stripe_balance_payment_intent_id, financial_operation_key, financial_reconciliation_required_at, cancellation_reconciliation_required_at')
      .eq('id', sourceId)
      .maybeSingle();
    if (sourceError || !sourceBooking) {
      return res.status(404).json({
        error: 'The cancelled booking could not be found. Refresh and try again.',
        code: 'REBOOK_SOURCE_NOT_FOUND',
      });
    }
    const sourceValidation = validateOwnerRebookSource(sourceBooking);
    if (!sourceValidation.ok) {
      return res.status(409).json({ error: sourceValidation.error, code: sourceValidation.code });
    }
    if (isAlreadyCompleted) {
      return res.status(409).json({
        error: 'A cancelled booking must be rebooked as a new appointment, not as completed work.',
        code: 'REBOOK_MUST_BE_NEW_APPOINTMENT',
      });
    }
    if (cleanDate < chicagoDateIso()) {
      return res.status(400).json({
        error: 'Choose today or a future date for the replacement booking.',
        code: 'REBOOK_DATE_IN_PAST',
      });
    }
    const dateWindow = validateBookingWindowDate(cleanDate);
    if (!dateWindow.ok) {
      return res.status(400).json({
        error: 'Choose a replacement appointment within the current 30-day booking window.',
        code: dateWindow.code,
      });
    }
    if (!cleanEmail) {
      return res.status(400).json({
        error: 'A customer email is required so the secure payment-method link can be delivered.',
        code: 'REBOOK_CUSTOMER_EMAIL_REQUIRED',
      });
    }
    if (!phone) {
      return res.status(400).json({
        error: 'A valid customer phone number is required for a marketplace rebooking.',
        code: 'REBOOK_CUSTOMER_PHONE_REQUIRED',
      });
    }
    if (!cleanTime || appointmentTimestampMs(cleanDate, cleanTime) == null) {
      return res.status(400).json({
        error: 'Enter a valid appointment time, such as 10:00 AM - 12:00 PM.',
        code: 'REBOOK_APPOINTMENT_TIME_REQUIRED',
      });
    }
    if (appointmentTimestampMs(cleanDate, cleanTime) <= Date.now()) {
      return res.status(400).json({
        error: 'Choose a future appointment time for the replacement booking.',
        code: 'REBOOK_APPOINTMENT_IN_PAST',
      });
    }
    if (!serviceLocation.zip || serviceLocation.state !== 'TX' || !getServiceCallZone(serviceLocation.zip)) {
      return res.status(400).json({
        error: 'Enter a complete Texas service address with a valid ZIP code.',
        code: 'REBOOK_TEXAS_ADDRESS_REQUIRED',
      });
    }
    if (method) {
      return res.status(409).json({
        error: 'Rebookings use the secure customer payment link. Do not select an offline payment method.',
        code: 'REBOOK_SECURE_PAYMENT_REQUIRED',
      });
    }
    rebookSource = sourceBooking;
  }

  const ref = 'AAE-' + randomToken(8).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10).toUpperCase();
  const now = new Date().toISOString();

  const isCardRebook = !!rebookSource;
  const rebookCallZone = isCardRebook ? getServiceCallZone(serviceLocation.zip) : null;
  const insertPayload = {
    ref,
    service: cleanService,
    customer_name: customerName,
    customer_phone: phone,
    customer_email: cleanEmail || null,
    address: cleanAddress,
    service_city: serviceLocation.city,
    service_state: serviceLocation.state,
    service_zip: serviceLocation.zip,
    date: cleanDate,
    time: cleanTime,
    details: cleanDetails,
    status: isCardRebook ? 'pending' : (isAlreadyCompleted ? 'completed' : 'confirmed'),
    payment_status: isCardRebook ? 'pending' : 'offline_recorded',
    confirmed_by: isCardRebook ? null : 'owner_manual',
    confirmed_at: isCardRebook ? null : now,
    completed_at: isAlreadyCompleted ? now : null,
    total_price: finalCents,
    tax_amount: taxCents,
    // An already-completed offline job is settled at creation. Record the final
    // charged amount and the processing fee for the payment method used (0 for
    // cash/bank rails, the card rate for card rails) so the dashboard never
    // estimates a phantom fee and never overstates profit.
    amount_charged: isAlreadyCompleted ? finalCents : null,
    stripe_fee: isAlreadyCompleted ? offlineMethodFeeCents(method, finalCents) : null,
    payment_collected: isAlreadyCompleted,
    payment_collected_at: isAlreadyCompleted ? now : null,
    payment_collected_by: isAlreadyCompleted ? 'owner' : null,
    source: isCardRebook ? 'online' : 'owner_manual',
    payment_method: isCardRebook ? null : method,
    external_platform: isThumbtackBooking ? 'thumbtack' : null,
    external_agreement_verified_at: isThumbtackBooking ? now : null,
    price_override_reason: reason,
    standard_price_cents: standardCents,
    owner_booking_note: cleanNote,
    ...(!isThumbtackBooking ? buildCustomerConsentRecord(req, 'owner_attested_customer_agreement', legalConsent || {}) : {}),
  };
  if (rebookSource) {
    insertPayload.rebooked_from_booking_id = rebookSource.id;
    insertPayload.call_zone = rebookCallZone;
    insertPayload.dispatch_paused = true;
    insertPayload.dispatch_status = 'payment_hold';
    insertPayload.needs_manual_dispatch = !isAutomaticDispatchZip(serviceLocation.zip, await loadAutomaticDispatchMarkets(sb));
  }

  let { data: saved, error: insertErr } = await sb
    .from('bookings').insert(insertPayload).select('id').single();

  if (insertErr && isMissingServiceLocationColumn(insertErr)) {
    const { service_city, service_state, service_zip, ...legacyLocationPayload } = insertPayload;
    ({ data: saved, error: insertErr } = await sb
      .from('bookings').insert(legacyLocationPayload).select('id').single());
  }

  if (insertErr || !saved) {
    console.error('Owner create-booking insert error:', insertErr);
    if (rebookSource && String(insertErr?.code || '') === '23505') {
      const { data: existingRebook } = await sb.from('bookings')
        .select('id, ref')
        .eq('rebooked_from_booking_id', rebookSource.id)
        .maybeSingle();
      return res.status(409).json({
        error: existingRebook?.ref
          ? `Cancelled booking ${rebookSource.ref} was already rebooked as ${existingRebook.ref}.`
          : `Cancelled booking ${rebookSource.ref} already has a replacement booking. Refresh before continuing.`,
        code: 'REBOOK_ALREADY_CREATED',
        existingBookingId: existingRebook?.id || null,
        existingRef: existingRebook?.ref || null,
      });
    }
    if (rebookSource && /rebooked_from_booking_id|cancelled_booking_rebook_lineage/i.test(String(insertErr?.message || ''))) {
      return res.status(503).json({
        error: 'Rebooking linkage is unavailable. Apply migration 067_cancelled_booking_rebook_lineage.sql and retry.',
        code: 'REBOOK_MIGRATION_REQUIRED',
      });
    }
    if (insertErr && /customer_terms_|customer_privacy_notice_/i.test(String(insertErr.message || ''))) {
      return res.status(503).json({
        error: 'Customer consent records are not installed. Apply migration 065_customer_legal_consent.sql before creating owner bookings.',
        code: 'LEGAL_CONSENT_MIGRATION_REQUIRED',
      });
    }
    if (insertErr && /column .* does not exist|source|payment_method|price_override_reason/i.test(String(insertErr.message || ''))) {
      return res.status(503).json({
        error: 'Owner-booking columns are missing. Apply migration 038_owner_manual_bookings.sql, then retry.',
        code: 'OWNER_BOOKING_MIGRATION_REQUIRED',
      });
    }
    return res.status(500).json({ error: 'Failed to save the booking. Please try again.' });
  }
  const bookingId = saved.id;
  const guestMutationToken = cleanEmail
    ? deriveGuestMutationToken({ bookingId, ref, email: cleanEmail })
    : null;

  // Guest tracking token so a customer with an email can view/cancel via /track.
  if (cleanEmail) {
    const { error: tokenErr } = await sb.from('bookings').update({
      guest_mutation_token_hash: guestMutationTokenHash({ id: bookingId, ref, customer_email: cleanEmail }),
    }).eq('id', bookingId);
    if (tokenErr && rebookSource) {
      const { data: removedRows, error: cleanupError } = await sb.from('bookings').delete()
        .eq('id', bookingId)
        .eq('status', 'pending')
        .eq('payment_status', 'pending')
        .is('stripe_payment_intent_id', null)
        .select('id');
      const removed = !cleanupError && removedRows?.length === 1;
      return res.status(503).json({
        error: removed
          ? 'The secure customer payment link could not be created. No rebooking was saved.'
          : 'The secure customer payment link could not be created, and cleanup could not be verified. Review the pending replacement before retrying.',
        code: removed ? 'REBOOK_PAYMENT_TOKEN_FAILED' : 'REBOOK_TOKEN_CLEANUP_REVIEW_REQUIRED',
      });
    }
    if (tokenErr) console.warn('Owner booking guest-token setup skipped:', tokenErr.message || tokenErr);
  }

  await logActivity(sb, {
    bookingId,
    eventType: 'booking_created',
    actorType: 'owner',
    actorName: 'Owner',
    description: `${rebookSource ? `Owner prepared rebooking from cancelled ${rebookSource.ref}` : 'Owner-created booking'} for ${customerName} — ${cleanService}. ${standardCents != null ? `Standard ${money(standardCents)} → ` : ''}${money(finalCents)}${reason ? ` (${reason.replace(/_/g, ' ')})` : ''}. Payment: ${rebookSource ? 'awaiting secure customer card setup' : (method ? PAYMENT_METHOD_LABELS[method] : 'to be collected')}.`,
    metadata: {
      source: rebookSource ? 'online' : 'owner_manual',
      rebookedFromBookingId: rebookSource?.id || null,
      rebookedFromRef: rebookSource?.ref || null,
      standardPriceCents: standardCents,
      finalPriceCents: finalCents,
      taxCents,
      subtotalCents,
      priceOverrideReason: reason,
      paymentMethod: method,
      externalPlatform: isThumbtackBooking ? 'thumbtack' : null,
      customerTermsVersion: isThumbtackBooking ? null : termsVersion,
      privacyNoticeVersion: isThumbtackBooking ? null : privacyNoticeVersion,
      customerTermsAcceptanceMethod: isThumbtackBooking ? null : 'owner_attested_customer_agreement',
    },
  }).catch(e => console.warn('Owner booking activity log skipped:', e?.message || e));

  if (rebookSource) {
    await logActivity(sb, {
      bookingId: rebookSource.id,
      eventType: 'booking_rebooked',
      actorType: 'owner',
      actorName: 'Owner',
      description: `Owner created replacement booking ${ref}. The cancelled booking and its financial history remain unchanged.`,
      metadata: {
        replacementBookingId: bookingId,
        replacementRef: ref,
        paymentReused: false,
        assignmentReused: false,
      },
    }).catch(e => console.warn('Cancelled booking rebook activity log skipped:', e?.message || e));
  }

  if (isThumbtackBooking) {
    await logActivity(sb, {
      bookingId,
      eventType: 'external_agreement_recorded',
      actorType: 'owner',
      actorName: 'Owner',
      description: 'Owner verified the customer agreed to the job details and total in Thumbtack.',
      metadata: { platform: 'thumbtack', externalAgreementVerifiedAt: now, totalCents: finalCents },
    }).catch(e => console.warn('Thumbtack agreement activity skipped:', e?.message || e));
  } else {
    await logActivity(sb, {
      bookingId,
      eventType: 'customer_terms_attested',
      actorType: 'owner',
      actorName: 'Owner',
      description: `Owner attested that the customer agreed to Terms ${termsVersion}, the displayed total and cancellation policy, and received Privacy Notice ${privacyNoticeVersion}.`,
      metadata: {
        termsVersion,
        privacyNoticeVersion,
        acceptanceMethod: 'owner_attested_customer_agreement',
      },
    }).catch(e => console.warn('Owner customer-consent activity skipped:', e?.message || e));
  }

  if (!rebookSource) {
    await logActivity(sb, {
      bookingId,
      eventType: 'confirmed',
      actorType: 'owner',
      actorName: 'Owner',
      description: isAlreadyCompleted
        ? 'Owner recorded the offline booking as confirmed before importing its completed state.'
        : 'Owner confirmed the offline booking. Automatic marketplace dispatch remains disabled.',
      metadata: {
        source: 'owner_manual',
        paymentStatus: 'offline_recorded',
      },
    }).catch(e => console.warn('Owner booking confirmation activity skipped:', e?.message || e));
  }

  if (isAlreadyCompleted) {
    await logActivity(sb, {
      bookingId,
      eventType: 'completed',
      actorType: 'owner',
      actorName: 'Owner',
      description: 'Owner imported this offline booking as already completed.',
      metadata: { source: 'owner_manual', importedCompleted: true },
    }).catch(e => console.warn('Owner booking completion activity skipped:', e?.message || e));

    await logActivity(sb, {
      bookingId,
      eventType: 'payment_collected',
      actorType: 'owner',
      actorName: 'Owner',
      description: `Owner recorded ${money(finalCents)} collected via ${PAYMENT_METHOD_LABELS[method]}.`,
      metadata: {
        source: 'owner_manual',
        amountCollectedCents: finalCents,
        paymentMethod: method,
      },
    }).catch(e => console.warn('Owner booking payment activity skipped:', e?.message || e));
  }

  // Owner notice
  await sendEmail({
    to: ownerEmail(),
    subject: `${rebookSource ? 'Rebooking prepared' : 'Owner booking created'} — ${ref} — ${money(finalCents)}`,
    html: `<p>You created ${rebookSource ? `a pending replacement booking <strong>${esc(ref)}</strong> from cancelled booking <strong>${esc(rebookSource.ref)}</strong>` : `a manual booking <strong>${esc(ref)}</strong>`} for <strong>${esc(customerName)}</strong>.</p>
      <p>${esc(cleanService)} · ${esc(formatAppointmentDate(cleanDate))}${cleanTime ? ` · ${esc(cleanTime)}` : ''}<br>${esc(cleanAddress)}</p>
      ${cleanDetails ? `<p><strong>Job details:</strong> ${esc(cleanDetails)}</p>` : ''}
      <p>Total ${money(finalCents)} (subtotal ${money(subtotalCents)} + tax ${money(taxCents)}). Payment: ${rebookSource ? 'awaiting the customer payment method and Stripe authorization' : (method ? esc(PAYMENT_METHOD_LABELS[method]) : 'to be collected')}.</p>
      ${cleanNote ? `<p><em>${esc(cleanNote)}</em></p>` : ''}
      <p>${rebookSource ? 'Do not assign or dispatch this replacement until the dashboard shows its card requirement completed.' : 'If you are using your owner-Easer account, assign and complete it through the Easer dashboard. Otherwise use Mark Complete here. Record the customer payment separately once the funds are actually collected.'}</p>`,
    meta: { bookingId, notificationType: 'owner_booking_created_notice', recipientType: 'owner', disableDedupe: true },
  }).catch(e => console.warn('Owner booking owner-notice email skipped:', e?.message || e));

  // Customer confirmation (only if we have an email and it wasn't opted out)
  let confirmationEmailed = false;
  let confirmationEmailError = null;
  if (rebookSource && cleanEmail) {
    try {
      const emailResult = await sendRebookPaymentEmail({
        booking: {
          id: bookingId,
          ref,
          service: cleanService,
          customer_name: customerName,
          customer_email: cleanEmail,
          address: cleanAddress,
          date: cleanDate,
          time: cleanTime,
          details: cleanDetails,
          total_price: finalCents,
          tax_amount: taxCents,
        },
        token: guestMutationToken,
        disableDedupe: true,
      });
      confirmationEmailed = emailResult?.ok === true && !emailResult?.suppressed;
      if (!confirmationEmailed) confirmationEmailError = emailResult?.error || emailResult?.reason || 'Payment-method email was not delivered';
    } catch (emailError) {
      confirmationEmailError = emailError?.message || String(emailError);
      console.error('Rebooking payment-method email failed after booking save:', confirmationEmailError);
    }
  } else if (!isThumbtackBooking && !isAlreadyCompleted && cleanEmail && sendConfirmation !== false) {
    const paymentLine = method
      ? `Payment will be handled directly with AssembleAtEase — ${esc(PAYMENT_METHOD_LABELS[method])}. You will not be charged online.`
      : 'Payment will be arranged directly with AssembleAtEase after the job is completed.';
    const bodyHtml = `
      <p>Thanks for booking with AssembleAtEase. Your appointment is confirmed.</p>
      ${rebookSource ? `<p style="margin:0 0 16px;font-size:14px;background:#f8fafc;border:1px solid #dbe3ea;border-radius:6px;padding:12px 16px;color:#334155">This is a new appointment replacing cancelled booking <strong>${esc(rebookSource.ref)}</strong>. No payment or authorization from the cancelled booking was reused.</p>` : ''}
      <table style="width:100%;font-size:14px;border-collapse:collapse;margin:14px 0">
        <tr><td style="padding:6px 0;color:#52525b">Service</td><td style="padding:6px 0;text-align:right"><strong>${esc(cleanService)}</strong></td></tr>
        <tr><td style="padding:6px 0;color:#52525b">Date</td><td style="padding:6px 0;text-align:right">${esc(formatAppointmentDate(cleanDate))}${cleanTime ? ` · ${esc(cleanTime)}` : ''}</td></tr>
        <tr><td style="padding:6px 0;color:#52525b">Address</td><td style="padding:6px 0;text-align:right">${esc(cleanAddress)}</td></tr>
        ${cleanDetails ? `<tr><td style="padding:6px 0;color:#52525b">Job details</td><td style="padding:6px 0;text-align:right">${esc(cleanDetails)}</td></tr>` : ''}
        <tr><td style="padding:8px 0;color:#52525b;border-top:1px solid #eee"><strong>Agreed total</strong></td><td style="padding:8px 0;text-align:right;border-top:1px solid #eee"><strong>${money(finalCents)}</strong> <span style="color:#52525b;font-weight:400">(tax included)</span></td></tr>
      </table>
      <p>${paymentLine}</p>
      <p><strong>What to expect:</strong> your pro arrives within the scheduled window, confirms the work, completes the assembly, and cleans up. We'll follow up if anything about the appointment changes.</p>
      <p style="font-size:13px;color:#52525b;line-height:1.6">This booking was arranged directly with AssembleAtEase under our current <a href="https://www.assembleatease.com/terms">Terms &amp; Conditions</a> and <a href="https://www.assembleatease.com/privacy">Privacy Notice</a>. Contact us before service if any booking detail is incorrect.</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0"><tr><td style="text-align:center"><a href="https://www.assembleatease.com/track?ref=${encodeURIComponent(ref)}&email=${encodeURIComponent(cleanEmail)}&token=${encodeURIComponent(guestMutationToken)}" style="display:inline-block;background:#00BFFF;color:#ffffff;font-size:14px;font-weight:600;padding:12px 32px;border-radius:6px;text-decoration:none">Review and track booking</a></td></tr></table>
      <p style="margin-top:18px">Questions? Reply to this email, call <a href="tel:+19792325139">(979) 232-5139</a>, or write <a href="mailto:service@assembleatease.com">service@assembleatease.com</a>.</p>`;
    try {
      const emailResult = await sendEmail({
        to: cleanEmail,
        subject: `Booking confirmed — ${cleanService} — ${ref}`,
        html: buildStatusEmail({
          customerName,
          ref,
          status: 'Confirmed',
          statusColor: '#0369a1',
          statusBg: '#e0f2fe',
          headline: 'Your booking is confirmed',
          bodyHtml,
        }),
        replyTo: ownerEmail(),
        meta: { bookingId, notificationType: 'owner_booking_confirmation', recipientType: 'customer' },
      });
      confirmationEmailed = emailResult?.ok === true && !emailResult?.suppressed;
      if (!confirmationEmailed) {
        confirmationEmailError = emailResult?.error || emailResult?.reason || 'Confirmation was not delivered';
      }
    } catch (emailError) {
      confirmationEmailError = emailError?.message || String(emailError);
      console.error('Owner booking customer confirmation failed after booking save:', confirmationEmailError);
    }
  }

  let completionEmailed = false;
  let completionEmailError = null;
  if (!isThumbtackBooking && isAlreadyCompleted && cleanEmail) {
    try {
      const completionResult = await sendEmail({
        to: cleanEmail,
        subject: `Your job is complete — ${ref}`,
        html: buildStatusEmail({
          customerName,
          ref,
          status: 'COMPLETED',
          statusColor: '#065f46',
          statusBg: '#d1fae5',
          headline: 'Your job is complete',
          bodyHtml: `<p style="margin:0 0 16px;font-size:15px;color:#52525b;line-height:1.7">Your <strong>${esc(cleanService)}</strong> service is complete. Thank you for choosing AssembleAtEase.</p>
            <p style="margin:0;font-size:14px;color:#52525b;line-height:1.7">Questions? Reply here, call <a href="tel:+19792325139">(979) 232-5139</a>, or email <a href="mailto:service@assembleatease.com">service@assembleatease.com</a>.</p>`,
        }),
        replyTo: ownerEmail(),
        meta: { bookingId, notificationType: 'completion', recipientType: 'customer' },
      });
      completionEmailed = completionResult?.ok === true && !completionResult?.suppressed;
      if (!completionEmailed) {
        completionEmailError = completionResult?.error || completionResult?.reason || 'Completion notice was not delivered';
      }
    } catch (emailError) {
      completionEmailError = emailError?.message || String(emailError);
      console.error('Owner booking completion email failed after booking save:', completionEmailError);
    }
  }

  const warnings = (rebookSource && !confirmationEmailed)
    ? ['rebook_payment_email_failed']
    : (!isAlreadyCompleted && cleanEmail && sendConfirmation !== false && !confirmationEmailed)
      ? ['confirmation_email_failed']
    : (isAlreadyCompleted && cleanEmail && !completionEmailed)
      ? ['completion_email_failed']
    : [];

  return res.status(200).json({
    ok: true,
    bookingId,
    ref,
    subtotalCents,
    taxCents,
    totalCents: finalCents,
    rebookedFrom: rebookSource ? { id: rebookSource.id, ref: rebookSource.ref } : null,
    confirmationEmailed,
    confirmationEmailError,
    paymentLinkEmailed: rebookSource ? confirmationEmailed : null,
    completionEmailed,
    completionEmailError,
    warnings,
  });
}

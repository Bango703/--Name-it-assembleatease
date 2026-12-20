import Stripe from 'stripe';
import { getSupabase } from './_supabase.js';
import { upsertContact, createDeal } from './_hubspot.js';
import { rateLimit, rateLimitKey } from './_ratelimit.js';
import { isLikelySpamQuote } from './booking/_quote-spam.js';
import { markQuoteLeadConverted } from './booking/quote-lead.js';
import { sendEmail, ownerEmail, esc, formatAddress, EMAIL_SIGN_OFF_SLOT } from './_email.js';
import { guardCustomerFacing } from './_customer-error-alert.js';
import { calculateBookingPricing, TX_TAX_RATE } from './_pricing.js';
import { loadAutomaticDispatchMarkets } from './_dispatch-areas.js';
import { getMinimumPretaxBookingCents, isActiveInstantBookingZip, isAutomaticDispatchZip, sameDayFeeForAppointment, SAME_DAY_EASER_BONUS_CENTS, SAME_DAY_MIN_LEAD_MINUTES, estimatedPlatformRevenueCents } from './_source-of-truth.js';
import {
  applyPromotionToPricing,
  isMissingColumnError,
  resolveBookingPromotion,
} from './_promotions.js';
import { logActivity } from './booking/_activity.js';
import { dispatchBooking } from './booking/_dispatch-internal.js';
import { appointmentTimestampMs, formatAppointmentDate } from './booking/_appt-date.js';
import { BOOKING_WINDOW_DAYS, needsScheduledAuthorization, validateBookingWindowDate } from './booking/_booking-window.js';
import { SCHEDULED_AUTHORIZATION_LEAD_DAYS } from './booking/_booking-window.js';
import { cleanAcquisitionAttribution } from './_attribution.js';
import { CANCELLATION_POLICY } from './_source-of-truth.js';
import { formatUsPhone, normalizeUsPhone } from './_phone.js';
import { assertGuestTokenConfiguration, deriveGuestMutationToken, guestMutationTokenHash, randomToken } from './_payment-security.js';
import { parseServiceLocation } from './_booking-location.js';
import { bookingAnalyticsContext } from './_booking-attribution.js';
import { reportBookingToMeta } from './_meta-capi.js';
import {
  verifyRedemptionToken,
  getAvailableBalanceCents,
  maxRedeemableCents,
  reserveRedemption,
  attachRedemptionToBooking,
  releasePendingRedemption,
  totalsAfterAssembleCash,
} from './_assemblecash.js';
import { buildCustomerConsentRecord, normalizeConsentMethod, validateCustomerLegalConsent } from './_legal-consent.js';
import { APPLE_TRADEMARK_CREDIT, appStoreBadgeEmailHtml } from './_app-store.js';
import { reserveReviewReward, releaseReviewReward } from './_review-rewards.js';
import { GIFT_CARD_REDEMPTION_READY, applyGiftCardToBooking, releaseGiftCardReservation, formatCents as formatGiftCardCents, hashCode as hashGiftCardCode } from './_gift-cards.js';
import {
  alreadyAuthorizedRetryBody,
  cartAllowsBookingReuse,
  classifyExistingIntent,
  isReusableBookingRow,
  savedCardRetryMatchesBooking,
  UNPAID_BOOKING_REUSE_WINDOW_MS,
} from './booking/_duplicate-booking-guard.js';
import {
  BOOKING_PAYMENT_METHOD,
  getKlarnaEligibility,
  klarnaUnavailableMessage,
  normalizeBookingPaymentMethod,
} from './booking/_payment-method.js';
import { switchBookingToSavedCard } from './booking/_saved-card-switch.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  // Alert the owner in real time if a customer hits a server/config error here —
  // a blocked booking is a missed job, and it must never fail silently again.
  guardCustomerFacing(req, res, 'online booking');
  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (!await rateLimit(ip, 'booking')) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });

  const {
    services,
    items,
    service: serviceLegacy,
    name,
    phone: rawPhone,
    email,
    address,
    city,
    state,
    zip,
    date,
    time,
    details,
    isQuoteRequest,
    setupIntentId,
    promoCode,
    promoPreviewApplied,
    promoPreviewTotalCents,
    assemblecashToken,
    giftCardCode,
    bundleSlug,
    attribution,
    termsAccepted,
    termsVersion,
    privacyNoticeVersion,
    termsConsentMethod,
    smsConsent,
    paymentMethod,
    accountMode,
    company,
    formStartedAt,
  } = req.body;

  const legalConsent = validateCustomerLegalConsent({ termsAccepted, termsVersion, privacyNoticeVersion });
  const consentMethod = normalizeConsentMethod(termsConsentMethod);
  if (!legalConsent.ok) {
    return res.status(legalConsent.status).json({ error: legalConsent.error, code: legalConsent.code });
  }

  const phone = normalizeUsPhone(rawPhone);
  const quoteRequested = isQuoteRequest === true;

  // Custom quotes are sent without a card (owner, 2026-10-21). These checks
  // stand where the card used to filter spam (api/booking/_quote-spam.js).
  if (quoteRequested && !setupIntentId) {
    if (isLikelySpamQuote({ company, formStartedAt, details, name, now: Date.now() })) {
      return res.status(400).json({ error: 'This request could not be sent. Wait a moment and send it again.', code: 'QUOTE_REQUEST_REJECTED' });
    }
    if (!await rateLimitKey(`${ip}:${String(email || '').trim().toLowerCase()}`, 'quote_request')) {
      return res.status(429).json({ error: 'Too many quote requests from this address. We will reply to the ones already sent.', code: 'QUOTE_REQUEST_RATE_LIMITED' });
    }
  }

  // Support both new multi-service payload (services=[]) and legacy single-service (service='')
  const serviceList = Array.isArray(services) && services.length > 0
    ? services
    : (serviceLegacy ? [serviceLegacy] : []);
  const service = serviceList.join(', ');

  if (!service || !name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !address || !zip || !date || !time) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  if (!phone) {
    return res.status(400).json({ error: 'Enter a valid 10-digit US phone number.', code: 'INVALID_PHONE' });
  }
  if (!/^\d{5}$/.test(String(zip).trim())) {
    return res.status(400).json({ error: 'Enter a valid 5-digit ZIP code.', code: 'INVALID_ZIP' });
  }
  if (String(state || 'TX').trim().toUpperCase() !== 'TX') {
    return res.status(409).json({ error: 'Online booking is currently available for Texas addresses only.', code: 'STATE_NOT_ACTIVE' });
  }
  if (!isActiveInstantBookingZip(zip)) {
    return res.status(409).json({
      error: 'Online booking is currently available for Texas addresses only.',
      code: 'MARKET_NOT_ACTIVE',
    });
  }

  const bookingCity = String(city || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const serviceLocation = parseServiceLocation({ address, city: bookingCity, state: 'TX', zip });

  const dateCheck = validateBookingWindowDate(date);
  const requestedDate = dateCheck.requestedDate;
  if (!requestedDate) {
    return res.status(400).json({ error: 'Invalid appointment date.' });
  }
  if (!dateCheck.ok) {
    // Say which: a date that has already passed (a page left open past
    // midnight) is not the same refusal as one too far ahead.
    if (dateCheck.code === 'APPOINTMENT_IN_PAST') {
      return res.status(400).json({
        error: 'That date has passed. Choose today or a later date.',
        code: 'APPOINTMENT_IN_PAST',
        latestBookableDate: dateCheck.lastDate,
      });
    }
    return res.status(400).json({
      error: `Online appointments can be booked up to ${BOOKING_WINDOW_DAYS} days ahead.`,
      code: 'BOOKING_WINDOW_RESTRICTED',
      latestBookableDate: dateCheck.lastDate,
    });
  }
  // The method decides the payment path, so it is read before anything else
  // about payment. Klarna is authorized at checkout inside its own window
  // (KLARNA_IMMEDIATE_AUTHORIZATION_DAYS); only a card waits for the scheduled
  // authorization (needsScheduledAuthorization is the CARD rule).
  const requestedPaymentMethod = normalizeBookingPaymentMethod(paymentMethod);
  if (!requestedPaymentMethod) {
    return res.status(400).json({ error: 'Select a supported payment method.', code: 'PAYMENT_METHOD_UNSUPPORTED' });
  }
  const scheduledAuthorization = !quoteRequested && requestedPaymentMethod === BOOKING_PAYMENT_METHOD.CARD && needsScheduledAuthorization(date);
  // Same-day service fee — server-authoritative, decided from the appointment date
  // (never the browser). Non-zero only when the feature is enabled AND the date is
  // today in America/Chicago. It is additive and never enters the 30/70 split.
  const sameDayFeeCentsForDate = sameDayFeeForAppointment(date);

  // Published service hours: 8 AM–8 PM, every day (Mon–Sun). Kept in exact sync with
  // book.html TIME_SLOTS and the reschedule validator.
  const allowedSlots = [
    '8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM', '12:00 PM – 2:00 PM',
    '2:00 PM – 4:00 PM', '4:00 PM – 6:00 PM', '6:00 PM – 8:00 PM',
  ];
  if (!allowedSlots.includes(time)) {
    return res.status(400).json({
      error: 'Please choose a time within published service hours (every day, 8 AM–8 PM).',
      code: 'INVALID_SERVICE_HOURS',
    });
  }
  const appointmentMs = appointmentTimestampMs(date, time);
  if (appointmentMs == null || appointmentMs <= Date.now()) {
    return res.status(400).json({ error: 'That appointment time has already passed. Please choose a later time.' });
  }
  // Same-day bookings need real lead time so the job can actually be staffed —
  // closes the "book a slot starting in 30 minutes" gap. Quote requests are exempt
  // (owner-reviewed, not instantly dispatched).
  if (sameDayFeeCentsForDate > 0 && !quoteRequested
      && (appointmentMs - Date.now()) < SAME_DAY_MIN_LEAD_MINUTES * 60000) {
    return res.status(400).json({
      error: `Same-day appointments need at least ${Math.round(SAME_DAY_MIN_LEAD_MINUTES / 60)} hours' notice. Please pick a later time today or the next available day.`,
      code: 'SAME_DAY_LEAD_TIME',
    });
  }

  const KEY = process.env.RESEND_API_KEY;
  const TO  = ownerEmail();
  // A card retry of an unfinished checkout keeps that booking's reference (see
  // the saved-card retry guard below), so this is reassigned only there.
  let ref = 'AAE-' + randomToken(8).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10).toUpperCase();
  const LOGO = 'https://www.assembleatease.com/images/logo.jpg';
  const SITE = 'https://www.assembleatease.com';

  try { assertGuestTokenConfiguration(); }
  catch (tokenConfigErr) {
    console.error('Guest token configuration unavailable:', tokenConfigErr.message);
    return res.status(503).json({
      error: 'Secure booking access is not configured. No booking was created.',
      code: 'GUEST_TOKEN_CONFIGURATION_REQUIRED',
    });
  }

  // ── Supabase: save booking ──────────────────────────────────
  const sb = getSupabase();
  const pricing = calculateBookingPricing({ services: serviceList, itemsByService: items, zip, sameDayFeeCents: sameDayFeeCentsForDate });
  if (pricing.invalidItems.length) {
    return res.status(400).json({
      error: 'Some selected services are no longer available. Please refresh and try again.',
      invalidItems: pricing.invalidItems,
    });
  }

  const promo = await resolveBookingPromotion({
    promoCode,
    email,
    pricing,
    isQuoteRequest: quoteRequested,
    sb,
  });
  const pricingWithPromo = applyPromotionToPricing(pricing, promo);
  let amount = pricingWithPromo.totalCents;
  const subtotalCents = pricingWithPromo.itemSubtotalCents;
  const discountCents = pricingWithPromo.discountCents;
  const promoDiscountCents = pricingWithPromo.promoDiscountCents;
  let taxableSubtotalCents = pricingWithPromo.taxableSubtotalCents;
  let taxCents = pricingWithPromo.taxCents;
  const serviceCallFeeCents = pricingWithPromo.serviceCallFeeCents;
  // Applied same-day fee (0 on a custom-quote-only cart) and the fixed rush bonus
  // the fulfiller earns from it. The business keeps the remainder.
  const appliedSameDayFeeCents = Math.max(0, Number(pricingWithPromo.sameDayFeeCents || 0));
  const sameDayEaserBonusCents = appliedSameDayFeeCents > 0 ? SAME_DAY_EASER_BONUS_CENTS : 0;
  const pricedBooking = amount > 0 && !quoteRequested;
  // What the platform keeps before card fees, excluding sales tax: the value an
  // ad platform is told a placed booking is worth (null for a quote request,
  // whose price is not known yet). Server-calculated, never by the browser.
  const conversionValueCentsFor = (extra = {}) => (pricedBooking ? estimatedPlatformRevenueCents({
    totalCents: amount,
    taxCents,
    sameDayFeeCents: appliedSameDayFeeCents,
    sameDayEaserBonusCents,
    ...extra,
  }) : null);
  const shouldAuthorizeNow = pricedBooking && !scheduledAuthorization;
  if (requestedPaymentMethod === BOOKING_PAYMENT_METHOD.KLARNA) {
    const klarnaEligibility = getKlarnaEligibility({
      quoteRequested,
      date,
      accountMode,
      amountCents: amount,
    });
    if (!klarnaEligibility.eligible) {
      return res.status(409).json({
        error: klarnaUnavailableMessage(klarnaEligibility),
        code: 'KLARNA_NOT_AVAILABLE',
        reason: klarnaEligibility.reason,
        lastDate: klarnaEligibility.lastDate,
      });
    }
  }

  // ── Retry guard: reuse an unpaid booking rather than duplicating it ────────
  // A declined card does not remove the booking this endpoint already created.
  // It stays pending/unpaid, so a customer who retries after a refresh or in a
  // new tab (where the page cannot reuse its cached PaymentIntent) used to mint
  // a second booking, a second AAE- reference, and a second row in the owner's
  // queue on every attempt.
  //
  // Reuse is deliberately narrow — same person, same slot, same service, same
  // address, same server-computed total, nothing assigned, and no promo or
  // AssembleCash on the original. Those two hold redemption reservations tied
  // to the original ref; re-deriving them here is not worth the money risk, so
  // those carts fall through and create a fresh booking as before.
  if (shouldAuthorizeNow && !quoteRequested) {
    try {
      const reused = await reuseUnpaidBooking(sb, {
        email, date, time, service, address, amount,
        hasPromo: !!promo.applied,
        hasAssembleCash: !!assemblecashToken,
        giftCardCode,
        paymentMethodType: requestedPaymentMethod,
        name,
        phone,
        city: bookingCity,
        zip: String(zip).trim(),
      });
      if (reused?.conflict) {
        return res.status(409).json({
          error: 'This booking is already authorized on your card. Refresh the page to see its status instead of paying again.',
          code: 'BOOKING_ALREADY_AUTHORIZED',
          ref: reused.booking.ref,
        });
      }
      if (reused?.booking) {
        const reusedRef = reused.booking.ref;
        const reusedId = reused.booking.id;
        await logActivity(sb, {
          bookingId: reusedId,
          eventType: 'payment_retry_reused_booking',
          actorType: 'customer',
          description: 'Customer retried payment; reused the existing unpaid booking instead of creating a duplicate.',
          metadata: { paymentIntentId: reused.paymentIntentId || null },
        }).catch(() => {});
        return res.status(200).json({
          success: true,
          ref: reusedRef,
          bookingId: reusedId,
          guestMutationToken: deriveGuestMutationToken({ bookingId: reusedId, ref: reusedRef, email }),
          clientSecret: reused.clientSecret,
          paymentMethodType: requestedPaymentMethod,
          scheduledAuthorization: false,
          isDeposit: false,
          depositAmountCents: null,
          reusedExistingBooking: true,
          conversionValueCents: conversionValueCentsFor(),
          analytics: bookingAnalyticsContext(serviceLocation),
          pricing: {
            itemSubtotalCents: subtotalCents,
            discountCents,
            discountPct: pricing.discountPct,
            serviceCallFeeCents,
            taxableSubtotalCents,
            taxCents,
            giftCardAppliedCents: Number(reused.booking.gift_card_applied_cents || 0),
            totalCents: Number(reused.booking.total_price),
            minimumPretaxCents: getMinimumPretaxBookingCents(pricingWithPromo.callZone),
          },
        });
      }
    } catch (reuseErr) {
      // Never block a booking because the dedupe lookup failed. Worst case we
      // fall through and behave exactly as before this guard existed.
      console.error('Unpaid-booking reuse check failed:', reuseErr?.message || reuseErr);
    }
  }
  let verifiedQuotePaymentMethodId = null;
  let verifiedQuoteCustomerId = null;
  let verifiedSetupIntent = null;

  if (scheduledAuthorization || (quoteRequested && setupIntentId)) {
    if (!setupIntentId || !process.env.STRIPE_SECRET_KEY) {
      return res.status(409).json({
        error: scheduledAuthorization
          ? 'Secure card setup must be completed before confirming this future appointment.'
          : 'Secure card setup must be completed before submitting a custom quote request.',
        code: scheduledAuthorization ? 'FUTURE_BOOKING_CARD_SETUP_REQUIRED' : 'QUOTE_CARD_SETUP_REQUIRED',
      });
    }
    try {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      const setupIntent = await stripe.setupIntents.retrieve(String(setupIntentId));
      const setupEmail = String(setupIntent.metadata?.email || '').trim().toLowerCase();
      const expectedSetupSource = scheduledAuthorization ? 'future_booking' : 'quote_booking';
      if (setupIntent.status !== 'succeeded'
          || setupIntent.metadata?.source !== expectedSetupSource
          || setupEmail !== String(email).trim().toLowerCase()
          || (scheduledAuthorization && setupIntent.metadata?.appointmentDate !== date)
          || typeof setupIntent.customer !== 'string'
          || typeof setupIntent.payment_method !== 'string') {
        return res.status(409).json({
          error: 'Secure card setup does not match this booking request.',
          code: scheduledAuthorization ? 'FUTURE_BOOKING_CARD_SETUP_MISMATCH' : 'QUOTE_CARD_SETUP_MISMATCH',
        });
      }
      verifiedQuoteCustomerId = setupIntent.customer;
      verifiedQuotePaymentMethodId = setupIntent.payment_method;
      verifiedSetupIntent = setupIntent;
    } catch (setupErr) {
      console.error('Booking SetupIntent verification failed:', setupErr);
      return res.status(502).json({ error: 'Could not verify secure card setup. Please retry the booking.' });
    }
  }

  const previewApplied = promoPreviewApplied === true;
  const previewTotal = Number.isFinite(Number(promoPreviewTotalCents)) ? Math.round(Number(promoPreviewTotalCents)) : null;
  if (String(promoCode || '').trim()) {
    const promoStateChanged = previewApplied !== !!promo.applied
      || (previewTotal != null && previewTotal !== amount);
    if (promoStateChanged) {
      return res.status(409).json({
        error: 'This offer changed while you were booking. Review the updated total and confirm again.',
        code: 'PROMO_CHANGED',
        promo: {
          enteredCode: promo.enteredCode,
          applied: promo.applied,
          appliedCode: promo.appliedCode,
          discountCents: promoDiscountCents,
          reason: promo.reason,
        },
        pricing: {
          totalCents: amount,
          taxCents,
          serviceCallFeeCents,
          bundleDiscountCents: discountCents,
          promoDiscountCents,
        },
      });
    }
  }

  if (amount > 0 && !pricingWithPromo.callZone) {
    return res.status(400).json({
      error: 'This ZIP is outside the active online booking area. Please submit a service request or email service@assembleatease.com.',
      code: 'OUTSIDE_ACTIVE_BOOKING_AREA',
      callZone: pricingWithPromo.callZone,
    });
  }

  if (amount > 0 && !quoteRequested && pricingWithPromo.isAddonOnly) {
    return res.status(400).json({
      error: 'Add-ons can only be booked with a base service item. Please add a main service item or request a custom quote.',
      code: 'ADDON_ONLY_NOT_ALLOWED',
      callZone: pricingWithPromo.callZone,
    });
  }

  // ── Saved-card retry guard: the scheduled card path ───────────────────────
  // The guard above runs only when the card is held now. A card for a date past
  // the card window is saved instead, so a customer whose Klarna payment did
  // not finish and who then pays by card for the same visit used to get a
  // SECOND booking, while the first one waited on its open Klarna payment and
  // the checkout follow-up invited her to finish that one too. The same
  // unfinished booking (same rule, reuseUnpaidBooking's match) now becomes the
  // saved-card booking instead (api/booking/_saved-card-switch.js): its open
  // payment is cancelled under the booking's financial lock and it is confirmed
  // with this card. If that payment went through a moment ago, nothing is
  // changed and no second booking is made.
  let reusedScheduledBooking = null;
  if (scheduledAuthorization && verifiedSetupIntent) {
    let candidate = null;
    try {
      candidate = await findSavedCardRetryBooking(sb, {
        email, date, time, service, address, amount,
        hasPromo: !!promo.applied,
        hasAssembleCash: !!assemblecashToken,
        giftCardCode,
        name,
        phone,
        details,
        smsConsent: smsConsent === true,
        city: serviceLocation.city,
        zip: serviceLocation.zip,
        itemsByService: pricingWithPromo.normalizedItems,
      });
    } catch (reuseErr) {
      // Same rule as the guard above: a failed lookup never blocks a booking.
      console.error('Saved-card reuse check failed:', reuseErr?.message || reuseErr);
      candidate = null;
    }
    if (candidate) {
      const switched = await switchBookingToSavedCard({
        sb,
        stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
        booking: candidate,
        setupIntent: verifiedSetupIntent,
        confirmedBy: 'scheduled_card_setup',
        actorName: name,
        // Offered below with every other saved-card booking.
        dispatch: false,
      });
      if (switched.alreadyPaid) {
        // That payment went through while the switch held the booking's lock,
        // and the Stripe webhook leaves a locked booking alone (Stripe does not
        // send that event again). The page confirms it through
        // /api/booking-confirmed with this id and token, exactly as after a
        // return from the payment page; nothing is paid twice.
        return res.status(409).json(alreadyAuthorizedRetryBody(candidate, {
          email,
          message: 'Your payment for this booking is already in place. We are confirming your booking and will email you shortly.',
        }));
      }
      if (!switched.ok) {
        return res.status(switched.status === 503 ? 503 : 409).json({
          error: 'We could not finish your booking just now. Wait a moment and submit again.',
          code: switched.code || 'SAVED_CARD_SWITCH_FAILED',
        });
      }
      reusedScheduledBooking = candidate;
      ref = candidate.ref;
      await logActivity(sb, {
        bookingId: candidate.id,
        eventType: 'payment_retry_reused_booking',
        actorType: 'customer',
        actorName: name,
        description: 'Customer finished by card for a date past the card hold window; the unfinished booking now uses the saved card instead of a second booking being created.',
        metadata: { cancelledPaymentIntentId: candidate.stripe_payment_intent_id || null, setupIntentId: verifiedSetupIntent.id || null },
      }).catch(() => {});
    }
  }

  // No hard minimum BLOCK. The per-ZIP service-call fee already covers travel and
  // overhead on small jobs, so we take the booking instead of turning the customer
  // away over a few dollars. (minBookingCents kept as informational context only.)
  const minBookingCents = getMinimumPretaxBookingCents(pricingWithPromo.callZone);

  // ── AssembleCash redemption (server-authoritative; never trust a client amount) ──
  // Applied AFTER promo, like a discount on the pre-tax service base. Capped at $20,
  // bounded by the live balance, and never pushes the base below the margin floor.
  // Requires a valid redemption token (proves the customer verified this email).
  // We atomically reserve the credit before saving the booking / creating Stripe
  // state so two overlapping checkouts cannot spend the same reward balance.
  let assemblecashRedeemedCents = 0;
  if (assemblecashToken && pricedBooking && verifyRedemptionToken(assemblecashToken, email)) {
    try {
      const acBalance = await getAvailableBalanceCents(sb, email);
      const requestedRedeem = maxRedeemableCents({
        balanceCents: acBalance,
        pretaxBaseCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
        marginFloorCents: minBookingCents || 0,
      });
      if (requestedRedeem > 0) {
        const reservedRedeem = await reserveRedemption(sb, {
          customerEmail: email,
          requestedAmountCents: requestedRedeem,
          bookingRef: ref,
        });
        if (reservedRedeem !== requestedRedeem) {
          const refreshedBalance = await getAvailableBalanceCents(sb, email);
          const refreshedRedeem = maxRedeemableCents({
            balanceCents: refreshedBalance,
            pretaxBaseCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
            marginFloorCents: minBookingCents || 0,
          });
          const refreshed = totalsAfterAssembleCash({
            promoAdjustedItemSubtotalCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
            serviceCallFeeCents,
            sameDayFeeCents: appliedSameDayFeeCents,
            redeemCents: refreshedRedeem,
          });
          const refreshedTax = refreshed.taxCents;
          const refreshedTotal = refreshed.totalCents;
          return res.status(409).json({
            error: 'Your AssembleCash balance changed while this booking was being prepared. We refreshed the total.',
            code: 'ASSEMBLECASH_CHANGED',
            promo: {
              applied: promo.applied,
              appliedCode: promo.appliedCode || '',
              label: promo.label || 'Promo',
              discountCents: promoDiscountCents,
              reason: 'assemblecash_changed',
              enteredCode: promoCode || '',
            },
            assemblecash: {
              requestedCents: requestedRedeem,
              appliedCents: refreshedRedeem,
              remainingBalanceCents: refreshedBalance,
            },
            pricing: {
              itemSubtotalCents: pricingWithPromo.itemSubtotalCents,
              bundleDiscountCents: pricingWithPromo.discountCents,
              promoDiscountCents,
              serviceCallFeeCents,
              taxCents: refreshedTax,
              totalCents: refreshedTotal,
            },
          });
        }
        ({ taxableSubtotalCents, taxCents, totalCents: amount } = totalsAfterAssembleCash({
          promoAdjustedItemSubtotalCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
          serviceCallFeeCents,
          sameDayFeeCents: appliedSameDayFeeCents,
          redeemCents: reservedRedeem,
        }));
        assemblecashRedeemedCents = reservedRedeem;
      }
    } catch (e) {
      if (e?.code === 'AC_REDEMPTION_RPC_MISSING') {
        return res.status(503).json({
          error: 'AssembleCash is temporarily unavailable while rewards are being updated. Please book without it or finish the rewards migration first.',
          code: 'ASSEMBLECASH_UNAVAILABLE',
        });
      }
      console.warn('AssembleCash redemption skipped:', e && (e.message || e));
    }
  }

  // -- Gift card (migration 127) --
  // Money the customer already paid, so it comes off the total AFTER tax:
  // tax_amount stays the tax on the full price and the Easer's pay is figured
  // on the full price (computeBookingSplitFromSnapshot adds it back). The card
  // keeps a hold big enough for the largest cancellation fee, so cancel,
  // capture and refund work exactly as on a card-only booking.
  let giftCardAppliedCents = 0;
  let giftCardApplied = null;
  const enteredGiftCardCode = String(giftCardCode || '').trim();
  const releaseHeldCredits = async (reason) => {
    if (assemblecashRedeemedCents > 0) await releasePendingRedemption(sb, { bookingRef: ref, customerEmail: email, reason });
  };
  if (reusedScheduledBooking) {
    // The reused booking already holds its gift card (if any); the card is
    // saved for what is left, exactly as stored on that booking.
    amount = Number(reusedScheduledBooking.total_price);
    giftCardAppliedCents = Number(reusedScheduledBooking.gift_card_applied_cents || 0);
    if (giftCardAppliedCents > 0) {
      giftCardApplied = {
        giftCardId: reusedScheduledBooking.gift_card_id,
        last4: reusedScheduledBooking.gift_card_last4 || '',
        priority: reusedScheduledBooking.gift_card_priority === true,
      };
    }
  } else if (enteredGiftCardCode) {
    if (!GIFT_CARD_REDEMPTION_READY) {
      await releaseHeldCredits('reverse:gift_card_not_ready');
      return res.status(409).json({ error: 'Gift cards cannot be used yet. Remove the code to continue.', code: 'GIFT_CARD_NOT_AVAILABLE' });
    }
    if (!pricedBooking) {
      await releaseHeldCredits('reverse:gift_card_on_quote');
      return res.status(409).json({ error: 'A gift card can be used on a priced booking. Remove the code to send your quote request.', code: 'GIFT_CARD_QUOTE' });
    }
    try {
      const giftResult = await applyGiftCardToBooking(sb, {
        code: enteredGiftCardCode,
        bookingRef: ref,
        totalCents: amount,
        serviceSubtotalCents: amount - taxCents - serviceCallFeeCents,
        maxCancellationFeePct: Math.max(CANCELLATION_POLICY.lateFeePct, CANCELLATION_POLICY.imminentFeePct),
      });
      if (!giftResult.ok) {
        await releaseHeldCredits('reverse:gift_card_rejected');
        return res.status(giftResult.status).json({ error: giftResult.error, code: giftResult.code });
      }
      if (giftResult.appliedCents > 0) {
        giftCardAppliedCents = giftResult.appliedCents;
        giftCardApplied = giftResult;
        amount -= giftCardAppliedCents;
      }
    } catch (giftError) {
      console.error('Gift card redemption failed:', giftError?.message || giftError);
      await releaseGiftCardReservation(sb, ref, 'reverse:gift_card_error');
      await releaseHeldCredits('reverse:gift_card_error');
      return res.status(503).json({ error: 'Gift cards are unavailable right now. Remove the code to book, or try again in a moment.', code: 'GIFT_CARD_UNAVAILABLE' });
    }
  }
  const releaseGiftCard = async (reason) => {
    if (giftCardAppliedCents > 0) await releaseGiftCardReservation(sb, ref, reason);
  };

  const isDeposit = false;
  const depositAmountCents = null;
  const requiresOwnerAssignment = !isAutomaticDispatchZip(zip, await loadAutomaticDispatchMarkets(sb));

  const bookingInsertPayload = {
    ref,
    service,
    customer_name: name,
    customer_phone: phone,
    customer_email: email,
    address,
    service_city: serviceLocation.city,
    service_state: serviceLocation.state,
    service_zip: serviceLocation.zip,
    date,
    time,
    details,
    status: scheduledAuthorization ? 'confirmed' : 'pending',
    payment_status: scheduledAuthorization ? 'card_saved' : (shouldAuthorizeNow ? 'pending' : 'not_required'),
    payment_method_type: quoteRequested || scheduledAuthorization
      ? BOOKING_PAYMENT_METHOD.CARD
      : (shouldAuthorizeNow ? requestedPaymentMethod : null),
    total_price: amount,
    tax_amount: taxCents,
    service_call_fee: serviceCallFeeCents,
    same_day_fee_cents: appliedSameDayFeeCents,
    same_day_easer_bonus_cents: sameDayEaserBonusCents,
    call_zone: pricingWithPromo.callZone,
    // A saved card is staffed now; work and capture wait for the hold.
    dispatch_paused: false,
    needs_manual_dispatch: requiresOwnerAssignment,
    ...(scheduledAuthorization ? {
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'scheduled_card_setup',
      stripe_customer_id: verifiedQuoteCustomerId,
      stripe_payment_method_id: verifiedQuotePaymentMethodId,
    } : {}),
    is_deposit: isDeposit,
    deposit_amount: depositAmountCents,
    promo_code: promo.applied ? promo.appliedCode : null,
    promo_discount_cents: promoDiscountCents,
    review_reward_discount_cents: promo.reviewRewardId ? promoDiscountCents : 0,
    assemblecash_redeemed_cents: assemblecashRedeemedCents,
    bundle_slug: (typeof bundleSlug === 'string' && bundleSlug) ? bundleSlug.slice(0, 64) : null,
    // A partner account's booking (api/_promotions.js): tagged with the account
    // and offered to its preferred Easers first. Only written for an account
    // code, which only resolves once migration 129 is in place.
    ...(promo.applied && promo.commercialAccountId ? {
      commercial_partner_id: promo.commercialAccountId,
      preferred_easer_ids: promo.preferredEaserIds?.length ? promo.preferredEaserIds : null,
    } : {}),
    // Only written when a gift card paid part of this booking, so a booking
    // without one never depends on migration 127.
    ...(giftCardAppliedCents > 0 ? {
      gift_card_applied_cents: giftCardAppliedCents,
      gift_card_id: giftCardApplied.giftCardId,
      gift_card_last4: giftCardApplied.last4,
      gift_card_priority: giftCardApplied.priority === true,
    } : {}),
    booking_attribution: cleanAcquisitionAttribution(attribution),
    ...(smsConsent === true ? {
      sms_consent_at: new Date().toISOString(),
      sms_consent_source: 'customer_booking_checkout',
    } : {}),
    ...buildCustomerConsentRecord(req, consentMethod, legalConsent),
  };

  let activeBookingInsertPayload = bookingInsertPayload;
  // A reused unfinished booking is already saved (and now confirmed with the
  // saved card), so nothing is inserted for it.
  let { data: savedBooking, error: insertErr } = reusedScheduledBooking
    ? { data: { id: reusedScheduledBooking.id }, error: null }
    : await sb.from('bookings').insert(activeBookingInsertPayload).select('id').single();

  if (insertErr && isMissingColumnError(insertErr) && /service_(?:city|state|zip)/i.test(String(insertErr.message || ''))) {
    const { service_city, service_state, service_zip, ...withoutLocationColumns } = activeBookingInsertPayload;
    activeBookingInsertPayload = withoutLocationColumns;
    ({ data: savedBooking, error: insertErr } = await sb.from('bookings').insert(activeBookingInsertPayload).select('id').single());
  }

  if (insertErr && isMissingColumnError(insertErr) && /gift_card_/i.test(String(insertErr.message || ''))) {
    await releaseGiftCard('reverse:gift_card_schema_missing');
    await releaseHeldCredits('reverse:gift_card_schema_missing');
    return res.status(503).json({ error: 'Gift cards are being set up. Remove the code to book now, or try again later.', code: 'GIFT_CARD_UNAVAILABLE' });
  }

  if (insertErr && isMissingColumnError(insertErr) && /promo_|review_reward_discount_cents/i.test(String(insertErr.message || '')) && promo.reviewRewardId) {
    return res.status(503).json({ error: 'Checkout is being updated for this thank-you offer. Please try again later or remove the code.' });
  }

  if (insertErr && isMissingColumnError(insertErr) && /promo_|assemblecash|bundle_slug/i.test(String(insertErr.message || ''))) {
    const { promo_code, promo_discount_cents, assemblecash_redeemed_cents, bundle_slug, ...legacyBookingInsertPayload } = activeBookingInsertPayload;
    activeBookingInsertPayload = legacyBookingInsertPayload;
    ({ data: savedBooking, error: insertErr } = await sb.from('bookings').insert(activeBookingInsertPayload).select('id').single());
  }

  if (insertErr && isMissingColumnError(insertErr) && /same_day_/i.test(String(insertErr.message || ''))) {
    const { same_day_fee_cents, same_day_easer_bonus_cents, ...withoutSameDay } = activeBookingInsertPayload;
    activeBookingInsertPayload = withoutSameDay;
    ({ data: savedBooking, error: insertErr } = await sb.from('bookings').insert(activeBookingInsertPayload).select('id').single());
  }

  if (insertErr && isMissingColumnError(insertErr) && /booking_attribution/i.test(String(insertErr.message || ''))) {
    const { booking_attribution, ...withoutAttribution } = activeBookingInsertPayload;
    activeBookingInsertPayload = withoutAttribution;
    ({ data: savedBooking, error: insertErr } = await sb.from('bookings').insert(activeBookingInsertPayload).select('id').single());
  }

  if (insertErr && isMissingColumnError(insertErr) && /customer_terms_|customer_privacy_notice_/i.test(String(insertErr.message || ''))) {
    await releaseGiftCard('reverse:legal_consent_schema_missing');
    if (assemblecashRedeemedCents > 0) {
      await releasePendingRedemption(sb, { bookingRef: ref, customerEmail: email, reason: 'reverse:legal_consent_schema_missing' });
    }
    return res.status(503).json({
      error: 'Booking consent records are being updated. No booking was created; please try again shortly.',
      code: 'LEGAL_CONSENT_MIGRATION_REQUIRED',
    });
  }

  if (insertErr) {
    await releaseGiftCard('reverse:booking_insert_failed');
    if (assemblecashRedeemedCents > 0) {
      await releasePendingRedemption(sb, { bookingRef: ref, customerEmail: email, reason: 'reverse:booking_insert_failed' });
    }
    console.error('Booking insert error:', insertErr);
    return res.status(500).json({ error: 'Failed to save booking. Please try again.' });
  }

  const bookingId = savedBooking.id;
  let reviewRewardReserved = false;
  if (promo.reviewRewardId) {
    try {
      reviewRewardReserved = await reserveReviewReward(sb, { code: promo.appliedCode, email, bookingId });
    } catch (rewardError) {
      console.error('Review reward reservation failed:', rewardError?.code, rewardError?.message);
      await sb.from('bookings').delete().eq('id', bookingId);
      await releaseGiftCard('reverse:review_reward_failed');
      return res.status(503).json({ error: 'This thank-you offer is temporarily unavailable. Please try again or continue without the code.' });
    }
    if (!reviewRewardReserved) {
      await sb.from('bookings').delete().eq('id', bookingId);
      await releaseGiftCard('reverse:review_reward_unavailable');
      return res.status(409).json({ error: 'This offer has expired or was already used. Remove the code and review your total.' });
    }
  }
  await logActivity(sb, {
    bookingId,
    eventType: 'customer_terms_accepted',
    actorType: 'customer',
    actorName: name,
    description: `Customer accepted Terms ${termsVersion} and acknowledged Privacy Notice ${privacyNoticeVersion} at checkout.`,
    metadata: {
      termsVersion,
      privacyNoticeVersion,
      acceptanceMethod: consentMethod,
    },
  }).catch(error => console.warn('Customer consent activity log skipped:', error?.message || error));
  const guestMutationToken = deriveGuestMutationToken({ bookingId, ref, email });
  const { error: guestTokenErr } = await sb.from('bookings').update({
    guest_mutation_token_hash: guestMutationTokenHash({ id: bookingId, ref, customer_email: email }),
  }).eq('id', bookingId);
  if (guestTokenErr && reusedScheduledBooking) {
    // The reused booking is already confirmed with the saved card and keeps the
    // link it was created with (the token is derived from its id, ref and
    // email). It is never deleted here.
    console.error('Reused booking guest-token refresh failed:', guestTokenErr);
  } else if (guestTokenErr) {
    if (reviewRewardReserved) await releaseReviewReward(sb, bookingId).catch(() => {});
    if (assemblecashRedeemedCents > 0) {
      await releasePendingRedemption(sb, { bookingId, bookingRef: ref, customerEmail: email, reason: 'reverse:guest_token_setup_failed' });
    }
    await sb.from('bookings').delete().eq('id', bookingId);
    await releaseGiftCard('reverse:guest_token_setup_failed');
    console.error('Booking guest-token setup failed:', guestTokenErr);
    return res.status(503).json({
      error: 'Secure booking access is temporarily unavailable. Please try again shortly.',
      code: 'BOOKING_SECURITY_UNAVAILABLE',
    });
  }
  if (assemblecashRedeemedCents > 0) {
    await attachRedemptionToBooking(sb, { bookingId, bookingRef: ref, customerEmail: email });
  }

  if (promo.applied && promoDiscountCents > 0) {
    logActivity(sb, {
      bookingId,
      eventType: 'booking_created',
      actorType: 'customer',
      actorName: name,
      description: `Promo applied — ${promo.appliedCode} (-$${(promoDiscountCents / 100).toFixed(2)}).`,
      metadata: {
        promoCode: promo.appliedCode,
        promoDiscountCents,
      },
    });
  }

  // A reused booking already has its items.
  const bookingItemRows = reusedScheduledBooking ? [] : buildBookingItemRows({ bookingId, itemsByService: pricingWithPromo.normalizedItems });
  if (bookingItemRows.length) {
    const { error: itemInsertErr } = await sb.from('booking_items').insert(bookingItemRows);
    if (itemInsertErr) {
      console.warn('Booking items insert skipped:', itemInsertErr.message || itemInsertErr);
    }
  }

  if (quoteRequested) await markQuoteLeadConverted(sb, email);

  // Quote booking with saved card: store the customer + payment method from SetupIntent
  if (quoteRequested && verifiedQuotePaymentMethodId && verifiedQuoteCustomerId) {
    const { error: quoteCardLinkErr } = await sb.from('bookings').update({
      stripe_customer_id: verifiedQuoteCustomerId,
      stripe_payment_method_id: verifiedQuotePaymentMethodId,
      payment_status: 'card_saved',
    }).eq('id', bookingId);
    if (quoteCardLinkErr) {
      if (reviewRewardReserved) await releaseReviewReward(sb, bookingId).catch(() => {});
      await sb.from('bookings').delete().eq('id', bookingId);
      return res.status(500).json({ error: 'Could not save secure quote payment setup. Please try again.' });
    }
  }

  // ── Stripe: create customer + PaymentIntent (skip if no price) ──
  let clientSecret = null;
  let paymentIntentCreationAttempted = false;

  if (shouldAuthorizeNow && process.env.STRIPE_SECRET_KEY) {
    try {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

      // Find or create Stripe customer
      const existing = await stripe.customers.list({ email, limit: 1 });
      const customer = existing.data[0] || await stripe.customers.create({
        email,
        name,
        metadata: { bookingRef: ref },
      });

      // Authorize now and capture manually after job completion. Klarna is a
      // one-time redirect flow; card retains off-session reuse for recovery.
      paymentIntentCreationAttempted = true;
      const pi = await stripe.paymentIntents.create(buildBookingPaymentIntentParams({
        amount,
        customerId: customer.id,
        paymentMethodType: requestedPaymentMethod,
        email,
        name,
        phone,
        address,
        city: bookingCity,
        zip: String(zip).trim(),
        service,
        ref,
        bookingId,
        bundleSlug,
        promoCode: promo.applied ? promo.appliedCode : '',
        promoDiscountCents,
        assemblecashRedeemedCents,
      }), { idempotencyKey: `booking-create-${bookingId}-${amount}-${requestedPaymentMethod}` });

      // Save Stripe IDs to booking record
      const { data: stripeLinkRows, error: stripeLinkErr } = await sb.from('bookings').update({
        stripe_customer_id: customer.id,
        stripe_payment_intent_id: pi.id,
      })
        .eq('id', bookingId)
        .eq('status', 'pending')
        .eq('payment_status', 'pending')
        .is('stripe_payment_intent_id', null)
        .select('id');

      if (stripeLinkErr || !stripeLinkRows?.length) {
        let cancellationConfirmed = false;
        try {
          const cancelledIntent = await stripe.paymentIntents.cancel(pi.id);
          cancellationConfirmed = cancelledIntent?.status === 'canceled';
        } catch (cancelErr) {
          console.error('Failed to cancel unlinked PaymentIntent:', cancelErr);
        }

        if (!cancellationConfirmed) {
          // Preserve a durable booking record whenever Stripe cancellation is
          // unknown. A best-effort second link makes the existing intent
          // recoverable from the owner dashboard; the row is never deleted in
          // this state even if the database is temporarily unavailable.
          const { data: recoveryRows, error: recoveryLinkError } = await sb.from('bookings').update({
            stripe_customer_id: customer.id,
            stripe_payment_intent_id: pi.id,
            payment_status: 'failed',
          })
            .eq('id', bookingId)
            .eq('status', 'pending')
            .in('payment_status', ['pending', 'failed'])
            .is('stripe_payment_intent_id', null)
            .select('id');
          if (recoveryLinkError || !recoveryRows?.length) {
            console.error('Uncancelled PaymentIntent could not be linked for recovery:', recoveryLinkError || pi.id);
          }
          const reconciliationError = new Error(`Stripe payment link requires reconciliation for ${pi.id}`);
          reconciliationError.preserveBooking = true;
          reconciliationError.paymentIntentId = pi.id;
          throw reconciliationError;
        }

        const safeLinkError = new Error(`Failed to persist Stripe payment link: ${stripeLinkErr?.message || 'booking state changed'}`);
        safeLinkError.safeToDeleteBooking = true;
        throw safeLinkError;
      }

      clientSecret = pi.client_secret;
    } catch (stripeErr) {
      console.error('Stripe setup error:', stripeErr);
      const preserveForReconciliation = stripeErr?.preserveBooking
        || (paymentIntentCreationAttempted && stripeErr?.safeToDeleteBooking !== true);
      if (preserveForReconciliation) {
        await logActivity(sb, {
          bookingId,
          eventType: 'payment_reconciliation_required',
          actorType: 'system',
          actorName: 'booking-create',
          description: 'Stripe payment setup could not be safely cancelled or linked. The booking was preserved for owner reconciliation.',
          metadata: { paymentIntentId: stripeErr.paymentIntentId || null },
        }).catch(activityError => console.error('Payment reconciliation activity log failed:', activityError?.message || activityError));
        return res.status(503).json({
          error: `Payment setup needs review. Do not submit another booking. Contact (979) 232-5139 with reference ${ref}.`,
          code: 'PAYMENT_RECONCILIATION_REQUIRED',
          bookingRef: ref,
        });
      }

      if (assemblecashRedeemedCents > 0) {
        await releasePendingRedemption(sb, { bookingId, bookingRef: ref, customerEmail: email, reason: 'reverse:stripe_setup_failed' });
      }
      await releaseGiftCard('reverse:stripe_setup_failed');
      if (reviewRewardReserved) await releaseReviewReward(sb, bookingId).catch(() => {});
      // Deletion is safe only when no PaymentIntent exists or Stripe confirmed
      // cancellation of the unlinked intent.
      // A query builder is a thenable, not a Promise: .catch() on it throws
      // TypeError and the customer gets a bare 500 instead of the message below.
      try {
        await sb.from('bookings').delete().eq('id', bookingId);
      } catch (delErr) {
        console.error('Failed to clean up booking after Stripe setup error:', delErr);
      }
      return res.status(502).json({
        error: 'Payment setup failed. Please try again in a moment. Your card was not charged.',
        code: 'STRIPE_SETUP_FAILED',
      });
    }
  }

  const sService = esc(quoteRequested && service === 'Other' ? 'Custom Quote' : service);
  const sName = esc(name);
  const sPhone = esc(formatUsPhone(phone));
  const sEmail = esc(email);
  const sAddress = esc(formatAddress(address));
  const sDate = esc(formatAppointmentDate(date));
  const sTime = esc(time);
  const sDetails = esc(details);
  const guestTrackUrl = `${SITE}/track?ref=${encodeURIComponent(ref)}&email=${encodeURIComponent(email)}&token=${encodeURIComponent(guestMutationToken)}`;

  const ownerHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <!-- Header -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:3px solid #00BFFF"><tr><td style="padding:20px 24px">
    <table cellpadding="0" cellspacing="0"><tr>
      <td><img src="${LOGO}" alt="AssembleAtEase" width="36" height="36" style="border-radius:50%;display:block"/></td>
      <td style="padding-left:12px;font-size:16px;font-weight:700;color:#1a1a1a">AssembleAtEase</td>
    </tr></table>
  </td><td style="padding:20px 24px;text-align:right;font-size:12px;color:#71717a">Internal Notification</td></tr></table>

  <!-- Body -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">New Booking Request</p>
    <p style="margin:0 0 20px;font-size:22px;font-weight:700;color:#1a1a1a">Ref: ${ref}</p>

    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:16px 18px">
      <p style="margin:0 0 2px;font-size:11px;font-weight:600;text-transform:uppercase;color:#71717a;letter-spacing:0.5px">Services</p>
      <p style="margin:0;font-size:15px;font-weight:700;color:#1a1a1a;line-height:1.5">${sService}</p>
    </td></tr></table>

    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a;width:110px;vertical-align:top">Customer</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${sName}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Phone</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0"><a href="tel:${sPhone}" style="color:#00BFFF;text-decoration:none;font-weight:600">${sPhone}</a></td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Email</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0"><a href="mailto:${sEmail}" style="color:#00BFFF;text-decoration:none">${sEmail}</a></td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Address</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${sAddress}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Date</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${sDate}</td></tr>
      <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Time</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${sTime}</td></tr>
      <tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Details</td><td style="padding:10px 0;line-height:1.6">${sDetails || 'None provided'}</td></tr>
      ${amount > 0 ? `<tr><td style="padding:10px 0;border-top:1px solid #f0f0f0;color:#71717a;vertical-align:top">Subtotal</td><td style="padding:10px 0;border-top:1px solid #f0f0f0;font-weight:600">$${(subtotalCents/100).toFixed(2)}</td></tr>
      ${discountCents > 0 ? `<tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Bundle Discount</td><td style="padding:10px 0;font-weight:600;color:#0d9488">-$${(discountCents/100).toFixed(2)}</td></tr>` : ''}
      ${promoDiscountCents > 0 ? `<tr><td style="padding:10px 0;color:#71717a;vertical-align:top">${esc(promo.label)}</td><td style="padding:10px 0;font-weight:600;color:#0369a1">-$${(promoDiscountCents/100).toFixed(2)}</td></tr>` : ''}
      ${assemblecashRedeemedCents > 0 ? `<tr><td style="padding:10px 0;color:#71717a;vertical-align:top">AssembleCash applied</td><td style="padding:10px 0;font-weight:600;color:#0369a1">-$${(assemblecashRedeemedCents/100).toFixed(2)}</td></tr>` : ''}
      ${giftCardAppliedCents > 0 ? `<tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Gift card ${esc(giftCardApplied.last4)}</td><td style="padding:10px 0;font-weight:600;color:#0369a1">-${formatGiftCardCents(giftCardAppliedCents)} (after tax)${giftCardApplied.priority ? ' &middot; Priority' : ''}</td></tr>` : ''}
      ${serviceCallFeeCents > 0 ? `<tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Service Call</td><td style="padding:10px 0;font-weight:600">$${(serviceCallFeeCents/100).toFixed(2)}</td></tr>` : ''}
      <tr><td style="padding:10px 0;color:#71717a;vertical-align:top">Tax</td><td style="padding:10px 0;font-weight:600">$${(taxCents/100).toFixed(2)}</td></tr>
      <tr><td style="padding:10px 0;border-top:1px solid #f0f0f0;color:#71717a;vertical-align:top">${quoteRequested ? 'Preliminary estimate (not the quote)' : 'Est. Total'}</td><td style="padding:10px 0;border-top:1px solid #f0f0f0;font-weight:700;color:#065f46">$${(amount/100).toFixed(2)}</td></tr>` : ''}
      ${clientSecret ? '<tr><td style="padding:10px 0;border-top:1px solid #f0f0f0;color:#71717a">Payment</td><td style="padding:10px 0;border-top:1px solid #f0f0f0"><span style="display:inline-block;background:#fef3c7;color:#92400e;font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px">CARD PENDING AUTHORIZATION</span></td></tr>' : ''}
      ${scheduledAuthorization ? '<tr><td style="padding:10px 0;border-top:1px solid #f0f0f0;color:#71717a">Payment</td><td style="padding:10px 0;border-top:1px solid #f0f0f0"><span style="display:inline-block;background:#e0f2fe;color:#075985;font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px">CARD SAVED — AUTHORIZATION SCHEDULED</span></td></tr>' : ''}
    </table>

    <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px"><tr><td style="padding:14px 18px">
      <p style="margin:0 0 4px;font-size:13px;font-weight:700;color:#1e40af">Action Required</p>
    <p style="margin:0;font-size:13px;color:#1e40af;line-height:1.6">${quoteRequested ? `Review the project notes, prepare a final quote, and contact <strong>${sName}</strong> before scheduling or authorizing any amount.` : (scheduledAuthorization ? `The customer card is saved. Offers go to Easers now; the card is authorized ${SCHEDULED_AUTHORIZATION_LEAD_DAYS} days before the visit.` : `Contact <strong>${sName}</strong> at <a href="tel:${sPhone}" style="color:#1e40af">${sPhone}</a> or <a href="mailto:${sEmail}" style="color:#1e40af">${sEmail}</a> to confirm this appointment.`)}</p>
    </td></tr></table>
  </td></tr></table>

  <!-- Footer -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:16px 24px;text-align:center;font-size:11px;color:#a1a1aa;line-height:1.6">
    AssembleAtEase &bull; Serving customers across Texas &bull; <a href="mailto:service@assembleatease.com" style="color:#71717a">service@assembleatease.com</a><br/>Reviewed pros &bull; Clear pricing
  </td></tr></table>
</div></body></html>`;

  const customerHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <!-- Header -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:1px solid #e4e4e7"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="44" height="44" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 0;font-size:17px;font-weight:700;color:#1a1a1a">AssembleAtEase</p>
  </td></tr></table>

  <!-- Body -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:32px 24px 24px">
    <p style="margin:0 0 6px;font-size:24px;font-weight:700;color:#1a1a1a">${quoteRequested ? `We received your quote request,&nbsp;${sName}.` : `We received your booking,&nbsp;${sName}.`}</p>
    <p style="margin:0 0 24px;font-size:15px;color:#52525b;line-height:1.7">${quoteRequested ? `We will review your project notes and follow up with the next step before anything is scheduled.` : (scheduledAuthorization ? `Your appointment is reserved. Nothing has been charged. You pay after the job is done.` : `Thank you for choosing AssembleAtEase. A member of our team will follow up to confirm your appointment details.`)}</p>

    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:24px"><tr><td style="padding:18px 20px">
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a;padding-bottom:6px">Booking Reference</td><td style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a;padding-bottom:6px;text-align:right">Status</td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:#1a1a1a">${ref}</td><td style="text-align:right"><span style="display:inline-block;background:#fef3c7;color:#92400e;font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px">${quoteRequested ? 'QUOTE REQUEST' : (scheduledAuthorization ? 'SCHEDULED' : 'PENDING CONFIRMATION')}</span></td></tr>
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
      ${quoteRequested ? `
      <tr><td style="width:28px;vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">1</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">We review the scope</strong> — A real person checks your notes before confirming availability.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">2</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">We send the final price</strong> — No appointment is confirmed until the quote is approved.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">3</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">Then we schedule</strong> — ${verifiedQuotePaymentMethodId ? 'Nothing has been charged.' : 'You approve the price and add a card then. Nothing is charged until the work is done.'}</td></tr>
      ` : `
      <tr><td style="width:28px;vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">1</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">Email confirmation</strong> — We'll follow up to confirm date, time, and scope.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">2</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">Your technician arrives</strong> — On the scheduled date, a reviewed local pro arrives with the tools needed for the job.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#00BFFF;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">3</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">${scheduledAuthorization ? 'Card saved for later' : (clientSecret ? 'Card safely on file' : 'Payment reviewed after confirmation')}</strong> &mdash; ${scheduledAuthorization ? `We will set up your card ${SCHEDULED_AUTHORIZATION_LEAD_DAYS} days before the appointment. If your bank needs anything else, we will send a secure link.` : (clientSecret ? 'Your card is safely on file — you are only charged after the job is complete.' : 'If payment is needed, we will send secure payment steps before the work is scheduled.')}</td></tr>
      `}
    </table>

    ${quoteRequested ? `<table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:13px;color:#3f3f46;line-height:1.6">
      <strong>Need to change something?</strong> Reply to this email.
    </td></tr></table>` : `<table width="100%" cellpadding="0" cellspacing="0" style="background:#fef3c7;border:1px solid #fde68a;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:13px;color:#92400e;line-height:1.6">
      <strong>Need to change plans?</strong> Reply to this email. Cancel at least ${CANCELLATION_POLICY.freeWindowHours} hours before your appointment for a full release of any hold. Inside ${CANCELLATION_POLICY.freeWindowHours} hours, a late-cancel fee may apply once a pro has accepted your job.
    </td></tr></table>`}

    <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="text-align:center;padding:8px 0">
      <a href="${esc(guestTrackUrl)}" style="display:inline-block;background:#00BFFF;color:#ffffff;padding:12px 32px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600">Track or manage this request</a>
    </td></tr></table>
    ${EMAIL_SIGN_OFF_SLOT}
    ${appStoreBadgeEmailHtml('customer', 'Track your booking and message your pro in the app.')}
  </td></tr></table>

  <!-- Footer -->
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="28" height="28" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 4px;font-size:12px;font-weight:600;color:#71717a">AssembleAtEase</p>
    <p style="margin:0 0 8px;font-size:11px;color:#a1a1aa;line-height:1.5">Professional Assembly &amp; Handyman Services<br/>Serving customers across Texas &bull; Reviewed pros &bull; Clear pricing</p>
    <p style="margin:0;font-size:11px;color:#a1a1aa"><a href="${SITE}" style="color:#71717a;text-decoration:none">assembleatease.com</a> &bull; <a href="mailto:service@assembleatease.com" style="color:#71717a;text-decoration:none">service@assembleatease.com</a></p>
    <p style="margin:10px 0 0;font-size:10px;color:#d4d4d8">You received this email because a booking was submitted at assembleatease.com. If you did not make this request, please disregard this email.</p>
    <p style="margin:6px 0 0;font-size:9px;color:#d4d4d8">${APPLE_TRADEMARK_CREDIT}</p>
  </td></tr></table>
</div></body></html>`;

  try {
    // ── Owner notification email ──────────────────────────────
    // When payment is required (clientSecret present), the card hasn't been held yet.
    // Sending an owner email now would be premature — the customer might abandon the
    // card form or the auth might fail. Owner email is sent by /api/booking-confirmed
    // AFTER the frontend successfully calls stripe.confirmCardPayment().
    // When no payment is required (custom quote / free booking), send immediately.
    // Route through sendEmail so the owner alert is logged to notification_log and
    // its failures are visible — a raw fire-and-forget send previously let quote
    // requests vanish silently when the owner email never landed or hit spam.
    if (!clientSecret) {
      const ownerAlert = await sendEmail({
        to: TO,
        subject: (quoteRequested ? 'New Quote Request - ' : 'New Booking - ') + (quoteRequested && service === 'Other' ? 'Custom Quote' : service) + ' from ' + name,
        html: ownerHtml,
        replyTo: email,
        meta: { bookingId, notificationType: quoteRequested ? 'quote_request_owner' : 'new_booking_owner', recipientType: 'owner' },
      }).catch(e => ({ ok: false, error: e?.message || String(e) }));
      if (!ownerAlert?.ok) console.error('Owner quote/booking email failed:', ownerAlert?.error || ownerAlert?.reason || 'unknown');

      // Send customer email immediately too (no payment to wait for)
      await sendEmail({
        to: email,
        subject: quoteRequested ? 'Quote request received - ' + ref : 'Booking Confirmed - We received your request!',
        html: customerHtml,
        replyTo: TO,
        meta: { bookingId, notificationType: quoteRequested ? 'quote_request_customer' : 'booking_received_customer', recipientType: 'customer' },
      }).catch(e => console.error('Customer quote/booking email failed:', e?.message || e));
    }
    // When clientSecret is present: both owner and customer emails are sent by
    // /api/booking-confirmed after the card authorization succeeds.

    // A confirmed saved-card booking is offered now, not at the next cron run.
    // A failure here leaves it for auto-dispatch; the booking is already saved.
    if (scheduledAuthorization && !requiresOwnerAssignment) {
      await dispatchBooking(bookingId).catch(err => console.error('[booking] scheduled dispatch failed:', err?.message || err));
    }
    // Ad measurement for bookings that need no card hold now (quotes, scheduled
    // saved-card bookings). Card bookings report from /api/booking-confirmed.
    if (!clientSecret) {
      await reportBookingToMeta({
        booking: { id: bookingId, ref, customer_email: email, customer_phone: phone },
        milestone: quoteRequested ? 'quote_requested' : 'booking_confirmed',
        attribution: cleanAcquisitionAttribution(attribution),
        req,
      });
    }

    // HubSpot CRM — non-blocking. A reused booking already has its deal.
    if (process.env.HUBSPOT_ACCESS_TOKEN && !reusedScheduledBooking) {
      try {
        const contactId = await upsertContact({ email, name, phone, address, lifecycleStage: 'opportunity' });
        if (contactId) {
          await createDeal({ contactId, dealName: service + ' — ' + name, service, date, time, details });
        }
      } catch (err) { console.error('HubSpot booking error:', err); }
    }

    return res.status(200).json({
      success: true,
      ref,
      bookingId,
      guestMutationToken,
      clientSecret,
      paymentMethodType: shouldAuthorizeNow ? requestedPaymentMethod : BOOKING_PAYMENT_METHOD.CARD,
      scheduledAuthorization,
      isDeposit,
      depositAmountCents,
      ...(reusedScheduledBooking ? { reusedExistingBooking: true } : {}),
      conversionValueCents: conversionValueCentsFor({
        giftCardAppliedCents,
        assemblecashRedeemedCents,
        reviewRewardDiscountCents: promo.reviewRewardId ? promoDiscountCents : 0,
      }),
      analytics: bookingAnalyticsContext(serviceLocation),
      pricing: {
        itemSubtotalCents: subtotalCents,
        discountCents,
        discountPct: pricing.discountPct,
        serviceCallFeeCents,
        taxableSubtotalCents,
        taxCents,
        giftCardAppliedCents,
        giftCardLast4: giftCardApplied?.last4 || null,
        totalCents: amount,
        minimumPretaxCents: minBookingCents,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Failed' });
  }
}

function buildBookingItemRows({ bookingId, itemsByService }) {
  if (!bookingId || !itemsByService || typeof itemsByService !== 'object') return [];

  const rows = [];
  for (const [serviceCategoryRaw, rawItems] of Object.entries(itemsByService)) {
    const serviceCategory = cleanText(serviceCategoryRaw, 120) || 'Other';
    const items = Array.isArray(rawItems) ? rawItems : [];

    for (const item of items) {
      const itemName = cleanText(item?.name, 180);
      if (!itemName) continue;

      const qty = clampInt(item?.qty, 1, 99, 1);
      const isAddOn = item?.addon === true || item?.isAddOn === true;
      const unitPriceCents = item?.customQuote ? 0 : dollarsToCents(item?.price);
      const lineTotal = unitPriceCents * qty;
      const addOnRevenue = isAddOn ? lineTotal : 0;
      const baseServiceRevenue = isAddOn ? 0 : lineTotal;
      const serviceName = cleanText(item?.group, 120) || serviceCategory;

      rows.push({
        booking_id: bookingId,
        service_category: serviceCategory,
        service_name: serviceName,
        item_name: itemName,
        item_price: unitPriceCents,
        quantity: qty,
        is_add_on: isAddOn,
        add_on_name: isAddOn ? itemName : null,
        add_on_price: isAddOn ? unitPriceCents : 0,
        line_total: lineTotal,
        add_on_revenue: addOnRevenue,
        base_service_revenue: baseServiceRevenue,
      });
    }
  }

  return rows;
}

// Look for an unpaid booking this same customer just created for this same job,
// so a payment retry lands on it instead of minting a duplicate. The decision
// rules live in ./booking/_duplicate-booking-guard.js; this function is the I/O
// around them.
//
// Returns one of:
//   null                        — nothing safe to reuse; create a new booking
//   { booking, clientSecret }   — reuse this booking and confirm this intent
//   { conflict: true, booking } — the card already authorized; do not charge again
async function reuseUnpaidBooking(sb, {
  email, date, time, service, address, amount, hasPromo, hasAssembleCash,
  paymentMethodType, name, phone, city, zip, giftCardCode = '',
}) {
  const booking = await findReusableUnpaidBooking(sb, {
    email, date, time, service, address, amount, hasPromo, hasAssembleCash, giftCardCode,
  });
  if (!booking) return null;
  // What the customer's card is held for: the full price less the gift card.
  const chargeCents = Number(booking.total_price);

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const intent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);

  switch (classifyExistingIntent(intent, { amountCents: chargeCents, paymentMethodType })) {
    case 'already_authorized':
      return { conflict: true, booking };
    case 'reuse':
      return { booking, clientSecret: intent.client_secret, paymentIntentId: intent.id };
    case 'replace': {
      if (intent.status !== 'canceled') {
        const canceled = await stripe.paymentIntents.cancel(intent.id, {}, {
          idempotencyKey: `booking-payment-method-switch-cancel-${booking.id}-${intent.id}`,
        });
        if (canceled.status !== 'canceled') throw new Error('Prior payment attempt could not be canceled safely.');
      }
      const replacement = await stripe.paymentIntents.create(buildBookingPaymentIntentParams({
        amount: chargeCents,
        customerId: booking.stripe_customer_id,
        paymentMethodType,
        email,
        name,
        phone,
        address,
        city,
        zip,
        service,
        ref: booking.ref,
        bookingId: booking.id,
      }), {
        idempotencyKey: `booking-payment-method-switch-${booking.id}-${intent.id}-${paymentMethodType}`,
      });
      const { data: linked, error: linkError } = await sb.from('bookings').update({
        stripe_payment_intent_id: replacement.id,
        payment_method_type: paymentMethodType,
        payment_status: 'pending',
      })
        .eq('id', booking.id)
        .eq('stripe_payment_intent_id', intent.id)
        .in('payment_status', ['pending', 'failed'])
        .select('id');
      if (linkError || !linked?.length) {
        await stripe.paymentIntents.cancel(replacement.id, {}, {
          idempotencyKey: `booking-payment-method-switch-orphan-${booking.id}-${replacement.id}`,
        });
        throw new Error('Payment method changed while the replacement was being prepared.');
      }
      return { booking, clientSecret: replacement.client_secret, paymentIntentId: replacement.id };
    }
    default:
      return null;
  }
}

// The unfinished booking a card retry for a visit past the card window (the
// saved-card guard in the handler) takes over, or null for a new booking.
// Stricter than the card-now guard's match, because the takeover keeps the
// stored row and its items while the confirmation, texts and owner email are
// built from THIS request: the name, phone, notes, text consent, service city
// and ZIP and the item list must match as well (savedCardRetryMatchesBooking).
// Only a row the switch can lock: a row held by another payment operation, or
// flagged for reconciliation, would refuse every retry for the whole reuse
// window. Anything different, items that cannot be read, or no such row: null,
// and the request becomes a new booking, as before this guard existed.
export async function findSavedCardRetryBooking(sb, {
  email, date, time, service, address, amount, hasPromo, hasAssembleCash, giftCardCode = '',
  name, phone, details, smsConsent, city, zip, itemsByService,
}) {
  const candidate = await findReusableUnpaidBooking(sb, {
    email, date, time, service, address, amount, hasPromo, hasAssembleCash, giftCardCode,
    unlockedOnly: true,
  });
  if (!candidate) return null;
  const { data: candidateItems, error: candidateItemsErr } = await sb.from('booking_items')
    .select('service_category, item_name, quantity, item_price')
    .eq('booking_id', candidate.id);
  if (candidateItemsErr) return null;
  return savedCardRetryMatchesBooking(candidate, candidateItems, {
    name,
    phone,
    details,
    smsConsent: smsConsent === true,
    city,
    zip,
    itemRows: buildBookingItemRows({ bookingId: candidate.id, itemsByService }),
  }) ? candidate : null;
}

// The unfinished booking a retry may land on, by reuseUnpaidBooking's rule:
// same person, slot, service, address and server total, nothing assigned, no
// promo or AssembleCash, created inside UNPAID_BOOKING_REUSE_WINDOW_MS. Shared
// by the card-now guard and the saved-card guard so the two cannot disagree.
async function findReusableUnpaidBooking(sb, {
  email, date, time, service, address, amount, hasPromo, hasAssembleCash, giftCardCode = '',
  unlockedOnly = false,
}) {
  if (!cartAllowsBookingReuse({ hasPromo, hasAssembleCash })) return null;
  if (!process.env.STRIPE_SECRET_KEY) return null;

  // A retry with the same gift card lands on the same booking, so the credit it
  // already holds is not held twice (the first booking keeps it for days).
  let giftCardId = null;
  if (String(giftCardCode || '').trim()) {
    const giftHash = hashGiftCardCode(giftCardCode);
    if (!giftHash) return null;
    const { data: card, error: cardError } = await sb.from('gift_cards').select('id').eq('code_hash', giftHash).maybeSingle();
    if (cardError || !card) return null;
    giftCardId = card.id;
  }

  const since = new Date(Date.now() - UNPAID_BOOKING_REUSE_WINDOW_MS).toISOString();
  let candidates = sb.from('bookings')
    // customer_name through service_city: what savedCardRetryMatchesBooking
    // compares before the saved-card guard takes a row over.
    .select('id, ref, status, payment_status, payment_method_type, customer_email, customer_name, customer_phone, details, sms_consent_at, date, service_city, service_zip, total_price, stripe_payment_intent_id, stripe_customer_id, created_at, promo_code, assemblecash_redeemed_cents, gift_card_applied_cents, gift_card_id, gift_card_last4, gift_card_priority')
    .eq('customer_email', email)
    .eq('date', date)
    .eq('time', time)
    .eq('service', service)
    .eq('address', address)
    .eq('status', 'pending')
    .in('payment_status', ['pending', 'failed'])
    .is('assembler_id', null)
    .gte('created_at', since);
  if (unlockedOnly) {
    // The same columns switchBookingToSavedCard's lock requires to be empty.
    candidates = candidates
      .is('financial_operation_key', null)
      .is('financial_operation_type', null)
      .is('financial_operation_started_at', null)
      .is('financial_reconciliation_required_at', null)
      .is('cancellation_reconciliation_required_at', null);
  }
  const { data: rows, error } = await candidates
    .order('created_at', { ascending: false })
    .limit(1);

  if (error || !rows?.length) return null;

  const booking = rows[0];
  return isReusableBookingRow(booking, { amountCents: amount, giftCardId }) ? booking : null;
}

function buildBookingPaymentIntentParams({
  amount, customerId, paymentMethodType, email, name, phone, address, city, zip,
  service, ref, bookingId, bundleSlug = '', promoCode = '', promoDiscountCents = 0,
  assemblecashRedeemedCents = 0,
}) {
  const cardPayment = paymentMethodType === BOOKING_PAYMENT_METHOD.CARD;
  return {
    amount,
    currency: 'usd',
    customer: customerId,
    capture_method: 'manual',
    payment_method_types: [paymentMethodType],
    ...(cardPayment ? {
      setup_future_usage: 'off_session',
      payment_method_options: { card: { request_three_d_secure: 'automatic' } },
    } : {}),
    receipt_email: email,
    statement_descriptor_suffix: 'ASSEMBLEATEASE',
    description: `${service} — ${name}`,
    shipping: {
      name,
      phone: phone || undefined,
      address: {
        line1: address,
        ...(city ? { city } : {}),
        state: 'TX',
        postal_code: zip,
        country: 'US',
      },
    },
    metadata: {
      bookingRef: ref,
      bookingId,
      type: 'customer_booking',
      paymentMethodType,
      isDeposit: 'false',
      depositAmountCents: '0',
      bundleSlug: String(bundleSlug || ''),
      promoCode,
      promoDiscountCents: String(promoDiscountCents || 0),
      assemblecashRedeemedCents: String(assemblecashRedeemedCents || 0),
    },
  };
}

function cleanText(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function dollarsToCents(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

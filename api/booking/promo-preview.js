import { getSupabase } from '../_supabase.js';
import { clientIp, checkCodeGuess, limitOrRespond, settleCodeGuess, waitPhrase } from '../_ratelimit.js';
import { calculateBookingPricing } from '../_pricing.js';
import {
  applyPromotionToPricing,
  buildPromotionPreviewPayload,
  normalizePromoCode,
  resolveBookingPromotion,
} from '../_promotions.js';
import { sameDayFeeForAppointment } from '../_source-of-truth.js';
import { parseIsoCalendarDate } from './_appt-date.js';
import { bookingRequestProblem, checkoutPlan, checkoutSummary, unavailableItemsMessage } from './_checkout.js';
import { getAvailableBalanceCents, maxRedeemableCents, totalsAfterAssembleCash, verifyRedemptionToken } from '../_assemblecash.js';
import { getMinimumPretaxBookingCents, CANCELLATION_POLICY } from '../_source-of-truth.js';
import { GIFT_CARD_REDEMPTION_READY, previewGiftCard } from '../_gift-cards.js';

export default async function handler(req, res, deps = {}) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // The price box refreshes on every edit, code and screen, so it has its own
  // limit sized for that. A typed code is counted against code guessing only
  // the first time this address tries it, and given back when it matched
  // (checkCodeGuess). Past that limit a new code is not looked up: the box
  // still shows the price, without the code, and says when to try it.
  // It never answers 429, so Book now is never held back by a code.
  const ip = clientIp(req);
  if (!(await limitOrRespond(req, res, [{ type: 'price_preview', key: ip }], { route: '/api/booking/promo-preview' }))) return;

  const { services, items, zip, email, promoCode, isQuoteRequest, date, time, assemblecashToken, giftCardCode } = req.body || {};
  const serviceList = Array.isArray(services) ? services : [];
  // A date makes the preview the booking's own price (same-day fee included) and
  // adds how it is paid. Without one it stays the website's promo check.
  const appointmentDate = parseIsoCalendarDate(date) ? String(date) : null;
  const sameDayFeeCents = appointmentDate ? sameDayFeeForAppointment(appointmentDate) : 0;
  const pricing = calculateBookingPricing({ services: serviceList, itemsByService: items, zip, sameDayFeeCents });

  if (pricing.retiredItems?.length) {
    return res.status(400).json({
      error: pricing.retiredItems[0].message,
      code: 'ITEM_RETIRED',
      retiredItems: pricing.retiredItems,
    });
  }
  if (pricing.invalidItems.length) {
    return res.status(400).json({
      error: unavailableItemsMessage(pricing.invalidItems),
      code: 'ITEMS_UNAVAILABLE',
      invalidItems: pricing.invalidItems,
    });
  }

  // How many Easers cover the ZIP is never part of the price box: it is the
  // owner's signal (unassigned-escalation, Market Demand), not the customer's
  // (owner, 2026-12-20).
  const sb = deps.sb || getSupabase();
  const promoGuess = normalizePromoCode(promoCode) ? await checkCodeGuess(ip, promoCode, { kind: 'promo' }) : null;
  let promo;
  if (promoGuess && !promoGuess.ok) {
    const base = await resolveBookingPromotion({ promoCode: '', email, pricing, isQuoteRequest: isQuoteRequest === true, sb });
    promo = { ...base, enteredCode: normalizePromoCode(promoCode), reason: 'try_later', retryWait: waitPhrase(promoGuess.retryAfterSeconds) };
  } else {
    promo = await resolveBookingPromotion({
      promoCode,
      email,
      pricing,
      isQuoteRequest: isQuoteRequest === true,
      sb,
    });
    if (promoGuess) await settleCodeGuess(promoGuess, { matched: !['invalid_code', 'invalid_or_used_code'].includes(promo.reason) });
  }
  const pricingWithPromo = applyPromotionToPricing(pricing, promo);

  // AssembleCash the booking would apply: the same balance, cap and floor as
  // api/booking.js, so the summary shows the total the card is held for. The
  // pricing block above stays before AssembleCash; the booking checks the
  // promo against that figure before it applies the credit.
  let assemblecash = null;
  if (assemblecashToken && isQuoteRequest !== true && pricingWithPromo.totalCents > 0
      && verifyRedemptionToken(assemblecashToken, email)) {
    const balanceCents = await getAvailableBalanceCents(sb, email);
    const redeemCents = maxRedeemableCents({
      balanceCents,
      pretaxBaseCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
      marginFloorCents: getMinimumPretaxBookingCents(pricingWithPromo.callZone) || 0,
    });
    if (redeemCents > 0) {
      assemblecash = {
        redeemCents,
        balanceCents,
        totals: totalsAfterAssembleCash({
          promoAdjustedItemSubtotalCents: pricingWithPromo.promoAdjustedItemSubtotalCents,
          serviceCallFeeCents: pricingWithPromo.serviceCallFeeCents,
          sameDayFeeCents: pricingWithPromo.sameDayFeeCents,
          redeemCents,
        }),
      };
    }
  }

  // Gift card: the same cap api/booking.js applies, nothing taken.
  const totalBeforeGiftCents = assemblecash ? assemblecash.totals.totalCents : pricingWithPromo.totalCents;
  const taxBeforeGiftCents = assemblecash ? assemblecash.totals.taxCents : pricingWithPromo.taxCents;
  let giftCard = null;
  let giftCardError = null;
  if (String(giftCardCode || '').trim()) {
    if (!GIFT_CARD_REDEMPTION_READY) {
      giftCardError = { code: 'GIFT_CARD_NOT_AVAILABLE', error: 'Gift cards cannot be used yet.' };
    } else if (isQuoteRequest === true || pricingWithPromo.hasCustomQuote || !(totalBeforeGiftCents > 0)) {
      giftCardError = { code: 'GIFT_CARD_QUOTE', error: 'A gift card can be used on a priced booking.' };
    } else {
      const giftGuess = await checkCodeGuess(ip, giftCardCode, { kind: 'gift' });
      if (!giftGuess.ok) {
        giftCardError = { code: 'GIFT_CARD_TRY_LATER', error: `Try this gift card again in ${waitPhrase(giftGuess.retryAfterSeconds)}.` };
      } else {
        try {
          const preview = await previewGiftCard(sb, {
            code: giftCardCode,
            totalCents: totalBeforeGiftCents,
            serviceSubtotalCents: totalBeforeGiftCents - taxBeforeGiftCents - pricingWithPromo.serviceCallFeeCents,
            maxCancellationFeePct: Math.max(CANCELLATION_POLICY.lateFeePct, CANCELLATION_POLICY.imminentFeePct),
          });
          if (preview.ok) giftCard = preview;
          else giftCardError = { code: preview.code, error: preview.error };
          await settleCodeGuess(giftGuess, { matched: preview.ok || !/NOT_FOUND|INVALID/i.test(String(preview.code || '')) });
        } catch (error) {
          console.error('Gift card preview failed:', error?.message || error);
          giftCardError = { code: 'GIFT_CARD_UNAVAILABLE', error: 'Gift cards are unavailable right now. Try again in a minute.' };
        }
      }
    }
  }
  const giftCents = giftCard ? giftCard.appliedCents : 0;

  const plan = checkoutPlan({
    totalCents: totalBeforeGiftCents - giftCents,
    hasCustomQuote: pricingWithPromo.hasCustomQuote,
    date: appointmentDate,
    mixedQuote: pricingWithPromo.hasCustomQuote && Number(pricingWithPromo.itemSubtotalCents) > 0,
  });
  // What api/booking.js would refuse for this cart and time, said now, before
  // any card step (owner, 2026-12-20).
  const problem = bookingRequestProblem({
    pricing: pricingWithPromo,
    date: appointmentDate,
    time: typeof time === 'string' && time ? time : null,
    isQuoteRequest: isQuoteRequest === true,
  });

  return res.status(200).json({
    success: true,
    ...buildPromotionPreviewPayload(pricingWithPromo, promo),
    summary: checkoutSummary(pricingWithPromo, promo, assemblecash, giftCard),
    assemblecash: assemblecash ? { applied_cents: assemblecash.redeemCents, balance_cents: assemblecash.balanceCents } : null,
    gift_card: giftCard ? {
      applied_cents: giftCard.appliedCents,
      remaining_cents: giftCard.remainingCents,
      last4: giftCard.last4,
      priority: giftCard.priority,
    } : null,
    gift_card_error: giftCardError,
    plan: problem ? { ...plan, problem: problem.error, problemCode: problem.code } : plan,
  });
}

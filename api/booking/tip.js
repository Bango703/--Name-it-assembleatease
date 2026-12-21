import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyReviewToken } from '../_review-token.js';
import { clientIp, limitOrRespond } from '../_ratelimit.js';
import { logActivity } from './_activity.js';
import { customerAccountUser, usesCustomerAccount } from './_customer-access.js';
import { customerOwnsBooking } from './_customer-booking-auth.js';
import {
  MIN_TIP_CENTS,
  MAX_TIP_CENTS,
  TIP_PRESET_DOLLARS,
  PLATFORM_TIP_ACCOUNT,
  TIP_STATUS,
  TIP_CUSTOMER_MESSAGES,
  isSettledTip,
  isPlatformTip,
  loadTipEasers,
  newTipAttemptNonce,
  newTipId,
  retrieveTipIntent,
  settleTip,
  tipDestinationSentence,
  tipIntentRequest,
  tipStatusMessage,
  money,
} from './_tips.js';

/**
 * POST /api/booking/tip: a customer thanks the Easers who did their job.
 *
 * The money rules (platform charge, one transfer per Easer, the split, refunds
 * and disputes) live in ./_tips.js. This route only authorises the customer and
 * runs one step of the lifecycle:
 *
 *   quote    what to show: presets, the one sentence about where the tip goes,
 *            whether they already tipped (a pending tip Stripe says succeeded is
 *            recorded here first), whether they declined, whether they reviewed
 *   send     start (or resume) one attempt: a platform PaymentIntent recorded
 *            as PENDING. Every attempt has its own idempotency key.
 *   confirm  the browser says it paid; the server asks Stripe and only then
 *            records it (settleTip, the same path the webhook takes)
 *   fail     the customer walked away from an attempt. Stripe is asked first:
 *            a payment that went through is recorded, never cancelled.
 *   decline  "No thanks"; we stop asking. A customer can still choose to tip.
 *
 * AUTHORISATION: the review email's signed link (ref + email + token), or the
 * customer app's signed-in owner of the booking. Identical to a review.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { ref, token, action = 'quote', amountCents } = req.body || {};
  // Two doors, one tip: the review email's secure link, or the customer app's
  // signed-in session on a booking it owns. Everything after is the same.
  const viaApp = !token && usesCustomerAccount(req);
  if (!ref || (!viaApp && (!req.body?.email || !token))) {
    return res.status(400).json({ error: 'This tip link is incomplete. Open the link from your review email again.' });
  }

  const sb = getSupabase();
  const appCustomer = viaApp ? await customerAccountUser(sb, req) : null;
  if (viaApp && !appCustomer) return res.status(401).json({ error: 'Sign in again to send a tip.' });
  const normalizedEmail = String(viaApp ? appCustomer.email : req.body.email).trim().toLowerCase();

  const { data: booking, error: bookingErr } = await sb
    .from('bookings')
    .select('id, ref, status, customer_id, customer_email, customer_name, service, assembler_id, assembler_name, assembler_due, assembler_accepted_at, tip_declined_at, is_test_booking')
    .eq('ref', String(ref).trim())
    .maybeSingle();
  if (bookingErr || !booking) return res.status(404).json({ error: 'Booking not found.' });

  if (viaApp) {
    if (!customerOwnsBooking(booking, appCustomer)) return res.status(404).json({ error: 'Booking not found.' });
  } else if (!booking.customer_email || booking.customer_email.toLowerCase() !== normalizedEmail) {
    return res.status(403).json({ error: 'Email does not match this booking.' });
  }
  if (booking.status !== 'completed') {
    return res.status(400).json({ error: 'Tips can only be sent for completed jobs.' });
  }
  if (!viaApp && !verifyReviewToken(token, { bookingId: booking.id, ref: booking.ref, email: booking.customer_email })) {
    return res.status(403).json({ error: 'This secure link is invalid or expired. Ask AssembleAtEase to send a new one.' });
  }

  // No accepted Easer means nobody earned a thank-you.
  if (!booking.assembler_id || !booking.assembler_accepted_at) {
    return res.status(409).json({ error: 'This job has no pro to tip.', code: 'NO_EASER' });
  }

  // A recorded "no thanks" ends the asking. It never blocks a customer who chooses to give.
  if (action === 'decline') {
    await sb.from('bookings')
      .update({ tip_declined_at: new Date().toISOString() })
      .eq('id', booking.id)
      .is('tip_declined_at', null);
    return res.status(200).json({ ok: true, declined: true });
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const stripe = stripeKey ? new Stripe(stripeKey) : null;

  // Who shares the tip decides the sentence and the split. If the crew cannot be
  // read, nothing new is offered or charged; confirm and fail still ask Stripe
  // about an attempt already made (settleTip waits to split until it can read).
  let easers;
  try {
    easers = await loadTipEasers(sb, booking);
  } catch (err) {
    console.error('[tip] crew read failed:', err?.message || err);
    if (action !== 'confirm' && action !== 'fail') {
      return res.status(503).json({ error: TIP_CUSTOMER_MESSAGES.notReady, code: 'TIP_EASERS_UNREADABLE' });
    }
    easers = null;
  }
  const lead = easers?.[0] || { firstName: 'your pro', canReceive: false };
  const easerFirstName = lead.firstName;
  // Offered when the lead can receive a transfer. A helper who cannot yet has
  // their share wait for them (./_tips.js); it never moves to anyone else.
  const canReceive = Boolean(stripe) && lead.canReceive === true;
  const sentence = easers ? tipDestinationSentence(easers) : null;
  const crew = Boolean(easers && easers.length > 1);

  // The open or settled tip for this booking (one per booking; failed rows are history).
  let { data: existing } = await sb
    .from('booking_tips')
    .select('id, booking_id, easer_id, amount_cents, status, stripe_payment_intent_id, stripe_account_id, refunded_cents, customer_email, created_at')
    .eq('booking_id', booking.id)
    .neq('status', TIP_STATUS.FAILED)
    .maybeSingle();

  // A pending tip may already be paid (closed tab, lost response). Ask Stripe
  // and record it before answering, so nobody is asked to pay twice.
  async function settlePendingIfPaid() {
    if (!existing || existing.status !== TIP_STATUS.PENDING || !stripe) return null;
    try {
      const result = await settleTip({ sb, stripe, tip: existing, booking, source: 'tip_api' });
      if (result.state === 'succeeded') {
        existing = { ...existing, status: TIP_STATUS.SUCCEEDED, amount_cents: result.amountCents };
      }
      return result;
    } catch (err) {
      console.error('[tip] pending check failed:', err?.message || err);
      return null;
    }
  }

  const alreadyTippedOf = row => (row && isSettledTip(row) ? { amountCents: row.amount_cents, at: row.created_at } : null);

  if (action === 'quote') {
    const check = await settlePendingIfPaid();
    const { data: review } = await sb.from('reviews').select('id').eq('booking_id', booking.id).maybeSingle();
    return res.status(200).json({
      ok: true,
      easerFirstName,
      crew,
      sentence,
      canReceive,
      declined: Boolean(booking.tip_declined_at),
      reviewed: Boolean(review),
      alreadyTipped: alreadyTippedOf(existing),
      processing: check?.state === 'processing',
      presets: [...TIP_PRESET_DOLLARS],
      presetsCents: TIP_PRESET_DOLLARS.map(d => d * 100),
      minCents: MIN_TIP_CENTS,
      maxCents: MAX_TIP_CENTS,
      reason: canReceive ? null : 'Tips are not available for this job yet.',
    });
  }

  if (action === 'confirm') {
    if (!existing) return res.status(404).json({ error: TIP_CUSTOMER_MESSAGES.noTip, code: 'NO_TIP' });
    if (isSettledTip(existing)) {
      return res.status(200).json({ ok: true, alreadyRecorded: true, amountCents: existing.amount_cents, easerFirstName, sentence });
    }
    if (!stripe) return res.status(503).json({ error: TIP_CUSTOMER_MESSAGES.notConfirmed, code: 'TIP_UNVERIFIED' });
    let result;
    try {
      result = await settleTip({ sb, stripe, tip: existing, booking, source: 'tip_api' });
    } catch (err) {
      console.error('[tip] confirm failed:', err?.message || err);
      return res.status(502).json({ error: TIP_CUSTOMER_MESSAGES.notConfirmed, code: 'TIP_UNVERIFIED' });
    }
    if (result.state !== 'succeeded') {
      return res.status(409).json({ error: tipStatusMessage(result.state), code: 'NOT_SUCCEEDED', stripeStatus: result.state });
    }
    return res.status(200).json({ ok: true, amountCents: result.amountCents, easerFirstName, sentence });
  }

  if (action === 'fail') {
    if (!existing) return res.status(200).json({ ok: true });
    if (isSettledTip(existing)) return res.status(200).json({ ok: true, alreadyTipped: alreadyTippedOf(existing) });
    if (!stripe) return res.status(200).json({ ok: true });
    let intent = null;
    try {
      intent = await retrieveTipIntent(stripe, existing);
    } catch (err) {
      // Unknown is not "not paid": leave it pending for reconciliation to settle.
      console.error('[tip] fail retrieve failed:', err?.message || err);
      return res.status(200).json({ ok: true, open: true });
    }
    if (intent.status === 'succeeded') {
      const result = await settleTip({ sb, stripe, tip: existing, intent, booking, source: 'tip_api' }).catch(() => null);
      return res.status(200).json({ ok: true, alreadyTipped: { amountCents: result?.amountCents || existing.amount_cents, at: existing.created_at } });
    }
    if (intent.status === 'processing') {
      return res.status(200).json({ ok: true, processing: true, message: TIP_CUSTOMER_MESSAGES.stillProcessing });
    }
    if (intent.status !== 'canceled') {
      const opts = isPlatformTip(existing) ? undefined : { stripeAccount: existing.stripe_account_id };
      await stripe.paymentIntents.cancel(existing.stripe_payment_intent_id, {}, opts).catch(() => {});
    }
    await sb.from('booking_tips').update({ status: TIP_STATUS.FAILED }).eq('id', existing.id).eq('status', TIP_STATUS.PENDING);
    await logActivity(sb, {
      bookingId: booking.id, eventType: 'tip_abandoned', actorType: 'customer', actorName: booking.customer_name || 'Customer',
      description: `Customer stopped a ${money(existing.amount_cents)} tip before paying (Stripe: ${intent.status}). Nothing was charged.`,
      metadata: { tipId: existing.id, paymentIntentId: existing.stripe_payment_intent_id, stripeStatus: intent.status },
    }).catch(() => {});
    return res.status(200).json({ ok: true, closed: true });
  }

  if (action !== 'send') return res.status(400).json({ error: 'This request is not supported.' });

  await settlePendingIfPaid();
  if (existing && isSettledTip(existing)) {
    return res.status(409).json({
      error: crew ? 'You already sent your pros a tip for this job. Thank you.' : `You already sent ${easerFirstName} a tip for this job. Thank you.`,
      code: 'ALREADY_TIPPED',
      alreadyTipped: alreadyTippedOf(existing),
    });
  }
  if (!canReceive) {
    return res.status(409).json({ error: stripe ? 'Tips are not available for this job yet.' : TIP_CUSTOMER_MESSAGES.unavailable, code: 'EASER_CANNOT_RECEIVE' });
  }

  const amount = Math.round(Number(amountCents));
  if (!Number.isFinite(amount) || amount < MIN_TIP_CENTS || amount > MAX_TIP_CENTS) {
    return res.status(400).json({ error: TIP_CUSTOMER_MESSAGES.amountRange, code: 'AMOUNT_OUT_OF_RANGE' });
  }

  // The same attempt again (a refresh, a second tap, a declined card being
  // retried): hand back the intent that is already open. Stripe keeps the
  // card error on it, the customer tries another card, nothing is replayed.
  if (existing && existing.status === TIP_STATUS.PENDING) {
    let prior = null;
    try {
      prior = await retrieveTipIntent(stripe, existing);
    } catch (err) {
      // Unknown is not "not paid": replacing an intent we cannot read could
      // orphan a payment. Nothing new is charged; the next try reads it again.
      console.error('[tip] prior intent unreadable:', err?.message || err);
      return res.status(502).json({ error: TIP_CUSTOMER_MESSAGES.notReady, code: 'TIP_PRIOR_UNREADABLE' });
    }
    if (prior.status === 'succeeded') {
      // Paid, but settling it just now failed. Never replace a paid intent:
      // reconciliation records it from this row.
      return res.status(409).json({
        error: crew ? 'You already sent your pros a tip for this job. Thank you.' : `You already sent ${easerFirstName} a tip for this job. Thank you.`,
        code: 'ALREADY_TIPPED',
        alreadyTipped: { amountCents: prior.amount_received || prior.amount || existing.amount_cents, at: existing.created_at },
      });
    }
    if (prior.status === 'processing') {
      return res.status(409).json({ error: TIP_CUSTOMER_MESSAGES.stillProcessing, code: 'TIP_PROCESSING' });
    }
    const reusable = prior && isPlatformTip(existing) && prior.amount === amount && prior.client_secret
      && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(prior.status);
    if (reusable) {
      return res.status(200).json({
        ok: true, clientSecret: prior.client_secret, stripeAccount: null, amountCents: amount,
        easerFirstName, sentence, tipId: existing.id, resumed: true,
      });
    }
    // A different amount, or an attempt Stripe closed: retire it before a new one.
    if (prior.status !== 'canceled') {
      const opts = isPlatformTip(existing) ? undefined : { stripeAccount: existing.stripe_account_id };
      try {
        await stripe.paymentIntents.cancel(existing.stripe_payment_intent_id, {}, opts);
      } catch (err) {
        // It may have been paid in the meantime. Ask once more; never orphan it.
        const again = await retrieveTipIntent(stripe, existing).catch(() => null);
        if (again?.status === 'succeeded') {
          await settleTip({ sb, stripe, tip: existing, intent: again, booking, source: 'tip_api' }).catch(() => null);
          return res.status(409).json({
            error: crew ? 'You already sent your pros a tip for this job. Thank you.' : `You already sent ${easerFirstName} a tip for this job. Thank you.`,
            code: 'ALREADY_TIPPED',
            alreadyTipped: { amountCents: again.amount_received || again.amount || existing.amount_cents, at: existing.created_at },
          });
        }
        if (again?.status !== 'canceled') {
          console.error('[tip] prior intent not closed:', err?.message || err);
          return res.status(502).json({
            error: again?.status === 'processing' ? TIP_CUSTOMER_MESSAGES.stillProcessing : TIP_CUSTOMER_MESSAGES.notReady,
            code: again?.status === 'processing' ? 'TIP_PROCESSING' : 'TIP_PRIOR_OPEN',
          });
        }
      }
    }
  }

  // Only a NEW charge attempt is metered. Quoting, resuming and confirming are
  // free: a customer retrying a card must never be told to wait.
  if (!(await limitOrRespond(req, res, [{ type: 'booking_change', key: `${clientIp(req)}:${String(ref || '').trim().toUpperCase()}` }], { route: '/api/booking/tip', note: 'Nothing was charged.' }))) return;

  const reuseRow = existing && existing.status === TIP_STATUS.PENDING ? existing : null;
  const tipId = reuseRow ? reuseRow.id : newTipId();
  const request = tipIntentRequest({ tipId, booking, amountCents: amount, attemptNonce: newTipAttemptNonce() });

  let intent;
  try {
    intent = await stripe.paymentIntents.create(request.params, request.options);
  } catch (err) {
    console.error('[tip] intent create failed:', err?.message || err);
    return res.status(402).json({ error: TIP_CUSTOMER_MESSAGES.notStarted, code: 'TIP_INTENT_FAILED' });
  }

  // Recorded as PENDING before the customer confirms, so a tip that succeeds in
  // Stripe can never be missing here, while the row never claims money that
  // has not moved.
  const row = {
    booking_id: booking.id,
    easer_id: booking.assembler_id,
    amount_cents: amount,
    stripe_account_id: PLATFORM_TIP_ACCOUNT,
    stripe_payment_intent_id: intent.id,
    status: TIP_STATUS.PENDING,
    stripe_fee_cents: null,
    easer_net_cents: null,
    customer_email: booking.customer_email,
  };

  let recordErr = null;
  if (reuseRow) {
    const { data: updated, error } = await sb.from('booking_tips').update(row)
      .eq('id', reuseRow.id).eq('status', TIP_STATUS.PENDING).select('id');
    recordErr = error || (!updated?.length ? { code: 'STALE', message: 'tip row changed' } : null);
  } else {
    ({ error: recordErr } = await sb.from('booking_tips').insert({ id: tipId, ...row }));
  }

  if (recordErr) {
    // The intent exists but nothing knows about it: close it. Nothing was charged.
    console.error('[tip] record failed, cancelling intent:', recordErr?.message || recordErr);
    await stripe.paymentIntents.cancel(intent.id).catch(() => {});
    return res.status(409).json({ error: TIP_CUSTOMER_MESSAGES.notRecorded, code: 'TIP_RECORD_FAILED' });
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'tip_started',
    actorType: 'customer',
    actorName: booking.customer_name || 'Customer',
    description: `Customer started a ${money(amount)} tip${crew ? ' for the crew' : ` for ${easerFirstName}`}`,
    metadata: { tipId, amountCents: amount, paymentIntentId: intent.id },
  }).catch(() => {});

  return res.status(200).json({
    ok: true,
    clientSecret: intent.client_secret,
    // Platform charge: the browser and the app confirm on our own account.
    stripeAccount: null,
    amountCents: amount,
    easerFirstName,
    sentence,
    tipId,
  });
}

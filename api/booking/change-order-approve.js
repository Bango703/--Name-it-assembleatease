import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { sha256 } from '../_payment-security.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import { logActivity } from './_activity.js';
import {
  CHANGE_ORDER_STATUS,
  changeOrderEligibility,
  changeOrderBeforeVisit,
  changeOrderCardNotConfirmed,
  closeChangeOrderAttempt,
} from './_change-orders.js';
import { changeOrderCustomerCopy } from './_change-order-request.js';
import { classifyAuthorizationOutcome } from './_authorization-outcome.js';
import { customerAccountUser, usesCustomerAccount } from './_customer-access.js';
import { customerOwnsBooking } from './_customer-booking-auth.js';
import { sendPushToUser } from '../_push.js';

/**
 * GET  /api/booking/change-order-approve?token=…  — the customer's approval page
 * POST /api/booking/change-order-approve          — they clicked Approve
 * POST with { changeOrderId, decision } and the customer app's signed-in session
 *      — the same approval from the app, answered as JSON instead of a page.
 *      Everything after identifying the request is the same code.
 *
 * This is the only place a change order becomes money. It authorizes the extra
 * amount on the card already saved against the booking, with manual capture, so
 * it is taken at completion alongside the original — the customer sees one job,
 * one completion, and never a charge they did not agree to (Rule 9).
 *
 * The booking's own PaymentIntent is never touched. Completion capture validates
 * the original intent against bookings.total_price, and raising that would break
 * capture for every booking on the platform.
 *
 * When the card does not authorize (the bank asks to confirm, or declines), the
 * change order stays pending and nothing is stranded (Rule 16):
 *   - the email link works again (its token is put back);
 *   - a PaymentIntent Stripe made is kept on the row, so the owner's Withdraw
 *     cancels it (api/owner/change-order.js) and the next approval replaces it
 *     under a new idempotency key instead of replaying Stripe's first answer;
 *   - a retry whose request got no PaymentIntent back keeps the earlier
 *     attempt, so the next approval resends the same key and Stripe returns
 *     anything it made for it;
 *   - the owner is emailed the reason Stripe gave and the next step, and Live
 *     Ops lists it until it is withdrawn or approved;
 *   - the customer is told what happened: to try again when that works, or
 *     that we will be in touch; never to contact us about a failure of ours.
 */
export function createChangeOrderApproveHandler({
  stripeClient = () => new Stripe(process.env.STRIPE_SECRET_KEY, { maxNetworkRetries: 2 }),
} = {}) {
  return (req, res) => handleChangeOrderApproval(req, res, { stripeClient });
}

export default createChangeOrderApproveHandler();

async function handleChangeOrderApproval(req, res, { stripeClient }) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const token = String((req.query?.token ?? req.body?.token) || '');
  const viaApp = !token && usesCustomerAccount(req);
  // The email link gets a page; the app gets the same words as JSON.
  const reply = (status, title, message) => (viaApp
    ? res.status(status).json({ ok: status < 300, title, message })
    : respondPage(res, status, title, message));
  if (!token && !viaApp) return reply(400, 'Missing link', 'This approval link is incomplete. Use the button in your email.');

  const sb = getSupabase();
  const tokenHash = token ? sha256(token) : null;
  const appCustomer = viaApp ? await customerAccountUser(sb, req) : null;
  if (viaApp && !appCustomer) return res.status(401).json({ ok: false, title: 'Sign in again', message: 'Sign in again to answer this request.' });
  if (viaApp && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let changeOrderQuery = sb
    .from('booking_change_orders')
    .select('id, booking_id, description, subtotal_cents, tax_cents, total_cents, status, approval_expires_at, approved_at, stripe_payment_intent_id, approval_token_hash, booking_status_at_creation');
  changeOrderQuery = viaApp
    ? changeOrderQuery.eq('id', String(req.body?.changeOrderId || ''))
    : changeOrderQuery.eq('approval_token_hash', tokenHash);
  const { data: changeOrder } = viaApp && !/^[0-9a-f-]{36}$/i.test(String(req.body?.changeOrderId || ''))
    ? { data: null }
    : await changeOrderQuery.maybeSingle();

  if (!changeOrder) {
    return reply(404, 'Link not valid', 'This approval link is invalid or has already been used. If you still need to approve this request, ask us to resend it.');
  }
  // The stage the change order was raised at decides its words. The booking is
  // not loaded yet for these answers; its creation stage is on the row (075).
  const stageCopy = changeOrderCustomerCopy({ beforeVisit: changeOrderBeforeVisit(changeOrder.booking_status_at_creation) });
  if (changeOrder.status === CHANGE_ORDER_STATUS.VOIDED) {
    return reply(409, 'Withdrawn', stageCopy.withdrawnMessage);
  }
  if (changeOrder.status === CHANGE_ORDER_STATUS.DECLINED) {
    return reply(409, 'Already declined', stageCopy.alreadyDeclinedMessage);
  }
  if ([CHANGE_ORDER_STATUS.AUTHORIZED, CHANGE_ORDER_STATUS.CAPTURED].includes(changeOrder.status)) {
    return reply(200, 'Already approved', stageCopy.alreadyApprovedMessage(changeOrder.approved_at ? ' on ' + new Date(changeOrder.approved_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : ''));
  }
  // Approved and still waiting on its first answer from Stripe (no payment
  // attempt stored yet). A row whose card was not confirmed carries one and
  // falls through, so the customer can approve again.
  if (changeOrder.approved_at && !changeOrderCardNotConfirmed(changeOrder)) {
    return reply(202, 'Approval in progress', 'Your approval is already being processed. Nothing more is needed from you.');
  }
  if (changeOrder.approval_expires_at && new Date(changeOrder.approval_expires_at).getTime() <= Date.now()) {
    return reply(410, 'Link expired', 'This approval link has expired and nothing was charged. Contact us and we will send a new one.');
  }

  const { data: booking } = await sb
    .from('bookings')
    .select('id, ref, service, status, assembler_id, customer_id, customer_name, customer_email, total_price, payment_method_type, stripe_customer_id, stripe_payment_method_id, stripe_dispute_id, financial_operation_key, financial_operation_type, financial_operation_started_at')
    .eq('id', changeOrder.booking_id)
    .maybeSingle();
  if (!booking) return reply(404, 'Booking not found', 'We could not find the booking for this request.');
  if (viaApp && !customerOwnsBooking(booking, appCustomer)) {
    return reply(404, 'Booking not found', 'We could not find the booking for this request.');
  }

  const beforeVisit = changeOrderBeforeVisit(changeOrder.booking_status_at_creation || booking.status);
  const copy = changeOrderCustomerCopy({ beforeVisit });

  // ── GET: show what they are approving ──────────────────────────────────────
  if (req.method === 'GET') {
    return respondApprovalPage(res, { booking, changeOrder, token, beforeVisit });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // ── Decline ────────────────────────────────────────────────────────────────
  if (String(req.body?.decision || '').toLowerCase() === 'decline') {
    // A card that was not confirmed left a payment attempt open in Stripe.
    // Close it first; a decline must never leave one behind.
    if (changeOrderCardNotConfirmed(changeOrder)) {
      const closed = await closeChangeOrderAttempt(stripeClient(), changeOrder);
      if (!closed.ok) {
        console.error('Change order decline could not close the payment attempt:', closed.reason);
        return reply(503, 'Please try again', 'We could not record your answer. Nothing has been charged. Use the link again in a few minutes.');
      }
    }
    await sb.from('booking_change_orders').update({
      status: CHANGE_ORDER_STATUS.DECLINED,
      declined_at: new Date().toISOString(),
      approval_token_hash: null,
      updated_at: new Date().toISOString(),
    }).eq('id', changeOrder.id).eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);

    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'change_order_declined',
      actor: 'customer',
      description: `Customer declined additional work — ${changeOrder.description}`,
    }).catch(() => {});

    await sendEmail({
      to: ownerEmail(),
      subject: `Customer declined additional work — ${booking.ref}`,
      html: `<p>${esc(booking.customer_name || 'The customer')} declined the additional work on <strong>${esc(booking.ref)}</strong>.</p>
             <p>${esc(changeOrder.description)} — ${money(changeOrder.total_cents)}</p>
             <p>Nothing was charged. The original booking is unaffected.</p>`,
      replyTo: ownerEmail(),
      meta: { bookingId: booking.id, notificationType: 'change_order_declined', recipientType: 'owner', disableDedupe: true },
    }).catch(() => {});

    if (booking.assembler_id) {
      await sendPushToUser(booking.assembler_id, {
        title: 'Extra work declined',
        body: `The customer declined: ${changeOrder.description}`.slice(0, 140),
        jobId: booking.id,
      }, { bookingId: booking.id, notificationType: 'change_order_declined', recipientType: 'easer' }).catch(() => {});
    }
    return reply(200, 'Declined', copy.declinedMessage);
  }

  // ── Approve: authorize the extra amount ────────────────────────────────────
  const eligible = changeOrderEligibility(booking);
  if (!eligible.ok) {
    return reply(409, 'Cannot be approved right now', eligible.reason + ' Nothing has been charged.');
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    return reply(503, 'Temporarily unavailable', 'Payments are unavailable right now. Nothing was charged — please try the link again shortly.');
  }

  // Claim the row FIRST. Two clicks on the same link must never create two
  // authorizations, so the compare-and-set happens before Stripe is called.
  // A row whose card was not confirmed is claimed by its stored attempt and
  // approval time, so only one retry wins it too.
  const priorAttempt = changeOrderCardNotConfirmed(changeOrder) ? changeOrder.stripe_payment_intent_id : null;
  const claimedAt = new Date().toISOString();
  let claimQuery = sb
    .from('booking_change_orders')
    .update({ approved_at: claimedAt, approval_token_hash: null, updated_at: claimedAt })
    .eq('id', changeOrder.id)
    .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);
  claimQuery = priorAttempt
    ? claimQuery.eq('stripe_payment_intent_id', priorAttempt).eq('approved_at', changeOrder.approved_at)
    : claimQuery.is('stripe_payment_intent_id', null).is('approved_at', null);
  const { data: claimed, error: claimErr } = await claimQuery.select('id').maybeSingle();
  if (claimErr) {
    console.error('Change order claim error:', claimErr);
    return reply(503, 'Please try again', 'We could not record your approval. Nothing was charged — please use the link again.');
  }
  if (!claimed) return replyFromCurrentState(sb, changeOrder.id, reply, copy);

  // Put the row back the way the customer found it, so the link works again.
  // `attempt` is the PaymentIntent the row keeps: one Stripe made that did not
  // authorize, or on a retry the earlier attempt (or null on a first attempt
  // that made none). Returns whether the row was put back: the owner is told
  // the link works again only when it does (Article 16).
  const releaseClaim = async (attempt) => {
    try {
      const { data, error } = await sb.from('booking_change_orders').update({
        // Migration 075: a stored PaymentIntent requires approved_at, so the
        // approval time stays when an attempt is kept for the owner to withdraw.
        approved_at: attempt ? claimedAt : null,
        stripe_payment_intent_id: attempt || null,
        approval_token_hash: changeOrder.approval_token_hash,
        updated_at: new Date().toISOString(),
      }).eq('id', changeOrder.id)
        .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL)
        .eq('approved_at', claimedAt)
        .select('id')
        .maybeSingle();
      if (error) console.error('Change order release error:', error);
      return !error && Boolean(data);
    } catch (err) {
      console.error('Change order release error:', err?.message || err);
      return false;
    }
  };

  const stripe = stripeClient();
  // A retry after a failed attempt gets a key built from that attempt. Stripe
  // keeps a key's first answer for 24 hours, so reusing the first key would
  // replay the failure; the claim above stops two clicks sending two requests.
  const idempotencyKey = priorAttempt
    ? `change-order-authorize-${changeOrder.id}-after-${priorAttempt}`
    : `change-order-authorize-${changeOrder.id}`;
  await writeFinancialAudit(sb, {
    eventType: 'change_order_authorize',
    eventSource: 'customer_change_order_approval',
    bookingId: booking.id,
    paymentIntentId: priorAttempt,
    idempotencyKey,
    status: 'processing',
    metadata: { ref: booking.ref, changeOrderId: changeOrder.id, totalCents: changeOrder.total_cents, ...(priorAttempt ? { replacesPaymentIntentId: priorAttempt } : {}) },
  }).catch(() => {});

  // A retry first closes the attempt the last approval left in Stripe, so the
  // customer never has two open for one change order. One that did authorize
  // is kept: that is the approval.
  let pi = null;
  if (priorAttempt) {
    const closed = await closeChangeOrderAttempt(stripe, changeOrder, { keepAuthorized: true });
    if (!closed.ok) {
      const released = await releaseClaim(priorAttempt);
      await recordAuthorizationFailure(sb, {
        booking, changeOrder, idempotencyKey, paymentIntentId: priorAttempt, keptPaymentIntentId: priorAttempt,
        ownerReason: closed.reason, kind: 'platform_retry', code: 'EARLIER_ATTEMPT_NOT_CLOSED', released,
        nextStep: released
          ? `The earlier payment attempt ${priorAttempt} is still open in Stripe. Check it in Stripe, then withdraw the change order or ask the customer to approve again; the approval link in their email works again.`
          : null,
      });
      return reply(503, 'Not approved yet', CUSTOMER_PLATFORM_MESSAGE);
    }
    if (closed.outcome === 'authorized') pi = closed.intent;
  }

  if (!pi) {
    try {
      pi = await stripe.paymentIntents.create({
        amount: changeOrder.total_cents,
        currency: 'usd',
        customer: booking.stripe_customer_id,
        payment_method: booking.stripe_payment_method_id,
        capture_method: 'manual',
        confirm: true,
        off_session: true,
        receipt_email: booking.customer_email,
        statement_descriptor_suffix: 'ASSEMBLEATEASE',
        description: `Additional approved work — ${booking.service} — ${booking.ref}`,
        metadata: {
          bookingRef: booking.ref,
          bookingId: booking.id,
          changeOrderId: changeOrder.id,
          type: 'customer_change_order',
        },
      }, { idempotencyKey });
    } catch (stripeErr) {
      // A card error still carries the PaymentIntent Stripe made. Keep it on
      // the row so Withdraw can cancel it and the next approval replaces it.
      // An error with none (no answer, a Stripe fault, a refused request) on a
      // retry keeps the earlier attempt, so the next approval sends this same
      // key again: Stripe then returns anything it made for it, instead of the
      // first key's stored failure being replayed (Rule 16, Rule 5).
      const attempt = stripeErr?.payment_intent || stripeErr?.raw?.payment_intent || null;
      const kept = attempt?.id || priorAttempt || null;
      const verdict = changeOrderAttemptVerdict({ intent: attempt, error: stripeErr });
      const released = await releaseClaim(kept);
      await recordAuthorizationFailure(sb, {
        booking, changeOrder, idempotencyKey, paymentIntentId: attempt?.id || null, keptPaymentIntentId: kept,
        verdict, released,
      });
      console.error('Change order authorization failed:', stripeErr?.message || stripeErr);
      const answer = customerAnswer(verdict, released);
      return reply(402, answer.title, answer.message);
    }
  }

  if (pi.status !== 'requires_capture') {
    const verdict = changeOrderAttemptVerdict({ intent: pi, error: null });
    const released = await releaseClaim(pi.id);
    await recordAuthorizationFailure(sb, {
      booking, changeOrder, idempotencyKey, paymentIntentId: pi.id, keptPaymentIntentId: pi.id,
      verdict, released,
    });
    const answer = customerAnswer(verdict, released);
    return reply(402, answer.title, answer.message);
  }

  const { data: authorizedRow, error: authorizeErr } = await sb.from('booking_change_orders').update({
    status: CHANGE_ORDER_STATUS.AUTHORIZED,
    stripe_payment_intent_id: pi.id,
    authorized_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('id', changeOrder.id)
    .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL)
    .eq('approved_at', claimedAt)
    .select('id')
    .maybeSingle();
  if (authorizeErr || !authorizedRow) {
    // Stripe holds the money and the row does not say so: it was withdrawn or
    // declined while Stripe answered, or the write failed. Release the hold so
    // Stripe and the row agree that nothing is held (Rule 5).
    const released = await closeChangeOrderAttempt(stripe, { ...changeOrder, stripe_payment_intent_id: pi.id });
    const reason = authorizeErr
      ? `The card authorized ${money(changeOrder.total_cents)} but the change order could not record it (${authorizeErr.message || authorizeErr.code || 'no reason given'}).`
      : `The card authorized ${money(changeOrder.total_cents)} after the change order was withdrawn or declined.`;
    const ownerReason = released.ok
      ? `${reason} The hold was released; nothing is held.`
      : `${reason} The hold could NOT be released: ${released.reason} Cancel PaymentIntent ${pi.id} in Stripe.`;
    const putBack = authorizeErr && released.ok ? await releaseClaim(pi.id) : false;
    await recordAuthorizationFailure(sb, {
      booking, changeOrder, idempotencyKey, paymentIntentId: pi.id, keptPaymentIntentId: putBack ? pi.id : null,
      ownerReason, kind: 'unexpected', code: released.ok ? 'AUTHORIZED_NOT_RECORDED_RELEASED' : 'AUTHORIZED_NOT_RECORDED_HELD',
      holdLeftInStripe: !released.ok,
      verdict: { nothingHeld: released.ok },
      released: putBack,
      nextStep: !released.ok ? null
        : !authorizeErr ? 'Nothing is held and nothing more is needed: the change order was withdrawn or declined.'
          : putBack ? `Nothing is held. ${LINK_WORKS_AGAIN}` : null,
    });
    if (!authorizeErr) return replyFromCurrentState(sb, changeOrder.id, reply, copy);
    return reply(503, 'Not approved yet', CUSTOMER_PLATFORM_MESSAGE);
  }

  await writeFinancialAudit(sb, {
    eventType: 'change_order_authorize',
    eventSource: 'customer_change_order_approval',
    bookingId: booking.id,
    paymentIntentId: pi.id,
    idempotencyKey,
    status: 'processed',
    metadata: { ref: booking.ref, changeOrderId: changeOrder.id, amountCents: changeOrder.total_cents },
  }).catch(() => {});

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'change_order_approved',
    actor: 'customer',
    description: `Customer approved additional work — ${changeOrder.description} (${money(changeOrder.total_cents)}); card authorized, captured at completion`,
  }).catch(() => {});

  await sendEmail({
    to: ownerEmail(),
    subject: `Customer approved additional work — ${booking.ref}`,
    html: `<p>${esc(booking.customer_name || 'The customer')} approved additional work on <strong>${esc(booking.ref)}</strong>.</p>
           <p>${esc(changeOrder.description)} — <strong>${money(changeOrder.total_cents)}</strong> authorized on their saved card.</p>
           <p>It is captured with the job at completion. The Easer's earnings are calculated on the combined total.</p>`,
    replyTo: ownerEmail(),
    meta: { bookingId: booking.id, notificationType: 'change_order_approved', recipientType: 'owner', disableDedupe: true },
  }).catch(() => {});

  if (booking.assembler_id) {
    await sendPushToUser(booking.assembler_id, {
      title: 'Extra work approved',
      body: `${changeOrder.description} (${money(changeOrder.total_cents)}). Go ahead.`.slice(0, 140),
      jobId: booking.id,
    }, { bookingId: booking.id, notificationType: 'change_order_approved', recipientType: 'easer' }).catch(() => {});
  }
  return reply(200, 'Approved — thank you', copy.approvedMessage(money(changeOrder.total_cents)));
}

// What the customer reads when the card did not authorize. Fact and what
// happens next; never "contact us" about a failure of ours (Rule 16).
const CUSTOMER_BANK_CONFIRM_MESSAGE = 'Your bank asked to confirm this amount before it can be approved. Nothing has been charged and this work is not approved yet. We will be in touch to finish it.';
const CUSTOMER_DECLINED_MESSAGE = 'Your bank declined this amount. Nothing has been charged and this work is not approved yet. We will be in touch to finish it.';
// Said only when the next approval sends a request Stripe will act on and the
// row is back the way the customer found it.
const CUSTOMER_TRY_AGAIN_MESSAGE = 'We could not finish your approval just now. Nothing has been charged and this work is not approved yet. Try again in a few minutes.';
// Every other failure of ours. Live Ops lists the change order until it moves
// (loadChangeOrdersCardNotConfirmed, loadChangeOrdersApprovalFailed).
const CUSTOMER_PLATFORM_MESSAGE = 'We could not finish your approval just now. Nothing has been charged and this work is not approved yet. We will be in touch to finish it.';

const LINK_WORKS_AGAIN = 'The approval link in their email works again. Withdraw it from the booking, or ask the customer to approve again.';

// Stripe errors that carry no PaymentIntent, by what Stripe's answer proves.
const NO_ANSWER_ERROR_TYPES = new Set(['StripeConnectionError']);
const NOT_RUN_ERROR_TYPES = new Set(['StripeRateLimitError']);
const REFUSED_ERROR_TYPES = new Set(['StripeInvalidRequestError', 'StripeAuthenticationError', 'StripePermissionError', 'StripeIdempotencyError']);

function stripeDetail(error) {
  if (!error) return '';
  return [error.type, [...new Set([error.code, error.decline_code].filter(Boolean))].join('/'), error.message].filter(Boolean).join(': ');
}

/**
 * One reading of a failed change-order attempt, from what Stripe returned.
 * The bank-or-us split is classifyAuthorizationOutcome's (one owner); this adds
 * the change order's own words, because nothing retries a change order on its
 * own: the booking classifier's "stays queued" and "reconcile before dispatch"
 * are not true here.
 *
 * Returns { kind, code, ownerReason, customerTitle, customerMessage,
 *           nothingHeld, customerCanRetry, nextApprovalReconciles }:
 *   nothingHeld             Stripe's answer proves no hold exists for this attempt.
 *   customerCanRetry        the next approval sends a request Stripe will act on.
 *   nextApprovalReconciles  the next approval resends the same request, so Stripe
 *                           returns any payment it made for this one.
 */
export function changeOrderAttemptVerdict({ intent = null, error = null } = {}) {
  const isCardError = error && (error.type === 'StripeCardError' || error.rawType === 'card_error');
  const detail = stripeDetail(error);
  const withDetail = () => (detail ? ` (${detail})` : '');
  const platform = (fields) => ({
    kind: 'platform_retry', nothingHeld: false, customerCanRetry: false, nextApprovalReconciles: false,
    customerTitle: 'Not approved yet', customerMessage: CUSTOMER_PLATFORM_MESSAGE, ...fields,
  });

  if (!intent && !isCardError) {
    if (NO_ANSWER_ERROR_TYPES.has(error?.type)) {
      return platform({
        code: 'NO_ANSWER',
        ownerReason: `Stripe did not answer this request${withDetail()}, so whether it placed a hold is not known. This is a platform fault, not the customer's card.`,
        customerCanRetry: true, nextApprovalReconciles: true, customerMessage: CUSTOMER_TRY_AGAIN_MESSAGE,
      });
    }
    if (NOT_RUN_ERROR_TYPES.has(error?.type)) {
      return platform({
        code: 'RATE_LIMITED',
        ownerReason: `Stripe turned this request away because too many were sent at once${withDetail()}. No payment was made.`,
        nothingHeld: true, customerCanRetry: true, customerMessage: CUSTOMER_TRY_AGAIN_MESSAGE,
      });
    }
    if (REFUSED_ERROR_TYPES.has(error?.type) || error?.rawType === 'invalid_request_error') {
      return platform({
        code: 'REQUEST_REFUSED',
        ownerReason: `Stripe refused our payment request${withDetail()}. This is a platform fault, not the customer's card. No payment was made.`,
        nothingHeld: true,
      });
    }
    return platform({
      code: 'STRIPE_ERROR',
      ownerReason: error?.type === 'StripeAPIError'
        ? `Stripe answered with an error of its own${withDetail()}, so whether it placed a hold is not known.`
        : `The request to Stripe failed${withDetail()}, so whether it placed a hold is not known.`,
    });
  }

  const outcome = classifyAuthorizationOutcome({
    intentStatus: intent ? intent.status : 'requires_payment_method',
    lastPaymentError: intent?.last_payment_error || (isCardError ? error : null),
    confirmError: error,
  });
  if (outcome.kind === 'customer_action') {
    const bankAskedToConfirm = intent?.status === 'requires_action'
      || [error?.code, intent?.last_payment_error?.code].includes('authentication_required');
    return {
      kind: outcome.kind, code: outcome.code, ownerReason: outcome.ownerReason,
      // requires_action and requires_payment_method hold nothing.
      nothingHeld: true, customerCanRetry: false, nextApprovalReconciles: false,
      customerTitle: bankAskedToConfirm ? 'Your bank asked to confirm' : 'Your bank declined this amount',
      customerMessage: bankAskedToConfirm ? CUSTOMER_BANK_CONFIRM_MESSAGE : CUSTOMER_DECLINED_MESSAGE,
    };
  }
  if (outcome.kind === 'platform_retry') {
    // requires_confirmation, or requires_payment_method with no issuer error:
    // Stripe made the payment and it was never confirmed. Neither holds money.
    return platform({
      code: outcome.code,
      ownerReason: `Stripe made the payment and it was not confirmed (${intent?.status || 'unknown'}${detail ? `; ${detail}` : ''}). This is a platform fault, not the customer's card. Nothing is held.`,
      nothingHeld: true,
    });
  }
  return platform({
    kind: 'unexpected',
    code: outcome.code,
    ownerReason: `Stripe returned this payment as ${intent?.status || 'unknown'}${detail ? ` (${detail})` : ''}. Check it in Stripe before withdrawing the change order.`,
  });
}

/** The customer's answer for a failed attempt: retry only when retrying works. */
function customerAnswer(verdict, released) {
  if (verdict.customerCanRetry && !released) return { title: 'Not approved yet', message: CUSTOMER_PLATFORM_MESSAGE };
  return { title: verdict.customerTitle, message: verdict.customerMessage };
}

/**
 * The failed attempt on the money audit, the timeline and the owner's inbox.
 * The event and subject name the bank only when the bank answered; a failure
 * of ours is never recorded as a card that was not confirmed. Never throws.
 */
async function recordAuthorizationFailure(sb, {
  booking, changeOrder, idempotencyKey, paymentIntentId, keptPaymentIntentId = null,
  verdict = null, ownerReason = verdict?.ownerReason, kind = verdict?.kind, code = verdict?.code ?? null,
  released = false, nextStep = null, holdLeftInStripe = false,
}) {
  const bankAnswered = kind === 'customer_action';
  const step = nextStep
    || (holdLeftInStripe ? `Cancel PaymentIntent ${paymentIntentId} in Stripe, then check the change order on the booking.`
      : !released ? "The change order could not be put back, so the customer's approval link does not work and it may show as in progress. Check the change order on the booking"
        + (verdict?.nothingHeld ? '.' : ', and check Stripe for a payment on this change order.')
        : verdict?.nothingHeld ? `Nothing is held. ${LINK_WORKS_AGAIN}`
          : verdict?.nextApprovalReconciles
            ? "The approval link in their email works again, and the customer's next approval sends the same request, so Stripe returns any payment it made. If the work is not going ahead, check Stripe for a payment on this change order before withdrawing it."
            : 'The approval link in their email works again. If the work is not going ahead, check Stripe for a payment on this change order before withdrawing it.');
  await writeFinancialAudit(sb, {
    eventType: 'change_order_authorize',
    eventSource: 'customer_change_order_approval',
    bookingId: booking.id,
    paymentIntentId,
    idempotencyKey,
    status: 'failed',
    error: ownerReason,
    metadata: {
      ref: booking.ref, changeOrderId: changeOrder.id, totalCents: changeOrder.total_cents, kind, code,
      paymentAttemptKept: Boolean(keptPaymentIntentId), keptPaymentIntentId, rowReleased: Boolean(released),
    },
  }).catch(() => {});
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: bankAnswered ? 'change_order_card_not_confirmed' : 'change_order_authorization_failed',
    actorType: 'system',
    description: `${bankAnswered ? 'Card not confirmed for additional work' : 'Additional work did not go through'} — ${changeOrder.description} (${money(changeOrder.total_cents)}). ${ownerReason}`,
    metadata: { changeOrderId: changeOrder.id, paymentIntentId, keptPaymentIntentId, kind, code },
  }).catch(() => {});
  await sendEmail({
    to: ownerEmail(),
    subject: `${bankAnswered ? 'Card not confirmed for additional work' : 'Additional work did not go through'} — ${booking.ref}`,
    html: `<p>${esc(booking.customer_name || 'The customer')} approved additional work on <strong>${esc(booking.ref)}</strong>, ${bankAnswered ? 'and the card did not authorize it' : 'and it did not go through'}.</p>
           <p>${esc(changeOrder.description)} — ${money(changeOrder.total_cents)}</p>
           <p><strong>Reason:</strong> ${esc(ownerReason)}</p>
           <p>${esc(step)}</p>`,
    replyTo: ownerEmail(),
    // Each failed attempt is its own event with its own reason.
    meta: { bookingId: booking.id, notificationType: bankAnswered ? 'change_order_card_not_confirmed' : 'change_order_authorization_failed', recipientType: 'owner', disableDedupe: true },
  }).catch(() => {});
}

/** A claim lost to another click, a retry or a withdrawal: answer from the row as it is now. */
async function replyFromCurrentState(sb, changeOrderId, reply, copy) {
  const { data: now } = await sb.from('booking_change_orders')
    .select('id, status, approved_at, stripe_payment_intent_id')
    .eq('id', changeOrderId)
    .maybeSingle();
  if (now?.status === CHANGE_ORDER_STATUS.VOIDED) return reply(409, 'Withdrawn', copy.withdrawnMessage);
  if (now?.status === CHANGE_ORDER_STATUS.DECLINED) return reply(409, 'Already declined', copy.alreadyDeclinedMessage);
  if ([CHANGE_ORDER_STATUS.AUTHORIZED, CHANGE_ORDER_STATUS.CAPTURED].includes(now?.status)) {
    return reply(200, 'Already approved', copy.alreadyApprovedMessage());
  }
  return reply(202, 'Approval in progress', 'Your approval is already being processed. Nothing more is needed from you.');
}

function money(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function shell(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><title>${esc(title)} — AssembleAtEase</title></head>
<body style="margin:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#1a1a1a">
<div style="max-width:520px;margin:0 auto;padding:40px 16px">
  <div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px 26px">${bodyHtml}</div>
  <p style="text-align:center;font-size:12px;color:#a1a1aa;margin-top:18px">AssembleAtEase &bull; service@assembleatease.com</p>
</div></body></html>`;
}

function respondPage(res, status, title, message) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(status).send(shell(title, `
    <h1 style="margin:0 0 10px;font-size:22px">${esc(title)}</h1>
    <p style="margin:0;font-size:15px;line-height:1.7;color:#52525b">${esc(message)}</p>`));
}

function respondApprovalPage(res, { booking, changeOrder, token, beforeVisit }) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(approvalPageHtml({ booking, changeOrder, token, beforeVisit }));
}

/** The approval page, in the words for its stage (changeOrderCustomerCopy). */
export function approvalPageHtml({ booking, changeOrder, token, beforeVisit = false }) {
  const copy = changeOrderCustomerCopy({ beforeVisit });
  return shell(beforeVisit ? 'Approve a change to your booking' : 'Approve additional work', `
    <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#0369a1">Approval needed</div>
    <h1 style="margin:6px 0 14px;font-size:22px">${esc(copy.title(booking.service))}</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.7;color:#52525b">Nothing has been charged. This only goes ahead if you approve it.</p>
    <div style="background:#fafafa;border:1px solid #e4e4e7;border-radius:8px;padding:14px 16px;margin-bottom:18px">
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6">${esc(changeOrder.description)}</p>
      <div style="display:flex;justify-content:space-between;font-size:14px;color:#52525b"><span>${esc(copy.lineLabel)}</span><span>${money(changeOrder.subtotal_cents)}</span></div>
      <div style="display:flex;justify-content:space-between;font-size:14px;color:#52525b"><span>Sales tax</span><span>${money(changeOrder.tax_cents)}</span></div>
      <div style="display:flex;justify-content:space-between;font-size:15px;font-weight:800;border-top:1px solid #e4e4e7;margin-top:9px;padding-top:9px"><span>Added to your total</span><span>${money(changeOrder.total_cents)}</span></div>
    </div>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:#52525b">${esc(copy.pageChargeLine)}</p>
    <form method="POST" action="/api/booking/change-order-approve" style="margin:0">
      <input type="hidden" name="token" value="${esc(token)}"/>
      <button type="submit" name="decision" value="approve" style="width:100%;background:#00BFFF;color:#fff;border:none;padding:15px;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer">Approve ${money(changeOrder.total_cents)}</button>
      <button type="submit" name="decision" value="decline" style="width:100%;background:none;color:#71717a;border:1px solid #e4e4e7;padding:12px;border-radius:8px;font-size:14px;margin-top:10px;cursor:pointer">${esc(copy.declineButton)}</button>
    </form>
    <p style="margin:16px 0 0;font-size:13px;color:#71717a;line-height:1.6">Booking ${esc(booking.ref)}. If this does not look right, email us instead of approving.</p>`);
}

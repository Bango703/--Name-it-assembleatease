import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import { createChangeOrderRequest, money } from '../booking/_change-order-request.js';
import {
  priceChangeOrder,
  changeOrderEligibility,
  changeOrderCardNotConfirmed,
  closeChangeOrderAttempt,
  CHANGE_ORDER_STATUS,
} from '../booking/_change-orders.js';

/**
 * POST /api/owner/change-order — owner raises additional scope on a LIVE booking.
 *
 * The customer approves before anything is charged. Nothing is authorized here;
 * this only creates the request and emails the approval link. The charge is
 * created by api/booking/change-order-approve.js when the customer says yes.
 *
 * Actions:
 *   create  — price it, store it, email the customer (default)
 *   void    — withdraw a change order the card has not authorized
 */
export function createOwnerChangeOrderHandler({
  stripeClient = () => new Stripe(process.env.STRIPE_SECRET_KEY, { maxNetworkRetries: 2 }),
} = {}) {
  return (req, res) => handleOwnerChangeOrder(req, res, { stripeClient });
}

export default createOwnerChangeOrderHandler();

async function handleOwnerChangeOrder(req, res, { stripeClient }) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const { bookingId, changeOrderId, action = 'create', description, subtotalDollars, itemName } = req.body || {};
  const sb = getSupabase();

  // ── VOID ────────────────────────────────────────────────────────────────────
  if (action === 'void') {
    if (!changeOrderId) return res.status(400).json({ error: 'changeOrderId is required' });
    const result = await withdrawChangeOrder(sb, { changeOrderId, stripeClient });
    return res.status(result.status).json(result.body);
  }

  // ── CREATE ──────────────────────────────────────────────────────────────────
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });

  const cleanDescription = String(description || '').trim().slice(0, 500);
  if (cleanDescription.length < 3) {
    return res.status(400).json({ error: 'Describe the additional work — the customer sees this before approving.' });
  }

  // Server prices it. The browser sends a subtotal to price, never a total.
  const subtotalCents = Math.round(Number(subtotalDollars) * 100);
  const priced = priceChangeOrder(subtotalCents);
  if (!priced.ok) return res.status(400).json({ error: priced.error });

  const { data: booking, error: bErr } = await sb
    .from('bookings')
    .select('id, ref, service, status, payment_status, payment_method_type, total_price, tax_amount, customer_name, customer_email, assembler_id, assembler_name, stripe_customer_id, stripe_payment_method_id, stripe_dispute_id, financial_operation_key, financial_operation_type, financial_operation_started_at')
    .eq('id', bookingId)
    .single();
  if (bErr || !booking) return res.status(404).json({ error: 'Booking not found' });

  const eligible = changeOrderEligibility(booking);
  if (!eligible.ok) return res.status(409).json({ error: eligible.reason, code: 'CHANGE_ORDER_NOT_ELIGIBLE' });

  if (!booking.customer_email) {
    return res.status(409).json({
      error: 'This booking has no customer email, so the customer cannot be asked to approve additional work.',
      code: 'NO_CUSTOMER_EMAIL',
    });
  }

  const request = await createChangeOrderRequest(sb, {
    booking,
    description: cleanDescription,
    itemName,
    priced,
    createdBy: 'owner',
    actor: 'owner',
  });
  if (!request.ok) return res.status(request.status).json({ error: request.error, ...(request.code ? { code: request.code } : {}) });
  const { created, expiresAt, emailResult } = request;

  return res.status(200).json({
    ok: true,
    changeOrderId: created.id,
    subtotalCents: priced.subtotalCents,
    taxCents: priced.taxCents,
    totalCents: priced.totalCents,
    expiresAt: expiresAt.toISOString(),
    emailDelivered: emailResult?.ok === true,
    message: emailResult?.ok === true
      ? `Sent to ${booking.customer_name || 'the customer'} for approval — ${money(priced.totalCents)}. Nothing is charged until they approve.`
      : `Change order saved for ${money(priced.totalCents)}, but the approval email FAILED to send. Contact the customer before doing the work.`,
  });
}

/**
 * Withdraw a change order the card has not authorized. Idempotent: a second
 * Withdraw of the same row answers ok with alreadyVoided and changes nothing.
 *
 *   - Waiting on the customer: withdrawn at once, as before.
 *   - Card not confirmed (a payment attempt is stored): the attempt is
 *     cancelled in Stripe FIRST, then the row is withdrawn. If Stripe does not
 *     cancel it, nothing changes and the owner reads Stripe's reason.
 *   - Approval in flight, or authorized: refused. Money may exist, and the
 *     refund path owns it.
 *
 * Every withdrawal writes a financial audit row (change_order_void).
 * Returns { status, body } for the handler to send as is.
 */
export async function withdrawChangeOrder(sb, { changeOrderId, stripeClient }) {
  const { data: row, error: readErr } = await sb
    .from('booking_change_orders')
    .select('id, booking_id, description, total_cents, status, approved_at, stripe_payment_intent_id')
    .eq('id', changeOrderId)
    .maybeSingle();
  if (readErr) return { status: 503, body: { error: 'The change order could not be read, so nothing was withdrawn. Try again.', code: 'CHANGE_ORDER_UNREADABLE' } };
  if (!row) return { status: 404, body: { error: 'Change order not found.', code: 'CHANGE_ORDER_NOT_FOUND' } };
  if (row.status === CHANGE_ORDER_STATUS.VOIDED) return { status: 200, body: { ok: true, voided: true, alreadyVoided: true } };
  if (row.status !== CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL) {
    return {
      status: 409,
      body: {
        error: row.status === CHANGE_ORDER_STATUS.DECLINED
          ? 'The customer already declined this change order. Nothing was charged.'
          : 'The customer approved this change order and the card authorized it, so it cannot be withdrawn here.',
        code: 'CHANGE_ORDER_NOT_PENDING',
      },
    };
  }
  const cardNotConfirmed = changeOrderCardNotConfirmed(row);
  if (row.approved_at && !cardNotConfirmed) {
    return {
      status: 409,
      body: { error: 'The customer is approving this change order right now. Refresh in a minute and check before withdrawing.', code: 'CHANGE_ORDER_APPROVAL_IN_PROGRESS' },
    };
  }

  const idempotencyKey = `change-order-void-${row.id}`;
  const paymentIntentId = row.stripe_payment_intent_id || null;
  let stripeOutcome = 'none';
  if (cardNotConfirmed) {
    if (!process.env.STRIPE_SECRET_KEY) {
      return { status: 503, body: { error: 'Stripe is not configured, so the payment attempt on this change order cannot be cancelled. Nothing was withdrawn.', code: 'STRIPE_UNAVAILABLE' } };
    }
    await writeFinancialAudit(sb, {
      eventType: 'change_order_void', eventSource: 'owner_change_order', bookingId: row.booking_id,
      paymentIntentId, idempotencyKey, status: 'processing',
      metadata: { changeOrderId: row.id, totalCents: row.total_cents },
    }).catch(() => {});
    const closed = await closeChangeOrderAttempt(stripeClient(), row);
    if (!closed.ok) {
      await writeFinancialAudit(sb, {
        eventType: 'change_order_void', eventSource: 'owner_change_order', bookingId: row.booking_id,
        paymentIntentId, idempotencyKey, status: 'failed', error: closed.reason,
        metadata: { changeOrderId: row.id, totalCents: row.total_cents },
      }).catch(() => {});
      return { status: 502, body: { error: closed.reason, code: 'CHANGE_ORDER_PAYMENT_NOT_CANCELLED' } };
    }
    stripeOutcome = closed.outcome;
  }

  // The row must still be the one read above: an approval that started since
  // owns it now, and its own check releases any hold it makes.
  let voidQuery = sb
    .from('booking_change_orders')
    .update({ status: CHANGE_ORDER_STATUS.VOIDED, updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('status', CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL);
  voidQuery = cardNotConfirmed
    ? voidQuery.eq('stripe_payment_intent_id', paymentIntentId).eq('approved_at', row.approved_at)
    : voidQuery.is('stripe_payment_intent_id', null).is('approved_at', null);
  const { data: voided, error: voidErr } = await voidQuery.select('id, booking_id, total_cents');
  if (voidErr) return { status: 500, body: { error: 'Could not withdraw the change order. Nothing was changed on the booking.', code: 'CHANGE_ORDER_VOID_FAILED' } };
  if (!voided?.length) {
    const { data: now } = await sb.from('booking_change_orders').select('id, status').eq('id', row.id).maybeSingle();
    // The 'processing' row above gets its ending (Article 6): the payment
    // attempt was closed in Stripe, and the row moved before it was withdrawn.
    if (cardNotConfirmed) {
      await writeFinancialAudit(sb, {
        eventType: 'change_order_void', eventSource: 'owner_change_order', bookingId: row.booking_id,
        paymentIntentId, idempotencyKey,
        status: 'failed',
        error: now?.status === CHANGE_ORDER_STATUS.VOIDED
          ? `Another request withdrew this change order first. Stripe outcome for ${paymentIntentId}: ${stripeOutcome}.`
          : `The change order changed while it was being withdrawn (now ${now?.status || 'unreadable'}). Stripe outcome for ${paymentIntentId}: ${stripeOutcome}.`,
        metadata: { changeOrderId: row.id, totalCents: row.total_cents, stripeOutcome, superseded: true },
      }).catch(() => {});
    }
    if (now?.status === CHANGE_ORDER_STATUS.VOIDED) return { status: 200, body: { ok: true, voided: true, alreadyVoided: true } };
    return {
      status: 409,
      body: {
        error: 'This change order changed while it was being withdrawn — the customer may have just approved or declined it. Refresh and check before retrying.',
        code: 'CHANGE_ORDER_NOT_PENDING',
      },
    };
  }

  await writeFinancialAudit(sb, {
    eventType: 'change_order_void', eventSource: 'owner_change_order', bookingId: row.booking_id,
    paymentIntentId, idempotencyKey, status: 'processed',
    metadata: { changeOrderId: row.id, totalCents: row.total_cents, stripeOutcome },
  }).catch(() => {});
  await logActivity(sb, {
    bookingId: row.booking_id,
    eventType: 'change_order_voided',
    actorType: 'owner',
    description: cardNotConfirmed
      ? `Change order withdrawn after the card was not confirmed — ${row.description} (${money(row.total_cents)}). The payment attempt was cancelled in Stripe; nothing was charged.`
      : 'Change order withdrawn before customer approval',
    metadata: { changeOrderId: row.id, paymentIntentId, stripeOutcome },
  }).catch(() => {});
  return { status: 200, body: { ok: true, voided: true, paymentAttemptCancelled: cardNotConfirmed } };
}

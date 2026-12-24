import { sendEmail, ownerEmail, esc, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { randomToken, sha256 } from '../_payment-security.js';
import { logActivity } from './_activity.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import {
  loadChangeOrders,
  summarizeChangeOrders,
  changeOrderBeforeVisit,
  CHANGE_ORDER_STATUS,
  CHANGE_ORDER_APPROVAL_TTL_MS,
} from './_change-orders.js';
import { notifyCustomerApp } from '../_customer-push.js';

const SITE = process.env.PUBLIC_SITE_URL || 'https://www.assembleatease.com';

/**
 * THE way a change order is requested from a customer, whoever raises it: the
 * owner (api/owner/change-order.js) or the Easer on site (api/booking/extra-work.js).
 * The caller has already priced it (priceChangeOrder) and checked eligibility.
 * Nothing is charged here; the customer approves first (Rule 9).
 *
 * Returns { ok:true, created, priced, expiresAt, emailResult } or
 * { ok:false, status, error, code } for the caller to send as is.
 */
export async function createChangeOrderRequest(sb, { booking, description: cleanDescription, itemName, priced, createdBy = 'owner', requestedByEaserId = null, actor = 'owner', activityDescription = null }) {
  // One open request at a time. Stacking approval links for the same job is how a
  // customer ends up approving the wrong amount, or the same work twice.
  const existing = await loadChangeOrders(booking.id, { sb }).catch(() => new Map());
  const summary = summarizeChangeOrders(existing.get(booking.id) || []);
  if (summary.pendingCount > 0) {
    return {
      ok: false,
      status: 409,
      error: 'There is already a change order waiting on this customer. Withdraw it or wait for their answer before sending another.',
      code: 'CHANGE_ORDER_ALREADY_PENDING',
    };
  }

  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHANGE_ORDER_APPROVAL_TTL_MS);

  const { data: created, error: insertErr } = await sb
    .from('booking_change_orders')
    .insert({
      booking_id: booking.id,
      description: cleanDescription,
      item_name: itemName ? String(itemName).trim().slice(0, 120) : null,
      subtotal_cents: priced.subtotalCents,
      tax_cents: priced.taxCents,
      total_cents: priced.totalCents,
      status: CHANGE_ORDER_STATUS.PENDING_CUSTOMER_APPROVAL,
      approval_token_hash: sha256(token),
      approval_expires_at: expiresAt.toISOString(),
      created_by: createdBy,
      requested_by_easer_id: requestedByEaserId || booking.assembler_id || null,
      booking_status_at_creation: booking.status,
    })
    .select('id, total_cents')
    .single();
  if (insertErr || !created) {
    console.error('Change order insert error:', insertErr);
    return { ok: false, status: 500, error: 'Could not save the change order. Nothing was sent to the customer.' };
  }

  await writeFinancialAudit(sb, {
    eventType: 'change_order_created',
    eventSource: createdBy === 'easer' ? 'easer_change_order' : 'owner_change_order',
    bookingId: booking.id,
    idempotencyKey: `change-order-create-${created.id}`,
    status: 'processed',
    metadata: { ref: booking.ref, changeOrderId: created.id, totalCents: created.total_cents },
  }).catch(() => {});

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'change_order_created',
    actor,
    description: activityDescription || `Additional work sent for customer approval — ${cleanDescription} (${money(priced.totalCents)})`,
  }).catch(() => {});

  const approvalUrl = `${SITE}/api/booking/change-order-approve?token=${encodeURIComponent(token)}`;
  const emailResult = await sendEmail({
    to: booking.customer_email,
    subject: changeOrderCustomerCopy({ beforeVisit: changeOrderBeforeVisit(booking.status) }).subject(booking.ref),
    html: buildApprovalEmail({ booking, description: cleanDescription, priced, approvalUrl, expiresAt }),
    replyTo: ownerEmail(),
    meta: {
      bookingId: booking.id,
      notificationType: 'change_order_approval',
      recipientType: 'customer',
      disableDedupe: true,
    },
  });

  await notifyCustomerApp(sb, booking.id, 'extra_work', { description: `${cleanDescription} (${money(priced.totalCents)})` });

  return { ok: true, created, priced, expiresAt, emailResult };
}

export function money(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

/**
 * The words a customer reads about a change order, in the email and on the
 * approval page (api/booking/change-order-approve.js). One place, two stages.
 *
 * Before the visit (CHANGE_ORDER_PRE_VISIT_BOOKING_STATUSES) nobody has been to
 * the home, so nothing was "found while working on your job", and the booking's
 * price is changing rather than work being added on the day (Article 16).
 * After the visit has begun, the words are the ones a pro on site means.
 */
export function changeOrderCustomerCopy({ beforeVisit = false } = {}) {
  if (beforeVisit) {
    return {
      subject: ref => `Approval needed for a change to your booking — ${ref}`,
      title: service => `A change to your ${service || 'booking'}`,
      opening: () => 'Before your appointment, your booking needs a change that adds to the price.',
      boxLabel: 'What changes',
      lineLabel: 'Price of the change',
      chargeLine: 'This is added to your booking total and charged to the card already on your booking, only when the job is finished.',
      pageChargeLine: 'Added to your booking total and charged to the card on your booking, only when the job is finished.',
      declineButton: 'Decline this change',
      declinedMessage: 'Nothing has been charged. We will be in touch about your booking.',
      approvedMessage: total => `The change to your booking is approved. ${total} is added to your booking total and charged to your card when the job is finished.`,
      alreadyApprovedMessage: (on = '') => `You approved this change to your booking${on}. Nothing further is needed. It is charged with your booking when the job is finished.`,
      alreadyDeclinedMessage: 'You previously declined this change to your booking. Nothing has been charged.',
      withdrawnMessage: 'This change to your booking was withdrawn. Nothing has been charged.',
    };
  }
  return {
    subject: ref => `Approval needed for additional work — ${ref}`,
    title: service => `Additional work on your ${service || 'booking'}`,
    opening: ({ assemblerName } = {}) => `while working on your job${assemblerName ? ` your pro, ${assemblerName},` : ' we'} found work that was not part of the original booking.`,
    boxLabel: 'Additional work',
    lineLabel: 'Additional work',
    chargeLine: 'This is charged to the card already on your booking, and only when the job is finished — exactly like the original amount. Your original booking total is unchanged.',
    pageChargeLine: 'Charged to the card on your booking, and only when the job is finished. Your original total is unchanged.',
    declineButton: 'No thanks — do not do this work',
    declinedMessage: 'Thanks — we have let the team know, and nothing has been charged. Your original booking is unchanged.',
    approvedMessage: total => `The additional work is approved. ${total} is charged to your card when the job is finished, along with your booking total.`,
    alreadyApprovedMessage: (on = '') => `You approved this additional work${on}. Nothing further is needed — it is charged with the job when the work is finished.`,
    alreadyDeclinedMessage: 'You previously declined this additional work. Nothing has been charged.',
    withdrawnMessage: 'This request for additional work was withdrawn. Nothing has been charged.',
  };
}

export function buildApprovalEmail({ booking, description, priced, approvalUrl, expiresAt, beforeVisit = changeOrderBeforeVisit(booking?.status) }) {
  const expires = expiresAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const copy = changeOrderCustomerCopy({ beforeVisit });
  const firstName = esc((booking.customer_name || '').split(' ')[0] || 'there');
  const opening = beforeVisit
    ? `Hi ${firstName}, ${esc(copy.opening())}`
    : `Hi ${firstName}, ${esc(copy.opening({ assemblerName: booking.assembler_name || '' }))}`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#1a1a1a">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
  <div style="background:#fff;border:1px solid #e4e4e7;border-radius:10px;overflow:hidden">
    <div style="padding:22px 24px;border-bottom:3px solid #00BFFF">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#0369a1">Approval needed</div>
      <div style="font-size:20px;font-weight:800;margin-top:6px">${esc(copy.title(booking.service))}</div>
    </div>
    <div style="padding:24px">
      <p style="margin:0 0 16px;font-size:15px;line-height:1.7;color:#52525b">${opening} <strong>Nothing has been charged</strong> — this only happens if you approve it.</p>

      <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:8px;margin-bottom:18px">
        <tr><td style="padding:14px 16px">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#71717a">${esc(copy.boxLabel)}</p>
          <p style="margin:0 0 14px;font-size:15px;color:#1a1a1a;line-height:1.6">${esc(description)}</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#52525b">
            <tr><td style="padding:3px 0">${esc(copy.lineLabel)}</td><td style="padding:3px 0;text-align:right">${money(priced.subtotalCents)}</td></tr>
            <tr><td style="padding:3px 0">Sales tax</td><td style="padding:3px 0;text-align:right">${money(priced.taxCents)}</td></tr>
            <tr><td style="padding:9px 0 0;border-top:1px solid #e4e4e7;font-weight:800;color:#1a1a1a">Added to your total</td><td style="padding:9px 0 0;border-top:1px solid #e4e4e7;text-align:right;font-weight:800;color:#1a1a1a">${money(priced.totalCents)}</td></tr>
          </table>
        </td></tr>
      </table>

      <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:#52525b">${esc(copy.chargeLine)}</p>

      <div style="text-align:center;margin:22px 0">
        <a href="${esc(approvalUrl)}" style="display:inline-block;background:#00BFFF;color:#fff;padding:14px 34px;border-radius:8px;text-decoration:none;font-size:16px;font-weight:700">Review &amp; approve ${money(priced.totalCents)}</a>
      </div>

      <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">If this does not look right, reply to this email and we will sort it out — do not approve it. This link expires on ${esc(expires)}.</p>
      <p style="margin:14px 0 0;font-size:13px;color:#71717a">Booking ${esc(booking.ref)}</p>
      ${EMAIL_SIGN_OFF_SLOT}
    </div>
  </div>
</div></body></html>`;
}

import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc } from '../_email.js';
import { logActivity } from './_activity.js';
import { formatAppointmentDateShort } from './_appt-date.js';
import { BOOKING_STATUS, computeBookingFinancialSummary, easerPayoutDueCents } from '../_source-of-truth.js';
import {
  deriveManualPayoutReadiness,
  hasVerifiedOfflineOwnerPayment,
} from '../owner/_finance-ledger.js';
import { verifyOwnerManualCustomerFundsForPayout } from '../owner/_manual-payment-truth.js';
import { loadCurrentCompletionEvidence } from './_completion-evidence.js';
import {
  releaseBookingFinancialOperation,
  reserveBookingFinancialOperation,
} from './_financial-operation.js';

const LOGO = 'https://www.assembleatease.com/images/logo.jpg';

/**
 * POST /api/booking/payout
 * Owner-only: record that an assembler was paid out for a completed job.
 * Body: { bookingId?, ref?, amount (cents), notes? }
 * Sends the assembler a payout confirmation email (#17).
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const payload = (req.body && typeof req.body === 'object') ? req.body : {};
  const { bookingId, ref, amount, notes, method } = payload;
  if (!bookingId && !ref) return res.status(400).json({ error: 'bookingId or ref is required' });

  const sb = getSupabase();

  let query = sb.from('bookings').select('*');
  if (bookingId) query = query.eq('id', bookingId);
  else query = query.eq('ref', ref);
  const { data: booking, error: fetchErr } = await query.single();

  if (fetchErr || !booking) return res.status(404).json({ error: 'Booking not found' });
  const completedPayout = booking.status === BOOKING_STATUS.COMPLETED;
  const cancellationPayout = booking.status === BOOKING_STATUS.CANCELLED
    && Number(booking.cancellation_easer_due_cents || 0) > 0;
  const ownerManualRefundAffected = booking.source === 'owner_manual'
    && booking.payment_status === 'offline_recorded'
    && Number(booking.refund_amount || 0) > 0;
  if (!completedPayout && !cancellationPayout) {
    return res.status(400).json({ error: 'Only completed jobs or fee-bearing cancellations can be paid out. Current status: ' + booking.status });
  }
  if (completedPayout && booking.return_visit_required === true) {
    return res.status(409).json({
      error: 'This booking still has an open return visit. Record the remaining work as complete before paying the Easer.',
      code: 'RETURN_VISIT_OPEN',
    });
  }
  if (!booking.assembler_id) {
    return res.status(400).json({ error: 'No assembler assigned to this booking' });
  }
  if (['paid', 'transferred'].includes(booking.payout_status)) {
    return res.status(409).json({ error: 'Payout already recorded for this booking.' });
  }
  if (booking.stripe_transfer_id) {
    return res.status(409).json({ error: 'A Stripe transfer already exists for this booking. Reconcile Stripe instead of recording a manual payout.' });
  }
  const disputeStatus = String(booking.stripe_dispute_status || '').toLowerCase();
  if (booking.stripe_dispute_id && !['won', 'warning_closed', 'prevented'].includes(disputeStatus)) {
    return res.status(409).json({
      error: 'Payout is blocked because Stripe reports a customer dispute on these funds. Resolve the dispute and financial review before paying the Easer.',
      code: 'STRIPE_DISPUTE_PAYOUT_HOLD',
    });
  }
  if (cancellationPayout) {
    if (booking.payment_status !== 'cancellation_fee_captured') {
      return res.status(409).json({ error: 'The customer cancellation fee must be captured before Easer cancellation earnings can be recorded.' });
    }
  } else if (booking.payment_status === 'captured') {
    // Standard completed-job payout path.
  } else if (ownerManualRefundAffected) {
    if (booking.payout_review_status !== 'approved_full') {
      return res.status(409).json({
        error: 'This owner booking has a customer refund. Review and approve the canonical Easer earnings before recording payment.',
        code: 'PAYOUT_REVIEW_REQUIRED',
      });
    }
  } else if (hasVerifiedOfflineOwnerPayment(booking)) {
    // A completed owner-entered job has no Stripe capture. Its audited
    // payment-collected fields are the server-side customer-funds truth.
  } else if (['partially_refunded', 'refunded'].includes(booking.payment_status)) {
    if (booking.payout_review_status !== 'approved_full') {
      return res.status(409).json({
        error: 'This booking has a customer refund. Review and approve the full Easer earnings before recording payment.',
        code: 'PAYOUT_REVIEW_REQUIRED',
      });
    }
  } else {
    const offlineOwnerBooking = booking.source === 'owner_manual'
      && booking.payment_status === 'offline_recorded';
    return res.status(409).json({
      error: offlineOwnerBooking
        ? 'Record the offline customer payment as collected before recording the Easer payout.'
        : 'Customer funds must be captured before an Easer payout can be recorded.',
      code: offlineOwnerBooking ? 'OFFLINE_PAYMENT_COLLECTION_REQUIRED' : 'CUSTOMER_FUNDS_NOT_CAPTURED',
    });
  }

  if (completedPayout && booking.source === 'owner_manual' && booking.payment_status === 'offline_recorded') {
    const fundsCheck = await verifyOwnerManualCustomerFundsForPayout({
      sb,
      booking,
      allowRefundedOriginalPayment: ownerManualRefundAffected
        && booking.payout_review_status === 'approved_full',
    });
    if (!fundsCheck.ok) {
      return res.status(409).json({
        error: fundsCheck.error,
        code: fundsCheck.code,
      });
    }
  }

  let hasEvidence = false;
  if (completedPayout) {
    const evidenceResult = await loadCurrentCompletionEvidence(sb, booking, {
      select: 'id, evidence_type, uploaded_by, uploaded_on_behalf_of, created_at',
      allowHistoricalOwnerManual: true,
      requireAllPhotos: Boolean(booking.evidence_requested_at),
      // Evidence the owner supplied FOR this Easer releases the payout. The
      // work is documented; who held the phone does not change that, and an
      // Easer who cannot upload must not strand their own money forever.
      acceptSuppliedOnBehalf: true,
    });
    if (evidenceResult.error) {
      console.error('Payout completion evidence lookup failed:', evidenceResult.error);
      return res.status(503).json({ error: 'Completion evidence could not be verified. Payout was not recorded.' });
    }
    hasEvidence = booking.evidence_requested_at
      ? evidenceResult.satisfied
      : !!evidenceResult.evidence;
  }
  if (booking.evidence_requested_at && !hasEvidence) {
    return res.status(409).json({ error: 'Payout blocked — a completion photo from the current assigned Easer, uploaded after work started, is required.' });
  }
  if (completedPayout && !hasEvidence) {
    console.warn(`[payout-no-evidence] ${booking.ref} — proceeding with no completion evidence on file`);
  }

  // Earnings + owner-funded bonus + approved reimbursement, decided once in
  // _source-of-truth.js. A cancellation payout carries neither: no job ran.
  const derivedDue = easerPayoutDueCents(booking);
  if (!derivedDue || derivedDue <= 0) return res.status(409).json({ error: 'Canonical Easer earnings are missing. Reconcile completion before payout.' });
  const readiness = deriveManualPayoutReadiness(booking, {
    owed: derivedDue,
    hasCurrentCompletionEvidence: !booking.evidence_requested_at || hasEvidence,
  });
  if (readiness.disposition !== 'pending') {
    return res.status(409).json({
      error: readiness.holdReasons[0] || 'This Easer earning is not currently ready for payout.',
      code: readiness.holdCodes[0] || 'PAYOUT_RECONCILIATION_REQUIRED',
      holdReasons: readiness.holdReasons,
    });
  }
  if (amount != null && Number.parseInt(amount, 10) !== derivedDue) {
    return res.status(409).json({
      error: `Payout amount is server-controlled and must equal $${(derivedDue / 100).toFixed(2)}. Record adjustments separately.`,
      code: 'PAYOUT_AMOUNT_MISMATCH',
    });
  }
  const payoutCents = derivedDue;
  const payoutMethod = String(method || 'manual').trim().toLowerCase();
  const payoutReference = String(notes || '').trim();
  const allowedManualMethods = new Set(['manual', 'ach', 'zelle', 'paypal', 'check']);
  if (!payoutReference) return res.status(400).json({ error: 'A bank confirmation ID, payment reference, or check number is required.' });
  if (!allowedManualMethods.has(payoutMethod)) {
    return res.status(400).json({ error: 'Payout method must be manual, ACH, Zelle, PayPal, or check.' });
  }
  if (booking.payout_mode_snapshot !== 'manual') {
    return res.status(409).json({
      error: booking.payout_mode_snapshot === 'stripe_connect'
        ? 'This earning was assigned to Stripe Connect and cannot be recorded as a manual payout.'
        // Migration 037 IS applied. This booking simply predates payout-mode
        // tracking, so the field is null. Sending the owner to re-run a
        // 3,500-line migration for a one-column gap is a cause we never
        // verified (Article 16) and costs them an afternoon.
        : 'This booking has no payout mode recorded, so neither rail owns it. Set payout_mode_snapshot to manual (you record the payment) or stripe_connect (the hourly transfer handles it), then pay it.',
      code: 'PAYOUT_MODE_RECONCILIATION_REQUIRED',
    });
  }
  const operationKey = `payout:manual:${booking.id}`;
  try {
    await reserveBookingFinancialOperation(sb, {
      bookingId: booking.id,
      operationKey,
      operationType: 'payout_manual',
      expectedStatuses: [booking.status],
      expectedAssemblerId: booking.assembler_id,
      expectedBooking: booking,
    });
  } catch (reservationError) {
    return res.status(reservationError.code === 'FINANCIAL_OPERATION_CONFLICT' ? 409 : 503).json({
      error: reservationError.message,
      code: reservationError.code,
    });
  }

  const payoutDisplay = `$${(payoutCents / 100).toFixed(2)}`;
  const platformRevenue = computeBookingFinancialSummary({
    amountChargedCents: booking.amount_charged || 0,
    totalPriceCents: booking.total_price || 0,
    giftCardAppliedCents: cancellationPayout ? 0 : (booking.gift_card_applied_cents || 0),
    refundAmountCents: booking.refund_amount || 0,
    taxAmountCents: cancellationPayout ? 0 : (booking.tax_amount || 0),
    stripeFeeCents: booking.stripe_fee,
    assemblerDueCents: payoutCents,
    payoutAmountCents: payoutCents,
  }).platformGrossCents;

  const { data: payoutRows, error: payoutErr } = await sb.rpc('record_booking_payout', {
    p_booking_id: booking.id,
    p_payout_amount_cents: payoutCents,
    p_notes: payoutReference,
    p_recorded_by: 'owner',
    p_payout_method: payoutMethod,
  });

  if (payoutErr) {
    console.error('Payout RPC error:', payoutErr);
    const reconciliation = await reconcileFailedPayoutWrite(sb, { booking, operationKey });
    if (reconciliation.committed) {
      return res.status(200).json({
        success: true,
        alreadyRecorded: true,
        bookingRef: booking.ref,
        payoutAmount: reconciliation.ledger.payout_amount,
        warning: 'The first response failed after the payout record committed. The existing ledger entry was returned.',
      });
    }
    if (reconciliation.released) {
      return res.status(503).json({
        error: 'The payout record did not commit. Its temporary lock was released; verify the external payment reference and retry safely.',
        code: 'PAYOUT_WRITE_RETRY_SAFE',
      });
    }
    return res.status(503).json({
      error: 'Payout state is ambiguous. Do not send another payment; review the booking and payout ledger before retrying.',
      code: 'PAYOUT_RECONCILIATION_REQUIRED',
    });
  }

  const payoutRecord = Array.isArray(payoutRows) ? payoutRows[0] : payoutRows;
  if (!payoutRecord) {
    const reconciliation = await reconcileFailedPayoutWrite(sb, { booking, operationKey });
    if (reconciliation.committed) {
      return res.status(200).json({
        success: true,
        alreadyRecorded: true,
        bookingRef: booking.ref,
        payoutAmount: reconciliation.ledger.payout_amount,
      });
    }
    return res.status(503).json({
      error: 'The payout recorder returned no ledger row. Review financial state before retrying.',
      code: 'PAYOUT_RECONCILIATION_REQUIRED',
    });
  }

  // Load assembler profile separately to avoid relational join drift.
  let assembler = null;
  if (booking.assembler_id) {
    const { data: assemblerProfile } = await sb
      .from('profiles')
      .select('id, full_name, email')
      .eq('id', booking.assembler_id)
      .maybeSingle();
    assembler = assemblerProfile || null;
  }

  // #17 — Send assembler payout notification email. The payout record remains
  // financial truth even if delivery fails, but the owner must see the failure.
  let notificationDelivered = null;
  let notificationError = null;
  if (assembler?.email) {
    try {
      await sendEmail({
        to: assembler.email,
        subject: cancellationPayout
          ? `Your payment is on the way — ${payoutDisplay}`
          : `Your payment is on the way — ${payoutDisplay} for ${booking.service}`,
        html: buildPayoutEmail({
          firstName: (assembler.full_name || 'there').split(' ')[0],
          ref: booking.ref,
          service: booking.service,
          date: booking.date,
          payoutDisplay,
          notes: payoutReference,
          method: payoutMethod,
          isCancellation: cancellationPayout,
        }),
        replyTo: ownerEmail(),
        meta: {
          bookingId: booking.id,
          notificationType: 'easer_payout_recorded',
          recipientType: 'easer',
          recipientUserId: booking.assembler_id,
          disableDedupe: true,
        },
      });
      notificationDelivered = true;
    } catch (e) {
      console.error('Payout email error:', e);
      notificationDelivered = false;
      notificationError = e.message || 'Payout email delivery failed';
    }
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'payout_recorded',
    actorType: 'owner',
    actorName: 'Owner',
    description: `Payout recorded: ${payoutDisplay} to ${assembler?.full_name || 'Easer'}${notes ? ' — ' + notes : ''}`,
    metadata: { payoutCents, platformRevenue, amountCharged: booking.amount_charged || 0 },
  });

  return res.status(200).json({
    success: true,
    bookingRef: payoutRecord.booking_ref || booking.ref,
    assemblerId: payoutRecord.assembler_id || booking.assembler_id,
    payoutAmount: payoutRecord.payout_amount || payoutCents,
    platformRevenue: payoutRecord.platform_revenue ?? platformRevenue,
    amountCharged: payoutRecord.amount_charged || booking.amount_charged || 0,
    hasEvidence,
    notificationDelivered,
    notificationError,
  });
}

async function reconcileFailedPayoutWrite(sb, { booking, operationKey }) {
  const [{ data: ledger, error: ledgerError }, { data: current, error: bookingError }] = await Promise.all([
    sb.from('payout_ledger')
      .select('booking_id, payout_amount, recorded_at, payout_method, payout_notes')
      .eq('booking_id', booking.id)
      .maybeSingle(),
    sb.from('bookings')
      .select('id, payout_status, payout_amount, financial_operation_key, financial_operation_type')
      .eq('id', booking.id)
      .maybeSingle(),
  ]);

  if (!ledgerError && !bookingError && ledger && current?.payout_status === 'paid') {
    return { committed: true, ledger, current, released: false };
  }

  if (!ledgerError && !bookingError && !ledger
      && current?.payout_status === 'pending'
      && current.financial_operation_key === operationKey
      && current.financial_operation_type === 'payout_manual') {
    try {
      const released = await releaseBookingFinancialOperation(sb, {
        bookingId: booking.id,
        operationKey,
      });
      return { committed: false, ledger: null, current, released };
    } catch (releaseError) {
      console.error('Payout reservation release error:', releaseError);
    }
  }

  if (ledgerError) console.error('Payout reconciliation ledger error:', ledgerError);
  if (bookingError) console.error('Payout reconciliation booking error:', bookingError);
  return { committed: false, ledger: ledger || null, current: current || null, released: false };
}

/**
 * The payout email an Easer receives.
 *
 * viaStripeConnect covers the automated rail (api/cron/release-payouts.js),
 * which created transfers and told the Easer NOTHING — sendEmail was imported
 * there and never called. Rule 10 says an Easer must always know when and how
 * they get paid; "money silently appeared in your bank days later" is not that.
 *
 * delayDays is read from the Easer's own Stripe account rather than hardcoded,
 * because the schedule belongs to Stripe and can differ per account. When it
 * cannot be read the copy stays deliberately non-specific instead of inventing
 * a number (Article 16).
 */
/**
 * When the money should actually land in the Easer's bank.
 *
 * A pro planning around money needs a DATE, not a duration. The date is
 * money needs a DATE, and working it out from a delay figure is our job rather
 * than theirs.
 *
 * Stripe's delay_days counts business days, so weekends are skipped. This is an
 * ESTIMATE and is always labelled as one: the real arrival_date only exists once
 * Stripe creates the bank payout, which happens after the transfer. Presenting
 * an estimate as a promise is the failure mode to avoid — a pro who was told
 * Tuesday and paid Thursday trusts the next number less.
 *
 * @returns {Date|null} null when the schedule is unknown, so callers fall back
 *                      to non-specific wording rather than inventing a day.
 */
export function expectedPayoutArrival(fromDate, delayDays) {
  const days = Number(delayDays);
  if (delayDays == null || !Number.isFinite(days) || days <= 0) return null;
  const start = fromDate instanceof Date ? new Date(fromDate.getTime()) : new Date(fromDate);
  if (Number.isNaN(start.getTime())) return null;

  const d = new Date(start.getTime());
  let remaining = Math.round(days);
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) remaining -= 1;   // skip Sat/Sun
  }
  return d;
}

export function formatPayoutArrival(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

export function buildPayoutEmail({
  firstName, ref, service, date, payoutDisplay, notes, method,
  isCancellation = false, viaStripeConnect = false, delayDays = null, arrivalAt = null,
}) {
  // Presentation only: keep the supplied amount and settlement-based arrival.
  // A Connect transfer is processing, never proof of a completed bank payout.
  const arrival = arrivalAt instanceof Date ? arrivalAt
    : (arrivalAt ? new Date(arrivalAt) : null);
  const arrivalLabel = formatPayoutArrival(arrival);
  const bankTiming = arrivalLabel
    ? `Expected in your bank account by <strong>${esc(arrivalLabel)}</strong>.`
    : 'It will arrive based on your payout schedule.';
  const howPaid = method && method !== 'manual' ? `by ${esc(method)}` : 'through your selected payout method';
  const intro = viaStripeConnect
    ? 'Your payment is processing.'
    : `Your payment was sent ${howPaid}. If it does not arrive shortly, reply to this email.`;
  const status = viaStripeConnect ? 'Processing' : 'Sent';
  const payoutUrl = 'https://www.assembleatease.com/assembler/payouts';
  // Legacy callers supply "your job" when the service was not selected. Do not
  // dress a placeholder up as a service. The booking reference still identifies it.
  const hasService = service && !/^your job$/i.test(String(service).trim());
  const detail = (label, value) => `<tr><td style="padding:13px 0;border-bottom:1px solid #e5e7eb;color:#64748b;font-size:13px;line-height:1.5;vertical-align:top;width:104px">${esc(label)}</td><td style="padding:13px 0 13px 14px;border-bottom:1px solid #e5e7eb;color:#0f172a;font-size:14px;line-height:1.5;text-align:right;overflow-wrap:anywhere;word-break:break-word">${esc(value)}</td></tr>`;
  const rows = [
    hasService ? detail('Service', service) : '',
    date ? detail(isCancellation ? 'Booking date' : 'Job date', formatAppointmentDateShort(date)) : '',
    ref ? detail('Booking', ref) : '',
    notes ? detail('Payment reference', notes) : '',
  ].join('');
  const preheader = viaStripeConnect
    ? (arrivalLabel ? `Your payout is processing. Expected arrival: ${arrivalLabel}.` : 'Your payout is processing. View the latest details in your account.')
    : 'Your payout has been sent. View the details in your account.';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Your payout update | AssembleAtEase</title>
<style>
  @media only screen and (max-width:480px){.payout-wrap{padding:16px 10px!important}.payout-content{padding:28px 22px!important}.payout-title{font-size:26px!important}.payout-amount{font-size:46px!important}.payout-brand-note{display:none!important}}
</style></head>
<body style="margin:0;padding:0;background:#f3f6f8;font-family:Arial,Helvetica,sans-serif;color:#0f172a;-webkit-text-size-adjust:100%">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f6f8"><tr><td class="payout-wrap" align="center" style="padding:32px 16px">
<!--[if mso]><table role="presentation" width="580" align="center"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px;margin:0 auto">
  <tr><td style="padding:0 4px 20px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="38" style="vertical-align:middle"><img src="${LOGO}" alt="" width="32" height="32" style="display:block;border:0;border-radius:50%"/></td>
      <td style="font-size:18px;font-weight:700;letter-spacing:-0.5px;color:#0f172a">AssembleAtEase</td>
      <td class="payout-brand-note" align="right" style="font-size:10px;font-weight:700;letter-spacing:1.5px;color:#64748b">EASER PAYOUT</td>
    </tr></table>
  </td></tr>
  <tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-top:3px solid #00BFFF;border-radius:12px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="payout-content" style="padding:36px 36px 30px">
      <p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:#64748b">Hi ${esc(firstName || 'there')},</p>
      <h1 class="payout-title" style="margin:0;font-size:29px;line-height:1.2;letter-spacing:-0.8px;font-weight:700;color:#0f172a">Your payout is on the way.</h1>
      <p style="margin:12px 0 0;font-size:15px;line-height:1.6;color:#475569">${intro}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px"><tr><td align="center" style="padding:26px 14px 24px;background:#f0f9ff;border:1px solid #dbeaf1;border-radius:10px">
        <p style="margin:0 0 10px;font-size:10px;line-height:1.5;font-weight:700;letter-spacing:1.8px;color:#475569">PAYOUT AMOUNT</p>
        <p class="payout-amount" style="margin:0;font-size:52px;line-height:1.1;letter-spacing:-2px;font-weight:700;color:#0f172a">${esc(payoutDisplay)}</p>
        <p style="margin:12px 0 0;font-size:12px;line-height:1.5;color:#075985;font-weight:700">${status}</p>
      </td></tr></table>
      ${viaStripeConnect ? `<p style="margin:18px 8px 0;text-align:center;font-size:14px;line-height:1.65;color:#475569">${bankTiming}</p>` : ''}
      ${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;table-layout:fixed">${rows}</table>` : ''}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px"><tr><td align="center" bgcolor="#00BFFF" style="background:#00BFFF;border-radius:7px;mso-padding-alt:16px 24px">
        <a href="${payoutUrl}" style="display:block;padding:16px 24px;border:1px solid #00BFFF;border-radius:7px;color:#082f49;text-decoration:none;font-size:14px;line-height:1.3;font-weight:700;mso-padding-alt:0">View payout details</a>
      </td></tr></table>
      ${viaStripeConnect ? '<p style="margin:14px 0 0;text-align:center;font-size:12px;line-height:1.6;color:#64748b">Instant payout may be available on your Payouts page.</p>' : ''}
      <p style="margin:26px 0 0;font-size:13px;line-height:1.7;color:#64748b;text-align:center">Need help? <a href="mailto:service@assembleatease.com" style="color:#0f172a;text-decoration:underline">Contact AssembleAtEase</a>.</p>
    </td></tr></table>
  </td></tr>
  <tr><td align="center" style="padding:22px 16px 0;font-size:11px;line-height:1.8;color:#64748b">
    AssembleAtEase LLC &bull; Serving Texas<br/>
    <a href="https://www.assembleatease.com" style="color:#64748b;text-decoration:underline">assembleatease.com</a> &bull; (979) 232-5139<br/>
    <a href="https://www.assembleatease.com/contact?subject=Email+Preferences" style="color:#64748b;text-decoration:underline">Manage non-essential email preferences</a>
  </td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

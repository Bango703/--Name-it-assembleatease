import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc } from '../_email.js';
import { logActivity } from './_activity.js';
import { BOOKING_STATUS, computeBookingFinancialSummary, easerPayoutDueCents } from '../_source-of-truth.js';
import { payoutPauseBlock } from '../_payout-pause.js';
import { addBankBusinessDays, isoDay } from '../_bank-holidays.js';
import {
  deriveManualPayoutReadiness,
  hasVerifiedOfflineOwnerPayment,
} from '../owner/_finance-ledger.js';
import { verifyOwnerManualCustomerFundsForPayout } from '../owner/_manual-payment-truth.js';
import { loadCurrentCompletionEvidence } from './_completion-evidence.js';
import { loadPayoutRouteHolds } from './_payout-route-hold.js';
import { loadCrew } from './_crew.js';
import { perProRouteApplies } from './_crew-payout-route.js';
import { recordCrewPayout } from '../owner/_crew-payout.js';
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
  const { bookingId, ref, amount, notes, method, easerId } = payload;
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
  const pauseBlock = payoutPauseBlock(booking);
  if (pauseBlock) return res.status(409).json(pauseBlock);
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
  // A job with a helper is paid one pro at a time (api/owner/crew.js
  // record_payout); this path pays only the lead's share and would mark the
  // whole job paid. A failed read holds rather than guesses.
  const routeHolds = completedPayout
    ? ((await loadPayoutRouteHolds(sb, [booking])).get(booking.id) || [])
    : [];
  // One manual record per pro (P0 CREW-PAYOUT-ROUTE): naming the pro records
  // that pro through the same record as the crew panel's Pay, with its own
  // ledger row, amount and gates (api/owner/_crew-payout.js). Without a pro
  // the job stays held, with the reason below.
  if (completedPayout && easerId && perProRouteApplies(routeHolds)) {
    let crew;
    try {
      crew = (await loadCrew([booking.id], { sb, strict: true })).get(booking.id) || [];
    } catch (crewError) {
      console.error('Payout crew read failed:', crewError?.message || crewError);
      return res.status(503).json({ error: 'The crew on this job could not be read, so nothing was recorded. Try again in a minute.', code: 'CREW_UNAVAILABLE' });
    }
    const { data: payee } = await sb.from('profiles').select('id, full_name, email').eq('id', easerId).maybeSingle();
    const recorded = await recordCrewPayout(sb, {
      booking,
      crew,
      easerId,
      method: String(method || 'manual').trim().toLowerCase(),
      notes,
      easer: payee || null,
    });
    if (!recorded.ok) {
      return res.status(recorded.status || 409).json({ error: recorded.error, code: recorded.code, holdReasons: recorded.holdReasons || undefined });
    }
    return res.status(200).json({
      success: true,
      perPro: true,
      alreadyRecorded: recorded.alreadyRecorded === true,
      bookingRef: booking.ref,
      assemblerId: easerId,
      payoutAmount: recorded.amountCents,
      role: recorded.role || null,
      bookingPayoutStatus: recorded.bookingPayoutStatus ?? null,
      notificationDelivered: recorded.emailDelivered ?? null,
    });
  }
  const readiness = deriveManualPayoutReadiness(booking, {
    owed: derivedDue,
    hasCurrentCompletionEvidence: !booking.evidence_requested_at || hasEvidence,
    routeHolds,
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
 * A pro planning around money needs a DATE, not a duration, and working it
 * out from a delay figure is our job rather than theirs.
 *
 * Stripe's delay_days counts business days for a US account, so weekends and
 * bank holidays are skipped. The holidays are the Federal Reserve's, from the
 * one calendar in api/_bank-holidays.js: a 2-day delay from Wed Dec 23, 2026
 * passes Christmas and the weekend and lands Mon Dec 28, not Fri Dec 25. The
 * time of day of fromDate is kept. This is an ESTIMATE and is always labelled
 * as one: the real arrival_date only exists once Stripe creates the bank
 * payout, which happens after the transfer. Presenting an estimate as a
 * promise is the failure mode to avoid — a pro who was told Tuesday and paid
 * Thursday trusts the next number less.
 *
 * @returns {Date|null} null when the schedule is unknown, so callers fall back
 *                      to non-specific wording rather than inventing a day.
 */
export function expectedPayoutArrival(fromDate, delayDays) {
  const days = Number(delayDays);
  if (delayDays == null || !Number.isFinite(days) || days <= 0) return null;
  const start = fromDate instanceof Date ? new Date(fromDate.getTime()) : new Date(fromDate);
  if (Number.isNaN(start.getTime())) return null;

  let startDay;
  let arrivalDay;
  try {
    startDay = isoDay(start);
    arrivalDay = addBankBusinessDays(startDay, Math.round(days));
  } catch {
    return null;   // a year the bank calendar does not cover: no date rather than a guessed one
  }
  return new Date(start.getTime() + (Date.parse(arrivalDay) - Date.parse(startDay)));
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
  instantPayoutOffered = false,
}) {
  const methodLabel = viaStripeConnect
    ? 'Stripe'
    : (method && method !== 'manual' ? method : 'manual payout');
  const howPaid = method && method !== 'manual' ? `by ${esc(method)}` : 'through your selected payout method';
  const headline = `Your payment is on the way, ${esc(firstName)}.`;

  // Number(null) is 0 and 0 is finite, so a missing schedule would render
  // "about 0 business days" — the same trap that once made a null coordinate
  // read as a 3,000km distance. Check for absence before converting.
  // The caller computes this from when the customer's payment SETTLES, not
  // from now(). Recomputing here reintroduced the exact error this was built
  // to remove: the cron said Friday and the email said Tuesday, about the
  // same payout. One value, computed once, passed in.
  const arrival = arrivalAt instanceof Date ? arrivalAt
    : (arrivalAt ? new Date(arrivalAt) : null);
  const arrivalLabel = formatPayoutArrival(arrival);
  const bankTiming = arrivalLabel
    ? `Expected in your bank account by <strong>${esc(arrivalLabel)}</strong>.`
    : 'It will arrive based on your payout schedule.';

  const intro = viaStripeConnect
    ? `Your payment is processing. ${bankTiming}`
    : `Your payment was sent ${howPaid}. If it does not arrive shortly, reply to this email.`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:1px solid #e4e4e7"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="44" height="44" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 0;font-size:17px;font-weight:700;color:#1a1a1a">AssembleAtEase</p>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:32px 24px 24px">
    <p style="margin:0 0 8px;font-size:24px;font-weight:700;color:#1a1a1a">${headline}</p>
    <p style="margin:0 0 20px;font-size:15px;color:#52525b;line-height:1.7">${intro}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;margin-bottom:20px"><tr><td style="padding:18px 20px">
      <p style="margin:0 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#166534">Payment Amount</p>
      <p style="margin:0;font-size:26px;font-weight:700;color:#065f46">${esc(payoutDisplay)}</p>
    </td></tr></table>
    ${viaStripeConnect && instantPayoutOffered === true ? `<p style="margin:0 0 20px;font-size:14px;color:#52525b;line-height:1.6">Need it sooner? Instant payout may be available from your <a href="https://www.assembleatease.com/assembler/payouts" style="color:#0099CC;font-weight:600">Payouts page</a>.</p>` : ''}
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:14px">
      <table width="100%">
        <tr><td style="padding:6px 0;color:#71717a;width:110px;border-bottom:1px solid #f0f0f0">Reference</td><td style="padding:6px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${esc(ref)}</td></tr>
        <tr><td style="padding:6px 0;color:#71717a;border-bottom:1px solid #f0f0f0">Service</td><td style="padding:6px 0;border-bottom:1px solid #f0f0f0">${esc(service)}</td></tr>
        <tr><td style="padding:6px 0;color:#71717a">${isCancellation ? 'Booking date' : 'Date'}</td><td style="padding:6px 0">${esc(date || (isCancellation ? 'Cancelled booking' : 'Completed'))}</td></tr>
        <tr><td style="padding:6px 0;color:#71717a">Method</td><td style="padding:6px 0">${esc(methodLabel)}</td></tr>
        ${notes ? `<tr><td style="padding:6px 0;color:#71717a;vertical-align:top">Notes</td><td style="padding:6px 0">${esc(notes)}</td></tr>` : ''}
      </table>
    </td></tr></table>
    <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions about your payment? Reach us at <a href="mailto:service@assembleatease.com" style="color:#00BFFF">service@assembleatease.com</a> — we're happy to help.</p>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:16px 24px;text-align:center;font-size:11px;color:#a1a1aa">
    AssembleAtEase &bull; Texas Professional Network &bull; <a href="mailto:service@assembleatease.com" style="color:#71717a">service@assembleatease.com</a>
  </td></tr></table>
</div></body></html>`;
}

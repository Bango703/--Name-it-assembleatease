import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { logCron } from './_cron-logger.js';
import { logActivity } from '../booking/_activity.js';
import { classifyPendingExpiry } from '../booking/_pending-payment-recovery.js';
import { expirePendingBooking, STALE_DAYS } from '../booking/_pending-expiry.js';
import { chicagoTodayIso, formatAppointmentDate } from '../booking/_appt-date.js';
import { BOOKING_PAYMENT_METHOD, normalizeBookingPaymentMethod } from '../booking/_payment-method.js';
import { DISPATCH_EXCLUSION_REASONS, writeDispatchExclusion } from '../booking/_dispatch-exclusions.js';

// STALE_DAYS (7): a pending request still waiting a week after it was made closes.
const ACCEPT_HOURS = 24;    // auto-cancel assigned bookings not accepted within 24 hours

// The payment line of the reassignment email, by what the booking actually
// has: a Klarna payment in place, a card saved for a later visit (no hold
// yet), or a card hold in place. Anything else (an owner-recorded cash or
// Zelle job, a hold that has not gone through, a failed one) has no
// payment this email can vouch for, so the line is left out ('').
export function reassignmentPaymentLine(booking = {}) {
  const method = normalizeBookingPaymentMethod(booking.payment_method_type);
  const status = String(booking.payment_status || '');
  if (method === BOOKING_PAYMENT_METHOD.KLARNA) return status === 'authorized' ? 'Your Klarna payment is unchanged.' : '';
  if (method !== BOOKING_PAYMENT_METHOD.CARD) return '';
  if (status === 'card_saved') return 'Your saved card is unchanged. Nothing has been charged.';
  if (status === 'authorized') return 'The hold on your card is unchanged. You are charged after the work is done.';
  return '';
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const t = Date.now();
  const sb = getSupabase();

  // ── 1. Cancel confirmed bookings where assembler has not accepted within 24 hours ──
  const acceptCutoff = new Date(Date.now() - ACCEPT_HOURS * 3600000).toISOString();
  const { data: unaccepted, error: unacceptedError } = await sb
    .from('bookings')
    .select('*')
    .eq('status', 'confirmed')
    .is('assembler_accepted_at', null)
    .lt('assigned_at', acceptCutoff)
    // A test booking (the App Review job) is never offered to real Easers, so
    // releasing it helps no one and leaves the reviewer with nothing to accept.
    .eq('is_test_booking', false)
    .limit(20);
  if (unacceptedError) {
    console.error('Stale-booking unaccepted lookup error:', unacceptedError);
    await logCron('stale-booking', { status: 'error', error: unacceptedError.message, duration: Date.now() - t });
    return res.status(500).json({ error: 'Unaccepted booking lookup failed' });
  }

  let autoRequeued = 0;
  let requeueFailures = 0;
  for (const b of unaccepted || []) {
    try {
      // Keep the customer booking confirmed while removing the stale assignment.
      let requeueQuery = sb.from('bookings').update({
        status: 'confirmed',
        pipeline_stage: 'confirmed',
        assembler_id: null,
        assembler_name: null,
        assembler_tier: null,
        assembler_accepted_at: null,
        assigned_at: null,
        assignment_token: null,
        dispatch_token: null,
        dispatch_status: 'manual_required',
        needs_manual_dispatch: true,
        dispatch_paused: true,
        decline_reason: null,
        declined_at: null,
        easer_fee_snapshot_easer_id: null,
        easer_fee_pct_snapshot: null,
        easer_estimated_due_snapshot: null,
        easer_fee_snapshot_at: null,
      })
        .eq('id', b.id)
        .eq('status', 'confirmed')
        .eq('assigned_at', b.assigned_at)
        .is('assembler_accepted_at', null)
        .is('financial_operation_key', null)
        .is('financial_operation_type', null);
      requeueQuery = b.assembler_id
        ? requeueQuery.eq('assembler_id', b.assembler_id)
        : requeueQuery.is('assembler_id', null);
      requeueQuery = b.assignment_token
        ? requeueQuery.eq('assignment_token', b.assignment_token)
        : requeueQuery.is('assignment_token', null);
      const { data: requeuedRows, error: requeueError } = await requeueQuery.select('id');
      if (requeueError) {
        requeueFailures++;
        console.error(`Auto-requeue update failed for ${b.ref}:`, requeueError);
        continue;
      }
      if (!requeuedRows?.length) {
        console.warn(`Auto-requeue skipped for ${b.ref}: booking state changed.`);
        continue;
      }

      const activityResult = await logActivity(sb, {
        bookingId: b.id,
        eventType: 'dispatch_manual_required',
        actorType: 'system',
        actorName: 'stale-booking',
        description: `${b.ref} requires manual reassignment after the Easer did not accept within ${ACCEPT_HOURS} hours`,
        metadata: { previousEaserId: b.assembler_id || null, assignedAt: b.assigned_at || null },
      });
      if (!activityResult.ok) console.error(`Auto-requeue timeline failed for ${b.ref}:`, activityResult.error);
      // The Easer did not take the owner's assignment: the job is not offered
      // to them again by any path (api/booking/_dispatch-exclusions.js). The
      // owner can allow them again from the booking. Never blocks the requeue.
      if (b.assembler_id) {
        await writeDispatchExclusion(sb, {
          bookingId: b.id, easerId: b.assembler_id, reason: DISPATCH_EXCLUSION_REASONS.DECLINED_ASSIGNMENT,
          createdBy: 'system', note: `No answer within ${ACCEPT_HOURS} hours`,
        });
      }

      // Notify owner to reassign
      await sendEmail({
        to: ownerEmail(),
        subject: `Action Required: Booking ${b.ref} needs reassignment`,
        html: `<p>Booking <strong>${esc(b.ref)}</strong> (${esc(b.service)} for ${esc(b.customer_name)}) was not accepted by the assigned assembler within 24 hours.</p>
<p>The customer booking remains confirmed and is now flagged for manual reassignment. Please log in and assign a replacement as soon as possible.</p>
<p>Job date: <strong>${esc(formatAppointmentDate(b.date))}</strong> at ${esc(b.time)}</p>`,
        replyTo: ownerEmail(),
        meta: { bookingId: b.id, notificationType: 'booking_needs_reassignment', recipientType: 'owner' },
      });

      // Reassure customer there is no disruption
      const paymentLine = reassignmentPaymentLine(b);
      await sendEmail({
        to: b.customer_email,
        subject: `Update on your booking — ${esc(b.ref)}`,
        html: `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 8px;font-size:18px;font-weight:700">Hi ${esc((b.customer_name||'').split(' ')[0])},</p>
    <p style="margin:0 0 16px;font-size:14px;color:#52525b;line-height:1.6">We're making a quick adjustment to your upcoming booking (<strong>${esc(b.ref)}</strong>) and are assigning a new Easer. Your appointment date and time remain unchanged.</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;margin-bottom:20px"><tr><td style="padding:14px 18px;font-size:13px;color:#166534;line-height:1.6">
      Your booking is still confirmed.<br/>We will email you once your new Easer is set.${paymentLine ? `<br/>${paymentLine}` : ''}
    </td></tr></table>
    <p style="margin:0;font-size:13px;color:#71717a">Questions? Reply to this email or call us at (979) 232-5139.</p>
  </td></tr></table>
</div></body></html>`,
        replyTo: ownerEmail(),
        meta: { bookingId: b.id, notificationType: 'booking_reassignment_notice', recipientType: 'customer' },
      });

      autoRequeued++;
    } catch (err) {
      console.error('Auto-requeue error for ' + b.ref + ':', err);
    }
  }

  // ── 2. Expire pending requests only after their exact payment state is safe ──
  const cutoff = new Date(Date.now() - STALE_DAYS * 86400000).toISOString();
  const nowIso = new Date().toISOString();
  const [staleCreatedRes, expiredQuoteRes, passedCheckoutRes] = await Promise.all([
    sb.from('bookings').select('*')
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .order('created_at', { ascending: true })
      .limit(50),
    sb.from('bookings').select('*')
      .eq('status', 'pending')
      .in('payment_status', ['quote_pending_approval', 'quote_authorization_pending'])
      .lte('quote_expires_at', nowIso)
      .order('quote_expires_at', { ascending: true })
      .limit(50),
    // Backstop for the checkout follow-up, which closes these within ten
    // minutes of the appointment: an unfinished checkout dated today or earlier.
    sb.from('bookings').select('*')
      .eq('status', 'pending')
      .in('payment_status', ['pending', 'failed'])
      .lte('date', chicagoTodayIso())
      .order('date', { ascending: true })
      .limit(50),
  ]);

  if (staleCreatedRes.error || expiredQuoteRes.error || passedCheckoutRes.error) {
    const queryError = staleCreatedRes.error || expiredQuoteRes.error || passedCheckoutRes.error;
    console.error('Stale booking cron error:', queryError);
    await logCron('stale-booking', { status: 'error', error: queryError.message, duration: Date.now() - t });
    return res.status(500).json({ error: 'Query failed' });
  }

  const bookingMap = new Map();
  [...(staleCreatedRes.data || []), ...(expiredQuoteRes.data || []), ...(passedCheckoutRes.data || [])]
    .forEach(booking => bookingMap.set(booking.id, booking));
  const bookings = [...bookingMap.values()]
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  if (!bookings || !bookings.length) {
    await logCron('stale-booking', {
      status: requeueFailures ? 'error' : 'ok',
      records: autoRequeued,
      error: requeueFailures ? `${requeueFailures} auto-requeue update(s) failed` : null,
      duration: Date.now() - t,
    });
    if (requeueFailures) {
      return res.status(500).json({ error: 'Some unaccepted bookings could not be requeued', declined: 0, autoRequeued, requeueFailures });
    }
    return res.status(200).json({ declined: 0, autoRequeued, requeueFailures: 0, message: 'No stale bookings' });
  }

  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  let declined = 0;
  const declinedBookings = [];
  const reconciliationIssues = [];

  for (const b of bookings) {
    const expiry = classifyPendingExpiry(b, {
      nowMs: Date.now(),
      staleBeforeMs: Date.parse(cutoff),
    });
    if (!expiry.eligible) {
      if (expiry.requiresReconciliation) reconciliationIssues.push({ booking: b, reason: expiry.reason });
      continue;
    }
    const outcome = await expirePendingBooking(sb, b, { expiry, stripe, actorName: 'stale-booking' });
    if (outcome.expired) {
      declined++;
      declinedBookings.push(b);
    } else if (outcome.issue) {
      reconciliationIssues.push(outcome.issue);
    }
  }

  // Notify owner summary
  if (declined > 0) {
    try {
      await sendEmail({
        to: ownerEmail(),
        subject: 'Expired ' + declined + ' stale pending request(s)',
        html: '<p>' + declined + ' pending request(s) were expired only after external payment state was cleared or verified absent.</p><p>Refs: ' + declinedBookings.map(function(b){return esc(b.ref)}).join(', ') + '</p>',
        replyTo: ownerEmail(),
        meta: { notificationType: 'stale_booking_summary', recipientType: 'owner' },
      });
    } catch (e) {
      console.error('Owner notification error:', e);
    }
  }

  if (reconciliationIssues.length > 0) {
    await sendEmail({
      to: ownerEmail(),
      subject: `Action required - ${reconciliationIssues.length} pending payment state(s) need review`,
      html: `<p>The stale-booking job left these records unchanged because Stripe or database truth was not safe to expire:</p><ul>${reconciliationIssues.map(issue => `<li><strong>${esc(issue.booking.ref)}</strong>: ${esc(issue.reason)}${issue.stripeStatus ? ` (${esc(issue.stripeStatus)})` : ''}</li>`).join('')}</ul><p>Review Stripe and the booking timeline before changing status.</p>`,
      replyTo: ownerEmail(),
      meta: { notificationType: 'stale_payment_reconciliation', recipientType: 'owner' },
    }).catch(error => console.error('Owner reconciliation email failed:', error?.message || error));
  }

  const cronFailed = requeueFailures > 0 || reconciliationIssues.length > 0;
  const cronError = [
    requeueFailures ? `${requeueFailures} auto-requeue update(s) failed` : null,
    reconciliationIssues.length ? `${reconciliationIssues.length} pending payment state(s) require reconciliation` : null,
  ].filter(Boolean).join('; ') || null;
  await logCron('stale-booking', {
    status: cronFailed ? 'error' : 'ok',
    records: declined + autoRequeued,
    error: cronError,
    duration: Date.now() - t,
  });
  if (cronFailed) {
    return res.status(500).json({
      error: cronError,
      declined,
      total: bookings.length,
      autoRequeued,
      requeueFailures,
      reconciliationRequired: reconciliationIssues.length,
    });
  }
  return res.status(200).json({ declined, total: bookings.length, autoRequeued, requeueFailures: 0, reconciliationRequired: 0 });
}

import { randomUUID } from 'crypto';
import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, buildStatusEmail, ownerEmail, esc, formatAddress } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { appointmentTimestampMs, formatAppointmentDate } from '../booking/_appt-date.js';
import { validateBookingWindowDate } from '../booking/_booking-window.js';
import { parseServiceLocation } from '../_booking-location.js';
import { isQuoteAwaitingPrice } from '../booking/_quote-state.js';
import { ownerScheduleEditLock } from './_schedule-edit-lock.js';
import { ARRIVAL_FIX_RESET } from '../_geocode.js';

const SITE = process.env.PUBLIC_SITE_URL || 'https://www.assembleatease.com';

function whereExact(query, column, value) {
  return value == null ? query.is(column, null) : query.eq(column, value);
}

function hasBookingPaymentState(booking) {
  // A custom quote waiting for a price holds and charges nothing (since
  // 2026-10-21 it is saved as payment_status 'not_required'). Its address and
  // service can still be corrected before it is priced.
  if (isQuoteAwaitingPrice(booking) && !booking.stripe_payment_intent_id && !(Number(booking.amount_charged || 0) > 0)) return false;
  return Boolean(
    booking.stripe_payment_intent_id
    || booking.stripe_deposit_intent_id
    || booking.stripe_balance_payment_intent_id
    || booking.payment_authorized_at
    || Number(booking.amount_charged || 0) > 0
    || ![null, '', 'pending', 'pending_payment', 'quote_pending_approval', 'failed'].includes(booking.payment_status),
  );
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const { bookingId, date, time, address, service, notifyCustomer, totalPrice, quoteNote } = req.body;
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });

  let detailsProvided = Object.prototype.hasOwnProperty.call(req.body || {}, 'details');
  let nextDetails = null;
  if (detailsProvided) {
    if (req.body.details !== null && typeof req.body.details !== 'string') {
      return res.status(400).json({ error: 'Job details must be text.' });
    }
    nextDetails = String(req.body.details || '').trim().replace(/\s+/g, ' ').slice(0, 2000) || null;
  }

  const sb = getSupabase();
  const { data: booking, error: fetchErr } = await sb
    .from('bookings').select('*').eq('id', bookingId).single();

  if (fetchErr || !booking) return res.status(404).json({ error: 'Booking not found' });
  const recordOnlyOwnerManual = booking.source === 'owner_manual' && booking.status === 'completed';
  if (['cancelled', 'declined', 'refunded'].includes(booking.status)) {
    return res.status(400).json({ error: 'Cannot edit a ' + booking.status + ' booking' });
  }
  if (booking.status === 'completed' && !recordOnlyOwnerManual) {
    return res.status(400).json({ error: 'Cannot edit a completed booking' });
  }
  if (['en_route', 'arrived', 'in_progress'].includes(booking.status)) {
    return res.status(409).json({
      error: 'This booking is already in active service. Contact the customer and Easer before creating a replacement booking.',
      code: 'BOOKING_WORK_ALREADY_STARTED',
    });
  }
  if (booking.financial_operation_key || booking.financial_operation_type || booking.financial_operation_started_at) {
    return res.status(409).json({
      error: 'A payment, cancellation, completion, or payout operation is in progress. Wait for it to finish before editing the booking.',
      code: 'FINANCIAL_OPERATION_IN_PROGRESS',
    });
  }
  if (booking.financial_reconciliation_required_at || booking.cancellation_reconciliation_required_at) {
    return res.status(409).json({
      error: 'This booking needs payment or cancellation reconciliation before it can be edited.',
      code: 'BOOKING_RECONCILIATION_REQUIRED',
    });
  }

  if (typeof totalPrice === 'number') {
    if (booking.stripe_payment_intent_id
        || ['authorized', 'captured', 'partially_refunded', 'refunded', 'cancellation_fee_captured'].includes(booking.payment_status)) {
      return res.status(409).json({
        error: 'Price is locked because Stripe already has financial state for this booking. Cancel/release the authorization and create a new booking if the scope changed.',
        code: 'PRICE_LOCKED_AFTER_PAYMENT',
      });
    }
    return res.status(409).json({
      error: 'Prices cannot be edited directly. Use the quote approval workflow so the customer sees and approves the exact subtotal, tax, total, and cancellation terms.',
      code: 'CUSTOMER_QUOTE_APPROVAL_REQUIRED',
    });
  }

  const serviceChanged = Boolean(service && service !== booking.service);
  const addressChanged = Boolean(address && address !== booking.address);
  if (booking.rebooked_from_booking_id && (serviceChanged || addressChanged)) {
    return res.status(409).json({
      error: 'The service and address are locked on a replacement appointment because they determine price, tax, and payment terms. Cancel this replacement and rebook again if the scope or location changed.',
      code: 'REBOOK_SCOPE_LOCKED',
    });
  }
  const assignmentExists = Boolean(booking.assembler_id || booking.assigned_at || booking.assembler_accepted_at);
  if (!recordOnlyOwnerManual && (serviceChanged || addressChanged) && (hasBookingPaymentState(booking) || assignmentExists)) {
    return res.status(409).json({
      error: 'Service and address are locked after payment or Easer assignment. Use the customer-approved quote or replacement-booking workflow for scope changes.',
      code: 'BOOKING_SCOPE_LOCKED',
    });
  }

  // The stored service location follows the address: dispatch places a job
  // by it first (api/booking/_dispatch-internal.js bookingLocation). A new
  // address must carry its ZIP, or the job could be offered anywhere in Texas.
  let nextLocation = null;
  if (addressChanged) {
    nextLocation = parseServiceLocation({ address });
    if (!nextLocation.zip) {
      return res.status(400).json({ error: 'Include the ZIP code at the end of the new address, for example "123 Main St, Austin, TX 78701".', code: 'ADDRESS_ZIP_REQUIRED' });
    }
  }

  const updates = {};
  if (date)    updates.date    = date;
  if (time)    updates.time    = time;
  if (address) updates.address = address;
  if (nextLocation) {
    // Written only where the booking row carries these columns.
    if (Object.prototype.hasOwnProperty.call(booking, 'service_zip')) updates.service_zip = nextLocation.zip;
    if (Object.prototype.hasOwnProperty.call(booking, 'service_city')) updates.service_city = nextLocation.city || null;
    if (Object.prototype.hasOwnProperty.call(booking, 'service_state')) updates.service_state = nextLocation.state || null;
  }
  if (service) updates.service = service;
  const detailsChanged = detailsProvided && nextDetails !== (booking.details || null);
  if (detailsChanged) updates.details = nextDetails;

  if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update' });

  // A material change to a custom quote's scope (service, address or job
  // details) invalidates what was priced for the old scope (contract
  // invariants 6 and 8): Easer prices asked for it are closed and must be asked
  // again, and a quote already with the customer stops working so the old
  // price cannot be approved for a different job. The owner resends it.
  const scopeChanged = serviceChanged || addressChanged || detailsChanged;
  const has = column => Object.prototype.hasOwnProperty.call(booking, column);
  const easerPricesAsked = scopeChanged && has('quote_offers_requested_at') && Boolean(booking.quote_offers_requested_at || booking.selected_quote_offer_id);
  if (easerPricesAsked) {
    updates.quote_offers_requested_at = null;
    if (has('quote_offer_scope')) updates.quote_offer_scope = null;
    if (booking.selected_quote_offer_id) {
      Object.assign(updates, { selected_quote_offer_id: null, preferred_easer_ids: null });
      for (const column of ['quote_offer_fee_pct', 'quote_offer_earnings_cents', 'quote_offer_crew_size']) if (has(column)) updates[column] = null;
    }
  }
  const sentQuoteInvalidated = scopeChanged && booking.payment_status === 'quote_pending_approval' && Boolean(booking.quote_token_hash);
  if (sentQuoteInvalidated) updates.quote_token_hash = null;

  const scheduleChanged = Boolean(
    (date && date !== booking.date)
    || (time && time !== booking.time),
  );
  // A held payment covers one date (a card hold ends, a Klarna payment ends).
  // Move to a New Time (api/booking/reschedule.js) checks the new date against
  // it and releases or keeps the hold; editing the fields here checked nothing.
  // The rule and its sentence live in ./_schedule-edit-lock.js, which the Edit
  // dialog renders from the bookings list, so the two cannot disagree.
  const scheduleLock = scheduleChanged ? ownerScheduleEditLock(booking) : null;
  if (scheduleLock) {
    return res.status(409).json({ error: scheduleLock.message, code: scheduleLock.code });
  }
  if (scheduleChanged && booking.rebooked_from_booking_id) {
    const nextDate = date || booking.date;
    const nextTime = time || booking.time;
    const dateWindow = validateBookingWindowDate(nextDate);
    const appointmentMs = appointmentTimestampMs(nextDate, nextTime);
    if (!dateWindow.ok || appointmentMs == null || appointmentMs <= Date.now()) {
      return res.status(400).json({
        error: 'Choose a valid future appointment within the current 30-day booking window.',
        code: !dateWindow.ok ? dateWindow.code : 'REBOOK_APPOINTMENT_INVALID',
      });
    }
  }
  if (scheduleChanged
      && booking.rebooked_from_booking_id
      && booking.status === 'pending'
      && booking.payment_status === 'pending'
      && booking.stripe_payment_intent_id) {
    return res.status(409).json({
      error: 'The customer already opened this rebooking payment link, so its appointment details are locked to the linked authorization. Cancel this replacement and create a new rebooking if the schedule changed.',
      code: 'REBOOK_SCHEDULE_LOCKED_AFTER_PAYMENT_STARTED',
    });
  }
  const easerReconfirmationRequired = Boolean(!recordOnlyOwnerManual && scheduleChanged && booking.assembler_id);
  const nextAssignmentToken = easerReconfirmationRequired ? randomUUID() : booking.assignment_token;
  const currentDispatchAttempt = Number(booking.dispatch_attempt || 0);
  if (!recordOnlyOwnerManual && scheduleChanged && booking.status === 'confirmed'
      && (!Number.isInteger(currentDispatchAttempt) || currentDispatchAttempt < 0)) {
    return res.status(503).json({ error: 'Dispatch state is invalid. Reconcile this booking before changing its schedule.' });
  }
  if (!recordOnlyOwnerManual && scheduleChanged) {
    updates.reminder_sent = false;
    if (booking.status === 'confirmed') {
      updates.dispatch_attempt = currentDispatchAttempt + 1;
      updates.dispatch_token = null;
      if (!booking.assembler_id) updates.dispatch_status = null;
    }
  }
  if (easerReconfirmationRequired) {
    Object.assign(updates, {
      assembler_accepted_at: null,
      assignment_token: nextAssignmentToken,
      assigned_at: new Date().toISOString(),
      dispatch_status: 'reconfirmation_required',
      pipeline_stage: 'confirmed',
      dispatch_paused: true,
      needs_manual_dispatch: false,
      en_route_at: null,
      checked_in_at: null,
      job_started_at: null,
      ...ARRIVAL_FIX_RESET,
    });
  }

  let updateQuery = sb.from('bookings').update(updates)
    .eq('id', bookingId)
    .eq('status', booking.status)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null);
  for (const [column, value] of [
    ['date', booking.date],
    ['time', booking.time],
    ['address', booking.address],
    ['service', booking.service],
    ['details', booking.details],
    ['payment_status', booking.payment_status],
    ['stripe_payment_intent_id', booking.stripe_payment_intent_id],
    ['stripe_deposit_intent_id', booking.stripe_deposit_intent_id],
    ['stripe_balance_payment_intent_id', booking.stripe_balance_payment_intent_id],
    ['assembler_id', booking.assembler_id],
    ['assembler_accepted_at', booking.assembler_accepted_at],
    ['assigned_at', booking.assigned_at],
    ['assignment_token', booking.assignment_token],
    ['dispatch_status', booking.dispatch_status],
    ['dispatch_attempt', booking.dispatch_attempt],
    ['dispatch_paused', booking.dispatch_paused],
    ['needs_manual_dispatch', booking.needs_manual_dispatch],
    ['reminder_sent', booking.reminder_sent],
  ]) {
    updateQuery = whereExact(updateQuery, column, value);
  }
  const { error: updateErr, data: updatedRows } = await updateQuery.select('id');
  if (updateErr || !updatedRows?.length) {
    console.error('Edit booking error:', updateErr);
    return res.status(409).json({ error: 'Booking state changed before this edit could be saved. Refresh and try again.' });
  }

  let quoteOffersClosed = 0;
  if (easerPricesAsked) {
    const closedAt = new Date().toISOString();
    const { data: closedOffers, error: closeOffersError } = await sb.from('quote_price_offers')
      .update({ status: 'closed', decided_at: closedAt, updated_at: closedAt })
      .eq('booking_id', booking.id)
      .in('status', ['invited', 'submitted', 'selected'])
      .select('id');
    if (closeOffersError) console.error('Edit booking quote offer close error:', closeOffersError);
    quoteOffersClosed = closedOffers?.length || 0;
    await logActivity(sb, {
      bookingId: booking.id, eventType: 'quote_offers_closed_scope_changed', actorType: 'owner', actorName: 'owner',
      description: `The job changed, so ${quoteOffersClosed} Easer price request${quoteOffersClosed === 1 ? '' : 's'} for the old scope ${quoteOffersClosed === 1 ? 'was' : 'were'} closed. Ask Easers again for the new scope.`,
      metadata: { quoteOffersClosed, serviceChanged, addressChanged, detailsChanged },
    });
  }
  if (sentQuoteInvalidated) {
    await logActivity(sb, {
      bookingId: booking.id, eventType: 'quote_link_invalidated_scope_changed', actorType: 'owner', actorName: 'owner',
      description: 'The job changed after the quote was sent, so the customer\'s approval link stopped working. Resend the quote for the new scope.',
      metadata: { serviceChanged, addressChanged, detailsChanged },
    });
  }

  let dispatchOfferCleanupFailed = false;
  if (!recordOnlyOwnerManual && scheduleChanged && booking.status === 'confirmed') {
    const { error: offerCleanupError } = await sb.from('dispatch_offers')
      .update({ offer_status: 'cancelled' })
      .eq('booking_id', booking.id)
      .eq('offer_status', 'sent');
    dispatchOfferCleanupFailed = Boolean(offerCleanupError);
    if (offerCleanupError) console.error('Edit booking dispatch offer cleanup error:', offerCleanupError);
  }

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'owner_booking_updated',
    actorType: 'owner',
    actorName: 'owner',
    description: scheduleChanged
      ? `Owner moved booking ${booking.ref} from ${booking.date || 'no date'} ${booking.time || ''} to ${updates.date || booking.date} ${updates.time || booking.time}${detailsChanged ? ', updated job details' : ''} and reset schedule dispatch state`.replace(/\s+/g, ' ')
      : `Owner updated booking ${booking.ref}${detailsChanged ? ' job details' : ''}`,
    metadata: {
      updates: Object.keys(updates),
      // The appointment before and after, so the timeline, the Easer's
      // "moved from" line and later questions can read what changed.
      ...(scheduleChanged ? { oldDate: booking.date || null, oldTime: booking.time || null, newDate: updates.date || booking.date, newTime: updates.time || booking.time } : {}),
      detailsChanged,
      easerReconfirmationRequired,
      dispatchOfferCleanupFailed,
    },
  });

  const notificationFailures = [];

  // Honor an explicit opt-out; older callers that omit the preference still
  // notify for schedule changes. Easer reconfirmation remains independent.
  const shouldNotifyCustomer = notifyCustomer !== false && Boolean(notifyCustomer || scheduleChanged);
  if (!recordOnlyOwnerManual && shouldNotifyCustomer && booking.customer_email) {
    try {
      // Quote notification — when a price is being set for the first time
      const isQuote = typeof totalPrice === 'number' && totalPrice > 0 && (!booking.total_price || booking.total_price === 0);

      if (isQuote) {
        const quoteDollars = (totalPrice / 100).toFixed(2);
        const html = buildStatusEmail({
          customerName: booking.customer_name,
          ref: booking.ref,
          status: 'QUOTE READY',
          statusColor: '#92400e',
          statusBg: '#fef3c7',
          headline: `Your custom quote is ready, ${esc(booking.customer_name)}!`,
          bodyHtml: `
            <p style="margin:0 0 12px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">Your Quote</p>
            <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin-bottom:20px">
              <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a;width:140px">Service</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${esc(booking.service)}</td></tr>
              <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Date</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-weight:700">${esc(booking.date ? formatAppointmentDate(booking.date) : 'TBD')}</td></tr>
              <tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;color:#71717a">Address</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0">${esc(booking.address ? formatAddress(booking.address) : 'TBD')}</td></tr>
              <tr><td style="padding:10px 0;color:#71717a">Quote Total</td><td style="padding:10px 0;font-weight:800;font-size:18px;color:#065f46">$${esc(quoteDollars)}</td></tr>
            </table>
            ${quoteNote ? `<table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:16px"><tr><td style="padding:14px 18px;font-size:13px;color:#52525b;line-height:1.6">${esc(quoteNote)}</td></tr></table>` : ''}
            <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions? Reply to this email or call us at (979) 232-5139.</p>`,
        });
        const customerResult = await sendEmail({
          to: booking.customer_email,
          subject: `Your quote is ready — ${booking.ref}`,
          html,
          replyTo: ownerEmail(),
          meta: { bookingId: booking.id, notificationType: 'owner_booking_update_customer', recipientType: 'customer', disableDedupe: true },
        });
        if (!customerResult?.ok) notificationFailures.push({ recipient: 'customer', error: customerResult?.error || 'Delivery failed' });
      } else {
        const changed = [];
        if (date && date !== booking.date) changed.push('Date updated to <strong>' + esc(formatAppointmentDate(date)) + '</strong>');
        if (time && time !== booking.time) changed.push('Time updated to <strong>' + esc(time) + '</strong>');
        if (address && address !== booking.address) changed.push('Address updated to <strong>' + esc(formatAddress(address)) + '</strong>');
        if (service && service !== booking.service) changed.push('Service updated to <strong>' + esc(service) + '</strong>');
        if (typeof totalPrice === 'number' && totalPrice !== booking.total_price) {
          changed.push('Price updated to <strong>$' + (totalPrice / 100).toFixed(2) + '</strong>');
        }

        if (changed.length) {
          const html = buildStatusEmail({
            customerName: booking.customer_name,
            ref: booking.ref,
            status: 'UPDATED',
            statusColor: '#1e40af',
            statusBg: '#dbeafe',
            headline: 'Your booking has been updated.',
            bodyHtml: `<p style="margin:0 0 16px;font-size:14px;color:#52525b;line-height:1.7">We've made the following changes to your booking:</p>
              <ul style="margin:0 0 20px;padding-left:1.25rem;font-size:14px;color:#52525b;line-height:1.9">${changed.map(c => '<li>' + c + '</li>').join('')}</ul>
              <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions? Reply to this email or call us at (979) 232-5139.</p>`,
          });
          const customerResult = await sendEmail({
            to: booking.customer_email,
            subject: 'Your booking has been updated — ' + booking.ref,
            html,
            replyTo: ownerEmail(),
            meta: { bookingId: booking.id, notificationType: 'owner_booking_update_customer', recipientType: 'customer', disableDedupe: true },
          });
          if (!customerResult?.ok) notificationFailures.push({ recipient: 'customer', error: customerResult?.error || 'Delivery failed' });
        }
      }
    } catch (e) {
      console.error('Edit booking notify error:', e);
      notificationFailures.push({ recipient: 'customer', error: e?.message || String(e) });
    }
  } else if (!recordOnlyOwnerManual && shouldNotifyCustomer && scheduleChanged && !booking.customer_email) {
    notificationFailures.push({ recipient: 'customer', error: 'Customer email is missing' });
  }

  if (!recordOnlyOwnerManual && easerReconfirmationRequired) {
    const { data: easer, error: easerLookupError } = await sb.from('profiles')
      .select('email, full_name')
      .eq('id', booking.assembler_id)
      .maybeSingle();
    if (easerLookupError || !easer?.email) {
      notificationFailures.push({ recipient: 'easer', error: easerLookupError?.message || 'Assigned Easer email is missing' });
    } else {
      const acceptUrl = `${SITE}/assembler/my-assignments?accept=${booking.id}&token=${encodeURIComponent(nextAssignmentToken)}`;
      const easerResult = await sendEmail({
        to: easer.email,
        subject: `Action required: job schedule changed - ${booking.ref}`,
        replyTo: ownerEmail(),
        html: `<p>Hi ${esc((easer.full_name || '').split(' ')[0] || 'there')},</p>
          <p>Booking <strong>${esc(booking.ref)}</strong> is now scheduled for <strong>${esc(formatAppointmentDate(updates.date || booking.date))}</strong> at <strong>${esc(updates.time || booking.time)}</strong>.</p>
          <p>Review the updated schedule and accept it before starting travel.</p>
          ${detailsChanged && nextDetails ? `<p><strong>Updated job details:</strong> ${esc(nextDetails)}</p>` : ''}
          <p><a href="${esc(acceptUrl)}">Review and accept the updated job</a></p>`,
        meta: { bookingId: booking.id, notificationType: 'owner_edit_easer_reconfirmation', recipientType: 'easer', recipientUserId: booking.assembler_id, disableDedupe: true },
      }).catch(error => ({ ok: false, error: error?.message || String(error) }));
      if (!easerResult?.ok) notificationFailures.push({ recipient: 'easer', error: easerResult?.error || 'Delivery failed' });
    }
  }

  if (!recordOnlyOwnerManual && detailsChanged && booking.assembler_id && !easerReconfirmationRequired) {
    const { data: easer, error: easerLookupError } = await sb.from('profiles')
      .select('email, full_name')
      .eq('id', booking.assembler_id)
      .maybeSingle();
    if (easerLookupError || !easer?.email) {
      notificationFailures.push({ recipient: 'easer', error: easerLookupError?.message || 'Assigned Easer email is missing' });
    } else {
      const easerResult = await sendEmail({
        to: easer.email,
        subject: `Updated job details — ${booking.ref}`,
        replyTo: ownerEmail(),
        html: `<p>Hi ${esc((easer.full_name || '').split(' ')[0] || 'there')},</p>
          <p>The job details for your assigned booking <strong>${esc(booking.ref)}</strong> have been updated. Your assignment, appointment time, and agreed price are unchanged.</p>
          ${nextDetails ? `<p><strong>Current job details:</strong> ${esc(nextDetails)}</p>` : '<p>The job details have been cleared.</p>'}
          <p>Review the current details in your Easer dashboard before starting the job.</p>`,
        meta: { bookingId: booking.id, notificationType: 'owner_edit_easer_details', recipientType: 'easer', recipientUserId: booking.assembler_id, disableDedupe: true },
      }).catch(error => ({ ok: false, error: error?.message || String(error) }));
      if (!easerResult?.ok) notificationFailures.push({ recipient: 'easer', error: easerResult?.error || 'Delivery failed' });
    }
  }

  if (dispatchOfferCleanupFailed) {
    notificationFailures.push({ recipient: 'dispatch', error: 'Old offers are invalid but could not be marked cancelled; owner review is required.' });
  }
  if (notificationFailures.length) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'owner_booking_update_notification_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: 'Booking changes were saved, but one or more follow-up actions need owner review',
      metadata: { notificationFailures },
    });
  }

  console.log(JSON.stringify({ audit: true, action: 'edit_booking', actor: 'owner', bookingId, updates, timestamp: new Date().toISOString() }));
  return res.status(200).json({
    ok: true,
    detailsChanged,
    easerReconfirmationRequired,
    dispatchOfferCleanupFailed,
    notificationFailures,
    recordOnlyOwnerManual,
    quoteOffersClosed,
    quoteResendRequired: sentQuoteInvalidated,
  });
}

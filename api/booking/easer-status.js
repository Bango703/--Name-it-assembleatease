import { getSupabase } from '../_supabase.js';
import { requireAssignedWorkEaser, respondWithEaserAccessError } from '../_easer-access.js';
import { sendEmail, ownerEmail, esc, buildStatusEmail, formatAddress } from '../_email.js';
import { sendSms } from '../_sms.js';
import { formatSlotShort } from './_appt-date.js';
import { logActivity } from './_activity.js';
import { evaluateEaserAppointmentGate } from './_appointment-gates.js';
import { evaluateAuthorizationWindow, AUTHORIZATION_WINDOW } from './_authorization-window.js';
import {
  geocodeAddress,
  distanceMetres,
  locationConsentOk,
  normalizeAccuracyM,
  ARRIVAL_FIX_RESET,
  LOCATION_CONSENT_FIELDS,
} from '../_geocode.js';
import {
  BOOKING_STATUS,
  EASER_STAGE,
  ACTIVE_BOOKING_STATUSES,
  TERMINAL_BOOKING_STATUSES,
  isBookingPaymentReadyForDispatch,
} from '../_source-of-truth.js';
import { getTransitionError } from './_workflow-engine.js';
import { guestManageUrl } from '../_payment-security.js';
import { isOfflineLiveFlow } from '../_owner-easer.js';
import { notifyCustomerApp } from '../_customer-push.js';
import { endEnRouteLocation, enRouteConsentOnRecord } from '../_en-route-location.js';

const STAGES = {
  [EASER_STAGE.EN_ROUTE]:    { status: BOOKING_STATUS.EN_ROUTE,    field: 'en_route_at',    label: 'On the way' },
  [EASER_STAGE.ARRIVED]:     { status: BOOKING_STATUS.ARRIVED,     field: 'checked_in_at',  label: 'Arrived' },
  [EASER_STAGE.IN_PROGRESS]: { status: BOOKING_STATUS.IN_PROGRESS, field: 'job_started_at', label: 'Job started' },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const sb = getSupabase();
  const access = await requireAssignedWorkEaser(req, { supabase: sb });
  if (!access.ok) return respondWithEaserAccessError(res, access);
  const { user, profile } = access;

  const { bookingId, stage, lat, lng, accuracy } = req.body;
  if (!bookingId || !stage) return res.status(400).json({ error: 'bookingId and stage required' });
  if (!STAGES[stage]) return res.status(400).json({ error: 'Invalid stage. Use: en_route, arrived, in_progress' });

  const { data: booking } = await sb.from('bookings').select('*').eq('id', bookingId).single();

  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  // Status stays with the LEAD, deliberately: en_route/arrived/in_progress drive
  // customer notifications and the completion path, and two people advancing one
  // job races. But a helper IS on this booking, so "Not your booking" would be a
  // lie — say the real reason instead (Article 16).
  if (booking.assembler_id !== user.id) {
    const { data: crewRow } = await sb
      .from('booking_crew')
      .select('role')
      .eq('booking_id', booking.id)
      .eq('easer_id', user.id)
      .eq('role', 'helper')
      .is('removed_at', null)
      .maybeSingle();
    return res.status(403).json({
      error: crewRow
        ? `${booking.assembler_name || 'The lead Easer'} leads this job and updates its status. You can still message and upload photos.`
        : 'Not your booking',
      code: crewRow ? 'CREW_NOT_LEAD' : 'NOT_ASSIGNED',
    });
  }
  if (!booking.assembler_accepted_at) {
    return res.status(409).json({ error: 'Accept this assignment before updating the job status.' });
  }

  // Hard-block terminal states — completed/cancelled bookings must never be updated
  if (TERMINAL_BOOKING_STATUSES.includes(booking.status)) {
    return res.status(400).json({ error: `Cannot update a ${booking.status} booking` });
  }
  if (!ACTIVE_BOOKING_STATUSES.includes(booking.status)) {
    return res.status(400).json({ error: 'Booking is not in an updatable state' });
  }
  if (booking.financial_operation_key) {
    return res.status(409).json({
      error: 'This job is temporarily unavailable for updates. Refresh and try again.',
      code: 'FINANCIAL_OPERATION_IN_PROGRESS',
    });
  }
  // Exception: the owner working the live flow on their own offline job. The
  // payment is collected offline by the owner, so there is no Stripe hold to
  // clear. booking.assembler_id === user.id is already proven above.
  const ownerEaserLiveManual = await isOfflineLiveFlow(sb, booking, profile);
  if (!ownerEaserLiveManual && !isBookingPaymentReadyForDispatch(booking)) {
    return res.status(409).json({
      error: 'This job is temporarily on hold. Do not travel to or start it until the status changes.',
      code: 'DISPATCH_PAYMENT_NOT_VERIFIED',
    });
  }

  const { status, field, label } = STAGES[stage];
  if (booking.status === status && booking[field]) {
    return res.status(200).json({ ok: true, stage, label, alreadyUpdated: true });
  }
  if (booking.status === status && !booking[field]) {
    return res.status(409).json({ error: 'This job status could not be confirmed. Refresh and contact support if it continues.' });
  }
  const transitionErr = getTransitionError(booking.status, status);
  if (transitionErr) return res.status(400).json({ error: transitionErr });
  const appointmentDate = booking.return_visit_required ? booking.return_visit_date : booking.date;
  const appointmentTime = booking.return_visit_required ? booking.return_visit_time : booking.time;
  const appointmentGate = evaluateEaserAppointmentGate({
    date: appointmentDate,
    time: appointmentTime,
    stage,
  });
  if (!appointmentGate.allowed) {
    return res.status(409).json(appointmentGate);
  }

  // ── Payment readiness gate ────────────────────────────────────────────────
  // A job must not start on a hold that will be dead before it finishes. That
  // is exactly what happened to AAE-DVSNHXE4OO: a Visa merchant-initiated
  // authorization is valid 4 days 18 hours, the job was 5 days out, and nobody
  // found out until capture failed on completed work.
  //
  // Only blocks when we KNOW the hold cannot cover the job. An unrecorded
  // deadline — every booking authorized before the deadline was stored — raises
  // the flag for the owner and the renewal monitor, but does not strand an Easer
  // on a doorstep over a value we simply never wrote down.
  if (stage === EASER_STAGE.EN_ROUTE) {
    const paymentWindow = evaluateAuthorizationWindow(booking);
    const knownBad = paymentWindow.reason === AUTHORIZATION_WINDOW.EXPIRES_BEFORE_COMPLETION
      || paymentWindow.reason === AUTHORIZATION_WINDOW.ALREADY_EXPIRED;
    if (knownBad) {
      await logActivity(sb, {
        bookingId,
        eventType: 'payment_action_required',
        actorType: 'system',
        actorName: 'Payment readiness',
        description: `Start blocked: the customer's payment will not still be valid when this job finishes (${paymentWindow.reason}).`,
        metadata: { reason: paymentWindow.reason, deadline: paymentWindow.deadline != null ? new Date(paymentWindow.deadline).toISOString() : null },
      });
      return res.status(409).json({
        error: 'This job cannot start yet. The customer needs to update their payment method first — we have let the office know.',
        code: 'PAYMENT_ACTION_REQUIRED',
      });
    }
  }
  const now = new Date().toISOString();

  // Primary update: status + pipeline_stage + timestamp field
  const update = { status, pipeline_stage: stage, [field]: now };

  // ── Arrival verification ──────────────────────────────────────────────────
  // Optional, consented, and captured only at the moment the Easer says they are
  // on site. Never a gate: GPS fails indoors, in stairwells and in garages —
  // the places furniture actually gets assembled — so a missing or poor fix
  // records no location and the check-in proceeds exactly as before.
  //
  // Deliberately arrival only. A continuous trail would be behavioural control
  // over an independent contractor, which is a worker-classification risk; a
  // single stamp against a contracted milestone is not. The optional location
  // an Easer may share on the way lives in api/_en-route-location.js (latest
  // point only, ended at Arrived below); this handler still reads a location
  // only at arrival.
  //
  // Each check-in stands on its own fix. Reassigning or rescheduling a job
  // clears the fix with checked_in_at (ARRIVAL_FIX_RESET); clearing it here too
  // means a row written before that cannot lend its distance to this check-in.
  if (stage === EASER_STAGE.ARRIVED) {
    Object.assign(update, ARRIVAL_FIX_RESET);
  }
  if (stage === EASER_STAGE.ARRIVED && lat != null && lng != null) {
    const easerLat = Number(lat);
    const easerLng = Number(lng);
    if (Number.isFinite(easerLat) && Number.isFinite(easerLng)) {
      // The browser's own permission dialog IS the consent moment: the Easer was
      // asked in plain terms and tapped Allow, and coordinates only reach this
      // handler when they did. Record that the first time it happens — without
      // this, locationConsentOk() gates a consent nothing could ever grant, and
      // the feature stays permanently off.
      //
      // A refusal is NOT recorded here, deliberately. The browser sends nothing
      // whether the Easer declined or simply had no signal in a stairwell, and
      // the two are indistinguishable from the server. Writing "declined" on a
      // dead GPS fix would be asserting something unverified (Article 16).
      //
      // Consent is read here, not from the access profile: that projection has
      // no location columns, so the check read nothing, every fix re-stamped the
      // consent date, and a recorded refusal was never seen. A failed read
      // records no location: consent we cannot read is not consent.
      let consent = null;
      try {
        const { data, error } = await sb.from('profiles')
          .select(LOCATION_CONSENT_FIELDS.join(', '))
          .eq('id', user.id)
          .maybeSingle();
        if (error) console.error('[easer-status] consent read failed:', error.message || error);
        else consent = data || null;
      } catch (e) {
        console.error('[easer-status] consent read failed:', e?.message || e);
      }
      if (consent && !consent.location_consent_at && !consent.location_declined_at) {
        try {
          // Only the first grant is stamped; a consent already on record keeps its date.
          // An Easer who shares on the way gave the phone's permission in that sheet.
          const source = (await enRouteConsentOnRecord(sb, user.id)) ? 'granted_with_en_route_sharing' : 'granted_at_checkin';
          const { error } = await sb.from('profiles')
            .update({
              location_consent_at: now,
              location_consent_source: source,
            })
            .eq('id', user.id)
            .is('location_consent_at', null);
          if (error) console.error('[easer-status] consent write failed:', error.message || error);
          else consent = { ...consent, location_consent_at: now };
        } catch (e) {
          console.error('[easer-status] consent write failed:', e?.message || e);
        }
      }

      if (consent && locationConsentOk(consent)) {
        update.arrived_lat = easerLat;
        update.arrived_lng = easerLng;
        update.arrived_accuracy_m = normalizeAccuracyM(accuracy);
        update.arrived_location_source = 'browser_geolocation';

        // Geocode the address once and cache it, so this costs nothing on every
        // later check-in and a changed address cannot leave stale coordinates.
        let siteLat = booking.service_lat;
        let siteLng = booking.service_lng;
        if (siteLat == null || siteLng == null) {
          const geo = await geocodeAddress(booking.address);
          if (geo.ok) {
            siteLat = geo.lat;
            siteLng = geo.lng;
            update.service_lat = geo.lat;
            update.service_lng = geo.lng;
            update.service_geocoded_at = now;
            update.service_geocode_source = geo.source;
          }
        }
        const metres = distanceMetres(easerLat, easerLng, siteLat, siteLng);
        if (metres != null) update.arrived_distance_m = metres;
      }
    }
  }
  let updateQuery = sb.from('bookings')
    .update(update)
    .eq('id', bookingId)
    .eq('assembler_id', user.id)
    .eq('status', booking.status)
    .eq('payment_status', booking.payment_status)
    .eq('date', booking.date)
    .eq('time', booking.time)
    .is('financial_operation_key', null);
  if (booking.return_visit_required) {
    updateQuery = updateQuery
      .eq('return_visit_required', true)
      .eq('return_visit_date', booking.return_visit_date);
    updateQuery = booking.return_visit_time == null
      ? updateQuery.is('return_visit_time', null)
      : updateQuery.eq('return_visit_time', booking.return_visit_time);
  } else {
    updateQuery = updateQuery.eq('return_visit_required', false);
  }
  const { data: updatedRows, error: updateErr } = await updateQuery.select('id');
  if (updateErr || !updatedRows?.length) {
    return res.status(409).json({ error: 'Job status changed before this update. Refresh and try again.' });
  }

  // Arrived ends an on-the-way location share. After the status write, as its
  // own statement, and fail-open: it can never block or undo a check-in.
  if (stage === EASER_STAGE.ARRIVED) await endEnRouteLocation(sb, { bookingId, reason: 'arrived', actor: 'easer' });

  const easerFirstName = (booking.assembler_name || 'Your Easer').split(' ')[0];
  const customerFirstName = (booking.customer_name || 'there').split(' ')[0];

  // Log activity
  await logActivity(sb, { bookingId, eventType: stage, actorType: 'easer', actorId: user.id, actorName: booking.assembler_name || 'Easer', description: `${booking.assembler_name || 'Easer'} — ${label}` });

  // Notify owner
  const ownerNotice = await sendEmail({
    to: ownerEmail(),
    subject: `${label} — ${esc(booking.ref)} · ${esc(booking.service)}`,
    html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:1.5rem"><p style="font-size:1.1rem;font-weight:700;color:#00BFFF">${label}</p><p><strong>${esc(booking.assembler_name||'Easer')}</strong> — ${esc(booking.service)}<br>Customer: ${esc(booking.customer_name)}<br>Address: ${esc(formatAddress(booking.address))}</p><p><a href="https://www.assembleatease.com/owner/" style="color:#00BFFF">View Dashboard</a></p></div>`,
    meta: { bookingId, notificationType: stage, recipientType: 'owner' },
  }).catch(err => ({ ok: false, error: err?.message || String(err) }));

  // Notify customer at key stages — same branded template as every other email,
  // with a Track button and (while the pro is inbound) a way to reach us.
  // Auto-populating link: carries ref + email (and the mutation token when still
  // valid) so one tap opens the customer's booking with no re-typing. This is the
  // highest-anxiety click ("is my pro here?") — it must never dead-end on a form.
  const trackUrl = guestManageUrl(booking);
  const trackButton = `<table width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0"><tr><td style="text-align:center"><a href="${trackUrl}" style="display:inline-block;background:#00BFFF;color:#ffffff;font-size:14px;font-weight:600;padding:12px 32px;border-radius:6px;text-decoration:none">Track your booking</a></td></tr></table>`;
  const reachUs = `<p style="margin:18px 0 0;font-size:14px;color:#52525b;line-height:1.7">Need to reach ${esc(easerFirstName)}? Call or text us at <a href="tel:+19792325139" style="color:#00BFFF;text-decoration:none">(979) 232-5139</a> and we'll connect you.</p>`;
  const customerMessages = {
    en_route: {
      subject: `Your Easer is on the way — ${esc(booking.ref)}`,
      statusLabel: 'On the way', statusColor: '#1d4ed8', statusBg: '#dbeafe',
      headline: 'Your Easer is on the way.',
      intro: `${esc(easerFirstName)} is heading to you now.${appointmentTime ? ` Your arrival window is ${esc(appointmentTime)}.` : ''}`,
      reach: true,
    },
    arrived: {
      subject: `Your Easer has arrived — ${esc(booking.ref)}`,
      statusLabel: 'Arrived', statusColor: '#065f46', statusBg: '#d1fae5',
      headline: 'Your Easer has arrived.',
      intro: `${esc(easerFirstName)} is at your location and ready to get started.`,
      reach: true,
    },
    in_progress: {
      subject: `Your job is underway — ${esc(booking.ref)}`,
      statusLabel: 'In progress', statusColor: '#059669', statusBg: '#d1fae5',
      headline: 'Your job is underway.',
      intro: `Great news — ${esc(easerFirstName)} has started working on your ${esc(booking.service)}. We'll let you know as soon as it's complete.`,
      reach: false,
    },
  };

  let customerNotice = { ok: true, skipped: true, reason: 'customer_email_missing' };
  if (booking.customer_email && customerMessages[stage]) {
    const msg = customerMessages[stage];
    customerNotice = await sendEmail({
      to: booking.customer_email,
      subject: msg.subject,
      html: buildStatusEmail({
        customerName: customerFirstName,
        ref: booking.ref,
        status: msg.statusLabel,
        statusColor: msg.statusColor,
        statusBg: msg.statusBg,
        headline: msg.headline,
        bodyHtml: `<p style="margin:0;font-size:15px;color:#52525b;line-height:1.7">Hi ${esc(customerFirstName)}, ${msg.intro}</p>${trackButton}${msg.reach ? reachUs : ''}`,
      }),
      replyTo: ownerEmail(),
      meta: { bookingId, notificationType: stage, recipientType: 'customer' },
    }).catch(err => ({ ok: false, error: err?.message || String(err) }));
  }

  let customerSmsNotice = { ok: true, skipped: 'stage_not_texted' };
  const customerSmsBodies = {
    en_route: `${easerFirstName} is on the way to your AssembleAtEase appointment.${appointmentTime ? ` Arrival window: ${formatSlotShort(appointmentTime)}.` : ''} Ref ${booking.ref}`,
    arrived: `${easerFirstName} has arrived for your AssembleAtEase appointment. Ref ${booking.ref}`,
  };
  if (customerSmsBodies[stage]) {
    customerSmsNotice = await sendSms({
      recipient: {
        phone: booking.customer_phone,
        sms_consent_at: booking.sms_consent_at,
        sms_opted_out_at: booking.sms_opted_out_at,
      },
      body: customerSmsBodies[stage],
      meta: { bookingId, notificationType: stage, recipientType: 'customer' },
    }).catch(err => ({ ok: false, error: err?.message || String(err) }));
  }

  // The customer app, when installed: a notification and the lock-screen tracker.
  await notifyCustomerApp(sb, bookingId, stage);

  const notificationFailures = [];
  if (!ownerNotice?.ok) notificationFailures.push({ recipient: 'owner', error: ownerNotice?.error || 'Owner email failed' });
  if (!customerNotice?.ok) notificationFailures.push({ recipient: 'customer', error: customerNotice?.error || 'Customer email failed' });
  if (!customerSmsNotice?.ok && !customerSmsNotice?.skipped) notificationFailures.push({ recipient: 'customer SMS', error: customerSmsNotice?.error || 'Customer text failed' });
  if (notificationFailures.length) {
    await logActivity(sb, {
      bookingId,
      eventType: 'status_notification_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: `${label} status saved, but ${notificationFailures.map(f => f.recipient).join(' and ')} notification failed`,
      metadata: { stage, failures: notificationFailures },
    });
  }
  const auditFailures = [
    { recipient: 'owner', result: ownerNotice },
    { recipient: 'customer', result: customerNotice },
  ].filter(item => item.result?.logged === false);
  if (auditFailures.length) {
    await logActivity(sb, {
      bookingId,
      eventType: 'notification_audit_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: `${label} notifications were attempted, but one or more attempt logs could not be saved`,
      metadata: { stage, failures: auditFailures.map(item => ({ recipient: item.recipient, error: item.result?.logError || null })) },
    });
  }

  return res.status(200).json({ ok: true, stage, label });
}

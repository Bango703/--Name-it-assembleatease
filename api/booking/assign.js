import { getSupabase } from '../_supabase.js';
import { formatAppointmentDate, formatAppointmentDateShort, formatSlotShort, appointmentTimestampMs, chicagoTodayIso } from './_appt-date.js';
import { verifyOwner, sendEmail, ownerEmail, esc, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { sendPushToUser } from '../_push.js';
import { sendSms } from '../_sms.js';
import { adjustActiveJobs } from './_active-jobs.js';
import { logActivity } from './_activity.js';
import { tellEaserOffJob } from './_easer-off-job.js';
import { BOOKING_STATUS, DISPATCH_OFFER_STATUS, describeStaffingPaymentBlock, computeBookingSplitFromSnapshot, easerBonusCents } from '../_source-of-truth.js';
import { getEaserReadiness, readinessError } from '../_easer-readiness.js';
import { describeAssignmentGuardFailure } from './_assignment-guard-reasons.js';
import { CONTACT_RELEASE_LEAD_HOURS } from './_customer-contact-release.js';
import { deriveOfferLocation } from './my-assignments.js';
import { normalizeAssemblerTier } from '../_assembler-state.js';
import { buildEaserFeeSnapshot, loadSnapshotChangeOrders } from './_easer-fee-snapshot.js';
import { offlineMethodFeeCents } from '../owner/_offline-payment.js';
import { verifyOwnerManualCustomerFundsForPayout } from '../owner/_manual-payment-truth.js';
import { isOwnerManualLiveFlow, isDemoTestLiveFlow } from '../_owner-easer.js';
import { demoBookingBlock, isDemoEaser } from '../_demo-accounts.js';
import { ARRIVAL_FIX_RESET } from '../_geocode.js';
import { endEnRouteLocation } from '../_en-route-location.js';
import { DISPATCH_EXCLUSION_REASONS, writeDispatchExclusion } from './_dispatch-exclusions.js';

const LOGO = 'https://www.assembleatease.com/images/logo.jpg';
const SITE = 'https://www.assembleatease.com';

/**
 * POST /api/booking/assign
 * Owner assigns a confirmed booking to an assembler.
 * Completed owner-manual bookings may also be linked to the singular owner-Easer
 * record for payout/history purposes without reopening the job.
 * Body: { bookingId, assemblerId, reassign?, expectedAssignment? }
 */
// The assignment write is fast; Resend and web-push are not. On the default
// 10-second budget a slow provider timed out the whole function AFTER the
// assignment had already committed — Vercel returned an HTML 504, the owner saw
// "the service had an unexpected response", and the Easer was assigned anyway.
// The fix is HEADROOM, not racing the notification. A previous attempt resolved
// early on a deadline and responded while the send was still in flight — but a
// serverless function can be frozen the moment it responds, so the email could
// be killed before it ever left. That trades a visible error for a silent
// non-delivery, which is strictly worse: the Easer never hears about the job.
// Await the send properly; 30 seconds is ample for Resend and web-push.
export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const { bookingId, assemblerId, reassign, expectedAssignment } = req.body;
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  if (!assemblerId) return res.status(400).json({ error: 'assemblerId is required' });

  const sb = getSupabase();

  const { data: booking, error: bErr } = await sb
    .from('bookings')
    .select('*')
    .eq('id', bookingId)
    .single();

  if (bErr || !booking) return res.status(404).json({ error: 'Booking not found' });
  // The owner's reviewed assignment is a precondition, never an authority for
  // readiness/payment. Reject a stale screen before replacing a different Easer
  // or restarting work that advanced since the handoff was reviewed.
  if (expectedAssignment !== undefined) {
    const actual = { assemblerId: booking.assembler_id || null, assignedAt: booking.assigned_at || null,
      status: booking.status || null, acceptedAt: booking.assembler_accepted_at || null,
      dispatchStatus: booking.dispatch_status || null };
    if (!expectedAssignment || typeof expectedAssignment !== 'object' || Array.isArray(expectedAssignment)
        || Object.keys(actual).some(key => !Object.prototype.hasOwnProperty.call(expectedAssignment, key)
          || (expectedAssignment[key] !== null && typeof expectedAssignment[key] !== 'string'))) {
      return res.status(400).json({ error: 'The reviewed assignment is incomplete. Refresh the booking and try again.' });
    }
    if (Object.keys(actual).some(key => actual[key] !== expectedAssignment[key])) {
      return res.status(409).json({ error: 'The booking or assignment changed. Refresh and review the current Easer before reassigning.', code: 'ASSIGNMENT_CHANGED' });
    }
  }
  const recordOnlyOwnerManualCompleted = booking.source === 'owner_manual'
    && booking.status === BOOKING_STATUS.COMPLETED
    && booking.payment_status === 'offline_recorded';
  const ownerManualConfirmed = booking.source === 'owner_manual' && booking.status === BOOKING_STATUS.CONFIRMED;
  // Owner emergency reassign: once a job is underway (en route / arrived / in
  // progress) the owner can still hand it to another Easer — e.g. the assigned
  // Easer can't finish. The job is reset to CONFIRMED for a clean fresh assignment;
  // the same booking and payment authorization carry over, so no money moves here.
  // Any partial pay owed to the previous Easer is settled manually. Customers and
  // Easers cannot do this — owner-only, verified above.
  const activeReassignStatuses = [BOOKING_STATUS.EN_ROUTE, BOOKING_STATUS.ARRIVED, BOOKING_STATUS.IN_PROGRESS];
  const activeReassign = reassign === true && !!booking.assembler_id && activeReassignStatuses.includes(booking.status);
  if (booking.status !== BOOKING_STATUS.CONFIRMED && !activeReassign && !recordOnlyOwnerManualCompleted) return res.status(400).json({ error: 'Only confirmed bookings can be assigned' });
  // The Stripe payment gate is enforced below, AFTER the Easer profile is loaded,
  // because the owner's own Easer account is the one exception (offline job whose
  // payment the owner collects directly). See isOwnerManualLiveFlow.
  if (booking.financial_operation_key || booking.financial_operation_type || booking.financial_operation_started_at) {
    return res.status(409).json({ error: 'A payment, cancellation, or payout operation is in progress. Wait for it to finish before changing the Easer.' });
  }
  if (recordOnlyOwnerManualCompleted && booking.return_visit_required === true) {
    return res.status(409).json({
      error: 'Resolve the open return visit before crediting completed work or creating Easer earnings.',
      code: 'RETURN_VISIT_OPEN',
    });
  }
  if (recordOnlyOwnerManualCompleted) {
    const paymentTruth = await verifyOwnerManualCustomerFundsForPayout({
      sb,
      booking,
      allowRefundedOriginalPayment: Number(booking.refund_amount || 0) > 0,
    });
    if (!paymentTruth.ok) {
      return res.status(409).json({
        error: paymentTruth.error,
        code: paymentTruth.code || 'OWNER_MANUAL_PAYMENT_NOT_VERIFIED',
      });
    }
  }
  // Owner-facing wording, not an API instruction. This string reached the
  // dashboard toast verbatim and told the operator to 'Pass reassign:true'.
  if (booking.assembler_id && !reassign) {
    return res.status(400).json({
      error: `This booking is already assigned to ${booking.assembler_name || 'an Easer'}. Use Reassign to hand it to someone else, or Release it first if they have not accepted.`,
      code: 'ALREADY_ASSIGNED',
      assignedTo: booking.assembler_name || null,
    });
  }
  if (booking.assembler_id === assemblerId) {
    return res.status(409).json({ error: 'This Easer is already assigned. Choose a different Easer to reassign the job.', code: 'SAME_EASER_ASSIGNED' });
  }

  // Crew allocations are pay obligations, not spare assignment metadata. An
  // ordinary handoff must not orphan an old lead or transfer somebody's pay.
  // Migration 098 repeats this under the booking write lock, closing the race
  // with an owner adding crew after this read and before the assignment CAS.
  const { data: activeCrew, error: crewError } = await sb.from('booking_crew')
    .select('id').eq('booking_id', bookingId).is('removed_at', null).limit(1);
  if (crewError) {
    return res.status(503).json({ error: 'Crew allocations could not be verified. Assignment was not changed.', code: 'CREW_REVIEW_UNAVAILABLE' });
  }
  if (activeCrew?.length) {
    const reason = describeAssignmentGuardFailure({ message: 'Active crew allocations require review before changing the lead Easer' });
    return res.status(409).json({ error: reason.message, code: reason.code });
  }

  // Verify assembler exists and is eligible
  const { data: assembler, error: aErr } = await sb
    .from('profiles')
    .select('id, role, full_name, email, phone, sms_consent_at, sms_opted_out_at, status, application_status, tier, has_membership, identity_verified, is_owner, is_demo_account, is_available, contractor_agreement_signed_at, contractor_agreement_version, code_of_conduct_agreed_at, application_fee_paid, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status, application_decision_key, stripe_connect_account_id, stripe_connect_onboarding_complete, stripe_connect_charges_enabled, stripe_connect_payouts_enabled, profile_photo_requested_at')
    .eq('id', assemblerId)
    .eq('role', 'assembler')
    .maybeSingle();

  if (aErr) {
    console.error('Assign Easer profile lookup error:', aErr);
    return res.status(503).json({ error: 'Easer membership status could not be verified. Assignment was not changed.' });
  }
  if (!assembler) return res.status(404).json({ error: 'Easer not found' });

  const ownerEaserManual = isOwnerManualLiveFlow(booking, assembler);
  if (recordOnlyOwnerManualCompleted && !ownerEaserManual) {
    return res.status(409).json({
      error: 'Only the configured owner-Easer account may be linked to an owner-created offline booking.',
      code: 'OWNER_EASER_REQUIRED',
    });
  }

  // The owner's own Easer account may work a CONFIRMED offline (owner_manual)
  // booking — the customer's payment is collected by the owner offline, so the
  // Stripe payment gate does not apply. Everyone else, and every online booking,
  // still requires verified payment before assignment.
  // The owner-Easer, or a demo (App Review) Easer on an offline TEST booking.
  const ownerEaserLiveManual = ownerManualConfirmed
    && (ownerEaserManual || await isDemoTestLiveFlow(sb, booking, assemblerId));
  if (!recordOnlyOwnerManualCompleted && !ownerEaserLiveManual) {
    // Say WHICH payment and WHY. The old message named neither, and an owner
    // assigning a payout-ready pro read it as the PRO's payment setup.
    // The OWNER is deliberately attaching a known Easer, so a confirmed saved
    // card counts: the hold is simply scheduled for closer to the visit. The job
    // still cannot be completed or charged until that hold succeeds.
    const paymentBlock = describeStaffingPaymentBlock(booking);
    if (paymentBlock) {
      return res.status(409).json({
        error: `Cannot assign an Easer yet. ${paymentBlock.message}`,
        code: paymentBlock.code,
        paymentStatus: booking.payment_status || null,
      });
    }
  }
  let assemblerTier = normalizeAssemblerTier(assembler.tier) || 'starter';
  if (!recordOnlyOwnerManualCompleted) {
    const readiness = await getEaserReadiness(assembler);
    if (!readiness.isReady) return res.status(400).json({ error: readinessError(readiness), missingItems: readiness.missingItems });
    assemblerTier = readiness.tier;
  }
  const demoBlock = demoBookingBlock(booking, await isDemoEaser(sb, assemblerId));
  if (demoBlock) return res.status(409).json({ error: demoBlock.message, code: demoBlock.code });

  // Generate secure assignment token
  const assignedAt = new Date().toISOString();
  let feeSnapshot;
  try {
    feeSnapshot = buildEaserFeeSnapshot(booking, assembler, { changeOrderRows: await loadSnapshotChangeOrders(sb, booking.id), snapshottedAt: assignedAt });
  } catch (snapshotError) {
    console.error('Assign Easer fee snapshot error:', snapshotError);
    return res.status(503).json({ error: 'Easer membership status could not be verified. Assignment was not changed.' });
  }

  // Atomic CAS: assign only if the booking is still confirmed and still has the
  // exact current assignment state read above. This prevents owner assignment
  // from reviving a cancelled job or overwriting a competing acceptance.
  const baseUpdates = {
    assembler_id: assemblerId,
    assembler_name: assembler.full_name,
    assembler_tier: assemblerTier,
    assigned_at: assignedAt,
    ...feeSnapshot.updates,
  };
  // Declared at function scope. It was a block-scoped `const` inside this
  // branch while the Accept/Decline links below are built OUTSIDE the branch —
  // so every normal assignment threw ReferenceError: token is not defined, AFTER
  // the assignment had already committed and BEFORE the email was sent. That is
  // exactly the reported behaviour: the Easer gets assigned, no email arrives,
  // and the owner sees "the service had an unexpected response".
  let assignmentToken = null;
  if (!recordOnlyOwnerManualCompleted) {
    assignmentToken = crypto.randomUUID();
    Object.assign(baseUpdates, {
      assignment_token: assignmentToken,
      assembler_accepted_at: null,
      arrival_nudge_count: 0,
      arrival_nudge_sent_at: null,
      dispatch_token: null,
      dispatch_status: 'assigned_pending_acceptance',
      dispatch_paused: true,
      needs_manual_dispatch: false,
    });
    // Reassigning an in-flight job: reset it to CONFIRMED and clear the previous
    // Easer's progress timestamps and check-in location so the new Easer starts clean.
    if (activeReassign) {
      Object.assign(baseUpdates, {
        status: BOOKING_STATUS.CONFIRMED,
        en_route_at: null,
        checked_in_at: null,
        job_started_at: null,
        ...ARRIVAL_FIX_RESET,
      });
    }
  } else {
    // The job is already finished and its price is final, so the snapshot taken
    // above IS the earnings truth. Promote it to the same money columns the
    // normal completion path writes — otherwise the Easer who did the work sees
    // $0 earned and no payout is ever owed.
    const split = computeBookingSplitFromSnapshot({
      amountChargedCents: booking.amount_charged,
      totalPriceCents: booking.total_price,
      taxCents: booking.tax_amount || 0,
      feePct: feeSnapshot.feePct,
      assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
      reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
      giftCardAppliedCents: booking.gift_card_applied_cents || 0,
    });
    Object.assign(baseUpdates, {
      assembler_accepted_at: booking.completed_at || assignedAt,
      dispatch_token: null,
      dispatch_status: 'accepted',
      dispatch_paused: true,
      needs_manual_dispatch: false,
      assignment_token: booking.assignment_token || null,
      amount_charged: split.totalCents,
      platform_fee_pct: split.feePct,
      platform_fee: split.platformFeeCents,
      assembler_due: split.assemblerDueCents,
      payout_status: split.assemblerDueCents > 0 ? 'pending' : null,
      // Customer funds for owner-manual jobs never sit in the platform Stripe
      // balance. Their Easer payout must therefore remain an externally recorded
      // manual payout even if Connect is enabled for online jobs.
      payout_mode_snapshot: split.assemblerDueCents > 0 ? 'manual' : null,
      payout_review_status: Number(booking.refund_amount || 0) > 0 ? 'review_required' : 'not_required',
      // Record the processing fee for how the customer paid this offline job
      // (0 for cash/bank rails, the card rate for card rails) so platform gross
      // is accurate — one rule, from _offline-payment.js.
      stripe_fee: booking.stripe_fee != null
        ? Number(booking.stripe_fee)
        : offlineMethodFeeCents(booking.payment_method, split.totalCents),
    });
  }

  let updateQuery = sb.from('bookings').update(baseUpdates)
    .eq('id', bookingId)
    .eq('status', recordOnlyOwnerManualCompleted ? BOOKING_STATUS.COMPLETED : booking.status)
    .eq('source', booking.source)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null);

  if (!recordOnlyOwnerManualCompleted) {
    updateQuery = updateQuery.eq('payment_status', booking.payment_status);

    updateQuery = booking.total_price == null
      ? updateQuery.is('total_price', null)
      : updateQuery.eq('total_price', booking.total_price);
    updateQuery = booking.stripe_payment_intent_id == null
      ? updateQuery.is('stripe_payment_intent_id', null)
      : updateQuery.eq('stripe_payment_intent_id', booking.stripe_payment_intent_id);
    updateQuery = booking.stripe_deposit_intent_id == null
      ? updateQuery.is('stripe_deposit_intent_id', null)
      : updateQuery.eq('stripe_deposit_intent_id', booking.stripe_deposit_intent_id);
  } else {
    // Completed offline jobs still carry real customer-collection and payout
    // truth. Pin every input used for the split/fee so a simultaneous collection
    // confirmation or owner edit cannot create stale contractor earnings.
    updateQuery = updateQuery.eq('payment_status', booking.payment_status)
      .eq('total_price', booking.total_price)
      .eq('payment_collected', booking.payment_collected === true);
    updateQuery = booking.amount_charged == null
      ? updateQuery.is('amount_charged', null)
      : updateQuery.eq('amount_charged', booking.amount_charged);
    updateQuery = booking.tax_amount == null
      ? updateQuery.is('tax_amount', null)
      : updateQuery.eq('tax_amount', booking.tax_amount);
    updateQuery = booking.payment_method == null
      ? updateQuery.is('payment_method', null)
      : updateQuery.eq('payment_method', booking.payment_method);
  }

  if (reassign && booking.assembler_id) {
    updateQuery = updateQuery.eq('assembler_id', booking.assembler_id);
    updateQuery = booking.assigned_at == null
      ? updateQuery.is('assigned_at', null)
      : updateQuery.eq('assigned_at', booking.assigned_at);
    updateQuery = booking.assembler_accepted_at == null
      ? updateQuery.is('assembler_accepted_at', null)
      : updateQuery.eq('assembler_accepted_at', booking.assembler_accepted_at);
    updateQuery = booking.dispatch_status == null
      ? updateQuery.is('dispatch_status', null)
      : updateQuery.eq('dispatch_status', booking.dispatch_status);
  } else {
    updateQuery = updateQuery.is('assembler_id', null);
  }

  const { data: assignedRows, error: updateErr } = await updateQuery.select('id, assembler_id');

  if (updateErr) {
    console.error('Assign booking error:', updateErr);
    const guardConflict = ['23503', '23514', '40001'].includes(updateErr.code)
      || /Easer|assignment|readiness|eligible|closure|available|payment/i.test(updateErr.message || '');
    if (guardConflict) {
      // The database guard refuses for ten different reasons and raises all of
      // them as 23514. Reporting one sentence for all ten told an owner their
      // pro's readiness had changed when the real cause was the customer's
      // scheduled card hold (Article 16).
      const reason = describeAssignmentGuardFailure(updateErr);
      return res.status(409).json({
        error: recordOnlyOwnerManualCompleted && !reason.matched
          ? 'The completed owner booking changed before linking. Refresh and try again.'
          : reason.message,
        code: reason.code,
      });
    }
    return res.status(500).json({
      error: 'Failed to assign booking',
      code: 'BOOKING_ASSIGNMENT_FAILED',
    });
  }
  if (!assignedRows?.length) {
    return res.status(409).json({
      code: 'ASSIGNMENT_CHANGED',
      error: recordOnlyOwnerManualCompleted
        ? 'The completed owner booking changed before linking. Refresh and try again.'
        : 'Booking changed before assignment. Refresh and try again.',
    });
  }

  if (recordOnlyOwnerManualCompleted) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'assigned',
      actorType: 'owner',
      actorName: 'Owner',
      description: `Completed owner booking linked to ${assembler.full_name} for payout/history tracking`,
      metadata: {
        newAssemblerId: assembler.id,
        newAssemblerName: assembler.full_name,
        tier: assemblerTier,
        easerFeePctSnapshot: feeSnapshot.feePct,
        easerEstimatedDueSnapshot: feeSnapshot.estimatedDueCents,
        recordOnlyOwnerManualCompleted: true,
      },
    });

    return res.status(200).json({
      ok: true,
      bookingId: booking.id,
      assignedTo: assembler.full_name,
      recordOnlyOwnerManualCompleted: true,
      feeSnapshot: {
        feePct: feeSnapshot.feePct,
        estimatedDueCents: feeSnapshot.estimatedDueCents,
      },
    });
  }

  // Handing an in-flight job to another Easer ends the previous Easer's
  // on-the-way location share (api/_en-route-location.js). After the CAS, as
  // its own statement, and fail-open.
  if (activeReassign) await endEnRouteLocation(sb, { bookingId, reason: 'reassigned' });

  // Cancel open auto-dispatch offers only after the assignment CAS succeeds. If
  // the CAS loses, this owner request must not cancel the winning Easer's offer.
  const { error: offerCleanupError } = await sb.from('dispatch_offers')
    .update({ offer_status: DISPATCH_OFFER_STATUS.CANCELLED })
    .eq('booking_id', bookingId)
    .eq('offer_status', DISPATCH_OFFER_STATUS.SENT);

  if (offerCleanupError) {
    console.error('Assign offer cleanup error:', offerCleanupError);
    await logActivity(sb, {
      bookingId,
      eventType: 'assignment_offer_cleanup_failed',
      actorType: 'system',
      actorName: 'dispatch',
      description: `Booking assigned to ${assembler.full_name}, but open offer cleanup failed`,
      metadata: { error: offerCleanupError.message || String(offerCleanupError) },
    });
  }

  // Update active_jobs_today counters (best-effort, non-blocking):
  // - Increment the new Easer's count
  // - If this is a reassignment to a *different* Easer, decrement the old one
  const prevEaserId = booking.assembler_id; // captured before the DB update
  if (!prevEaserId || prevEaserId !== assemblerId) {
    adjustActiveJobs(sb, assemblerId, +1).catch(() => {});
  }
  if (reassign && prevEaserId && prevEaserId !== assemblerId) {
    adjustActiveJobs(sb, prevEaserId, -1).catch(() => {});
  }

  // Send assembler notification email with Accept/Decline links
  const firstName = (assembler.full_name || 'Easer').split(' ')[0];
  const acceptUrl = `${SITE}/assembler/my-assignments?accept=${bookingId}&token=${assignmentToken}`;
  const declineUrl = `${SITE}/assembler/my-assignments?decline=${bookingId}&token=${assignmentToken}`;
  // The owner's job boost is paid with the job, so the assignment shows it.
  const estimatedPayCents = feeSnapshot.estimatedDueCents > 0
    ? feeSnapshot.estimatedDueCents + easerBonusCents(booking)
    : feeSnapshot.estimatedDueCents;

  let emailResult = { ok: false, error: 'Missing Easer email' };
  try {
    emailResult = await sendEmail({
      to: assembler.email,
      replyTo: ownerEmail(),
      // The booking ref MUST be in the subject. sendEmail dedupes on
      // recipient + notificationType + SUBJECT, so a ref-less subject made two
      // different jobs of the same service look identical: assign an Easer to a
      // second Fitness Equipment job and the email was silently suppressed as a
      // duplicate. Reassigning the same booking after a release hit it too.
      subject: `You've got a new job — ${esc(booking.service)} (${esc(booking.ref)})`,
      html: buildAssignmentEmail({
        offerLocation: deriveOfferLocation(booking.address),
        firstName,
        service: booking.service,
        date: booking.date,
        time: booking.time,
        estimatedPayCents,
        acceptUrl,
        declineUrl,
        ref: booking.ref,
      }),
      // An assignment is a discrete operational event, not a reminder, so an
      // Easer must always be told about a job they have been given (Rule 10) —
      // but an owner who assigns, releases and re-assigns the same person to
      // the same job sends that person the identical email again. AAE-DVSNHXE4OO
      // did it four times in ten hours. The dedupe key is the recipient plus the
      // exact subject, which carries the booking ref, so a genuinely new
      // assignment always sends and only an identical repeat inside the hour is
      // dropped. Push still fires either way.
      meta: { bookingId: booking.id, notificationType: 'assignment_confirmation', recipientType: 'easer', recipientUserId: assemblerId, dedupeWindowMin: 60 },
    });
  } catch (e) {
    console.error('Assignment email error:', e);
    emailResult = { ok: false, error: e?.message || String(e) };
  }

  // SMS — the fastest channel to reach someone who is not looking at the app.
  // Awaited like the email: a serverless function can be frozen the moment it
  // responds, so firing and forgetting would silently drop the send. Refuses
  // itself when there is no recorded consent, so this call is always safe.
  const smsResult = await sendSms({
    recipient: assembler,
    body: `New AssembleAtEase job: ${booking.service} on ${formatAppointmentDateShort(booking.date)}${booking.time ? ', ' + formatSlotShort(booking.time) : ''}. Open your dashboard to accept. Ref ${booking.ref}`,
    meta: {
      bookingId: booking.id,
      notificationType: 'assignment_confirmation',
      recipientType: 'easer',
      recipientUserId: assemblerId,
      dedupeWindowMin: 60,
    },
  }).catch(e => ({ ok: false, error: e?.message || String(e) }));

  // Push notification — delivery failure never rolls back the assignment.
  const pushResult = await sendPushToUser(assemblerId, {
    title: 'New job',
    body:  (booking.service || 'Service') + ' · ' + formatAppointmentDateShort(booking.date) + (booking.time ? ' · ' + formatSlotShort(booking.time) : '') + '. Review and accept.',
    url:   '/assembler/my-assignments',
    jobId: booking.id,
    urgent: true,
  }, { bookingId: booking.id, notificationType: 'assignment_confirmation', recipientType: 'easer' })
    .catch(e => ({ ok: false, error: e?.message || String(e) }));

  const didReassign = Boolean(reassign && prevEaserId && prevEaserId !== assemblerId);
  // The Easer who loses the job was told it was theirs; tell them it is not
  // (api/booking/_easer-off-job.js). Never blocks the reassignment.
  const previousEaserTold = didReassign
    ? await tellEaserOffJob(booking, prevEaserId, 'reassigned', { sb }).catch(() => ({ told: false }))
    : null;
  // The owner took the job off them: never offered this booking again by any
  // path, on any date (api/booking/_dispatch-exclusions.js). The owner can
  // clear it from the booking (Allow again).
  if (didReassign) {
    await writeDispatchExclusion(sb, {
      bookingId: booking.id, easerId: prevEaserId, reason: DISPATCH_EXCLUSION_REASONS.OWNER_REMOVED,
      appliesToDate: null, createdBy: 'owner',
    });
  }
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: didReassign ? 'reassigned' : 'assigned',
    actorType: 'owner',
    actorName: 'Owner',
    description: didReassign
      ? `Booking reassigned from ${booking.assembler_name || 'previous Easer'} to ${assembler.full_name}`
      : `Booking assigned to ${assembler.full_name}`,
    metadata: {
      newAssemblerId: assembler.id,
      newAssemblerName: assembler.full_name,
      previousAssemblerId: prevEaserId || null,
      previousAssemblerName: booking.assembler_name || null,
      tier: assemblerTier,
      easerFeePctSnapshot: feeSnapshot.feePct,
      easerEstimatedDueSnapshot: feeSnapshot.estimatedDueCents,
    },
  });

  const notificationDelivered = Boolean(
    (emailResult?.ok && !emailResult?.suppressed)
    || pushResult?.ok
  );
  if (!notificationDelivered) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'assignment_notification_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: `Booking assigned to ${assembler.full_name}, but no notification channel confirmed delivery`,
      metadata: {
        assemblerId,
        assemblerEmail: assembler.email || null,
        emailError: emailResult?.error || emailResult?.reason || null,
        pushError: pushResult?.error || pushResult?.reason || null,
      },
    });
  }
  if (emailResult?.logged === false || pushResult?.logged === false) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'notification_audit_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: `Assignment notification was attempted for ${assembler.full_name}, but an attempt log could not be saved`,
      metadata: { emailLogError: emailResult?.logError || null, pushLogError: pushResult?.logError || null },
    });
  }

  return res.status(200).json({
    ok: true,
    assignedTo: assembler.full_name,
    previousEaserNotified: previousEaserTold ? previousEaserTold.told : null,
    notification: {
      delivered: notificationDelivered,
      email: emailResult,
      push: pushResult,
      // `skipped` distinguishes "we chose not to text" (no consent on file, or
      // they opted out) from "we tried and it failed". Only the second is a
      // problem the owner should chase.
      sms: smsResult,
    },
    warning: [
      notificationDelivered ? null : 'Assigned, but the Easer notification needs owner follow-up.',
      offerCleanupError ? 'Assigned, but stale offer cleanup needs owner follow-up.' : null,
    ].filter(Boolean).join(' ') || null,
  });
}

// Three lines in this email used to state rules that are wrong for a job
// happening today, which is exactly when an Easer most needs them right:
//
//   "respond within 24 hours"      — on a job starting in three hours, the job
//                                    happens first. stale-booking only releases
//                                    an unaccepted assignment after 24h, so the
//                                    deadline it implies does not exist here.
//   "phone unlocks 24h before"     — for a same-day job that mark has already
//                                    passed; the number is there on acceptance.
//   "Wednesday, September 23"      — when that is today.
//
// So the copy now reads the appointment instead of assuming one is far away.
export function buildAssignmentEmail({ firstName, service, date, time, estimatedPayCents, acceptUrl, declineUrl, ref, offerLocation, nowMs = Date.now() }) {
  const appointmentMs = date ? appointmentTimestampMs(date, time) : null;
  const hoursUntil = Number.isFinite(appointmentMs) ? (appointmentMs - nowMs) / 3600000 : null;
  const isSoon = hoursUntil != null && hoursUntil <= CONTACT_RELEASE_LEAD_HOURS;
  const isToday = hoursUntil != null && hoursUntil >= 0 && hoursUntil <= 24
    && chicagoTodayIso(new Date(nowMs)) === chicagoTodayIso(new Date(appointmentMs));

  const dateLine = !date
    ? 'TBD'
    : `${isToday ? 'Today' : esc(formatAppointmentDate(date))}${time ? ' at ' + esc(time) : ''}`;

  const contactLine = isSoon
    ? "Full address and the customer's phone number are yours the moment you accept."
    : `Full address shows when you accept. The customer's phone number unlocks ${CONTACT_RELEASE_LEAD_HOURS} hours before the job — until then, message them in the app.`;

  const urgencyLine = isSoon
    ? 'This job is close. Please accept or decline now so the office can cover it if you cannot.'
    : "Please respond within 24 hours. If you don't respond, the assignment is released and returns to the office.";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:32px 24px">
    <div style="text-align:center;margin-bottom:20px">
      <img src="${LOGO}" alt="AssembleAtEase" width="44" height="44" style="border-radius:50%;display:inline-block"/>
      <p style="margin:8px 0 0;font-size:17px;font-weight:700;color:#1a1a1a">AssembleAtEase</p>
    </div>
    <p style="margin:0 0 4px;font-size:22px;font-weight:700;color:#1a1a1a;text-align:center">You've got a new job</p>
    <p style="margin:0 0 24px;font-size:14px;color:#52525b;text-align:center">Hi ${esc(firstName)}, a new job just came in for you. Here are the details.</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:12px"><tr><td style="padding:18px 20px">
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">
        <tr><td style="padding:6px 0;vertical-align:top;color:#71717a;width:110px">Reference</td><td style="padding:6px 0;vertical-align:top;font-weight:600">${esc(ref)}</td></tr>
        <tr><td style="padding:6px 0;vertical-align:top;color:#71717a">Service</td><td style="padding:6px 0;vertical-align:top;font-weight:600">${esc(service)}</td></tr>
        <tr><td style="padding:6px 0;vertical-align:top;color:#71717a">Date</td><td style="padding:6px 0;vertical-align:top">${dateLine}</td></tr>
        <tr><td style="padding:6px 0;vertical-align:top;color:#71717a">Estimated earnings</td><td style="padding:6px 0;vertical-align:top;font-weight:700;color:#059669">${estimatedPayCents > 0 ? '$' + (estimatedPayCents / 100).toFixed(2) : 'Pending custom quote'}</td></tr>
        <tr><td style="padding:6px 0;vertical-align:top;color:#71717a">Location</td><td style="padding:6px 0;vertical-align:top"><strong>${esc(offerLocation)}</strong></td></tr>
      </table>
    </td></tr></table>
    <p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#71717a">${contactLine}</p>
    <div style="text-align:center;margin-bottom:16px">
      <a href="${acceptUrl}" style="display:inline-block;background:#00BFFF;color:#fff;font-size:14px;font-weight:600;padding:12px 36px;border-radius:6px;text-decoration:none;margin-right:8px">Accept Job</a>
      <a href="${declineUrl}" style="display:inline-block;background:#f4f4f5;color:#71717a;font-size:14px;font-weight:600;padding:12px 36px;border-radius:6px;text-decoration:none;border:1px solid #e4e4e7">Decline</a>
    </div>
    <p style="margin:0;font-size:12px;color:#a1a1aa;text-align:center">${urgencyLine}</p>
    ${EMAIL_SIGN_OFF_SLOT}
  </td></tr></table>
  <p style="text-align:center;font-size:11px;color:#a1a1aa;margin-top:16px">AssembleAtEase &bull; Texas Professional Network</p>
</div></body></html>`;
}

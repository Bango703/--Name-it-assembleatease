import { createClient } from '@supabase/supabase-js';
import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { dispatchBooking } from './_dispatch-internal.js';
import { logActivity } from './_activity.js';
import { adjustActiveJobs } from './_active-jobs.js';
import { BOOKING_STATUS, DISPATCH_OFFER_STATUS, EASER_RELIABILITY_POLICY, classifyEaserCancellation, easerDropReason, isAutomaticDispatchZip, SCOPE_REPORT_STATUS } from '../_source-of-truth.js';
import { appointmentTimestampMs } from './_appt-date.js';
import { loadEaserStrikeSummary, recordEaserCancellation, pauseEaserIfOverLimit } from '../_easer-reliability.js';
import { finalizeDispatchRound, holdDispatchForPaymentReconciliation, notifyOwnerManualDispatch } from './_dispatch-safety.js';
import { isOwnerManualOfflineBooking } from '../_owner-easer.js';
import { isDemoEaser } from '../_demo-accounts.js';
import { loadAutomaticDispatchMarkets } from '../_dispatch-areas.js';
import { parseServiceLocation } from '../_booking-location.js';
import { DISPATCH_EXCLUSION_REASONS, writeDispatchExclusion } from './_dispatch-exclusions.js';
import { loadExcusingScopeReport, loadOpenScopeReport } from './_scope-reports.js';
import { describeAssignmentGuardFailure } from './_assignment-guard-reasons.js';

const SITE = 'https://www.assembleatease.com';

// A Pro may cancel a job they accepted. Inside the grace window it is free;
// after it, the cancellation is self-service (the job goes straight back out,
// no owner case to wait on) and it carries reliability strikes set by
// EASER_RELIABILITY_POLICY: late (<24h) 1, same-day 2, pause at 3 in 90 days.
const DROP_WINDOW_MIN = EASER_RELIABILITY_POLICY.graceMinutes;
// The reasons are EASER_DROP_REASONS in api/_source-of-truth.js. A sizeRelease
// reason ("Bigger than the booking says", "Needs two people") goes with the
// Easer's own size report (api/booking/scope-report.js), sent first.

// Why the job goes back to the owner instead of out to other Easers (owner,
// 2026-12-23). Owner-facing words; the codes are logged on the timeline.
const OWNER_HOLD_WORDS = {
  owner_offline: 'It is an owner-created offline job',
  owner_paused: 'You paused dispatch on it',
  area_not_automatic: 'Automatic dispatch is off in its area',
  scope_report_open: 'A size report is open on it',
};

// bookings.dispatch_paused is also set by every owner assignment (assign.js)
// and by a reschedule or edit that needs the Easer to reconfirm, so the column
// alone does not mean the owner paused the job. The owner's own pause is the
// latest of these timeline events being a pause (api/booking/dispatch-control.js).
const OWNER_PAUSE_EVENTS = ['dispatch_paused', 'dispatch_marked_manual'];
const PAUSE_ENDED_EVENTS = ['dispatch_unpaused', 'dispatched', 'dispatch_retried', 'assignment_released', 'assignment_declined'];

/** Whether the owner paused dispatch on this booking and has not resumed it. Never throws; unknown is false (today's behaviour). */
export async function ownerPausedDispatch(sb, booking) {
  if (booking?.dispatch_paused !== true) return false;
  try {
    const { data, error } = await sb.from('activity_logs')
      .select('event_type, created_at')
      .eq('booking_id', booking.id)
      .in('event_type', [...OWNER_PAUSE_EVENTS, ...PAUSE_ENDED_EVENTS])
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) { console.error('drop-job: owner pause read failed:', error.message || error); return false; }
    return OWNER_PAUSE_EVENTS.includes(data?.[0]?.event_type);
  } catch (error) {
    console.error('drop-job: owner pause read threw:', error?.message || error);
    return false;
  }
}

// The refusal an Easer reads when migration 101 keeps a job with crew pay on
// it from changing lead. Names the second pro only when one is on the job: a
// lone lead row (left before migration 150) is crew pay on a job the Easer
// may think of as solo, so it says only what to do.
export const CREW_DROP_REFUSAL = 'A second pro is on this job. Contact us to change the lead.';
export const CREW_PAY_DROP_REFUSAL = 'This job cannot be dropped from the app. Contact us to be released.';
// Any other database guard refusing the release. Retrying will not change a
// guard's answer, so the Easer is not told to try again; the owner-worded
// reason goes to the log (describeAssignmentGuardFailure).
export const GUARD_DROP_REFUSAL = 'This job cannot be dropped from the app. It is still yours. Contact us to be released.';

async function crewDropRefusal(sb, bookingId, leadId) {
  try {
    const { data, error } = await sb.from('booking_crew')
      .select('easer_id, role')
      .eq('booking_id', bookingId)
      .is('removed_at', null);
    if (error) return CREW_PAY_DROP_REFUSAL;
    return (data || []).some(row => row.easer_id !== leadId) ? CREW_DROP_REFUSAL : CREW_PAY_DROP_REFUSAL;
  } catch {
    return CREW_PAY_DROP_REFUSAL;
  }
}

/**
 * POST /api/booking/drop-job
 * Easer drops (cancels) a job they accepted, within the 15-minute grace window.
 * Requires Easer JWT — the assembler is taken from the verified token.
 * Body: { bookingId, reason?, note? }
 *
 * On success: the booking is unassigned, returned to the pool, and re-dispatched
 * fresh to all other online Pros (the dropper is excluded from that re-offer).
 * The customer is NOT alarmed — their tracking page simply shows it re-matching.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });

  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: { user }, error: authErr } = await userClient.auth.getUser(auth.replace('Bearer ', ''));
  if (authErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  const { bookingId, reason: rawReason, note: rawNote, preview } = req.body || {};
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  const reason = String(rawReason || '').trim();
  const note = String(rawNote || '').trim();
  const dropReason = reason ? easerDropReason(reason) : null;
  if (reason && !dropReason) return res.status(400).json({ error: 'Choose a valid drop reason' });
  if (note.length > 1200) return res.status(400).json({ error: 'Additional details must be 1,200 characters or fewer' });

  const sb = getSupabase();
  const now = new Date();
  const nowIso = now.toISOString();

  // ── Load booking and verify this Pro owns it ──────────────────────────────
  const { data: booking, error: bErr } = await sb
    .from('bookings').select('*').eq('id', bookingId).single();
  if (bErr || !booking) return res.status(404).json({ error: 'Booking not found' });

  if (booking.assembler_id !== user.id) {
    return res.status(403).json({ error: 'This job is not assigned to you.' });
  }

  // Only a confirmed-but-not-started job can be self-dropped. Once the Pro is
  // en route or on site, dropping must go through support.
  if (booking.status !== BOOKING_STATUS.CONFIRMED) {
    return res.status(409).json({ error: 'This job is already in progress — please contact support to be released.' });
  }
  // An owner-created offline job was paid outside the card flow, so it is never
  // re-offered to the marketplace. Only the owner's own account and the App
  // Review account can hold one; releasing it returns it to the owner to assign.
  const returnToOwner = isOwnerManualOfflineBooking(booking);
  // The App Review account works a test job; releasing it carries no strike.
  const demoTestJob = returnToOwner && booking.is_test_booking === true && await isDemoEaser(sb, user.id);
  if (booking.financial_operation_key) {
    return res.status(409).json({ error: 'This job is temporarily unavailable. Refresh or contact support before dropping it.' });
  }

  if (!booking.assembler_accepted_at) {
    // No acceptance timestamp (e.g. owner-assigned) — no self-drop, support only.
    return res.status(403).json({ error: 'Please contact support to be released from this job.' });
  }
  const elapsedMin = (now.getTime() - new Date(booking.assembler_accepted_at).getTime()) / 60000;

  // ── This Easer's own size report on the job, if any ───────────────────────
  // A release after it carries no strike while it is open, or once the owner
  // confirmed it during this assignment. Before migration 153 there is none.
  // A failed read is not guessed either way.
  const ownReport = await loadExcusingScopeReport(sb, bookingId, user.id, { acceptedAt: booking.assembler_accepted_at });
  if (ownReport.error) {
    return res.status(503).json({ error: 'Your reliability record could not be checked. The job was not released. Try again in a moment.' });
  }
  const sizeRelease = dropReason?.sizeRelease === true;
  // A size reason is sent with the size report. Preview shows what it costs
  // once the report is sent; the release itself needs the report first.
  if (sizeRelease && !ownReport.report && preview !== true) {
    return res.status(409).json({ error: 'Send the size report for this job first.', code: 'SCOPE_REPORT_REQUIRED' });
  }

  // ── Reliability: what this cancellation costs, decided by the one rule ────
  let appointmentMs = null;
  try { appointmentMs = appointmentTimestampMs(booking.date, booking.time); } catch (_) { appointmentMs = null; }
  const classified = classifyEaserCancellation({
    acceptedAtMs: new Date(booking.assembler_accepted_at).getTime(),
    nowMs: now.getTime(),
    appointmentMs,
    appointmentDate: booking.date || null,
    scopeReport: ownReport.report || (sizeRelease ? { status: SCOPE_REPORT_STATUS.OPEN } : null),
  });
  const classification = demoTestJob ? { ...classified, strikes: 0 } : classified;
  let strikeSummary;
  try {
    strikeSummary = await loadEaserStrikeSummary(sb, user.id, { nowMs: now.getTime() });
  } catch (summaryError) {
    console.error('drop-job reliability read error:', summaryError);
    return res.status(503).json({ error: 'Your reliability record could not be checked. The job was not released. Try again in a moment.' });
  }
  const strikesAfter = strikeSummary.strikes + classification.strikes;
  const willPause = classification.strikes > 0 && strikesAfter >= EASER_RELIABILITY_POLICY.pauseAtStrikes;
  const impact = {
    kind: classification.kind,
    strikesAdded: classification.strikes,
    strikesBefore: strikeSummary.strikes,
    strikesAfter,
    pauseAtStrikes: EASER_RELIABILITY_POLICY.pauseAtStrikes,
    windowDays: EASER_RELIABILITY_POLICY.windowDays,
    willPause,
    ...(sizeRelease && !ownReport.report ? { sizeReportRequired: true } : {}),
  };
  if (preview === true) {
    return res.status(200).json({ ok: true, preview: true, impact });
  }

  // Account status/closure intentionally does not block releasing owned work,
  // but the authenticated user must still hold the Easer role.
  const { data: easerProfile, error: easerProfileError } = await sb
    .from('profiles')
    .select('role, full_name, is_owner')
    .eq('id', user.id)
    .maybeSingle();
  if (easerProfileError) {
    console.error('drop-job Easer role lookup error:', easerProfileError);
    return res.status(503).json({ error: 'Easer role could not be verified. The job was not released.' });
  }
  if (!easerProfile || easerProfile.role !== 'assembler') {
    return res.status(403).json({ error: 'An Easer account is required to release an assigned job.' });
  }
  const easerName = easerProfile.full_name || 'A Pro';
  if (returnToOwner && easerProfile.is_owner === true) {
    return res.status(409).json({ error: 'Reassign this job from the owner dashboard.', code: 'OWNER_OWN_JOB' });
  }

  // ── Does the job go back to the owner, or out to other Easers? ────────────
  // It keeps the owner's hold when the owner was holding it before: an offline
  // owner job, the owner's own pause on it (not the pause every assignment
  // sets), an area where dispatch is not automatic (switched off, or off by
  // default), or an open size report. Otherwise it is offered again, exactly
  // as before, including a job the owner assigned in an automatic area.
  const holdReasons = [];
  if (returnToOwner) holdReasons.push('owner_offline');
  if (await ownerPausedDispatch(sb, booking)) holdReasons.push('owner_paused');
  const jobZip = parseServiceLocation({ zip: booking.service_zip, address: booking.address }).zip;
  if (!isAutomaticDispatchZip(jobZip, await loadAutomaticDispatchMarkets(sb))) holdReasons.push('area_not_automatic');
  const openReport = ownReport.report?.status === SCOPE_REPORT_STATUS.OPEN ? { report: ownReport.report } : await loadOpenScopeReport(sb, bookingId);
  if (openReport.report) holdReasons.push('scope_report_open');
  const keepOwnerHold = holdReasons.length > 0;

  // ── Release the job (atomic CAS on assembler_id) ──────────────────────────
  // Reset dispatch counters so it re-dispatches as a brand-new job (not counting
  // against the prior MAX_ATTEMPTS) and clears any prior offer fan-out.
  const { data: releasedRows, error: relErr } = await sb.from('bookings').update({
    assembler_id:          null,
    assembler_name:        null,
    assembler_tier:        null,
    assembler_accepted_at: null,
    assigned_at:           null,
    dispatch_status:       'dropped',
    dispatch_attempt:      0,
    dispatch_offered_to:   [],
    dispatch_offered_at:   null,
    needs_manual_dispatch: keepOwnerHold,
    dispatch_paused:       keepOwnerHold,
    dispatch_token:        null,
    assignment_token:      null,
    easer_fee_snapshot_easer_id: null,
    easer_fee_pct_snapshot: null,
    easer_estimated_due_snapshot: null,
    easer_fee_snapshot_at: null,
  })
  .eq('id', bookingId)
  .eq('assembler_id', user.id)   // CAS: only the current owner can drop
  .eq('status', BOOKING_STATUS.CONFIRMED)
  .is('financial_operation_key', null)
  .select('id');

  if (relErr) {
    // Migration 101 refuses a lead change while crew pay is set on the job.
    // Say that, in the Easer's words, instead of guessing at a cause.
    const guard = describeAssignmentGuardFailure(relErr);
    if (guard.code === 'CREW_HANDOFF_REQUIRES_REVIEW') {
      return res.status(409).json({ error: await crewDropRefusal(sb, bookingId, user.id), code: 'CREW_LEAD_CHANGE_BLOCKED' });
    }
    console.error('drop-job release error:', relErr);
    // A guard this repo raises (a matched reason other than a write race):
    // its answer stands, so say how to be released instead of "try again".
    if (guard.matched && guard.code !== 'BOOKING_CHANGED_DURING_ASSIGNMENT') {
      return res.status(409).json({ error: GUARD_DROP_REFUSAL, code: guard.code });
    }
    return res.status(503).json({ error: 'The job could not be released. It is still yours. Try again in a minute.', code: 'DROP_RELEASE_FAILED' });
  }
  if (!releasedRows || releasedRows.length === 0) {
    return res.status(409).json({ error: 'Could not drop this job — it may have already changed. Refresh and try again.' });
  }

  // Terminalize lingering offer records. Their history stays excluded so an
  // Easer does not receive the same job again after already responding to it.
  const { error: offerCleanupError } = await sb.from('dispatch_offers')
    .update({ offer_status: DISPATCH_OFFER_STATUS.CANCELLED })
    .eq('booking_id', bookingId)
    .in('offer_status', [DISPATCH_OFFER_STATUS.SENT, DISPATCH_OFFER_STATUS.ACCEPTED, DISPATCH_OFFER_STATUS.SUPERSEDED]);

  // Drop within the grace window carries no penalty — that's the point of the
  // window. The dropper is excluded from this re-dispatch (excludeEaserId) and
  // from every later one (api/booking/_dispatch-exclusions.js).
  adjustActiveJobs(sb, user.id, -1).catch(() => {});
  await writeDispatchExclusion(sb, { bookingId, easerId: user.id, reason: DISPATCH_EXCLUSION_REASONS.DROPPED, createdBy: 'easer' });

  // The strike is recorded and checked, then the pause applied if it reaches the limit.
  const strikeRecord = demoTestJob ? { ok: true } : await recordEaserCancellation(sb, {
    booking, easerId: user.id, easerName, classification, reason: reason || null, note: note || null,
  });
  if (!strikeRecord.ok) console.error('drop-job: reliability strike not recorded', strikeRecord.error);
  const pause = strikeRecord.ok
    ? await pauseEaserIfOverLimit(sb, { easerId: user.id, easerName, strikes: strikesAfter, bookingId })
    : { paused: false };

  await logActivity(sb, {
    bookingId,
    eventType: 'easer_dropped',
    actorType: 'easer',
    actorId: user.id,
    actorName: easerName,
    description: (classification.kind === 'grace'
      ? `${easerName} dropped the job within the ${DROP_WINDOW_MIN}-min window`
      : classification.kind === 'scope_release'
        ? `${easerName} gave the job back after their size report (no strike while it is reviewed)`
        : `${easerName} cancelled the job (${classification.kind.replace('_', '-')}, ${classification.strikes} strike${classification.strikes === 1 ? '' : 's'})`)
      + (keepOwnerHold ? ' — returned to the owner' : ' — re-dispatching to other Pros'),
    metadata: {
      elapsed_min: Math.round(elapsedMin),
      ref: booking.ref,
      reason: reason || null,
      note: note || null,
      ownerHold: holdReasons,
      scopeReportId: ownReport.report?.id || null,
      waivedStrikes: classification.kind === 'scope_release' ? classification.waivedStrikes : null,
    },
  });

  // ── Re-dispatch fresh to all OTHER online Pros ────────────────────────────
  // Do not return until the platform knows whether offers were actually made.
  // A failed/no-candidate redispatch is atomically converted to owner action.
  let redispatch = null;
  let finalization = null;
  let redispatchError = offerCleanupError || null;

  if (keepOwnerHold) {
    finalization = { action: 'manual_required' };
    await notifyOwnerManualDispatch(sb, {
      booking,
      source: 'drop-job',
      reason: returnToOwner
        ? `${easerName} released an owner-created job. Assign it from the dashboard.`
        : `${easerName} released the job. ${holdReasons.map(code => OWNER_HOLD_WORDS[code]).join('. ')}, so it was not offered to other Easers. Assign it from the dashboard.`,
      metadata: { droppedBy: user.id, demoTestJob, ownerHold: holdReasons },
    }).catch(() => {});
  }

  if (!offerCleanupError && !keepOwnerHold) {
    try {
      redispatch = await dispatchBooking(bookingId, { excludeEaserId: user.id });
    } catch (error) {
      redispatchError = error;
    }
  }

  if (redispatch?.code === 'DISPATCH_PAYMENT_NOT_VERIFIED') {
    try {
      await holdDispatchForPaymentReconciliation(sb, {
        booking,
        source: 'drop-job',
        detail: redispatch.message,
      });
      finalization = { action: 'payment_hold' };
    } catch (holdError) {
      redispatchError = holdError;
    }
  }

  if (!keepOwnerHold && (redispatchError || (!redispatch?.dispatched && redispatch?.code !== 'DISPATCH_PAYMENT_NOT_VERIFIED'))) {
    try {
      finalization = await finalizeDispatchRound(sb, {
        bookingId,
        maxAttempts: parseInt(process.env.DISPATCH_MAX_ATTEMPTS || '3', 10),
        forceManual: true,
      });
      if (finalization.action === 'manual_required') {
        await notifyOwnerManualDispatch(sb, {
          booking,
          source: 'drop-job',
          reason: redispatchError
            ? `The Easer released the job, but redispatch failed (${redispatchError.message || String(redispatchError)}).`
            : `The Easer released the job, but no new offers were created (${redispatch?.message || 'no eligible Easer'}).`,
          metadata: { droppedBy: user.id, redispatch, offerCleanupFailed: Boolean(offerCleanupError) },
        });
      }
    } catch (finalizeError) {
      console.error('drop-job: manual-dispatch finalization failed', finalizeError);
      await logActivity(sb, {
        bookingId,
        eventType: 'dispatch_finalization_failed',
        actorType: 'system',
        actorName: 'drop-job',
        description: `${booking.ref || bookingId} was dropped, but redispatch and manual finalization failed`,
        metadata: {
          redispatchError: redispatchError?.message || null,
          finalizationError: finalizeError?.message || String(finalizeError),
        },
      });
    }
  }

  const offersCreated = Number(redispatch?.dispatched || 0) > 0;
  const safelyRematching = offersCreated || finalization?.action === 'open_offers';
  const manualRequired = finalization?.action === 'manual_required' || finalization?.action === 'already_manual';
  const paymentHeld = finalization?.action === 'payment_hold';

  // ── Owner FYI. Customer is not notified — their booking remains confirmed. ──
  if ((!manualRequired && !paymentHeld) || pause.paused || classification.strikes > 0) {
    await sendEmail({
      to:   ownerEmail(),
      subject: `${classification.kind === 'same_day' ? 'Same-day Easer cancellation' : classification.kind === 'late' ? 'Late Easer cancellation' : 'Job Dropped'} — ${esc(booking.ref || bookingId)}`,
      html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem">
        <h3 style="color:#f59e0b">${classification.kind === 'grace' ? 'Easer dropped a job within 15 minutes of accepting' : 'Easer cancelled an accepted job'}</h3>
        <p><strong>Reliability:</strong> ${classification.strikes} strike${classification.strikes === 1 ? '' : 's'} for ${({ late: 'a late cancellation (under 24 hours)', same_day: 'a same-day cancellation', grace: 'a cancellation within 15 minutes of accepting', advance: 'a cancellation with 24+ hours notice', scope_release: `a release after their size report (it would have been ${classification.waivedStrikes || 0}; you can apply it if the report does not hold up)` }[classification.kind] || 'a cancellation')}. ${esc(easerName)} now has ${strikesAfter} in the last ${EASER_RELIABILITY_POLICY.windowDays} days; new jobs pause at ${EASER_RELIABILITY_POLICY.pauseAtStrikes}.${pause.paused ? ' <strong>New jobs are now paused for this Easer. You can reactivate them from the Easers page.</strong>' : ''}${strikeRecord.ok ? '' : ' <strong>The strike could not be saved; check the booking timeline.</strong>'} For a genuine emergency, you can excuse it from the Easer's profile.</p>
        <p><strong>${esc(easerName)}</strong> dropped booking <strong>${esc(booking.ref || '')}</strong> (${esc(booking.service || '')}) ${Math.round(elapsedMin)} min after accepting.</p>
        ${reason ? `<p><strong>Reason:</strong> ${esc(reason)}${note ? `<br/><strong>Additional details:</strong> ${esc(note)}` : ''}</p>` : ''}
        <p>${safelyRematching ? 'The job is being offered to other Easers.' : 'No other Easer could be offered the job automatically; assign it from the dashboard.'} The customer was not notified.</p>
        <p><a href="${SITE}/owner/" style="color:#00BFFF">View in owner dashboard</a></p>
      </div>`,
      meta: { bookingId, notificationType: 'job_dropped', recipientType: 'owner' },
    }).catch(() => {});
  }

  console.log(`drop-job: ${easerName} dropped ${booking.ref || bookingId} after ${Math.round(elapsedMin)}min`, {
    redispatch,
    finalization,
    redispatchError: redispatchError?.message || null,
  });

  const strikeText = classification.strikes > 0
    ? ` This counts as ${classification.strikes} reliability strike${classification.strikes === 1 ? '' : 's'}; you now have ${strikesAfter} in the last ${EASER_RELIABILITY_POLICY.windowDays} days.`
    : classification.kind === 'scope_release' ? ' No cancellation strike.' : '';
  return res.status(200).json({
    ok: true,
    impact: { ...impact, paused: pause.paused === true },
    message: pause.paused
      ? `Job cancelled.${strikeText} You have reached ${EASER_RELIABILITY_POLICY.pauseAtStrikes} strikes, so new jobs are paused until AssembleAtEase reviews your account.`
      : `Job cancelled. You will not receive further updates for this job.${strikeText}`,
  });
}

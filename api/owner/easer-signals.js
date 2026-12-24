import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc } from '../_email.js';
import { sendPushToUser } from '../_push.js';
import { logActivity } from '../booking/_activity.js';
import { SCOPE_REPORT_STATUS } from '../_source-of-truth.js';
import { applyWaivedScopeStrike, loadEaserStrikeSummary, pauseEaserIfOverLimit } from '../_easer-reliability.js';
import {
  DISPATCH_EXCLUSION_LABELS, DISPATCH_EXCLUSION_REASONS, clearDispatchExclusions, exclusionApplies, loadBookingExclusions,
} from '../booking/_dispatch-exclusions.js';
import {
  SCOPE_REPORTS_TABLE, SCOPE_REPORT_BUCKET, loadBookingScopeReports, scopeReportReasonLabel,
} from '../booking/_scope-reports.js';

const SITE = 'https://www.assembleatease.com';
const DECISIONS = new Set([SCOPE_REPORT_STATUS.CONFIRMED, SCOPE_REPORT_STATUS.REJECTED]);

/**
 * /api/owner/easer-signals — owner only. What Easers told us about one booking
 * that changes who may be offered it (owner, 2026-12-23).
 *
 * GET ?bookingId=   { held, bookingStatus, scopeReports, exclusions, unavailable }
 *   held          the booking's saved dispatch pause (the card says "on hold"
 *                 only when this is true)
 *   scopeReports  every size report on the booking, newest first, with a
 *                 short-lived link to its photo (api/booking/scope-report.js)
 *   exclusions    every dispatch exclusion row, with `active` decided here
 *                 (api/booking/_dispatch-exclusions.js)
 *
 * POST { action: 'review', reportId, decision: 'confirmed'|'rejected', applyStrike?, note? }
 *   Records the owner's decision on an open report and tells the Easer once.
 *   It never changes the booking's dispatch flags: the job stays on hold until
 *   the owner assigns it, sends the customer a price change, or cancels it.
 *   'rejected' clears the reporter's size-report exclusion; with applyStrike it
 *   applies the strike their release after the report would have carried.
 *
 * POST { action: 'clear_exclusion', bookingId, exclusionId }
 *   Lets that Easer be offered the booking again.
 */
export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  const sb = getSupabase();
  if (req.method === 'GET') return read(req, res, sb);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const action = req.body?.action;
  if (action === 'review') return review(req, res, sb);
  if (action === 'clear_exclusion') return clearExclusion(req, res, sb);
  return res.status(400).json({ error: 'action must be review or clear_exclusion' });
}

async function namesFor(sb, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data } = await sb.from('profiles').select('id, full_name').in('id', unique);
  return new Map((data || []).map(p => [p.id, p.full_name || 'Easer']));
}

async function read(req, res, sb) {
  const bookingId = String(req.query?.bookingId || '').trim();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  const { data: booking, error } = await sb.from('bookings').select('id, ref, date, status, dispatch_paused').eq('id', bookingId).maybeSingle();
  if (error) return res.status(503).json({ error: 'The booking could not be loaded.' });
  if (!booking) return res.status(404).json({ error: 'Booking not found' });

  const [reports, exclusions] = await Promise.all([loadBookingScopeReports(sb, bookingId), loadBookingExclusions(sb, bookingId)]);
  const names = await namesFor(sb, [...reports.rows.map(r => r.reporter_id), ...exclusions.rows.map(r => r.easer_id)]);
  const scopeReports = await Promise.all(reports.rows.map(async (r) => {
    let photoUrl = null;
    if (r.photo_path) {
      const { data } = await sb.storage.from(SCOPE_REPORT_BUCKET).createSignedUrl(r.photo_path, 600).catch(() => ({ data: null }));
      photoUrl = data?.signedUrl || null;
    }
    return {
      id: r.id,
      status: r.status,
      reporterId: r.reporter_id,
      reporterName: names.get(r.reporter_id) || 'Easer',
      reportedFrom: r.reporter_role === 'assigned' ? 'The assigned job' : 'An offer',
      reasonLabel: scopeReportReasonLabel(r.reason),
      brand: r.brand,
      model: r.model,
      manualHours: r.manual_hours == null ? null : Number(r.manual_hours),
      note: r.note,
      photoUrl,
      hasPhoto: Boolean(r.photo_path),
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at,
      reviewNote: r.review_note,
      strikeApplied: r.strike_applied === true,
    };
  }));
  const rows = exclusions.rows.map(r => ({
    id: r.id,
    easerId: r.easer_id,
    easerName: names.get(r.easer_id) || 'Easer',
    reason: r.reason,
    label: DISPATCH_EXCLUSION_LABELS[r.reason] || r.reason,
    appliesToDate: r.applies_to_date,
    active: exclusionApplies(r, booking),
    createdAt: r.created_at,
    clearedAt: r.cleared_at,
  }));
  const unavailable = [];
  if (reports.missing) unavailable.push('Size reports need migration 153.');
  if (reports.error) unavailable.push(`Size reports could not be read: ${reports.error}`);
  if (exclusions.missing) unavailable.push('Dispatch exclusions need migration 152.');
  if (exclusions.error) unavailable.push(`Dispatch exclusions could not be read: ${exclusions.error}`);
  // Whether the job is on hold is the booking's saved pause, never inferred
  // from a report existing.
  return res.status(200).json({ ok: true, bookingId, held: booking.dispatch_paused === true, bookingStatus: booking.status || null, scopeReports, exclusions: rows, unavailable });
}

function easerReviewEmail({ firstName, ref, service, decision, strikes }) {
  const lines = decision === SCOPE_REPORT_STATUS.CONFIRMED
    ? ['Your size report is confirmed.', 'The job stays on hold while we update it.']
    : ['The job matches the booking.', strikes > 0
      ? `Your cancellation of this job counts as ${strikes} reliability strike${strikes === 1 ? '' : 's'}.`
      : 'Nothing changes on your account.'];
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;padding:2rem;color:#1a1a1a">
    <p style="font-size:15px;line-height:1.7">Hi ${esc(firstName)},</p>
    <p style="font-size:15px;line-height:1.7">We checked your size report for ${esc(service || 'your job')} (${esc(ref)}). ${lines.map(esc).join(' ')}</p>
    <p style="margin:22px 0;text-align:center"><a href="${SITE}/assembler/my-assignments" style="display:inline-block;background:#00BFFF;color:#0b1f33;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px">Open your jobs</a></p>
  </div>`;
}

async function review(req, res, sb) {
  const reportId = String(req.body?.reportId || '').trim();
  const decision = String(req.body?.decision || '').trim();
  const note = String(req.body?.note || '').trim().slice(0, 1200) || null;
  const applyStrike = req.body?.applyStrike === true;
  if (!reportId) return res.status(400).json({ error: 'reportId is required' });
  if (!DECISIONS.has(decision)) return res.status(400).json({ error: 'decision must be confirmed or rejected' });
  if (applyStrike && decision !== SCOPE_REPORT_STATUS.REJECTED) {
    return res.status(400).json({ error: 'A strike can be applied only when the job matches the booking.' });
  }

  const { data: report, error } = await sb.from(SCOPE_REPORTS_TABLE)
    .select('id, booking_id, reporter_id, status, reason').eq('id', reportId).maybeSingle();
  if (error) return res.status(503).json({ error: 'The size report could not be loaded.' });
  if (!report) return res.status(404).json({ error: 'Size report not found' });
  if (report.status !== SCOPE_REPORT_STATUS.OPEN) return res.status(409).json({ error: 'This size report was already reviewed. Refresh the booking.' });

  const { data: booking } = await sb.from('bookings').select('id, ref, service').eq('id', report.booking_id).maybeSingle();
  const { data: easer } = await sb.from('profiles').select('id, full_name, email').eq('id', report.reporter_id).maybeSingle();
  const easerName = easer?.full_name || 'The Easer';

  const { data: updated, error: updateErr } = await sb.from(SCOPE_REPORTS_TABLE)
    .update({ status: decision, reviewed_at: new Date().toISOString(), review_note: note })
    .eq('id', report.id)
    .eq('status', SCOPE_REPORT_STATUS.OPEN)
    .select('id');
  if (updateErr) return res.status(503).json({ error: 'The review could not be saved.' });
  if (!updated?.length) return res.status(409).json({ error: 'This size report was already reviewed. Refresh the booking.' });

  let strike = { applied: false, strikes: 0 };
  let paused = false;
  let strikeWarning = null;
  if (decision === SCOPE_REPORT_STATUS.REJECTED) {
    await clearDispatchExclusions(sb, {
      bookingId: report.booking_id, easerId: report.reporter_id, reason: DISPATCH_EXCLUSION_REASONS.SCOPE_REPORTED, clearedBy: 'owner',
    });
    if (applyStrike) {
      strike = await applyWaivedScopeStrike(sb, { bookingId: report.booking_id, easerId: report.reporter_id, easerName, scopeReportId: report.id, note });
      if (!strike.ok) strikeWarning = strike.error;
      else if (!strike.applied) {
        strikeWarning = strike.reason === 'already_applied'
          ? 'The strike was already applied.'
          : 'No cancellation followed this report, so there is no strike to apply.';
      } else {
        await sb.from(SCOPE_REPORTS_TABLE).update({ strike_applied: true }).eq('id', report.id);
        const summary = await loadEaserStrikeSummary(sb, report.reporter_id).catch(() => null);
        if (summary) {
          const pause = await pauseEaserIfOverLimit(sb, { easerId: report.reporter_id, easerName, strikes: summary.strikes, bookingId: report.booking_id });
          paused = pause.paused === true;
        }
      }
    }
  }

  await logActivity(sb, {
    bookingId: report.booking_id,
    eventType: 'scope_report_reviewed',
    actorType: 'owner',
    actorName: 'Owner',
    description: decision === SCOPE_REPORT_STATUS.CONFIRMED
      ? `Owner confirmed ${easerName}'s size report (${scopeReportReasonLabel(report.reason)}). The job stays on hold.`
      : `Owner found the job matches the booking (${easerName}'s size report)${strike.applied ? `; ${strike.strikes} strike${strike.strikes === 1 ? '' : 's'} applied` : ''}`,
    metadata: { scopeReportId: report.id, decision, easerId: report.reporter_id, strikeApplied: strike.applied === true, strikes: strike.strikes || 0, note },
  });

  // One message to the Easer with the outcome (Rule 10).
  const firstName = String(easer?.full_name || 'there').trim().split(/\s+/)[0];
  const ref = booking?.ref || '';
  const [mail, push] = await Promise.all([
    easer?.email ? sendEmail({
      to: easer.email,
      subject: `Your size report for ${ref}`,
      html: easerReviewEmail({ firstName, ref, service: booking?.service, decision, strikes: strike.applied ? strike.strikes : 0 }),
      replyTo: ownerEmail(),
      meta: { bookingId: report.booking_id, notificationType: 'scope_report_reviewed', recipientType: 'easer', recipientUserId: report.reporter_id, notificationKey: `scope-report-reviewed:${report.id}` },
    }).catch(() => ({ ok: false })) : Promise.resolve({ ok: false }),
    sendPushToUser(report.reporter_id, {
      title: 'Size report update',
      body: decision === SCOPE_REPORT_STATUS.CONFIRMED ? `${ref}: your size report is confirmed.` : `${ref}: the job matches the booking.`,
      url: '/assembler/my-assignments',
      jobId: report.booking_id,
    }, { bookingId: report.booking_id, notificationType: 'scope_report_reviewed', recipientType: 'easer' }).catch(() => ({ ok: false })),
  ]);

  return res.status(200).json({
    ok: true,
    report: { id: report.id, status: decision },
    strikeApplied: strike.applied === true,
    strikes: strike.strikes || 0,
    paused,
    strikeWarning,
    easerTold: Boolean(mail?.ok || push?.ok),
  });
}

async function clearExclusion(req, res, sb) {
  const bookingId = String(req.body?.bookingId || '').trim();
  const exclusionId = String(req.body?.exclusionId || '').trim();
  if (!bookingId || !exclusionId) return res.status(400).json({ error: 'bookingId and exclusionId are required' });
  const result = await clearDispatchExclusions(sb, { bookingId, exclusionId, clearedBy: 'owner' });
  if (result.missing) return res.status(503).json({ error: 'Dispatch exclusions need migration 152.' });
  if (!result.ok) return res.status(503).json({ error: 'The exclusion could not be cleared.' });
  if (!result.cleared) return res.status(409).json({ error: 'That exclusion was already cleared. Refresh the booking.' });
  await logActivity(sb, {
    bookingId,
    eventType: 'dispatch_exclusion_cleared',
    actorType: 'owner',
    actorName: 'Owner',
    description: 'Owner cleared a dispatch exclusion: that Easer may be offered this job again',
    metadata: { exclusionId },
  });
  return res.status(200).json({ ok: true, cleared: result.cleared });
}

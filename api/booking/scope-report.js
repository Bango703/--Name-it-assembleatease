import { randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { getSupabase } from '../_supabase.js';
import { MAX_UPLOAD_BYTES } from '../_upload-limits.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { logActivity } from './_activity.js';
import { BOOKING_STATUS, DISPATCH_OFFER_STATUS, SCOPE_REPORT_REASONS, SCOPE_REPORT_STATUS } from '../_source-of-truth.js';
import { ALLOWED_MIME, MIME_EXT, matchesMagic } from './upload-evidence.js';
import { DISPATCH_EXCLUSION_REASONS, isMissingTableError, writeDispatchExclusion } from './_dispatch-exclusions.js';
import { SCOPE_REPORTS_TABLE, SCOPE_REPORT_BUCKET, loadOpenScopeReport, loadReviewedScopeReports, scopeReportReasonLabel } from './_scope-reports.js';

// The real ceiling is Vercel's 4.5 MB request body, which this setting cannot
// raise. Kept just above MAX_UPLOAD_BYTES so the two never contradict.
export const config = { api: { bodyParser: { sizeLimit: '5mb' } } };

const SITE = 'https://www.assembleatease.com';
const MAX_RAW_BYTES = MAX_UPLOAD_BYTES;
const REASON_CODES = new Set(SCOPE_REPORT_REASONS.map(r => r.code));
// An assigned Easer reports up to arrival; once there, extra work is added on the job.
const ASSIGNED_STATUSES = [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.EN_ROUTE];
const COLUMNS = 'id, booking_id, reporter_id, reporter_role, reason, status, created_at';

const SENT_ASSIGNED = 'Size report sent. The job is on hold. If you give it back now, there is no cancellation strike.';
const SENT_OFFER = 'Size report sent. The job is on hold. We will let you know when it changes.';
const SENT_ASSIGNED_NO_HOLD = 'Size report sent. If you give the job back now, there is no cancellation strike.';
const SENT_NO_HOLD = 'Size report sent. We will let you know when the job changes.';
// On the way, a job cannot be given back from the app (drop-job.js takes only
// a confirmed job), so the message points to the way that works.
const SENT_EN_ROUTE = 'Size report sent. To give the job back, use Get help on this job.';

/** The Easer's message: what is true about the hold, and the next step that works. */
function sentMessage({ reporterRole, bookingStatus, held }) {
  if (reporterRole === 'assigned' && bookingStatus === BOOKING_STATUS.EN_ROUTE) return SENT_EN_ROUTE;
  if (reporterRole === 'assigned') return held ? SENT_ASSIGNED : SENT_ASSIGNED_NO_HOLD;
  return held ? SENT_OFFER : SENT_NO_HOLD;
}

/**
 * POST /api/booking/scope-report — an Easer reports that a job is bigger than
 * the booking says (owner, 2026-12-23). Easer JWT.
 *
 * Body: { bookingId, reason, brand?, model, manualHours?, note?, fileBase64, mimeType }
 *   reason  one of SCOPE_REPORT_REASONS (api/_source-of-truth.js)
 *   photo   the manual cover or the box label. Required: there is no table of
 *           known models yet, so no model is known without one.
 *
 * Only the Easer holding an open offer on the job, or assigned to it (before
 * arrival), may report it. One open report per booking: the same Easer sending
 * it again gets the report already open (a retry is never an error).
 *
 * The report holds the booking (never offered again at the booked price),
 * keeps the reporter off it, withdraws other open offers, and tells the owner
 * once. The owner reviews it on the booking (api/owner/easer-signals.js).
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: { user }, error: authErr } = await userClient.auth.getUser(auth.replace('Bearer ', ''));
  if (authErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const bookingId = String(body.bookingId || '').trim();
  const reason = String(body.reason || '').trim();
  const brand = String(body.brand || '').trim();
  const model = String(body.model || '').trim();
  const note = String(body.note || '').trim();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  if (!REASON_CODES.has(reason)) return res.status(400).json({ error: 'Choose what is different about the job.', code: 'REASON_REQUIRED' });
  if (model.length < 2 || model.length > 160) return res.status(400).json({ error: 'Enter the model name from the box or the manual.', code: 'MODEL_REQUIRED' });
  if (brand.length > 120) return res.status(400).json({ error: 'The brand must be 120 characters or fewer.' });
  if (note.length > 1200) return res.status(400).json({ error: 'Additional details must be 1,200 characters or fewer.' });
  let manualHours = null;
  if (body.manualHours !== undefined && body.manualHours !== null && String(body.manualHours).trim() !== '') {
    const hours = Number(body.manualHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 200) {
      return res.status(400).json({ error: 'Enter the hours printed on the manual, or leave it blank.', code: 'HOURS_INVALID' });
    }
    manualHours = Math.round(hours * 10) / 10;
  }
  if (typeof body.fileBase64 !== 'string' || !body.fileBase64) {
    return res.status(400).json({ error: 'Add a photo of the manual cover or the box label.', code: 'PHOTO_REQUIRED' });
  }
  if (!ALLOWED_MIME.has(body.mimeType)) {
    return res.status(400).json({ error: 'Send the photo as a JPEG, PNG, WebP or HEIC image.', code: 'PHOTO_TYPE' });
  }

  const sb = getSupabase();
  const { data: profile, error: profileErr } = await sb.from('profiles')
    .select('role, full_name').eq('id', user.id).maybeSingle();
  if (profileErr) return res.status(503).json({ error: 'Your account could not be checked. Nothing was sent. Try again.' });
  if (!profile || profile.role !== 'assembler') return res.status(403).json({ error: 'An Easer account is required to report a job.' });
  const easerName = profile.full_name || 'An Easer';

  const { data: booking, error: bookingErr } = await sb.from('bookings')
    .select('id, ref, service, date, time, status, service_city, assembler_id, assembler_name, assembler_accepted_at, dispatch_paused, needs_manual_dispatch, financial_operation_key')
    .eq('id', bookingId).maybeSingle();
  if (bookingErr) return res.status(503).json({ error: 'The job could not be loaded. Nothing was sent. Try again.' });
  if (!booking) return res.status(404).json({ error: 'Job not found' });

  // ── Who may report: the assigned Easer, or one holding an open offer ──────
  let reporterRole = null;
  if (booking.assembler_id === user.id) {
    if (!ASSIGNED_STATUSES.includes(booking.status)) {
      return res.status(409).json({ error: 'You are at the job. Add the extra work on the job instead.', code: 'ALREADY_ARRIVED' });
    }
    reporterRole = 'assigned';
  } else if (!booking.assembler_id && booking.status === BOOKING_STATUS.CONFIRMED) {
    const { data: offers, error: offerErr } = await sb.from('dispatch_offers')
      .select('id, expires_at')
      .eq('booking_id', booking.id)
      .eq('easer_id', user.id)
      .eq('offer_status', DISPATCH_OFFER_STATUS.SENT);
    if (offerErr) return res.status(503).json({ error: 'Your offer could not be checked. Nothing was sent. Try again.' });
    if ((offers || []).some(o => new Date(o.expires_at).getTime() > Date.now())) reporterRole = 'offer';
  }
  if (!reporterRole) return res.status(403).json({ error: 'This job is not assigned or offered to you.' });
  if (booking.financial_operation_key) {
    return res.status(409).json({ error: 'This job is briefly locked. Try again in a moment.' });
  }

  // ── One open report per booking ───────────────────────────────────────────
  const existing = await loadOpenScopeReport(sb, booking.id);
  if (existing.missing) return res.status(503).json({ error: 'Size reports are not available yet. Use Get help on this job.', code: 'SCOPE_REPORTS_UNAVAILABLE' });
  if (existing.error) return res.status(503).json({ error: 'The job could not be checked. Nothing was sent. Try again.' });
  if (existing.report) return alreadyOpen(res, existing.report, user.id, reporterRole, booking);
  // One report per Easer per booking: once the owner reviewed theirs, a second
  // one from the same Easer on the same job is refused.
  const reviewed = await loadReviewedScopeReports(sb, booking.id, user.id);
  if (reviewed.error) return res.status(503).json({ error: 'The job could not be checked. Nothing was sent. Try again.' });
  if (reviewed.rows.length) {
    return res.status(409).json({ error: 'We already checked your size report for this job. Use Get help on this job.', code: 'SCOPE_REPORT_ALREADY_REVIEWED' });
  }

  // ── The photo (same checks and limits as every job photo) ─────────────────
  const raw = body.fileBase64.includes(',') ? body.fileBase64.split(',')[1] : body.fileBase64;
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch { return res.status(400).json({ error: 'The photo could not be read. Take it again.' }); }
  if (!buf.length) return res.status(400).json({ error: 'The photo could not be read. Take it again.' });
  if (buf.length > MAX_RAW_BYTES) return res.status(400).json({ error: `The photo is over the ${(MAX_RAW_BYTES / 1048576).toFixed(1)} MB limit. Take it again at a lower resolution.` });
  if (!matchesMagic(body.mimeType, buf)) return res.status(400).json({ error: 'The photo could not be read. Take it again.' });

  const photoPath = `scope-reports/${booking.id}/${randomUUID()}.${MIME_EXT[body.mimeType]}`;
  const { error: uploadErr } = await sb.storage.from(SCOPE_REPORT_BUCKET).upload(photoPath, buf, { contentType: body.mimeType, upsert: false });
  if (uploadErr) {
    console.error('[scope-report] photo upload failed:', uploadErr.message || uploadErr);
    return res.status(503).json({ error: 'The photo could not be saved. Nothing was sent. Try again.' });
  }
  const removePhoto = () => sb.storage.from(SCOPE_REPORT_BUCKET).remove([photoPath]).catch(() => {});

  const { data: report, error: insertErr } = await sb.from(SCOPE_REPORTS_TABLE).insert({
    booking_id: booking.id,
    reporter_id: user.id,
    reporter_role: reporterRole,
    reason,
    brand: brand || null,
    model,
    manual_hours: manualHours,
    note: note || null,
    photo_path: photoPath,
    status: SCOPE_REPORT_STATUS.OPEN,
  }).select(COLUMNS).single();
  if (insertErr || !report) {
    await removePhoto();
    if (insertErr?.code === '23505') {
      // Another report opened between the check and the write.
      const again = await loadOpenScopeReport(sb, booking.id);
      if (again.report) return alreadyOpen(res, again.report, user.id, reporterRole, booking);
    }
    if (isMissingTableError(insertErr)) return res.status(503).json({ error: 'Size reports are not available yet. Use Get help on this job.', code: 'SCOPE_REPORTS_UNAVAILABLE' });
    console.error('[scope-report] insert failed:', insertErr?.message || 'no row');
    return res.status(503).json({ error: 'The size report could not be saved. Nothing was sent. Try again.' });
  }

  // ── Hold the booking: nothing goes out at the booked price ────────────────
  // With an Easer on it, the pause alone stops dispatch; with nobody on it the
  // job also waits for the owner (needs_manual_dispatch), as Live Ops expects.
  // The write holds only the job as it was read: still unassigned for an
  // offer, still this Easer's for an assignment. If another Easer took it in
  // between, nothing is held and the owner email says so.
  const hold = reporterRole === 'assigned' ? { dispatch_paused: true } : { dispatch_paused: true, needs_manual_dispatch: true };
  let holdQuery = sb.from('bookings').update(hold).eq('id', booking.id);
  holdQuery = reporterRole === 'assigned' ? holdQuery.eq('assembler_id', user.id) : holdQuery.is('assembler_id', null);
  const { data: heldRows, error: holdWriteErr } = await holdQuery.select('id');
  const holdErr = holdWriteErr || (!(heldRows || []).length ? { message: 'The job changed before it could be held.' } : null);
  let offersWithdrawn = 0;
  let offersError = null;
  if (reporterRole === 'offer' && !holdErr) {
    const { data: withdrawn, error } = await sb.from('dispatch_offers')
      .update({ offer_status: DISPATCH_OFFER_STATUS.CANCELLED })
      .eq('booking_id', booking.id)
      .eq('offer_status', DISPATCH_OFFER_STATUS.SENT)
      .neq('easer_id', user.id)
      .select('id');
    offersWithdrawn = (withdrawn || []).length;
    offersError = error?.message || null;
  }
  const exclusion = await writeDispatchExclusion(sb, {
    bookingId: booking.id, easerId: user.id, reason: DISPATCH_EXCLUSION_REASONS.SCOPE_REPORTED, createdBy: 'easer',
  });

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'scope_reported',
    actorType: 'easer',
    actorId: user.id,
    actorName: easerName,
    description: `${easerName} reported the job is bigger than booked (${scopeReportReasonLabel(reason)}).${holdErr ? ' The hold did not save.' : ' The job is on hold for your review.'}`,
    metadata: {
      scopeReportId: report.id, reporterRole, reason, brand: brand || null, model, manualHours,
      holdSaved: !holdErr, holdError: holdErr?.message || null, offersWithdrawn, offersError,
      exclusionRecorded: exclusion.ok,
    },
  });

  const lines = [
    ['Model', [brand, model].filter(Boolean).join(' ')],
    ['Hours on the manual', manualHours == null ? 'Not given' : String(manualHours)],
    ['What is different', scopeReportReasonLabel(reason)],
    ['Reported from', reporterRole === 'assigned' ? 'the assigned job' : 'an offer (other open offers were withdrawn)'],
  ];
  await sendEmail({
    to: ownerEmail(),
    subject: `Size report: ${booking.ref} — ${easerName} says it is bigger than booked`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem">
      <h3 style="color:#b45309;margin:0 0 8px">Size report: ${esc(booking.ref)}</h3>
      <p><strong>${esc(easerName)}</strong> says ${esc(booking.service || 'the job')} is bigger than booked.</p>
      <table style="font-size:14px;border-collapse:collapse">${lines.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#71717a">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`).join('')}</table>
      ${note ? `<p><strong>Details:</strong> ${esc(note)}</p>` : ''}
      <p>${holdErr ? '<strong>The hold could not be saved. Pause dispatch on the booking.</strong>' : 'The job is on hold and is not offered to anyone.'} ${esc(easerName)} is kept off it. A cancellation by ${esc(easerName)} carries no strike while the report is open.</p>
      <p>Open the booking to see the photo, then confirm the report or mark it as matching the booking.</p>
      <p><a href="${SITE}/owner/#bookings" style="color:#00BFFF">Open the owner dashboard</a></p>
    </div>`,
    meta: { bookingId: booking.id, notificationType: 'scope_report_opened', recipientType: 'owner' },
  }).catch(() => {});

  return res.status(200).json({
    ok: true,
    report: { id: report.id, status: report.status },
    held: !holdErr,
    // Never say "on hold" when the hold did not save; the owner email says so.
    message: sentMessage({ reporterRole, bookingStatus: booking.status, held: !holdErr }),
  });
}

// A retry of an open report. "On hold" only when the booking's pause is saved.
function alreadyOpen(res, report, userId, reporterRole, booking) {
  const held = booking?.dispatch_paused === true;
  if (report.reporter_id === userId) {
    return res.status(200).json({
      ok: true,
      alreadyOpen: true,
      report: { id: report.id, status: report.status },
      held,
      message: sentMessage({ reporterRole, bookingStatus: booking?.status, held }),
    });
  }
  return res.status(409).json({
    error: held ? 'A size report is already open on this job. The job is on hold.' : 'A size report is already open on this job.',
    code: 'SCOPE_REPORT_OPEN',
  });
}

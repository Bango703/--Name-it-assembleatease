import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { appointmentTimestampMs, chicagoTodayIso } from '../booking/_appt-date.js';
import { logCron } from './_cron-logger.js';
import { formatUsPhone } from '../_phone.js';
import { isOwnerManualOfflineBooking } from '../_owner-easer.js';
import { isOpenCustomQuote, isQuoteAwaitingPrice, quoteSlotStillOpen } from '../booking/_quote-state.js';
import { bookingStage, BOOKING_STAGE } from '../booking/_booking-stage.js';
import { buildLeadQueue, householdHintLine, leadAlarmDue, leadDisplayName, LEAD_ALERT_EVENT, OVERDUE_REPEAT_HOURS } from '../_lead-queue.js';

/**
 * GET /api/cron/ops-alert  — every 30 min.
 *
 * The owner dashboard's Live Ops view already shows everything, but only when
 * the owner is looking at it. This pushes the URGENT, owner-action-required
 * states to email so a problem reaches them even when the dashboard is closed.
 *
 * Each issue on a booking emails at most twice (an activity_logs
 * 'ops_alert_sent' row records each step with metadata { issueCode,
 * issueVersion, stage }):
 *   - once when it is first seen (stage 'alert');
 *   - once more when its deadline passes, if the first email came before it
 *     (stage 'escalation'): a staffing issue 24 hours before the appointment
 *     (2 hours for a job today with nobody on it), a sent quote 48 hours after
 *     it was sent, a return visit at its time;
 *   - after that it is listed in the daily summary (api/cron/daily-summary.js,
 *     loadOpenOpsIssues) until it is resolved, never emailed again.
 * An issue's version is the facts it is about (the date and time, the Easer
 * assigned, the quote sent). A changed fact is a new issue and starts again.
 * Rows written before this rule (no issueCode) count as the first email when
 * they are under six hours old, the old repeat window.
 *
 * Issues:
 *   CRITICAL  today's job, no Pro assigned, appointment within 6 hours
 *   HIGH      needs_manual_dispatch — auto-dispatch gave up, owner must assign
 *   MEDIUM    Pro assigned but hasn't accepted 45+ min after assignment
 *   HIGH      a request waiting for a reply: the lead ladder, after the constants
 *   HIGH      custom quote sent to the customer, but its
 *             requested time has passed (it cannot be approved until re-dated)
 *
 * A custom quote is never "no Pro assigned": it is not a job until the customer
 * approves it (2026-10-28, Tyler Finn's Smart Home request).
 *
 * Routine, non-urgent unassigned jobs are left to the auto-dispatch cron.
 */
const NO_ACCEPT_MIN   = 45;
const CRITICAL_WINDOW_HRS = 6;
const STAFFING_ESCALATE_HRS = 24;
const TODAY_UNSTAFFED_ESCALATE_HRS = 2;
const QUOTE_ESCALATE_HRS = 48;
const LEGACY_ALERT_WINDOW_HRS = 6;
export const OPS_ALERT_EVENT = 'ops_alert_sent';
export const OPS_ALERT_STAGE = Object.freeze({ ALERT: 'alert', ESCALATION: 'escalation' });

/*
 * The lead ladder (owner, 2026-12-19: a contact-form request sat 46 days with
 * no alarm). Every request in api/_lead-queue.js that owes a reply is emailed
 * at 60 minutes, at 75% of its reply deadline, at the deadline, then every six
 * hours: quote bookings, contact-form and phone requests alike. Held, waiting
 * and likely-booked requests never page. A request that may already be booked
 * (an "Already booked?" hint) still pages, and its row carries the hint. The
 * queue decides which requests page; this file only sends, and it needs no AI,
 * so the alarms keep running when the agent is down. Each step is recorded as
 * an activity_logs 'lead_alert_sent' row once the email is accepted.
 */

/** The urgent issue on one booking, or null. Pure, for scripts/test-quote-not-a-job.mjs. */
export function classifyOpsIssue(b, { now = Date.now(), todayStr = chicagoTodayIso(new Date(now)) } = {}) {
  // A test booking (the App Review job) never needs the owner (owner,
  // 2026-11-08: AAE-KM7FD6S85G emailed "needs manual assignment" every six
  // hours). Same rule as no-show-check, unassigned-escalation and Live Ops.
  if (b.is_test_booking === true) return null;
  let issue = null;
  const effectiveDate = b.return_visit_required ? b.return_visit_date : b.date;
  const effectiveTime = b.return_visit_required ? b.return_visit_time : b.time;

  if (isOpenCustomQuote(b)) {
    const asked = `${b.date || 'no date'}${b.time ? ' ' + b.time : ''}`;
    // Waiting for the owner's price is a request owed a reply: the lead
    // ladder (api/_lead-queue.js) owns it, so it is never alerted twice.
    if (isQuoteAwaitingPrice(b)) {
      issue = null;
    } else if (!quoteSlotStillOpen(b, new Date(now))) {
      // Not open: started, or today and inside the same-day lead time
      // (api/booking/_booking-slots.js), the words quote-approve.js uses.
      const sentMs = Date.parse(b.quote_sent_at || '');
      issue = {
        sev: 'HIGH',
        label: `Quote not approved yet and the requested time (${asked}) has passed or is too soon to staff — resend it with a new date`,
        code: 'quote_slot_passed',
        version: `${b.date || ''}|${b.time || ''}|${b.quote_sent_at || ''}`,
        escalateAtMs: Number.isFinite(sentMs) ? sentMs + QUOTE_ESCALATE_HRS * 3600000 : null,
      };
    }
  } else if (b.return_visit_required && effectiveDate && effectiveDate <= todayStr) {
    const overdue = effectiveDate < todayStr;
    issue = {
      sev: overdue ? 'CRITICAL' : 'HIGH',
      label: overdue
        ? `Return visit overdue since ${effectiveDate} — ${b.return_visit_remaining_scope || 'remaining work is still open'}`
        : `Return visit today at ${effectiveTime || 'TBD'} — ${b.return_visit_remaining_scope || 'remaining work'}`,
      code: overdue ? 'return_visit_overdue' : 'return_visit_today',
      version: `${effectiveDate}|${effectiveTime || ''}`,
      escalateAtMs: overdue ? null : appointmentTimestampMs(effectiveDate, effectiveTime),
    };
  } else if (b.needs_manual_dispatch && !b.assembler_id && b.status === 'confirmed') {
    issue = {
      sev: 'HIGH',
      label: b.dispatch_status === 'manual_required'
        ? 'Needs manual assignment (auto-dispatch gave up)'
        : 'Needs manual assignment (automatic dispatch is not sending offers for it)',
      code: 'needs_manual_assignment',
      version: `${b.date || ''}|${b.time || ''}`,
      escalateAtMs: staffingDeadlineMs(b.date, b.time, STAFFING_ESCALATE_HRS),
    };
  } else if (isOwnerManualOfflineBooking(b) && !b.assembler_id && b.status === 'confirmed') {
    issue = {
      sev: 'HIGH',
      label: 'Owner-created offline booking needs the configured owner-Easer assignment or owner completion plan',
      code: 'owner_offline_unassigned',
      version: `${b.date || ''}|${b.time || ''}`,
      escalateAtMs: staffingDeadlineMs(b.date, b.time, STAFFING_ESCALATE_HRS),
    };
  } else if (effectiveDate === todayStr && !b.assembler_id && ['pending', 'confirmed'].includes(b.status)) {
    const apptMs = appointmentTimestampMs(effectiveDate, effectiveTime);
    const hrsAway = apptMs != null ? (apptMs - now) / 3600000 : 99;
    if (hrsAway <= CRITICAL_WINDOW_HRS) {
      // An unpaid checkout is the customer's move, not a job nobody staffed
      // (booking/_booking-stage.js; only status and payment status are read,
      // both selected below).
      const version = `${effectiveDate}|${effectiveTime || ''}`;
      issue = bookingStage(b) === BOOKING_STAGE.PAYMENT_UNFINISHED
        ? { sev: 'HIGH', label: `Today at ${effectiveTime || 'TBD'} — the customer has not finished paying, so no Pro can be assigned`, code: 'today_payment_unfinished', version, escalateAtMs: null }
        : { sev: 'CRITICAL', label: `Today at ${effectiveTime || 'TBD'} — no Pro assigned, ~${Math.max(0, Math.round(hrsAway))}h away`, code: 'today_unstaffed', version, escalateAtMs: apptMs != null ? apptMs - TODAY_UNSTAFFED_ESCALATE_HRS * 3600000 : null };
    }
  } else if (b.assembler_id && !b.assembler_accepted_at && b.status === 'confirmed' && b.assigned_at) {
    const mins = (now - new Date(b.assigned_at).getTime()) / 60000;
    if (mins >= NO_ACCEPT_MIN) {
      issue = {
        sev: 'MEDIUM',
        label: `${b.assembler_name || 'Assigned Pro'} hasn't accepted — ${Math.round(mins)} min since assigned`,
        code: 'not_accepted',
        version: `${b.assembler_id}|${b.assigned_at}`,
        escalateAtMs: staffingDeadlineMs(b.date, b.time, STAFFING_ESCALATE_HRS),
      };
    }
  }
  return issue;
}

/** The moment `hours` before an appointment, or null when it has no usable time. */
function staffingDeadlineMs(date, time, hours) {
  const apptMs = date ? appointmentTimestampMs(date, time) : null;
  return apptMs == null ? null : apptMs - hours * 3600000;
}

/**
 * Which email this issue is due, given the 'ops_alert_sent' rows already
 * written for its booking: OPS_ALERT_STAGE.ALERT, OPS_ALERT_STAGE.ESCALATION or
 * null (nothing to send). Pure, for scripts/test-ops-alert-once.mjs.
 *   prior: [{ metadata, created_at }]
 */
export function opsAlertStageDue(issue, prior = [], now = Date.now()) {
  if (!issue || !issue.code) return null;
  const legacyFloor = now - LEGACY_ALERT_WINDOW_HRS * 3600000;
  const sent = [];
  for (const row of prior || []) {
    const at = Date.parse(row?.created_at || '');
    const meta = row?.metadata || {};
    if (!meta.issueCode) {
      // Written before this rule: it stood for "already emailed" for six hours.
      if (Number.isFinite(at) && at >= legacyFloor) sent.push({ stage: OPS_ALERT_STAGE.ALERT, at });
      continue;
    }
    if (meta.issueCode !== issue.code || String(meta.issueVersion ?? '') !== String(issue.version ?? '')) continue;
    sent.push({ stage: meta.stage === OPS_ALERT_STAGE.ESCALATION ? OPS_ALERT_STAGE.ESCALATION : OPS_ALERT_STAGE.ALERT, at });
  }
  if (!sent.length) return OPS_ALERT_STAGE.ALERT;
  if (sent.some(r => r.stage === OPS_ALERT_STAGE.ESCALATION)) return null;
  const deadline = Number(issue.escalateAtMs);
  if (!Number.isFinite(deadline) || now < deadline) return null;
  // An alert sent at or after the deadline already was the late one.
  const firstAt = Math.min(...sent.map(r => (Number.isFinite(r.at) ? r.at : now)));
  return firstAt < deadline ? OPS_ALERT_STAGE.ESCALATION : null;
}

/**
 * The bookings ops-alert watches, each with its issue. Returns
 * { rows: [{ b, sev, label, code, version, escalateAtMs }], error }. The daily
 * summary reads the same list, so the email and the summary never disagree
 * about which issues are open.
 */
export async function loadOpenOpsIssues(sb, { now = Date.now() } = {}) {
  const todayStr = chicagoTodayIso(new Date(now));
  const { data: bookings, error } = await sb
    .from('bookings')
    .select('id, ref, service, source, payment_status, customer_name, customer_phone, date, time, return_visit_required, return_visit_date, return_visit_time, return_visit_remaining_scope, status, assembler_id, assembler_name, assembler_accepted_at, assigned_at, needs_manual_dispatch, dispatch_status, quote_sent_at, payment_method_type, is_test_booking, created_at')
    .or('status.in.(pending,confirmed,en_route,arrived,in_progress),and(status.eq.completed,return_visit_required.eq.true)')
    .limit(200);
  if (error) return { rows: [], error };
  const rows = [];
  for (const b of bookings || []) {
    const issue = classifyOpsIssue(b, { now, todayStr });
    if (issue) rows.push({ b, ...issue });
  }
  return { rows, error: null };
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const t = Date.now();
  const sb = getSupabase();
  const now = Date.now();

  const { rows: open, error } = await loadOpenOpsIssues(sb, { now });

  if (error) {
    console.error('ops-alert query error:', error);
    await logCron('ops-alert', { status: 'error', error: error.message, duration: Date.now() - t });
    return res.status(500).json({ error: 'Query failed' });
  }

  // ── Which email each open issue is due (opsAlertStageDue) ──
  const issues = [];
  let priorWarning = null;
  const priorByBooking = new Map();
  if (open.length) {
    try {
      const { data: prior, error: priorError } = await sb
        .from('activity_logs')
        .select('booking_id, metadata, created_at')
        .in('booking_id', open.map(o => o.b.id))
        .eq('event_type', OPS_ALERT_EVENT)
        .order('created_at', { ascending: false })
        .limit(5000);
      if (priorError) throw priorError;
      for (const row of prior || []) {
        if (!priorByBooking.has(row.booking_id)) priorByBooking.set(row.booking_id, []);
        priorByBooking.get(row.booking_id).push(row);
      }
    } catch (e) {
      // Better a repeat than a miss: every issue reads as not yet emailed.
      priorWarning = `Earlier owner alerts could not be read: ${e?.message || e}`;
    }
  }
  for (const item of open) {
    const stage = opsAlertStageDue(item, priorByBooking.get(item.b.id) || [], now);
    if (!stage) continue;
    issues.push({
      ...item,
      stage,
      label: stage === OPS_ALERT_STAGE.ESCALATION ? `Still open: ${item.label}` : item.label,
    });
  }

  // ── The lead ladder: every request owed a reply, from the one queue ──
  const { leadIssues, leadWarning } = await leadLadderIssues(sb, now);
  issues.push(...leadIssues);

  if (!issues.length) {
    const quietWarning = [priorWarning, leadWarning].filter(Boolean).join(' | ') || null;
    await logCron('ops-alert', { status: quietWarning ? 'warning' : 'ok', records: 0, error: quietWarning, duration: Date.now() - t });
    return res.status(200).json({ alerted: 0, leadWarning });
  }

  // Sort by severity for the digest
  const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };
  issues.sort((x, y) => order[x.sev] - order[y.sev]);

  const sevColor = { CRITICAL: '#dc2626', HIGH: '#ea580c', MEDIUM: '#b45309' };
  const rows = issues.map(({ b, lead, sev, label }) => {
    const ref = lead ? lead.ref : b.ref;
    const what = lead ? `${esc(lead.sourceLabel)} &bull; ${esc(lead.item || '')}` : esc(b.service || '');
    // An alert names a customer by first name and last initial, never in full.
    const who = lead ? lead.customer.displayName : (b.customer_name ? leadDisplayName(b.customer_name) : '');
    const phone = lead ? lead.contact?.phone : b.customer_phone;
    // "Already booked? AAE-..., H. family, same city Fischer": a look first, never a silence.
    const hint = lead ? householdHintLine(lead.hint) : '';
    return `
    <tr>
      <td style="padding:10px 12px;border-bottom:1px solid #f0f0f0;vertical-align:top">
        <span style="display:inline-block;font-size:10px;font-weight:800;letter-spacing:0.5px;color:#fff;background:${sevColor[sev]};border-radius:4px;padding:2px 6px">${sev}</span>
      </td>
      <td style="padding:10px 12px;border-bottom:1px solid #f0f0f0">
        <div style="font-size:14px;font-weight:700;color:#111">${esc(ref || '')} &bull; ${what}</div>
        <div style="font-size:13px;color:#52525b;margin-top:2px">${esc(label)}</div>${hint ? `
        <div style="font-size:13px;color:#b45309;margin-top:2px">${esc(hint)}. Check it on the Leads board.</div>` : ''}
        <div style="font-size:12px;color:#71717a;margin-top:2px">${esc(who)}${formatUsPhone(phone) ? ' &bull; <a href="tel:' + esc(phone) + '" style="color:#00BFFF">' + esc(formatUsPhone(phone)) + '</a>' : ''}</div>
      </td>
    </tr>`;
  }).join('');

  const critCount = issues.filter(i => i.sev === 'CRITICAL').length;
  const leadCount = issues.filter(i => i.lead).length;
  const bookingCount = issues.length - leadCount;
  const noun = leadCount && bookingCount
    ? `${issues.length} bookings and requests need`
    : leadCount
      ? `${leadCount} request${leadCount === 1 ? '' : 's'} need${leadCount === 1 ? 's' : ''} a reply`
      : `${bookingCount} booking${bookingCount === 1 ? '' : 's'} need`;
  const subject = leadCount && !bookingCount
    ? `${critCount ? 'Urgent: ' : ''}${noun}`
    : `${critCount ? 'Urgent: ' : ''}${noun} your attention`;

  let alerted = 0;
  let deliveryError = null;
  try {
    const emailResult = await sendEmail({
      to: ownerEmail(),
      subject,
      html: `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7;border-top:4px solid #dc2626"><tr><td style="padding:22px 20px">
    <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#dc2626">Action Needed</p>
    <p style="margin:0 0 16px;font-size:19px;font-weight:700">${esc(subject.replace(/^Urgent: /, ''))}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #f0f0f0;border-radius:8px;border-collapse:separate">${rows}</table>
    <p style="margin:0;text-align:center"><a href="https://www.assembleatease.com/owner/" style="display:inline-block;margin-top:18px;background:#00BFFF;color:#fff;padding:11px 26px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:700">Open Live Ops</a></p>
    <p style="margin:14px 0 0;font-size:11px;color:#a1a1aa">Each booking issue is emailed once, and once more at its deadline. After that it is listed in the daily summary until it is resolved. Routine unassigned jobs are handled by dispatch.</p>
  </td></tr></table>
</div></body></html>`,
      replyTo: ownerEmail(),
      meta: { notificationType: 'ops_alert', recipientType: 'owner', disableDedupe: true },
    });

    if (emailResult?.ok && !emailResult?.suppressed) {
      // Mark only confirmed delivery attempts so failed alerts remain retryable.
      for (const { b, lead, stage, sev, label, code, version } of issues) {
        if (lead) {
          await logActivity(sb, {
            bookingId: lead.bookingId || null,
            eventType: LEAD_ALERT_EVENT,
            actorType: 'system',
            actorName: 'ops_alert',
            description: `Owner alerted [${sev}]: ${lead.ref || lead.key} ${label}`,
            metadata: { severity: sev, leadKey: lead.key, stage, clockStartedAt: lead.clockStartedAt, source: lead.source, ref: lead.ref || null },
          });
          alerted++;
          continue;
        }
        await logActivity(sb, {
          bookingId: b.id,
          eventType: OPS_ALERT_EVENT,
          actorType: 'system',
          actorName: 'ops_alert',
          description: `Owner alerted [${sev}]: ${label}`,
          metadata: { severity: sev, issueCode: code, issueVersion: version, stage },
        });
        alerted++;
      }
      if (emailResult.logged === false) {
        deliveryError = emailResult.logError || 'Owner alert was delivered, but its notification log failed';
      }
    } else {
      deliveryError = emailResult?.error || emailResult?.reason || 'Owner alert email was not delivered';
    }
  } catch (e) {
    console.error('ops-alert email error:', e);
    deliveryError = e?.message || String(e);
  }

  const cronError = [deliveryError, priorWarning, leadWarning].filter(Boolean).join(' | ') || null;
  await logCron('ops-alert', { status: cronError ? 'warning' : 'ok', records: alerted, error: cronError, duration: Date.now() - t });
  return res.status(200).json({ alerted, refs: issues.map(i => (i.lead ? i.lead.ref : i.b.ref)), deliveryError, leadWarning });
}

/**
 * The lead ladder's rows for this run. Membership and the step come from
 * api/_lead-queue.js; this reads which steps were already emailed.
 * Returns { leadIssues, leadWarning }; never throws, so a lead read failure
 * cannot stop the booking alerts.
 */
export async function leadLadderIssues(sb, now = Date.now(), { buildQueue = buildLeadQueue } = {}) {
  let queue;
  try {
    queue = await buildQueue(sb, { now: new Date(now) });
  } catch (error) {
    return { leadIssues: [], leadWarning: `Leads could not be read: ${error?.message || error}` };
  }
  const warnings = (queue.unavailable || []).map(u => `${u.source}: ${u.reason}`);
  const paging = queue.paging || [];
  if (!paging.length) return { leadIssues: [], leadWarning: warnings.length ? `Leads partly read (${warnings.join('; ')})` : null };

  const since = Math.min(...paging.map(lead => Date.parse(lead.clockStartedAt || '') || now), now - OVERDUE_REPEAT_HOURS * 3600 * 1000);
  let sent = [];
  try {
    const { data, error } = await sb.from('activity_logs')
      .select('metadata, created_at')
      .eq('event_type', LEAD_ALERT_EVENT)
      .gte('created_at', new Date(since).toISOString())
      .order('created_at', { ascending: false })
      .limit(5000);
    if (error) throw error;
    sent = (data || []).map(row => ({
      leadKey: row.metadata?.leadKey,
      stage: row.metadata?.stage,
      clockStartedAt: row.metadata?.clockStartedAt,
      created_at: row.created_at,
    }));
  } catch (error) {
    // Same rule as the booking alerts: better a repeat than a miss.
    warnings.push(`earlier lead alerts could not be read: ${error?.message || error}`);
  }

  const leadIssues = [];
  for (const lead of paging) {
    const due = leadAlarmDue(lead, sent, now);
    if (due) leadIssues.push({ lead, stage: due.stage, sev: due.severity, label: due.label });
  }
  return { leadIssues, leadWarning: warnings.length ? `Leads partly read (${warnings.join('; ')})` : null };
}

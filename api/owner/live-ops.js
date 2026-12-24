import {
  expectedCompletionMs,
  captureDeadlineMs,
  pastAppointmentNotComplete,
  authorizedPaymentStillOpen,
} from '../booking/_authorization-window.js';
import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { loadHeldIdentityAlerts } from '../_identity-followup.js';
import { loadEaserPayAlerts } from '../_easer-pay-in-stripe.js';
import { loadInstantPayoutAlerts } from '../_instant-payout.js';
import { notificationOwnerAction } from '../_notification-display.js';
import { hasEffectiveEaserMembership } from '../_easer-membership.js';
import { getEaserReadiness } from '../_easer-readiness.js';
import { DISPATCH_PAYMENT_STATUSES, easerPayoutDueCents, isBookingPaymentReadyForDispatch, isBookingPaymentReadyForStaffing, isTerminalBookingStatus } from '../_source-of-truth.js';
import { payoutPauseCategory } from '../_payout-pause.js';
import { chicagoTodayIso, appointmentTimestampMs } from '../booking/_appt-date.js';
import { arrivalFollowUp, appointmentNeedsNewTime } from '../booking/_arrival-follow-up.js';
import { addIsoDays, SCHEDULED_AUTHORIZATION_LEAD_DAYS } from '../booking/_booking-window.js';
import { isOwnerManualOfflineBooking } from '../_owner-easer.js';
import { isBrowserExtensionNoise } from '../_runtime-noise.js';
import { computeLeakageSignals } from '../booking/_leakage-signal.js';
import { loadDemoEaserIds } from '../_demo-accounts.js';
import {
  activeJobStage,
  buildActiveJobs,
  isOperationalBooking,
  operationalDate,
  operationalTime,
  orderByStartTime,
} from './_active-jobs.js';
import { BOOKING_STAGE } from '../booking/_booking-stage.js';
import { isQuoteAwaitingPrice } from '../booking/_quote-state.js';
import { buildLeadQueue } from '../_lead-queue.js';
import { REVIEW_CASE_SOURCE_PREFIX, parseReviewCaseSubject } from '../_review-alerts.js';
import { loadEnRouteLocations, buildEnRouteMap } from '../_en-route-location.js';
import { loadOpenScopeReports, scopeReportReasonLabel } from '../booking/_scope-reports.js';
import { loadChangeOrdersCardNotConfirmed, loadChangeOrdersApprovalFailed } from '../booking/_change-orders.js';

export function classifyRuntimeFailures(rows = [], activeAfter) {
  const activeAfterMs = new Date(activeAfter).getTime();
  const history = rows.filter(row => !isBrowserExtensionNoise({ message: row.reason_detail }))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .map(row => {
    const active = new Date(row.created_at).getTime() >= activeAfterMs;
    return {
      kind: 'runtime',
      title: 'Customer-side page error',
      detail: row.reason_detail || 'Unknown browser error',
      meta: [row.route, row.stage].filter(Boolean).join(' • '),
      when: row.created_at,
      severity: 'high',
      state: active ? 'active' : 'historical',
      resolution: active ? null : 'No repeat in the last two hours.',
    };
    });
  return { history, active: history.filter(row => row.state === 'active') };
}

export function classifyCronFailures(rows = []) {
  const history = [...rows].sort((a, b) => new Date(b.ran_at).getTime() - new Date(a.ran_at).getTime());
  const latestByName = new Map();
  for (const row of history) {
    if (row.cron_name && !latestByName.has(row.cron_name)) latestByName.set(row.cron_name, row);
  }

  const active = Array.from(latestByName.entries())
    .filter(([, row]) => row.status !== 'ok')
    .map(([cronName, row]) => {
      const previousDetailedFailure = history.find(candidate => candidate.cron_name === cronName
        && candidate !== row
        && candidate.status !== 'ok'
        && candidate.error_text);
      const detail = row.error_text
        || (previousDetailedFailure
          ? `Latest cron run completed ${row.status || 'with errors'}. Previous recorded error: ${previousDetailedFailure.error_text}`
          : (row.status === 'partial' ? 'Latest cron run completed partially' : 'Cron run failed'));
      return {
        kind: 'cron',
        title: (row.cron_name || 'cron') + ' ' + (row.status || 'error'),
        detail,
        meta: 'Background job',
        when: row.ran_at,
        severity: row.status === 'error' ? 'high' : 'medium',
        state: 'active',
        resolution: null,
      };
    });
  const resolved = Array.from(latestByName.entries()).flatMap(([cronName, latest]) => {
    if (latest.status !== 'ok') return [];
    const priorFailure = history.find(row => row.cron_name === cronName && row.status !== 'ok');
    if (!priorFailure) return [];
    return [{
      kind: 'cron',
      title: `${cronName} ${priorFailure.status || 'error'}`,
      detail: priorFailure.error_text || 'Earlier cron run failed',
      meta: 'Background job',
      when: priorFailure.ran_at,
      severity: 'low',
      state: 'resolved',
      resolvedAt: latest.ran_at,
      resolution: `A later ${cronName} run succeeded.`,
    }];
  });

  return { active, resolved };
}

function notificationFailureTitle(row = {}) {
  const channel = row.channel === 'sms' ? 'SMS' : row.channel === 'push' ? 'Push notification' : 'Email';
  const labels = {
    bounced: 'Email bounced',
    complained: 'Recipient marked email as spam',
    delivery_delayed: `${channel} delivery delayed`,
    failed: `${channel} failed`,
    uncertain: 'Notification delivery needs review',
  };
  return labels[row.status] || `${row.channel || 'Notification'} needs attention`;
}

// How long a booking has been stuck, in the same shape the owner dashboard's
// relativeAge() uses -- floored the same way, so both read "2 days". Raw hours
// were fine for a morning but reported "for 69h" beside a panel saying "2 days ago".
function formatAlertAge(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}

/**
 * GET /api/owner/live-ops
 * Real-time operational snapshot for the Live Ops command center.
 */

/**
 * A failed financial record that Live Ops already shows by its booking ref
 * (api/_easer-pay-in-stripe.js buildEaserPayLiveOps): a transfer Stripe
 * refused outright, and an automatic bank transfer that failed, each a named
 * alert, or, once money on its way covers that payout, a line under Waiting
 * on the bank (the failure is then history; the booking's timeline keeps it).
 * A waiting payout is audited as 'deferred', so it never reaches this list.
 * An ambiguous transfer failure (Stripe may have moved the money) stays here.
 */
export function isShownAsEaserPayAlert(row = {}) {
  if (String(row.event_type || '').startsWith('easer_pay_topup_')) return true;
  return row.event_type === 'transfer_attempt' && row.metadata?.definitive === true;
}

/**
 * Failures the platform already diagnosed and told nobody about.
 *
 * Three separate outages in one day were recorded with their exact cause and
 * surfaced nowhere: a twelve-hour email outage (notification_audit_failed, five
 * times), a refund that never reconciled (financial_event_audit status 'failed'),
 * and an assignment that threw after committing. Each was found by hand, hours
 * or months late.
 *
 * The data was always there. Nothing read it back. This does.
 *
 * Fail-soft on purpose: if these lookups break, Live Ops still renders. A
 * diagnostics panel must never be the reason the dashboard goes dark.
 */
async function loadSelfDiagnosedFailures(sb, sinceIso, { payoutAlertsShown = false } = {}) {
  const out = { financial: [], notification: [], total: 0 };
  try {
    const { data } = await sb
      .from('financial_event_audit')
      .select('event_type, error, created_at, booking_id, payment_intent_id, metadata')
      .eq('status', 'failed')
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(100);
    const rows = (data || []).filter(r => !(payoutAlertsShown && isShownAsEaserPayAlert(r)));
    out.financial = collapseFailureAttempts(rows.map(r => ({
      at: r.created_at,
      kind: r.event_type,
      // The server's own words. Never a generic "something went wrong".
      detail: String(r.error || 'no reason recorded').slice(0, 240),
      paymentIntentId: r.payment_intent_id || null,
      bookingId: r.booking_id || null,
    }))).slice(0, 20);
  } catch (err) {
    console.error('[live-ops] financial failure lookup failed:', err?.message || err);
  }
  try {
    const { data } = await sb
      .from('activity_logs')
      .select('event_type, description, metadata, created_at, booking_id')
      .in('event_type', ['notification_audit_failed', 'dispatch_notification_failed', 'acceptance_notification_failed'])
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(100);
    out.notification = collapseFailureAttempts((data || []).map(r => ({
      at: r.created_at,
      kind: r.event_type,
      detail: String(r.description || '').slice(0, 240),
      cause: r.metadata?.emailLogError || r.metadata?.pushLogError || null,
      bookingId: r.booking_id || null,
    }))).slice(0, 20);
  } catch (err) {
    console.error('[live-ops] notification failure lookup failed:', err?.message || err);
  }
  out.total = out.financial.length + out.notification.length;
  return out;
}

export function collapseFailureAttempts(rows = []) {
  const incidents = new Map();
  for (const row of rows) {
    const cause = String(row.cause || row.detail || 'no reason recorded');
    const key = [row.kind || '', row.bookingId || '', row.paymentIntentId || '', cause].join('|');
    const existing = incidents.get(key);
    if (existing) {
      existing.attempts += 1;
      if (String(row.at || '') > String(existing.at || '')) existing.at = row.at;
      continue;
    }
    incidents.set(key, { ...row, attempts: 1 });
  }
  return [...incidents.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

const EMPTY_LANES = () => ({ needs_you: [], agent_working: [], waiting_customer: [], held: [], likely_booked: [] });

/**
 * The Leads board as Live Ops ships it: the queue's lanes, with each count the
 * length of its lane. Nothing is re-filtered here. A queue that could not be
 * built comes back empty with complete: false, never as a confirmed zero.
 */
export function leadBoardPayload(queue) {
  if (!queue) {
    const lanes = EMPTY_LANES();
    return {
      generatedAt: null,
      complete: false,
      unavailable: [],
      migration145: null,
      supportHours: null,
      laneOrder: Object.keys(lanes),
      laneLabels: {},
      lanes,
      counts: { needs_you: 0, agent_working: 0, waiting_customer: 0, held: 0, likely_booked: 0, overdue: 0, hinted: 0, total: 0 },
      overdueKeys: [],
      hintedKeys: [],
    };
  }
  const lanes = { ...EMPTY_LANES(), ...queue.lanes };
  const counts = Object.fromEntries(Object.entries(lanes).map(([lane, list]) => [lane, list.length]));
  const overdueKeys = Object.values(lanes).flat().filter(lead => lead.overdue && lead.pages).map(lead => lead.key);
  counts.overdue = overdueKeys.length;
  // Requests that keep their lane and their deadline but carry an "Already
  // booked?" hint. Likely booked holds only the exact matches, never these.
  const hintedKeys = Object.values(lanes).flat().filter(lead => lead.hint).map(lead => lead.key);
  counts.hinted = hintedKeys.length;
  counts.total = Object.values(lanes).reduce((sum, list) => sum + list.length, 0);
  return {
    generatedAt: queue.generatedAt,
    complete: queue.complete !== false,
    unavailable: queue.unavailable || [],
    migration145: queue.migration145 || null,
    supportHours: queue.supportHours || null,
    laneOrder: queue.laneOrder || Object.keys(lanes),
    laneLabels: queue.laneLabels || {},
    lanes,
    counts,
    overdueKeys,
    hintedKeys,
  };
}

/**
 * Needs you now carries ONE row for the Leads board, not a second copy of its
 * Needs you lane (review, 2026-12-19: every request was listed twice, one list
 * above the other, in two wordings). The row's number is that lane's length,
 * the same list the board's "Needs you" chip counts, and it opens the board.
 * It is raised only when a request in the lane is owed a reply: a started
 * quote alone is optional outreach and is never urgent work.
 */
export function leadNeedsYouAlert(leadBoard) {
  const lane = leadBoard?.lanes?.needs_you || [];
  const owed = lane.filter(lead => lead.pages);
  if (!owed.length) return null;
  const overdue = Array.isArray(leadBoard.overdueKeys) ? leadBoard.overdueKeys.length : 0;
  const n = lane.length;
  // The lane's requests that may already be booked: each still needs a look.
  const hintKeys = lane.filter(lead => lead.hint).map(lead => lead.key);
  // A board with a source that was not read is a floor, as its chip says.
  const floor = leadBoard.complete === false ? 'At least ' : '';
  return {
    type: 'lead_needs_reply',
    severity: overdue ? 'high' : 'medium',
    ref: '',
    bookingId: '',
    leadKeys: lane.map(lead => lead.key),
    hintKeys,
    message: `${floor}${n} ${n === 1 ? 'request needs' : 'requests need'} you on the Leads board${overdue ? `, ${floor ? 'at least ' : ''}${overdue} overdue` : ''}.`
      + (hintKeys.length ? ` ${hintKeys.length} may already be booked.` : ''),
    action: 'open_leads',
  };
}

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();
  const now = new Date();
  const todayStr = chicagoTodayIso(now);
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const thirtyMinAgo = new Date(now - 30 * 60 * 1000).toISOString();
  const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  // Carries every column the shared booking stage reads (BOOKING_STAGE_FIELDS;
  // test-booking-stage fails if one is missing) and every column the arrival
  // verdict reads (ACTIVE_JOB_ARRIVAL_FIELDS in _active-jobs.js). Never
  // arrived_lat or arrived_lng: the owner sees the verdict and distance, not
  // where the Easer stood (api/booking/list.js removes them too).
  const bookingProjection = 'id, ref, is_test_booking, service, source, status, payment_status, payment_method_type, payment_collected, amount_charged, refund_amount, payout_status, payout_review_status, assembler_due, pipeline_stage, customer_name, customer_email, customer_phone, date, time, return_visit_required, return_visit_date, return_visit_time, return_visit_scheduled_at, return_visit_completed_at, return_visit_completed_scope, return_visit_remaining_scope, address, service_zip, service_city, assembler_id, assembler_name, assembler_tier, assigned_at, assembler_accepted_at, checked_in_at, arrived_distance_m, arrived_accuracy_m, arrived_location_source, en_route_at, job_started_at, completed_at, authorization_capture_before, payment_authorized_at, created_at, dispatch_offered_at, dispatch_status, dispatch_paused, needs_manual_dispatch, total_price, tax_amount, assemblecash_redeemed_cents, gift_card_applied_cents, review_reward_discount_cents, deposit_amount, stripe_payment_method_id, stripe_payment_intent_id, stripe_deposit_intent_id, stripe_balance_payment_intent_id, confirmed_by, quote_amount_cents, quote_sent_at, quote_expires_at, quote_approval_started_at, financial_operation_key, financial_operation_type, financial_operation_started_at, cancellation_reconciliation_required_at, cancellation_reconciliation_reason, financial_reconciliation_required_at, financial_reconciliation_reason, damage_review_status, damage_claim_opened_at, stripe_dispute_id, stripe_dispute_status, stripe_dispute_amount_cents, stripe_dispute_reason, stripe_dispute_opened_at, stripe_dispute_updated_at';
  // Every request owed a reply. api/_lead-queue.js decides membership, state
  // and deadline; this page only ships its lists. Read alongside the rest.
  const leadQueuePromise = buildLeadQueue(sb, { now })
    .then(queue => ({ queue }), error => ({ error }));
  const [bookingsRes, financialHoldsRes, easersRes, activeOffersRes, runtimeErrorsRes, failedNotificationsRes, cronErrorsRes, damageReportsRes, customerThreadRes, pausedPayoutsRes, reviewCasesRes] = await Promise.all([
    sb.from('bookings')
      .select(bookingProjection)
      .not('status', 'in', '("cancelled","declined")')
      .or(`status.neq.completed,return_visit_required.eq.true,damage_review_status.eq.review_required,and(status.eq.completed,source.eq.owner_manual),and(status.eq.completed,return_visit_date.eq.${todayStr},return_visit_completed_at.not.is.null)`)
      .order('date', { ascending: true }),
    sb.from('bookings')
      .select(bookingProjection)
      .not('financial_reconciliation_required_at', 'is', null)
      .order('financial_reconciliation_required_at', { ascending: true })
      .limit(50),
    sb.from('profiles')
      // getEaserReadiness reads these off the row it is handed — it never
      // refetches. Omitting a column it reads does not fail; it silently
      // computes that requirement as UNMET. sms_consent_at was missing here,
      // so Live Ops reported every Easer as blocked on "Job texts enabled"
      // whether or not they had consented, while dispatch and assign (which do
      // select it) saw the truth. test-readiness-select-parity.mjs now keeps
      // this list and the readiness module in step.
      .select('id, full_name, email, tier, rating, completed_jobs, is_available, has_membership, city, phone, status, application_status, identity_verified, contractor_agreement_signed_at, contractor_agreement_version, code_of_conduct_agreed_at, application_fee_paid, payment_confirmed, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status, application_decision_key, sms_consent_at, sms_opted_out_at, stripe_connect_account_id, profile_photo_requested_at')
      .eq('role', 'assembler'),
    sb.from('dispatch_offers')
      .select('id, booking_id, easer_id, notification_sent, expires_at')
      .eq('offer_status', 'sent')
      .gt('expires_at', now.toISOString()),
    sb.from('operational_events')
      .select('id, route, reason_detail, stage, created_at')
      .eq('event_type', 'runtime_error')
      .gte('created_at', twentyFourHoursAgo)
      .order('created_at', { ascending: false })
      .limit(8),
    // last_provider_event_at ships with migration 068. Selecting a column the
    // database does not have fails the WHOLE query, which is why Live Ops showed
    // "could not load notification failures — do not treat zero as confirmed" on
    // a platform whose notifications were fine. Ask only for columns that have
    // always existed; the delivery-event detail is additive and read elsewhere.
    sb.from('notification_log')
      .select('id, booking_id, channel, notification_type, recipient_type, recipient_email, recipient_user_id, subject, status, error_text, sent_at')
      .in('status', ['failed', 'bounced', 'complained', 'delivery_delayed', 'uncertain'])
      .gte('sent_at', twentyFourHoursAgo)
      .order('sent_at', { ascending: false })
      .limit(8),
    sb.from('cron_log')
      .select('id, cron_name, status, error_text, ran_at')
      .gte('ran_at', twentyFourHoursAgo)
      .order('ran_at', { ascending: false })
      .limit(100),
    sb.from('activity_logs')
      .select('id, booking_id, description, metadata, created_at')
      .eq('event_type', 'damage_claim_reported')
      .order('created_at', { ascending: false })
      .limit(100),
    // Customer threads, to find a question the Easer asked and nobody answered.
    // Only the two senders that matter: the Easer asking and the customer
    // replying. Owner messages are not the thing being waited on.
    sb.from('messages')
      .select('booking_id, sender, recipient_type, created_at')
      .in('sender', ['assembler', 'customer'])
      .order('created_at', { ascending: true })
      .limit(1000),
    // Easer payouts the owner paused (api/_payout-pause.js). A pause has no end
    // date, so each one stays in front of the owner until it is resumed.
    sb.from('bookings')
      .select('id, ref, status, assembler_name, assembler_due, easer_bonus_cents, easer_reimbursement_cents, cancellation_easer_due_cents, payout_paused_at, payout_pause_category')
      .not('payout_paused_at', 'is', null)
      .order('payout_paused_at', { ascending: true })
      .limit(50),
    // Quality cases a 1-2 star review opened (api/_review-alerts.js), told
    // apart by their source_ref below. Each one stays here until it is
    // resolved in Cases.
    sb.from('operations_cases')
      .select('id, case_ref, booking_id, source_ref, subject, severity, status, created_at')
      .eq('case_type', 'quality')
      .not('status', 'in', '("resolved","closed")')
      .order('created_at', { ascending: true })
      .limit(200),
  ]);

  const essentialErrors = [
    ['bookings', bookingsRes.error],
    ['financial reconciliation holds', financialHoldsRes.error],
    ['Easer readiness', easersRes.error],
    ['active dispatch offers', activeOffersRes.error],
  ].filter(([, error]) => error);
  if (essentialErrors.length) {
    console.error('[live-ops] Essential data unavailable:', essentialErrors.map(([source, error]) => `${source}: ${error.message || error}`).join('; '));
    return res.status(503).json({
      error: 'Live Ops cannot verify essential booking and dispatch state. Keep the prior dashboard state and retry.',
      code: 'LIVE_OPS_ESSENTIAL_DATA_UNAVAILABLE',
      unavailable: essentialErrors.map(([source]) => source),
    });
  }

  const optionalErrors = [
    ['runtime errors', runtimeErrorsRes.error],
    ['notification failures', failedNotificationsRes.error],
    ['cron failures', cronErrorsRes.error],
    ['damage reports', damageReportsRes.error],
    ['paused Easer payouts', pausedPayoutsRes.error],
    ['low-rating review cases', reviewCasesRes.error],
  ].filter(([, error]) => error);

  const leadResult = await leadQueuePromise;
  const leadBoard = leadBoardPayload(leadResult.queue);
  if (leadResult.error) optionalErrors.push(['requests waiting for a reply', leadResult.error]);
  (leadBoard.unavailable || []).forEach(({ source, reason }) => optionalErrors.push([`requests waiting for a reply (${source})`, reason]));

  const bookingMap = new Map();
  [...(bookingsRes.data || []), ...(financialHoldsRes.data || [])]
    .forEach(booking => bookingMap.set(booking.id, booking));
  const bookings = [...bookingMap.values()];
  // Which bookings are operational, and which date matters for one, are the
  // same questions the active-jobs list answers. They live in _active-jobs.js
  // so this file and that list cannot drift apart.
  const operationalBookings = bookings.filter(isOperationalBooking);
  const easers = await Promise.all((easersRes.data || []).map(async easer => ({
    ...easer,
    has_membership: hasEffectiveEaserMembership(easer),
    readiness: await getEaserReadiness(easer, { requireAvailability: false }),
  })));
  const now_ts = now.getTime();
  const activeOffers = activeOffersRes.data || [];
  const activeOfferBookingIds = new Set(activeOffers.map(o => o.booking_id));
  const isDispatchPaymentReady = booking => DISPATCH_PAYMENT_STATUSES.includes(String(booking.payment_status || ''));
  const assignedIds = new Set(operationalBookings.filter(booking => booking.assembler_id).map(booking => booking.assembler_id));
  const { history: runtimeHistory, active: runtimeErrors } = classifyRuntimeFailures(runtimeErrorsRes.data, twoHoursAgo);
  const failedNotifications = (failedNotificationsRes.data || []).map(row => ({
    kind: 'notification',
    title: notificationFailureTitle(row),
    detail: row.error_text || row.subject || 'Notification needs attention',
    meta: [row.notification_type, row.recipient_type, row.status].filter(Boolean).join(' • '),
    // Falls back cleanly: the column is simply absent until migration 068 runs.
    when: row.last_provider_event_at || row.sent_at,
    severity: ['failed', 'bounced', 'complained'].includes(row.status) ? 'high' : 'medium',
    bookingId: row.booking_id || null,
    notificationId: row.id,
    recipient: row.recipient_email || row.recipient_user_id || row.recipient_type || 'unknown',
    recipientType: row.recipient_type || null,
    notificationType: row.notification_type || null,
    notificationStatus: row.status || null,
    ownerAction: notificationOwnerAction(row.status),
  }));
  const { active: cronErrors, resolved: resolvedCronErrors } = classifyCronFailures(cronErrorsRes.data);
  const latestDamageActivityByBooking = new Map();
  for (const row of (damageReportsRes.data || [])) {
    if (!latestDamageActivityByBooking.has(row.booking_id)) {
      latestDamageActivityByBooking.set(row.booking_id, row);
    }
  }
  // The booking hold is canonical. An activity-log failure must never hide an
  // open damage report from the owner.
  const damageReports = bookings
    .filter(booking => booking.damage_review_status === 'review_required')
    .map(booking => {
      const activity = latestDamageActivityByBooking.get(booking.id);
      return {
        id: activity?.id || `damage:${booking.id}`,
        bookingId: booking.id,
        ref: booking.ref,
        detail: activity?.description || `${booking.assembler_name || 'Easer'} reported possible damage`,
        notes: activity?.metadata?.notes || null,
        when: activity?.created_at || booking.damage_claim_opened_at,
      };
    });

  // ── Categorize bookings ─────────────────────────────────────────
  // Every category starts from the one stage rule (booking/_booking-stage.js),
  // then splits by who moves it next. A job needing an Easer is staffed by
  // dispatch, or by the owner's own account when the owner recorded it as paid
  // offline.
  const stageOf = b => activeJobStage(b);
  const needsEaser = operationalBookings.filter(b => stageOf(b) === BOOKING_STAGE.NEEDS_EASER);
  const dispatchNeedsEaser = needsEaser.filter(b => !isOwnerManualOfflineBooking(b));
  // unassigned: never dispatched, no active offers, not flagged manual
  const unassigned = dispatchNeedsEaser.filter(b =>
    !activeOfferBookingIds.has(b.id) && !b.dispatch_offered_at && !b.needs_manual_dispatch
  );
  const ownerManualNeedsAssignment = needsEaser
    .filter(b => isOwnerManualOfflineBooking(b))
    .map(b => ({ ...b, _dispatchState: 'owner_manual_assignment' }));
  // A completed test booking (the App Review job) took no real money, so it never
  // needs reconciling: listing it said "needing action" under "Nothing needs you".
  const ownerManualReconciliation = bookings
    .filter(b => b.status === 'completed'
      && b.is_test_booking !== true
      && isOwnerManualOfflineBooking(b)
      && (
        b.return_visit_required === true
        || (!b.payment_collected && Number(b.refund_amount || 0) <= 0)
        || !b.assembler_id
        || b.assembler_due == null
        || (Number(b.refund_amount || 0) > 0 && b.payout_review_status !== 'approved_full')
        || b.payout_status === 'pending'
      ))
    .map(b => ({ ...b, _dispatchState: 'owner_manual_reconciliation' }));

  // awaitingDispatch: has live unexpired offers outstanding right now
  const awaitingDispatch = dispatchNeedsEaser
    .filter(b => activeOfferBookingIds.has(b.id) && !b.needs_manual_dispatch)
    .map(b => ({ ...b, _dispatchState: 'active_offers' }));

  // offersExpired: was dispatched but all offers expired/declined, not yet flagged manual
  const offersExpired = dispatchNeedsEaser
    .filter(b => !activeOfferBookingIds.has(b.id) && b.dispatch_offered_at && !b.needs_manual_dispatch)
    .map(b => ({ ...b, _dispatchState: 'offers_expired' }));

  // needsManual: max attempts reached or explicitly flagged for manual assignment
  const needsManual = dispatchNeedsEaser
    .filter(b => b.needs_manual_dispatch)
    .map(b => ({ ...b, _dispatchState: 'needs_manual' }));

  // Assigned and not yet accepted, on a job whose payment lets it be staffed.
  const awaitingAcceptance = operationalBookings.filter(b =>
    stageOf(b) === BOOKING_STAGE.AWAITING_ACCEPT
    && b.status === 'confirmed'
    && (isBookingPaymentReadyForStaffing(b) || isOwnerManualOfflineBooking(b))
  );

  const enRoute = operationalBookings.filter(b => b.status === 'en_route');
  // Who on the way is sharing a location (api/_en-route-location.js). Off,
  // or before migration 148, it reads nothing and every line is absent; a
  // failed read marks the payload partial instead of claiming "not shared".
  const enRouteLocations = await loadEnRouteLocations(sb, enRoute, { nowMs: now.getTime() });
  if (enRouteLocations.error) optionalErrors.push(['Easer locations on the way', enRouteLocations.error]);

  // A booking is "arrived" when status = 'arrived' OR it has checked_in_at but no job_started_at
  // (easer-status.js sets status='arrived' when Easer checks in)
  const arrived = operationalBookings.filter(b => b.status === 'arrived');

  const inProgress = operationalBookings.filter(b => b.status === 'in_progress');

  // The list Live Ops shows AND counts. One rule, in _active-jobs.js, so the
  // chip and the panel can never again describe different sets of jobs.
  const activeJobs = buildActiveJobs(operationalBookings, { enRouteLocations, nowMs: now.getTime() });
  // The On the way map: every active job at the en_route stage is a pin or a
  // row without a location, so its count is its list.
  const enRouteMap = buildEnRouteMap(activeJobs, enRouteLocations, now.getTime());

  // Not confirmed yet: an unpaid checkout, an open custom quote, or anything
  // else received. Stages from the shared rule, so this panel and the owner's
  // emails never name the same booking two ways.
  const pendingRows = operationalBookings.filter(b => b.status === 'pending');
  const pendingPayment = pendingRows.filter(b => stageOf(b) === BOOKING_STAGE.PAYMENT_UNFINISHED);
  const openQuotes = pendingRows.filter(b => stageOf(b) === BOOKING_STAGE.QUOTE_OPEN);
  const quoteNeedsPricing = openQuotes.filter(b => isQuoteAwaitingPrice(b));
  const quoteAwaitingApproval = openQuotes.filter(b => b.payment_status === 'quote_pending_approval');
  const quoteAuthorizationPending = openQuotes.filter(b => b.payment_status === 'quote_authorization_pending');
  const scheduledPaymentPending = operationalBookings.filter(b =>
    b.status === 'confirmed' && b.payment_status === 'card_saved'
  );
  // Every other unconfirmed booking, so each lands in exactly one pending panel.
  const pendingOther = pendingRows.filter(b => ![BOOKING_STAGE.PAYMENT_UNFINISHED, BOOKING_STAGE.QUOTE_OPEN].includes(stageOf(b)));

  // Backward-compatible field consumed by the current owner page. Restrict it
  // to genuine standard payment recovery so quotes are never labeled as card
  // abandonment. The explicit quote arrays below support the next UI pass.
  const pendingConfirm = pendingPayment;

  const paymentStateMismatches = operationalBookings.filter(booking => {
    if (isOwnerManualOfflineBooking(booking)) return false;
    if (booking.status === 'confirmed' && booking.payment_status === 'card_saved') {
      return false;
    }
    const paymentReady = isDispatchPaymentReady(booking);
    if (booking.status === 'pending') return paymentReady;
    if (!['confirmed', 'en_route', 'arrived', 'in_progress'].includes(booking.status)) return false;
    return !isBookingPaymentReadyForDispatch(booking);
  });
  const unreadyOperationalEasers = easers.filter(easer =>
    !easer.readiness?.isReady && (easer.is_available || assignedIds.has(easer.id))
  );

  // ── Alerts ──────────────────────────────────────────────────────
  const alerts = [];

  operationalBookings
    .filter(booking => booking.return_visit_required)
    .forEach(booking => {
      const returnDate = operationalDate(booking);
      const overdue = returnDate && returnDate < todayStr;
      const dueToday = returnDate === todayStr;
      if (!overdue && !dueToday) return;
      alerts.push({
        type: overdue ? 'return_visit_overdue' : 'return_visit_due_today',
        severity: overdue ? 'critical' : 'high',
        ref: booking.ref,
        bookingId: booking.id,
        message: overdue
          ? `${booking.ref} return visit was due ${returnDate} and the remaining work is still open.`
          : `TODAY: ${booking.ref} return visit at ${operationalTime(booking) || 'TBD'} — ${booking.return_visit_remaining_scope || 'remaining work'}.`,
        action: 'review_timeline',
      });
    });

  (reviewCasesRes.data || [])
    .filter(reviewCase => String(reviewCase.source_ref || '').startsWith(REVIEW_CASE_SOURCE_PREFIX))
    .forEach(reviewCase => {
      const review = parseReviewCaseSubject(reviewCase.subject);
      alerts.push({
        type: 'low_rating_review_case',
        severity: 'high',
        ref: review.ref || '',
        bookingId: reviewCase.booking_id || '',
        message: `${review.ref || 'A booking'} got a ${review.rating ? `${review.rating}-star` : 'low'} review. Case ${reviewCase.case_ref} stays here until it is resolved in Cases.`,
        action: reviewCase.booking_id ? 'review_timeline' : null,
      });
    });

  // Size reports waiting on the owner (migration 153) on jobs still to be
  // done. A report on a job that was cancelled, declined, refunded or finished
  // needs nothing (those jobs are not in bookingMap, or are terminal). "On
  // hold" is said only when the job's dispatch pause is saved. Before the
  // migration there are none to show; a failed read marks the payload partial.
  const openScopeReports = await loadOpenScopeReports(sb);
  if (openScopeReports.error) optionalErrors.push(['open size reports', openScopeReports.error]);
  openScopeReports.rows.forEach(report => {
    const booking = bookingMap.get(report.booking_id);
    if (!booking || isTerminalBookingStatus(booking.status)) return;
    const ref = booking.ref || '';
    alerts.push({
      type: 'scope_report_open',
      severity: 'high',
      ref,
      bookingId: report.booking_id,
      message: `${ref || 'A booking'}: an Easer reported the job is bigger than booked (${scopeReportReasonLabel(report.reason)}). `
        + (booking.dispatch_paused === true
          ? 'The job is on hold until you review the size report on the booking.'
          : 'Dispatch is not paused on it. Review the size report on the booking.'),
      action: 'review_timeline',
    });
  });

  // Extra work the customer approved that did not authorize, with the payment
  // attempt kept on the row. It stays here until it is withdrawn or approved
  // again (api/booking/change-order-approve.js, api/owner/change-order.js).
  // "Nothing is held" is not said: after a request Stripe did not answer, a
  // hold may exist that the row does not record. The reason is on the timeline.
  const extraWorkPrice = order => `$${(Number(order.total_cents || 0) / 100).toFixed(2)}`;
  const unconfirmedChangeOrders = await loadChangeOrdersCardNotConfirmed(sb);
  if (unconfirmedChangeOrders.error) optionalErrors.push(['extra work waiting on a card', unconfirmedChangeOrders.error]);
  unconfirmedChangeOrders.rows.forEach(order => {
    const booking = bookingMap.get(order.booking_id);
    if (!booking || isTerminalBookingStatus(booking.status)) return;
    const ref = booking.ref || '';
    alerts.push({
      type: 'change_order_card_not_confirmed',
      severity: 'high',
      ref,
      bookingId: order.booking_id,
      message: `${ref || 'A booking'}: the customer approved extra work (${extraWorkPrice(order)}) and the payment was not authorized. The reason is on the timeline. Withdraw it on the booking, or ask the customer to approve again.`,
      action: 'review_timeline',
    });
  });

  // Extra work whose approval failed on our side before Stripe made a payment
  // attempt, or that could not be put back. The customer was told we will be
  // in touch, so it stays here until it moves.
  const failedChangeOrderApprovals = await loadChangeOrdersApprovalFailed(sb);
  if (failedChangeOrderApprovals.error) optionalErrors.push(['extra work approvals that did not go through', failedChangeOrderApprovals.error]);
  failedChangeOrderApprovals.rows.forEach(order => {
    const booking = bookingMap.get(order.booking_id);
    if (!booking || isTerminalBookingStatus(booking.status)) return;
    const ref = booking.ref || '';
    const next = {
      open: 'Their approval link works again. Ask them to approve again, or withdraw it on the booking.',
      expired: 'Its approval link has expired. Withdraw it on the booking, or send a new one.',
      in_progress: 'It is stuck as in progress, so it cannot be withdrawn yet. Check Stripe for a payment on this change order.',
      closed: 'Its approval link no longer works. Withdraw it on the booking, or send a new one.',
    }[order.linkState] || 'Check the change order on the booking.';
    alerts.push({
      type: 'change_order_approval_failed',
      severity: 'high',
      ref,
      bookingId: order.booking_id,
      message: `${ref || 'A booking'}: the customer's approval of extra work (${extraWorkPrice(order)}) did not go through. The reason is on the timeline. ${next}`,
      action: 'review_timeline',
    });
  });

  optionalErrors.forEach(([source, error]) => alerts.push({
    type: 'live_ops_partial_data',
    severity: 'high',
    ref: '',
    bookingId: '',
    message: `Live Ops could not load ${source}. Counts may be incomplete; do not treat zero as confirmed.`,
    detail: error?.message || String(error),
    action: null,
  }));

  const workflowMismatches = operationalBookings.filter(booking => {
    if (booking.pipeline_stage && booking.pipeline_stage !== booking.status) return true;
    if (booking.status === 'en_route') return !booking.assembler_accepted_at || !booking.en_route_at;
    if (booking.status === 'arrived') return !booking.assembler_accepted_at || !booking.en_route_at || !booking.checked_in_at;
    if (booking.status === 'in_progress') return !booking.assembler_accepted_at || !booking.en_route_at || !booking.checked_in_at || !booking.job_started_at;
    return booking.status === 'confirmed' && Boolean(booking.en_route_at || booking.checked_in_at || booking.job_started_at);
  });
  workflowMismatches.forEach(booking => alerts.push({
    type: 'workflow_state_mismatch',
    severity: 'high',
    ref: booking.ref,
    bookingId: booking.id,
    message: `${booking.ref} has conflicting status or workflow timestamps. Review before dispatch, completion, or payout.`,
    action: 'review_timeline',
  }));

  paymentStateMismatches.forEach(booking => alerts.push({
    type: 'payment_state_mismatch',
    severity: 'critical',
    ref: booking.ref,
    bookingId: booking.id,
    message: `${booking.ref} has an unsafe booking/payment state (${booking.status} / ${booking.payment_status || 'missing'}). Do not dispatch, complete, refund, or create another payment until Stripe is reconciled.`,
    action: 'review_timeline',
  }));

  operationalBookings.filter(booking => ['cancel_owner', 'cancel_customer', 'cancel_guest'].includes(booking.financial_operation_type)
    && booking.cancellation_reconciliation_required_at).forEach(booking => {
    const recoveryEligibleAt = new Date(new Date(booking.cancellation_reconciliation_required_at).getTime() + 5 * 60 * 1000);
    const validRecoveryTime = Number.isFinite(recoveryEligibleAt.getTime());
    const canOwnerRecover = validRecoveryTime && recoveryEligibleAt.getTime() <= now_ts;
    const recoveryTimeLabel = validRecoveryTime
      ? recoveryEligibleAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' })
      : 'the five-minute recovery window';
    alerts.push({
      type: 'cancellation_reconciliation_required',
      severity: 'critical',
      ref: booking.ref,
      bookingId: booking.id,
      message: canOwnerRecover
        ? `${booking.ref} cancellation is payment-held. Open the booking and retry Cancel Booking to reconcile Stripe.`
        : `${booking.ref} cancellation is payment-held while the prior request exits. Owner recovery becomes available after ${recoveryTimeLabel}.`,
      detail: booking.cancellation_reconciliation_reason || 'Stripe cancellation truth requires reconciliation.',
      action: 'review_timeline',
    });
  });

  bookings.filter(booking => booking.financial_reconciliation_required_at).forEach(booking => {
    const malformedHold = !booking.financial_operation_key
      || !booking.financial_operation_type
      || !booking.financial_operation_started_at;
    alerts.push({
      type: 'financial_reconciliation_required',
      severity: 'critical',
      ref: booking.ref,
      bookingId: booking.id,
      message: malformedHold
        ? `${booking.ref} has a malformed financial reconciliation hold with no complete operation lock. Do not dispatch, charge, refund, complete, or pay out until it is repaired.`
        : `${booking.ref} has an unresolved ${String(booking.financial_operation_type).replace(/_/g, ' ')} operation. Do not dispatch, charge, refund, complete, or pay out until its exact Stripe/database state is reconciled.`,
      detail: booking.financial_reconciliation_reason || 'A financial operation did not reach a safely verified final state.',
      action: 'review_timeline',
    });
  });

  // ── A question the Easer asked that nobody answered ──────────────────────
  // An Easer asked a customer for a photo of the item and got no reply; the job
  // reached the day before anyone noticed. The relay now also texts the
  // customer, but a text they ignore is still silence, and silence before a
  // visit is the owner's problem to catch.
  //
  // Unanswered means: the last thing in the thread is the Easer talking to the
  // customer. A customer reply is recorded with sender 'customer' (it routes to
  // the owner, not the Easer), so any customer message after that relay closes
  // it. The grace period keeps a question asked five minutes ago off the board.
  const RELAY_GRACE_MS = 3 * 60 * 60 * 1000;
  const threadRows = customerThreadRes?.error ? [] : (customerThreadRes.data || []);
  const lastRelayByBooking = new Map();
  const lastCustomerReplyByBooking = new Map();
  for (const row of threadRows) {
    const at = new Date(row.created_at).getTime();
    if (!Number.isFinite(at)) continue;
    if (row.sender === 'assembler' && row.recipient_type === 'customer') {
      lastRelayByBooking.set(row.booking_id, at);
    } else if (row.sender === 'customer') {
      lastCustomerReplyByBooking.set(row.booking_id, at);
    }
  }

  operationalBookings.forEach(booking => {
    const relayAt = lastRelayByBooking.get(booking.id);
    if (!relayAt) return;
    const replyAt = lastCustomerReplyByBooking.get(booking.id) || 0;
    if (replyAt > relayAt) return;
    if (now.getTime() - relayAt < RELAY_GRACE_MS) return;

    const apptMs = appointmentTimestampMs(
      booking.return_visit_required ? booking.return_visit_date : booking.date,
      booking.return_visit_required ? booking.return_visit_time : booking.time,
    );
    const hoursUntil = apptMs == null ? null : (apptMs - now.getTime()) / 3600000;
    // Only worth the owner's attention while there is still time to act on it.
    if (hoursUntil == null || hoursUntil < 0 || hoursUntil > 48) return;

    const waitingHours = Math.round((now.getTime() - relayAt) / 3600000);
    alerts.push({
      type: 'customer_relay_unanswered',
      severity: hoursUntil <= 24 ? 'high' : 'medium',
      ref: booking.ref,
      bookingId: booking.id,
      message: `${booking.assembler_name || 'The assigned Easer'} asked ${booking.customer_name || 'the customer'} a question about ${booking.ref} ${waitingHours}h ago and has had no reply. The appointment is ${hoursUntil <= 1 ? 'within the hour' : `in ${Math.round(hoursUntil)}h`}.`,
      action: 'review_timeline',
    });
  });

  unreadyOperationalEasers.forEach(easer => {
    const activeAssignment = operationalBookings.find(booking => booking.assembler_id === easer.id) || null;
    // Job texts are mandatory to receive work, and the remedy already exists:
    // the sms_job_texts opt-in email. When that is the blocker and the Easer has
    // not opted out, the alert carries the fix instead of only the diagnosis.
    const missingItems = easer.readiness?.missingItems || [];
    const blockedOnJobTexts = missingItems.includes('Job texts enabled')
      && !easer.sms_opted_out_at
      && !!easer.email;
    alerts.push({
      type: 'easer_readiness_mismatch',
      severity: activeAssignment ? 'critical' : 'high',
      ref: activeAssignment?.ref || '',
      bookingId: activeAssignment?.id || '',
      easerId: blockedOnJobTexts ? easer.id : '',
      // missingItems are named as the REQUIREMENT, not the failure, so they
      // follow "Still missing:" — "is not ready for jobs: Job texts enabled"
      // reads as though the enabled texts were the problem (Article 14).
      message: `${easer.full_name || 'An Easer'} ${activeAssignment ? `is assigned to ${activeAssignment.ref} but` : 'is marked online but'} cannot receive jobs. Still missing: ${(missingItems.length ? missingItems : ['readiness could not be verified']).join(', ')}.`,
      // The remedy outranks the diagnosis: sending the opt-in is what clears
      // this alert, where opening the timeline only shows it again.
      action: blockedOnJobTexts ? 'enable_job_texts' : (activeAssignment ? 'review_timeline' : null),
    });
  });

  (pausedPayoutsRes.data || []).forEach(booking => {
    const pausedMs = now.getTime() - new Date(booking.payout_paused_at).getTime();
    const days = Math.floor(pausedMs / 86400000);
    const age = days >= 1 ? `${days} day${days === 1 ? '' : 's'}` : `${Math.max(1, Math.round(pausedMs / 3600000))}h`;
    const ground = payoutPauseCategory(booking.payout_pause_category);
    alerts.push({
      type: 'easer_payout_paused',
      severity: days >= 7 ? 'high' : 'medium',
      ref: booking.ref,
      bookingId: booking.id,
      message: `Easer payout paused for ${age}: $${(easerPayoutDueCents(booking) / 100).toFixed(2)} to ${booking.assembler_name || 'the Easer'}.${ground ? ` ${ground.label}.` : ''} Resume it from the booking when the review is finished.`,
      action: 'review_timeline',
    });
  });

  damageReports.forEach(report => {
    alerts.push({
      type: 'damage_claim_reported',
      severity: 'critical',
      ref: '',
      bookingId: report.bookingId,
      message: report.detail,
      detail: report.notes,
      action: 'review_damage_evidence',
    });
  });

  // Active offers with no channel-confirmed notification remain visible in the
  // Easer app, but need owner follow-up before the appointment is at risk.
  activeOffers.filter(offer => offer.notification_sent !== true).forEach(offer => {
    const booking = operationalBookings.find(row => row.id === offer.booking_id);
    const easer = easers.find(row => row.id === offer.easer_id);
    alerts.push({
      type: 'dispatch_notification_failed',
      severity: 'high',
      ref: booking?.ref || '',
      bookingId: offer.booking_id,
      offerId: offer.id,
      recipientUserId: offer.easer_id,
      recipientEmail: easer?.email || null,
      message: `${booking?.service || 'Job offer'} — no notification channel confirmed delivery to ${easer?.full_name || 'the selected Easer'}`,
      action: 'contact_easer',
    });
  });

  // Stale unassigned (>2 hours old)
  dispatchNeedsEaser.forEach(b => {
    const age = (now_ts - new Date(b.created_at).getTime()) / 3600000;
    if (age > 2) alerts.push({
      type: 'unassigned_stale',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.service} — no Easer assigned for ${Math.round(age)}h`,
      action: 'dispatch',
    });
  });

  ownerManualNeedsAssignment.forEach(b => {
    // Today's version is emitted below as a critical alert with appointment
    // context; avoid showing the owner two alerts for the same action.
    if (operationalDate(b) === todayStr) return;
    alerts.push({
      type: 'owner_manual_assignment_required',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — owner-created offline booking needs the configured owner-Easer assignment or the documented owner completion path`,
      action: 'review_timeline',
    });
  });

  // All offers expired without acceptance — needs re-dispatch
  offersExpired.forEach(b => {
    const age = (now_ts - new Date(b.dispatch_offered_at).getTime()) / 3600000;
    alerts.push({
      type: 'dispatch_no_response',
      severity: 'medium',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.service} — all offers expired ${Math.round(age)}h ago, no acceptance`,
      action: 'redispatch',
    });
  });

  // Needs manual dispatch — max attempts reached or explicitly flagged
  needsManual.forEach(b => {
    alerts.push({
      type: 'needs_manual_dispatch',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.service} — owner assignment needed; review service-area coverage and dispatch history`,
      action: 'review_timeline',
    });
  });

  // Assigned but not accepted >30min
  awaitingAcceptance.forEach(b => {
    if (!b.assigned_at) return;
    const age = (now_ts - new Date(b.assigned_at).getTime()) / 60000;
    if (age > 30) alerts.push({
      type: 'no_acceptance',
      severity: 'medium',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.assembler_name || 'Easer'} hasn't accepted ${b.ref} — ${Math.round(age)}min since assigned`,
      action: 'reassign',
    });
  });

  // Use the same threshold and appointment timezone as the owner alert cron.
  // Visibility must not depend on successful email delivery or imply a no-show.
  operationalBookings.forEach(b => {
    const followUp = arrivalFollowUp(b, now_ts);
    if (!followUp) return;
    alerts.push({
      type: 'arrival_follow_up',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — ${b.assembler_name || 'Easer'} accepted, but arrival has not been recorded ${followUp.minutesLate} minutes past ${followUp.measuredFrom === 'acceptance' ? 'their acceptance' : 'the appointment start'}. Contact the Easer and customer to verify status before reassigning.`,
      action: 'review_timeline',
    });
  });

  // Accepted after the appointment had already started (a reassignment after a
  // no-show): the job still shows the passed time, so it needs a new one.
  operationalBookings.forEach(b => {
    if (!appointmentNeedsNewTime(b, now_ts)) return;
    alerts.push({
      type: 'needs_new_time',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — ${b.assembler_name || 'Easer'} accepted after the appointment time had passed. Agree a new time with the customer; ${b.assembler_name || 'the Easer'} can send it from the job with Propose a new time.`,
      action: 'review_timeline',
    });
  });

  // Today's jobs not yet assigned
  // A same-day job is chased only once its card hold is in place (or the owner
  // recorded it as paid offline); a saved card still waiting for its hold is the
  // payment panel's.
  const todayUnassigned = needsEaser.filter(b =>
    operationalDate(b) === todayStr
    && (isBookingPaymentReadyForDispatch(b) || isOwnerManualOfflineBooking(b))
  );
  todayUnassigned.forEach(b => alerts.push({
    type: 'today_unassigned',
    severity: 'critical',
    ref: b.ref,
    bookingId: b.id,
    message: isOwnerManualOfflineBooking(b)
      ? `TODAY: ${b.service} at ${operationalTime(b) || 'TBD'} — owner-Easer assignment is still required`
      : `TODAY: ${b.service} at ${operationalTime(b) || 'TBD'} — no Easer assigned`,
    action: (b.needs_manual_dispatch || isOwnerManualOfflineBooking(b)) ? 'review_timeline' : 'dispatch',
  }));

  // Incomplete standard card authorizations older than 1hr
  pendingPayment.filter(b => {
    const age = (now_ts - new Date(b.created_at).getTime()) / 3600000;
    return age > 1;
  }).forEach(b => alerts.push({
    type: b.payment_status === 'failed' ? 'payment_failed_recovery' : 'stale_pending_payment',
    severity: b.stripe_payment_intent_id ? 'medium' : 'high',
    ref: b.ref,
    bookingId: b.id,
    message: `${b.ref} — ${b.payment_status === 'failed' ? 'card authorization failed' : 'card authorization incomplete'} for ${formatAlertAge(now_ts - new Date(b.created_at).getTime())}`,
    action: 'review_timeline',
  }));

  // ── Overdue authorized job ────────────────────────────────────────────────
  // The appointment has passed, the job was never closed, and the customer's
  // money is still only held. Nobody was told. This is the mirror image of the
  // AAE-DVSNHXE4OO incident: there, capture ran and failed; here, capture never
  // runs at all and the hold quietly expires with the work unpaid.
  //
  // It does NOT capture. Money moves after the work, and from here we cannot
  // tell whether the work happened — the Easer may have forgotten to close it,
  // or may never have turned up. The owner decides; this only makes sure the
  // decision is possible before the hold dies.
  // Two conditions, named because they occur apart. Both together means the
  // money is at risk; the job one alone still means a job nobody closed.
  const pastAppointmentOpen = operationalBookings.filter(b => pastAppointmentNotComplete(b, now_ts));
  pastAppointmentOpen.filter(b => authorizedPaymentStillOpen(b)).forEach(b => {
    const overdueHours = Math.floor((now_ts - expectedCompletionMs(b)) / 3600000);
    const deadline = captureDeadlineMs(b);
    const hoursLeft = deadline == null ? null : Math.floor((deadline - now_ts) / 3600000);
    // Once the hold is nearly gone the money is about to be lost outright, so
    // the alert has to outrank the general "somebody look at this" pile.
    const severity = hoursLeft == null || hoursLeft <= 24 ? 'critical' : 'high';
    const holdNote = hoursLeft == null
      ? 'the payment hold expiry was never recorded'
      : hoursLeft <= 0
        ? 'the payment hold has already expired'
        : `the payment hold expires in ${hoursLeft}h`;
    alerts.push({
      type: 'overdue_authorized_job',
      severity,
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — ${b.service} for ${b.customer_name || 'the customer'}`
        + `${b.assembler_name ? ` with ${b.assembler_name}` : ' with no Easer assigned'}`
        + ` was due ${overdueHours}h ago and is still ${String(b.status || 'open').replace(/_/g, ' ')}.`
        + ` Payment is held, not collected, and ${holdNote}.`
        + ' Check whether the work happened before deciding — do not charge for a job that did not.',
      action: 'review_timeline',
      overdueHours,
      captureBefore: deadline == null ? null : new Date(deadline).toISOString(),
      hoursUntilHoldExpires: hoursLeft,
      jobState: b.status || null,
      easerName: b.assembler_name || null,
      easerId: b.assembler_id || null,
      customerName: b.customer_name || null,
      startedAt: b.job_started_at || null,
      arrivedAt: b.checked_in_at || null,
      enRouteAt: b.en_route_at || null,
    });
  });

  // PAST_APPOINTMENT_NOT_COMPLETE on its own. An offline or already-collected
  // booking has no hold about to expire, so it is not urgent in the same way —
  // but the Easer is unpaid, no evidence was filed, and the customer has no
  // completion. Silence here is how a job simply gets forgotten.
  pastAppointmentOpen.filter(b => !authorizedPaymentStillOpen(b)).forEach(b => alerts.push({
    type: 'past_appointment_not_complete',
    severity: 'medium',
    ref: b.ref,
    bookingId: b.id,
    message: `${b.ref} — ${b.service} for ${b.customer_name || 'the customer'}`
      + `${b.assembler_name ? ` with ${b.assembler_name}` : ' with no Easer assigned'}`
      + ` was due ${Math.floor((now_ts - expectedCompletionMs(b)) / 3600000)}h ago and was never marked complete.`
      + ' No payment is waiting on it, so nothing is at risk of expiring, but the job is still open.',
    action: 'review_timeline',
    overdueHours: Math.floor((now_ts - expectedCompletionMs(b)) / 3600000),
    jobState: b.status || null,
    easerName: b.assembler_name || null,
    easerId: b.assembler_id || null,
    customerName: b.customer_name || null,
    startedAt: b.job_started_at || null,
    arrivedAt: b.checked_in_at || null,
    enRouteAt: b.en_route_at || null,
  }));

  // ── Requests owed a reply (the Leads board) ─────────────────────
  // One row that opens the board; the board lists the requests. Held,
  // likely-booked and started-quote-only lanes raise nothing here.
  const leadsAlert = leadNeedsYouAlert(leadBoard);
  if (leadsAlert) alerts.push(leadsAlert);

  quoteAwaitingApproval.forEach(b => {
    const expired = !b.quote_expires_at || Date.parse(b.quote_expires_at) <= now_ts;
    alerts.push({
      type: expired ? 'quote_expired_needs_reconciliation' : 'quote_awaiting_customer',
      severity: expired ? 'high' : 'low',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — ${expired ? 'quote approval expired and needs state review' : 'waiting for customer quote approval'}`,
      action: 'review_timeline',
    });
  });

  quoteAuthorizationPending.forEach(b => alerts.push({
    type: 'quote_authorization_pending',
    severity: 'high',
    ref: b.ref,
    bookingId: b.id,
    message: `${b.ref} — quote authorization started but confirmation is not complete; reconcile Stripe before changing status`,
    action: 'review_timeline',
  }));

  scheduledPaymentPending
    .filter(b => b.date <= addIsoDays(todayStr, SCHEDULED_AUTHORIZATION_LEAD_DAYS))
    .forEach(b => alerts.push({
      type: 'scheduled_payment_due',
      severity: 'high',
      ref: b.ref,
      bookingId: b.id,
      message: `${b.ref} — scheduled card authorization is due. Review the authorization result before the appointment.`,
      action: 'review_timeline',
    }));

  pendingOther.forEach(b => alerts.push({
    type: 'unknown_pending_payment_state',
    severity: 'high',
    ref: b.ref,
    bookingId: b.id,
    message: `${b.ref} — unknown pending payment state (${b.payment_status || 'missing'}); review before dispatch or expiry`,
    action: 'review_timeline',
  }));

  // ── Easer availability ──────────────────────────────────────────
  runtimeErrors.slice(0, 3).forEach(err => alerts.push({
    type: 'runtime_error',
    severity: err.severity,
    ref: '',
    bookingId: '',
    message: err.detail,
    action: null,
  }));

  // Map assembler_id → their active booking's pipeline stage (en_route, arrived, in_progress, confirmed)
  const assemblerStageMap = {};
  // A booking's status and an Easer's ACCEPTANCE are different facts. Shipping
  // only the booking stage let the Easer Availability widget read status
  // 'confirmed' and print "Accepted" for someone who had not accepted anything —
  // while the booking detail correctly said "Awaiting acceptance" two panels
  // away. Send both, so no consumer has to infer one from the other.
  operationalBookings.filter(b => b.assembler_id).forEach(b => {
    assemblerStageMap[b.assembler_id] = {
      stage: b.pipeline_stage || b.status,
      accepted: !!b.assembler_accepted_at || b.dispatch_status === 'accepted',
    };
  });
  // A demo (App Review) account works test jobs only: it is not an Easer the
  // owner can send to a customer, so it is never counted free or offline.
  const demoEaserIds = await loadDemoEaserIds(sb);
  const rosterEasers = easers.filter(e => e.readiness?.ownerApproved && e.readiness?.tierEligible && !demoEaserIds.has(e.id));
  const onlineEasers = rosterEasers.filter(e => e.is_available && e.readiness?.isReady);
  const offlineEasers = rosterEasers.filter(e => !e.is_available || !e.readiness?.isReady);
  const busyEasers = onlineEasers.filter(e => assignedIds.has(e.id));
  const freeEasers = onlineEasers.filter(e => !assignedIds.has(e.id));

  // ── Today's schedule, in clock order ─────────────────────────────
  const todayAll = orderByStartTime(bookings
    .filter(b => {
      const completedReturnToday = b.status === 'completed'
        && b.return_visit_date === todayStr
        && !!b.return_visit_completed_at;
      return completedReturnToday || operationalDate(b) === todayStr;
    })
    .map(b => ({
      ...b,
      original_date: b.date,
      original_time: b.time,
      date: b.return_visit_date === todayStr && (b.return_visit_required || b.return_visit_completed_at)
        ? b.return_visit_date
        : operationalDate(b),
      time: b.return_visit_date === todayStr && (b.return_visit_required || b.return_visit_completed_at)
        ? b.return_visit_time
        : operationalTime(b),
      is_return_visit: b.return_visit_date === todayStr && (b.return_visit_required || b.return_visit_completed_at),
    })));

  // Easer pay kept in Stripe: payouts waiting for funds, refused transfers,
  // bank transfers, and the platform floor. Each alert names its booking.
  // A payout money on its way already covers asks nothing of the owner: it is
  // listed apart (waitingOnBank), never counted in Needs you now.
  // Nothing is read when Stripe Connect is off.
  const payAlerts = await loadEaserPayAlerts(sb, { now });
  if (payAlerts.ok) alerts.push(...payAlerts.alerts);
  else alerts.push({
    type: 'live_ops_partial_data',
    severity: 'high',
    ref: '',
    bookingId: '',
    message: 'Live Ops could not load Easer pay waiting in Stripe. Counts may be incomplete; do not treat zero as confirmed.',
    detail: payAlerts.error,
    action: null,
  });
  const payWaitingOnBank = payAlerts.ok ? (payAlerts.waitingOnBank || []) : [];

  // Instant payout Stripe refused for a reason the owner can fix (api/_instant-payout.js):
  // the offer is withdrawn from Easers until Stripe allows it and the owner turns it back on.
  const instantAlerts = await loadInstantPayoutAlerts(sb, { now });
  if (instantAlerts.ok) alerts.push(...instantAlerts.alerts);
  else alerts.push({
    type: 'live_ops_partial_data',
    severity: 'high',
    ref: '',
    bookingId: '',
    message: 'Live Ops could not load instant payout status. Do not treat no alert as confirmed.',
    detail: instantAlerts.error,
    action: null,
  });

  // An applicant's ID that passed but is held for the owner's decision for more
  // than a day (api/_identity-followup.js). Read from the provider, read-only.
  const identityStripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 8000, maxNetworkRetries: 1 })
    : null;
  const heldIdentity = await loadHeldIdentityAlerts(sb, { stripe: identityStripe, nowMs: now.getTime() })
    .catch(error => ({ ok: false, alerts: [], error: error?.message || String(error) }));
  alerts.push(...(heldIdentity.alerts || []));
  if (!heldIdentity.ok) alerts.push({
    type: 'live_ops_partial_data',
    severity: 'medium',
    ref: '',
    bookingId: '',
    message: 'Live Ops could not read every held ID check. Open Easers, Waiting on ID; do not treat no alert as confirmed.',
    detail: heldIdentity.error,
    action: null,
  });

  // 72 hours: long enough to catch an overnight failure, short enough that a
  // resolved problem stops shouting.
  const selfDiagnosed = await loadSelfDiagnosedFailures(sb, new Date(now.getTime() - 72 * 3600000).toISOString(), { payoutAlertsShown: payAlerts.ok && payAlerts.enabled });

  // Trust signal, not a verdict: which pros accept a job and then see it
  // cancelled while cancelling is still free. Read-only, and always shipped
  // with its sample size so a small number cannot be mistaken for a finding.
  const trustSignals = computeLeakageSignals({ bookings, easers, nowMs: now.getTime() });

  // A test booking (the App Review job) is not operations work: it stays on the
  // board, but raises no alert. Looked up on its own, so a failure only means
  // the alerts are shown unfiltered.
  const alertBookingIds = [...new Set([...alerts, ...payWaitingOnBank].map(a => a.bookingId).filter(Boolean))];
  let testBookingIds = new Set();
  if (alertBookingIds.length) {
    const { data: testRows, error: testError } = await sb.from('bookings')
      .select('id').in('id', alertBookingIds).eq('is_test_booking', true);
    if (!testError) testBookingIds = new Set((testRows || []).map(r => r.id));
  }
  const businessAlerts = alerts.filter(a => !testBookingIds.has(a.bookingId));
  // Shown as sent: the panel's count is this list's length.
  const waitingOnBank = payWaitingOnBank.filter(w => !testBookingIds.has(w.bookingId));

  return res.status(200).json({
    generatedAt: now.toISOString(),
    selfDiagnosed,
    businessDate: todayStr,
    trustSignals,
    summary: {
      // The count IS the length of the list the panel renders. Not a parallel
      // filter that agrees with it today and drifts tomorrow.
      totalActive: activeJobs.length,
      pendingPayment: pendingPayment.length,
      quoteNeedsPricing: quoteNeedsPricing.length,
      // Leads board counts: each is the length of the lane shipped in `leads`.
      leadsNeedYou: leadBoard.counts.needs_you,
      leadsOverdue: leadBoard.counts.overdue,
      leadsTotal: leadBoard.counts.total,
      quoteAwaitingApproval: quoteAwaitingApproval.length,
      quoteAuthorizationPending: quoteAuthorizationPending.length,
      scheduledPaymentPending: scheduledPaymentPending.length,
      pendingOther: pendingOther.length,
      unassigned: unassigned.length,
      ownerManualNeedsAssignment: ownerManualNeedsAssignment.length,
      ownerManualReconciliation: ownerManualReconciliation.length,
      awaitingDispatch: awaitingDispatch.length,
      offersExpired: offersExpired.length,
      needsManual: needsManual.length,
      awaitingAcceptance: awaitingAcceptance.length,
      enRoute: enRoute.length,
      // The map's own lists, as sent below.
      enRouteOnMap: enRouteMap.pins.length,
      enRouteWithoutLocation: enRouteMap.withoutLocation.length,
      arrived: arrived.length,
      inProgress: inProgress.length,
      returnVisitsOpen: operationalBookings.filter(booking => booking.return_visit_required).length,
      alertCount: businessAlerts.length,
      criticalAlerts: businessAlerts.filter(a => a.severity === 'critical' || a.severity === 'high').length,
      runtimeErrors: runtimeErrors.length,
      failedNotifications: failedNotifications.length,
      unnotifiedActiveOffers: activeOffers.filter(offer => offer.notification_sent !== true).length,
      recentDamageReports: damageReports.length,
      workflowMismatches: workflowMismatches.length,
      paymentStateMismatches: paymentStateMismatches.length,
      unreadyEasers: unreadyOperationalEasers.length,
      cronErrors: cronErrors.length,
      onlineEasers: onlineEasers.length,
      freeEasers: freeEasers.length,
      todayJobs: todayAll.length,
    },
    alerts: businessAlerts.sort((a, b) => {
      const order = { critical: 0, high: 1, medium: 2, low: 3 };
      return order[a.severity] - order[b.severity];
    }),
    waitingOnBank,
    activeJobs,
    enRouteMap,
    unassigned,
    ownerManualNeedsAssignment,
    ownerManualReconciliation,
    awaitingDispatch,
    offersExpired,
    needsManual,
    awaitingAcceptance,
    enRoute,
    arrived,
    inProgress,
    pendingConfirm,
    pendingPayment,
    quoteNeedsPricing,
    quoteAwaitingApproval,
    quoteAuthorizationPending,
    scheduledPaymentPending,
    pendingOther,
    paymentStateMismatches,
    leads: leadBoard,
    todaySchedule: todayAll,
    onlineEasers: onlineEasers.map(e => ({
      ...e,
      status: assignedIds.has(e.id) ? 'working' : 'available',
      booking_stage: (assemblerStageMap[e.id] || {}).stage || null,
      // null = not on a job. false = assigned, has NOT accepted yet.
      booking_accepted: assemblerStageMap[e.id] ? assemblerStageMap[e.id].accepted : null,
    })),
    offlineCount: offlineEasers.length,
    recentFailures: runtimeHistory.concat(failedNotifications, cronErrors, resolvedCronErrors)
      .filter((item, index, rows) => item.kind !== 'runtime'
        || rows.findIndex(candidate => candidate.kind === 'runtime'
          && candidate.detail === item.detail
          && candidate.meta === item.meta) === index)
      .sort((a, b) => {
        const stateOrder = { active: 0, historical: 1, resolved: 2 };
        const stateDiff = (stateOrder[a.state || 'active'] ?? 0) - (stateOrder[b.state || 'active'] ?? 0);
        return stateDiff || new Date(b.when).getTime() - new Date(a.when).getTime();
      })
      .slice(0, 12),
    damageReports,
    partial: optionalErrors.length > 0,
    warnings: optionalErrors.map(([source, error]) => `${source}: ${error.message || error}`),
  });
}

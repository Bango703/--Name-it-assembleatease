import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { notificationNeedsAttention, notificationOwnerAction } from '../_notification-display.js';
import { isAiClosure, AI_REVIEW_ACTOR } from '../_ai-assist.js';
import {
  availableOperationCaseActions,
  isMissingOperationCasesError,
  isOperationCaseSeverity,
  isOperationCaseStatus,
  isOperationCaseType,
  operationCaseOwnerStatusLabel,
  operationCasePublicStatus,
  operationCaseTypeLabel,
} from '../_operation-cases.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE_STATUSES = new Set(['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer']);

// Owner console (2026-11-13): the case tabs. One rule per view decides both
// its count and its list, so a tab's number is the length of the list it opens.
export const CASE_VIEWS = Object.freeze({
  all: () => true,
  active: (row) => ACTIVE_STATUSES.has(row.status),
  new: (row) => row.status === 'open',
  high_priority: (row) => ACTIVE_STATUSES.has(row.status) && (row.severity === 'high' || row.severity === 'critical'),
  waiting: (row) => row.status === 'waiting_customer' || row.status === 'waiting_easer',
  resolved: (row) => row.status === 'resolved' || row.status === 'closed',
});

export function countCaseViews(rows = []) {
  const out = {};
  for (const [key, test] of Object.entries(CASE_VIEWS)) out[key] = rows.filter(test).length;
  return out;
}

/** Cases finished in the last 30 days and the average hours from opening to finish. */
export function caseResolutionStats(rows = [], now = Date.now()) {
  const since = now - 30 * 86400000;
  const finished = rows.filter((row) => {
    const at = Date.parse(row.resolved_at || row.closed_at || '');
    return CASE_VIEWS.resolved(row) && Number.isFinite(at) && at >= since && at <= now;
  });
  const hours = finished
    .map((row) => (Date.parse(row.resolved_at || row.closed_at) - Date.parse(row.created_at)) / 3600000)
    .filter((h) => Number.isFinite(h) && h >= 0);
  const total = hours.reduce((sum, h) => sum + h, 0);
  return {
    resolvedLast30Days: finished.length,
    avgHoursToResolve: hours.length ? Math.round((total / hours.length) * 10) / 10 : null,
  };
}
const CASE_SELECT = [
  'id', 'case_ref', 'case_type', 'source', 'source_ref', 'status', 'severity',
  'subject', 'description', 'booking_id', 'customer_name', 'customer_email',
  'customer_phone', 'easer_id', 'assigned_to', 'acknowledged_at',
  'last_public_update_at', 'resolved_at', 'closed_at', 'resolution_summary',
  'created_by_type', 'created_by_name', 'created_at', 'updated_at',
].join(', ');

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const sb = getSupabase();
  const caseId = String(req.query?.caseId || '').trim();
  if (caseId && !UUID_RE.test(caseId)) return res.status(400).json({ error: 'A valid caseId is required' });

  if (caseId) return loadCaseDetail({ sb, res, caseId });
  if (normalize(req.query?.badge) === '1') return loadCaseBadge({ sb, res });
  return loadCaseList({ sb, res, query: req.query || {} });
}

// The menu badge: the same ownerActionRequired count the list's summary gives,
// with test-booking cases hidden by the same rule, read from three columns of
// the cases that need the owner instead of every column of 500 cases a minute.
const OWNER_ACTION_STATUSES = ['open', 'acknowledged', 'in_progress'];
async function loadCaseBadge({ sb, res }) {
  const { data, error } = await sb
    .from('operations_cases')
    .select('id, status, booking_id')
    .in('status', OWNER_ACTION_STATUSES)
    .limit(500);
  if (error) return caseLoadError(res, error);
  const rows = data || [];
  const bookingMap = await loadBookingMap(sb, rows);
  const { visible } = visibleOperationCases(rows, bookingMap);
  return res.status(200).json({ summary: { ownerActionRequired: summarizeOperationCases(visible).ownerActionRequired } });
}

async function loadCaseList({ sb, res, query }) {
  const statusFilter = normalize(query.status);
  const viewFilter = normalize(query.view);
  const typeFilter = normalize(query.caseType);
  const severityFilter = normalize(query.severity);
  const includeTest = ['1', 'true', 'yes'].includes(normalize(query.includeTest));

  if (statusFilter && statusFilter !== 'active' && statusFilter !== 'all' && !isOperationCaseStatus(statusFilter)) {
    return res.status(400).json({ error: 'Invalid case status filter' });
  }
  if (viewFilter && !Object.prototype.hasOwnProperty.call(CASE_VIEWS, viewFilter)) {
    return res.status(400).json({ error: 'Invalid case view' });
  }
  if (typeFilter && typeFilter !== 'all' && !isOperationCaseType(typeFilter)) {
    return res.status(400).json({ error: 'Invalid case type filter' });
  }
  if (severityFilter && severityFilter !== 'all' && !isOperationCaseSeverity(severityFilter)) {
    return res.status(400).json({ error: 'Invalid case severity filter' });
  }

  const { data, error } = await sb
    .from('operations_cases')
    .select(CASE_SELECT)
    .order('updated_at', { ascending: false })
    .limit(500);

  if (error) return caseLoadError(res, error);

  const allCases = data || [];
  const [bookingMap, easerMap, notificationMap] = await Promise.all([
    loadBookingMap(sb, allCases),
    loadEaserMap(sb, allCases),
    loadNotificationMap(sb, allCases),
  ]);
  // Hidden from the list AND the summary: the nav badge and stat tiles read
  // the summary, so hiding only the list would print "3 open" above a list of one.
  // One filter for the list and for the hidden note: "2 cases hidden" must
  // mean two cases this view would list, or Show reveals nothing.
  const matchesFilters = (row) => {
    if (viewFilter && !CASE_VIEWS[viewFilter](row)) return false;
    if (statusFilter === 'active' && !ACTIVE_STATUSES.has(row.status)) return false;
    if (statusFilter && statusFilter !== 'active' && statusFilter !== 'all' && row.status !== statusFilter) return false;
    if (typeFilter && typeFilter !== 'all' && row.case_type !== typeFilter) return false;
    if (severityFilter && severityFilter !== 'all' && row.severity !== severityFilter) return false;
    return true;
  };
  const { visible: visibleCases, hiddenTestCases } = visibleOperationCases(allCases, bookingMap, { includeTest, matches: matchesFilters });
  // Type and priority narrow every tab alike; the tab counts follow them.
  const narrowed = visibleCases.filter((row) => {
    if (typeFilter && typeFilter !== 'all' && row.case_type !== typeFilter) return false;
    if (severityFilter && severityFilter !== 'all' && row.severity !== severityFilter) return false;
    return true;
  });
  const filtered = visibleCases.filter(matchesFilters);

  return res.status(200).json({
    summary: summarizeOperationCases(visibleCases),
    views: countCaseViews(narrowed),
    resolution: caseResolutionStats(visibleCases),
    hiddenTestCases,
    filters: { view: viewFilter || null, status: statusFilter || 'active', caseType: typeFilter || 'all', severity: severityFilter || 'all', includeTest },
    cases: filtered.map((row) => formatOperationCase(row, {
      booking: bookingMap.get(row.booking_id) || null,
      easer: easerMap.get(row.easer_id) || null,
      notifications: notificationMap.get(row.id) || emptyNotificationSummary(),
    })),
  });
}

const CASE_DETAIL_EVENT_LIMIT = 500;

/** Rows read newest first, returned oldest first for the timeline. */
export function newestEventsOldestFirst(rows) {
  return [...(rows || [])].sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0));
}

async function loadCaseDetail({ sb, res, caseId }) {
  const { data: row, error } = await sb
    .from('operations_cases')
    .select(CASE_SELECT)
    .eq('id', caseId)
    .maybeSingle();

  if (error) return caseLoadError(res, error);
  if (!row) return res.status(404).json({ error: 'Case not found' });

  const [eventsResult, bookingMap, easerMap, notificationMap] = await Promise.all([
    sb.from('operations_case_events')
      .select('id, event_type, actor_type, actor_name, from_status, to_status, note, public_message, metadata, created_at')
      .eq('case_id', caseId)
      // The newest events: on a long case the latest (and the latest AI
      // check) must never be the ones cut. Shown oldest first.
      .order('created_at', { ascending: false })
      .limit(CASE_DETAIL_EVENT_LIMIT),
    loadBookingMap(sb, [row]),
    loadEaserMap(sb, [row]),
    loadNotificationMap(sb, [row]),
  ]);

  if (eventsResult.error) return caseLoadError(res, eventsResult.error);

  return res.status(200).json({
    case: formatOperationCase(row, {
      booking: bookingMap.get(row.booking_id) || null,
      easer: easerMap.get(row.easer_id) || null,
      notifications: notificationMap.get(row.id) || emptyNotificationSummary(),
    }),
    events: formatCaseEvents(newestEventsOldestFirst(eventsResult.data)),
    eventsTruncated: (eventsResult.data || []).length >= CASE_DETAIL_EVENT_LIMIT,
  });
}

async function loadBookingMap(sb, cases) {
  const ids = [...new Set(cases.map((row) => row.booking_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const { data, error } = await sb
    .from('bookings')
    .select('id, ref, service, status, payment_status, payout_status, damage_review_status, is_test_booking')
    .in('id', ids);
  if (error) {
    console.error('Operations case booking linkage load failed:', error);
    return new Map();
  }
  return new Map((data || []).map((row) => [row.id, {
    id: row.id,
    ref: row.ref,
    service: row.service,
    status: row.status,
    paymentStatus: row.payment_status,
    payoutStatus: row.payout_status,
    damageReviewStatus: row.damage_review_status || null,
    isTest: row.is_test_booking === true,
  }]));
}

async function loadEaserMap(sb, cases) {
  const ids = [...new Set(cases.map((row) => row.easer_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const { data, error } = await sb
    .from('profiles')
    .select('id, full_name, email, phone')
    .eq('role', 'assembler')
    .in('id', ids);
  if (error) {
    console.error('Operations case Easer linkage load failed:', error);
    return new Map();
  }
  return new Map((data || []).map((row) => [row.id, {
    id: row.id,
    name: row.full_name || null,
    email: row.email || null,
    phone: row.phone || null,
  }]));
}

async function loadNotificationMap(sb, cases) {
  const ids = cases.map((row) => row.id).filter(Boolean);
  if (!ids.length) return new Map();
  const { data, error } = await sb
    .from('notification_log')
    .select('operation_case_id, notification_type, recipient_type, status, error_text, sent_at')
    .in('operation_case_id', ids)
    .order('sent_at', { ascending: false })
    .limit(1000);
  if (error) {
    console.error('Operations case notification load failed:', error);
    return new Map();
  }

  const map = new Map();
  for (const row of data || []) {
    const summary = map.get(row.operation_case_id) || emptyNotificationSummary();
    summary.attempts += 1;
    if (['failed', 'bounced', 'complained', 'delivery_delayed'].includes(row.status)) summary.failed += 1;
    if (notificationNeedsAttention(row.status)) summary.needsAttention += 1;
    if (!summary.latest) summary.latest = {
      type: row.notification_type,
      recipientType: row.recipient_type,
      status: row.status,
      error: row.error_text || null,
      sentAt: row.sent_at,
      ownerAction: notificationOwnerAction(row.status),
    };
    map.set(row.operation_case_id, summary);
  }
  return map;
}

export function summarizeOperationCases(rows = []) {
  const activeRows = rows.filter((row) => ACTIVE_STATUSES.has(row.status));
  const ownerActionRows = rows.filter((row) => ['open', 'acknowledged', 'in_progress'].includes(row.status));
  return {
    total: rows.length,
    active: activeRows.length,
    ownerActionRequired: ownerActionRows.length,
    new: rows.filter((row) => row.status === 'open').length,
    critical: activeRows.filter((row) => row.severity === 'critical').length,
    highPriority: activeRows.filter((row) => row.severity === 'high' || row.severity === 'critical').length,
    waitingCustomer: rows.filter((row) => row.status === 'waiting_customer').length,
    waitingEaser: rows.filter((row) => row.status === 'waiting_easer').length,
    resolved: rows.filter((row) => row.status === 'resolved' || row.status === 'closed').length,
  };
}

/**
 * Which cases the owner sees by default.
 *
 * Cases raised against the owner's own test bookings (bookings.is_test_booking,
 * migration 094) are left out unless includeTest is set. The test flag is the
 * platform's one definition of "test" -- no email or keyword guessing, so a real
 * customer's case can never be hidden by a heuristic.
 *
 * A failed booking lookup yields an empty map, so nothing is hidden: a real case
 * must never vanish because a lookup failed.
 */
/**
 * Cases from test bookings are hidden unless includeTest. hiddenTestCases
 * counts only hidden cases that `matches` (the current view's filters)
 * accepts, so the note never counts a case the list would not show anyway.
 */
export function visibleOperationCases(cases = [], bookingMap = new Map(), { includeTest = false, matches = () => true } = {}) {
  if (includeTest) return { visible: cases, hiddenTestCases: 0 };
  const isTest = (row) => bookingMap.get(row.booking_id)?.isTest === true;
  const visible = cases.filter((row) => !isTest(row));
  const hiddenTestCases = cases.filter((row) => isTest(row) && matches(row)).length;
  return { visible, hiddenTestCases };
}

export function formatOperationCase(row, context = {}) {
  const booking = context.booking || null;
  const requiresBookingDamageResolution = row.case_type === 'damage'
    && booking?.damageReviewStatus === 'review_required';
  const actions = availableOperationCaseActions(row.status).filter(action => (
    !requiresBookingDamageResolution || !['resolve', 'close'].includes(action.action)
  ));
  return {
    id: row.id,
    ref: row.case_ref,
    type: row.case_type,
    typeLabel: operationCaseTypeLabel(row.case_type),
    source: row.source,
    sourceRef: row.source_ref,
    status: row.status,
    statusLabel: operationCaseOwnerStatusLabel(row.status),
    customerStatus: operationCasePublicStatus(row.status, 'customer'),
    easerStatus: operationCasePublicStatus(row.status, 'easer'),
    severity: row.severity,
    subject: row.subject,
    description: row.description,
    booking,
    customer: {
      name: row.customer_name || null,
      email: row.customer_email || null,
      phone: row.customer_phone || null,
    },
    easerId: row.easer_id || null,
    easer: context.easer || null,
    assignedTo: row.assigned_to || null,
    createdBy: { type: row.created_by_type, name: row.created_by_name || null },
    acknowledgedAt: row.acknowledged_at || null,
    lastPublicUpdateAt: row.last_public_update_at || null,
    resolvedAt: row.resolved_at || null,
    closedAt: row.closed_at || null,
    resolutionSummary: row.resolution_summary || null,
    // The AI closed it (api/_ai-assist-runner.js reviewCasesForClosing); Reopen undoes it.
    closedByAi: ['resolved', 'closed'].includes(row.status) && isAiClosure(row.resolution_summary),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    notifications: context.notifications || emptyNotificationSummary(),
    availableActions: actions,
    requiresBookingDamageResolution,
  };
}

/**
 * The case timeline, oldest first, with the AI's checks marked: the latest is
 * shown in full and the earlier ones fold behind "N earlier AI checks" (owner,
 * 2026-12-21: eleven near-identical AI notes buried what the case needed). The
 * server decides which events are AI checks; the screen only folds them.
 */
export function formatCaseEvents(rows = []) {
  const events = rows.map(formatCaseEvent);
  const checks = events.filter(isAiCheck);
  const latest = checks[checks.length - 1] || null;
  return events.map((event) => (isAiCheck(event)
    ? { ...event, aiCheck: event === latest ? 'latest' : 'earlier', aiMode: event.metadata?.mode === 'advise' ? 'advise' : 'review' }
    : event));
}

function isAiCheck(event) {
  return event.type === 'internal_note' && event.actor?.name === AI_REVIEW_ACTOR;
}

function formatCaseEvent(row) {
  return {
    id: row.id,
    type: row.event_type,
    actor: { type: row.actor_type, name: row.actor_name || null },
    fromStatus: row.from_status || null,
    toStatus: row.to_status || null,
    fromStatusLabel: row.from_status ? operationCaseOwnerStatusLabel(row.from_status) : null,
    toStatusLabel: row.to_status ? operationCaseOwnerStatusLabel(row.to_status) : null,
    note: row.note || null,
    publicMessage: row.public_message || null,
    metadata: row.metadata || {},
    createdAt: row.created_at,
  };
}

function emptyNotificationSummary() {
  return { attempts: 0, failed: 0, needsAttention: 0, latest: null };
}

function caseLoadError(res, error) {
  console.error('Operations case load failed:', error);
  if (isMissingOperationCasesError(error)) {
    return res.status(503).json({
      error: 'Operations Cases requires migration 053.',
      setupNeeded: true,
      requiredMigration: 53,
    });
  }
  return res.status(500).json({ error: 'Failed to load operations cases' });
}

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

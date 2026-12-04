// Why a booking was lost, and which Easer did what (owner, 2026-11-30: "all
// cancelled job was easer"). THE rule: Market Demand, the Easer record and any
// later report read it here and never decide it themselves.
//
// Nothing new is stored. The answer is read off the booking timeline the
// platform already writes (activity_logs), so it needs no migration and the
// owner fills in nothing (Rule 16). The reason a person typed when closing a
// booking is shown beside it, never replaced.
//
// Easer failures come first, because a customer who cancels after an Easer let
// them down was lost by the Easer, not by the customer:
//   easer_no_show           the owner confirmed a no-show (a strike was recorded)
//   easer_dropped           the Easer cancelled after accepting
//   easer_possible_no_show  accepted, then flagged as a possible no-show
//   easer_not_accepted      assigned, then released or declined before accepting
// An assignment that was still waiting when the booking closed is not a
// failure: nobody can be blamed for minutes they were not given. The owner's
// own Easer account holds jobs nobody else took, so its events mean no Easer
// was available, never an Easer failure.

import { ownerDeclineReason } from './_decline-reasons.js';

export const LOSS_EVENT_TYPES = Object.freeze([
  'assigned', 'reassigned', 'easer_accepted', 'assignment_released',
  'assignment_declined', 'easer_cancelled', 'no_show_flagged',
  'payment_failed', 'quote_date_set', 'cancelled', 'declined', 'refunded',
  'pending_payment_expired',
]);

export const LOSS_CAUSES = Object.freeze({
  easer_no_show: Object.freeze({ label: 'Easer no-show', easer: true }),
  easer_dropped: Object.freeze({ label: 'Easer dropped it', easer: true }),
  easer_possible_no_show: Object.freeze({ label: 'Possible Easer no-show', easer: true }),
  easer_not_accepted: Object.freeze({ label: 'Easer never accepted', easer: true }),
  no_easer: Object.freeze({ label: 'No Easer available', easer: false }),
  payment_failed: Object.freeze({ label: 'Card payment failed', easer: false }),
  // The customer never finished checkout: nobody could have been sent. Not a
  // supply loss (AAE-SWYEKDE7TW would otherwise read "No Easer available").
  payment_unfinished: Object.freeze({ label: 'Payment not finished', easer: false }),
  quote_not_approved: Object.freeze({ label: 'Quote not approved', easer: false }),
  customer_cancelled: Object.freeze({ label: 'Customer cancelled', easer: false }),
  owner_reason: Object.freeze({ label: null, easer: false }),
  unknown: Object.freeze({ label: 'Reason not recorded', easer: false }),
});

// What one Easer did on a lost booking, worst first.
const EASER_ACTS = Object.freeze({
  no_show: { cause: 'easer_no_show', rank: 4, text: 'did not show (confirmed)' },
  dropped: { cause: 'easer_dropped', rank: 3, text: 'cancelled after accepting' },
  possible_no_show: { cause: 'easer_possible_no_show', rank: 2, text: 'was flagged as a possible no-show' },
  not_accepted: { cause: 'easer_not_accepted', rank: 1, text: 'was assigned and never accepted' },
});

const CLOSED_STATUSES = new Set(['cancelled', 'declined', 'refunded']);

function meta(event) {
  return event && typeof event.metadata === 'object' && event.metadata ? event.metadata : {};
}

/**
 * bookingLossCause({ status, events, ownerEaserIds, easerNames })
 *   status         the booking's status; only cancelled, declined or refunded
 *                  bookings were lost (anything else returns null)
 *   events         that booking's activity_logs rows (any order), each
 *                  { event_type, actor_type, actor_id, actor_name, metadata, created_at, description }
 *   ownerEaserIds  ids of the owner's own Easer account(s)
 *   easerNames     optional Map<id, name> for Easers no event names
 *   recordedReason the reason stored on the booking when it was closed
 *                  (cancel_reason or decline_reason), shown as the owner's reason
 * Returns { cause, label, detail, easers: [{ id, name, act, text }], ownerReason }.
 */
export function bookingLossCause({ status, events = [], ownerEaserIds = [], easerNames = new Map(), recordedReason = null } = {}) {
  if (!CLOSED_STATUSES.has(String(status || '').toLowerCase())) return null;
  const owners = new Set((ownerEaserIds || []).filter(Boolean));
  const timeline = [...(events || [])].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const names = new Map(easerNames instanceof Map ? easerNames : []);
  const acts = new Map(); // easerId -> worst act key
  const accepted = new Set();
  let current = null; // the Easer the job is assigned to right now
  let anyNonOwnerAssignment = false;
  let paymentFailed = false;
  let paymentUnfinished = false;
  let quoteSent = false;
  let customerCancelled = false;
  let ownerReason = null;
  let ownerAccountNoShow = false; // the job sat on the owner's own account past its start
  const stored = String(recordedReason || '').replace(/\s+/g, ' ').trim();
  // "Cancelled by customer (guest)" is the customer-cancel path's own text, not a reason.
  const storedReason = stored && !/^cancelled by customer/i.test(stored) ? (stored.length > 140 ? stored.slice(0, 137) + '...' : stored) : null;
  if (/^cancelled by customer/i.test(stored)) customerCancelled = true;

  const note = (id, act) => {
    if (!id || owners.has(id)) return;
    const prior = acts.get(id);
    if (!prior || EASER_ACTS[act].rank > EASER_ACTS[prior].rank) acts.set(id, act);
  };

  for (const event of timeline) {
    const m = meta(event);
    switch (event.event_type) {
      case 'assigned':
      case 'reassigned':
        if (m.newAssemblerId) {
          current = m.newAssemblerId;
          if (m.newAssemblerName) names.set(m.newAssemblerId, m.newAssemblerName);
          if (!owners.has(current)) anyNonOwnerAssignment = true;
        }
        break;
      case 'easer_accepted':
        if (event.actor_id) {
          accepted.add(event.actor_id);
          if (event.actor_name) names.set(event.actor_id, event.actor_name);
          if (!owners.has(event.actor_id)) anyNonOwnerAssignment = true;
        }
        break;
      case 'assignment_released':
        // Only an assignment that was never accepted can lapse.
        if (current && !accepted.has(current)) note(current, 'not_accepted');
        current = null;
        break;
      case 'assignment_declined':
        if (event.actor_id) {
          if (event.actor_name) names.set(event.actor_id, event.actor_name);
          note(event.actor_id, 'not_accepted');
          if (current === event.actor_id) current = null;
        }
        break;
      case 'easer_cancelled': {
        const id = m.easerId || event.actor_id;
        if (id && event.actor_name && event.actor_type === 'easer') names.set(id, event.actor_name);
        note(id, m.kind === 'no_show' ? 'no_show' : 'dropped');
        accepted.delete(id);
        if (current === id) current = null;
        break;
      }
      case 'no_show_flagged':
        if (owners.has(m.assemblerId)) ownerAccountNoShow = true;
        else note(m.assemblerId, 'possible_no_show');
        break;
      case 'payment_failed':
        paymentFailed = true;
        break;
      case 'pending_payment_expired':
        paymentUnfinished = true;
        break;
      case 'quote_date_set':
        quoteSent = true;
        break;
      case 'cancelled':
        if (event.actor_type === 'guest' || event.actor_type === 'customer') customerCancelled = true;
        if (m.paymentUnfinished === true) paymentUnfinished = true;
        break;
      case 'declined': {
        const reason = ownerDeclineReason(m.reasonCode);
        if (reason) ownerReason = reason.label;
        break;
      }
      default:
        break;
    }
  }

  const easers = [...acts.entries()]
    .map(([id, act]) => ({ id, name: names.get(id) || 'An Easer', act, text: EASER_ACTS[act].text }))
    .sort((a, b) => EASER_ACTS[b.act].rank - EASER_ACTS[a.act].rank || a.name.localeCompare(b.name));

  // An expired checkout's stored reason is the system's, not the owner's.
  if (!ownerReason && storedReason && !paymentUnfinished) ownerReason = storedReason;
  let cause;
  if (easers.length) cause = EASER_ACTS[easers[0].act].cause;
  else if (paymentUnfinished && !anyNonOwnerAssignment) cause = 'payment_unfinished';
  else if (ownerReason) cause = 'owner_reason';
  else if (paymentFailed && !anyNonOwnerAssignment) cause = 'payment_failed';
  else if (ownerAccountNoShow) cause = 'no_easer';
  else if (quoteSent) cause = 'quote_not_approved';
  else if (customerCancelled) cause = 'customer_cancelled';
  else if (!anyNonOwnerAssignment) cause = 'no_easer';
  else cause = 'unknown';

  // A long typed reason (a message to the customer) is the detail, not the tag.
  const longReason = cause === 'owner_reason' && ownerReason.length > 48;
  const label = cause !== 'owner_reason' ? LOSS_CAUSES[cause].label
    : longReason ? (String(status).toLowerCase() === 'declined' ? 'Declined by you' : 'Cancelled by you')
    : ownerReason;
  const detail = easers.length
    ? easers.map(e => `${e.name} ${e.text}`).join('; ') + '.'
    : cause === 'payment_unfinished' ? (storedReason || null)
    : longReason ? ownerReason
    : ownerAccountNoShow && cause === 'no_easer' ? 'The job was on your own account when its start time passed; no Easer took it.'
    : null;
  return { cause, label, detail, easers, ownerReason, easerCaused: LOSS_CAUSES[cause].easer };
}

/**
 * Loss causes for many bookings, read in batches. bookings: [{ id, status }].
 * Returns Map<bookingId, loss>. A read failure throws; the caller shows the
 * cause as unknown rather than guessing.
 */
export async function loadLossCauses(sb, bookings) {
  const closed = (bookings || []).filter(b => b && b.id && CLOSED_STATUSES.has(String(b.status || '').toLowerCase()));
  const out = new Map();
  if (!closed.length) return out;
  const ownerEaserIds = await loadOwnerEaserIds(sb);
  const reasons = new Map();
  const events = [];
  for (let i = 0; i < closed.length; i += 150) {
    const ids = closed.slice(i, i + 150).map(b => b.id);
    const { data, error } = await sb.from('activity_logs')
      .select('booking_id, event_type, actor_type, actor_id, actor_name, metadata, created_at')
      .in('booking_id', ids)
      .in('event_type', LOSS_EVENT_TYPES);
    if (error) throw new Error(`Booking history could not be read: ${error.message}`);
    events.push(...(data || []));
    const { data: stored, error: reasonError } = await sb.from('bookings').select('id, cancel_reason, decline_reason').in('id', ids);
    if (reasonError) throw new Error(`Booking reasons could not be read: ${reasonError.message}`);
    for (const row of stored || []) reasons.set(row.id, row.decline_reason || row.cancel_reason || null);
  }
  const byBooking = new Map();
  for (const event of events) {
    if (!byBooking.has(event.booking_id)) byBooking.set(event.booking_id, []);
    byBooking.get(event.booking_id).push(event);
  }
  for (const booking of closed) {
    out.set(booking.id, bookingLossCause({ status: booking.status, events: byBooking.get(booking.id) || [], ownerEaserIds, recordedReason: reasons.get(booking.id) }));
  }
  return out;
}

/** The owner's own Easer account ids (profiles.is_owner), which never take blame. */
export async function loadOwnerEaserIds(sb) {
  const { data, error } = await sb.from('profiles').select('id').eq('is_owner', true);
  if (error) throw new Error(`Owner account could not be read: ${error.message}`);
  return (data || []).map(row => row.id);
}

/**
 * Lost bookings this Easer is named in, newest first, within `sinceIso`.
 * Returns [{ bookingId, ref, date, service, city, status, act, text, cause, label }].
 */
export async function loadEaserLostJobs(sb, easerId, { sinceIso } = {}) {
  if (!easerId) return [];
  let query = sb.from('activity_logs')
    .select('booking_id')
    .in('event_type', LOSS_EVENT_TYPES)
    .or(`actor_id.eq.${easerId},metadata->>easerId.eq.${easerId},metadata->>assemblerId.eq.${easerId},metadata->>newAssemblerId.eq.${easerId}`);
  if (sinceIso) query = query.gte('created_at', sinceIso);
  const { data: touched, error } = await query;
  if (error) throw new Error(`Easer history could not be read: ${error.message}`);
  const ids = [...new Set((touched || []).map(row => row.booking_id).filter(Boolean))];
  if (!ids.length) return [];
  const { data: bookings, error: bookingError } = await sb.from('bookings')
    .select('id, ref, status, service, date, service_city, is_test_booking, created_at')
    .in('id', ids);
  if (bookingError) throw new Error(`Bookings could not be read: ${bookingError.message}`);
  const lost = (bookings || []).filter(b => b.is_test_booking !== true && CLOSED_STATUSES.has(String(b.status || '').toLowerCase()));
  const causes = await loadLossCauses(sb, lost);
  return lost
    .map(b => {
      const loss = causes.get(b.id);
      const mine = loss?.easers.find(e => e.id === easerId);
      if (!mine) return null;
      return { bookingId: b.id, ref: b.ref, date: b.date || null, service: b.service || null, city: b.service_city || null,
        status: b.status, act: mine.act, text: mine.text, cause: loss.cause, label: loss.label, createdAt: b.created_at };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

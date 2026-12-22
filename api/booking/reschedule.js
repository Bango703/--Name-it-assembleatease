import { randomUUID } from 'crypto';
import Stripe from 'stripe';
import { formatAppointmentDate, formatAppointmentDateShort, formatCalendarDayLong } from './_appt-date.js';
import { getSupabase } from '../_supabase.js';
import { clientIp, limitOrRespond } from '../_ratelimit.js';
import { sendEmail, buildStatusEmail, ownerEmail, esc, verifyOwner } from '../_email.js';
import { randomToken, sha256 } from '../_payment-security.js';
import { logActivity } from './_activity.js';
import { BOOKING_STATUS } from '../_source-of-truth.js';
import { appointmentTimestampMs, parseIsoCalendarDate } from './_appt-date.js';
import { meetsSameDayLeadTime, sameDayLeadTimeMessage } from './_booking-slots.js';
import { BOOKING_WINDOW_DAYS, addIsoDays, bookingWindow, klarnaDateEligible, klarnaWindowLastDate, needsScheduledAuthorization, validateBookingWindowDate } from './_booking-window.js';
import { BOOKING_PAYMENT_METHOD, normalizeBookingPaymentMethod } from './_payment-method.js';
import { evaluateAuthorizationWindow, klarnaCaptureDeadlineMs } from './_authorization-window.js';
import { customerBookingAccess, usesCustomerAccount } from './_customer-access.js';
import { matchingProposal, settleProposalsAfterReschedule } from './_time-proposals.js';
import { sendPushToUser } from '../_push.js';
import { heldCardCanWait, SAVED_CARD_FIELDS, releaseSupersededHold } from './_held-card-reschedule.js';
import { easerMissedVisit } from './_easer-no-show.js';
import { hasOpenPaymentAction, openPaymentActionMessage, paymentOperationInFlight } from '../owner/_schedule-edit-lock.js';
import { ARRIVAL_FIX_RESET } from '../_geocode.js';

export const MAX_RESCHEDULES = 2;
/** The statuses a customer may still move themselves (read by track.js for the button). */
export const RESCHEDULABLE_STATUSES = Object.freeze([BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED]);
export const TIME_SLOTS = [
  '8:00 AM - 10:00 AM',
  '10:00 AM - 12:00 PM',
  '12:00 PM - 2:00 PM',
  '2:00 PM - 4:00 PM',
  '4:00 PM - 6:00 PM',
  '6:00 PM - 8:00 PM',
];
const SITE = 'https://www.assembleatease.com';

function normalizeSlot(value) {
  return String(value || '').trim().replace(/\s*[\-–—]\s*/g, ' - ');
}

export function validatePublishedRescheduleSlot(date, time) {
  const requestedDate = parseIsoCalendarDate(date);
  const normalizedTime = normalizeSlot(time);
  if (!requestedDate || !TIME_SLOTS.includes(normalizedTime)) {
    return { ok: false, normalizedTime, error: 'Please choose a valid appointment date and time.' };
  }
  // Published service hours: 8 AM–8 PM, every day. Membership in TIME_SLOTS above is
  // the only slot gate; no weekday restriction.
  return { ok: true, normalizedTime, error: null };
}

/**
 * A move the payment cannot follow. Returns the customer message and code, or
 * null. Used here and by api/booking/time-proposal.js so an Easer never
 * proposes a time this path would then refuse, and mirrored by
 * rescheduleDateBounds so a picker never offers one.
 *
 * Card rules: a held card that cannot wait stays inside the card window, a
 * saved card stays outside it. Klarna (cannot be placed again off-session):
 *   - authorized, with its derived deadline known (klarnaCaptureDeadlineMs):
 *     any date and time the payment still covers when the work finishes
 *     (evaluateAuthorizationWindow), refused with KLARNA_PAYMENT_ENDS_BEFORE_DATE
 *     and the last date it covers;
 *   - authorized with no authorization time on record: the card window, as
 *     before, since nothing can vouch for a later date;
 *   - not yet paid: the Klarna window (klarnaDateEligible), so a checkout
 *     finished later is never for a date Klarna would refuse.
 * `time` is the new arrival window; without one the last window of the day is
 * judged, which is the strictest.
 */
export function reschedulePaymentConflict(booking, date, time = TIME_SLOTS[TIME_SLOTS.length - 1], now = new Date()) {
  const klarna = normalizeBookingPaymentMethod(booking.payment_method_type) === BOOKING_PAYMENT_METHOD.KLARNA;
  if (klarna && booking.payment_status === 'authorized' && klarnaCaptureDeadlineMs(booking) != null) {
    if (evaluateAuthorizationWindow({ ...booking, date, time }, now.getTime()).ok) return null;
    const lastDate = klarnaCoveredLastDate(booking, now);
    return {
      error: lastDate
        ? `Your Klarna payment covers appointments through ${formatCalendarDayLong(lastDate)}. Choose that date or earlier.`
        : 'Your Klarna payment does not cover a new date. Call (979) 232-5139 to change this booking.',
      code: 'KLARNA_PAYMENT_ENDS_BEFORE_DATE',
      lastDate,
    };
  }
  if (klarna && ['pending', 'failed'].includes(String(booking.payment_status || ''))) {
    if (klarnaDateEligible(date, now)) return null;
    const lastDate = klarnaWindowLastDate(now);
    return {
      error: `Klarna is available for appointments through ${formatCalendarDayLong(lastDate)}. Choose that date or earlier, or finish booking by card.`,
      code: 'KLARNA_DATE_NOT_AVAILABLE',
      lastDate,
    };
  }
  const movingToScheduledAuthorization = needsScheduledAuthorization(date, now);
  // A held card that can be re-placed later goes back to a saved card on the
  // move (api/booking/_held-card-reschedule.js), so nobody is sent to support.
  if (booking.payment_status === 'authorized' && movingToScheduledAuthorization && !heldCardCanWait(booking)) {
    return {
      error: "This booking can't be moved to that date online. Please call (979) 232-5139 to change it.",
      code: 'PAYMENT_RESCHEDULE_ASSISTANCE_REQUIRED',
    };
  }
  if (booking.payment_status === 'card_saved' && !movingToScheduledAuthorization) {
    return {
      error: 'This earlier date requires card verification now. Contact support so we can move and confirm the appointment securely.',
      code: 'PAYMENT_RESCHEDULE_ASSISTANCE_REQUIRED',
    };
  }
  return null;
}

/**
 * The last Chicago date an authorized Klarna payment still covers: every
 * arrival window on it, the latest included, finishes (slot start plus
 * EXPECTED_COMPLETION_BUFFER_HOURS) before the derived capture deadline. Capped
 * at the booking window. Null when no date in the window is covered.
 */
export function klarnaCoveredLastDate(booking, now = new Date()) {
  const w = bookingWindow(now);
  const lastSlot = TIME_SLOTS[TIME_SLOTS.length - 1];
  for (let date = w.lastDate; date >= w.firstDate; date = addIsoDays(date, -1)) {
    if (evaluateAuthorizationWindow({ ...booking, date, time: lastSlot }, now.getTime()).ok) return date;
  }
  return null;
}

/**
 * The first and last dates this booking can move to, from the same rules as
 * reschedulePaymentConflict, so the date picker never offers a day the server
 * would refuse (track.html used to cap held cards at 6 days and make saved
 * cards wait 7, neither of which the server enforced).
 */
export function rescheduleDateBounds(booking, now = new Date()) {
  const w = bookingWindow(now);
  const klarna = normalizeBookingPaymentMethod(booking.payment_method_type) === BOOKING_PAYMENT_METHOD.KLARNA;
  if (klarna && booking.payment_status === 'authorized' && klarnaCaptureDeadlineMs(booking) != null) {
    // No covered date left: the picker offers nothing rather than a day the
    // server would refuse (maxDate before minDate).
    return { minDate: w.firstDate, maxDate: klarnaCoveredLastDate(booking, now) || addIsoDays(w.firstDate, -1) };
  }
  if (klarna && ['pending', 'failed'].includes(String(booking.payment_status || ''))) {
    return { minDate: w.firstDate, maxDate: klarnaWindowLastDate(now) };
  }
  if (booking.payment_status === 'authorized' && !heldCardCanWait(booking)) {
    return { minDate: w.firstDate, maxDate: w.immediateAuthorizationLastDate };
  }
  if (booking.payment_status === 'card_saved') {
    return { minDate: addIsoDays(w.immediateAuthorizationLastDate, 1), maxDate: w.lastDate };
  }
  return { minDate: w.firstDate, maxDate: w.lastDate };
}

/** The owner's words for a payment refusal on Move to a New Time. */
export function ownerMoveRefusal(conflict) {
  if (conflict?.code === 'KLARNA_PAYMENT_ENDS_BEFORE_DATE') {
    return conflict.lastDate
      ? `This Klarna payment covers appointments through ${formatAppointmentDateShort(conflict.lastDate)}. Choose a date on or before then, or cancel and rebook.`
      : 'This Klarna payment does not cover any date that can still be booked. Cancel and rebook.';
  }
  if (conflict?.code === 'KLARNA_DATE_NOT_AVAILABLE') {
    return `Klarna is available for appointments through ${formatAppointmentDateShort(conflict.lastDate)}. Choose a date on or before then, or have the customer finish by card first.`;
  }
  return "This booking's payment cannot be held again automatically for that date. Choose a date the picker allows, or cancel and rebook.";
}

function deliveryFailed(result) {
  return !result?.ok;
}

function whereExact(query, column, value) {
  return value == null ? query.is(column, null) : query.eq(column, value);
}

// The owner moves a booking to a time agreed with the customer (owner,
// 2026-11-08: after a no-show the only paths to a new time were the
// customer's own reschedule or the Easer's proposal). Same route, same rules:
// card hold, offer cleanup, Easer reconfirmation, customer email. GET returns
// the times and dates the owner can choose, from the rules enforced below.
// A payment step that started a few minutes ago is usually a scheduled
// authorization finishing; anything older needs us.
export const PAYMENT_STEP_RETRY_MS = 5 * 60 * 1000;
export function customerPaymentStepMessage(booking = {}, nowMs = Date.now()) {
  if (String(booking.financial_operation_type || '').startsWith('cancel_')) return "This booking is being cancelled. It can't be moved.";
  const started = Date.parse(booking.financial_operation_started_at || '');
  if (Number.isFinite(started) && nowMs - started < PAYMENT_STEP_RETRY_MS) {
    return "We're finishing an update to your booking. Try again in a few minutes.";
  }
  return "This booking can't be moved online right now. Please call (979) 232-5139 to change it.";
}

async function ownerMoveOptions(req, res) {
  const ref = String(req.query?.ref || '').trim().toUpperCase();
  if (!ref) return res.status(400).json({ error: 'ref is required' });
  const { data: booking, error } = await getSupabase().from('bookings').select('*').eq('ref', ref).maybeSingle();
  if (error) return res.status(503).json({ error: 'The booking could not be read.' });
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  const bounds = rescheduleDateBounds(booking);
  const statusAllows = RESCHEDULABLE_STATUSES.includes(booking.status);
  const held = statusAllows && hasOpenPaymentAction(booking);
  return res.status(200).json({
    slots: TIME_SLOTS,
    minDate: bounds.minDate,
    maxDate: bounds.maxDate,
    canMove: statusAllows && !held,
    reason: !statusAllows
      ? `The job is ${String(booking.status).replace('_', ' ')}, so its time cannot be moved here.`
      : held ? openPaymentActionMessage(booking) : null,
  });
}

export default async function handler(req, res) {
  const byOwner = verifyOwner(req);
  if (req.method === 'GET' && byOwner) return ownerMoveOptions(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { email, ref, token, date, time, proposalId } = req.body || {};
  if (!(await limitOrRespond(req, res, [{ type: 'booking_change', key: `${clientIp(req)}:${String(ref || '').trim().toUpperCase()}` }], { route: '/api/booking/reschedule', ref }))) return;
  const viaAccount = usesCustomerAccount(req, { token });
  if (!ref || !date || !time || (!byOwner && !viaAccount && (!email || !token))) {
    return res.status(400).json({ error: 'Booking access token, email, reference, new date, and new time are required.' });
  }

  const requestedDate = parseIsoCalendarDate(date);
  if (!requestedDate) return res.status(400).json({ error: 'Invalid appointment date.' });

  const windowCheck = validateBookingWindowDate(date);
  if (!windowCheck.ok) {
    return res.status(400).json({ error: `New date must be within the next ${BOOKING_WINDOW_DAYS} days.` });
  }

  const slotValidation = validatePublishedRescheduleSlot(date, time);
  if (!slotValidation.ok) return res.status(400).json({ error: slotValidation.error });
  const normalizedTime = slotValidation.normalizedTime;

  const newApptMs = appointmentTimestampMs(date, normalizedTime);
  if (newApptMs == null || newApptMs < Date.now()) {
    return res.status(400).json({ error: 'That time has already passed. Please choose a later slot.' });
  }

  const sb = getSupabase();
  const { data: booking, error: fetchErr } = await sb
    .from('bookings')
    .select('*')
    .eq('ref', String(ref).toUpperCase().trim())
    .maybeSingle();

  if (fetchErr) {
    console.error('Reschedule lookup error:', fetchErr);
    return res.status(500).json({ error: 'Unable to look up booking. Please try again.' });
  }
  if (!booking || (!byOwner && !(await customerBookingAccess(sb, req, booking, { email, token })).ok)) {
    return res.status(403).json({ error: 'This reschedule link is invalid or expired. Open the latest tracking link and try again.' });
  }

  if (!RESCHEDULABLE_STATUSES.includes(booking.status)) {
    const message = [BOOKING_STATUS.EN_ROUTE, BOOKING_STATUS.ARRIVED, BOOKING_STATUS.IN_PROGRESS].includes(booking.status)
      ? 'Your Easer is already on the way or working. Please call (979) 232-5139 to make changes.'
      : 'This booking can no longer be rescheduled. Please call (979) 232-5139.';
    return res.status(400).json({ error: message });
  }

  // The owner moves nothing under the dashboard's Financial hold (the record
  // draws no Move button then). A customer is refused only while a payment
  // step is running, which the write below refuses anyway: say that instead
  // of "Refresh". A reconciliation flag alone does not stop the customer.
  if (byOwner ? hasOpenPaymentAction(booking) : paymentOperationInFlight(booking)) {
    return res.status(409).json({
      error: byOwner ? openPaymentActionMessage(booking) : customerPaymentStepMessage(booking),
      code: 'PAYMENT_ACTION_OPEN',
    });
  }

  const paymentConflict = reschedulePaymentConflict(booking, date, normalizedTime);
  if (paymentConflict) {
    return res.status(409).json(byOwner
      ? { ...paymentConflict, error: ownerMoveRefusal(paymentConflict) }
      : paymentConflict);
  }

  if (date === booking.date && normalizedTime === normalizeSlot(booking.time)) {
    return res.status(400).json({ error: 'That is already your scheduled date and time.' });
  }

  const priorReschedules = Number(booking.reschedule_count);
  if (!Number.isInteger(priorReschedules) || priorReschedules < 0) {
    console.error(`[reschedule] booking ${booking.id} has no reschedule_count; the limit cannot be checked until it is set.`);
    return res.status(503).json({
      // reschedule_count being null on an older booking is not a missing
      // migration — 037 is applied. Say what is actually wrong with THIS booking.
      // The missing count is the owner's to fix; the log says which booking.
      error: "This booking can't be moved online right now. Please call (979) 232-5139 to change it.",
      code: 'RESCHEDULE_TRUTH_UNAVAILABLE',
    });
  }
  // Accepting the assigned Easer's own proposed time keeps them: they chose it,
  // so there is nothing to reconfirm (api/booking/_time-proposals.js). It is the
  // pro's move, not the customer's: it does not count toward the reschedule limit
  // and does not forfeit the free-cancellation window (Rule 9).
  const acceptedProposal = await matchingProposal(sb, { proposalId, booking, date, time: normalizedTime });
  // After an owner-confirmed Easer no-show the move is ours, not hers: it does
  // not count toward her limit (api/booking/_easer-no-show.js).
  const countsAsReschedule = !acceptedProposal && !easerMissedVisit(booking) && !byOwner;
  if (countsAsReschedule && priorReschedules >= MAX_RESCHEDULES) {
    return res.status(409).json({
      error: `This booking has already been rescheduled ${MAX_RESCHEDULES} times. Please call (979) 232-5139 for further changes.`,
      code: 'RESCHEDULE_LIMIT_REACHED',
    });
  }
  // A customer moving to a window today meets the same lead time as a new
  // booking (api/booking/_booking-slots.js; AAE-CVWDAVDADY, 2026-12-22), and
  // track.js sends the page and the app the windows that pass it. Two moves are
  // exempt on purpose: the owner's (a deliberate time, usually agreed with the
  // Easer) and accepting the assigned Easer's own proposed time (they chose it
  // and keep the job). Neither can pick a window that has started.
  if (!byOwner && !acceptedProposal && !meetsSameDayLeadTime(date, newApptMs, Date.now())) {
    return res.status(400).json({ error: sameDayLeadTimeMessage(), code: 'SAME_DAY_LEAD_TIME' });
  }

  const oldDate = booking.date;
  const oldTime = booking.time;
  const now = new Date().toISOString();
  const reconfirmationRequired = Boolean(booking.assembler_id) && !acceptedProposal;
  const assignmentToken = reconfirmationRequired ? randomUUID() : booking.assignment_token;
  const nextGuestMutationToken = randomToken(32);
  const nextGuestMutationTokenHash = sha256(nextGuestMutationToken);
  const currentDispatchAttempt = Number(booking.dispatch_attempt || 0);
  if (booking.status === BOOKING_STATUS.CONFIRMED
      && (!Number.isInteger(currentDispatchAttempt) || currentDispatchAttempt < 0)) {
    return res.status(503).json({
      error: 'This booking is temporarily unavailable for rescheduling. Please contact support.',
      code: 'RESCHEDULE_UNAVAILABLE',
    });
  }
  // The hold this move leaves behind, released after the booking is saved.
  const releaseHold = booking.payment_status === 'authorized' && needsScheduledAuthorization(date) && heldCardCanWait(booking)
    ? booking.stripe_payment_intent_id : null;
  const update = {
    ...(releaseHold ? SAVED_CARD_FIELDS : {}),
    date,
    time,
    rescheduled_at: now,
    reschedule_count: countsAsReschedule ? priorReschedules + 1 : priorReschedules,
    guest_mutation_token_hash: nextGuestMutationTokenHash,
    reminder_sent: false,
    arrival_nudge_count: 0,
    arrival_nudge_sent_at: null,
    unassigned_escalated_at: null,
    unassigned_customer_notified_at: null,
    unassigned_escalation_stage: null,
  };
  if (booking.status === BOOKING_STATUS.CONFIRMED) {
    Object.assign(update, {
      dispatch_attempt: currentDispatchAttempt + 1,
      dispatch_token: null,
      ...(!booking.assembler_id ? { dispatch_status: null } : {}),
    });
  }
  if (reconfirmationRequired) {
    Object.assign(update, {
      assembler_accepted_at: null,
      assignment_token: assignmentToken,
      assigned_at: now,
      dispatch_status: 'reconfirmation_required',
      pipeline_stage: BOOKING_STATUS.CONFIRMED,
      dispatch_paused: true,
      needs_manual_dispatch: false,
      en_route_at: null,
      checked_in_at: null,
      job_started_at: null,
      ...ARRIVAL_FIX_RESET,
    });
  }

  let rescheduleQuery = sb.from('bookings')
    .update(update)
    .eq('id', booking.id)
    .eq('status', booking.status)
    .eq('reschedule_count', priorReschedules)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null);
  for (const [column, value] of [
    ['date', oldDate],
    ['time', oldTime],
    ['payment_status', booking.payment_status],
    ['stripe_payment_intent_id', booking.stripe_payment_intent_id],
    ['stripe_deposit_intent_id', booking.stripe_deposit_intent_id],
    ['assembler_id', booking.assembler_id],
    ['assembler_accepted_at', booking.assembler_accepted_at],
    ['assigned_at', booking.assigned_at],
    ['assignment_token', booking.assignment_token],
    ['dispatch_attempt', booking.dispatch_attempt],
    ['dispatch_status', booking.dispatch_status],
    ['dispatch_paused', booking.dispatch_paused],
    ['needs_manual_dispatch', booking.needs_manual_dispatch],
    ['reminder_sent', booking.reminder_sent],
    ['guest_mutation_token_hash', booking.guest_mutation_token_hash],
  ]) {
    rescheduleQuery = whereExact(rescheduleQuery, column, value);
  }
  const { data: updatedRows, error: updateErr } = await rescheduleQuery.select('id');
  if (updateErr || !updatedRows?.length) {
    console.error('Reschedule update failed:', updateErr);
    return res.status(409).json({ error: 'Booking changed before the reschedule could be saved. Refresh and try again.' });
  }

  // Rotating dispatch_attempt in the booking CAS makes every prior offer stale
  // immediately. This cleanup is operational bookkeeping; a failure cannot make
  // an old offer acceptable again because accept_dispatch_offer checks the round.
  let dispatchOfferCleanupError = null;
  if (booking.status === BOOKING_STATUS.CONFIRMED) {
    const { error: offerCleanupError } = await sb.from('dispatch_offers')
      .update({ offer_status: 'cancelled' })
      .eq('booking_id', booking.id)
      .eq('offer_status', 'sent');
    dispatchOfferCleanupError = offerCleanupError?.message || null;
    if (offerCleanupError) console.error('Reschedule dispatch offer cleanup failed:', offerCleanupError);
  }

  if (releaseHold) {
    const released = await releaseSupersededHold({
      stripe: process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null,
      bookingId: booking.id,
      paymentIntentId: releaseHold,
    });
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: released.ok ? 'payment_hold_released_for_reschedule' : 'payment_hold_release_failed',
      actorType: 'system',
      actorName: 'reschedule',
      description: released.ok
        ? `Moved past the hold window: card hold released; the card is saved and a new hold is placed two days before ${date}.`
        : `Moved past the hold window: the booking now uses the saved card, but the old hold could not be released (${released.error}). It is not linked to the booking, will not be captured, and lapses on its own; release it in Stripe to free the customer's funds sooner.`,
      metadata: { paymentIntentId: releaseHold, newDate: date, error: released.ok ? null : released.error },
    });
  }

  const remaining = MAX_RESCHEDULES - (countsAsReschedule ? priorReschedules + 1 : priorReschedules);
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'rescheduled',
    actorType: byOwner ? 'owner' : 'guest',
    actorName: byOwner ? 'Owner' : (booking.customer_name || 'Guest customer'),
    description: byOwner
      ? `Owner moved the appointment from ${oldDate} ${oldTime} to ${date} ${time}. Not counted as a customer reschedule.`
      : countsAsReschedule
        ? `Customer rescheduled from ${oldDate} ${oldTime} to ${date} ${time}. Reschedule ${priorReschedules + 1} of ${MAX_RESCHEDULES}.`
        : acceptedProposal
          ? `Customer accepted the pro's proposed time: moved from ${oldDate} ${oldTime} to ${date} ${time}. Not counted as a customer reschedule.`
          : `Customer rescheduled from ${oldDate} ${oldTime} to ${date} ${time} after the assigned Easer did not show. Not counted as a customer reschedule.`,
    metadata: {
      oldDate,
      oldTime,
      newDate: date,
      newTime: time,
      rescheduleNumber: countsAsReschedule ? priorReschedules + 1 : null,
      easerReconfirmationRequired: reconfirmationRequired,
      easerProposalAccepted: acceptedProposal ? acceptedProposal.id : null,
      dispatchAttemptFrom: booking.dispatch_attempt ?? null,
      dispatchAttemptTo: booking.status === BOOKING_STATUS.CONFIRMED ? currentDispatchAttempt + 1 : booking.dispatch_attempt ?? null,
      dispatchOfferCleanupError,
    },
  });
  await settleProposalsAfterReschedule(sb, booking.id, acceptedProposal?.id || null);
  if (acceptedProposal) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'easer_time_proposal_accepted',
      actorType: 'guest',
      actorName: booking.customer_name || 'Guest customer',
      description: `Customer accepted ${booking.assembler_name || 'the Easer'}'s proposed time: ${date} ${normalizedTime}`,
      metadata: { proposalId: acceptedProposal.id, assemblerId: booking.assembler_id },
    });
  }
  if (reconfirmationRequired) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'easer_reconfirmation_required',
      actorType: 'system',
      actorName: 'reschedule',
      description: `${booking.assembler_name || 'Assigned Easer'} must accept the rescheduled date before starting travel`,
      metadata: { assemblerId: booking.assembler_id, newDate: date, newTime: time },
    });
  }

  const notifications = [];
  if (dispatchOfferCleanupError) {
    notifications.push({
      recipient: 'dispatch',
      ok: false,
      error: 'Old offers are invalid but could not be marked cancelled. Owner review is required.',
      detail: dispatchOfferCleanupError,
    });
  }
  const nextTrackUrl = `${SITE}/track?ref=${encodeURIComponent(booking.ref)}&email=${encodeURIComponent(booking.customer_email)}&token=${encodeURIComponent(nextGuestMutationToken)}`;
  const customerResult = await sendEmail({
    to: booking.customer_email,
    subject: `Appointment Rescheduled — ${booking.ref}`,
    replyTo: ownerEmail(),
    html: buildStatusEmail({
      customerName: booking.customer_name,
      ref: booking.ref,
      status: 'RESCHEDULED',
      statusColor: '#0369a1',
      statusBg: '#f0f9ff',
      headline: 'Your appointment has been rescheduled.',
      bodyHtml: `<p style="margin:0 0 16px;font-size:15px;color:#52525b;line-height:1.7">Your <strong>${esc(booking.service)}</strong> appointment is now set for <strong>${esc(formatAppointmentDate(date))}</strong> at <strong>${esc(time)}</strong>.</p>
        ${countsAsReschedule
          ? `<p style="margin:0 0 16px;font-size:14px;background:#fffbeb;border:1px solid #fcd34d;border-radius:6px;padding:12px 16px;color:#92400e">Cancelling now carries the reschedule cancellation fee. ${remaining > 0 ? `You can reschedule ${remaining} more time if needed.` : 'This was your final self-service reschedule.'}</p>`
          : `<p style="margin:0 0 16px;font-size:14px;color:#52525b">${acceptedProposal ? 'This is the time your pro proposed. ' : ''}Your cancellation terms are unchanged.</p>`}
        <p style="margin:0"><a href="${esc(nextTrackUrl)}">Open your updated secure tracking link</a></p>`,
    }),
    meta: { bookingId: booking.id, notificationType: 'reschedule_customer', recipientType: 'customer', disableDedupe: true },
  }).catch(err => ({ ok: false, error: err?.message || String(err) }));
  notifications.push({ recipient: 'customer', ...customerResult });

  // If the updated secure link was not accepted by the email provider, keep the
  // customer's current browser/link token valid so an email failure cannot lock
  // them out of cancellation or another allowed reschedule.
  let effectiveGuestMutationToken = nextGuestMutationToken;
  if (!customerResult?.ok) {
    const { data: revertedTokenRows, error: tokenRevertErr } = await sb.from('bookings')
      .update({ guest_mutation_token_hash: booking.guest_mutation_token_hash })
      .eq('id', booking.id)
      .eq('guest_mutation_token_hash', nextGuestMutationTokenHash)
      .select('id');
    if (!tokenRevertErr && revertedTokenRows?.length) effectiveGuestMutationToken = token;
  }

  // The owner made this move, so no email tells them about it.
  const ownerResult = byOwner ? { ok: true, skipped: 'owner_made_this_change' } : await sendEmail({
    to: ownerEmail(),
    subject: `Rescheduled — ${booking.ref}`,
    replyTo: ownerEmail(),
    html: `<p>Customer rescheduled <strong>${esc(booking.ref)}</strong> (${esc(booking.service)}).</p>
      <p><strong>Old:</strong> ${esc(oldDate)} at ${esc(oldTime)}<br/><strong>New:</strong> ${esc(formatAppointmentDate(date))} at ${esc(time)}</p>
      ${reconfirmationRequired ? `<p><strong>Owner action:</strong> ${esc(booking.assembler_name || 'The assigned Easer')} must accept the new schedule before travel. Confirm their response or reassign the job.</p>` : ''}
      ${dispatchOfferCleanupError ? '<p><strong>Dispatch action:</strong> Prior offers are technically invalid because the dispatch round changed, but their records could not be marked cancelled. Review dispatch before sending new offers.</p>' : ''}
      <p><a href="${SITE}/owner/">Open Live Ops</a></p>`,
    meta: { bookingId: booking.id, notificationType: 'reschedule_owner', recipientType: 'owner', disableDedupe: true },
  }).catch(err => ({ ok: false, error: err?.message || String(err) }));
  notifications.push({ recipient: 'owner', ...ownerResult });

  if (reconfirmationRequired) {
    const { data: easer } = await sb.from('profiles').select('email, full_name').eq('id', booking.assembler_id).maybeSingle();
    if (easer?.email) {
      const acceptUrl = `${SITE}/assembler/my-assignments?accept=${booking.id}&token=${encodeURIComponent(assignmentToken)}`;
      const easerResult = await sendEmail({
        to: easer.email,
        subject: `Action required: job date changed — ${booking.ref}`,
        replyTo: ownerEmail(),
        html: `<p>Hi ${esc((easer.full_name || '').split(' ')[0] || 'there')},</p>
          <p>${byOwner ? 'We' : 'The customer'} moved booking <strong>${esc(booking.ref)}</strong> to <strong>${esc(formatAppointmentDate(date))}</strong> at <strong>${esc(time)}</strong>.</p>
          <p>Review and accept the new schedule before starting travel. Any prior offer or acceptance no longer authorizes travel for the old appointment.</p>
          <p><a href="${esc(acceptUrl)}">Review and accept the rescheduled job</a></p>`,
        meta: { bookingId: booking.id, notificationType: 'reschedule_easer_reconfirmation', recipientType: 'easer', recipientUserId: booking.assembler_id, disableDedupe: true },
      }).catch(err => ({ ok: false, error: err?.message || String(err) }));
      notifications.push({ recipient: 'easer', ...easerResult });
      await sendPushToUser(booking.assembler_id, {
        title: 'Schedule changed',
        body: `${byOwner ? 'We' : 'The customer'} moved ${booking.ref} to ${formatAppointmentDate(date)}, ${time}. Review and accept the new time.`,
        jobId: booking.id,
      }, { bookingId: booking.id, notificationType: 'reschedule_easer_reconfirmation', recipientType: 'easer' }).catch(() => {});
    } else {
      notifications.push({ recipient: 'easer', ok: false, error: 'Assigned Easer email is missing' });
    }
  }

  if (acceptedProposal) {
    const { data: easer } = await sb.from('profiles').select('email, full_name').eq('id', booking.assembler_id).maybeSingle();
    if (easer?.email) {
      const easerResult = await sendEmail({
        to: easer.email,
        subject: `New time accepted — ${booking.ref}`,
        replyTo: ownerEmail(),
        html: `<p>Hi ${esc((easer.full_name || '').split(' ')[0] || 'there')},</p>
          <p>The customer accepted your new time for booking <strong>${esc(booking.ref)}</strong>: <strong>${esc(formatAppointmentDate(date))}</strong> at <strong>${esc(normalizedTime)}</strong>. The job stays yours.</p>`,
        meta: { bookingId: booking.id, notificationType: 'easer_time_proposal_accepted', recipientType: 'easer', recipientUserId: booking.assembler_id, disableDedupe: true },
      }).catch(err => ({ ok: false, error: err?.message || String(err) }));
      notifications.push({ recipient: 'easer', ...easerResult });
      await sendPushToUser(booking.assembler_id, {
        title: 'New time accepted',
        body: `The customer accepted ${formatAppointmentDate(date)}, ${normalizedTime} for ${booking.ref}. The job stays yours.`,
        jobId: booking.id,
      }, { bookingId: booking.id, notificationType: 'easer_time_proposal_accepted', recipientType: 'easer' }).catch(() => {});
    }
  }

  const notificationFailures = notifications.filter(deliveryFailed);
  if (notificationFailures.length) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'reschedule_notification_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: `Reschedule saved, but ${notificationFailures.map(item => item.recipient).join(', ')} notification failed`,
      metadata: { failures: notificationFailures },
    });
  }
  const notificationAuditFailures = notifications.filter(item => item.logged === false);
  if (notificationAuditFailures.length) {
    await logActivity(sb, {
      bookingId: booking.id,
      eventType: 'notification_audit_failed',
      actorType: 'system',
      actorName: 'notifications',
      description: 'Reschedule notifications were attempted, but one or more attempt logs could not be saved',
      metadata: { failures: notificationAuditFailures.map(item => ({ recipient: item.recipient, error: item.logError || null })) },
    });
  }

  return res.status(200).json({
    success: true,
    date,
    time,
    reschedulesRemaining: Math.max(0, remaining),
    guestMutationToken: effectiveGuestMutationToken,
  });
}

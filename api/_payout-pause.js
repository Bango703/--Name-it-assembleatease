// An owner pause on one Easer payout (owner, 2026-12-17: "i need to pause payment
// until this is investigated. not refund the customer but pause payment from
// processing to easer").
//
// This module owns the rule. Every payout path asks it:
//   - api/cron/release-payouts.js (the automatic Stripe transfer),
//   - api/booking/payout.js (a payout the owner records),
//   - api/owner/_finance-ledger.js (what the owner and the Easer are shown).
// The database refuses a recorded payout while paused (migration 138) and
// accepts only the grounds listed here (migration 139).
//
// A pause holds the Easer's money only. The customer is not refunded; the sales
// tax and the platform fee are not touched.
//
// The Easer is shown the ground, never the owner's note. Contractor Agreement
// 3.10 (version 2026-10-18): "The Company will show the reason for a hold in the
// Easer dashboard." So a pause names one of the 3.10 grounds, the Easer's
// Payouts screen states it in plain words, and the Easer is emailed when the
// pause is placed and when it is lifted.
import { PAYOUT_HOLD_HOURS, easerPayoutDueCents } from './_source-of-truth.js';
import { writeFinancialAudit } from './_financial-audit.js';
import { logActivity } from './booking/_activity.js';
import { appendOperationCaseEvent } from './_operation-cases.js';

export const PAYOUT_PAUSE_REASON_MIN = 10;
export const PAYOUT_PAUSE_REASON_MAX = 1000;
export const PAYOUT_PAUSE_FIELDS = 'payout_paused_at, payout_pause_reason, payout_paused_by, payout_pause_category';

// The job's Contact Support thread takes text; photos go by replying to the
// hold email (api/_payout-pause-notice.js), which is addressed back to us.
const EASER_NEXT_STEP = 'Use Contact Support on the job to tell us what happened.';

// The name a pause or resume signs on the booking's cases (noteLinkedCases).
export const PAYOUTS_ACTOR = 'Payouts';
const ACTIVE_CASE_STATUSES = new Set(['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer']);

// The grounds Contractor Agreement 3.10 allows a payout to be held for, in the
// owner's words (label) and the Easer's words (easerReason). Migration 139's
// CHECK constraint lists the same keys.
export const PAYOUT_PAUSE_CATEGORIES = Object.freeze([
  Object.freeze({
    key: 'work_problem',
    label: 'The customer reported a problem with the work',
    easerReason: 'The customer reported a problem with the work on this job.',
    holdUntil: 'while we review it',
  }),
  Object.freeze({
    key: 'damage_reported',
    label: 'The customer reported damage',
    easerReason: 'The customer reported damage from this job.',
    holdUntil: 'while we review it',
  }),
  Object.freeze({
    key: 'refund_requested',
    label: 'The customer asked for a refund',
    easerReason: 'The customer asked for a refund on this job.',
    holdUntil: 'while we review it',
  }),
  Object.freeze({
    key: 'card_dispute',
    label: 'The customer disputed the card payment',
    easerReason: 'The customer disputed the card payment for this job.',
    holdUntil: 'until the dispute is closed',
  }),
]);

// How a pause ended. Resuming pays the Easer in full on the normal schedule, so
// only outcomes that end in full pay are offered; the finding is recorded with
// the resume (activity log and financial audit) so a later decision rests on it.
export const PAYOUT_PAUSE_OUTCOMES = Object.freeze([
  Object.freeze({ key: 'not_easer_fault', label: "The problem was not caused by the Easer's work" }),
  Object.freeze({ key: 'corrected_by_easer', label: 'The Easer corrected the work' }),
  Object.freeze({ key: 'resolved_with_customer', label: 'Resolved with the customer another way' }),
  Object.freeze({ key: 'paused_by_mistake', label: 'Paused by mistake' }),
]);

const SENT = new Set(['paid', 'transferred']);
const money = (cents) => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;
// A balance can be below zero (after a refund); an amount owed cannot.
const signedMoney = (cents) => (Number(cents) < 0 ? `-${money(-Number(cents))}` : money(cents));

export function payoutPauseCategory(key) {
  return PAYOUT_PAUSE_CATEGORIES.find(c => c.key === key) || null;
}

function payoutPauseOutcome(key) {
  return PAYOUT_PAUSE_OUTCOMES.find(o => o.key === key) || null;
}

/** What the Easer's Payouts screen says about a paused payout. */
export function easerPauseMessage(categoryKey) {
  const category = payoutPauseCategory(categoryKey) || PAYOUT_PAUSE_CATEGORIES[0];
  return `${category.easerReason} Your payout is on hold ${category.holdUntil}. ${EASER_NEXT_STEP}`;
}

export function isPayoutPaused(booking) {
  return Boolean(booking?.payout_paused_at);
}

function payoutStatusOf(booking) {
  return String((booking?.status === 'cancelled'
    ? (booking.cancellation_easer_payout_status || booking.payout_status)
    : booking?.payout_status) || '').toLowerCase();
}

/** Why a pause cannot be placed right now, or null. */
export function pauseRefusal(booking) {
  if (!booking) return { status: 404, code: 'BOOKING_NOT_FOUND', error: 'Booking not found.' };
  if (isPayoutPaused(booking)) return { status: 409, code: 'ALREADY_PAUSED', error: 'This payout is already paused.' };
  if (!booking.assembler_id) return { status: 409, code: 'NO_EASER', error: 'No Easer is assigned, so there is no payout to pause.' };
  if (SENT.has(payoutStatusOf(booking)) || booking.stripe_transfer_id || booking.paid_out_at) {
    return { status: 409, code: 'PAYOUT_ALREADY_SENT', error: 'This payout has already been sent, so it cannot be paused. Record a refund from the booking if the customer is owed one.' };
  }
  if (booking.financial_operation_key) {
    return { status: 409, code: 'PAYOUT_IN_PROGRESS', error: 'A payment action is running on this booking right now. Reload in a minute and pause again if the payout has not been sent.' };
  }
  return null;
}

/** The block a payout path returns while the payout is paused, or null. */
export function payoutPauseBlock(booking) {
  if (!isPayoutPaused(booking)) return null;
  return {
    code: 'OWNER_PAYOUT_PAUSED',
    error: 'You paused this Easer payout. Resume it from the booking before paying the Easer.',
  };
}

/** The owner's ledger line for a paused payout. */
export function payoutPauseHoldReason(booking) {
  const category = payoutPauseCategory(booking?.payout_pause_category);
  const reason = String(booking?.payout_pause_reason || '').trim();
  const ground = category ? `${category.label}. ` : '';
  return `You paused this payout. ${ground}${reason}`.trim();
}

/**
 * When a resumed payout would leave, in the owner's words.
 * funding is previewReleaseFunding's answer (api/_easer-pay-in-stripe.js),
 * read by the route after the resume: { state, availableCents, aheadCents,
 * dueCents, floorActive, topup, topupNext }. aheadCents: what older waiting
 * payouts take from the balance first (release order). floorActive: Stripe is keeping Easer pay
 * back from bank deposits now. topup: 'auto' (moved from the bank without
 * asking), 'retry_later' (Stripe refused the last bank transfer; topupNext is
 * the server's sentence: the step, if known, and when we ask again),
 * 'try_again' (the last bank transfer moved no money and only Try again now
 * asks again), 'covered' (Stripe already has, or is receiving, enough),
 * 'in_flight' (a request is already in flight), 'held' (another hold keeps
 * it), 'not_ready' (the Easer's Stripe account is not ready), 'unchecked'
 * (something could not be read, so no time is promised), 'needs_ok' (waits
 * for the owner in Live Ops; topupNext, when set, says when the Easer is
 * paid), 'none' (no bank transfer is needed) or 'off'. For try_again,
 * covered, in_flight, held, not_ready and unchecked, topupNext is the whole
 * server sentence.
 * It only matters once the hold window is over.
 */
export function resumeTiming(booking, { now = Date.now(), otherHolds = [], funding = null } = {}) {
  if (otherHolds.length) return `It stays on hold: ${otherHolds.join(' ')}`;
  if (booking.payout_mode_snapshot !== 'stripe_connect') {
    return 'Record the payout from this booking when you pay the Easer.';
  }
  const eventAt = new Date(booking.status === 'cancelled' ? booking.cancelled_at : booking.completed_at).getTime();
  if (!Number.isFinite(eventAt)) return 'It is sent automatically after the job is complete.';
  const releaseAt = eventAt + PAYOUT_HOLD_HOURS * 3600000;
  if (releaseAt <= now) return releaseNowTiming(funding);
  const when = new Date(releaseAt).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `It is sent to the Easer automatically after ${when} Central.`;
}

const SENT_NEXT_HOUR = 'It is sent to the Easer at the start of the next hour.';

// Past the hold window: whether Stripe has the money decides the sentence.
function releaseNowTiming(funding) {
  if (!funding || ['pending_charge', 'covered'].includes(funding.state)) return SENT_NEXT_HOUR;
  if (funding.state === 'short') {
    // Older waiting payouts are paid from the balance first (aheadCents).
    const ahead = Number(funding.aheadCents) || 0;
    const has = ahead > 0
      ? `Stripe has ${money(Math.max(0, Number(funding.availableCents) - ahead))} of the ${money(funding.dueCents)} after older waiting payouts.`
      : `Stripe has ${signedMoney(funding.availableCents)} of the ${money(funding.dueCents)}.`;
    // A top-up is only made while the floor keeps it in Stripe.
    if (funding.floorActive && funding.topup === 'auto') return `${has} We move the rest from your bank automatically, and the Easer is paid when it arrives.`;
    if (funding.floorActive && funding.topup === 'retry_later') return `${has} Stripe refused the last bank transfer.${funding.topupNext ? ` ${funding.topupNext}` : ''}`;
    if (funding.floorActive && ['try_again', 'covered', 'unchecked', 'in_flight', 'held', 'not_ready', 'bank'].includes(funding.topup) && funding.topupNext) return `${has} ${funding.topupNext}`;
    if (funding.floorActive && funding.topup === 'needs_ok') return `${has} Moving the rest from your bank needs your OK in Live Ops.${funding.topupNext ? ` ${funding.topupNext}` : ''}`;
    if (funding.floorActive && funding.topup === 'none') return has;
    if (funding.floorActive) return `${has} Your Stripe deposits to the bank wait until it is covered, then the Easer is paid automatically.`;
    return `${has} It cannot be sent until Stripe has the full amount. Live Ops shows it.`;
  }
  return 'Its sending time could not be checked. Live Ops shows it within the hour.';
}

function noticeSentence(notice, name) {
  if (!notice) return '';
  if (notice.emailed) return ` ${name} was emailed.`;
  return ` ${name} could not be emailed${notice.reason ? ` (${notice.reason})` : ''}. Message them from the booking.`;
}

/**
 * Pause or resume. The write is conditional on the row still being in the state
 * that was checked, so a transfer that starts at the same moment wins cleanly
 * and the owner is told.
 *
 * notifyEaser(booking, details) tells the Easer. It is passed in by the route so
 * this module, which every payout path imports, does not load the email and
 * push senders. A notice that fails never undoes the pause or the resume.
 */
export async function setPayoutPause(sb, {
  bookingId, pause, category = '', reason = '', outcome = '', note = '',
  actor = 'owner', otherHoldsFor = null, notifyEaser = null, fundingFor = null,
}) {
  const { data: booking, error } = await sb.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  if (error) return { ok: false, status: 500, error: 'The booking could not be read. Nothing was changed.' };
  if (!booking) return { ok: false, status: 404, error: 'Booking not found.' };
  const dueCents = easerPayoutDueCents(booking);
  const now = new Date().toISOString();
  const name = booking.assembler_name || 'The Easer';
  // Before the job is done the amount is not set yet: a case note never says
  // "$0.00 is held" (it reads "Phil H.'s pay is held").
  const caseAmount = (strip) => (dueCents > 0 ? `${money(dueCents)} to ${strip ? name.replace(/\.$/, '') : name}` : `${name}'s pay`);

  if (pause) {
    const ground = payoutPauseCategory(String(category || '').trim());
    if (!ground) return { ok: false, status: 400, code: 'CATEGORY_REQUIRED', error: 'Choose what the customer reported.' };
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < PAYOUT_PAUSE_REASON_MIN || cleanReason.length > PAYOUT_PAUSE_REASON_MAX) {
      return { ok: false, status: 400, code: 'REASON_REQUIRED', error: `Write what happened, ${PAYOUT_PAUSE_REASON_MIN} to ${PAYOUT_PAUSE_REASON_MAX} characters.` };
    }
    const refusal = pauseRefusal(booking);
    if (refusal) return { ok: false, ...refusal };
    const { data: rows, error: writeError } = await sb.from('bookings')
      .update({ payout_paused_at: now, payout_pause_reason: cleanReason, payout_paused_by: actor, payout_pause_category: ground.key })
      .eq('id', booking.id)
      .is('payout_paused_at', null)
      .is('stripe_transfer_id', null)
      .is('paid_out_at', null)
      .is('financial_operation_key', null)
      .or('payout_status.is.null,payout_status.not.in.(paid,transferred)')
      .select('id');
    if (writeError) return { ok: false, status: 500, error: 'The pause could not be saved. Nothing was changed.' };
    if (!rows?.length) {
      const { data: fresh } = await sb.from('bookings').select('*').eq('id', booking.id).maybeSingle();
      const why = pauseRefusal(fresh);
      return { ok: false, ...(why || { status: 409, code: 'STATE_CHANGED', error: 'The payout changed while you were pausing it. Reload the booking.' }) };
    }
    const notice = await tellEaser(notifyEaser, booking, { paused: true, category: ground, dueCents });
    await recordPauseEvent(sb, booking, { paused: true, category: ground.key, text: cleanReason, actor, dueCents, at: now, notice });
    await noteLinkedCases(sb, booking, `Payout paused: ${caseAmount(false)} is held. ${ground.label}. ${cleanReason}`, { action: 'payout_paused', category: ground.key, payoutCents: dueCents });
    return {
      ok: true,
      paused: true,
      easerNotified: notice?.emailed === true,
      message: `Payout paused. ${name} is not paid the ${money(dueCents)} until you resume it. Their Payouts screen says: "${ground.easerReason}"${noticeSentence(notice, name)} The customer's payment is unchanged.`,
    };
  }

  if (!isPayoutPaused(booking)) return { ok: false, status: 409, code: 'NOT_PAUSED', error: 'This payout is not paused.' };
  const result = payoutPauseOutcome(String(outcome || '').trim());
  if (!result) return { ok: false, status: 400, code: 'OUTCOME_REQUIRED', error: 'Choose how this was resolved.' };
  const cleanNote = String(note || '').trim().slice(0, PAYOUT_PAUSE_REASON_MAX);
  const { data: rows, error: writeError } = await sb.from('bookings')
    .update({ payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null, payout_pause_category: null })
    .eq('id', booking.id)
    .eq('payout_paused_at', booking.payout_paused_at)
    .select('*');
  if (writeError) return { ok: false, status: 500, error: 'The payout could not be resumed. It is still paused.' };
  if (!rows?.length) return { ok: false, status: 409, code: 'STATE_CHANGED', error: 'The pause changed while you were resuming it. Reload the booking.' };
  const otherHolds = typeof otherHoldsFor === 'function' ? await otherHoldsFor(rows[0]) : [];
  // Read only. Whether Stripe has the money now; a failed read says so.
  let funding = null;
  if (!otherHolds.length && typeof fundingFor === 'function') {
    try {
      funding = await fundingFor(rows[0]);
    } catch (err) {
      console.error('[payout-pause] funding preview failed:', err?.message || err);
      funding = { state: 'unknown' };
    }
  }
  const timing = resumeTiming(rows[0], { otherHolds, funding });
  const notice = await tellEaser(notifyEaser, booking, { paused: false, dueCents, stillHeld: otherHolds.length > 0 });
  await recordPauseEvent(sb, booking, {
    paused: false,
    category: booking.payout_pause_category || null,
    outcome: result.key,
    text: cleanNote,
    pausedReason: booking.payout_pause_reason || null,
    actor,
    dueCents,
    at: now,
    notice,
    otherHolds,
  });
  await noteLinkedCases(sb, booking, `Payout resumed: ${caseAmount(true)}. ${result.label}.${cleanNote ? ` ${cleanNote}` : ''} ${timing}`, { action: 'payout_resumed', outcome: result.key, payoutCents: dueCents, otherHolds });
  return {
    ok: true,
    paused: false,
    easerNotified: notice?.emailed === true,
    message: `Payout resumed. ${timing}${noticeSentence(notice, name)}`,
  };
}

/**
 * The owner's pause or resume, written onto every open case linked to the
 * booking, so the case says what was decided (owner, 2026-12-21: a case stayed
 * open after the hold on its Easer's pay was lifted). Best effort: a failure
 * here never undoes or fails the pause or the resume.
 */
export async function noteLinkedCases(sb, booking, note, metadata = {}) {
  try {
    const { data, error } = await sb.from('operations_cases').select('id, case_ref, status').eq('booking_id', booking.id);
    if (error) throw error;
    const cases = (data || []).filter((c) => ACTIVE_CASE_STATUSES.has(c.status));
    let noted = 0;
    for (const c of cases) {
      try {
        await appendOperationCaseEvent(sb, {
          caseId: c.id,
          eventType: 'internal_note',
          actorType: 'system',
          actorName: PAYOUTS_ACTOR,
          note: String(note || '').replace(/\s+/g, ' ').trim(),
          metadata: { ...metadata, bookingRef: booking.ref || null },
        });
        noted += 1;
      } catch (err) {
        console.error('[payout-pause] case note failed:', c.case_ref, err?.message || err);
      }
    }
    return noted;
  } catch (err) {
    console.error('[payout-pause] linked cases could not be read:', err?.message || err);
    return 0;
  }
}

async function tellEaser(notifyEaser, booking, details) {
  if (typeof notifyEaser !== 'function') return null;
  try {
    return await notifyEaser(booking, details);
  } catch (err) {
    console.error('[payout-pause] Easer notice failed:', err?.message || err);
    return { emailed: false, reason: 'the email did not send' };
  }
}

async function recordPauseEvent(sb, booking, { paused, category, outcome = null, text, pausedReason = null, actor, dueCents, at, notice, otherHolds = null }) {
  const who = booking.assembler_name || 'the Easer';
  const ground = payoutPauseCategory(category);
  const ended = payoutPauseOutcome(outcome);
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: paused ? 'payout_paused' : 'payout_resumed',
    actorType: 'owner',
    actorName: 'Owner',
    description: paused
      ? `Easer payout paused: ${money(dueCents)} to ${who} is held. ${ground ? `${ground.label}. ` : ''}${text}`
      : `Easer payout resumed: ${money(dueCents)} to ${who}. ${ended ? `${ended.label}.` : ''}${text ? ` ${text}` : ''}`,
    metadata: {
      payoutCents: dueCents,
      assemblerId: booking.assembler_id,
      category: category || null,
      outcome,
      reason: text || null,
      pausedReason,
      easerEmailed: notice ? notice.emailed === true : null,
      actor,
      // What still holds the pay after a resume (read by hold_released in
      // api/_ai-assist.js: a resume that left a hold decides nothing).
      ...(paused ? {} : { otherHolds: Array.isArray(otherHolds) ? otherHolds : [] }),
    },
  });
  await writeFinancialAudit(sb, {
    eventType: paused ? 'payout_paused' : 'payout_resumed',
    eventSource: 'owner_payout_pause',
    bookingId: booking.id,
    paymentIntentId: booking.stripe_payment_intent_id || null,
    idempotencyKey: `payout-${paused ? 'pause' : 'resume'}-${booking.id}-${at}`,
    status: 'processed',
    metadata: { ref: booking.ref, amount: dueCents, category: category || null, outcome, reason: text || null, actor },
  });
}

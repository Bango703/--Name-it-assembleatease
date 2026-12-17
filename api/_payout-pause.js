// An owner pause on one Easer payout (owner, 2026-12-17: "i need to pause payment
// until this is investigated. not refund the customer but pause payment from
// processing to easer").
//
// This module owns the rule. Every payout path asks it:
//   - api/cron/release-payouts.js (the automatic Stripe transfer),
//   - api/booking/payout.js (a payout the owner records),
//   - api/owner/_finance-ledger.js (what the owner and the Easer are shown).
// The database refuses a recorded payout while paused (migration 138).
//
// A pause holds the Easer's money only. The customer is not refunded; the sales
// tax and the platform fee are not touched.
import { PAYOUT_HOLD_HOURS, easerPayoutDueCents } from './_source-of-truth.js';
import { writeFinancialAudit } from './_financial-audit.js';
import { logActivity } from './booking/_activity.js';

export const PAYOUT_PAUSE_REASON_MIN = 10;
export const PAYOUT_PAUSE_REASON_MAX = 1000;
export const PAYOUT_PAUSE_FIELDS = 'payout_paused_at, payout_pause_reason, payout_paused_by';

const SENT = new Set(['paid', 'transferred']);
const money = (cents) => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;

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
    return { status: 409, code: 'PAYOUT_ALREADY_SENT', error: 'This payout has already been sent, so it cannot be paused. Ask the Easer about a return visit, or record a refund from the booking.' };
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
  const reason = String(booking?.payout_pause_reason || '').trim();
  return reason ? `You paused this payout: ${reason}` : 'You paused this payout.';
}

/** When a resumed payout would leave, in the owner's words. */
export function resumeTiming(booking, { now = Date.now(), otherHolds = [] } = {}) {
  if (otherHolds.length) return `It stays on hold: ${otherHolds.join(' ')}`;
  if (booking.payout_mode_snapshot !== 'stripe_connect') {
    return 'Record the payout from this booking when you pay the Easer.';
  }
  const eventAt = new Date(booking.status === 'cancelled' ? booking.cancelled_at : booking.completed_at).getTime();
  if (!Number.isFinite(eventAt)) return 'It is sent automatically after the job is complete.';
  const releaseAt = eventAt + PAYOUT_HOLD_HOURS * 3600000;
  if (releaseAt <= now) return 'It is sent to the Easer at the start of the next hour.';
  const when = new Date(releaseAt).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `It is sent to the Easer automatically after ${when} Central.`;
}

/**
 * Pause or resume. The write is conditional on the row still being in the state
 * that was checked, so a transfer that starts at the same moment wins cleanly
 * and the owner is told.
 */
export async function setPayoutPause(sb, { bookingId, pause, reason = '', note = '', actor = 'owner', otherHoldsFor = null }) {
  const { data: booking, error } = await sb.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  if (error) return { ok: false, status: 500, error: 'The booking could not be read. Nothing was changed.' };
  if (!booking) return { ok: false, status: 404, error: 'Booking not found.' };
  const dueCents = easerPayoutDueCents(booking);
  const now = new Date().toISOString();

  if (pause) {
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < PAYOUT_PAUSE_REASON_MIN || cleanReason.length > PAYOUT_PAUSE_REASON_MAX) {
      return { ok: false, status: 400, code: 'REASON_REQUIRED', error: `Write what happened, ${PAYOUT_PAUSE_REASON_MIN} to ${PAYOUT_PAUSE_REASON_MAX} characters.` };
    }
    const refusal = pauseRefusal(booking);
    if (refusal) return { ok: false, ...refusal };
    const { data: rows, error: writeError } = await sb.from('bookings')
      .update({ payout_paused_at: now, payout_pause_reason: cleanReason, payout_paused_by: actor })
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
    await recordPauseEvent(sb, booking, { paused: true, text: cleanReason, actor, dueCents, at: now });
    return {
      ok: true,
      paused: true,
      message: `Payout paused. ${booking.assembler_name || 'The Easer'} is not paid the ${money(dueCents)} until you resume it. The customer's payment is unchanged.`,
    };
  }

  if (!isPayoutPaused(booking)) return { ok: false, status: 409, code: 'NOT_PAUSED', error: 'This payout is not paused.' };
  const cleanNote = String(note || '').trim().slice(0, PAYOUT_PAUSE_REASON_MAX);
  const { data: rows, error: writeError } = await sb.from('bookings')
    .update({ payout_paused_at: null, payout_pause_reason: null, payout_paused_by: null })
    .eq('id', booking.id)
    .eq('payout_paused_at', booking.payout_paused_at)
    .select('*');
  if (writeError) return { ok: false, status: 500, error: 'The payout could not be resumed. It is still paused.' };
  if (!rows?.length) return { ok: false, status: 409, code: 'STATE_CHANGED', error: 'The pause changed while you were resuming it. Reload the booking.' };
  await recordPauseEvent(sb, booking, { paused: false, text: cleanNote, actor, dueCents, at: now });
  const otherHolds = typeof otherHoldsFor === 'function' ? await otherHoldsFor(rows[0]) : [];
  return {
    ok: true,
    paused: false,
    message: `Payout resumed. ${resumeTiming(rows[0], { otherHolds })}`,
  };
}

async function recordPauseEvent(sb, booking, { paused, text, actor, dueCents, at }) {
  const who = booking.assembler_name || 'the Easer';
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: paused ? 'payout_paused' : 'payout_resumed',
    actorType: 'owner',
    actorName: 'Owner',
    description: paused
      ? `Easer payout paused: ${money(dueCents)} to ${who} is held. ${text}`
      : `Easer payout resumed: ${money(dueCents)} to ${who}.${text ? ` ${text}` : ''}`,
    metadata: { payoutCents: dueCents, assemblerId: booking.assembler_id, reason: text || null, actor },
  });
  await writeFinancialAudit(sb, {
    eventType: paused ? 'payout_paused' : 'payout_resumed',
    eventSource: 'owner_payout_pause',
    bookingId: booking.id,
    paymentIntentId: booking.stripe_payment_intent_id || null,
    idempotencyKey: `payout-${paused ? 'pause' : 'resume'}-${booking.id}-${at}`,
    status: 'processed',
    metadata: { ref: booking.ref, amount: dueCents, reason: text || null, actor },
  });
}

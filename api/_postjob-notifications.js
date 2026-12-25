import { normalizeEmail } from './_broadcast.js';

// Reuse the existing customer marketing preference source. A missing/unreadable
// preference list is not permission to send another non-essential message.
export async function loadPostjobSuppressions(sb) {
  const { data, error } = await sb.from('email_suppressions').select('email');
  if (error) throw error;
  return new Set((data || []).map(row => normalizeEmail(row.email)));
}

// A customer who reported a problem is not asked for a review or a rebooking
// while it is open: an owner payout pause, an open card dispute, or an open
// damage review each mean exactly that, with or without an operations case.
// Callers must select payout_paused_at, stripe_dispute_hold and
// damage_review_status (POSTJOB_GATE_FIELDS).
export const POSTJOB_GATE_FIELDS = 'payout_paused_at, stripe_dispute_hold, damage_review_status';

export function canSendPostjobMessage(booking, { openCases, suppressed }) {
  return postjobBlockReason(booking, { openCases, suppressed }) === null;
}

/**
 * The first gate that stops a post-job message, or null when none does. The
 * same checks as canSendPostjobMessage, named, so the owner's Review status
 * screen (api/_review-asks.js reviewStatusByJob) can say which one applies.
 */
export function postjobBlockReason(booking, { openCases, suppressed }) {
  if (booking.status !== 'completed') return 'not_completed';
  if (booking.is_test_booking === true) return 'test_booking';
  const hold = jobHoldReason(booking);
  if (hold) return hold;
  if (!normalizeEmail(booking.customer_email)) return 'no_email';
  if (openCases.has(booking.id)) return 'open_case';
  if (suppressed.has(normalizeEmail(booking.customer_email))) return 'unsubscribed';
  return null;
}

/** The holds on a job that stop every non-essential message to its customer. */
export const JOB_HOLD_REASONS = Object.freeze(['return_visit', 'payout_paused', 'card_dispute', 'damage_review']);

/**
 * The hold on one booking, or null: a return visit owed, an owner payout
 * pause, an open card dispute or an open damage review. The one place these
 * four are read; postjobBlockReason and the engagement emails both ask it.
 */
export function jobHoldReason(booking) {
  if (!booking) return null;
  if (booking.return_visit_required === true) return 'return_visit';
  if (booking.payout_paused_at) return 'payout_paused';
  if (booking.stripe_dispute_hold === true) return 'card_dispute';
  if (booking.damage_review_status === 'review_required') return 'damage_review';
  return null;
}

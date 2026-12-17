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
  return booking.status === 'completed'
    && booking.is_test_booking !== true
    && booking.return_visit_required !== true
    && !booking.payout_paused_at
    && booking.stripe_dispute_hold !== true
    && booking.damage_review_status !== 'review_required'
    && Boolean(normalizeEmail(booking.customer_email))
    && !openCases.has(booking.id)
    && !suppressed.has(normalizeEmail(booking.customer_email));
}

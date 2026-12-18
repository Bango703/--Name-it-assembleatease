import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail } from '../_email.js';
import { issueReviewToken } from '../_review-token.js';
import { buildReviewEmail, completionPhotoUrl, bookingsWithOpenCase } from '../_review-email.js';
import { minSendIntervalMs, remainingDailyBudget } from '../_send-governor.js';
import { broadcastFooter, unsubscribeUrl } from '../_broadcast.js';
import { POSTJOB_GATE_FIELDS, canSendPostjobMessage, loadPostjobSuppressions } from '../_postjob-notifications.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Up-to-2 spaced review requests. The customer gets a first ask, then one final
// gentle follow-ups — but ONLY while no review has been logged AND no dispute/case
// is open. As soon as a row exists in `reviews` for the booking, the sequence
// stops. Requests are spaced, never back-to-back. The owner can always override
// and send manually (api/review-request.js), even during a dispute.
const FIRST_DELAY_DAYS = 2;      // request #1: 2 days after completion
const FOLLOWUP_GAPS    = [5];    // #2: at least 5 days after #1 (normally day 7)
const MAX_REQUESTS     = 2;
const MAX_AGE_DAYS     = 30;     // stop chasing a booking older than this

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const sb = getSupabase();
  const now = Date.now();

  // Shared fuse: if the platform has already spent its 24h email allowance,
  // something is sending far more than it should. Stop rather than add to it —
  // these requests are re-eligible on the next run.
  try {
    const budget = await remainingDailyBudget(sb);
    if (budget.remaining <= 0) {
      return res.status(200).json({
        ok: true, skipped: true, reason: 'daily_email_ceiling',
        ceiling: budget.ceiling, used: budget.used,
      });
    }
  } catch (fuseErr) {
    console.error('[review-request] send fuse unreadable:', fuseErr.message || fuseErr);
    return res.status(503).json({ error: 'Send budget could not be verified; no review requests were sent.' });
  }

  // Candidates: completed within the age window, not yet at the request cap.
  const COLS_BASE = 'id, ref, service, customer_name, customer_email, completed_at, review_requested_at, assembler_id, assembler_name, job_started_at, evidence_requested_at, source, payment_status, status, return_visit_required, is_test_booking, ' + POSTJOB_GATE_FIELDS;
  const cutoff = new Date(now - MAX_AGE_DAYS * 86400000).toISOString();

  // Deploy-order-safe: review_request_count (migration 064) may not be applied yet.
  // Try with it; if the column is missing, fall back to single-send behavior so the
  // cron never errors — the 2-send cadence activates automatically once 064 is run.
  let hasCount = true;
  let { data: bookings, error } = await sb
    .from('bookings')
    .select(COLS_BASE + ', review_request_count')
    .eq('status', 'completed')
    .gte('completed_at', cutoff)
    .or(`review_request_count.is.null,review_request_count.lt.${MAX_REQUESTS}`)
    .limit(100);
  if (error && (error.code === '42703' || /review_request_count/.test(error.message || ''))) {
    hasCount = false;
    ({ data: bookings, error } = await sb
      .from('bookings')
      .select(COLS_BASE)
      .eq('status', 'completed')
      .gte('completed_at', cutoff)
      .limit(100));
  }

  if (error) {
    console.error('Review request cron error:', error);
    return res.status(500).json({ error: 'Query failed' });
  }
  if (!bookings || !bookings.length) {
    return res.status(200).json({ sent: 0, message: 'No bookings need review requests' });
  }

  const ids = bookings.map((b) => b.id);

  // One batched lookup: which of these bookings already have a review? Those stop.
  const { data: reviewRows, error: revErr } = await sb
    .from('reviews')
    .select('booking_id')
    .in('booking_id', ids);
  if (revErr) {
    console.error('Review lookup error:', revErr);
    return res.status(500).json({ error: 'Review lookup failed' });
  }
  const reviewed = new Set((reviewRows || []).map((r) => r.booking_id));

  // Which bookings have an OPEN dispute/damage/case? Never auto-ask for a public
  // review mid-dispute. null = the lookup failed → skip this whole run (fail safe).
  const openCase = await bookingsWithOpenCase(sb, ids);
  if (openCase === null) {
    return res.status(200).json({ sent: 0, skipped: 'open_case_lookup_failed' });
  }
  let suppressed;
  try {
    suppressed = await loadPostjobSuppressions(sb);
  } catch (error) {
    console.error('Review preferences lookup failed:', error.message);
    return res.status(503).json({ error: 'Email preferences could not be verified; no requests were sent.' });
  }

  let sent = 0;
  const breakdown = { 1: 0, 2: 0 };

  for (const b of bookings) {
    try {
      if (reviewed.has(b.id)) continue;               // customer already reviewed → stop
      if (!canSendPostjobMessage(b, { openCases: openCase, suppressed })) continue;

      // How many have we already sent? Without the counter column (064 not applied),
      // degrade to single-send: send once, then stop.
      const count = hasCount
        ? Number(b.review_request_count ?? (b.review_requested_at ? 1 : 0))
        : (b.review_requested_at ? MAX_REQUESTS : 0);
      if (count >= MAX_REQUESTS) continue;

      const lastSent = b.review_requested_at ? new Date(b.review_requested_at).getTime() : null;
      let due;
      if (count === 0) {
        due = new Date(b.completed_at).getTime() <= now - FIRST_DELAY_DAYS * 86400000;
      } else {
        const gapDays = FOLLOWUP_GAPS[count - 1];
        due = lastSent != null && lastSent <= now - gapDays * 86400000;
      }
      if (!due) continue;

      const step = count + 1;                        // 1 or 2
      const reviewToken = issueReviewToken({ bookingId: b.id, ref: b.ref, email: b.customer_email });
      const url = `https://www.assembleatease.com/review?ref=${encodeURIComponent(b.ref)}&email=${encodeURIComponent(b.customer_email)}&token=${encodeURIComponent(reviewToken)}`;
      const photoUrl = await completionPhotoUrl(sb, b);
      const proFirst = (b.assembler_name || '').split(' ')[0] || '';
      const { subject, html, preheader } = buildReviewEmail(step, b, url, { photoUrl, proFirst });

      // Hold the provider's pace. This loop can reach 100 bookings; unpaced that
      // is far past Resend's 2/second default, and the overflow returns 429 —
      // recorded as a failure and never retried, so the customer is never asked.
      if (sent > 0) await sleep(minSendIntervalMs());
      const emailResult = await sendEmail({
        to: b.customer_email,
        subject,
        // A fragment: sendEmail frames it like every other email. The unsubscribe
        // block goes inside the card, so the footer does not offer a second opt-out.
        html: `${html}${broadcastFooter(b.customer_email)}`,
        replyTo: ownerEmail(),
        meta: {
          bookingId: b.id,
          notificationType: `review_request_${step}`,
          preheader,
          recipientType: 'customer',
          notificationKey: `review:${b.id}:${step}`,
          routine: true,
          priority: 'bulk',
          listUnsubscribe: unsubscribeUrl(b.customer_email),
        },
      });
      if (emailResult?.deferred) continue;
      if (!emailResult?.ok) throw new Error(emailResult?.error || 'Review email delivery failed');

      const upd = hasCount
        ? { review_requested_at: new Date().toISOString(), review_request_count: step }
        : { review_requested_at: new Date().toISOString() };
      const { error: updErr } = await sb.from('bookings').update(upd).eq('id', b.id);
      if (updErr) throw updErr;

      sent++;
      breakdown[step]++;
    } catch (err) {
      console.error('Review email error for ' + b.ref + ':', err);
    }
  }

  return res.status(200).json({ sent, breakdown, candidates: bookings.length });
}

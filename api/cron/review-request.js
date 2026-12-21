import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail } from '../_email.js';
import { issueReviewToken } from '../_review-token.js';
import { buildReviewEmail, completionPhotoUrl } from '../_review-email.js';
import { minSendIntervalMs, remainingDailyBudget } from '../_send-governor.js';
import { broadcastFooter, unsubscribeUrl } from '../_broadcast.js';
import { planReviewAsks, REVIEW_HELD_EVENT } from '../_review-asks.js';
import { healReviewRewards } from '../_review-reward-email.js';
import { logActivity } from '../booking/_activity.js';
import { runLoggedCron } from './_cron-logger.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Up to 2 spaced review requests, decided by api/_review-asks.js (the same rule
// the owner's "Review requests due" tile reads). A case about the job holds the
// ask until it closes, and the booking timeline says so once. The owner can
// still send by hand (api/review-request.js), within the same 3-ask total.
// The run is recorded in cron_log, so cron health sees a failed or skipped day.

export default async function handler(req, res) {
  return runLoggedCron('review-request', req, res, sendReviewRequests);
}

async function sendReviewRequests(req, res) {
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

  // A review whose thank-you code or email did not go out gets it now.
  let rewards = null;
  try {
    rewards = await healReviewRewards(sb, { now, sendEmail });
  } catch (healError) {
    console.error('[review-request] reward heal failed:', healError?.message || healError);
    rewards = { error: healError?.message || 'reward heal failed' };
  }

  let plan;
  try {
    plan = await planReviewAsks(sb, { now });
  } catch (planError) {
    console.error('[review-request] plan failed:', planError?.code, planError?.message || planError);
    // Fail safe toward the customer: an unreadable case or preference list
    // never becomes permission to ask.
    if (planError?.code === 'open_case_lookup_failed') {
      return res.status(200).json({ sent: 0, skipped: 'open_case_lookup_failed', rewards });
    }
    if (planError?.code === 'preferences_failed') {
      return res.status(503).json({ error: 'Email preferences could not be verified; no requests were sent.' });
    }
    return res.status(500).json({ error: planError?.code === 'review_lookup_failed' ? 'Review lookup failed' : 'Query failed' });
  }

  // Held by an open case: say so on the booking timeline, once per booking.
  let heldLogged = 0;
  if (plan.held.length) {
    const heldIds = plan.held.map(item => item.booking.id);
    const { data: priorHolds, error: priorError } = await sb.from('activity_logs')
      .select('booking_id')
      .eq('event_type', REVIEW_HELD_EVENT)
      .in('booking_id', heldIds);
    if (!priorError) {
      const already = new Set((priorHolds || []).map(row => row.booking_id));
      for (const item of plan.held) {
        if (already.has(item.booking.id)) continue;
        await logActivity(sb, {
          bookingId: item.booking.id,
          eventType: REVIEW_HELD_EVENT,
          actorType: 'system',
          actorName: 'Review requests',
          description: `Review request held: open case${item.openCase?.caseRef ? ` ${item.openCase.caseRef}` : ''}. It goes out after the case closes.`,
          metadata: { caseRef: item.openCase?.caseRef || null, caseType: item.openCase?.caseType || null, ask: item.step },
        });
        heldLogged++;
      }
    }
  }

  if (!plan.candidates.length) {
    return res.status(200).json({ sent: 0, message: 'No bookings need review requests', rewards });
  }

  let sent = 0;
  const breakdown = { 1: 0, 2: 0 };

  for (const { booking: b, step } of plan.due) {
    try {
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

      const upd = plan.hasCount
        ? { review_requested_at: new Date().toISOString(), review_request_count: step }
        : { review_requested_at: new Date().toISOString() };
      const { error: updErr } = await sb.from('bookings').update(upd).eq('id', b.id);
      if (updErr) throw updErr;

      sent++;
      breakdown[step] = (breakdown[step] || 0) + 1;
    } catch (err) {
      console.error('Review email error for ' + b.ref + ':', err);
    }
  }

  return res.status(200).json({ sent, breakdown, candidates: plan.candidates.length, due: plan.due.length, held: plan.held.length, heldLogged, rewards });
}

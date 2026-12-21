import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail } from '../_email.js';
import { issueReviewToken } from '../_review-token.js';
import { buildReviewEmail, completionPhotoUrl } from '../_review-email.js';
import { minSendIntervalMs, remainingDailyBudget } from '../_send-governor.js';
import { broadcastFooter, unsubscribeUrl } from '../_broadcast.js';
import { planReviewAsks, reviewAskKey, REVIEW_HELD_EVENT, REVIEW_NOT_SENT_EVENT } from '../_review-asks.js';
import { healReviewRewards } from '../_review-reward-email.js';
import { healReviewCases } from '../_review-alerts.js';
import { healEaserRatings } from '../_reviews-truth.js';
import { logActivity } from '../booking/_activity.js';
import { runLoggedCron } from './_cron-logger.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Up to 2 spaced review requests, decided by api/_review-asks.js (the same rule
// the owner's "Review requests due" tile reads). A case about the job holds the
// ask until it closes, and the booking timeline says so once. The owner can
// still send by hand (api/review-request.js), within the same 3-ask total.
// The run is recorded in cron_log, so cron health sees a failed or skipped day.
//
// The same daily run repairs what a review left undone: a thank-you code or
// email (healReviewRewards), the case a 1-2 star review should have opened
// (healReviewCases) and an Easer rating that disagrees with the counted
// reviews (healEaserRatings).
//
// What cron health is told is what the next run really does. An ask the sender
// refused is tried once more under a new delivery key; after that, or when the
// address bounced, it is "not sent": written on the booking timeline and
// reported once, with Request Review as the owner's next step. It is never
// reported again, so a stuck ask cannot keep cron health partial for 30 days.

export default async function handler(req, res) {
  return runLoggedCron('review-request', req, res, sendReviewRequests);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const reasonText = (value) => String(value || 'reason unknown').trim().replace(/\.+$/, '');

/**
 * Writes eventType on the timeline of each booking that does not have it yet.
 * Returns the items written now, or null when earlier entries could not be read
 * (nothing is written then, so nothing is written twice).
 */
async function logOnce(sb, eventType, items, describe) {
  if (!items.length) return [];
  const { data: prior, error } = await sb.from('activity_logs')
    .select('booking_id')
    .eq('event_type', eventType)
    .in('booking_id', items.map(item => item.booking.id));
  if (error) return null;
  const already = new Set((prior || []).map(row => row.booking_id));
  const fresh = [];
  for (const item of items) {
    if (already.has(item.booking.id)) continue;
    already.add(item.booking.id);
    const { description, metadata } = describe(item);
    await logActivity(sb, {
      bookingId: item.booking.id,
      eventType,
      actorType: 'system',
      actorName: 'Review requests',
      description,
      metadata,
    });
    fresh.push(item);
  }
  return fresh;
}

const notSentEntry = item => ({
  description: `Review request ${item.step} not sent: ${reasonText(item.reason)}. It is not tried again automatically. Request Review sends it.`,
  metadata: { ask: item.step, reason: item.reason || null },
});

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

  const problems = [];

  // A review whose thank-you code or email did not go out gets it now.
  let rewards = null;
  try {
    rewards = await healReviewRewards(sb, { now, sendEmail });
  } catch (healError) {
    console.error('[review-request] reward heal failed:', healError?.message || healError);
    rewards = { error: healError?.message || 'reward heal failed' };
  }
  if (rewards?.error) problems.push(`Review thank-you codes could not be checked: ${reasonText(rewards.error)}. The daily run checks again.`);
  if (rewards?.failed) problems.push(`${plural(rewards.failed, 'review thank-you code or email')} could not be sent. The daily run tries again.`);
  for (const item of rewards?.notSent || []) {
    problems.push(`The $10 thank-you email for ${item.ref} was not sent: ${reasonText(item.reason)}. It is not tried again.${item.code ? ` The customer's code is ${item.code}.` : ''}`);
  }

  // A 1-2 star review whose case could not open when it was left gets it now.
  let cases = null;
  try {
    cases = await healReviewCases(sb, { now });
  } catch (caseError) {
    console.error('[review-request] review case heal failed:', caseError?.message || caseError);
    cases = { error: caseError?.message || 'review case heal failed' };
  }
  if (cases?.error) problems.push(`Low-rating reviews could not be checked for a case: ${reasonText(cases.error)}. The daily run checks again.`);
  for (const item of cases?.failed || []) {
    problems.push(`No case could be opened for the low rating on ${item.ref}: ${reasonText(item.error)}. The daily run tries again; open one in Cases if it is urgent.`);
  }

  // An Easer rating a failed recalculation left behind is recalculated now.
  let ratings = null;
  try {
    ratings = await healEaserRatings(sb);
  } catch (ratingError) {
    console.error('[review-request] rating heal failed:', ratingError?.message || ratingError);
    ratings = { error: ratingError?.message || 'rating heal failed' };
  }
  if (ratings?.error) problems.push(`Easer ratings could not be checked: ${reasonText(ratings.error)}. The daily run checks again.`);
  for (const item of ratings?.failed || []) {
    problems.push(`The rating of ${item.name || item.easerId} could not be recalculated: ${reasonText(item.error)}. The daily run tries again.`);
  }
  const heals = { rewards, cases, ratings };

  let plan;
  try {
    plan = await planReviewAsks(sb, { now });
  } catch (planError) {
    console.error('[review-request] plan failed:', planError?.code, planError?.message || planError);
    // Fail safe toward the customer: an unreadable case or preference list
    // never becomes permission to ask.
    if (planError?.code === 'open_case_lookup_failed') {
      return res.status(200).json({ sent: 0, skipped: 'open_case_lookup_failed', ...heals });
    }
    if (planError?.code === 'preferences_failed') {
      return res.status(503).json({ error: 'Email preferences could not be verified; no requests were sent.' });
    }
    return res.status(500).json({ error: planError?.code === 'review_lookup_failed' ? 'Review lookup failed' : 'Query failed' });
  }

  if (!plan.candidates.length) {
    return res.status(200).json({ sent: 0, message: 'No bookings need review requests', ...heals, ...(problems.length ? { partial: problems.join(' ') } : {}) });
  }

  // Held by an open case: say so on the booking timeline, once per booking.
  const heldLogged = await logOnce(sb, REVIEW_HELD_EVENT, plan.held, item => ({
    description: `Review request held: open case${item.openCase?.caseRef ? ` ${item.openCase.caseRef}` : ''}. It goes out after the case closes.`,
    metadata: { caseRef: item.openCase?.caseRef || null, caseType: item.openCase?.caseType || null, ask: item.step },
  }));

  // Asks that went out without being written on the booking (a queued ask the
  // retry worker delivered, or a send whose booking update failed): written
  // now, so the booking, the tile and the Request Review button agree.
  let recorded = 0;
  for (const { booking: b, asks, lastSentAt } of plan.unrecorded || []) {
    const stored = Date.parse(b.review_requested_at || '');
    const sentAt = Date.parse(lastSentAt || '');
    const at = new Date(Math.max(Number.isFinite(stored) ? stored : 0, Number.isFinite(sentAt) ? sentAt : now)).toISOString();
    let update = sb.from('bookings')
      .update(plan.hasCount ? { review_request_count: asks, review_requested_at: at } : { review_requested_at: at })
      .eq('id', b.id);
    if (plan.hasCount) update = update.or(`review_request_count.is.null,review_request_count.lt.${asks}`);
    const { error: recordError } = await update;
    if (recordError) problems.push(`The review request already sent for ${b.ref} could not be written on the booking: ${reasonText(recordError.message)}. The daily run writes it.`);
    else recorded++;
  }

  // Not sent and never tried again automatically: on the timeline and in cron
  // health once, with the owner's next step.
  const reportNotSent = async (items) => {
    const fresh = await logOnce(sb, REVIEW_NOT_SENT_EVENT, items, notSentEntry);
    for (const item of fresh === null ? items : fresh) {
      problems.push(`Review request not sent for ${item.booking.ref}: ${reasonText(item.reason)}. It is not tried again automatically; send it from the booking with Request Review.`);
    }
  };
  await reportNotSent(plan.notSent || []);

  let sent = 0;
  let deferred = 0;
  let queued = 0;
  const failedRefs = [];
  const finalRefusals = [];
  const breakdown = { 1: 0, 2: 0 };

  for (const item of plan.due) {
    const { booking: b, step, attempt = 1, lastAttempt = false } = item;
    try {
      const reviewToken = issueReviewToken({ bookingId: b.id, ref: b.ref, email: b.customer_email });
      const url = `https://www.assembleatease.com/review?ref=${encodeURIComponent(b.ref)}&email=${encodeURIComponent(b.customer_email)}&token=${encodeURIComponent(reviewToken)}`;
      const photoUrl = await completionPhotoUrl(sb, b);
      const proFirst = (b.assembler_name || '').split(' ')[0] || '';
      const { subject, html, preheader } = buildReviewEmail(step, b, url, { photoUrl, proFirst });

      // Hold the provider's pace. This loop can reach 100 bookings; unpaced that
      // is far past Resend's 2/second default, and the overflow returns 429.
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
          // A second key only after the first was refused for good
          // (api/_review-asks.js reviewAskKey).
          notificationKey: reviewAskKey(b.id, step, attempt),
          routine: true,
          priority: 'bulk',
          listUnsubscribe: unsubscribeUrl(b.customer_email),
        },
      });
      if (emailResult?.deferred) { deferred++; continue; }
      if (!emailResult?.ok) {
        // The retry worker holds it: not a failure of this run.
        if (emailResult?.retryScheduled) { queued++; continue; }
        const reason = emailResult?.error || emailResult?.skipped || 'Review email delivery failed';
        console.error('Review email not sent for ' + b.ref + ':', reason);
        // The last key, refused and on record: nothing sends it automatically now.
        if (lastAttempt && emailResult?.logged === true) finalRefusals.push({ booking: b, step, reason });
        else failedRefs.push(`${b.ref} (${reasonText(reason)})`);
        continue;
      }

      sent++;
      breakdown[step] = (breakdown[step] || 0) + 1;
      const upd = plan.hasCount
        ? { review_requested_at: new Date().toISOString(), review_request_count: step }
        : { review_requested_at: new Date().toISOString() };
      const { error: updErr } = await sb.from('bookings').update(upd).eq('id', b.id);
      // Sent, and on record in notification_log: the next run writes it here.
      if (updErr) problems.push(`The review request sent for ${b.ref} could not be written on the booking: ${reasonText(updErr.message)}. The daily run writes it.`);
    } catch (err) {
      console.error('Review email error for ' + b.ref + ':', err);
      failedRefs.push(`${b.ref} (${reasonText(err?.message)})`);
    }
  }

  await reportNotSent(finalRefusals);
  if (failedRefs.length) {
    problems.push(`${plural(failedRefs.length, 'review request')} could not be sent: ${failedRefs.join(', ')}. ${failedRefs.length === 1 ? 'It is' : 'They are'} tried again on the next daily run.`);
  }

  return res.status(200).json({
    sent, deferred, queued, failed: failedRefs.length + finalRefusals.length, breakdown,
    candidates: plan.candidates.length, due: plan.due.length, held: plan.held.length,
    heldLogged: heldLogged === null ? null : heldLogged.length,
    notSent: (plan.notSent || []).length + finalRefusals.length, recorded,
    ...heals,
    ...(problems.length ? { partial: problems.join(' ') } : {}),
  });
}

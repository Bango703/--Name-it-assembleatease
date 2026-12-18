// Tells the Easer when the owner pauses or resumes their payout on a job.
// Contractor Agreement 3.10 promises the reason is shown; 3.7 promises payout
// news by dashboard and email; the Easer's Payouts screen promises "We'll
// notify you when its status changes". This is that notice.
//
// The owner's private note is never sent. The Easer gets the ground (from
// api/_payout-pause.js), the amount, and the one thing to do.
import { sendEmail, ownerEmail, esc } from './_email.js';
import { sendPushToUser } from './_push.js';

const money = (cents) => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;

export async function notifyEaserOfPayoutPause(sb, booking, { paused, category = null, dueCents = 0, stillHeld = false }) {
  if (!booking?.assembler_id) return { emailed: false, reason: 'no Easer is assigned' };
  const { data: easer, error } = await sb.from('profiles')
    .select('email, full_name')
    .eq('id', booking.assembler_id)
    .maybeSingle();
  if (error) return { emailed: false, reason: 'their profile could not be read' };

  const first = esc(String(easer?.full_name || booking.assembler_name || 'there').split(' ')[0]);
  const job = `${esc(booking.service || 'your job')} (${esc(booking.ref)})`;
  // Literal types, so the notification-type guards can see them.
  const meta = {
    bookingId: booking.id,
    ...(paused ? { notificationType: 'easer_payout_on_hold' } : { notificationType: 'easer_payout_hold_lifted' }),
    recipientType: 'easer',
    recipientUserId: booking.assembler_id,
    disableDedupe: true,
  };

  let subject;
  let html;
  let push;
  if (paused) {
    subject = `Payout on hold: ${booking.ref}`;
    html = `<p>Hi ${first},</p>
<p>${esc(category.easerReason)}</p>
<p>Your payout of <strong>${esc(money(dueCents))}</strong> for ${job} is on hold ${esc(category.holdUntil)}.</p>
<p>Reply to this email with any photos or notes about the work, or use Contact Support on the job.</p>
<p>We email you when the hold is lifted.</p>`;
    push = { title: 'Payout on hold', body: category.easerReason };
  } else if (stillHeld) {
    subject = `Payout update: ${booking.ref}`;
    html = `<p>Hi ${first},</p>
<p>The review of ${job} is finished. Your payout is still on hold for another reason. Payouts shows its status.</p>`;
    push = { title: 'Payout update', body: 'The review is finished. Payouts shows your payout status.' };
  } else {
    subject = `Payout hold lifted: ${booking.ref}`;
    html = `<p>Hi ${first},</p>
<p>The hold on your payout of <strong>${esc(money(dueCents))}</strong> for ${job} is lifted.</p>
<p>We email you when it is sent.</p>`;
    push = { title: 'Payout hold lifted', body: `Your ${money(dueCents)} payout is no longer on hold.` };
  }

  let emailed = false;
  let reason = null;
  if (!easer?.email) {
    reason = 'there is no email on their profile';
  } else {
    const sent = await sendEmail({ to: easer.email, subject, html, replyTo: ownerEmail(), meta }).catch(() => null);
    emailed = sent?.ok === true;
    if (!emailed) reason = 'the email did not send';
  }
  await sendPushToUser(booking.assembler_id, {
    ...push,
    url: '/assembler/payouts',
    jobId: booking.id,
  }, meta).catch(() => null);
  return { emailed, reason };
}

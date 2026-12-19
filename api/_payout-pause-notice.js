// Tells the Easer when the owner pauses or resumes their payout on a job.
// Contractor Agreement 3.10 promises the reason is shown; 3.7 promises payout
// news by dashboard and email; the Easer's Payouts screen promises "We'll
// notify you when its status changes". This is that notice.
//
// The owner's private note is never sent. The Easer gets the ground (from
// api/_payout-pause.js), the amount, and the one thing to do.
import { sendEmail, ownerEmail, esc } from './_email.js';
import { sendPushToUser } from './_push.js';
import { greetingFirstName } from './_person-name.js';

const money = (cents) => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;

const SIGN_OFF = '<p>Best regards,<br>The AssembleAtEase Team</p>';

// The words of the three notices, kept apart from sending so a test can read
// them. Every one is a short letter: greeting, the fact, the one next step,
// and the team sign-off (every AssembleAtEase email reads this way).
export function buildPayoutPauseNotice({ paused, category = null, dueCents = 0, stillHeld = false, firstName = '', service = '', ref = '' }) {
  const first = esc(greetingFirstName(firstName));
  const job = service
    ? `the ${esc(service)} job (${esc(ref)})`
    : `your job (${esc(ref)})`;
  const amount = esc(money(dueCents));
  // The inbox preview line. Without it the preview is the greeting.
  const lifted = `The hold on your ${money(dueCents)} payout for ${ref} has been lifted.`;

  if (paused) {
    return {
      subject: `Payout on hold: ${ref}`,
      html: `<p>Hi ${first},</p>
<p>${esc(category.easerReason)} Your payout of <strong>${amount}</strong> for ${job} is on hold ${esc(category.holdUntil)}.</p>
<p>Please reply to this email with any photos or notes about the work, or use Contact Support on the job.</p>
<p>We will email you as soon as the hold is lifted.</p>
${SIGN_OFF}`,
      preheader: `Your ${money(dueCents)} payout for ${ref} is on hold ${category.holdUntil}.`,
      push: { title: 'Payout on hold', body: category.easerReason },
    };
  }
  if (stillHeld) {
    return {
      subject: `Payout update: ${ref}`,
      html: `<p>Hi ${first},</p>
<p>The hold on your payout of <strong>${amount}</strong> for ${job} has been lifted. The payout cannot be sent yet for another reason.</p>
<p>We will email you as soon as it is sent.</p>
${SIGN_OFF}`,
      preheader: lifted,
      push: { title: 'Payout update', body: 'The hold on your payout has been lifted. It cannot be sent yet for another reason.' },
    };
  }
  return {
    subject: `Payout hold lifted: ${ref}`,
    html: `<p>Hi ${first},</p>
<p>The hold on your payout of <strong>${amount}</strong> for ${job} has been lifted.</p>
<p>We will email you as soon as it is sent.</p>
${SIGN_OFF}`,
    preheader: lifted,
    push: { title: 'Payout hold lifted', body: `Your ${money(dueCents)} payout is no longer on hold.` },
  };
}

export async function notifyEaserOfPayoutPause(sb, booking, { paused, category = null, dueCents = 0, stillHeld = false }) {
  if (!booking?.assembler_id) return { emailed: false, reason: 'no Easer is assigned' };
  const { data: easer, error } = await sb.from('profiles')
    .select('email, full_name')
    .eq('id', booking.assembler_id)
    .maybeSingle();
  if (error) return { emailed: false, reason: 'their profile could not be read' };

  const { subject, html, preheader, push } = buildPayoutPauseNotice({
    paused, category, dueCents, stillHeld,
    firstName: easer?.full_name || booking.assembler_name,
    service: booking.service,
    ref: booking.ref,
  });
  // Literal types, so the notification-type guards can see them.
  const meta = {
    bookingId: booking.id,
    ...(paused ? { notificationType: 'easer_payout_on_hold' } : { notificationType: 'easer_payout_hold_lifted' }),
    recipientType: 'easer',
    recipientUserId: booking.assembler_id,
    disableDedupe: true,
    preheader,
  };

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

import { getSupabase } from '../_supabase.js';
import { sendEmail, buildStatusEmail, ownerEmail, esc } from '../_email.js';
import { sendPushToUser } from '../_push.js';
import { sendSms } from '../_sms.js';
import { formatAppointmentDate, formatAppointmentDateShort } from './_appt-date.js';

/**
 * Tell an Easer that a job they were told was theirs is off their schedule.
 *
 * Owner, 2026-12-10, AAE-JMVJPSQXFJ: Chester was assigned the Crawford job
 * (email, text, push), then emailed that a $97.50 bonus was added and he did
 * not need to do anything. The owner then reassigned it to Luis and Chester
 * heard nothing. Reassign, Release and the owner's Cancel all took a job off
 * an Easer without a word; only a customer's own cancellation told them.
 *
 * An unaccepted dispatch OFFER that expires still notifies nobody: an offer
 * never said the job was theirs. An ASSIGNMENT did ("You've got a new job"),
 * so taking it back is news they need, accepted or not.
 *
 * why: 'cancelled' (the job is gone) | 'reassigned' | 'released' (someone else
 * may do it). Email, push and text: the channels the assignment used. The text
 * goes only to an Easer with recorded consent (sendSms refuses otherwise). A
 * failure here never undoes the change that caused it.
 * Returns { told, emailed, pushed, texted }.
 */
const WORDS = {
  cancelled: {
    subject: 'Job cancelled',
    status: 'CANCELLED',
    headline: 'A job on your schedule was cancelled.',
    fact: 'was cancelled. It is off your schedule.',
    pushTitle: 'Job cancelled',
  },
  removed: {
    subject: 'Job no longer assigned to you',
    status: 'NO LONGER ASSIGNED',
    headline: 'A job is off your schedule.',
    fact: 'is no longer assigned to you.',
    pushTitle: 'Job off your schedule',
  },
};

export function easerOffJobWords(why) {
  return why === 'cancelled' ? WORDS.cancelled : WORDS.removed;
}

// opts.tripPayCents: a cancellation payment owed to this Easer (owner cancel
// after they were committed). Stated in the email, the way the customer-cancel
// email states it, so the Easer knows what they are paid.
export async function tellEaserOffJob(booking, easerId, why, deps = {}) {
  if (!booking?.id || !easerId) return { told: false, emailed: false, pushed: false, texted: false };
  const sb = deps.sb || getSupabase();
  // Tests pass fakes in deps; production calls the real senders by name.
  const send = (msg) => (deps.sendEmail ? deps.sendEmail(msg) : sendEmail(msg));
  const push = (id, payload, meta) => (deps.sendPushToUser ? deps.sendPushToUser(id, payload, meta) : sendPushToUser(id, payload, meta));
  const text = (msg) => (deps.sendSms ? deps.sendSms(msg) : sendSms(msg));
  const words = easerOffJobWords(why);
  const tripPayCents = Math.max(0, Math.round(Number(deps.tripPayCents) || 0));
  const service = booking.service || 'Job';
  const when = booking.date ? formatAppointmentDate(booking.date) : '';
  const plain = `${service}${when ? ' on ' + when : ''} (${booking.ref})`;

  let emailed = false;
  let easer = null;
  try {
    ({ data: easer } = await sb.from('profiles').select('email, full_name, phone, sms_consent_at, sms_opted_out_at').eq('id', easerId).maybeSingle());
    if (easer?.email) {
      const first = String(easer.full_name || '').trim().split(/\s+/)[0] || 'there';
      const tripLine = tripPayCents > 0
        ? `<p style="margin:0 0 16px;font-size:14px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:12px 16px;color:#1e3a8a">A cancellation payment of <strong>$${(tripPayCents / 100).toFixed(2)}</strong> is owed to you and will be included in your next payout.</p>`
        : '';
      const r = await send({
        to: easer.email,
        subject: `${words.subject} — ${booking.ref}`,
        replyTo: ownerEmail(),
        html: buildStatusEmail({
          customerName: first,
          ref: booking.ref,
          status: words.status,
          statusColor: '#71717a',
          statusBg: '#f4f4f5',
          headline: words.headline,
          bodyHtml: `
            <p style="margin:0 0 16px;font-size:15px;color:#52525b;line-height:1.7"><strong>${esc(service)}</strong>${when ? ` on <strong>${esc(when)}</strong>` : ''} (${esc(booking.ref)}) ${words.fact}</p>
            ${tripLine}
            <p style="margin:0;font-size:14px;color:#52525b">You do not need to do anything.</p>`,
        }),
        meta: {
          bookingId: booking.id,
          notificationType: 'easer_job_removed',
          recipientType: 'easer',
          recipientUserId: easerId,
          disableDedupe: true,
        },
      });
      emailed = r?.ok === true;
    }
  } catch (err) {
    console.error('[easer-off-job] email failed:', err?.message || err);
  }

  let pushed = false;
  try {
    const r = await push(easerId, {
      title: words.pushTitle,
      body: `${plain} ${words.fact}`,
      jobId: booking.id,
    }, { bookingId: booking.id, notificationType: 'easer_job_removed', recipientType: 'easer' });
    pushed = r?.ok === true || Number(r?.sent || 0) > 0;
  } catch (err) {
    console.error('[easer-off-job] push failed:', err?.message || err);
  }

  let texted = false;
  if (easer?.phone) {
    try {
      const short = booking.date ? formatAppointmentDateShort(booking.date) : '';
      const r = await text({
        recipient: easer,
        body: `AssembleAtEase: ${service}${short ? ' on ' + short : ''} (Ref ${booking.ref}) ${words.fact} You do not need to do anything.`,
        meta: {
          bookingId: booking.id,
          notificationType: 'easer_job_removed',
          recipientType: 'easer',
          recipientUserId: easerId,
        },
      });
      texted = r?.ok === true;
    } catch (err) {
      console.error('[easer-off-job] text failed:', err?.message || err);
    }
  }

  return { told: emailed || pushed || texted, emailed, pushed, texted };
}

import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, renderEmail } from '../_email.js';
import { governedSend } from '../_send-governor.js';
import { acquireNotificationLease, releaseNotificationLease } from '../_notification-policy.js';
import { logActivity } from '../booking/_activity.js';
import { recordOperationalEvents } from '../_observability.js';
import {
  EASER_NOTICES, findNotice, noticeWindow, windowRefusal, renderNotice, loadNoticeAudience,
  loadNoticeDeliveries, noticeNotificationKey, SAMPLE_RECIPIENT,
  EASER_NOTICE_SENT_EVENT, EASER_NOTICE_TEST_EVENT, EASER_NOTICE_TEST_TYPE,
} from '../_easer-notices.js';

// One press sends at most this many, and stops early enough to answer before
// the function's time limit. Whoever is left is sent on the next press.
export const PER_RUN_CAP = 80;
const TIME_BUDGET_MS = 240_000;

/**
 * GET  /api/owner/easer-notices                          every notice: audience, sent, waiting, status
 * POST /api/owner/easer-notices { action:'preview', key } the email one real Easer would get (first name only)
 * POST /api/owner/easer-notices { action:'test', key }    a copy to the owner's address only
 * POST /api/owner/easer-notices { action:'send', key, confirmCount }
 *                                                        everyone not yet sent; confirmCount is the number the owner confirmed
 *
 * The rules live in api/_easer-notices.js. Every count returned is the length
 * of the list returned beside it.
 */
export function createOwnerEaserNoticesHandler({
  getSb = getSupabase, verify = verifyOwner, send = message => sendEmail(message), governed = governedSend,
  acquireLease = acquireNotificationLease, releaseLease = releaseNotificationLease,
  log = logActivity, record = recordOperationalEvents, now = () => new Date(), audienceDeps = {},
} = {}) {
  async function noticeState(sb, notice) {
    const clock = now();
    const base = {
      key: notice.key, title: notice.title, subject: notice.subject, preheader: notice.preheader,
      audienceLabel: notice.audienceLabel, availableFrom: notice.availableFrom, availableUntil: notice.availableUntil,
      window: noticeWindow(notice, clock),
    };
    const audience = await loadNoticeAudience(sb, notice, audienceDeps);
    if (!audience.ok) {
      return { ...base, status: 'unavailable', reason: audience.error, canSend: false, sendRefusal: audience.error, audience: [], sent: [], pending: [], audienceCount: 0, sentCount: 0, pendingCount: 0, excluded: null, _recipients: [] };
    }
    let delivered;
    try {
      delivered = await loadNoticeDeliveries(sb, notice, audience.recipients.map(r => r.id));
    } catch (error) {
      console.error(`[owner-easer-notices] ${notice.key} deliveries:`, error?.message || error);
      const reason = 'Who already received this notice could not be checked. Nothing was sent.';
      return { ...base, status: 'unavailable', reason, canSend: false, sendRefusal: reason, audience: [], sent: [], pending: [], audienceCount: 0, sentCount: 0, pendingCount: 0, excluded: audience.excluded, _recipients: [] };
    }
    const row = r => ({ id: r.id, name: r.name });
    const list = audience.recipients.map(row);
    const sent = audience.recipients.filter(r => delivered.has(r.id)).map(r => ({ ...row(r), sentAt: delivered.get(r.id) }));
    const pendingRecipients = audience.recipients.filter(r => !delivered.has(r.id));
    const pending = pendingRecipients.map(row);
    const refusal = windowRefusal(notice, clock)
      || (!list.length ? 'No Easer is in this audience.' : null)
      || (!pending.length ? 'Every Easer in this audience already has this notice.' : null);
    const status = base.window !== 'open' ? base.window
      : !list.length ? 'empty'
      : !pending.length ? 'complete'
      : sent.length ? 'partly_sent' : 'ready';
    return {
      ...base, status, reason: null, canSend: !refusal, sendRefusal: refusal,
      audience: list, sent, pending,
      audienceCount: list.length, sentCount: sent.length, pendingCount: pending.length,
      excluded: audience.excluded,
      _recipients: audience.recipients, _pendingRecipients: pendingRecipients,
    };
  }

  const publicState = ({ _recipients, _pendingRecipients, ...state }) => state;

  async function sample(sb, notice) {
    const state = await noticeState(sb, notice);
    const real = (state._pendingRecipients && state._pendingRecipients[0]) || (state._recipients && state._recipients[0]);
    return { state, recipient: real || SAMPLE_RECIPIENT, isSample: !real };
  }

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!verify(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = getSb();

    if (req.method === 'GET') {
      const notices = [];
      for (const notice of EASER_NOTICES) notices.push(publicState(await noticeState(sb, notice)));
      return res.status(200).json({ ok: true, notices });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const action = String(req.body?.action || '');
    const notice = findNotice(req.body?.key);
    if (!notice) return res.status(400).json({ error: 'Choose a notice from the list.' });

    if (action === 'preview') {
      const { recipient, isSample, state } = await sample(sb, notice);
      const email = renderNotice(notice, recipient, { now: now() });
      const sentCopy = renderEmail({ html: email.html, recipientType: 'easer', notificationType: notice.notificationType });
      return res.status(200).json({
        ok: true, key: notice.key, subject: email.subject, preheader: email.preheader,
        html: sentCopy.html, text: sentCopy.text,
        sampleFirstName: recipient.firstName, sample: isSample,
        note: isSample
          ? (state.status === 'unavailable' ? `${state.reason} Showing sample details.` : 'No Easer is in this audience yet. Showing sample details.')
          : `Shown as ${recipient.firstName} would receive it.`,
      });
    }

    if (action === 'test') {
      const { recipient } = await sample(sb, notice);
      const email = renderNotice(notice, recipient, { now: now() });
      const to = ownerEmail();
      const result = await send({
        to,
        subject: `[Test] ${email.subject}`,
        html: email.html,
        meta: { notificationType: EASER_NOTICE_TEST_TYPE, recipientType: 'easer', ownerInitiated: true, dedupeWindowMin: 1, noticeKey: notice.key },
      }).catch(error => ({ ok: false, error: error?.message || String(error) }));
      if (result?.ok && result.suppressed) {
        return res.status(200).json({ ok: true, message: `A test copy already went to ${to} in the last minute. Check that inbox.` });
      }
      if (!result?.ok) {
        const why = result?.deferred ? 'it is queued and will be retried' : (result?.error || 'the email provider did not accept it');
        return res.status(502).json({ error: `The test copy was not sent: ${why}.` });
      }
      await log(sb, {
        bookingId: null, eventType: EASER_NOTICE_TEST_EVENT, actorType: 'owner', actorName: 'Owner',
        description: `Sent a test copy of "${notice.title}" to ${to}.`,
        metadata: { noticeKey: notice.key, to },
      });
      return res.status(200).json({ ok: true, message: `Test copy sent to ${to}, with ${recipient.firstName}'s details.` });
    }

    if (action !== 'send') return res.status(400).json({ error: 'Unknown action.' });

    const state = await noticeState(sb, notice);
    if (state.status === 'unavailable') return res.status(503).json({ error: state.reason, notice: publicState(state) });
    if (!state.canSend) return res.status(409).json({ error: state.sendRefusal, notice: publicState(state) });
    const confirmed = Number(req.body?.confirmCount);
    if (!Number.isInteger(confirmed) || confirmed !== state.pendingCount) {
      return res.status(409).json({
        error: `The list changed: ${state.pendingCount} ${state.pendingCount === 1 ? 'Easer is' : 'Easers are'} waiting for this notice now${Number.isInteger(confirmed) ? `, not ${confirmed}` : ''}. Review the list and press Send again.`,
        notice: publicState(state),
      });
    }

    const startedAt = Date.now();
    const clock = now();
    const outcomes = [];
    let run;
    try {
      run = await governed(state._pendingRecipients, async recipient => {
        if (Date.now() - startedAt > TIME_BUDGET_MS) {
          outcomes.push({ id: recipient.id, name: recipient.name, outcome: 'not_reached' });
          return { ok: false, deferred: true, error: 'time budget' };
        }
        const leaseKey = noticeNotificationKey(notice.key, recipient.id);
        const lease = await acquireLease(sb, leaseKey);
        if (!lease.ok) {
          outcomes.push({ id: recipient.id, name: recipient.name, outcome: lease.error ? 'failed' : 'in_progress', error: lease.error ? 'Send lock unavailable.' : 'Another send to this Easer is in progress.' });
          return { ok: false, deferred: !lease.error, error: lease.reason };
        }
        try {
          const email = renderNotice(notice, recipient, { now: clock });
          const result = await send({
            to: recipient.email,
            subject: email.subject,
            html: email.html,
            meta: {
              notificationType: notice.notificationType,
              recipientType: 'easer',
              recipientUserId: recipient.id,
              notificationKey: leaseKey,
              noticeKey: notice.key,
            },
          }).catch(error => ({ ok: false, error: error?.message || String(error) }));
          const outcome = result?.ok
            ? (result.suppressed ? (result.reason === 'blocked' ? 'blocked' : 'already_sent') : 'sent')
            : (result?.deferred ? 'queued' : 'failed');
          outcomes.push({ id: recipient.id, name: recipient.name, outcome, error: result?.ok ? null : (result?.error || null) });
          return result;
        } finally {
          await releaseLease(sb, leaseKey, lease.token);
        }
      }, { sb, maxPerRun: PER_RUN_CAP, label: `easer-notice:${notice.key}` });
    } catch (error) {
      console.error(`[owner-easer-notices] ${notice.key} send refused:`, error?.message || error);
      return res.status(503).json({ error: 'Today\'s email count could not be read, so nothing was sent. Try again in a few minutes.' });
    }

    const count = kind => outcomes.filter(o => o.outcome === kind).length;
    const summary = {
      sent: count('sent'), alreadySent: count('already_sent'), blocked: count('blocked'),
      failed: count('failed'), queued: count('queued') + count('in_progress'), notReached: count('not_reached'),
      leftForNextPress: Math.max(0, state.pendingCount - outcomes.length),
    };
    const failures = outcomes.filter(o => o.outcome === 'failed').map(o => ({ name: o.name, error: o.error || 'Not accepted by the email provider.' }));
    await log(sb, {
      bookingId: null, eventType: EASER_NOTICE_SENT_EVENT, actorType: 'owner', actorName: 'Owner',
      description: `Sent "${notice.title}" to ${summary.sent} ${summary.sent === 1 ? 'Easer' : 'Easers'}${summary.failed ? `; ${summary.failed} failed` : ''}${summary.leftForNextPress + summary.notReached ? `; ${summary.leftForNextPress + summary.notReached} left for the next press` : ''}.`,
      metadata: { noticeKey: notice.key, ...summary, sentTo: outcomes.filter(o => o.outcome === 'sent').map(o => o.id), failures, stoppedBy: run.stoppedBy || null },
    });
    await record(sb, {
      event_type: EASER_NOTICE_SENT_EVENT,
      route: '/api/owner/easer-notices',
      method: 'POST',
      actor_role: 'owner',
      stage: 'send',
      reason_code: summary.failed ? 'easer_notice_send_partial' : 'easer_notice_sent',
      reason_detail: notice.key,
      mutation_result: `${summary.sent} sent, ${summary.failed} failed`,
      payload: { noticeKey: notice.key, ...summary, stoppedBy: run.stoppedBy || null },
    });

    const after = publicState(await noticeState(sb, notice));
    const left = summary.leftForNextPress + summary.notReached + summary.queued;
    const parts = [`${summary.sent} sent`];
    if (summary.alreadySent) parts.push(`${summary.alreadySent} already had it`);
    if (summary.blocked) parts.push(`${summary.blocked} on your block list, not sent`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    let message = `${parts.join(', ')}.`;
    if (left && run.stoppedBy === 'daily_ceiling') message += ` ${left} not sent yet: today's email limit (${run.ceiling} in 24 hours) is reached. Press Send again after it clears; nobody gets it twice.`;
    else if (left) message += ` ${left} not sent yet. Press Send again to continue; nobody gets it twice.`;
    return res.status(200).json({ ok: summary.failed === 0, message, summary, failures, notice: after });
  };
}

export default createOwnerEaserNoticesHandler();

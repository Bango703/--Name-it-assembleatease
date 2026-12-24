import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, renderEmail } from '../_email.js';
import { governedSend, remainingDailyBudget } from '../_send-governor.js';
import { checkContactBlock } from '../_contact-blocks.js';
import { acquireNotificationLease, releaseNotificationLease } from '../_notification-policy.js';
import { logActivity } from '../booking/_activity.js';
import { recordOperationalEvents } from '../_observability.js';
import {
  EASER_NOTICES, findNotice, noticeWindow, windowRefusal, renderNotice, loadNoticeAudience,
  loadNoticeDeliveries, noticeNotificationKey, SAMPLE_RECIPIENT, noticeSubjects, undeliverableReason, EXCLUDED_KINDS,
  EASER_NOTICE_SENT_EVENT, EASER_NOTICE_TEST_EVENT, EASER_NOTICE_TEST_TYPE,
} from '../_easer-notices.js';

// One press sends at most this many, and stops early enough to answer before
// the function's time limit. Whoever is left is sent on the next press.
export const PER_RUN_CAP = 80;
const TIME_BUDGET_MS = 240_000;

/**
 * The engine every Easer notice goes through, built-in or owner-written
 * (api/owner/easer-custom-notice.js): the audience and who already has it, the
 * preview one real Easer would get, the test copy to the owner, and the paced,
 * leased, capped send. A notice is a registry entry from api/_easer-notices.js,
 * or a stored custom notice in the same shape (customNotice() in
 * api/_easer-custom-notices.js). Each action answers { status, body }.
 */
export function createNoticeEngine({
  send = message => sendEmail(message), governed = governedSend,
  acquireLease = acquireNotificationLease, releaseLease = releaseNotificationLease,
  log = logActivity, record = recordOperationalEvents, now = () => new Date(), audienceDeps = {},
  checkBlock = (sb, email) => checkContactBlock(sb, email, { ownerAddress: ownerEmail() }),
  budget = sb => remainingDailyBudget(sb),
} = {}) {
  const emptyExcluded = () => Object.fromEntries(EXCLUDED_KINDS.map(kind => [kind, []]));

  async function noticeState(sb, notice) {
    const clock = now();
    const base = {
      key: notice.key, title: notice.title, subject: notice.subject, subjects: noticeSubjects(notice), preheader: notice.preheader,
      audienceLabel: notice.audienceLabel, availableFrom: notice.availableFrom, availableUntil: notice.availableUntil,
      window: noticeWindow(notice, clock),
    };
    // Unknown is never shown as zero: an unavailable notice carries no lists and no counts.
    const unavailable = (reason, excluded = null) => ({
      ...base, status: 'unavailable', reason, canSend: false, sendRefusal: reason,
      audience: null, sent: null, pending: null, notSendable: null,
      audienceCount: null, sentCount: null, pendingCount: null, notSendableCount: null, retryingCount: null, thisPressCount: null,
      excluded, _recipients: [],
    });
    const audience = await loadNoticeAudience(sb, notice, audienceDeps);
    if (!audience.ok) return unavailable(audience.error);
    let deliveries;
    try {
      deliveries = await loadNoticeDeliveries(sb, notice, audience.recipients.map(r => r.id));
    } catch (error) {
      console.error(`[owner-easer-notices] ${notice.key} deliveries:`, error?.message || error);
      return unavailable('Who already received this notice could not be checked.', audience.excluded);
    }
    const row = r => ({ id: r.id, name: r.name });
    const list = audience.recipients.map(row);
    const sent = [];
    const notSendable = [];
    const pendingRecipients = [];
    for (const r of audience.recipients) {
      if (deliveries.delivered.has(r.id)) { sent.push({ ...row(r), sentAt: deliveries.delivered.get(r.id) }); continue; }
      if (deliveries.undeliverable.has(r.id)) { notSendable.push({ ...row(r), reason: deliveries.undeliverable.get(r.id) }); continue; }
      // The owner's block list: sendEmail would refuse it silently on every press.
      const block = await Promise.resolve(checkBlock(sb, r.email)).catch(() => null);
      if (block?.blocked) { notSendable.push({ ...row(r), reason: undeliverableReason('blocked') }); continue; }
      pendingRecipients.push(r);
    }
    const pending = pendingRecipients.map(row);
    const window = base.window;
    // What one press can send: the per-press cap and what is left of the
    // platform's 24-hour ceiling. Unreadable budget: the cap alone, and the
    // send itself re-checks the ceiling before anything goes out.
    let ceiling = null;
    if (window === 'open' && pending.length) {
      try { ceiling = await budget(sb); } catch { ceiling = null; }
    }
    const thisPressCount = Math.min(pending.length, PER_RUN_CAP, ceiling ? ceiling.remaining : Infinity);
    const refusal = windowRefusal(notice, clock)
      || (!list.length ? 'No Easer is in this audience.' : null)
      || (!pending.length && notSendable.length ? `Everyone this notice can reach already has it. ${notSendable.length} cannot be sent: open "Cannot be sent" for the reasons.` : null)
      || (!pending.length ? 'Every Easer in this audience already has this notice.' : null)
      || (ceiling && ceiling.remaining <= 0 ? `Today's email limit (${ceiling.ceiling} in 24 hours) is reached. Press Send after it clears; nobody gets it twice.` : null);
    const status = window !== 'open' ? window
      : !list.length ? 'empty'
      : !pending.length ? (notSendable.length ? 'complete_except' : 'complete')
      : sent.length ? 'partly_sent' : 'ready';
    return {
      ...base, status, reason: null, canSend: !refusal, sendRefusal: refusal,
      audience: list, sent, pending, notSendable,
      audienceCount: list.length, sentCount: sent.length, pendingCount: pending.length, notSendableCount: notSendable.length,
      // Waiting Easers whose last attempt failed and is queued for an automatic retry.
      retryingCount: pendingRecipients.filter(r => deliveries.retrying?.has(r.id)).length,
      thisPressCount,
      excluded: audience.excluded || emptyExcluded(),
      _recipients: audience.recipients, _pendingRecipients: pendingRecipients,
    };
  }

  const publicState = ({ _recipients, _pendingRecipients, ...state }) => state;

  async function sample(sb, notice) {
    const state = await noticeState(sb, notice);
    const real = (state._pendingRecipients && state._pendingRecipients[0]) || (state._recipients && state._recipients[0]);
    return { state, recipient: real || SAMPLE_RECIPIENT, isSample: !real };
  }

  async function preview(sb, notice) {
    const { recipient, isSample, state } = await sample(sb, notice);
    const email = renderNotice(notice, recipient, { now: now() });
    const sentCopy = renderEmail({ html: email.html, recipientType: 'easer', notificationType: notice.notificationType });
    return {
      status: 200,
      body: {
        ok: true, key: notice.key, subject: email.subject, preheader: email.preheader,
        html: sentCopy.html, text: sentCopy.text,
        sampleFirstName: recipient.firstName, sample: isSample,
        note: isSample
          ? (state.status === 'unavailable' ? `${state.reason} Showing sample details.` : 'No Easer is in this audience yet. Showing sample details.')
          : `Shown as ${recipient.firstName} would receive it.`,
      },
    };
  }

  async function test(sb, notice) {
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
      return { status: 200, body: { ok: true, message: `A test copy already went to ${to} in the last minute. Check that inbox.` } };
    }
    if (!result?.ok) {
      const why = result?.deferred ? 'it is queued and will be retried' : (result?.error || 'the email provider did not accept it');
      return { status: 502, body: { error: `The test copy was not sent: ${why}.` } };
    }
    await log(sb, {
      bookingId: null, eventType: EASER_NOTICE_TEST_EVENT, actorType: 'owner', actorName: 'Owner',
      description: `Sent a test copy of "${notice.title}" to ${to}.`,
      metadata: { noticeKey: notice.key, to },
    });
    return { status: 200, body: { ok: true, message: `Test copy sent to ${to}, with ${recipient.firstName}'s details.` } };
  }

  /**
   * Everyone not yet sent, once. beforeSend(state) runs after every check has
   * passed and before the first email, and may refuse ({ ok:false, status, error }).
   * afterSend({ summary, after }) runs once the press is over; what it returns
   * is added to the answer.
   */
  async function sendNotice(sb, notice, confirmCount, { route = '/api/owner/easer-notices', beforeSend = null, afterSend = null } = {}) {
    const state = await noticeState(sb, notice);
    if (state.status === 'unavailable') return { status: 503, body: { error: `${state.reason} Nothing was sent.`, notice: publicState(state) } };
    if (!state.canSend) return { status: 409, body: { error: state.sendRefusal, notice: publicState(state) } };
    const confirmed = Number(confirmCount);
    if (!Number.isInteger(confirmed) || confirmed !== state.pendingCount) {
      return {
        status: 409,
        body: {
          error: `The list changed: ${state.pendingCount} ${state.pendingCount === 1 ? 'Easer is' : 'Easers are'} waiting for this notice now${Number.isInteger(confirmed) ? `, not ${confirmed}` : ''}. Review the list and press Send again.`,
          notice: publicState(state),
        },
      };
    }
    if (beforeSend) {
      const ready = await beforeSend(state);
      if (!ready?.ok) return { status: ready?.status || 503, body: { error: ready?.error || 'Nothing was sent.', notice: publicState(state) } };
      // The text as it stands once the send is claimed: what goes out is what is stored.
      if (ready.notice) notice = ready.notice;
    }

    const startedAt = Date.now();
    const clock = now();
    // One final outcome per Easer: the governor calls again on a 429 or a
    // timeout, and the last attempt is what happened.
    const outcomes = new Map();
    const note = (recipient, outcome, error = null) => outcomes.set(recipient.id, { id: recipient.id, name: recipient.name, outcome, error });
    let run;
    try {
      run = await governed(state._pendingRecipients, async recipient => {
        if (Date.now() - startedAt > TIME_BUDGET_MS) {
          note(recipient, 'not_reached');
          return { ok: false, deferred: true, error: 'time budget' };
        }
        const leaseKey = noticeNotificationKey(notice.key, recipient.id);
        const lease = await acquireLease(sb, leaseKey);
        if (!lease.ok) {
          note(recipient, lease.error ? 'failed' : 'in_progress', lease.error ? 'Send lock unavailable.' : 'Another send to this Easer is in progress.');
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
          // The reserve refusing a key for good (migration 096 'blocked') and the
          // owner's block list are "cannot be sent", not failures to retry.
          const outcome = result?.ok
            ? (result.suppressed ? (result.reason === 'blocked' ? 'not_sendable' : 'already_sent') : 'sent')
            : result?.deferred || result?.retryScheduled ? 'queued'
            : result?.logged && result?.skipped ? 'not_sendable'
            : 'failed';
          const error = outcome === 'not_sendable'
            ? undeliverableReason(result?.ok ? 'blocked' : null, result?.ok ? null : (result?.skipped || result?.error))
            : outcome === 'failed' ? (result?.error || null) : null;
          note(recipient, outcome, error);
          return result;
        } finally {
          await releaseLease(sb, leaseKey, lease.token);
        }
      }, { sb, maxPerRun: PER_RUN_CAP, label: `easer-notice:${notice.key}` });
    } catch (error) {
      console.error(`[owner-easer-notices] ${notice.key} send refused:`, error?.message || error);
      return { status: 503, body: { error: 'Today\'s email count could not be read, so nothing was sent. Try again in a few minutes.' } };
    }

    const final = [...outcomes.values()];
    const count = kind => final.filter(o => o.outcome === kind).length;
    const summary = {
      sent: count('sent'), alreadySent: count('already_sent'), notSendable: count('not_sendable'),
      failed: count('failed'), queued: count('queued'), inProgress: count('in_progress'), notReached: count('not_reached'),
      // Easers this press never reached (per-press cap or the 24-hour ceiling).
      leftForNextPress: Math.max(0, state.pendingCount - outcomes.size),
    };
    const failures = final.filter(o => o.outcome === 'failed').map(o => ({ name: o.name, error: o.error || 'Not accepted by the email provider.' }));
    const cannotSend = final.filter(o => o.outcome === 'not_sendable').map(o => ({ name: o.name, error: o.error }));
    await log(sb, {
      bookingId: null, eventType: EASER_NOTICE_SENT_EVENT, actorType: 'owner', actorName: 'Owner',
      description: `Sent "${notice.title}" to ${summary.sent} ${summary.sent === 1 ? 'Easer' : 'Easers'}${summary.failed ? `; ${summary.failed} failed` : ''}${summary.leftForNextPress + summary.notReached ? `; ${summary.leftForNextPress + summary.notReached} left for the next press` : ''}.`,
      metadata: { noticeKey: notice.key, ...summary, sentTo: final.filter(o => o.outcome === 'sent').map(o => o.id), failures, cannotSend, stoppedBy: run.stoppedBy || null },
    });
    await record(sb, {
      event_type: EASER_NOTICE_SENT_EVENT,
      route,
      method: 'POST',
      actor_role: 'owner',
      stage: 'send',
      reason_code: summary.failed ? 'easer_notice_send_partial' : 'easer_notice_sent',
      reason_detail: notice.key,
      mutation_result: `${summary.sent} sent, ${summary.failed} failed`,
      payload: { noticeKey: notice.key, ...summary, stoppedBy: run.stoppedBy || null },
    });

    const after = publicState(await noticeState(sb, notice));
    const left = summary.leftForNextPress + summary.notReached + summary.inProgress;
    const parts = [`${summary.sent} sent`];
    if (summary.alreadySent) parts.push(`${summary.alreadySent} already had it`);
    if (summary.queued) parts.push(`${summary.queued} queued and retried automatically`);
    if (summary.notSendable) parts.push(`${summary.notSendable} cannot be sent`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    let message = `${parts.join(', ')}.`;
    if (left && run.stoppedBy === 'daily_ceiling') message += ` ${left} not sent yet: today's email limit (${run.ceiling} in 24 hours) is reached. Press Send again after it clears; nobody gets it twice.`;
    else if (left) message += ` ${left} not sent yet. Press Send again to continue; nobody gets it twice.`;
    const extra = afterSend ? ((await afterSend({ summary, after })) || {}) : {};
    return { status: 200, body: { ok: summary.failed === 0, message, summary, failures, cannotSend, notice: after, ...extra } };
  }

  return { noticeState, publicState, preview, test, sendNotice };
}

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
export function createOwnerEaserNoticesHandler({ getSb = getSupabase, verify = verifyOwner, ...deps } = {}) {
  const engine = createNoticeEngine(deps);

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!verify(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = getSb();

    if (req.method === 'GET') {
      const notices = [];
      for (const notice of EASER_NOTICES) notices.push(engine.publicState(await engine.noticeState(sb, notice)));
      return res.status(200).json({ ok: true, notices });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const action = String(req.body?.action || '');
    const notice = findNotice(req.body?.key);
    if (!notice) return res.status(400).json({ error: 'Choose a notice from the list.' });

    let out;
    if (action === 'preview') out = await engine.preview(sb, notice);
    else if (action === 'test') out = await engine.test(sb, notice);
    else if (action === 'send') out = await engine.sendNotice(sb, notice, req.body?.confirmCount);
    else return res.status(400).json({ error: 'Unknown action.' });
    return res.status(out.status).json(out.body);
  };
}

export default createOwnerEaserNoticesHandler();

import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { sendSms } from '../_sms.js';
import { logCron } from './_cron-logger.js';
import { governedSend } from '../_send-governor.js';
import { buildIdentityResumeUrl, OPEN_APPLICATION_STATUSES, refreshIdentityResumeToken } from '../_assembler-onboarding.js';
import { identityStageOwnerWords } from '../_identity-copy.js';
import {
  IDENTITY_FOLLOWUP_DAYS,
  IDENTITY_FOLLOWUP_OWNER_TYPE,
  IDENTITY_FOLLOWUP_TYPE,
  IDENTITY_REMINDER_STAGES,
  IDENTITY_REVIEW_ALERT_MS,
  buildIdentityFollowupEmail,
  buildIdentityFollowupSms,
  identityActivityAnchorMs,
  identityFollowupKey,
  identityFollowupOwnerKey,
  isAwaitingIdentity,
  loadIdentityFollowups,
  loadIdentityProviderRefs,
  readIdentityCheck,
  nextIdentityFollowup,
} from '../_identity-followup.js';
import { identityRestrictedStripe } from '../_identity-outcome.js';
import { recheckHeldStripeIdentity } from '../_identity-recheck.js';

/**
 * GET /api/cron/identity-followup, daily.
 *
 * Applicants who signed the contractor agreement but have not finished the ID
 * check get up to three reminders (1, 3 and 7 days after their last ID
 * activity), by email and by text when they agreed to texts. Each reminder
 * carries the applicant's own link with a fresh expiry: the link VALUE is kept
 * (refreshIdentityResumeToken), so the button in every earlier email keeps
 * working. After the last reminder the owner gets one email so a person can
 * call. Each send is keyed (identity-followup:<profile>:<n>); the count of
 * reminders already sent reads the keys notification_log actually stores
 * (api/_identity-followup.js loadIdentityFollowups). Sends go through the send
 * governor (pace, per-run cap, the platform's daily ceiling).
 *
 * A reminder counts only when a channel actually sent it: a send the
 * notification layer suppressed as already sent is reported as alreadySent,
 * and a due reminder that reached nobody is a failure, so the run logs as an
 * error instead of claiming work it did not do (Article 14). An applicant whose
 * reminder history could not be read gets no reminder that run and is reported
 * as failed; everyone else is still reminded, and owner alerts still go out.
 * A check a new one cannot change (stage under_age) is never reminded.
 *
 * A check Stripe passed and our account-holder rule held (stage
 * held_for_review) is re-checked here (owner, 2026-12-23): Stripe's own result
 * against the CURRENT account name, by the webhook's rule and through its
 * success path (api/_identity-recheck.js). A name corrected since, by the
 * applicant or the owner, clears with no one pressing anything; the applicant
 * gets the ordinary "Your ID is verified" email and nothing else, and a
 * verified profile is never reminded again. Anything else held stays held.
 * Nothing else here marks anyone verified: a session Stripe shows as verified
 * that our profile does not (and did not hold) is reported to the owner, not written.
 */
const PROFILE_SELECT = 'id, role, status, full_name, email, phone, city, zip, application_status, account_closure_status, contractor_agreement_signed_at, identity_verified, id_verification_status, stripe_identity_session_id, stripe_verification_id, identity_resume_token, identity_resume_token_expires_at, sms_consent_at, sms_opted_out_at, created_at';

const delivered = outcome => outcome?.ok === true && !outcome?.suppressed;
const alreadySent = outcome => outcome?.ok === true && outcome?.suppressed === true;

async function alertOwner(profile, { kind, stage, detail }) {
  const words = identityStageOwnerWords(stage);
  return sendEmail({
    to: ownerEmail(),
    subject: `Applicant stuck at the ID check: ${esc(profile.full_name || 'Easer applicant')}`,
    html: `<p><strong>${esc(profile.full_name || 'Applicant')}</strong> (${esc(profile.city || '')} ${esc(profile.zip || '')}) has not finished the ID check.</p>
      <p>${esc(words.sentence)} ${esc(detail || '')}</p>
      <p>Email: ${esc(profile.email || '')}${profile.phone ? ` &middot; Phone: ${esc(profile.phone)}` : ''}</p>
      <p>Signed the contractor agreement ${esc(String(profile.contractor_agreement_signed_at || '').slice(0, 10))}.</p>`,
    meta: { notificationType: IDENTITY_FOLLOWUP_OWNER_TYPE, recipientType: 'owner', notificationKey: identityFollowupOwnerKey(profile.id, kind) },
  });
}

/**
 * Send one due reminder: refresh the applicant's link (same value, new
 * expiry), then email and text it. Returns what the governor needs plus the
 * per-channel outcomes.
 */
export async function sendIdentityReminder(sb, { profile, stage, session, next }, deps = {}) {
  const { token, expiresAt } = await refreshIdentityResumeToken(sb, profile);
  const url = buildIdentityResumeUrl(token);
  const notificationKey = identityFollowupKey(profile.id, next.number);
  const { subject, html } = buildIdentityFollowupEmail({
    fullName: profile.full_name, stage, url, esc, expiresAt, retryCode: session?.last_error?.code || null,
  });
  const emailMessage = {
    to: profile.email, subject, html, replyTo: ownerEmail(),
    meta: { notificationType: IDENTITY_FOLLOWUP_TYPE, recipientType: 'easer', recipientUserId: profile.id, notificationKey, expiresAt },
  };
  const smsMessage = {
    recipient: profile,
    body: buildIdentityFollowupSms({ stage, url }),
    meta: { notificationType: IDENTITY_FOLLOWUP_TYPE, recipientType: 'easer', recipientUserId: profile.id, notificationKey, routine: false, expiresAt },
  };
  // Tests pass their own senders (scripts/test-applicant-id-step.mjs).
  const email = !profile.email ? { ok: false, skipped: 'no_email' }
    : deps.sendEmail ? await deps.sendEmail(emailMessage) : await sendEmail(emailMessage);
  const sms = deps.sendSms ? await deps.sendSms(smsMessage) : await sendSms(smsMessage);
  const sent = delivered(email) || delivered(sms);
  const repeat = !sent && (alreadySent(email) || alreadySent(sms));
  // Queued by the notification layer for a later attempt (the retry worker
  // sends it): not sent yet, and not a failure either.
  const queued = !sent && !repeat && (email?.deferred === true || sms?.deferred === true);
  return {
    ok: sent || repeat,
    suppressed: repeat,
    deferred: queued,
    status: email?.status,
    error: sent || repeat || queued ? null : String(email?.skipped || email?.error || 'email not sent') + ' / ' + String(sms?.skipped || sms?.error || 'text not sent'),
    email,
    sms,
  };
}

export const emptyIdentityFollowupResult = () => ({ checked: 0, reminded: 0, alreadySent: [], deferred: [], ownerAlerts: 0, recheckVerified: [], skipped: [], failed: [], governor: null });

/**
 * One run. Fills and returns options.result (what the handler reports); throws
 * only when the applicant list itself cannot be read. deps (tests): recheck,
 * sendReminder, alertOwner. Sends always go through the send governor.
 */
export async function runIdentityFollowup(sb, options = {}, deps = {}) {
  const { stripe = null, restrictedStripe = null } = options;
  const recheck = deps.recheck || recheckHeldStripeIdentity;
  const sendReminder = deps.sendReminder || sendIdentityReminder;
  const alert = deps.alertOwner || alertOwner;
  const result = options.result || emptyIdentityFollowupResult();
  const { data: profiles, error } = await sb.from('profiles')
    .select(PROFILE_SELECT)
    .eq('role', 'assembler')
    .in('application_status', OPEN_APPLICATION_STATUSES)
    .not('contractor_agreement_signed_at', 'is', null)
    .or('identity_verified.is.null,identity_verified.eq.false');
  if (error) throw error;

  const awaiting = (profiles || []).filter(isAwaitingIdentity);
  const personaRefs = await loadIdentityProviderRefs(sb, awaiting.map(p => p.id));
  const followups = await loadIdentityFollowups(sb, awaiting.map(p => p.id));
  const due = [];
  for (const base of awaiting) {
    const profile = { ...base, ...(personaRefs.get(base.id) || {}) };
    result.checked += 1;
    try {
      const { session, inquiry, stage } = await readIdentityCheck(profile, { stripe });
      if (stage === 'unknown') { result.skipped.push({ id: profile.id, stage }); continue; }
      if (stage === 'held_for_review') {
        // The self-heal: the webhook's rule on Stripe's result with today's name.
        const again = await recheck(sb, { profile, stripe, restrictedStripe, via: 'daily_recheck' });
        if (again.outcome === 'verified') { result.recheckVerified.push(profile.id); continue; }
        if (again.outcome === 'unreadable') {
          result.failed.push({ id: profile.id, error: String(`held ID not re-checked: ${again.error || 'unreadable'}`).slice(0, 200) });
          continue;
        }
        result.skipped.push({ id: profile.id, stage, recheck: again.outcome, ...(again.reason ? { reason: again.reason } : {}) });
        continue;
      }
      if (stage === 'in_review') {
        const createdMs = Number.isFinite(session?.created) ? session.created * 1000 : NaN;
        if (Number.isFinite(createdMs) && Date.now() - createdMs > IDENTITY_REVIEW_ALERT_MS) {
          const sent = await alert(profile, { kind: `in_review:${session.id}`, stage, detail: 'It has been processing for more than 48 hours.' });
          if (delivered(sent)) result.ownerAlerts += 1;
        }
        result.skipped.push({ id: profile.id, stage });
        continue;
      }
      if (stage === 'verified_unrecorded') {
        const provider = profile.identity_provider === 'persona' ? 'Persona' : 'Stripe';
        const sent = await alert(profile, { kind: 'verified_unrecorded', stage, detail: `${provider} shows this ID check verified. Check the ${provider} webhook before approving.` });
        if (delivered(sent)) result.ownerAlerts += 1;
        continue;
      }
      if (!IDENTITY_REMINDER_STAGES.includes(stage)) { result.skipped.push({ id: profile.id, stage }); continue; }

      // Which reminders went out decides which is next: unread is never zero.
      const history = followups.get(profile.id);
      if (!history || history.unreadable) {
        result.failed.push({ id: profile.id, error: String(history?.error || 'reminder history not read').slice(0, 200) });
        continue;
      }
      const { count: sentCount, lastSentMs } = history;
      const next = nextIdentityFollowup({ anchorMs: identityActivityAnchorMs(profile, session, inquiry), sentCount, lastSentMs, nowMs: Date.now() });
      if (!next) { result.skipped.push({ id: profile.id, stage, why: sentCount >= IDENTITY_FOLLOWUP_DAYS.length ? 'reminders_done' : 'not_due' }); continue; }
      due.push({ profile, stage, session, next });
    } catch (err) {
      result.failed.push({ id: profile.id, error: String(err?.message || err).slice(0, 200) });
    }
  }

  const outcomes = new Map();
  result.governor = await governedSend(due, async (item) => {
    let outcome;
    try {
      outcome = await sendReminder(sb, item);
    } catch (error) {
      // The link could not be refreshed: nothing was sent, and the reason is kept.
      outcome = { ok: false, error: `link not refreshed: ${error?.message || error}` };
    }
    outcomes.set(item.profile.id, outcome);
    return outcome;
  }, { sb, label: 'identity-followup', maxPerRun: 50 });

  for (const item of due) {
    const outcome = outcomes.get(item.profile.id);
    if (!outcome) { result.failed.push({ id: item.profile.id, error: `not sent: ${result.governor.stoppedBy || 'not attempted'}` }); continue; }
    if (outcome.ok && !outcome.suppressed) {
      result.reminded += 1;
      if (item.next.isLast) {
        const sent = await alert(item.profile, { kind: 'reminders_done', stage: item.stage, detail: 'All three reminders went out (days 1, 3 and 7). A call may get this finished.' });
        if (delivered(sent)) result.ownerAlerts += 1;
      }
    } else if (outcome.suppressed) {
      result.alreadySent.push({ id: item.profile.id, number: item.next.number });
    } else if (outcome.deferred) {
      result.deferred.push({ id: item.profile.id, number: item.next.number });
    } else {
      result.failed.push({ id: item.profile.id, error: String(outcome.error || 'not sent').slice(0, 200) });
    }
  }
  return result;
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const startedAt = Date.now();
  const sb = getSupabase();
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  const result = emptyIdentityFollowupResult();
  try {
    await runIdentityFollowup(sb, { stripe, restrictedStripe: identityRestrictedStripe(), result });
    await logCron('identity-followup', { status: result.failed.length ? 'error' : 'ok', records: result.reminded + result.ownerAlerts + result.recheckVerified.length, duration: Date.now() - startedAt, errorText: result.failed.length ? JSON.stringify(result.failed).slice(0, 500) : null });
    return res.status(200).json(result);
  } catch (err) {
    await logCron('identity-followup', { error: String(err?.message || err), duration: Date.now() - startedAt });
    return res.status(500).json({ error: 'Identity follow-up failed', ...result });
  }
}

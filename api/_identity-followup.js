/**
 * Identity follow-up for Easer applicants (owner, 2026-11-20: "easers seem to
 * stop at identity verification").
 *
 * Production, 2026-11-20: of the open applicants, two had signed the contractor
 * agreement and never opened the ID check, and two had started it and quit.
 * Stripe marks a quit session `requires_input` with last_error `abandoned` but
 * sends no webhook for it, so the profile kept saying `pending`, nobody was told,
 * and the only link the applicant ever got (in the application email) expired
 * after 72 hours. This module decides, from the profile and Stripe's own session
 * status, who is waiting on the ID step, when the next reminder is due, how many
 * went out, and what the owner sees. It never changes verification state: only
 * Stripe's verified webhook does that, and the re-check of a held check
 * (api/_identity-recheck.js), which runs the webhook's rule on Stripe's result.
 *
 * Owner, 2026-12-21: the reminder counter never counted. notification_log keeps
 * sha256(channel:recipient:key) (api/_notification-policy.js), and the counter
 * looked for the raw key text, so every run found reminder #1 due, its send was
 * suppressed as already sent, and #2, #3 and the owner alert never went out.
 * The counter now computes the stored keys itself (identityFollowupDeliveryKeys).
 */
import { OPEN_APPLICATION_STATUSES } from './_assembler-onboarding.js';
import { notificationDeliveryKey, NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';
import { personaFollowupStage, retrievePersonaInquiry } from './_persona.js';
import {
  IDENTITY_BUTTON_LABEL,
  identityButtonHtml,
  identityHoldOwnerWords,
  identityLinkExpiryLine,
  identityNeedsLine,
  identityRetryReason,
  identityStageOwnerWords,
  isFinalIdentityCode,
  USE_ID_NAME_REASONS,
} from './_identity-copy.js';
import { identityRestrictedStripe, loadIdentityHold, readStripeHoldReason } from './_identity-outcome.js';

/** Reminders go out this many days after the applicant's last ID activity. */
export const IDENTITY_FOLLOWUP_DAYS = Object.freeze([1, 3, 7]);
export const IDENTITY_FOLLOWUP_TYPE = 'identity_resume_followup';
export const IDENTITY_FOLLOWUP_OWNER_TYPE = 'identity_followup_owner';
/** A check Stripe is still processing after this long goes to the owner once. */
export const IDENTITY_REVIEW_ALERT_MS = 48 * 60 * 60 * 1000;
/** The channels a reminder goes out on, each with its own stored key. */
export const IDENTITY_FOLLOWUP_CHANNELS = Object.freeze(['email', 'sms']);

/** The reminder cron's daily run, in UTC (vercel.json: "17 15 * * *"). */
export const IDENTITY_FOLLOWUP_CRON_UTC = Object.freeze({ hour: 15, minute: 17 });

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The first cron run at or after `ms`: a reminder that becomes due at 9:00
 * goes out at the 15:17 UTC run, so the owner is shown that moment, not 9:00.
 */
export function nextIdentityFollowupRunMs(ms) {
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  let run = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), IDENTITY_FOLLOWUP_CRON_UTC.hour, IDENTITY_FOLLOWUP_CRON_UTC.minute);
  if (run < ms) run += DAY_MS;
  return run;
}

/**
 * The scheduled cron run that a moment belongs to: the latest 15:17 UTC at or
 * before `ms`. A reminder sent at 15:17:28 belongs to the 15:17 run.
 */
export function identityFollowupRunAtOrBeforeMs(ms) {
  if (!Number.isFinite(ms)) return null;
  const run = nextIdentityFollowupRunMs(ms);
  return run > ms ? run - DAY_MS : run;
}
const INACTIVE_ACCOUNT_STATUSES = new Set(['rejected', 'suspended', 'archived', 'deactivated']);

/** Is this profile an open applicant whose application waits on the ID step? */
export function isAwaitingIdentity(profile = {}) {
  if (!profile || profile.role && profile.role !== 'assembler') return false;
  if (profile.identity_verified === true) return false;
  if (profile.account_closure_status) return false;
  if (INACTIVE_ACCOUNT_STATUSES.has(String(profile.status || '').trim().toLowerCase())) return false;
  if (!profile.contractor_agreement_signed_at) return false;
  const status = String(profile.application_status || '').trim().toLowerCase();
  return OPEN_APPLICATION_STATUSES.includes(status);
}

/**
 * Where the applicant is, from Stripe's answer (Rule 5: Stripe is the truth for
 * the session). `session` is the retrieved VerificationSession or null.
 *   not_started           no session was ever opened
 *   started_not_finished  requires_input with no error or `abandoned`, or canceled
 *   check_failed          requires_input with any other error: the check finished and did not pass
 *   under_age             requires_input with a code a new check cannot change (under the age
 *                         of majority, api/_identity-copy.js IDENTITY_FINAL_CODES): final, never reminded
 *   in_review             Stripe is still processing the documents
 *   held_for_review       Stripe passed it, our account-holder rule held it for the owner
 *   verified_unrecorded   Stripe verified it but our profile does not say so
 *   unknown               the session could not be read; do nothing
 */
export function identityFollowupStage(profile = {}, session = null, { sessionLookupFailed = false, inquiry = null } = {}) {
  // Persona holds the check (migration 133): its inquiry status is the truth.
  if (profile.identity_provider === 'persona' && profile.persona_inquiry_id) {
    if (sessionLookupFailed || !inquiry) return 'unknown';
    const personaStage = personaFollowupStage(inquiry.status);
    return personaStage === 'verified_unrecorded' && profile.id_verification_status === 'failed' ? 'held_for_review' : personaStage;
  }
  const sessionId = profile.stripe_identity_session_id || profile.stripe_verification_id || null;
  if (!sessionId) return 'not_started';
  if (sessionLookupFailed || !session) return 'unknown';
  // A passed check on a profile marked failed is an ID held for the owner (name or
  // age did not establish the account holder, api/_identity-outcome.js), not a lost webhook.
  if (session.status === 'verified') return profile.id_verification_status === 'failed' ? 'held_for_review' : 'verified_unrecorded';
  if (session.status === 'processing') return 'in_review';
  if (session.status === 'requires_input') {
    const code = String(session.last_error?.code || '').trim();
    if (isFinalIdentityCode(code)) return 'under_age';
    return code && code !== 'abandoned' ? 'check_failed' : 'started_not_finished';
  }
  if (session.status === 'canceled') return 'started_not_finished';
  return 'unknown';
}

/**
 * Persona references (migration 133), read with their own query so the
 * follow-up keeps working on Stripe before the columns exist.
 */
export async function loadIdentityProviderRefs(sb, ids = []) {
  if (!ids.length) return new Map();
  try {
    const { data, error } = await sb.from('profiles').select('id, identity_provider, persona_inquiry_id').in('id', ids);
    if (error) return new Map();
    return new Map((data || []).map(row => [row.id, row]));
  } catch {
    return new Map();
  }
}

/**
 * Ask the provider about the profile's current check: { session, inquiry, stage }.
 * Read-only (a retrieve). `stripe` is a Stripe client or null; a check that
 * cannot be read is stage 'unknown', never a guess.
 */
export async function readIdentityCheck(profile = {}, { stripe = null, retrieveInquiry = retrievePersonaInquiry } = {}) {
  let session = null;
  let inquiry = null;
  let sessionLookupFailed = false;
  if (profile.identity_provider === 'persona' && profile.persona_inquiry_id) {
    try { inquiry = await retrieveInquiry(profile.persona_inquiry_id); }
    catch { sessionLookupFailed = true; }
  } else {
    const sessionId = profile.stripe_identity_session_id || profile.stripe_verification_id;
    if (sessionId) {
      if (!stripe) sessionLookupFailed = true;
      else {
        try { session = await stripe.identity.verificationSessions.retrieve(sessionId); }
        catch { sessionLookupFailed = true; }
      }
    }
  }
  return { session, inquiry, stage: identityFollowupStage(profile, session, { sessionLookupFailed, inquiry }) };
}

/** Stages in which the applicant has something to do, and gets reminded (never under_age: a retry cannot change it). */
export const IDENTITY_REMINDER_STAGES = Object.freeze(['not_started', 'started_not_finished', 'check_failed']);

/** Latest moment the applicant did something on the ID step (ms). */
export function identityActivityAnchorMs(profile = {}, session = null, inquiry = null) {
  const times = [Date.parse(profile.contractor_agreement_signed_at || '')];
  if (session && Number.isFinite(session.created)) times.push(session.created * 1000);
  if (inquiry && inquiry.createdAt) times.push(Date.parse(inquiry.createdAt));
  const valid = times.filter(Number.isFinite);
  return valid.length ? Math.max(...valid) : NaN;
}

/** When the next reminder becomes due (ms), or null when none is left. */
export function identityFollowupDueAt({ anchorMs, sentCount = 0, lastSentMs = null } = {}) {
  if (!Number.isFinite(anchorMs) || sentCount >= IDENTITY_FOLLOWUP_DAYS.length) return null;
  let dueAt = anchorMs + IDENTITY_FOLLOWUP_DAYS[sentCount] * DAY_MS;
  if (sentCount > 0 && Number.isFinite(lastSentMs)) {
    const gapDays = IDENTITY_FOLLOWUP_DAYS[sentCount] - IDENTITY_FOLLOWUP_DAYS[sentCount - 1];
    // The gap is counted in daily runs, from the run that sent the previous
    // reminder, not from its send time. The send lands seconds after the run
    // starts, so counting from it made the next run, exactly the planned days
    // later, start a few seconds short and push every reminder back a day
    // (2026-12-23: #2 went out 15:17:28; #3 would have waited until day 8).
    dueAt = Math.max(dueAt, identityFollowupRunAtOrBeforeMs(lastSentMs) + gapDays * DAY_MS);
  }
  return dueAt;
}

/**
 * Next reminder due, or null. `sentCount` is how many follow-ups this applicant
 * already received and `lastSentMs` when the latest one went out. Each reminder
 * is due IDENTITY_FOLLOWUP_DAYS[n] days after the anchor AND no sooner than the
 * planned gap after the previous reminder (2 days, then 4). Without the gap, an
 * applicant who stalled weeks ago is past every date at once and would get three
 * reminders on three days running. Nothing goes out after the last one.
 */
export function nextIdentityFollowup({ anchorMs, sentCount = 0, nowMs = Date.now(), lastSentMs = null } = {}) {
  const dueAt = identityFollowupDueAt({ anchorMs, sentCount, lastSentMs });
  if (dueAt === null || nowMs < dueAt) return null;
  return { number: sentCount + 1, isLast: sentCount + 1 === IDENTITY_FOLLOWUP_DAYS.length };
}

export const identityFollowupKey = (profileId, number) => `identity-followup:${profileId}:${number}`;
/** One owner alert per kind: 'reminders_done', 'verified_unrecorded', 'in_review:<session>'. */
export const identityFollowupOwnerKey = (profileId, kind) => `identity-followup-owner:${profileId}:${kind}`;

/**
 * The keys notification_log actually stores for this applicant's reminders:
 * sha256(channel:user:<id>:identity-followup:<id>:<n>), the same function the
 * sender uses (api/_notification-policy.js notificationDeliveryKey).
 * [{ key, number, channel }]
 */
export function identityFollowupDeliveryKeys(profileId) {
  const keys = [];
  for (let number = 1; number <= IDENTITY_FOLLOWUP_DAYS.length; number += 1) {
    for (const channel of IDENTITY_FOLLOWUP_CHANNELS) {
      keys.push({ key: notificationDeliveryKey(channel, `user:${profileId}`, identityFollowupKey(profileId, number)), number, channel });
    }
  }
  return keys;
}

const SENT = new Set(NOTIFICATION_SUCCESS_STATUSES);

/**
 * From notification_log rows, the reminders this applicant actually received:
 * { count, lastSentMs, reminders: [{ number, at, email, sms, sent }] }. A
 * reminder counts when any channel reached the provider. Rows that are not this
 * applicant's reminder keys are ignored.
 */
export function countIdentityFollowups(rows = [], profileId) {
  const byKey = new Map(identityFollowupDeliveryKeys(profileId).map(entry => [entry.key, entry]));
  const reminders = new Map();
  for (const row of rows || []) {
    const entry = byKey.get(String(row?.notification_key || ''));
    if (!entry) continue;
    const item = reminders.get(entry.number) || { number: entry.number, at: null, email: null, sms: null, sent: false };
    item[entry.channel] = row.status || null;
    if (SENT.has(row.status)) {
      item.sent = true;
      const at = Date.parse(row.provider_accepted_at || row.sent_at || '');
      if (Number.isFinite(at) && (item.at === null || at > Date.parse(item.at))) item.at = new Date(at).toISOString();
    }
    reminders.set(entry.number, item);
  }
  const list = [...reminders.values()].sort((a, b) => a.number - b.number);
  const sent = list.filter(item => item.sent);
  let lastSentMs = null;
  for (const item of sent) {
    const at = Date.parse(item.at || '');
    if (Number.isFinite(at) && (lastSentMs === null || at > lastSentMs)) lastSentMs = at;
  }
  return { count: sent.length, lastSentMs, reminders: list };
}

/** Applicants per reminder-history read: a few UUIDs keep the request small at any number waiting. */
export const IDENTITY_FOLLOWUP_READ_CHUNK = 50;

/**
 * Reminder history for many applicants: Map(profileId -> countIdentityFollowups
 * result). Read by person (recipient_user_id, which every reminder row carries),
 * IDENTITY_FOLLOWUP_READ_CHUNK applicants per request, and matched to the stored
 * keys in memory. Six 64-character keys per applicant in one URL broke the read
 * at about 37 applicants waiting (2026-12-22, measured read-only).
 * A read that fails marks only its own applicants { unreadable: true, error,
 * count: null }; the caller skips them and says so, never counting them as zero.
 */
export async function loadIdentityFollowups(sb, profileIds = [], { chunkSize = IDENTITY_FOLLOWUP_READ_CHUNK } = {}) {
  const ids = [...new Set((profileIds || []).filter(Boolean))];
  const result = new Map();
  const size = Math.max(1, Number(chunkSize) || IDENTITY_FOLLOWUP_READ_CHUNK);
  for (let start = 0; start < ids.length; start += size) {
    const chunk = ids.slice(start, start + size);
    let rows = null;
    let failure = null;
    try {
      const { data, error } = await sb.from('notification_log')
        .select('notification_key, recipient_user_id, channel, status, sent_at, provider_accepted_at')
        .eq('notification_type', IDENTITY_FOLLOWUP_TYPE)
        .in('recipient_user_id', chunk);
      if (error) failure = error.message || String(error);
      else rows = data || [];
    } catch (readError) {
      failure = readError?.message || String(readError);
    }
    for (const id of chunk) {
      result.set(id, failure
        ? { count: null, lastSentMs: null, reminders: [], unreadable: true, error: `Identity reminder history unavailable: ${failure}` }
        : countIdentityFollowups(rows, id));
    }
  }
  return result;
}

/**
 * The owner's view of one applicant's ID step, decided here and only rendered
 * by the dashboard (Article 4): the stage from Stripe, the reminders that went
 * out, when the next is due and until when their link works.
 */
export function identityFollowupVerdict({ profile = {}, stage, session = null, inquiry = null, followups = null, holdReason = null, nowMs = Date.now() } = {}) {
  const words = identityStageOwnerWords(stage);
  // A held check is worded by the reason it is held (never "correct the name"
  // for an ID under the minimum age); an unread reason gets neutral words.
  const hold = stage === 'held_for_review' ? identityHoldOwnerWords(holdReason) : null;
  // Reminder history that could not be read is said, never counted as zero.
  const historyUnread = !followups || followups.unreadable === true;
  const counted = historyUnread ? { count: 0, lastSentMs: null, reminders: [] } : followups;
  const remindable = IDENTITY_REMINDER_STAGES.includes(stage) && isAwaitingIdentity(profile);
  const dueAt = remindable && !historyUnread
    ? identityFollowupDueAt({ anchorMs: identityActivityAnchorMs(profile, session, inquiry), sentCount: counted.count, lastSentMs: counted.lastSentMs })
    : null;
  const linkMs = Date.parse(profile.identity_resume_token_expires_at || '');
  const ownerAction = hold
    ? hold.action
    : words.action
      ? words.action
      : stage === 'verified_unrecorded'
        ? 'Check the ID webhook before approving.'
        : remindable && !historyUnread && counted.count >= IDENTITY_FOLLOWUP_DAYS.length
          ? 'All three reminders went out. A call may get this finished.'
          : null;
  return {
    stage,
    label: words.label,
    sentence: hold ? hold.sentence : words.sentence,
    holdReason: hold ? hold.reason : null,
    // The owner's Use the name on the ID (api/_identity-recheck.js): only
    // where the name on the ID was read and the person may be the account holder.
    canUseIdName: !!hold && USE_ID_NAME_REASONS.includes(hold.reason),
    startedAt: session && Number.isFinite(session.created) ? new Date(session.created * 1000).toISOString() : null,
    retryReason: stage === 'check_failed' || stage === 'under_age' ? identityRetryReason(session?.last_error?.code) : null,
    // The applicant has something to do and is reminded (not when we are checking).
    remindable,
    remindersSent: historyUnread ? null : counted.count,
    remindersTotal: IDENTITY_FOLLOWUP_DAYS.length,
    lastReminderAt: Number.isFinite(counted.lastSentMs) ? new Date(counted.lastSentMs).toISOString() : null,
    reminders: counted.reminders,
    nextReminderAt: dueAt === null ? null : new Date(nextIdentityFollowupRunMs(Math.max(dueAt, nowMs))).toISOString(),
    linkWorksUntil: Number.isFinite(linkMs) && linkMs > nowMs ? new Date(linkMs).toISOString() : null,
    ownerAction,
  };
}

function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || 'there';
}

/**
 * Where every open applicant stands on the ID step, for the owner's Easers
 * list: Map(profileId -> identityFollowupVerdict). Only applicants still
 * waiting on the ID (isAwaitingIdentity) are read; the provider is asked
 * read-only, a few at a time, and a failed read is the 'unknown' stage, never
 * a guess. The reminder history comes from the same counter the cron uses.
 */
export async function loadIdentitySteps(sb, profiles = [], { stripe = null, restrictedStripe = identityRestrictedStripe(), retrieveInquiry = retrievePersonaInquiry, readHoldReason = readStripeHoldReason, nowMs = Date.now(), concurrency = 6 } = {}) {
  const waiting = (profiles || []).filter(isAwaitingIdentity);
  const steps = new Map();
  if (!waiting.length) return steps;
  const ids = waiting.map(profile => profile.id);
  const [refs, followups] = await Promise.all([
    loadIdentityProviderRefs(sb, ids),
    loadIdentityFollowups(sb, ids).catch(error => {
      console.error('identity steps: reminder history unavailable:', error?.message || error);
      return null;
    }),
  ]);
  let next = 0;
  async function worker() {
    while (next < waiting.length) {
      const profile = { ...waiting[next], ...(refs.get(waiting[next].id) || {}) };
      next += 1;
      const check = await readIdentityCheck(profile, { stripe, retrieveInquiry });
      const verdict = identityFollowupVerdict({
        profile,
        stage: check.stage,
        session: check.session,
        inquiry: check.inquiry,
        // null (the read failed) or { unreadable } is said, not shown as zero.
        followups: followups ? followups.get(profile.id) || null : null,
        holdReason: await heldCheckReason(check, profile, { sb, stripe, restrictedStripe, readHoldReason }),
        nowMs,
      });
      steps.set(profile.id, verdict);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, waiting.length) }, worker));
  return steps;
}

/**
 * Why a held Stripe check is held, read again from Stripe the way the webhook
 * read it against the current account name (api/_identity-outcome.js
 * readStripeHoldReason; only the reason leaves), with the hold's own record
 * (an ID held as under the minimum age stays that). 'name_now_matches' when
 * the name was corrected since. restrictedStripe is the key the daily re-check
 * reads the date of birth with, so "now matches" (and its promise that the
 * re-check clears it) is never said of an ID that re-check would hold for its
 * age. null for a check that is not held, a Persona check, or a read that
 * failed: the owner then gets neutral words, never a guessed reason.
 */
async function heldCheckReason(check, profile, { sb, stripe, restrictedStripe = null, readHoldReason }) {
  if (check?.stage !== 'held_for_review' || !check.session?.id || !stripe) return null;
  try {
    const recordedHold = sb ? await loadIdentityHold(sb, profile.id) : undefined;
    return await readHoldReason(stripe, check.session.id, profile.full_name, { recordedHold, restrictedStripe });
  } catch {
    return null;
  }
}

/** A passed ID held for the owner's decision this long becomes a Live Ops alert. */
export const IDENTITY_HELD_ALERT_MS = 24 * 60 * 60 * 1000;

/**
 * Live Ops: applicants whose ID check passed but is held for the owner (the ID
 * did not establish the account holder) for more than a day (owner,
 * 2026-12-21: one applicant waited 29 days with nothing on any screen). Only
 * profiles the hold marks (id_verification_status 'failed', still open) are
 * read, and the provider decides whether it is a hold (Rule 5): a check that
 * did not pass is the applicant's to retry and is reminded, not alerted.
 * Returns { ok, alerts } or { ok: false, error }.
 */
export async function loadHeldIdentityAlerts(sb, { stripe = null, restrictedStripe = identityRestrictedStripe(), retrieveInquiry = retrievePersonaInquiry, readHoldReason = readStripeHoldReason, nowMs = Date.now() } = {}) {
  const { data, error } = await sb.from('profiles')
    .select('id, role, full_name, status, application_status, account_closure_status, contractor_agreement_signed_at, identity_verified, id_verification_status, stripe_identity_session_id, stripe_verification_id')
    .eq('role', 'assembler')
    .in('application_status', OPEN_APPLICATION_STATUSES)
    .eq('id_verification_status', 'failed');
  if (error) return { ok: false, error: `Held ID checks could not be read: ${error.message || error}` };
  const candidates = (data || []).filter(isAwaitingIdentity);
  if (!candidates.length) return { ok: true, alerts: [] };
  const refs = await loadIdentityProviderRefs(sb, candidates.map(profile => profile.id));
  const alerts = [];
  let unreadable = 0;
  for (const base of candidates) {
    const profile = { ...base, ...(refs.get(base.id) || {}) };
    const check = await readIdentityCheck(profile, { stripe, retrieveInquiry });
    if (check.stage === 'unknown') { unreadable += 1; continue; }
    if (check.stage !== 'held_for_review') continue;
    const sinceMs = check.session && Number.isFinite(check.session.created)
      ? check.session.created * 1000
      : Date.parse(check.inquiry?.createdAt || '');
    if (Number.isFinite(sinceMs) && nowMs - sinceMs < IDENTITY_HELD_ALERT_MS) continue;
    const since = Number.isFinite(sinceMs)
      ? ` since ${new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }).format(new Date(sinceMs))}`
      : '';
    // Worded by the reason it is held: an ID under the minimum age is rejected,
    // never offered Mark ID Verified; an unread reason gets neutral words.
    const words = identityHoldOwnerWords(await heldCheckReason(check, profile, { sb, stripe, restrictedStripe, readHoldReason }));
    alerts.push({
      type: 'identity_held',
      severity: 'high',
      ref: '',
      bookingId: '',
      message: `${profile.full_name || 'An applicant'}: the ID check passed but is held for you${since}. ${words.fact} ${words.action} Open Easers, Waiting on ID.`,
      holdReason: words.reason,
      action: null,
    });
  }
  if (unreadable) {
    return { ok: false, alerts, error: `${unreadable} held ID check${unreadable === 1 ? '' : 's'} could not be read from the provider.` };
  }
  return { ok: true, alerts };
}

/**
 * Applicant reminder email: the fact and the action (seat 15: no processor
 * names, no reasons). The wording differs for a check never opened, one
 * started and left, and one that finished and did not pass.
 */
export function buildIdentityFollowupEmail({ fullName, stage, url, esc, expiresAt = null, retryCode = null }) {
  const started = stage === 'started_not_finished';
  const failed = stage === 'check_failed';
  const subject = failed ? 'Please verify your ID again' : started ? 'Finish your ID verification' : 'Next step: verify your ID';
  const lead = failed
    ? `Your ID check did not go through. ${identityRetryReason(retryCode)}`
    : started
      ? 'Your ID check was not finished. You can start it again below.'
      : 'Your Easer application is waiting for you to verify your ID.';
  const expiry = identityLinkExpiryLine(expiresAt);
  const html = `
    <p style="margin:0 0 14px;font-size:15px;color:#1f2933">Hi ${esc(firstName(fullName))},</p>
    <p style="margin:0 0 12px;font-size:15px;color:#1f2933;line-height:1.6">${esc(lead)}</p>
    <p style="margin:0 0 18px;font-size:14px;color:#52606d;line-height:1.6">${esc(identityNeedsLine())}</p>
    ${identityButtonHtml(url, esc, IDENTITY_BUTTON_LABEL)}
    ${expiry ? `<p style="margin:0 0 6px;font-size:13px;color:#52606d">${esc(expiry)}</p>` : ''}`;
  return { subject, html };
}

export function buildIdentityFollowupSms({ stage, url }) {
  if (stage === 'check_failed') return `AssembleAtEase: your ID check did not go through. Try again here: ${url}`;
  return stage === 'started_not_finished'
    ? `AssembleAtEase: your ID check was not finished. Start again here: ${url}`
    : `AssembleAtEase: verify your ID to finish your Easer application. It takes about 5 minutes: ${url}`;
}

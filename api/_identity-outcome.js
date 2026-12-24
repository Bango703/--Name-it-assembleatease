/**
 * What happens when an identity provider says an Easer applicant passed, or
 * must try again. ONE place for both providers (Stripe Identity through
 * api/assembler/stripe-webhook.js, Persona through api/webhook/persona.js), so
 * the profile fields and the emails can never differ by provider (Article 3).
 * A provider's signed webhook calls these, and so does the re-check of a held
 * Stripe check (api/_identity-recheck.js), which reads Stripe's own result and
 * runs the same rule. Nothing in the browser can.
 *
 * Every pass and every hold leaves an activity_logs row (IDENTITY_EVENT), so
 * the owner's record can say who verified an ID (the check, a re-check after a
 * hold, or the owner by Mark ID Verified) and whether our 18+ rule saw a date
 * of birth. Stripe itself does not verify anyone under the age of majority
 * (last_error.code under_supported_age), so a Stripe pass is never described
 * as an unconfirmed age.
 */
import Stripe from 'stripe';
import { sendEmail, ownerEmail, esc } from './_email.js';
import { buildIdentityResumeUrl, refreshIdentityResumeToken, updateProfileRequired } from './_assembler-onboarding.js';
import { logActivity } from './booking/_activity.js';
import { normalizePersonName } from './_person-name.js';
import {
  IDENTITY_AGE_SENTENCE,
  IDENTITY_BUTTON_LABEL,
  identityHoldOwnerWords,
  identityLinkExpiryLine,
  identityNeedsLine,
  identityRetryReason,
  isFinalIdentityCode,
  MINIMUM_EASER_AGE,
} from './_identity-copy.js';

const LOGO = 'https://www.assembleatease.com/images/logo.jpg';

// ── Whose ID is it? (owner, 2026-11-22) ─────────────────────────────────────
// The provider proves the ID is genuine and the selfie is the person holding it.
// It does not prove that person is the account holder: the owner verified an
// account whose name did not match his ID. These rules decide that, for both
// providers, before anyone is marked verified.

// The age lives with the words that state it (api/_identity-copy.js), one value for both.
export { MINIMUM_EASER_AGE };
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

/** Lowercase name words without accents, apostrophes, punctuation or suffixes. */
export function nameTokens(value) {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z]+/g, ' ')
    .split(' ')
    .filter((t) => t && !NAME_SUFFIXES.has(t));
}

/**
 * The account name belongs to the person on the ID: its first word is one of the
 * ID's first names and its last word is one of the ID's last names. Middle
 * names, accents, hyphens, suffixes and compound surnames (Garcia Lopez) pass;
 * a different person, or a nickname (Mike for Michael), goes to the owner.
 */
export function identityNameMatches(accountName, { firstName, lastName } = {}) {
  const account = nameTokens(accountName);
  const first = nameTokens(firstName);
  const last = nameTokens(lastName);
  if (account.length < 2 || !first.length || !last.length) return false;
  return first.includes(account[0]) && last.includes(account[account.length - 1]);
}

/** Whole years from a { year, month, day } date of birth, or null. */
export function identityAgeYears(dob, now = new Date()) {
  const year = Number(dob?.year); const month = Number(dob?.month); const day = Number(dob?.day);
  if (!year || !month || !day) return null;
  let age = now.getUTCFullYear() - year;
  const beforeBirthday = now.getUTCMonth() + 1 < month || (now.getUTCMonth() + 1 === month && now.getUTCDate() < day);
  if (beforeBirthday) age -= 1;
  return age;
}

/**
 * Whether a passed ID check may mark this account verified. `document` is what
 * the provider read off the ID: { firstName, lastName, dob }.
 * Returns { ok: true } or { ok: false, reason, documentName }.
 * A date of birth under the minimum age is decided first: no name can make
 * that ID pass, so a name problem must never hide it (once Stripe stops
 * returning the date of birth, the hold's record is all a re-check has).
 */
export function identityDocumentCheck(accountName, document = {}, now = new Date()) {
  const documentName = [document.firstName, document.lastName].filter(Boolean).join(' ').trim();
  const age = identityAgeYears(document.dob, now);
  if (age !== null && age < MINIMUM_EASER_AGE) return { ok: false, reason: 'under_minimum_age', documentName };
  if (!document.firstName || !document.lastName) return { ok: false, reason: 'name_unreadable', documentName };
  if (!identityNameMatches(accountName, document)) return { ok: false, reason: 'name_mismatch', documentName };
  // ageChecked: our 18+ rule saw a date of birth. Without one the check passes
  // on the provider's own answer and the name, and the record says which.
  return { ok: true, documentName, ageChecked: age !== null };
}

/**
 * The legal name on the ID, every first and last name, in ordinary
 * capitalisation (api/_person-name.js: "DANIEL ANDRES" "ROJAS PENA" becomes
 * "Daniel Andres Rojas Pena"). Each part is normalised on its own, so a part
 * in capitals is fixed even when the other is already mixed case. '' when
 * either part was not read.
 */
export function identityLegalName(document = {}) {
  const first = String(document.firstName || '').trim();
  const last = String(document.lastName || '').trim();
  if (!first || !last) return '';
  return `${normalizePersonName(first)} ${normalizePersonName(last)}`;
}

// ── What Stripe read off the ID ─────────────────────────────────────────────
// Names come back to the platform key (verified_outputs). The date of birth is
// sensitive: Stripe returns it only to a restricted key with the Identity
// Verification Results and Recent Detailed Verification Results permissions,
// and only for 48 hours after the check (docs.stripe.com/identity/access-verification-results).
// Measured 2026-12-23: the platform key got a 403 asking for a restricted key.

/** The env var holding that restricted key. Unset: our 18+ rule sees no date of birth (Stripe's own age-of-majority refusal still applies). */
export const IDENTITY_RESTRICTED_KEY_ENV = 'STRIPE_IDENTITY_RESTRICTED_KEY';

/** Whether the date of birth was read: 'read', 'no_restricted_key' (the env var is unset), 'unreadable' (set, nothing came back). */
export const IDENTITY_AGE_READ = Object.freeze({
  READ: 'read',
  NO_KEY: 'no_restricted_key',
  UNREADABLE: 'unreadable',
});

/** A Stripe client on the restricted key, or null when it is not set. */
export function identityRestrictedStripe(env = process.env, StripeClient = Stripe) {
  const key = String(env?.[IDENTITY_RESTRICTED_KEY_ENV] || '').trim();
  return key ? new StripeClient(key, { timeout: 8000, maxNetworkRetries: 1 }) : null;
}

/**
 * Stripe's session and what it read off the ID:
 * { session, document: { firstName, lastName, dob }, ageRead }.
 * A failed names read throws (the webhook then lets Stripe retry). A failed
 * date-of-birth read never blocks anyone: ageRead says it was not read. The
 * date of birth stays in this process; only the rule's answer leaves.
 */
export async function readStripeIdentityDocument(stripe, sessionId, { restrictedStripe = null } = {}) {
  const session = await stripe.identity.verificationSessions.retrieve(sessionId, { expand: ['verified_outputs'] });
  const outputs = session?.verified_outputs || {};
  let dob = outputs.dob || null;
  if (identityAgeYears(dob) === null && restrictedStripe) {
    try {
      const sensitive = await restrictedStripe.identity.verificationSessions.retrieve(sessionId, { expand: ['verified_outputs.dob'] });
      dob = sensitive?.verified_outputs?.dob || null;
    } catch (error) {
      console.warn('[identity] date of birth not read:', error?.code || error?.type || 'error');
      dob = null;
    }
  }
  const ageRead = identityAgeYears(dob) !== null
    ? IDENTITY_AGE_READ.READ
    : restrictedStripe ? IDENTITY_AGE_READ.UNREADABLE : IDENTITY_AGE_READ.NO_KEY;
  return {
    session,
    document: { firstName: outputs.first_name || '', lastName: outputs.last_name || '', dob },
    ageRead,
  };
}

/** The webhook's rule on what Stripe read: { session, document, ageRead, check }. */
export async function evaluateStripeIdentity(stripe, sessionId, accountName, { restrictedStripe = null, now = new Date() } = {}) {
  const read = await readStripeIdentityDocument(stripe, sessionId, { restrictedStripe });
  return { ...read, check: identityDocumentCheck(accountName, read.document, now) };
}

// owner: the owner's email headline (the owner's words for the reason live in
// api/_identity-copy.js identityHoldOwnerWords). applicant: the applicant's
// email. page: what the ID page shows while the hold stands
// (api/assembler/verification-link.js GET), so a held applicant who opens their
// link reads the same instruction as the email.
const HOLD_COPY = {
  name_mismatch: {
    owner: identityHoldOwnerWords('name_mismatch').fact,
    applicant: 'The name on your ID does not match the name on your AssembleAtEase account. Reply to this email with your full legal name as it appears on your ID.',
    page: { title: 'We need your full legal name', copy: 'Reply to our email with your full legal name as it appears on your ID.' },
  },
  name_unreadable: {
    owner: identityHoldOwnerWords('name_unreadable').fact,
    applicant: 'We could not confirm the name on your ID. Reply to this email with your full legal name as it appears on your ID.',
    page: { title: 'We need your full legal name', copy: 'Reply to our email with your full legal name as it appears on your ID.' },
  },
  under_minimum_age: {
    owner: identityHoldOwnerWords('under_minimum_age').fact,
    applicant: IDENTITY_AGE_SENTENCE,
    page: { title: 'About your ID check', copy: IDENTITY_AGE_SENTENCE },
  },
};

/** A held check whose account name was corrected since: the same rule passes now. */
export const IDENTITY_NAME_NOW_MATCHES = 'name_now_matches';
const NAME_NOW_MATCHES_PAGE = Object.freeze({
  title: 'Your ID check is being finished',
  copy: 'The name on your account now matches your ID. We will email you when your ID is verified.',
});

/** The ID page's words for a held check, or null when the reason is not known. */
export function identityHoldPageCopy(reason) {
  if (reason === IDENTITY_NAME_NOW_MATCHES) return NAME_NOW_MATCHES_PAGE;
  return HOLD_COPY[reason]?.page || null;
}

/**
 * Why a Stripe check that passed is held, read again the way the webhook read it
 * (verified_outputs against the current account name): 'name_mismatch',
 * 'name_unreadable', 'under_minimum_age', 'name_now_matches' (the name was
 * corrected and the rule passes now), or null when it could not be read.
 * recordedHold is the hold's own record (loadIdentityHold): an ID held as under
 * the minimum age stays that, even once Stripe no longer returns its date of
 * birth; and "now matches" is said only when that record was read (undefined:
 * not read). restrictedStripe: the same key the re-check uses, so "now
 * matches" is never said of an ID the re-check would hold for its age.
 * Read-only; only the reason leaves here.
 */
export async function readStripeHoldReason(stripe, sessionId, accountName, { restrictedStripe = null, recordedHold = undefined } = {}) {
  if (!stripe || !sessionId) return null;
  if (recordedHold?.reason === 'under_minimum_age' && recordedHold.sessionId === sessionId) return 'under_minimum_age';
  try {
    const { session, check } = await evaluateStripeIdentity(stripe, sessionId, accountName, { restrictedStripe });
    if (!check.ok) return check.reason;
    return session?.status === 'verified' && recordedHold !== undefined ? IDENTITY_NAME_NOW_MATCHES : null;
  } catch {
    return null;
  }
}

// ── The record of each ID decision (activity_logs, actor_id = the Easer) ─────

export const IDENTITY_EVENT = Object.freeze({
  VERIFIED: 'easer_identity_verified',
  HELD: 'easer_identity_held',
  OWNER_OVERRIDE: 'easer_identity_owner_override',
  NAME_FROM_ID: 'easer_identity_name_from_id',
});

/** One activity row about this Easer's ID: { ok } (logActivity never throws). */
export async function recordIdentityEvent(sb, { userId, eventType, actorType = 'system', description, metadata = {} }, log = logActivity) {
  return log(sb, {
    bookingId: null,
    eventType,
    actorType,
    actorId: userId,
    actorName: actorType === 'owner' ? 'Owner' : 'ID check',
    description,
    metadata: { easerId: userId, ...metadata },
  });
}

const IDENTITY_RECORD_CHUNK = 50;

/**
 * The latest ID decisions for each Easer, from activity_logs:
 * Map(id -> { held: { reason, sessionId, at, accountName } | null,
 *             verification: { kind: 'check' | 'owner', at, ageConfirmed, sessionId, via,
 *                             provider, accountName, heldAccountName, heldReason } | null }).
 * A failed read throws; callers say so, never "none".
 */
export async function loadIdentityRecords(sb, ids = []) {
  const list = [...new Set((ids || []).filter(Boolean))];
  const out = new Map();
  for (let start = 0; start < list.length; start += IDENTITY_RECORD_CHUNK) {
    const chunk = list.slice(start, start + IDENTITY_RECORD_CHUNK);
    const { data, error } = await sb.from('activity_logs')
      .select('actor_id, event_type, created_at, metadata')
      .in('event_type', [IDENTITY_EVENT.VERIFIED, IDENTITY_EVENT.HELD, IDENTITY_EVENT.OWNER_OVERRIDE])
      .in('actor_id', chunk);
    if (error) throw new Error(`ID check records could not be read: ${error.message || error}`);
    const rows = [...(data || [])].sort((a, b) => Date.parse(a.created_at || '') - Date.parse(b.created_at || ''));
    for (const row of rows) {
      if (!row?.actor_id) continue;
      const entry = out.get(row.actor_id) || { held: null, verification: null };
      const meta = row.metadata || {};
      if (row.event_type === IDENTITY_EVENT.HELD) {
        entry.held = { reason: meta.reason || null, sessionId: meta.sessionId || null, at: row.created_at || null, accountName: meta.accountName || null };
      } else {
        entry.verification = {
          kind: row.event_type === IDENTITY_EVENT.OWNER_OVERRIDE ? 'owner' : 'check',
          at: row.created_at || null,
          ageConfirmed: row.event_type === IDENTITY_EVENT.VERIFIED && meta.ageConfirmed === true,
          sessionId: meta.sessionId || null,
          via: meta.via || null,
          provider: meta.provider || null,
          accountName: meta.accountName || null,
          heldAccountName: meta.heldAccountName || null,
          heldReason: meta.heldReason || null,
        };
      }
      out.set(row.actor_id, entry);
    }
  }
  return out;
}

/** This Easer's latest recorded hold, null when none, undefined when the record could not be read. */
export async function loadIdentityHold(sb, profileId) {
  try {
    return (await loadIdentityRecords(sb, [profileId])).get(profileId)?.held || null;
  } catch (error) {
    console.error('[identity] hold record not read:', error?.message || error);
    return undefined;
  }
}

const recordDate = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms)
    ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(ms))
    : '';
};
/** A pass by a provider other than Stripe whose date of birth our 18+ rule did not see. */
export const IDENTITY_AGE_NOT_CONFIRMED = 'Age not confirmed: the date of birth was not read.';
/**
 * A Stripe pass whose date of birth our 18+ rule did not see. True as written:
 * Stripe does not verify anyone under the age of majority (under_supported_age).
 */
export const IDENTITY_AGE_STRIPE_NOTE = 'Stripe does not verify anyone under the age of majority. The date of birth was not read for our 18+ rule.';
/** What Mark ID Verified skips, said on every override. */
export const IDENTITY_OVERRIDE_SKIPS = 'Mark ID Verified skips the name and 18+ rules.';
/** The reasons identityDocumentCheck holds a passed check for (each has the owner's words, identityHoldOwnerWords). */
export const IDENTITY_HOLD_REASONS = Object.freeze(['name_mismatch', 'name_unreadable', 'under_minimum_age']);
export const IDENTITY_RECHECK_VIA = Object.freeze({ DAILY: 'daily_recheck', OWNER: 'owner_use_id_name' });

function recheckNames(verification) {
  const held = String(verification?.heldAccountName || '').trim();
  const now = String(verification?.accountName || '').trim();
  if (held && now && held !== now) return ` Account name when held: ${held}; when verified: ${now}.`;
  return now ? ` Account name when verified: ${now}.` : '';
}

/**
 * The owner's lines on how a verified ID was verified (Easer record), decided
 * here and rendered as written: { by: 'check' | 'owner' | null, at,
 * ageConfirmed, lines, notes }. lines are for the owner to look at before
 * approving (an override, a hold cleared by the daily re-check with no one
 * deciding, a provider pass with no date of birth); notes are plain facts (a
 * re-check the owner started, Stripe's own age-of-majority refusal). null when
 * the ID is not verified. Never in Easer or customer copy. With no record
 * (verified before records were kept) nothing is claimed.
 */
export function identityRecordVerdict(profile = {}, record = null, { unreadable = false } = {}) {
  if (profile?.identity_verified !== true) return null;
  if (unreadable) return { by: null, at: null, ageConfirmed: null, lines: ['How this ID was verified could not be read just now.'], notes: [] };
  const latest = record?.verification || null;
  const lines = [];
  const notes = [];
  const day = latest ? recordDate(latest.at) : '';
  const on = day ? ` on ${day}` : '';
  const ageConfirmed = latest?.kind === 'check' && latest.ageConfirmed === true;
  if (latest?.kind === 'owner') {
    lines.push(`Marked verified by the owner${on} (Mark ID Verified), not by the ID check. ${IDENTITY_OVERRIDE_SKIPS}`);
    if (IDENTITY_HOLD_REASONS.includes(latest.heldReason)) lines.push(`The ID check had held it. ${identityHoldOwnerWords(latest.heldReason).fact}`);
  } else if (latest?.kind === 'check') {
    if (latest.via === IDENTITY_RECHECK_VIA.DAILY) {
      lines.push(`Verified by the daily re-check${on}, after the ID check held it.${recheckNames(latest)}`);
    } else if (latest.via === IDENTITY_RECHECK_VIA.OWNER) {
      notes.push(`Verified${on} after the owner pressed Use the name on the ID; the ID check had held it.${recheckNames(latest)}`);
    }
    if (!ageConfirmed) {
      if (latest.provider === 'stripe') notes.push(IDENTITY_AGE_STRIPE_NOTE);
      else lines.push(IDENTITY_AGE_NOT_CONFIRMED);
    }
  }
  return { by: latest ? latest.kind : null, at: latest?.at || null, ageConfirmed, lines, notes };
}

/**
 * The provider passed the ID but it does not establish this account holder:
 * keep the Easer unverified, and send the owner both names and what to do for
 * this reason (identityHoldOwnerWords: a name to correct, a name to read off the
 * ID, or an ID under the minimum age, which is rejected and never marked
 * verified). No retry link: a new check of the same ID gives the same answer.
 */
export async function recordIdentityHeldForReview(sb, { userId, profile, referenceUpdates = {}, reason = 'name_mismatch', documentName = '', context = 'Identity held for review', notificationKey = null, audit = {} }) {
  await updateProfileRequired(sb, userId, {
    identity_verified: false,
    id_verification_status: 'failed',
    ...referenceUpdates,
  }, context);

  // The hold's own record. An ID held as under the minimum age must keep that
  // record: once Stripe stops returning its date of birth, the record is what
  // stops a later re-check from passing it on the name alone. So that write
  // failing fails the call (the webhook answers 5xx and the provider retries);
  // the emails below are keyed, so a retry sends nothing twice.
  const heldRow = await recordIdentityEvent(sb, {
    userId,
    eventType: IDENTITY_EVENT.HELD,
    description: `${profile?.full_name || 'Easer applicant'}: the ID check passed and is held. ${identityHoldOwnerWords(HOLD_COPY[reason] ? reason : null).fact}`,
    // accountName: the name it was held under, so a later pass can say what changed.
    metadata: { reason, provider: audit.provider || null, sessionId: audit.sessionId || null, accountName: profile?.full_name || null },
  });
  if (!heldRow?.ok && reason === 'under_minimum_age') {
    throw new Error(`${context} failed: the under-age hold could not be recorded`);
  }

  if (!profile) return;
  const copy = HOLD_COPY[reason] || HOLD_COPY.name_mismatch;
  const ownerWords = identityHoldOwnerWords(HOLD_COPY[reason] ? reason : 'name_mismatch');
  try {
    await sendEmail({
      to: ownerEmail(),
      subject: `ID check held: ${esc(profile.full_name || 'Easer applicant')}`,
      html: `<p><strong>${esc(copy.owner)}</strong></p>
        <p>Name on the account: <strong>${esc(profile.full_name || '(none)')}</strong><br>Name on the ID: <strong>${esc(documentName || '(not readable)')}</strong></p>
        <p>The Easer is not verified and cannot receive jobs. ${esc(ownerWords.action)}</p>`,
      meta: { notificationType: 'identity_held_owner', recipientType: 'owner', ...(notificationKey ? { notificationKey: `${notificationKey}:owner` } : {}) },
    });
  } catch (e) { console.error('Owner identity hold email error:', e); }

  try {
    await sendEmail({
      to: profile.email,
      subject: 'About your ID check',
      html: `<p>Hi ${esc(String(profile.full_name || '').split(' ')[0] || 'there')},</p><p>${esc(copy.applicant)}</p>`,
      replyTo: ownerEmail(),
      meta: { notificationType: 'identity_held_applicant', recipientType: 'easer', recipientUserId: userId, ...(notificationKey ? { notificationKey: `${notificationKey}:applicant` } : {}) },
    });
  } catch (e) { console.error('Applicant identity hold email error:', e); }
}

/**
 * Mark the Easer verified and tell the owner and the applicant.
 * referenceUpdates holds the provider's own reference (session or inquiry id).
 * notificationKey (optional) makes each email exactly-once across retries.
 */
/**
 * audit: { provider, via ('webhook' or how a re-check ran), sessionId,
 * ageConfirmed (our 18+ rule saw a date of birth), ageRead, and for a
 * re-check heldReason / heldAccountName (the hold it cleared) } for the record.
 * onlyIfUnverified (the re-check): the write happens only while the profile is
 * not verified, so two re-checks at once verify and email once; returns
 * { recorded: false } when it was already verified. Otherwise returns
 * { recorded: true, applicantEmail } with the applicant email's outcome.
 */
export async function recordIdentityVerified(sb, { userId, profile, referenceUpdates = {}, context = 'Identity verified state', notificationKey = null, audit = {}, onlyIfUnverified = false }) {
  const updates = {
    identity_verified: true,
    identity_verified_at: new Date().toISOString(),
    id_verification_status: 'verified',
    ...referenceUpdates,
    identity_resume_token: null,
    identity_resume_token_created_at: null,
    identity_resume_token_expires_at: null,
  };
  if (onlyIfUnverified) {
    const { data, error } = await sb.from('profiles')
      .update(updates)
      .eq('id', userId)
      .or('identity_verified.is.null,identity_verified.eq.false')
      .select('id')
      .maybeSingle();
    if (error) throw new Error(`${context} failed: ${error.message || error}`);
    if (!data?.id) return { recorded: false, applicantEmail: null };
  } else {
    await updateProfileRequired(sb, userId, updates, context);
  }

  const ageConfirmed = audit.ageConfirmed === true;
  const ageWords = ageConfirmed
    ? `Date of birth read: ${MINIMUM_EASER_AGE} or older.`
    : audit.provider === 'stripe' ? IDENTITY_AGE_STRIPE_NOTE : IDENTITY_AGE_NOT_CONFIRMED;
  await recordIdentityEvent(sb, {
    userId,
    eventType: IDENTITY_EVENT.VERIFIED,
    description: `${profile?.full_name || 'Easer'}: ID verified by the ID check${audit.via && audit.via !== 'webhook' ? ' on a re-check' : ''}. ${ageWords}`,
    metadata: {
      provider: audit.provider || null,
      via: audit.via || 'webhook',
      sessionId: audit.sessionId || null,
      ageConfirmed,
      ageRead: audit.ageRead || null,
      accountName: profile?.full_name || null,
      heldReason: audit.heldReason || null,
      heldAccountName: audit.heldAccountName || null,
    },
  });

  if (!profile) return { recorded: true, applicantEmail: null };
  try {
    await sendEmail({
      to: ownerEmail(),
      subject: `ID verified: ${esc(profile.full_name)}`,
      html: buildVerifiedEmail(profile.full_name, profile.email, 'verified'),
      meta: { notificationType: 'identity_verified_owner', recipientType: 'owner', ...(notificationKey ? { notificationKey: `${notificationKey}:owner` } : {}) },
    });
  } catch (e) { console.error('Owner verified email error:', e); }

  let applicantEmail = null;
  try {
    applicantEmail = await sendEmail({
      to: profile.email,
      subject: 'Your ID is verified',
      html: buildApplicantVerifiedEmail(String(profile.full_name || '').split(' ')[0]),
      replyTo: ownerEmail(),
      meta: { notificationType: 'identity_verified_applicant', recipientType: 'easer', recipientUserId: userId, ...(notificationKey ? { notificationKey: `${notificationKey}:applicant` } : {}) },
    });
  } catch (e) {
    console.error('Applicant verified email error:', e);
    applicantEmail = { ok: false, error: e?.message || String(e) };
  }
  return { recorded: true, applicantEmail };
}

/**
 * The check did not pass: keep the Easer unverified, refresh the applicant's
 * link (same link, fresh expiry, so earlier emails keep working) and tell the
 * owner (with the provider's reason) and the applicant (in plain words mapped
 * from the provider's error code; the provider's own text is never shown).
 * A code a new check cannot change (isFinalIdentityCode: under the age of
 * majority) gets an email with no button and no "try again".
 */
export async function recordIdentityRetry(sb, { userId, profile, referenceUpdates = {}, reason = 'verification could not be completed', errorCode = null, context = 'Identity retry state', notificationKey = null }) {
  await updateProfileRequired(sb, userId, {
    identity_verified: false,
    id_verification_status: 'failed',
    ...referenceUpdates,
  }, context);
  const { data: tokenRow } = await sb.from('profiles')
    .select('identity_resume_token, identity_resume_token_expires_at')
    .eq('id', userId)
    .maybeSingle();
  const link = await refreshIdentityResumeToken(sb, { id: userId, ...(tokenRow || {}) });
  const resumeUrl = buildIdentityResumeUrl(link.token);

  if (!profile) return;
  const final = isFinalIdentityCode(errorCode);
  try {
    await sendEmail({
      to: ownerEmail(),
      subject: `ID check did not pass: ${esc(profile.full_name)}`,
      html: buildVerifiedEmail(profile.full_name, profile.email, final ? 'final' : 'failed', reason),
      meta: { notificationType: 'identity_failed_owner', recipientType: 'owner', ...(notificationKey ? { notificationKey: `${notificationKey}:owner` } : {}) },
    });
  } catch (e) { console.error('Owner failed email error:', e); }

  try {
    await sendEmail({
      to: profile.email,
      subject: final ? 'About your ID check' : 'Please verify your ID again',
      html: final
        ? buildAssemblerFinalEmail(String(profile.full_name || '').split(' ')[0], errorCode)
        : buildAssemblerFailEmail(String(profile.full_name || '').split(' ')[0], errorCode, resumeUrl, link.expiresAt),
      replyTo: ownerEmail(),
      meta: { notificationType: 'identity_failed_applicant', recipientType: 'easer', recipientUserId: userId, ...(notificationKey ? { notificationKey: `${notificationKey}:applicant` } : {}) },
    });
  } catch (e) { console.error('Assembler failed email error:', e); }
}

function buildVerifiedEmail(fullName, email, status, reason = '') {
  const isVerified = status === 'verified';
  // Seat 13: no green. A pass is a neutral box with ink text; a check that
  // did not pass keeps the red error box.
  const bgColor = isVerified ? '#fafafa' : '#fef2f2';
  const borderColor = isVerified ? '#e4e4e7' : '#fecaca';
  const textColor = isVerified ? '#1a1a1a' : '#991b1b';
  const headline = isVerified
    ? `${esc(fullName)}: ID verified`
    : `${esc(fullName)}: ID check did not pass`;
  const detail = isVerified
    ? 'The ID check passed and the name on the ID matches the account. Review the application in Easers.'
    : status === 'final'
      ? `A new check cannot pass, and the applicant was not sent a link to try again. Reject the application. Reason given: ${esc(reason)}`
      : `The applicant was emailed a link to try again. Reason given: ${esc(reason)}`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:24px">
    <table cellpadding="0" cellspacing="0"><tr>
      <td><img src="${LOGO}" alt="AssembleAtEase" width="32" height="32" style="border-radius:50%"/></td>
      <td style="padding-left:10px;font-size:15px;font-weight:700;color:#1a1a1a">AssembleAtEase</td>
    </tr></table>
    <p style="margin:16px 0 4px;font-size:17px;font-weight:700;color:#1a1a1a">${headline}</p>
    <p style="margin:0 0 16px;font-size:13px;color:#52525b">${esc(email)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:${bgColor};border:1px solid ${borderColor};border-radius:6px"><tr>
      <td style="padding:12px 16px;font-size:13px;color:${textColor}">${detail}</td>
    </tr></table>
  </td></tr></table>
</div></body></html>`;
}

/** The applicant's "Your ID is verified" email (also sent when a verified applicant asks for a new link). */
export function buildApplicantVerifiedEmail(firstName) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 12px;font-size:15px;color:#1a1a1a">Hi ${esc(firstName || 'there')},</p>
    <p style="margin:0 0 12px;font-size:20px;font-weight:700;color:#1a1a1a">Your ID is verified.</p>
    <p style="margin:0;font-size:14px;color:#52525b;line-height:1.6">There is nothing else you need to do now. We'll email you once we've reviewed your application.</p>
  </td></tr></table>
</div></body></html>`;
}

/** The applicant's email for a check a new one cannot change: the reason, no button. */
export function buildAssemblerFinalEmail(firstName, errorCode) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 12px;font-size:15px;color:#1a1a1a">Hi ${esc(firstName || 'there')},</p>
    <p style="margin:0 0 12px;font-size:15px;color:#1a1a1a;line-height:1.6">Your ID check did not go through. ${esc(identityRetryReason(errorCode))}</p>
    <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions? Reply to this email or write to <a href="mailto:service@assembleatease.com" style="color:#0077a8">service@assembleatease.com</a>.</p>
  </td></tr></table>
</div></body></html>`;
}

/** The applicant's "Please verify your ID again" email. */
export function buildAssemblerFailEmail(firstName, errorCode, resumeUrl, expiresAt = null) {
  const expiry = identityLinkExpiryLine(expiresAt);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 12px;font-size:15px;color:#1a1a1a">Hi ${esc(firstName || 'there')},</p>
    <p style="margin:0 0 12px;font-size:15px;color:#1a1a1a;line-height:1.6">Your ID check did not go through. ${esc(identityRetryReason(errorCode))}</p>
    <p style="margin:0 0 16px;font-size:14px;color:#52525b;line-height:1.6">${esc(identityNeedsLine({ steps: false }))} Use the button below to try again.</p>
    <table align="center" cellpadding="0" cellspacing="0" style="margin:0 auto 16px"><tr><td style="background:#00BFFF;border-radius:8px"><a href="${esc(resumeUrl)}" style="display:inline-block;padding:12px 28px;color:#001f2b;font-size:14px;font-weight:800;text-decoration:none;border-radius:8px">${esc(IDENTITY_BUTTON_LABEL)}</a></td></tr></table>
    ${expiry ? `<p style="margin:0 0 12px;font-size:13px;color:#52525b;line-height:1.6">${esc(expiry)}</p>` : ''}
    <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions? Reply to this email or write to <a href="mailto:service@assembleatease.com" style="color:#0077a8">service@assembleatease.com</a>.</p>
  </td></tr></table>
</div></body></html>`;
}

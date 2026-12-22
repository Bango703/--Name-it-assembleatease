/**
 * What happens when an identity provider says an Easer applicant passed, or
 * must try again. ONE place for both providers (Stripe Identity through
 * api/assembler/stripe-webhook.js, Persona through api/webhook/persona.js), so
 * the profile fields and the emails can never differ by provider (Article 3).
 * Only a provider's signed webhook calls these; nothing in the browser can.
 */
import { sendEmail, ownerEmail, esc } from './_email.js';
import { buildIdentityResumeUrl, refreshIdentityResumeToken, updateProfileRequired } from './_assembler-onboarding.js';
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
 */
export function identityDocumentCheck(accountName, document = {}, now = new Date()) {
  const documentName = [document.firstName, document.lastName].filter(Boolean).join(' ').trim();
  if (!document.firstName || !document.lastName) return { ok: false, reason: 'name_unreadable', documentName };
  if (!identityNameMatches(accountName, document)) return { ok: false, reason: 'name_mismatch', documentName };
  const age = identityAgeYears(document.dob, now);
  if (age !== null && age < MINIMUM_EASER_AGE) return { ok: false, reason: 'under_minimum_age', documentName };
  return { ok: true, documentName };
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

/** The ID page's words for a held check, or null when the reason is not known. */
export function identityHoldPageCopy(reason) {
  return HOLD_COPY[reason]?.page || null;
}

/**
 * Why a Stripe check that passed is held, read again the way the webhook read it
 * (verified_outputs against the account name): 'name_mismatch',
 * 'name_unreadable', 'under_minimum_age', or null when it is not held for one
 * of those reasons or could not be read. Read-only; only the reason leaves here.
 */
export async function readStripeHoldReason(stripe, sessionId, accountName) {
  if (!stripe || !sessionId) return null;
  try {
    const read = await stripe.identity.verificationSessions.retrieve(sessionId, { expand: ['verified_outputs'] });
    const outputs = read?.verified_outputs || {};
    const check = identityDocumentCheck(accountName, { firstName: outputs.first_name, lastName: outputs.last_name, dob: outputs.dob });
    return check.ok ? null : check.reason;
  } catch {
    return null;
  }
}

/**
 * The provider passed the ID but it does not establish this account holder:
 * keep the Easer unverified, and send the owner both names and what to do for
 * this reason (identityHoldOwnerWords: a name to correct, a name to read off the
 * ID, or an ID under the minimum age, which is rejected and never marked
 * verified). No retry link: a new check of the same ID gives the same answer.
 */
export async function recordIdentityHeldForReview(sb, { userId, profile, referenceUpdates = {}, reason = 'name_mismatch', documentName = '', context = 'Identity held for review', notificationKey = null }) {
  await updateProfileRequired(sb, userId, {
    identity_verified: false,
    id_verification_status: 'failed',
    ...referenceUpdates,
  }, context);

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
export async function recordIdentityVerified(sb, { userId, profile, referenceUpdates = {}, context = 'Identity verified state', notificationKey = null }) {
  await updateProfileRequired(sb, userId, {
    identity_verified: true,
    identity_verified_at: new Date().toISOString(),
    id_verification_status: 'verified',
    ...referenceUpdates,
    identity_resume_token: null,
    identity_resume_token_created_at: null,
    identity_resume_token_expires_at: null,
  }, context);

  if (!profile) return;
  try {
    await sendEmail({
      to: ownerEmail(),
      subject: `ID verified: ${esc(profile.full_name)}`,
      html: buildVerifiedEmail(profile.full_name, profile.email, 'verified'),
      meta: { notificationType: 'identity_verified_owner', recipientType: 'owner', ...(notificationKey ? { notificationKey: `${notificationKey}:owner` } : {}) },
    });
  } catch (e) { console.error('Owner verified email error:', e); }

  try {
    await sendEmail({
      to: profile.email,
      subject: 'Your ID is verified',
      html: buildApplicantVerifiedEmail(String(profile.full_name || '').split(' ')[0]),
      replyTo: ownerEmail(),
      meta: { notificationType: 'identity_verified_applicant', recipientType: 'easer', recipientUserId: userId, ...(notificationKey ? { notificationKey: `${notificationKey}:applicant` } : {}) },
    });
  } catch (e) { console.error('Applicant verified email error:', e); }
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
    <table cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr><td style="background:#00BFFF;border-radius:8px"><a href="${esc(resumeUrl)}" style="display:inline-block;padding:12px 28px;color:#001f2b;font-size:14px;font-weight:800;text-decoration:none;border-radius:8px">${esc(IDENTITY_BUTTON_LABEL)}</a></td></tr></table>
    ${expiry ? `<p style="margin:0 0 12px;font-size:13px;color:#52525b;line-height:1.6">${esc(expiry)}</p>` : ''}
    <p style="margin:0;font-size:13px;color:#71717a;line-height:1.6">Questions? Reply to this email or write to <a href="mailto:service@assembleatease.com" style="color:#0077a8">service@assembleatease.com</a>.</p>
  </td></tr></table>
</div></body></html>`;
}

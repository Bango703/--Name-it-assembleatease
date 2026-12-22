import Stripe from 'stripe';
import { createPersonaInquiry, generatePersonaLink, identityProvider, personaInquiryResumable, retrievePersonaInquiry } from './_persona.js';
import { createHash, randomBytes } from 'crypto';
import { CONTRACTOR_AGREEMENT_CONTENT_HASH, CONTRACTOR_AGREEMENT_VERSION } from './_agreement-standing.js';
import { preserveProfileAcceptance, recordAgreementAcceptance as recordAgreementLedger } from './_agreement-versions.js';
import { isFinalIdentityCode } from './_identity-copy.js';

export const SITE = 'https://www.assembleatease.com';
// The version lives in api/_agreement-standing.js with the rule that reads it.
export { CONTRACTOR_AGREEMENT_VERSION };
// Applications still open for a decision. A waitlisted application is a
// decision about a submitted application, not a withdrawal of it, so the owner
// can still finish its onboarding (the same set api/_easer-readiness.js treats
// as submitted; scripts/test-onboarding-open-applications.mjs keeps them equal).
export const OPEN_APPLICATION_STATUSES = Object.freeze(['applied', 'waitlist']);

// How long the applicant's link works after it is sent or refreshed: 7 days
// (owner, 2026-12-22: applicants who missed an email opened it days later and
// found it expired; it used to be 72 hours). IDENTITY_RESUME_TOKEN_TTL_HOURS
// can shorten it; it is held between 1 hour and 7 days.
export const IDENTITY_RESUME_TOKEN_DEFAULT_TTL_HOURS = 7 * 24;
const configuredResumeHours = Number.parseInt(process.env.IDENTITY_RESUME_TOKEN_TTL_HOURS || String(IDENTITY_RESUME_TOKEN_DEFAULT_TTL_HOURS), 10);
export const IDENTITY_RESUME_TOKEN_TTL_MS = Math.min(
  7 * 24 * 60 * 60 * 1000,
  Math.max(60 * 60 * 1000, (Number.isFinite(configuredResumeHours) ? configuredResumeHours : IDENTITY_RESUME_TOKEN_DEFAULT_TTL_HOURS) * 60 * 60 * 1000),
);

export function buildIdentityResumeUrl(resumeToken) {
  const token = String(resumeToken || '').trim();
  if (!token) throw new Error('Identity resume token is required');
  return `${SITE}/assembler/verify-identity?token=${encodeURIComponent(token)}`;
}

export function isIdentityResumeTokenValid(profile, now = Date.now()) {
  const token = String(profile?.identity_resume_token || '').trim();
  const expiresAt = Date.parse(profile?.identity_resume_token_expires_at || '');
  return Boolean(token && Number.isFinite(expiresAt) && expiresAt > Number(now));
}

function newIdentityResumeTokenValues() {
  const resumeToken = randomBytes(48).toString('hex');
  const createdAt = new Date();
  return {
    resumeToken,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + IDENTITY_RESUME_TOKEN_TTL_MS),
  };
}

export async function updateProfileRequired(sb, profileId, updates, context = 'profile update') {
  if (!profileId || !updates || !Object.keys(updates).length) {
    throw new Error(`${context} is missing required data`);
  }

  const { data, error } = await sb
    .from('profiles')
    .update(updates)
    .eq('id', profileId)
    .select('id')
    .maybeSingle();

  if (error) throw new Error(`${context} failed: ${error.message || error}`);
  if (!data?.id) throw new Error(`${context} failed: Easer profile not found`);
  return data;
}

/**
 * A new token value: every earlier link stops working. Only for a first token
 * (api/assembler/apply.js) and an expired link the applicant opened, which is
 * replaced by email (api/assembler/verification-link.js). The owner's Resend
 * keeps the link (refreshIdentityResumeToken). scripts/test-applicant-id-step.mjs
 * fails if any other file calls this. Returns { token, expiresAt }.
 */
export async function issueIdentityResumeToken(sb, profileId, options = {}) {
  if (!profileId) throw new Error('Identity resume token rotation is missing the Easer profile');
  const { resumeToken, createdAt, expiresAt } = newIdentityResumeTokenValues();

  let query = sb.from('profiles').update({
    identity_resume_token: resumeToken,
    identity_resume_token_created_at: createdAt.toISOString(),
    identity_resume_token_expires_at: expiresAt.toISOString(),
  }).eq('id', profileId);
  if (options.expectedToken) {
    query = query.eq('identity_resume_token', String(options.expectedToken));
    if (!options.allowExpiredExpected) {
      query = query.gt('identity_resume_token_expires_at', createdAt.toISOString());
    } else {
      // Replace an expired link only while it is still expired: the owner's
      // Resend (or a reminder) can make the same value work again between
      // this request's read and its write, and that link is in an inbox now.
      query = query.or(`identity_resume_token_expires_at.is.null,identity_resume_token_expires_at.lte.${createdAt.toISOString()}`);
    }
  } else if (options.expectNoToken) {
    query = query.is('identity_resume_token', null);
  }
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw new Error(`Identity resume token rotation failed: ${error.message || error}`);
  if (!data?.id) {
    throw new Error(options.expectedToken || options.expectNoToken
      ? 'Identity verification link was already used or expired'
      : 'Identity resume token rotation failed: Easer profile not found');
  }

  return { token: resumeToken, expiresAt: expiresAt.toISOString() };
}

export async function rotateIdentityResumeToken(sb, profileId, options = {}) {
  return (await issueIdentityResumeToken(sb, profileId, options)).token;
}

/**
 * Keep the applicant's link and give it a fresh expiry (owner, 2026-12-21).
 *
 * Every new token used to kill every earlier link: pressing the button rotated
 * it, and the daily reminder rotated it before a send it then suppressed, so
 * the link in the applicant's inbox died within a day and opened a dead end.
 * Now the token VALUE stays until it is used up (cleared on a verified ID) or
 * deliberately replaced; only its expiry moves, TTL from now. The button, the
 * reminders, a failed check, the agreement and the owner's Resend (2026-12-22)
 * all keep it this way. Returns { token, expiresAt }.
 *
 *   expectedToken      the link the request came in on: the CAS keeps a stale
 *                      bearer from refreshing a token that was replaced.
 *   requireUnexpired   with expectedToken, refuse a link that already expired
 *                      (an expired link is replaced by email, never revived).
 * With no token on the profile, a first one is issued.
 */
export async function refreshIdentityResumeToken(sb, profile, { expectedToken = null, requireUnexpired = false } = {}) {
  const profileId = profile?.id;
  if (!profileId) throw new Error('Identity resume token refresh is missing the Easer profile');
  const current = String(expectedToken || profile?.identity_resume_token || '').trim();
  if (current) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + IDENTITY_RESUME_TOKEN_TTL_MS).toISOString();
    let query = sb.from('profiles')
      .update({ identity_resume_token_expires_at: expiresAt })
      .eq('id', profileId)
      .eq('identity_resume_token', current);
    if (expectedToken && requireUnexpired) query = query.gt('identity_resume_token_expires_at', now.toISOString());
    const { data, error } = await query.select('id').maybeSingle();
    if (error) throw new Error(`Identity resume token refresh failed: ${error.message || error}`);
    if (data?.id) return { token: current, expiresAt };
    if (expectedToken) throw new Error('Identity verification link was already used or expired');
  }
  try {
    return await issueIdentityResumeToken(sb, profileId, { expectNoToken: true });
  } catch (issueError) {
    // Someone else set a token between our read and this write: use theirs.
    const { data: fresh, error } = await sb.from('profiles')
      .select('identity_resume_token, identity_resume_token_expires_at')
      .eq('id', profileId)
      .maybeSingle();
    if (!error && fresh && isIdentityResumeTokenValid(fresh)) {
      return { token: String(fresh.identity_resume_token), expiresAt: fresh.identity_resume_token_expires_at };
    }
    throw issueError;
  }
}

/**
 * The applicant's link, never a replacement: a working link on the profile
 * handed in is returned as is; otherwise refreshIdentityResumeToken keeps the
 * stored value (moving its expiry) or issues a first one only while the
 * profile has none (a stale object cannot overwrite a stored link). Used for a
 * new account (api/owner/add-easer.js) and a signed-in Easer with no link
 * (api/assembler/verification-link.js). Returns the token.
 */
export async function ensureIdentityResumeToken(sb, profile) {
  if (isIdentityResumeTokenValid(profile)) return String(profile.identity_resume_token).trim();
  return (await refreshIdentityResumeToken(sb, profile)).token;
}

export async function clearIdentityResumeToken(sb, profileId) {
  await updateProfileRequired(sb, profileId, {
    identity_resume_token: null,
    identity_resume_token_created_at: null,
    identity_resume_token_expires_at: null,
  }, 'Identity resume token revocation');
}

/** Stripe statuses a new check must never replace: Stripe is reviewing it, or it passed. */
export const IDENTITY_SESSION_KEEP_STATUSES = Object.freeze(['processing', 'verified']);
export const IDENTITY_IN_REVIEW_CODE = 'IDENTITY_IN_REVIEW';

/** The applicant's current check is being reviewed, has passed, or is held: nothing new may start. */
export class IdentityCheckInReviewError extends Error {
  constructor(sessionStatus) {
    super('The current ID check is being reviewed or has passed');
    this.code = IDENTITY_IN_REVIEW_CODE;
    this.sessionStatus = sessionStatus || null;
  }
}

export const IDENTITY_FINAL_CODE = 'IDENTITY_NOT_ELIGIBLE';

/**
 * The current check ended with a reason a new check cannot change
 * (api/_identity-copy.js IDENTITY_FINAL_CODES: Stripe does not verify anyone
 * under the age of majority). Nothing new may start; the ID page says so
 * (stage under_age) and the owner decides.
 */
export class IdentityCheckFinalError extends Error {
  constructor(lastErrorCode) {
    super('The current ID check cannot be passed by a new one');
    this.code = IDENTITY_FINAL_CODE;
    this.lastErrorCode = lastErrorCode || null;
  }
}

/**
 * Before a new check starts, ask Stripe about the one the profile points at.
 * A session Stripe is processing, or one it verified (recorded, held for the
 * owner on a name mismatch, or a webhook still on its way), is never replaced:
 * a new session reset Brian F.'s held ID to "pending" on Dec 4 and wiped the
 * hold from every surface, and Pellon J.'s second session was created 21
 * seconds after his first passed. A session waiting on the applicant
 * (requires_input) is canceled, best effort, so only one can ever finish
 * (Stripe allows a cancel only in that state), unless it ended with a reason a
 * new check cannot change (IdentityCheckFinalError). Returns { sessionId,
 * session }: the id the profile points at (or null) and Stripe's session (or
 * null when Stripe does not know it).
 */
async function guardCurrentStripeCheck(sb, profileId, stripe) {
  const { data, error } = await sb.from('profiles')
    .select('stripe_identity_session_id, stripe_verification_id')
    .eq('id', profileId)
    .maybeSingle();
  if (error) throw new Error(`Current ID check lookup failed: ${error.message || error}`);
  const sessionId = data?.stripe_identity_session_id || data?.stripe_verification_id || null;
  if (!sessionId || !stripe) return { sessionId, session: null };
  let session;
  try {
    session = await stripe.identity.verificationSessions.retrieve(sessionId);
  } catch (retrieveError) {
    // A session Stripe does not know (deleted, other mode) cannot be replaced
    // by mistake; anything else stops here, so nothing replaces a check we
    // could not read.
    if (retrieveError?.code === 'resource_missing') return { sessionId, session: null };
    throw retrieveError;
  }
  if (IDENTITY_SESSION_KEEP_STATUSES.includes(session?.status)) throw new IdentityCheckInReviewError(session.status);
  if (session?.status === 'requires_input') {
    if (isFinalIdentityCode(session.last_error?.code)) throw new IdentityCheckFinalError(session.last_error.code);
    try {
      await stripe.identity.verificationSessions.cancel(sessionId);
    } catch (cancelError) {
      console.warn('[identity] previous session not canceled:', cancelError?.code || cancelError?.message || cancelError);
    }
  }
  return { sessionId, session };
}

/** Presses inside this window that find the same current check share one new session. */
export const IDENTITY_START_KEY_WINDOW_MS = 10 * 60 * 1000;

/**
 * The Stripe idempotency key for a new check: one per applicant, per check it
 * replaces, per return link, per 10-minute window. Two presses at once (the
 * email opened on a phone and a laptop) find the same current check, so Stripe
 * hands both the same new session and the profile can only point at the one in
 * use. The return link is in the key because Stripe refuses a key reused with
 * other parameters; the window is there because Stripe replays a saved error
 * for the same key for 24 hours, and a Stripe failure must clear by itself
 * within minutes, not a day (Rule 16).
 */
export function identitySessionIdempotencyKey(profileId, currentSessionId, returnUrl, nowMs = Date.now()) {
  const link = createHash('sha256').update(String(returnUrl || '')).digest('hex').slice(0, 16);
  const window = Math.floor(Number(nowMs) / IDENTITY_START_KEY_WINDOW_MS);
  return `identity-start:${profileId}:${currentSessionId || 'none'}:${link}:${window}`;
}

/**
 * Start the applicant's ID check and return the hosted link.
 * Persona when it is chosen and configured (api/_persona.js), otherwise Stripe
 * Identity. If Persona fails for any reason (outage, missing migration 133, bad
 * key) the applicant gets a working Stripe check instead of an error: our
 * failure must never become their extra step (Rule 16, Article 13).
 * Throws IdentityCheckInReviewError when the current Stripe check must stay,
 * and IdentityCheckFinalError when a new one cannot change its answer.
 */
export async function createIdentityVerificationSession(sb, { profileId, resumeToken = null, stripeClient = null } = {}) {
  const returnUrl = new URL('/assembler/verify-identity', SITE);
  if (resumeToken) returnUrl.searchParams.set('token', resumeToken);
  returnUrl.searchParams.set('verification', 'complete');

  const stripe = stripeClient || (process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null);
  const current = await guardCurrentStripeCheck(sb, profileId, stripe);

  if (identityProvider() === 'persona') {
    try {
      return await createPersonaVerification(sb, { profileId, redirectUri: returnUrl.toString() });
    } catch (error) {
      console.error('[identity] Persona unavailable, using Stripe Identity:', error?.message || error);
    }
  }

  if (!stripe) {
    throw new Error('Stripe is not configured');
  }

  const session = await stripe.identity.verificationSessions.create({
    type: 'document',
    options: {
      document: {
        require_live_capture: true,
        require_matching_selfie: true,
        allowed_types: ['driving_license', 'id_card', 'passport'],
      },
    },
    metadata: { userId: profileId },
    return_url: returnUrl.toString(),
  }, {
    idempotencyKey: identitySessionIdempotencyKey(profileId, current.session?.id || current.sessionId, returnUrl.toString()),
  });

  await updateProfileRequired(sb, profileId, {
    stripe_verification_id: session.id,
    stripe_identity_session_id: session.id,
    id_verification_status: 'pending',
    identity_verified: false,
  }, 'Identity verification session persistence');
  // Which provider holds the current check. Best-effort: before migration 133
  // the column does not exist, and that must never block a Stripe check.
  try { await sb.from('profiles').update({ identity_provider: 'stripe' }).eq('id', profileId); } catch { /* column not migrated yet */ }

  return {
    sessionId: session.id,
    verificationUrl: session.url,
    provider: 'stripe',
  };
}

/**
 * Persona: reuse the applicant's open inquiry when it can still be finished,
 * otherwise create one, then hand back a fresh one-time link. Throws on any
 * failure so the caller falls back to Stripe.
 */
async function createPersonaVerification(sb, { profileId, redirectUri }) {
  const { data: refs, error } = await sb.from('profiles')
    .select('persona_inquiry_id, full_name, email')
    .eq('id', profileId)
    .maybeSingle();
  if (error) throw new Error(`Persona reference lookup failed: ${error.message || error}`);

  let inquiryId = refs?.persona_inquiry_id || null;
  if (inquiryId) {
    try {
      const existing = await retrievePersonaInquiry(inquiryId);
      if (!personaInquiryResumable(existing.status)) inquiryId = null;
    } catch {
      inquiryId = null;
    }
  }
  if (!inquiryId) {
    const [nameFirst, ...rest] = String(refs?.full_name || '').trim().split(/\s+/).filter(Boolean);
    const created = await createPersonaInquiry({
      profileId,
      redirectUri,
      nameFirst,
      nameLast: rest.join(' ') || undefined,
      email: refs?.email || undefined,
    });
    inquiryId = created.id;
    if (!inquiryId) throw new Error('Persona returned no inquiry id');
  }

  const verificationUrl = await generatePersonaLink(inquiryId);
  await updateProfileRequired(sb, profileId, {
    persona_inquiry_id: inquiryId,
    identity_provider: 'persona',
    id_verification_status: 'pending',
    identity_verified: false,
  }, 'Persona inquiry persistence');

  return { sessionId: inquiryId, verificationUrl, provider: 'persona' };
}

/**
 * Save the contractor agreement. With the link the applicant came in on
 * (expectedResumeToken), the write is a CAS on that unexpired token, so a
 * replaced or expired link cannot sign. The token is kept and its expiry moved
 * (refreshIdentityResumeToken's rule); rotateResumeToken:true replaces it
 * instead, for callers that want every earlier link dead.
 * Returns { acceptedAt, agreementVersion, resumeToken, resumeTokenExpiresAt }.
 */
export async function recordAgreementAcceptance(sb, {
  profileId,
  signedName,
  agreementIp,
  agreementUserAgent,
  rotateResumeToken = false,
  expectedResumeToken = null,
}) {
  // History first (owner, 2026-12-20): the acceptance ledger is the evidence,
  // the profile columns are a cache of the newest row. The version signed
  // before is copied to the ledger, then the new one is added; a failure stops
  // here, before the profile is overwritten or claims an acceptance with no
  // record behind it. Before migration 090 the ledger table is missing and
  // both are no-ops.
  await preserveProfileAcceptance(sb, profileId, { newVersion: CONTRACTOR_AGREEMENT_VERSION });
  await recordAgreementLedger(sb, {
    profileId,
    version: CONTRACTOR_AGREEMENT_VERSION,
    contentHash: CONTRACTOR_AGREEMENT_CONTENT_HASH,
    signedName: signedName || null,
    ip: String(agreementIp || 'unknown').slice(0, 120),
    userAgent: String(agreementUserAgent || '').slice(0, 500) || null,
  });
  const acceptedAt = new Date().toISOString();
  const updates = {
    code_of_conduct_agreed_at: acceptedAt,
    contractor_agreement_signed_at: acceptedAt,
    contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
    contractor_agreement_ip: String(agreementIp || 'unknown').slice(0, 120),
    contractor_agreement_user_agent: String(agreementUserAgent || '').slice(0, 500) || null,
    contractor_agreement_signed_name: signedName || null,
  };

  let resumeToken = null;
  let resumeTokenExpiresAt = null;
  if (rotateResumeToken || expectedResumeToken) {
    const tokenValues = newIdentityResumeTokenValues();
    resumeTokenExpiresAt = tokenValues.expiresAt.toISOString();
    if (rotateResumeToken) {
      resumeToken = tokenValues.resumeToken;
      Object.assign(updates, {
        identity_resume_token: resumeToken,
        identity_resume_token_created_at: tokenValues.createdAt.toISOString(),
        identity_resume_token_expires_at: resumeTokenExpiresAt,
      });
    } else {
      resumeToken = String(expectedResumeToken);
      updates.identity_resume_token_expires_at = resumeTokenExpiresAt;
    }

    let query = sb.from('profiles').update(updates).eq('id', profileId);
    if (expectedResumeToken) {
      query = query
        .eq('identity_resume_token', String(expectedResumeToken))
        .gt('identity_resume_token_expires_at', tokenValues.createdAt.toISOString());
    }
    const { data, error } = await query.select('id').maybeSingle();
    if (error) throw new Error(`Contractor agreement acceptance failed: ${error.message || error}`);
    if (!data?.id) {
      throw new Error(expectedResumeToken
        ? 'Identity verification link was already used or expired'
        : 'Contractor agreement acceptance failed: Easer profile not found');
    }
  } else {
    await updateProfileRequired(sb, profileId, updates, 'Contractor agreement acceptance');
  }

  return {
    acceptedAt,
    agreementVersion: CONTRACTOR_AGREEMENT_VERSION,
    resumeToken,
    resumeTokenExpiresAt,
  };
}

export function getClientIp(req) {
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const realIp = String(req?.headers?.['x-real-ip'] || '').trim();
  const cfIp = String(req?.headers?.['cf-connecting-ip'] || '').trim();
  return (forwarded || realIp || cfIp || req?.socket?.remoteAddress || 'unknown').slice(0, 120);
}

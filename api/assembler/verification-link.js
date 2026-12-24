import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { checkLimit, limitOrRespond, rateLimitMessage } from '../_ratelimit.js';
import { esc, ownerEmail, sendEmail } from '../_email.js';
import { insertOperationalEventFailOpen } from '../_observability.js';
import {
  buildIdentityResumeUrl,
  clearIdentityResumeToken,
  CONTRACTOR_AGREEMENT_VERSION,
  createIdentityVerificationSession,
  ensureIdentityResumeToken,
  getClientIp,
  IDENTITY_FINAL_CODE,
  IDENTITY_IN_REVIEW_CODE,
  isIdentityResumeTokenValid,
  issueIdentityResumeToken,
  OPEN_APPLICATION_STATUSES,
  recordAgreementAcceptance,
  refreshIdentityResumeToken,
} from '../_assembler-onboarding.js';
import { contractorAgreementStanding } from '../_agreement-standing.js';
import { loadIdentityProviderRefs, readIdentityCheck } from '../_identity-followup.js';
import { IDENTITY_AGE_SENTENCE, identityButtonHtml, identityLinkExpiryLine, identityNeedsLine, identityRetryReason } from '../_identity-copy.js';
import { buildApplicantVerifiedEmail, identityHoldPageCopy, identityRestrictedStripe, loadIdentityHold, readStripeHoldReason } from '../_identity-outcome.js';

/**
 * GET/POST /api/assembler/verification-link: the applicant's ID step.
 *
 * Owner, 2026-12-21: every way in became a dead end. Pressing the button
 * rotated the token before the check opened, so the email's button died the
 * moment it was used; a replaced link answered "invalid or has expired" with
 * the button disabled and only "Contact support" left; and a second press made
 * a new Stripe session that wiped a held ID back to "pending". Now:
 *   - the link VALUE is kept; pressing the button only moves its expiry
 *     (refreshIdentityResumeToken), so the email button keeps working;
 *   - a check Stripe is reviewing, has passed or that is held for the owner
 *     is never replaced (createIdentityVerificationSession answers
 *     IDENTITY_IN_REVIEW); a check waiting on the applicant can be started again;
 *   - a link that no longer works offers "Email me a new link" on the page
 *     (POST { requestLink: true, email }), rate-limited, and the answer never
 *     says whether that email has an application;
 *   - a signed-in start (the iPhone app, or this page with no link in the URL)
 *     keeps the stored link and moves its expiry too: Stripe returns the
 *     applicant to that link, so it must still work when they come back;
 *   - a check a new one cannot change (under the age of majority) is final:
 *     the page says why, and nothing new starts (IDENTITY_NOT_ELIGIBLE);
 *   - every refusal is a sentence the page shows as written.
 */

const PROFILE_FIELDS = 'id, role, full_name, email, status, application_status, account_closure_status, identity_verified, id_verification_status, stripe_identity_session_id, stripe_verification_id, contractor_agreement_signed_at, code_of_conduct_agreed_at, contractor_agreement_version, identity_resume_token, identity_resume_token_created_at, identity_resume_token_expires_at';
const ROUTE = '/api/assembler/verification-link';

export const VERIFICATION_LINK_MESSAGES = Object.freeze({
  linkNotActive: "This link is no longer active. Enter your email and we'll send a new one.",
  // The page the ID check returns to: a check that passed clears the link, so
  // this cannot tell a finished check from a replaced link, and says both.
  linkNotActiveAfterCheck: "This link is no longer active. If you just finished the ID check, we'll email you. To start again, enter your email and we'll send a new link.",
  linkMissing: 'Open the Verify my ID button in your latest email from us.',
  linkExpiredResent: 'This link expired. We emailed you a new one.',
  linkExpired: "This link expired. Enter your email and we'll send a new one.",
  notEaser: 'This link is not for an Easer application.',
  inactive: 'This application is no longer active.',
  sessionExpired: 'Your sign-in expired. Sign in again, then open this page.',
  inReview: "We're checking your ID. We'll email you when it's done.",
  notEligible: `Your ID check did not go through. ${IDENTITY_AGE_SENTENCE}`,
  cannotOpen: 'The ID check could not open. Please try again in a few minutes.',
  agreementNotSaved: 'Your agreement could not be saved. Please try again.',
  agreementSavedRetry: 'Your agreement is saved. Press the button again to finish.',
  requestLinkSent: 'If that email has an open application, we sent a new link.',
  requestLinkEmail: 'Enter the email you applied with.',
});
const M = VERIFICATION_LINK_MESSAGES;

function isEstablishedEaser(profile = {}) {
  return String(profile.status || '').trim().toLowerCase() === 'active'
    && String(profile.application_status || '').trim().toLowerCase() === 'approved';
}

function isInactiveApplication(profile = {}) {
  return [profile.status, profile.application_status]
    .map(value => String(value || '').trim().toLowerCase())
    .some(value => ['rejected', 'suspended', 'archived'].includes(value));
}

/** An open application (not approved, not closed). */
function isOpenApplicant(profile = {}) {
  if (!profile || profile.role !== 'assembler') return false;
  if (isInactiveApplication(profile)) return false;
  if (['requested', 'reviewing', 'completed'].includes(String(profile.account_closure_status || '').toLowerCase())) return false;
  return String(profile.status || '').toLowerCase() === 'pending'
    && OPEN_APPLICATION_STATUSES.includes(String(profile.application_status || '').toLowerCase());
}

function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || 'there';
}

/**
 * The sign step shows until the version in force is signed, including for an
 * Easer whose prior version still counts inside its window
 * (api/_agreement-standing.js): they are asked, and can sign, during it.
 */
function needsAgreement(profile = {}) {
  return !profile.code_of_conduct_agreed_at || !contractorAgreementStanding(profile).current;
}

/**
 * The replacement-link email (an expired link was opened, or the applicant
 * asked for one). An applicant whose ID is verified and who still has to sign
 * the current agreement gets the agreement wording instead.
 */
export function buildNewLinkEmail({ fullName, url, expiresAt, expired = false, agreementOnly = false }) {
  const opening = expired
    ? 'The link you opened had expired. Here is a new one.'
    : agreementOnly ? 'Here is your link to sign the contractor agreement.' : 'Here is your link to verify your ID.';
  const expiry = identityLinkExpiryLine(expiresAt);
  return `
    <p style="margin:0 0 14px;font-size:15px;color:#1f2933">Hi ${esc(firstName(fullName))},</p>
    <p style="margin:0 0 12px;font-size:15px;color:#1f2933;line-height:1.6">${esc(opening)}${expiry ? ` ${esc(expiry.replace('This link works', 'It works'))}` : ''}</p>
    ${agreementOnly ? '' : `<p style="margin:0 0 18px;font-size:14px;color:#52606d;line-height:1.6">${esc(identityNeedsLine())}</p>`}
    ${identityButtonHtml(url, esc, agreementOnly ? 'Sign the agreement' : undefined)}
    <p style="margin:0;font-size:13px;color:#52606d;line-height:1.6">If you did not just open or ask for an AssembleAtEase link, reply to this email.</p>`;
}

async function sendNewLinkEmail(deps, profile, { url, expiresAt, expired }) {
  const agreementOnly = profile.identity_verified === true;
  return deps.sendEmail({
    to: profile.email,
    subject: agreementOnly ? 'Your link to sign the contractor agreement' : 'Your new link to verify your ID',
    replyTo: ownerEmail(),
    html: buildNewLinkEmail({ fullName: profile.full_name, url, expiresAt, expired, agreementOnly }),
    meta: {
      notificationType: 'identity_resume_link_reissued',
      recipientType: 'easer',
      recipientUserId: profile.id,
    },
  });
}

async function resolveAssemblerProfile(req, sb, deps) {
  const resumeToken = String(req.query?.token || req.body?.token || '').trim();
  const auth = req.headers.authorization;

  if (auth && auth.startsWith('Bearer ')) {
    const { data, error: authError } = await deps.getUser(auth.slice(7));
    const user = data?.user || null;
    if (authError || !user) {
      return { error: M.sessionExpired, status: 401 };
    }

    const { data: profile, error } = await sb
      .from('profiles')
      .select(PROFILE_FIELDS)
      .eq('id', user.id)
      .maybeSingle();

    if (error || !profile) return { error: 'Profile not found', status: 404 };
    if (profile.role !== 'assembler') return { error: 'Only Easers can use this endpoint', status: 403 };
    return { profile, authMode: 'session', resumeToken: profile.identity_resume_token || null };
  }

  if (!resumeToken) {
    return { error: M.linkMissing, status: 400, code: 'LINK_MISSING' };
  }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(resumeToken)) {
    return { error: M.linkNotActive, status: 404, code: 'LINK_NOT_ACTIVE' };
  }

  const limit = await deps.checkLimit('default', getClientIp(req));
  if (!limit.ok) {
    return { error: rateLimitMessage(limit.retryAfterSeconds), status: 429, code: 'RATE_LIMITED', retryAfterSeconds: limit.retryAfterSeconds };
  }

  const { data: profile, error } = await sb
    .from('profiles')
    .select(PROFILE_FIELDS)
    .eq('identity_resume_token', resumeToken)
    .maybeSingle();

  if (error || !profile) {
    const afterCheck = String(req.query?.verification || '') === 'complete';
    return { error: afterCheck ? M.linkNotActiveAfterCheck : M.linkNotActive, status: 404, code: 'LINK_NOT_ACTIVE' };
  }
  if (profile.role !== 'assembler') return { error: M.notEaser, status: 403 };
  if (isInactiveApplication(profile)) return { error: M.inactive, status: 403 };
  if (!isIdentityResumeTokenValid(profile) && profile.identity_verified === true && !needsAgreement(profile)) {
    // Nothing is left to do on this link (the owner marked the ID verified,
    // which keeps it): it may say so, and the POST clears it. No new link is
    // issued or emailed for a step that is finished.
    return { profile, authMode: 'token', resumeToken };
  }
  if (!isIdentityResumeTokenValid(profile)) {
    // An expired link is replaced by email, never revived on the page: the
    // inbox is what proves it is the applicant. A new value is issued, emailed,
    // and put back if the email did not go, so "try again" lands here again.
    let replacementSent = false;
    let issued = null;
    try {
      issued = await issueIdentityResumeToken(sb, profile.id, { expectedToken: resumeToken, allowExpiredExpected: true });
      const delivery = await sendNewLinkEmail(deps, profile, { url: buildIdentityResumeUrl(issued.token), expiresAt: issued.expiresAt, expired: true });
      replacementSent = delivery?.ok === true && !delivery?.suppressed;
    } catch (replacementError) {
      console.error('verification-link replacement delivery failed:', replacementError?.message || replacementError);
    }
    if (!issued) {
      // Nothing was replaced. If the same link works again (the owner's Resend
      // moved its expiry while this request read it), it opens the page.
      const { data: current } = await sb.from('profiles')
        .select(PROFILE_FIELDS)
        .eq('id', profile.id)
        .eq('identity_resume_token', resumeToken)
        .maybeSingle();
      if (current && isIdentityResumeTokenValid(current)) return { profile: current, authMode: 'token', resumeToken };
    }
    if (issued && !replacementSent) {
      const { error: restoreError } = await sb.from('profiles').update({
        identity_resume_token: resumeToken,
        identity_resume_token_created_at: profile.identity_resume_token_created_at,
        identity_resume_token_expires_at: profile.identity_resume_token_expires_at,
      }).eq('id', profile.id).eq('identity_resume_token', issued.token);
      if (restoreError) console.error('verification-link expired-link restore failed:', restoreError.message || restoreError);
    }
    return {
      error: replacementSent ? M.linkExpiredResent : M.linkExpired,
      status: 410,
      code: replacementSent ? 'LINK_EXPIRED_RESENT' : 'LINK_EXPIRED',
      replacementSent,
    };
  }
  return { profile, authMode: 'token', resumeToken };
}

/**
 * "Email me a new link": for an open applicant still waiting on the ID step,
 * the current link (same value, fresh expiry) goes to the address on file; an
 * applicant whose ID is already verified is told so by email. The answer on
 * the page is the same for every address, so it never says who applied.
 */
async function handleLinkRequest(req, res, sb, body, deps) {
  if (!await deps.limitOrRespond(req, res, [{ type: 'identity_link_ip', key: getClientIp(req) }], { route: ROUTE })) return;
  const email = String(body.email || '').trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: M.requestLinkEmail, code: 'EMAIL_INVALID' });
  }
  const answer = () => res.status(200).json({ ok: true, message: M.requestLinkSent });
  const perEmail = await deps.checkLimit('identity_link_email', email);
  if (!perEmail.ok) return answer();

  try {
    const { data: rows, error } = await sb.from('profiles')
      .select(PROFILE_FIELDS)
      .eq('role', 'assembler')
      .eq('email', email)
      .limit(2);
    if (error) throw error;
    const profile = rows?.length === 1 ? rows[0] : null;
    if (profile && isOpenApplicant(profile)) {
      if (profile.identity_verified === true && !needsAgreement(profile)) {
        await deps.sendEmail({
          to: profile.email,
          subject: 'Your ID is verified',
          replyTo: ownerEmail(),
          html: buildApplicantVerifiedEmail(firstName(profile.full_name)),
          meta: { notificationType: 'identity_verified_applicant', recipientType: 'easer', recipientUserId: profile.id },
        });
      } else {
        const { token, expiresAt } = await refreshIdentityResumeToken(sb, profile);
        await sendNewLinkEmail(deps, profile, { url: buildIdentityResumeUrl(token), expiresAt, expired: false });
      }
    }
  } catch (requestError) {
    console.error('verification-link link request failed:', requestError?.message || requestError);
  }
  return answer();
}

async function recordStartFailure(sb, error, profile) {
  await insertOperationalEventFailOpen(sb, {
    event_type: 'runtime_error',
    route: ROUTE,
    method: 'POST',
    actor_role: 'easer',
    stage: 'identity_session_start',
    status_code: 503,
    reason_code: 'runtime_exception',
    reason_detail: `ID check could not open: ${[error?.type, error?.code, error?.message].filter(Boolean).join(' ').slice(0, 200)}`,
    mutation_result: 'not_started',
    payload: { profileId: profile?.id || null, stripeType: error?.type || null, stripeCode: error?.code || null },
  });
}

/** The outside world this route talks to; tests pass their own (scripts/test-applicant-id-step.mjs). */
const DEFAULT_DEPS = Object.freeze({
  getSupabase,
  getUser: (jwt) => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY).auth.getUser(jwt),
  sendEmail,
  checkLimit,
  limitOrRespond,
  createIdentityVerificationSession,
  stripe: () => (process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null),
});

export function createVerificationLinkHandler(overrides = {}) {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  return (req, res) => handleVerificationLink(req, res, deps);
}

export default createVerificationLinkHandler();

async function handleVerificationLink(req, res, deps) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const sb = deps.getSupabase();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (req.method === 'POST' && body.requestLink === true && !body.token && !req.headers.authorization) {
    return handleLinkRequest(req, res, sb, body, deps);
  }

  const resolved = await resolveAssemblerProfile(req, sb, deps);
  if (resolved.error) {
    if (resolved.retryAfterSeconds && typeof res.setHeader === 'function') res.setHeader('Retry-After', String(resolved.retryAfterSeconds));
    return res.status(resolved.status || 400).json({
      error: resolved.error,
      code: resolved.code || undefined,
      replacementSent: resolved.replacementSent === true || undefined,
    });
  }

  const { profile, authMode } = resolved;
  if (isInactiveApplication(profile)) {
    return res.status(403).json({ error: M.inactive });
  }
  let resumeToken;
  let resumeUrl;
  try {
    resumeToken = resolved.resumeToken || await ensureIdentityResumeToken(sb, profile);
    resumeUrl = buildIdentityResumeUrl(resumeToken);
  } catch (err) {
    console.error('verification-link token persistence error:', err?.message || err);
    return res.status(503).json({ error: M.cannotOpen });
  }

  const requiresAgreement = needsAgreement(profile);

  if (req.method === 'GET') {
    const establishedEaser = isEstablishedEaser(profile);
    // An expiry is stated only for a link that still works.
    const linkWorks = authMode === 'token' && isIdentityResumeTokenValid(profile);
    // Where the check stands, from the provider (read-only). The page renders
    // this; it never decides from the URL that a check was submitted.
    let identityStage = profile.identity_verified === true ? 'verified' : 'unknown';
    let retryReason = null;
    let hold = null;
    if (profile.identity_verified !== true) {
      const refs = (await loadIdentityProviderRefs(sb, [profile.id])).get(profile.id) || {};
      const stripe = deps.stripe();
      const check = await readIdentityCheck({ ...profile, ...refs }, { stripe });
      identityStage = check.stage;
      if (identityStage === 'check_failed' || identityStage === 'under_age') retryReason = identityRetryReason(check.session?.last_error?.code);
      // A passed check held for the owner: the page says what the hold email
      // asked for (the reason read again from Stripe against the current name,
      // with the hold's record and the re-check's own key; only the words leave
      // here). A name corrected since says the check is being finished (the
      // daily re-check records it).
      if (identityStage === 'held_for_review' && check.session) {
        const recordedHold = await loadIdentityHold(sb, profile.id);
        hold = identityHoldPageCopy(await readStripeHoldReason(stripe, check.session.id, profile.full_name, { recordedHold, restrictedStripe: identityRestrictedStripe() }));
      }
      // A check a new one cannot change: the page says why, with no button.
      if (identityStage === 'under_age') hold = { title: 'About your ID check', copy: retryReason };
    }
    return res.status(200).json({
      ok: true,
      authMode,
      fullName: profile.full_name || '',
      identityVerified: profile.identity_verified === true,
      identityStage,
      retryReason,
      // Held for the owner, or final (under_age): { title, copy } for the page,
      // or null (then the page says the check is being reviewed).
      hold,
      canStart: profile.identity_verified !== true && !['in_review', 'verified_unrecorded', 'held_for_review', 'under_age'].includes(identityStage),
      linkExpiresAt: linkWorks ? profile.identity_resume_token_expires_at || null : null,
      // The page shows these as written (one owner of the words: api/_identity-copy.js).
      linkExpiryLine: linkWorks ? identityLinkExpiryLine(profile.identity_resume_token_expires_at) : '',
      needsLine: identityNeedsLine(),
      accountStatus: profile.status || null,
      applicationStatus: profile.application_status || null,
      establishedEaser,
      currentAgreementVersion: CONTRACTOR_AGREEMENT_VERSION,
      priorAgreementOnFile: !!profile.contractor_agreement_signed_at,
      requiresAgreement,
      agreementPendingOnly: profile.identity_verified === true && requiresAgreement,
      resumeUrl,
    });
  }

  if (profile.identity_verified === true && !requiresAgreement) {
    try {
      await clearIdentityResumeToken(sb, profile.id);
    } catch (err) {
      console.error('verification-link token revocation error:', err?.message || err);
      return res.status(503).json({ error: M.cannotOpen });
    }
    return res.status(200).json({
      ok: true,
      alreadyVerified: true,
      establishedEaser: isEstablishedEaser(profile),
    });
  }

  const signedName = String(body.fullName || profile.full_name || '').trim();

  if (requiresAgreement) {
    if (signedName.split(/\s+/).filter(Boolean).length < 2) {
      return res.status(400).json({ error: 'Enter your full legal name before continuing.' });
    }
    const normalizeSignedName = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (normalizeSignedName(signedName) !== normalizeSignedName(profile.full_name)) {
      return res.status(400).json({
        error: 'The signed name must match the full legal name on your application. If your name needs a correction, reply to our email.',
      });
    }
    if (body.contractorAgreementSigned !== true) {
      return res.status(400).json({ error: 'You must accept the contractor agreement before continuing.' });
    }
    if (body.codeOfConductAccepted !== true) {
      return res.status(400).json({ error: 'You must accept the code of conduct before continuing.' });
    }
  }

  if (requiresAgreement) {
    try {
      // The link the applicant came in on signs (CAS on that unexpired token)
      // and is kept; its expiry moves. The session path writes no token.
      await recordAgreementAcceptance(sb, {
        profileId: profile.id,
        signedName,
        agreementIp: getClientIp(req),
        agreementUserAgent: req.headers['user-agent'],
        expectedResumeToken: authMode === 'token' ? resumeToken : null,
      });
    } catch (err) {
      console.error('verification-link agreement persistence error:', err?.message || err);
      const replayed = /already used or expired/i.test(String(err?.message || ''));
      return res.status(replayed ? 404 : 503).json(replayed
        ? { error: M.linkNotActive, code: 'LINK_NOT_ACTIVE' }
        : { error: M.agreementNotSaved });
    }

    if (profile.identity_verified === true) {
      try {
        await clearIdentityResumeToken(sb, profile.id);
      } catch (err) {
        console.error('verification-link token revocation error:', err?.message || err);
        return res.status(503).json({ error: M.agreementSavedRetry });
      }
      return res.status(200).json({
        ok: true,
        alreadyVerified: true,
        agreementRecorded: true,
        establishedEaser: isEstablishedEaser(profile),
      });
    }
  } else if (authMode === 'token') {
    // No legal write is needed. The link must still be the current, unexpired
    // one (a CAS), and it stays the same link: only its expiry moves.
    try {
      await refreshIdentityResumeToken(sb, profile, { expectedToken: resumeToken, requireUnexpired: true });
    } catch (err) {
      console.error('verification-link token refresh error:', err?.message || err);
      const replayed = /already used or expired/i.test(String(err?.message || ''));
      return res.status(replayed ? 404 : 503).json(replayed
        ? { error: M.linkNotActive, code: 'LINK_NOT_ACTIVE' }
        : { error: M.cannotOpen });
    }
  }

  if (authMode === 'session') {
    // Signed in (the iPhone app, or this page with no link in the URL): Stripe
    // returns the applicant to their stored link, which may have expired. Keep
    // its value and move its expiry (or issue a first one), so the page the
    // check returns to opens a working link and every earlier email keeps
    // working. Never a new value here: that would end the emailed links.
    try {
      ({ token: resumeToken } = await refreshIdentityResumeToken(sb, { ...profile, identity_resume_token: resumeToken }));
      resumeUrl = buildIdentityResumeUrl(resumeToken);
    } catch (err) {
      console.error('verification-link signed-in token refresh error:', err?.message || err);
      return res.status(503).json({ error: M.cannotOpen });
    }
  }

  try {
    const session = await deps.createIdentityVerificationSession(sb, {
      profileId: profile.id,
      resumeToken,
    });

    return res.status(200).json({
      ok: true,
      verificationUrl: session.verificationUrl,
      resumeUrl,
    });
  } catch (err) {
    if (err?.code === IDENTITY_IN_REVIEW_CODE) {
      // The shipped iOS app shows a non-2xx answer's `error` as written.
      return res.status(409).json({ error: M.inReview, code: IDENTITY_IN_REVIEW_CODE });
    }
    if (err?.code === IDENTITY_FINAL_CODE) {
      return res.status(409).json({ error: M.notEligible, code: IDENTITY_FINAL_CODE });
    }
    console.error('verification-link session error:', err?.message || err);
    await recordStartFailure(sb, err, profile);
    return res.status(503).json({ error: M.cannotOpen, resumeUrl });
  }
}

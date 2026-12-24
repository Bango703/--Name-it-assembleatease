import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { rateLimitKey } from '../_ratelimit.js';
import { logActivity } from '../booking/_activity.js';
import {
  buildIdentityResumeUrl,
  OPEN_APPLICATION_STATUSES,
  refreshIdentityResumeToken,
} from '../_assembler-onboarding.js';
import { contractorAgreementStanding } from '../_agreement-standing.js';
import { IDENTITY_BUTTON_LABEL, identityLinkExpiry, identityLinkExpiryLine, identityNeedsLine } from '../_identity-copy.js';
import { isApplicationFeeSatisfied } from '../_easer-application-fee.js';

const LOGO = 'https://www.assembleatease.com/images/logo.jpg';

/**
 * POST /api/owner/resend-easer-onboarding: the owner emails an open applicant
 * their onboarding link again (Easers page, "Resend Secure Onboarding Link").
 *
 * Owner, 2026-12-22: "when i resend onboarding link. its always expired." The
 * resend used to replace the link, so the application email, every reminder
 * and every earlier resend stopped working, and an applicant who opened any of
 * them found a dead link. The reason given for replacing it (an address the
 * owner corrected must not leave a working link in the old inbox) protected
 * nothing: no owner path changes an applicant's email.
 *
 * Now the resend keeps the link: refreshIdentityResumeToken keeps the stored
 * value and moves its expiry to IDENTITY_RESUME_TOKEN_TTL_MS from now (7
 * days), and issues a first one only when there is none. Every email sent
 * since that value was made (identity_resume_token_created_at, which a refresh
 * never moves) has the same link and works until the new expiry; emails from
 * before it carry a link an earlier step replaced, and the owner's answer
 * says from when, never "every earlier email". If the email does not go, the
 * moved expiry stays (the value is already in that inbox, and a retry the
 * email service scheduled is cancelled if the profile changes under it); the
 * owner is told it was not delivered, why in plain words, and whether it will
 * be tried again. scripts/test-applicant-id-step.mjs holds this shut.
 */

/** The outside world this route talks to; tests pass their own (scripts/test-applicant-id-step.mjs). */
const DEFAULT_DEPS = Object.freeze({
  getSupabase,
  sendEmail,
  verifyOwner,
  rateLimitKey,
  logActivity,
});

export function createResendHandler(overrides = {}) {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  return (req, res) => handleResend(req, res, deps);
}

export default createResendHandler();

/**
 * "Emails sent to this applicant since Tuesday, Dec 22 at 9:17 AM Central have
 * the same link." Every email sent since the link was made carries it (a
 * refresh keeps created_at; only a replacement moves it). '' when unknown.
 */
function sameLinkSinceLine(createdAt) {
  const since = identityLinkExpiry(createdAt);
  return since ? `Emails sent to this applicant since ${since.day} at ${since.time} Central have the same link.` : '';
}

/**
 * The owner's sentence after a delivered resend: what was sent, from when the
 * applicant's emails carry the same link, and until when it works, in Central
 * time. Plain words only; nothing the server did not read.
 */
export function resendSuccessMessage({ sameLink, createdAt = null, expiresAt }) {
  return [
    'The onboarding link was emailed.',
    sameLink ? sameLinkSinceLine(createdAt) : '',
    identityLinkExpiryLine(expiresAt, { subject: 'The link' }),
  ].filter(Boolean).join(' ');
}

/**
 * Why the email did not go, in the owner's words, from what sendEmail
 * (api/_email.js) answered. The raw text stays in the activity metadata.
 */
export function deliveryFailureWords(delivery) {
  const d = delivery || {};
  if (d.reason === 'blocked') return 'This address is on your block list.';
  if (d.reason === 'unsubscribed') return 'This address unsubscribed from email.';
  if (d.reason === 'already_sent') return 'The same email was already sent.';
  if (d.error === 'Email provider is not configured.') return 'Email sending is not set up.';
  if (d.skipped === 'recipient_changed') return "The applicant's account changed while it was sending. Press Resend again.";
  if (d.retryScheduled === true) return 'The email service did not confirm it. It will be tried again automatically in a few minutes.';
  if (/^Email provider/.test(String(d.error || ''))) return 'The email service refused it.';
  return 'The reason is unknown.';
}

/** The owner's sentence after a failed resend. The link's moved expiry stays, so it is stated. */
export function resendFailureMessage({ delivery, sameLink, createdAt = null, expiresAt }) {
  return [
    'The onboarding email was not delivered.',
    deliveryFailureWords(delivery),
    sameLink ? sameLinkSinceLine(createdAt) : '',
    sameLink ? identityLinkExpiryLine(expiresAt, { subject: 'The link' }) : '',
  ].filter(Boolean).join(' ');
}

async function handleResend(req, res, deps) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!deps.verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const assemblerId = String(req.body?.assemblerId || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(assemblerId)) {
    return res.status(400).json({ error: 'Valid Easer ID is required.' });
  }
  if (!await deps.rateLimitKey(`owner-easer-onboarding:${assemblerId}`, 'default')) {
    return res.status(429).json({ error: 'A link was sent recently. Wait a minute before trying again.' });
  }

  const sb = deps.getSupabase();
  const { data: profile, error: profileError } = await sb
    .from('profiles')
    .select('id, role, status, application_status, full_name, email, identity_verified, contractor_agreement_signed_at, contractor_agreement_version, application_fee_paid, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status, identity_resume_token, identity_resume_token_created_at, identity_resume_token_expires_at')
    .eq('id', assemblerId)
    .maybeSingle();

  if (profileError) {
    console.error('Owner onboarding resend profile lookup failed:', profileError.message || profileError);
    return res.status(503).json({ error: 'Easer onboarding status could not be verified.' });
  }
  if (!profile || profile.role !== 'assembler') return res.status(404).json({ error: 'Easer not found.' });

  const status = String(profile.status || '').toLowerCase();
  const applicationStatus = String(profile.application_status || '').toLowerCase();
  if (status !== 'pending' || !OPEN_APPLICATION_STATUSES.includes(applicationStatus)) {
    // Say which state stopped it; the owner sees this exact sentence.
    const reason = applicationStatus === 'approved' ? 'This application is already approved.'
      : status === 'active' ? 'This Easer is already active.'
      : status === 'rejected' || applicationStatus === 'rejected' ? 'This application was rejected.'
      : `This account is ${status || 'not pending'} with application ${applicationStatus || 'not submitted'}.`;
    return res.status(409).json({ error: `${reason} Onboarding links go only to open applications.`, code: 'ONBOARDING_NOT_OPEN' });
  }
  if (['requested', 'reviewing', 'completed'].includes(String(profile.account_closure_status || '').toLowerCase())) {
    return res.status(409).json({ error: 'This Easer has an account-closure request. Resolve it before onboarding.' });
  }
  if (!isApplicationFeeSatisfied(profile)) {
    return res.status(409).json({ error: 'Application fee truth requires owner reconciliation before onboarding can continue.' });
  }
  // Signed the version in force (api/_agreement-standing.js). An applicant on
  // an earlier version can be sent the link: it is how they sign the update.
  const agreementCurrent = contractorAgreementStanding(profile).current;
  if (profile.identity_verified && agreementCurrent) {
    return res.status(409).json({ error: 'Identity and the current agreement are already complete. Review or approve the application instead.' });
  }
  if (!profile.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) {
    return res.status(409).json({ error: 'The pending Easer has no valid delivery email.' });
  }

  const priorToken = String(profile.identity_resume_token || '').trim() || null;
  const createdAt = profile.identity_resume_token_created_at || null;

  // Keep the link the applicant already has; only its expiry moves.
  let link;
  try {
    link = await refreshIdentityResumeToken(sb, profile);
  } catch (error) {
    console.error('Owner onboarding link refresh failed:', error.message || error);
    return res.status(503).json({ error: 'The onboarding link could not be updated. Nothing was sent.' });
  }
  const sameLink = Boolean(priorToken) && link.token === priorToken;

  const onboardingUrl = buildIdentityResumeUrl(link.token);
  const firstName = String(profile.full_name || 'there').trim().split(/\s+/)[0];
  const agreementOnly = profile.identity_verified === true;
  let delivery;
  try {
    delivery = await deps.sendEmail({
      to: profile.email,
      subject: agreementOnly ? 'Sign the updated contractor agreement' : 'Your link to verify your ID',
      replyTo: ownerEmail(),
      meta: {
        notificationType: 'easer_onboarding_link_reissued',
        recipientType: 'easer',
        recipientUserId: profile.id,
        disableDedupe: true,
      },
      html: buildEmail({ firstName, onboardingUrl, agreementOnly, expiresAt: link.expiresAt }),
    });
  } catch (error) {
    delivery = { ok: false, error: error?.message || String(error) };
  }

  const delivered = delivery?.ok === true && !delivery?.suppressed;
  if (!delivered) {
    const error = resendFailureMessage({ delivery, sameLink, createdAt, expiresAt: link.expiresAt });
    await deps.logActivity(sb, {
      bookingId: null,
      eventType: 'easer_onboarding_link_delivery_failed',
      actorType: 'owner',
      actorName: 'Owner',
      description: `${profile.full_name || profile.email}: ${error}`,
      metadata: {
        assemblerId: profile.id,
        email: profile.email,
        sameLink,
        linkExpiresAt: link.expiresAt,
        retryScheduled: delivery?.retryScheduled === true,
        deliveryError: delivery?.error || delivery?.reason || null,
      },
    });
    return res.status(502).json({ error, retryScheduled: delivery?.retryScheduled === true });
  }

  const message = resendSuccessMessage({ sameLink, createdAt, expiresAt: link.expiresAt });
  await deps.logActivity(sb, {
    bookingId: null,
    eventType: 'easer_onboarding_link_reissued',
    actorType: 'owner',
    actorName: 'Owner',
    description: `${profile.full_name || profile.email}: ${message}`,
    metadata: { assemblerId: profile.id, email: profile.email, sameLink, linkCreatedAt: sameLink ? createdAt : null, linkExpiresAt: link.expiresAt },
  });
  return res.status(200).json({
    success: true,
    emailDelivered: true,
    sameLink,
    linkExpiresAt: link.expiresAt,
    message,
  });
}

/** The applicant's email when the owner sends their link again. Business voice, no processor, no reasons. */
export function buildEmail({ firstName, onboardingUrl, agreementOnly = false, expiresAt = null }) {
  const title = agreementOnly ? 'Sign the updated contractor agreement' : 'Verify your ID';
  const lead = agreementOnly
    ? `Hi ${esc(firstName)}, here is your link to sign the updated contractor agreement.`
    : `Hi ${esc(firstName)}, here is your link to verify your ID.`;
  const expiry = identityLinkExpiryLine(expiresAt);
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;color:#18181b">
<div style="max-width:600px;margin:0 auto;padding:24px 16px"><div style="background:#fff;border:1px solid #e4e4e7;border-radius:10px;overflow:hidden">
<div style="padding:22px 24px;border-bottom:3px solid #00BFFF"><table cellpadding="0" cellspacing="0"><tr><td><img src="${LOGO}" width="38" height="38" alt="AssembleAtEase" style="display:block;border-radius:50%"></td><td style="padding-left:12px;font-weight:700">AssembleAtEase</td></tr></table></div>
<div style="padding:28px 24px"><h1 style="font-size:22px;margin:0 0 12px">${esc(title)}</h1><p style="font-size:14px;line-height:1.7;color:#52525b">${lead}</p>
${agreementOnly ? '' : `<p style="font-size:14px;line-height:1.7;color:#52525b">${esc(identityNeedsLine())}</p>`}
<table align="center" cellpadding="0" cellspacing="0" style="margin:20px auto"><tr><td style="background:#00BFFF;border-radius:8px"><a href="${esc(onboardingUrl)}" style="display:inline-block;padding:13px 24px;color:#001f2b;text-decoration:none;font-weight:700">${agreementOnly ? 'Sign the agreement' : esc(IDENTITY_BUTTON_LABEL)}</a></td></tr></table>
${expiry ? `<p style="font-size:13px;line-height:1.6;color:#52525b">${esc(expiry)}</p>` : ''}
<p style="font-size:12px;line-height:1.6;color:#71717a">Questions? Reply to this email. Do not forward this email.</p>${EMAIL_SIGN_OFF_SLOT}</div></div></div></body></html>`;
}

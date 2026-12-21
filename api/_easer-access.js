import { createClient } from '@supabase/supabase-js';
import { getSupabase } from './_supabase.js';
import { ACTIVE_EASER_TIERS, normalizeAssemblerTier } from './_assembler-state.js';
import {
  hasEaserApplicationFeeRefundHold,
  isApplicationFeeSatisfied,
} from './_easer-application-fee.js';
import { isEaserClosureBlocking } from './_easer-closure.js';
import { contractorAgreementStanding } from './_agreement-standing.js';

/** Signed the version in force (and the Code of Conduct). False shows the sign prompt. */
export function hasCurrentEaserAgreement(profile = {}) {
  return Boolean(
    profile.code_of_conduct_agreed_at
    && contractorAgreementStanding(profile).current
  );
}

/**
 * Holds an agreement that counts where a current one is required: the version
 * in force, or the one before it until 30 days after the Easer was emailed the
 * update (api/_agreement-standing.js). Pass { noticeSentAt } from
 * loadAgreementUpdateNotices; without it the prior version keeps counting.
 * Gates use this; prompts use the one above.
 */
export function hasEaserAgreementInStanding(profile = {}, { now, noticeSentAt } = {}) {
  return Boolean(
    profile.code_of_conduct_agreed_at
    && contractorAgreementStanding(profile, { now, noticeSentAt }).inStanding
  );
}

function bearerToken(req) {
  const authorization = String(req?.headers?.authorization || '');
  return authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
}

function hasActiveApprovedWorkCredentials(profile = {}) {
  return Boolean(
    profile.role === 'assembler'
    && String(profile.status || '').trim().toLowerCase() === 'active'
    && String(profile.application_status || '').trim().toLowerCase() === 'approved'
    && ACTIVE_EASER_TIERS.includes(normalizeAssemblerTier(profile.tier))
    && profile.identity_verified === true
    && Boolean(profile.contractor_agreement_signed_at)
    && Boolean(profile.code_of_conduct_agreed_at)
    && !isEaserClosureBlocking(profile)
  );
}

/**
 * Where a current agreement is required (Easer membership): approved work
 * credentials, the fee, and an agreement in standing. Pass { noticeSentAt }.
 */
export function isActiveApprovedEaserProfile(profile = {}, { now, noticeSentAt } = {}) {
  return hasActiveApprovedWorkCredentials(profile)
    && hasEaserAgreementInStanding(profile, { now, noticeSentAt })
    && isApplicationFeeSatisfied(profile);
}

/**
 * New work: price requests on custom jobs, the same people dispatch and quote
 * invitations reach (getEaserReadiness never reads the version). Owner rule,
 * migrations 115 and 123: an updated agreement is a reminder to sign, never a
 * gate on new work, so the version is not read here. That an agreement and the
 * Code of Conduct were signed at all still is.
 */
export function isJobOfferEaserProfile(profile = {}) {
  return hasActiveApprovedWorkCredentials(profile)
    && isApplicationFeeSatisfied(profile);
}

/**
 * Assigned-work access preserves already accepted customer work when a new
 * agreement version is published. A historical agreement plus all other active
 * account credentials is sufficient only for routes that separately prove
 * booking.assembler_id. This predicate also lets a consistently refund-held
 * Easer finish assigned work; it never grants offers, acceptance, membership,
 * availability, or any other new-job access.
 */
export function isAssignedWorkEaserProfile(profile = {}) {
  const paidRefundHold = profile.application_fee_paid === true
    && profile.payment_confirmed === true
    && hasEaserApplicationFeeRefundHold(profile);
  return hasActiveApprovedWorkCredentials(profile)
    && (
      isApplicationFeeSatisfied(profile)
      || paidRefundHold
    );
}

export async function authenticateBearerUser(req, options = {}) {
  const token = bearerToken(req);
  if (!token) return { ok: false, status: 401, error: 'Unauthorized' };

  const authClient = options.authClient || createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_KEY,
  );
  try {
    const { data: { user } = {}, error } = await authClient.auth.getUser(token);
    if (error || !user) return { ok: false, status: 401, error: 'Invalid or expired session' };
    return { ok: true, user, token };
  } catch (error) {
    console.error('Bearer authentication service failed:', error?.message || error);
    return { ok: false, status: 503, error: 'Authentication could not be verified. Please try again.' };
  }
}

/**
 * Canonical authorization guard for authenticated Easer job APIs.
 * Availability is intentionally not required: an Easer who goes offline must
 * still be able to safely finish or review an already assigned job.
 */
export const EASER_ACCESS_PROFILE_PROJECTION = 'id, role, status, application_status, tier, has_membership, identity_verified, is_owner, contractor_agreement_signed_at, contractor_agreement_version, code_of_conduct_agreed_at, application_fee_paid, payment_confirmed, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status';

async function requireEaserProfile(req, options, predicate, deniedMessage) {
  const authenticated = await authenticateBearerUser(req, options);
  if (!authenticated.ok) return authenticated;

  const sb = options.supabase || getSupabase();
  let profile;
  let error;
  try {
    const result = await sb
      .from('profiles')
      .select(EASER_ACCESS_PROFILE_PROJECTION)
      .eq('id', authenticated.user.id)
      .maybeSingle();
    profile = result.data;
    error = result.error;
  } catch (lookupError) {
    error = lookupError;
  }

  if (error) {
    console.error('Easer authorization profile lookup failed:', error.message || error);
    return { ok: false, status: 503, error: 'Easer access could not be verified. Please try again.' };
  }
  if (!profile || !predicate(profile)) {
    // Carry the raw account status so the client can distinguish "authenticated
    // but suspended/inactive" (403) from "session invalid" (401) and show a clear
    // account-status message instead of bouncing the Easer to the login screen.
    return {
      ok: false,
      status: 403,
      error: deniedMessage,
      accountStatus: profile ? String(profile.status || '').trim().toLowerCase() : null,
    };
  }

  return {
    ...authenticated,
    profile,
    sb,
    applicationFeeRefundHold: hasEaserApplicationFeeRefundHold(profile),
  };
}

export async function requireActiveApprovedEaser(req, options = {}) {
  return requireEaserProfile(
    req,
    options,
    isActiveApprovedEaserProfile,
    'An active, approved Easer account is required.',
  );
}

/** Route guard for new work (price requests): isJobOfferEaserProfile. */
export async function requireJobOfferEaser(req, options = {}) {
  return requireEaserProfile(
    req,
    options,
    isJobOfferEaserProfile,
    'An active, approved Easer account is required.',
  );
}

export async function requireAssignedWorkEaser(req, options = {}) {
  return requireEaserProfile(
    req,
    options,
    isAssignedWorkEaserProfile,
    'An active, approved Easer account with assigned-work access is required.',
  );
}

export function respondWithEaserAccessError(res, access) {
  const body = { error: access?.error || 'Easer access denied' };
  if (access?.accountStatus) body.accountStatus = access.accountStatus;
  return res.status(access?.status || 403).json(body);
}

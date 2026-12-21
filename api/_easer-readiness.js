import Stripe from 'stripe';
import { ACTIVE_EASER_TIERS, normalizeAssemblerTier } from './_assembler-state.js';
import { CONTRACTOR_AGREEMENT_VERSION, agreementStandingLabel, contractorAgreementStanding } from './_agreement-standing.js';
import { isStripeConnectEnabled } from './_stripe-connect.js';
import { isApplicationFeeSatisfied } from './_easer-application-fee.js';
import { isEaserClosureBlocking, normalizeEaserClosureStatus } from './_easer-closure.js';
import { normalizeUsPhone } from './_phone.js';
import { EASER_READINESS_FIELDS } from './_easer-readiness-select.js';

export { isApplicationFeeSatisfied } from './_easer-application-fee.js';

// Job-readiness presentation must distinguish missing evidence from an unmet
// requirement. payment_confirmed is an approval-only legacy alias; Connect is
// payout setup. Neither is evidence required by the canonical job gates below.
export const EASER_REQUIREMENTS_FIELDS = Object.freeze(EASER_READINESS_FIELDS.filter(
  field => !['payment_confirmed', 'stripe_connect_account_id'].includes(field),
));

function clean(value) {
  return String(value || '').trim().toLowerCase();
}

function connectState(profile, account, verificationError) {
  const requirements = account?.requirements || {};
  const currentlyDue = Array.isArray(requirements.currently_due) ? requirements.currently_due : [];
  const pastDue = Array.isArray(requirements.past_due) ? requirements.past_due : [];
  const disabledReason = requirements.disabled_reason || null;

  return {
    connectStarted: !!profile?.stripe_connect_account_id,
    connectVerified: !!account && !verificationError,
    connectComplete: !!(
      account?.details_submitted
      && account?.charges_enabled
      && account?.payouts_enabled
    ),
    payoutsEnabled: account?.payouts_enabled === true,
    chargesEnabled: account?.charges_enabled === true,
    requirementsDueCount: currentlyDue.length + pastDue.length,
    disabledReason,
    verificationError: verificationError || null,
  };
}

/**
 * Owner approval and job readiness are deliberately separate decisions.
 *
 * Approval confirms that a submitted applicant may have an active Easer
 * account. It does not make that account dispatchable. Agreement, code,
 * profile/phone, tier, availability, and (when enabled) Connect requirements
 * remain enforced by getEaserReadiness before the Easer can go online or
 * receive new work.
 */
export function getEaserApprovalReadiness(profile = {}) {
  const applicationStatus = clean(profile.application_status);
  const accountClosureStatus = normalizeEaserClosureStatus(profile);
  const applicationFeeStatusKnown = [
    'application_fee_paid',
    'application_fee_waived',
    'fee_waived_by_owner',
  ].some(field => Object.prototype.hasOwnProperty.call(profile, field));
  // 'waitlist' is a decision ABOUT a submitted application, not a reversal of
  // it. Treating it as unsubmitted made a waitlisted applicant impossible to
  // approve — the owner was told "cannot be approved yet: Application
  // submitted", which is both blocking and nonsense, about a person who had
  // applied, verified identity and accepted the terms.
  const applicationSubmitted = ['applied', 'waitlist'].includes(applicationStatus);
  const identityVerified = profile.identity_verified === true;
  const paidFeeMode = profile.application_fee_paid === true
    && profile.payment_confirmed === true
    && profile.application_fee_waived !== true
    && profile.fee_waived_by_owner !== true;
  const waivedFeeMode = profile.application_fee_paid !== true
    && profile.payment_confirmed !== true
    && (
      profile.application_fee_waived === true
      || profile.fee_waived_by_owner === true
    );
  const applicationFeeSatisfied = isApplicationFeeSatisfied(profile)
    && paidFeeMode !== waivedFeeMode;
  const accountClosureBlocking = isEaserClosureBlocking(accountClosureStatus);
  const missingItems = [];

  if (!applicationSubmitted) missingItems.push('Application submitted');
  if (accountClosureBlocking) {
    missingItems.push(`Account closure ${accountClosureStatus}`);
  }
  if (!applicationFeeStatusKnown || !applicationFeeSatisfied) {
    missingItems.push('Application fee paid or explicitly waived');
  }
  if (!identityVerified) missingItems.push('Identity verified');

  return {
    applicationSubmitted,
    identityVerified,
    applicationFeeStatusKnown,
    applicationFeeSatisfied,
    applicationFeeMode: paidFeeMode ? 'paid' : waivedFeeMode ? 'waived' : 'inconsistent',
    accountClosureStatus,
    accountClosureBlocking,
    missingItems,
    isApprovable: missingItems.length === 0,
  };
}

export function approvalReadinessError(readiness) {
  if (readiness?.isApprovable) return null;
  const missing = readiness?.missingItems || [];
  // missingItems are named as the REQUIREMENT, so joining them straight onto
  // "cannot be approved yet:" produced "cannot be approved yet: Application
  // submitted" — which reads as a reason to approve, not a reason not to. A
  // refusal has to say what is WRONG (Article 14).
  if (!missing.length) return 'Easer cannot be approved yet: approval requirements could not be verified.';
  // "missing:" reads correctly against every requirement name, where
  // rephrasing each one grammatically does not ("no identity verified").
  return `Easer cannot be approved yet. Still missing: ${missing.join(', ')}.`;
}

/**
 * One source of truth for whether an Easer may receive or accept jobs.
 * Payout setup (Stripe Connect) does NOT gate job readiness — an approved Easer
 * can work before finishing payout setup, and the earnings are held until their
 * connected account is payouts-enabled (enforced at payout release, not here).
 * Connect state is still returned (payoutSetupComplete / payoutSetupItems) to
 * drive the payout-setup nudge.
 */
export async function getEaserReadiness(profile = {}, options = {}) {
  const connectRequired = options.connectRequired ?? isStripeConnectEnabled();
  const requireAvailability = options.requireAvailability !== false;
  const tier = normalizeAssemblerTier(profile.tier);
  const applicationStatus = clean(profile.application_status);
  const accountClosureStatus = normalizeEaserClosureStatus(profile);
  const applicationFeeStatusKnown = [
    'application_fee_paid',
    'application_fee_waived',
    'fee_waived_by_owner',
  ].some(field => Object.prototype.hasOwnProperty.call(profile, field));

  // api/_agreement-standing.js owns the agreement rule, including the 30-day
  // window for the version before the current one, counted from the day the
  // owner emailed the update. A caller that shows or uses the window passes
  // options.agreementNoticeSentAt (loadAgreementUpdateNotices); job readiness
  // never depends on it.
  const agreement = contractorAgreementStanding(profile, { now: options.now, noticeSentAt: options.agreementNoticeSentAt });
  const flags = {
    connectRequired,
    applicationSubmitted: ['applied', 'approved', 'waitlist'].includes(applicationStatus),
    contractorAgreementAccepted: !!profile.contractor_agreement_signed_at,
    codeOfConductAccepted: !!profile.code_of_conduct_agreed_at,
    agreementVersion: profile.contractor_agreement_version || null,
    // Signed the version in force. False drives the "review and sign" prompt.
    agreementCurrent: agreement.current,
    // Counts wherever a current agreement is required: current, or the prior
    // version until its window ends.
    agreementInStanding: agreement.inStanding,
    agreementStanding: agreement.state,
    agreementUpdateDueDate: agreement.dueDate,
    agreementNoticeSentAt: agreement.noticeSentAt,
    agreementStandingLabel: agreementStandingLabel(agreement),
    identityVerified: profile.identity_verified === true,
    ownerApproved: clean(profile.status) === 'active' && applicationStatus === 'approved',
    tierEligible: ACTIVE_EASER_TIERS.includes(tier),
    available: profile.is_available === true,
    phoneAvailable: normalizeUsPhone(profile.phone) !== null,
    // The owner asked for a new profile photo (migration 108); cleared on upload.
    profilePhotoRequested: profile.profile_photo_requested_at != null,
    jobTextsEnabled: Boolean(
      normalizeUsPhone(profile.phone)
      && profile.sms_consent_at
      && !profile.sms_opted_out_at
    ),
    applicationFeeStatusKnown,
    applicationFeeSatisfied: isApplicationFeeSatisfied(profile),
    // The assignment trigger (migration 095) refuses on these five, and this
    // function did not read any of them. An Easer could therefore pass every
    // API check and still be rejected by the database, with no missingItems to
    // explain it — one rule in two places, disagreeing (Articles 1-3).
    applicationDecisionInFlight: profile.application_decision_key != null,
    applicationFeeRefundBlocking: (
      profile.application_fee_refunded === true
      || Number(profile.application_fee_refunded_cents || 0) !== 0
      || Number(profile.application_fee_refund_pending_cents || 0) !== 0
      || profile.application_fee_refund_review_required_at != null
    ),
    accountClosureStatus,
    accountClosureBlocking: isEaserClosureBlocking(accountClosureStatus),
  };

  let account = options.stripeAccount;
  let verificationError = null;

  if (connectRequired && account === undefined) {
    if (!profile.stripe_connect_account_id) {
      account = null;
    } else if (!process.env.STRIPE_SECRET_KEY && !options.stripeClient) {
      verificationError = 'Stripe Connect cannot be verified because Stripe is not configured';
      account = null;
    } else {
      try {
        const stripe = options.stripeClient || new Stripe(process.env.STRIPE_SECRET_KEY);
        account = await stripe.accounts.retrieve(profile.stripe_connect_account_id);
      } catch (err) {
        verificationError = err?.message || 'Stripe Connect verification failed';
        account = null;
      }
    }
  }

  const connect = connectState(profile, account, verificationError);
  const missingItems = [];

  if (!flags.applicationSubmitted) missingItems.push('Application submitted');
  if (flags.accountClosureBlocking) {
    missingItems.push(`Account closure ${flags.accountClosureStatus}`);
  }
  // Explicit profile reads (owner approval/readiness) must prove paid-or-waived.
  // A few legacy dispatch projections do not yet select these columns; the
  // database transition trigger in migration 034 still blocks new unpaid
  // profiles from becoming active/approved/available.
  if (flags.applicationFeeStatusKnown && !flags.applicationFeeSatisfied) {
    missingItems.push('Application fee paid or explicitly waived');
  }
  if (!flags.contractorAgreementAccepted) missingItems.push('Contractor agreement accepted');
  // A newer agreement version is a reminder to sign, never a gate: an Easer who
  // signed an earlier version keeps receiving and accepting offers. agreementCurrent
  // stays in the result so the sign prompt can render.
  if (!flags.codeOfConductAccepted) missingItems.push('Code of conduct accepted');
  if (!flags.identityVerified) missingItems.push('Identity verified');
  if (!flags.ownerApproved) missingItems.push('Owner approved');
  if (!flags.tierEligible) missingItems.push('Valid Easer tier');
  if (!flags.phoneAvailable) missingItems.push('Valid 10-digit U.S. phone number on file');
  if (!flags.jobTextsEnabled) missingItems.push('Job texts enabled');
  if (flags.profilePhotoRequested) missingItems.push('New profile photo requested');
  const availabilityItemIndex = missingItems.length;
  // Named, not generic: these are the two the database used to reject silently.
  if (flags.applicationFeeRefundBlocking) {
    missingItems.push('Application fee refund resolved (a refund is recorded, pending, or under review)');
  }
  if (flags.applicationDecisionInFlight) {
    missingItems.push('Application decision finished (one is still in progress)');
  }

  // Derive setup presentation from the same gates before availability is added.
  // Stored null/false values are evidence; an omitted or undefined column is not.
  const requirementsVerified = EASER_REQUIREMENTS_FIELDS.every(field => (
    Object.prototype.hasOwnProperty.call(profile, field) && profile[field] !== undefined
  ));
  const requirementsMissingItems = requirementsVerified ? [...missingItems] : [];
  const requirementsReady = requirementsVerified ? requirementsMissingItems.length === 0 : null;
  const offerStatus = !requirementsVerified ? 'unverified'
    : !requirementsReady ? 'action_required'
      : flags.available ? 'ready' : 'offline';
  if (requireAvailability && !flags.available) {
    missingItems.splice(availabilityItemIndex, 0, 'Online and available');
  }

  // Payout setup (Stripe Connect) does NOT block job offers. An approved Easer
  // can receive and accept jobs before finishing payout setup; the earnings are
  // simply held — release-payouts only transfers once the connected account is
  // payouts-enabled. These items drive the payout-setup nudge, not readiness.
  const payoutSetupItems = [];
  if (connectRequired) {
    if (!connect.connectStarted) payoutSetupItems.push('Stripe Connect started');
    if (!connect.connectVerified) payoutSetupItems.push('Stripe Connect status verified');
    if (!connect.connectComplete) payoutSetupItems.push('Stripe Connect complete');
    if (!connect.payoutsEnabled) payoutSetupItems.push('Stripe payouts enabled');
    if (connect.requirementsDueCount > 0) {
      payoutSetupItems.push(`Stripe requirements due: ${connect.requirementsDueCount}`);
    }
    if (connect.disabledReason) payoutSetupItems.push(`Stripe disabled reason: ${connect.disabledReason}`);
  }
  const payoutSetupComplete = !connectRequired || payoutSetupItems.length === 0;

  return {
    ...flags,
    ...connect,
    tier,
    accountStatus: clean(profile.status),
    currentAgreementVersion: CONTRACTOR_AGREEMENT_VERSION,
    missingItems,
    requirementsVerified,
    requirementsMissingItems,
    requirementsReady,
    offerStatus,
    payoutSetupRequired: connectRequired,
    payoutSetupComplete,
    payoutSetupItems,
    isReady: missingItems.length === 0,
    finalStatus: missingItems.length === 0 ? 'READY FOR JOBS' : 'ACTION REQUIRED',
  };
}

// The internal missing-item labels name internal actors and internal steps.
// An Easer must never be shown "Owner approved" - they are waiting on
// AssembleAtEase, not on a person. This is the single mapping from internal
// labels to the ones an Easer is allowed to read; it lives beside the labels it
// translates so the two cannot drift apart.
export function publicMissingItems(readiness = {}) {
  const publicItems = [];
  const missing = Array.isArray(readiness.missingItems) ? readiness.missingItems : [];
  if (missing.some(item => /application fee/i.test(item))) publicItems.push('Application payment complete');
  if (missing.some(item => /identity/i.test(item))) publicItems.push('Identity verification complete');
  if (missing.some(item => /owner approved/i.test(item))) publicItems.push('Application approved');
  if (missing.some(item => /phone/i.test(item))) publicItems.push('Phone number added');
  if (missing.some(item => /contractor agreement/i.test(item))) publicItems.push('Contractor agreement accepted');
  if (missing.some(item => /code of conduct/i.test(item))) publicItems.push('Code of Conduct accepted');
  if (missing.some(item => /job texts/i.test(item))) publicItems.push('Job texts turned on');
  if (missing.some(item => /profile photo/i.test(item))) publicItems.push('New profile photo');
  if (missing.some(item => /availability|online and available/i.test(item))) publicItems.push('Availability enabled');
  if (missing.some(item => /stripe|payout/i.test(item))) publicItems.push('Payout setup complete');
  if (missing.some(item => /account closure/i.test(item))) publicItems.push('Account available for jobs');
  return publicItems;
}

// Easer-facing counterpart to readinessError(), which is owner-facing and keeps
// the internal labels.
export function publicReadinessError(readiness) {
  if (readiness?.isReady) return null;
  const missing = publicMissingItems(readiness);
  return missing.length
    ? `Your account is not ready for jobs yet. Still needed: ${missing.join(', ')}.`
    : 'Your account is not ready for jobs yet. AssembleAtEase is reviewing your application.';
}
export function readinessError(readiness) {
  if (readiness?.isReady) return null;
  const missing = readiness?.missingItems || [];
  // The same trap approvalReadinessError documents above: missingItems are
  // named as the REQUIREMENT, so "not ready for jobs: Job texts enabled" reads
  // as though having texts enabled were the problem. "Still missing:" reads
  // correctly against every requirement name (Article 14).
  return missing.length
    ? `Easer is not ready for jobs. Still missing: ${missing.join(', ')}.`
    : 'Easer is not ready for jobs: readiness could not be verified.';
}

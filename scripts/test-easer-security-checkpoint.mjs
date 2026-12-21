import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  buildIdentityResumeUrl,
  CONTRACTOR_AGREEMENT_VERSION,
  ensureIdentityResumeToken,
  IDENTITY_RESUME_TOKEN_TTL_MS,
  isIdentityResumeTokenValid,
  recordAgreementAcceptance,
  rotateIdentityResumeToken,
  updateProfileRequired,
} from '../api/_assembler-onboarding.js';
import {
  hasCurrentEaserAgreement,
  isActiveApprovedEaserProfile,
  requireActiveApprovedEaser,
} from '../api/_easer-access.js';
import {
  EASER_APPLICATION_FEE_CENTS,
  EASER_APPLICATION_FEE_CURRENCY,
  getEaserApplicationFeeStatus,
} from '../api/_easer-application-fee.js';
import { getEaserReadiness, isApplicationFeeSatisfied } from '../api/_easer-readiness.js';
import { deriveOfferLocation } from '../api/booking/my-assignments.js';

const now = Date.now();
const validTokenProfile = {
  identity_resume_token: 'a'.repeat(96),
  identity_resume_token_expires_at: new Date(now + 60_000).toISOString(),
};
assert.equal(isIdentityResumeTokenValid(validTokenProfile, now), true);
assert.equal(isIdentityResumeTokenValid({ ...validTokenProfile, identity_resume_token_expires_at: new Date(now).toISOString() }, now), false);
assert.equal(isIdentityResumeTokenValid({ identity_resume_token: 'legacy-without-expiry' }, now), false);
assert.ok(IDENTITY_RESUME_TOKEN_TTL_MS >= 60 * 60 * 1000);
assert.ok(IDENTITY_RESUME_TOKEN_TTL_MS <= 7 * 24 * 60 * 60 * 1000);
assert.match(buildIdentityResumeUrl('safe_token'), /token=safe_token$/);
assert.throws(() => buildIdentityResumeUrl(''), /required/);

function profileUpdateMock(result) {
  const state = { updates: null, profileId: null, calls: 0, filters: [], ledger: [] };
  // Agreement acceptance first reads the signature on file and appends the
  // ledger (api/_agreement-versions.js); those reads and rows are kept apart
  // from the profile update this mock checks.
  const held = { contractor_agreement_version: null, contractor_agreement_signed_at: null };
  function profilesChain() {
    let reading = true;
    const chain = {
      update(updates) { reading = false; state.updates = updates; return chain; },
      eq(field, value) {
        if (!reading) {
          state.filters.push({ operator: 'eq', field, value });
          if (field === 'id') state.profileId = value;
        }
        return chain;
      },
      gt(field, value) { state.filters.push({ operator: 'gt', field, value }); return chain; },
      select(value) {
        if (reading) assert.match(value, /^contractor_agreement_version, /);
        else assert.equal(value, 'id');
        return chain;
      },
      async maybeSingle() {
        if (reading) return { data: held, error: null };
        state.calls += 1;
        return result;
      },
    };
    return chain;
  }
  return {
    sb: {
      from(table) {
        if (table === 'agreement_acceptances') {
          return { async insert(row) { state.ledger.push(row); return { error: null }; } };
        }
        assert.equal(table, 'profiles');
        return profilesChain();
      },
    },
    state,
  };
}
{
  const { sb, state } = profileUpdateMock({ data: { id: 'profile-1' }, error: null });
  const agreement = await recordAgreementAcceptance(sb, {
    profileId: 'profile-1',
    signedName: 'Test Easer',
    agreementIp: '127.0.0.1',
    agreementUserAgent: 'test-agent',
    rotateResumeToken: true,
    expectedResumeToken: 'old-token',
  });
  assert.match(agreement.resumeToken, /^[a-f0-9]{96}$/);
  assert.equal(state.updates.identity_resume_token, agreement.resumeToken);
  assert.ok(state.filters.some(filter => filter.field === 'identity_resume_token' && filter.value === 'old-token'));
  assert.ok(state.filters.some(filter => filter.operator === 'gt' && filter.field === 'identity_resume_token_expires_at'));
}
{
  const { sb } = profileUpdateMock({ data: null, error: null });
  await assert.rejects(recordAgreementAcceptance(sb, {
    profileId: 'profile-1',
    signedName: 'Test Easer',
    agreementIp: '127.0.0.1',
    agreementUserAgent: 'test-agent',
    rotateResumeToken: true,
    expectedResumeToken: 'replayed-token',
  }), /already used or expired/);
}

{
  const { sb } = profileUpdateMock({ data: null, error: { message: 'database unavailable' } });
  await assert.rejects(updateProfileRequired(sb, 'profile-1', { identity_verified: true }, 'test truth'), /database unavailable/);
}
{
  const { sb } = profileUpdateMock({ data: null, error: null });
  await assert.rejects(updateProfileRequired(sb, 'profile-1', { identity_verified: true }, 'test truth'), /profile not found/i);
}
{
  const { sb, state } = profileUpdateMock({ data: { id: 'profile-1' }, error: null });
  await recordAgreementAcceptance(sb, {
    profileId: 'profile-1',
    signedName: 'Test Easer',
    agreementIp: '127.0.0.1',
    agreementUserAgent: 'test-agent',
  });
  assert.equal(state.updates.contractor_agreement_version, CONTRACTOR_AGREEMENT_VERSION);
  assert.equal(state.updates.contractor_agreement_signed_name, 'Test Easer');
  assert.equal(state.ledger.at(-1)?.version, CONTRACTOR_AGREEMENT_VERSION, 'the acceptance is in the ledger too');
}
{
  const { sb, state } = profileUpdateMock({ data: { id: 'profile-1' }, error: null });
  const rotated = await rotateIdentityResumeToken(sb, 'profile-1');
  assert.match(rotated, /^[a-f0-9]{96}$/);
  assert.equal(state.updates.identity_resume_token, rotated);
  assert.ok(Date.parse(state.updates.identity_resume_token_expires_at) > Date.now());
}
{
  let queried = false;
  const token = await ensureIdentityResumeToken({ from() { queried = true; } }, validTokenProfile);
  assert.equal(token, validTokenProfile.identity_resume_token);
  assert.equal(queried, false, 'a valid unexpired token should not rotate unexpectedly');
}

const activeApproved = {
  role: 'assembler',
  status: 'active',
  application_status: 'approved',
  tier: 'starter',
  identity_verified: true,
  contractor_agreement_signed_at: '2026-07-13T00:00:00.000Z',
  contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
  code_of_conduct_agreed_at: '2026-07-13T00:00:00.000Z',
  application_fee_waived: true,
};
assert.equal(isActiveApprovedEaserProfile(activeApproved), true);
assert.equal(isActiveApprovedEaserProfile({ ...activeApproved, status: 'suspended' }), false);
assert.equal(isActiveApprovedEaserProfile({ ...activeApproved, application_status: 'applied' }), false);
assert.equal(isActiveApprovedEaserProfile({ ...activeApproved, role: 'customer' }), false);
assert.equal(isActiveApprovedEaserProfile({ ...activeApproved, identity_verified: false }), false);
assert.equal(isActiveApprovedEaserProfile({ ...activeApproved, application_fee_refunded: true }), false);
assert.equal(isActiveApprovedEaserProfile({
  ...activeApproved,
  application_fee_waived: false,
  application_fee_paid: false,
  fee_waived_by_owner: false,
}), false);

function easerAccessMocks(profileResult) {
  const authClient = {
    auth: {
      async getUser(token) {
        assert.equal(token, 'test-token');
        return { data: { user: { id: 'easer-1', email: 'easer@example.com' } }, error: null };
      },
    },
  };
  const chain = {
    select() { return chain; },
    eq(field, value) { assert.equal(field, 'id'); assert.equal(value, 'easer-1'); return chain; },
    async maybeSingle() { return profileResult; },
  };
  const supabase = { from(table) { assert.equal(table, 'profiles'); return chain; } };
  return { authClient, supabase };
}

{
  const mocks = easerAccessMocks({ data: { id: 'easer-1', ...activeApproved }, error: null });
  const access = await requireActiveApprovedEaser({ headers: { authorization: 'Bearer test-token' } }, mocks);
  assert.equal(access.ok, true);
  assert.equal(access.user.id, 'easer-1');
}
{
  const mocks = easerAccessMocks({ data: { id: 'easer-1', ...activeApproved, status: 'suspended' }, error: null });
  const access = await requireActiveApprovedEaser({ headers: { authorization: 'Bearer test-token' } }, mocks);
  assert.deepEqual({ ok: access.ok, status: access.status }, { ok: false, status: 403 });
}

assert.equal(isApplicationFeeSatisfied({ application_fee_paid: true }), true);
assert.equal(isApplicationFeeSatisfied({ application_fee_waived: true }), true);
assert.equal(isApplicationFeeSatisfied({ fee_waived_by_owner: true }), true);
assert.equal(isApplicationFeeSatisfied({ application_fee_paid: true, application_fee_refunded: true }), false);
assert.equal(isApplicationFeeSatisfied({ application_fee_paid: false, application_fee_waived: false }), false);
assert.equal(EASER_APPLICATION_FEE_CENTS, 3000);
assert.equal(EASER_APPLICATION_FEE_CURRENCY, 'usd');

function applicationFeeStatusMock(result) {
  const chain = {
    select() { return chain; },
    eq() { return chain; },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return { from(table) { assert.equal(table, 'profiles'); return chain; } };
}
// Owner, 2026-11-11 / 2026-11-22: no fee in a hub until it has five active Easers (was six); no fee outside the hubs.
const easersAt = (zip, n, extra = {}) => Array.from({ length: n }, () => ({ zip, is_demo_account: false, ...extra }));
const feeFor = (rows, zip) => getEaserApplicationFeeStatus(applicationFeeStatusMock({ data: rows, error: null }), { zip });
const availableFeeStatus = await feeFor(easersAt('78701', 4), '78745');
assert.equal(availableFeeStatus.waiverAvailable, true, 'Austin with four active Easers: no fee');
assert.equal(availableFeeStatus.amountCents, 0);
const fullFeeStatus = await feeFor(easersAt('78701', 5), '78745');
assert.equal(fullFeeStatus.waiverAvailable, false, 'Austin with five: the fee applies');
assert.equal(fullFeeStatus.amountCents, EASER_APPLICATION_FEE_CENTS);
assert.equal((await feeFor([...easersAt('78701', 4), ...easersAt('78701', 1, { is_demo_account: true })], '78745')).waiverAvailable, true, 'the demo account never counts');
assert.equal((await feeFor(easersAt('78701', 5), '77002')).waiverAvailable, true, 'one full hub does not close another');
assert.equal((await feeFor(easersAt('75227', 5), '76102')).waiverAvailable, false, 'Fort Worth counts with Dallas');
assert.equal((await feeFor(easersAt('78701', 5), '75701')).waiverAvailable, true, 'outside the hubs: no fee');
assert.equal((await feeFor(easersAt('78701', 5), '')).waiverAvailable, false, 'no ZIP yet: no promise of no fee unless every hub is free');
assert.equal((await feeFor(easersAt('78701', 4), '')).waiverAvailable, true);
await assert.rejects(
  getEaserApplicationFeeStatus(applicationFeeStatusMock({ data: null, error: { message: 'count failed' } }), { zip: '78745' }),
  /count failed/,
);

const readyProfile = {
  ...activeApproved,
  contractor_agreement_signed_at: '2026-07-13T00:00:00.000Z',
  code_of_conduct_agreed_at: '2026-07-13T00:00:00.000Z',
  contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
  identity_verified: true,
  is_available: true,
  phone: '512-555-0100',
  sms_consent_at: '2026-07-13T00:00:00.000Z',
  application_fee_paid: false,
  application_fee_waived: false,
  fee_waived_by_owner: false,
};
const unpaidReadiness = await getEaserReadiness(readyProfile, { connectRequired: false });
assert.equal(unpaidReadiness.isReady, false);
assert.ok(unpaidReadiness.missingItems.includes('Application fee paid or explicitly waived'));
const waivedReadiness = await getEaserReadiness({ ...readyProfile, application_fee_waived: true }, { connectRequired: false });
assert.equal(waivedReadiness.isReady, true);
const ownerWaivedReadiness = await getEaserReadiness({ ...readyProfile, fee_waived_by_owner: true }, { connectRequired: false });
assert.equal(ownerWaivedReadiness.isReady, true);
const currentAgreementProfile = { ...readyProfile, application_fee_waived: true };
assert.equal(hasCurrentEaserAgreement(currentAgreementProfile), true);
assert.equal(isActiveApprovedEaserProfile(currentAgreementProfile), true);
assert.equal(hasCurrentEaserAgreement({ ...currentAgreementProfile, contractor_agreement_version: 'old' }), false);
assert.equal(isActiveApprovedEaserProfile({ ...currentAgreementProfile, contractor_agreement_version: 'old' }), false);

assert.equal(deriveOfferLocation('123 Main Street Apt 4, Austin, TX 78701, USA'), 'Austin, TX 78701');
assert.equal(deriveOfferLocation('123 Main Street, Round Rock, TX, 78664'), 'Round Rock, TX 78664');
// The address field is free text, so the segment before the state can be a
// person's name. It must never be echoed to a pro who has not accepted. The
// ZIP still is, because that is what answers "how far is this?" and it
// identifies a service area rather than a household.
const unrecognisedCity = deriveOfferLocation('123 Main Street, Private Person, TX 78701');
assert.equal(unrecognisedCity, 'TX 78701');
assert.doesNotMatch(unrecognisedCity, /Private|Person/i, 'free-text city must never be echoed pre-acceptance');
// No usable ZIP means no location claim at all -- never a metro it is not in.
assert.equal(deriveOfferLocation('123 Main Street, Austin, TX'), 'Texas service area');
assert.doesNotMatch(deriveOfferLocation('5 Oak Dr, Lubbock, TX 79401'), /Austin/, 'a far-market job must never be labelled Austin');
assert.doesNotMatch(deriveOfferLocation('123 Main Street Apt 4, Austin, TX 78701'), /123|Main|Apt/i);

const load = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [
  applyApi,
  verificationApi,
  webhookApi,
  webhookAlias,
  assignmentsApi,
  statusApi,
  evidenceApi,
  messageApi,
  applicationFeeHelper,
  applicationFeeStatusApi,
  ownerAddEaserApi,
  migration,
] = await Promise.all([
  load('api/assembler/apply.js'),
  load('api/assembler/verification-link.js'),
  load('api/assembler/stripe-webhook.js'),
  load('api/webhook/stripe-identity.js'),
  load('api/booking/my-assignments.js'),
  load('api/booking/easer-status.js'),
  load('api/booking/upload-evidence.js'),
  load('api/booking/message.js'),
  load('api/_easer-application-fee.js'),
  load('api/assembler/application-fee-status.js'),
  load('api/owner/add-easer.js'),
  load('api/migrations/034_easer_onboarding_and_message_security.sql'),
]);

assert.match(applyApi, /An application with this email already exists/);
assert.ok(
  applyApi.indexOf('if (existingProfile)') < applyApi.indexOf('auth.admin.createUser'),
  'repeat applications must stop before any auth/profile mutation',
);
assert.match(applyApi, /claimFoundingEaserApplicationStatus/);
assert.match(applicationFeeHelper, /claim_founding_easer_waiver/);
assert.match(applicationFeeStatusApi, /getEaserApplicationFeeStatus/);
assert.doesNotMatch(applyApi, /waiving application fee for launch safety/);
assert.match(applyApi, /APPLICATION_FEE_PAYMENT_REQUIRED/);
assert.match(applyApi, /APPLICATION_PAYMENT_PENDING/);
assert.match(applyApi, /createApplicationFeeContinuationToken/);
assert.match(applyApi, /finalizeEaserApplicationSubmission/);
assert.doesNotMatch(applyApi, /paymentMethodId/);
assert.doesNotMatch(applyApi, /if \(!foundingApplication\.feeWaived && !paymentIntentId\)/);
const publicSuccessBuilder = applyApi.slice(
  applyApi.indexOf('function applicationSuccessResponse'),
  applyApi.indexOf('\nasync function cleanupFreshApplicant'),
);
assert.doesNotMatch(publicSuccessBuilder, /verificationResumeUrl|verificationUrl/, 'anonymous application response must not disclose an Identity bearer URL');
assert.match(verificationApi, /identity_resume_token_expires_at/);
assert.match(verificationApi, /isIdentityResumeTokenValid/);
assert.match(verificationApi, /identity_resume_link_reissued/);
assert.match(verificationApi, /replacementSent/);
assert.match(verificationApi, /Agreement acceptance could not be saved/);
assert.match(verificationApi, /signed name must match the full legal name/i);
assert.match(ownerAddEaserApi, /time-limited onboarding link/);
assert.doesNotMatch(ownerAddEaserApi, /reusable onboarding link/);
assert.match(ownerAddEaserApi, /emailDelivered/);
// The verified/retry writes live in one module both ID providers call
// (api/_identity-outcome.js, 2026-11-21); the webhook must route through it.
assert.match(webhookApi, /recordIdentityVerified\(sb, \{/);
assert.match(webhookApi, /recordIdentityRetry\(sb, \{/);
const identityOutcome = await readFile(new URL('../api/_identity-outcome.js', import.meta.url), 'utf8');
assert.match(identityOutcome, /updateProfileRequired/);
assert.match(identityOutcome, /identity_resume_token_expires_at:\s*null/);
assert.match(webhookApi, /Webhook processing failed and is retryable/);
assert.match(webhookAlias, /export \{ default \} from '\.\.\/assembler\/stripe-webhook\.js'/);

for (const [name, source] of [
  ['my assignments', assignmentsApi],
  ['Easer status', statusApi],
  ['evidence upload', evidenceApi],
  ['messages', messageApi],
]) {
  // Both canonical guards live in _easer-access.js and enforce the same
  // active/approved/identity/agreement/closure-blocking credential set. The
  // assigned-work endpoints use requireAssignedWorkEaser so a fee-refund-held
  // Easer can still finish work already bound to them (scoped by assembler_id),
  // while new-offer access stays paused. Reject any ad-hoc/inline guard.
  assert.match(
    source,
    /require(?:ActiveApproved|AssignedWork)Easer/,
    `${name} must use a canonical _easer-access guard`,
  );
}
assert.match(messageApi, /bk\.assembler_id !== easerAccess\.user\.id/);
assert.match(messageApi, /select\('id, booking_id, sender, sender_user_id, recipient_type, recipient_user_id, body, created_at, read_at'\)/);
assert.match(messageApi, /sender_user_id\.eq\.\$\{easerAccess\.user\.id\},recipient_user_id\.eq\.\$\{easerAccess\.user\.id\}(,sender\.eq\.customer)?/);
assert.doesNotMatch(messageApi, /sender\.eq\.assembler,recipient_type\.eq\.assembler/);
assert.match(messageApi, /sender_user_id:\s*authenticatedUser\?\.id \|\| null/);
assert.match(messageApi, /recipient_type:\s*resolvedRecipient/);
assert.match(messageApi, /recipient_user_id:\s*\(resolvedSender === 'owner' && resolvedRecipient === 'assembler'\)[\s\S]*?\|\| \(resolvedSender === 'customer' && resolvedRecipient === 'assembler'\)[\s\S]*?booking\.assembler_id/);
assert.match(messageApi, /message\.recipient_user_id === easerAccess\.user\.id/);
assert.match(messageApi, /readQuery = readQuery\.eq\('recipient_user_id', easerAccess\.user\.id\)/);
assert.match(messageApi, /\.eq\('recipient_type', readRecipient\)/);
assert.match(messageApi, /message_notification_failed/);
assert.match(messageApi, /Message saved, but the notification was not delivered/);
assert.match(assignmentsApi, /_offer_location = deriveOfferLocation/);
assert.match(assignmentsApi, /delete b\.address/);
assert.doesNotMatch(assignmentsApi, /if \(!agreementCurrent\)[\s\S]{0,200}current_agreement_required/,
  'a stale agreement must not hide pending offers');
assert.match(assignmentsApi, /agreement_update_available/,
  'a stale agreement must still produce a reminder');
assert.match(assignmentsApi, /newOffersAllowed:\s*!applicationFeeRefundHold/,
  'assignment responses must disclose the server-authoritative offer-access state');

const dashboardPage = await load('assembler/index.html');
assert.match(dashboardPage, /agreementRequired === 'true'/,
  'urgent jobs must not hide a required agreement action');
assert.match(dashboardPage, /Job readiness could not be verified\. No job information was loaded/,
  'dashboard must fail closed when readiness cannot be verified');
const assignmentsPage = await load('assembler/my-assignments.html');
assert.match(assignmentsPage, /An updated version needs your signature/);
assert.match(assignmentsPage, /APP\.privateFetch\(boundUserId, '\/api\/assembler\/readiness'/,
  'assignment page must verify readiness through the identity-bound request controller before revealing job content');
const profileUpdateMigration = await load('api/migrations/059_easer_profile_update_projection.sql');
const profileUpdateRevokeMigration = await load('api/migrations/060_revoke_legacy_easer_profile_update.sql');
assert.match(profileUpdateMigration, /RETURNS TABLE \([\s\S]*id uuid,[\s\S]*full_name text,[\s\S]*is_available boolean[\s\S]*\)/,
  'profile update response must use an explicit Easer-facing projection');
assert.doesNotMatch(profileUpdateMigration, /RETURNS TABLE \([\s\S]*identity_resume_token|RETURNS TABLE \([\s\S]*stripe_connect_account_id|RETURNS TABLE \([\s\S]*w9_notes/,
  'profile update response must exclude internal identity, payout, and tax fields');
assert.match(profileUpdateRevokeMigration, /REVOKE ALL ON FUNCTION public\.update_own_easer_profile\(jsonb\) FROM PUBLIC, anon, authenticated, service_role/,
  'authenticated browsers must lose direct access to the legacy full-row profile RPC');
assert.match(profileUpdateMigration, /GRANT EXECUTE ON FUNCTION public\.update_own_easer_profile_safe\(jsonb\) TO authenticated/,
  'authenticated Easers must retain access to the safe profile update RPC');
const ownerDashboardPage = await load('owner/index.html');
assert.doesNotMatch(ownerDashboardPage, /var dispatchEligible =/,
  'owner dashboard must not duplicate a partial browser-side dispatch eligibility rule');
assert.match(ownerDashboardPage, /authoritativeDispatchChip\.textContent = presentation\.label/,
  'owner dispatch label must come from the server-authoritative readiness response');
assert.match(ownerDashboardPage, /asm-dispatch-chip[\s\S]*Checking\.\.\./,
  'owner modal must remain neutral while readiness is loading');

assert.match(migration, /pg_advisory_xact_lock/);
assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.claim_founding_easer_waiver\(uuid, integer\)\s+TO service_role/);
assert.match(migration, /profiles_guard_easer_fee_readiness/);
assert.match(migration, /application_fee_refunded/);
assert.match(migration, /application_fee_refund_id/);
assert.match(migration, /ALTER TABLE public\.messages ENABLE ROW LEVEL SECURITY/);
assert.match(migration, /messages_assigned_active_easer_select/);
assert.match(migration, /SECURITY DEFINER[\s\S]*can_read_easer_booking_messages|can_read_easer_booking_messages[\s\S]*SECURITY DEFINER/);
assert.match(migration, /REVOKE ALL ON TABLE public\.messages FROM PUBLIC, anon, authenticated/);
assert.match(migration, /GRANT SELECT ON TABLE public\.messages TO authenticated/);

console.log('test-easer-security-checkpoint: PASS');

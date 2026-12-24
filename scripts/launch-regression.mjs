import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  computeBookingFinancialSummary,
  computeBookingSplitFromSnapshot,
  computeCancellationFee,
  getServiceCallFeeCents,
  getServiceCallZone,
  isActiveInstantBookingZip,
  isAutomaticDispatchZip,
  isTexasZip,
} from '../api/_source-of-truth.js';
import { hasEffectiveEaserMembership } from '../api/_easer-membership.js';
import { getEaserReadiness } from '../api/_easer-readiness.js';
import { CONTRACTOR_AGREEMENT_VERSION } from '../api/_assembler-onboarding.js';
import { canTransitionBookingStatus } from '../api/booking/_workflow-engine.js';
import { redactAssignmentCustomerData } from '../api/booking/my-assignments.js';
import {
  deriveGuestMutationToken,
  guestMutationTokenHash,
  safeTokenHashMatch,
} from '../api/_payment-security.js';
import { formatUsPhone, normalizeUsPhone } from '../api/_phone.js';
import { getBookingCatalog } from '../api/_pricing.js';
import { customerOwnsBooking } from '../api/booking/_customer-booking-auth.js';

function source(file) {
  return readFileSync(file, 'utf8');
}

assert.equal(normalizeUsPhone('512-555-0123'), '+15125550123');
assert.equal(normalizeUsPhone('+1 512-555-0123'), '+15125550123');
assert.equal(normalizeUsPhone('1'), null, 'A one-digit phone must never create or strand a booking');
assert.equal(normalizeUsPhone('(737) 555-0100'), '+17375550100');
assert.equal(formatUsPhone('+1 737 555 0100'), '737-555-0100');
assert.equal(normalizeUsPhone('512-555-012'), null);

assert.equal(customerOwnsBooking({ customer_id: 'customer-1', customer_email: 'same@example.com' }, { id: 'customer-1', email: 'same@example.com' }), true);
assert.equal(customerOwnsBooking({ customer_id: 'customer-2', customer_email: 'same@example.com' }, { id: 'customer-1', email: 'same@example.com' }), false, 'A bound booking must never fall back to email ownership');
assert.equal(customerOwnsBooking({ customer_id: null, customer_email: ' Legacy@Example.com ' }, { id: 'customer-1', email: 'legacy@example.com' }), true, 'Legacy unbound bookings may use exact normalized email ownership');
assert.equal(customerOwnsBooking({ customer_id: null, customer_email: 'other@example.com' }, { id: 'customer-1', email: 'legacy@example.com' }), false);

// Booking is open statewide: every valid Texas ZIP may book. This is safe ONLY
// because auto-dispatch stays narrow (asserted below) - a far-market booking is
// flagged needs_manual_dispatch and can never auto-offer to an Austin Easer.
assert.equal(isActiveInstantBookingZip('78701'), true, 'Austin books');
assert.equal(isActiveInstantBookingZip('78205'), true, 'San Antonio books');
assert.equal(isActiveInstantBookingZip('75201'), true, 'Dallas books (then waits for owner assignment)');
assert.equal(isActiveInstantBookingZip('77002'), true, 'Houston books');
assert.equal(isActiveInstantBookingZip('79901'), true, 'El Paso books (then waits for owner assignment)');
assert.equal(isActiveInstantBookingZip('88510'), true, 'El Paso 885 ZIPs book');
assert.equal(isActiveInstantBookingZip('90210'), false, 'A non-Texas ZIP must never take a booking');
// The load-bearing safety guarantee: auto-dispatch is NOT statewide. It covers
// only markets with ready local Easers, so a far-market job can never blast to
// an Easer hours away. Austin from the start; San Antonio added 2026-09-23 once
// two ready Easers lived there; Greater Houston (770-775) added 2026-11-18 on the
// owner's authorization. Everywhere else still waits for the owner.
assert.equal(isAutomaticDispatchZip('78701'), true, 'Austin auto-dispatches');
assert.equal(isAutomaticDispatchZip('78664'), true, 'Austin metro list auto-dispatches');
assert.equal(isAutomaticDispatchZip('78205'), true, 'San Antonio auto-dispatches (opened 2026-09-23)');
assert.equal(isAutomaticDispatchZip('78006'), true, 'Boerne is in the San Antonio metro list');
// Laredo shares San Antonio's 780 prefix and is ~150 miles away, which is why
// the market was opened by the 782 prefix plus named metro ZIPs rather than by
// opening 780 wholesale.
assert.equal(isAutomaticDispatchZip('78040'), false, 'Laredo must wait for owner assignment');
assert.equal(isAutomaticDispatchZip('78045'), false, 'Laredo must wait for owner assignment');
assert.equal(isAutomaticDispatchZip('75201'), false, 'Dallas must wait for owner assignment');
assert.equal(isAutomaticDispatchZip('77002'), true, 'Houston auto-dispatches (opened 2026-11-18)');
assert.equal(isAutomaticDispatchZip('77494'), true, 'Katy auto-dispatches with Houston');
assert.equal(isAutomaticDispatchZip('77389'), true, 'Spring auto-dispatches with Houston');
assert.equal(isAutomaticDispatchZip('77801'), false, 'Bryan (778) is outside the Houston market and waits for owner assignment');
assert.equal(getServiceCallZone('77002'), 'houston_metro', 'Houston has its own Greater Houston zone, never the Central Texas label');
assert.equal(isAutomaticDispatchZip('79901'), false, 'El Paso must wait for owner assignment');
assert.equal(isTexasZip('78701'), true, 'Austin ZIPs must be recognized as Texas');
assert.equal(isTexasZip('75201'), true, 'Dallas ZIPs must be recognized as Texas');
assert.equal(isTexasZip('77002'), true, 'Houston ZIPs must be recognized as Texas');
assert.equal(isTexasZip('79901'), true, 'El Paso ZIPs must be recognized as Texas');
assert.equal(isTexasZip('88510'), true, 'El Paso 885 ZIPs must be recognized as Texas');
assert.equal(isTexasZip('90210'), false, 'Non-Texas ZIPs must not enter statewide Texas intake');
for (const zip of ['78701', '78664', '75201', '77002', '79901', '88510']) {
  assert.equal(getServiceCallFeeCents(zip), 500, `${zip} must use the statewide $5 service-call fee`);
  assert.ok(getServiceCallZone(zip), `${zip} must have a server pricing zone`);
}
assert.equal(getServiceCallFeeCents('90210'), null, 'Non-Texas ZIPs must not receive Texas pricing');

process.env.EASER_MEMBERSHIP_ENABLED = 'false';
assert.equal(hasEffectiveEaserMembership({ has_membership: true }), false, 'A stale database flag must not grant launch discounts or priority');

const bookingCatalog = getBookingCatalog();
function catalogItem(service, name) {
  for (const group of bookingCatalog.subcategories?.[service] || []) {
    const item = (group.items || []).find(candidate => candidate.name === name);
    if (item) return item;
  }
  throw new Error(`Missing booking catalog item: ${service} / ${name}`);
}

function moneyRange(items) {
  const starts = items.map(item => Number(item.price));
  const ends = items.map(item => Number(item.priceMax || item.price));
  const low = Math.min(...starts);
  const high = Math.max(...ends);
  return low === high ? `$${low}` : `$${low}–$${high}`;
}

// Financial truth: tax is excluded from the payout basis; platform-funded
// AssembleCash is added back so the Easer is not underpaid.
const split = computeBookingSplitFromSnapshot({
  amountChargedCents: 14_000,
  taxCents: 1_000,
  assemblecashRedeemedCents: 2_000,
  isMember: false,
});
assert.deepEqual(split, {
  totalCents: 14_000,
  taxCents: 1_000,
  pretaxCollectedCents: 13_000,
  payoutBaseCents: 15_000,
  feePct: 30,
  protectedPlatformFeeCents: 4_500,
  platformFeeCents: 2_500,
  assemblerDueCents: 10_500,
  assemblecashRedeemedCents: 2_000,
  reviewRewardDiscountCents: 0,
  giftCardAppliedCents: 0,
});

const summary = computeBookingFinancialSummary({
  amountChargedCents: 10_825,
  refundAmountCents: 5_412,
  taxAmountCents: 825,
  stripeFeeCents: 344,
  assemblerDueCents: 7_000,
});
assert.equal(summary.netChargedCents, 5_413);
assert.equal(summary.taxCollectedCents, 413);
assert.equal(summary.processingFeeIsActual, true);
assert.equal(summary.platformGrossCents, -2_344, 'Refunded jobs must retain the Easer liability instead of hiding a loss');

// ── Platform fee is DERIVED, so two screens cannot disagree about one job ──
// bookings.platform_fee snapshots the 30% commission at completion. A later
// goodwill discount does not update it: the discount RPC deliberately preserves
// the Easer's earnings and lets the platform absorb the reduction. The booking
// panel used to render that stored number while the financial dashboard derived
// the truth — the same job showing two platform fees.
{
  // A normal job: derived must equal the stored 30% commission exactly, or this
  // change would have quietly altered every undiscounted booking on the panel.
  const normal = computeBookingFinancialSummary({
    amountChargedCents: 64_842, taxAmountCents: 4_942, stripeFeeCents: 1_910, assemblerDueCents: 41_930,
  });
  assert.equal(normal.platformFeeCents, 17_970,
    'on an undiscounted job the derived fee must match the 30% commission');
  assert.equal(normal.platformFeeCents - normal.processingFeeCents, normal.platformGrossCents,
    'platform fee minus processing must be exactly the platform gross');

  // A discounted job: the Easer keeps their full earnings and the platform eats
  // the reduction, so the fee is what is actually left — not 30% of anything.
  const discounted = computeBookingFinancialSummary({
    amountChargedCents: 37_400, taxAmountCents: 2_850, stripeFeeCents: 1_020,
    assemblerDueCents: 24_550, payoutAmountCents: 24_550,
  });
  assert.equal(discounted.platformFeeCents, 10_000,
    'a goodwill discount comes out of the platform, so the fee is what remains after tax and the Easer');
  assert.ok(discounted.platformFeeCents < Math.round((37_400 - 2_850) * 0.30),
    'the derived fee must fall below the nominal 30% once the platform has absorbed a discount');

  // Tax is never on the platform's side of the line.
  assert.equal(
    discounted.taxCollectedCents + discounted.platformFeeCents + discounted.easerCostCents,
    discounted.netChargedCents,
    'tax + platform fee + Easer earnings must account for every cent the customer paid',
  );
}

// Cancellation fee tiers, for a job a pro actually ACCEPTED. Without that flag
// these now correctly return zero — a fee compensates a committed pro, and there
// is nobody to compensate when no one took the job.
assert.deepEqual(
  computeCancellationFee({ serviceSubtotalCents: 20_000, hoursUntilAppointment: 30, easerAccepted: true }),
  { tier: 'free', feePct: 0, feeCents: 0, proTripCut: false, reason: 'free_window' },
);
assert.equal(computeCancellationFee({ serviceSubtotalCents: 20_000, hoursUntilAppointment: 8, easerAccepted: true }).feeCents, 2_000);
assert.equal(computeCancellationFee({ serviceSubtotalCents: 20_000, status: 'en_route', easerAccepted: true }).feeCents, 3_000);

// THE INVARIANT. A booking was assigned three times, accepted by nobody, and the
// customer was charged $32.94 to cancel a job no one was ever coming to. Charging
// for our own failure to staff a job is prohibited, and omitting the flag fails
// toward not charging rather than toward taking money.
assert.equal(
  computeCancellationFee({ serviceSubtotalCents: 21_952, hoursUntilAppointment: 0.4, status: 'confirmed' }).feeCents,
  0, 'no accepted Easer must never produce a cancellation fee');
assert.equal(
  computeCancellationFee({ serviceSubtotalCents: 20_000, status: 'en_route' }).feeCents,
  0, 'omitting easerAccepted must fail toward NOT charging the customer');

const readyProfile = {
  application_status: 'approved',
  contractor_agreement_signed_at: '2026-07-12T12:00:00.000Z',
  contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION,
  code_of_conduct_agreed_at: '2026-07-12T12:00:00.000Z',
  identity_verified: true,
  status: 'active',
  tier: 'starter',
  is_available: true,
  phone: '+1 737 555 0100',
  sms_consent_at: '2026-07-12T12:00:00.000Z',
};
const manualReady = await getEaserReadiness(readyProfile, { connectRequired: false });
assert.equal(manualReady.isReady, true, 'Manual payout launch must not require Stripe Connect');
const invalidPhoneReadiness = await getEaserReadiness({ ...readyProfile, phone: '1234567' }, { connectRequired: false });
assert.equal(invalidPhoneReadiness.isReady, false, 'An invalid phone must never satisfy Easer job readiness');
assert.match(invalidPhoneReadiness.missingItems.join(' '), /valid 10-digit U\.S\. phone/i);
const staleAgreement = await getEaserReadiness({ ...readyProfile, contractor_agreement_version: 'old' }, { connectRequired: false });
assert.equal(staleAgreement.isReady, true, 'An older agreement version must not block offers');
assert.equal(staleAgreement.agreementCurrent, false);
const connectBlocked = await getEaserReadiness(readyProfile, { connectRequired: true, stripeAccount: null });
assert.equal(connectBlocked.isReady, true, 'Payout setup must NOT block job readiness — offers keep flowing; earnings hold at release until Stripe is ready');
assert.equal(connectBlocked.payoutSetupComplete, false, 'Payout setup is incomplete without a verified Connect account');

assert.equal(canTransitionBookingStatus('confirmed', 'en_route'), true);
assert.equal(canTransitionBookingStatus('confirmed', 'arrived'), false);
assert.equal(canTransitionBookingStatus('arrived', 'completed'), false);
assert.equal(canTransitionBookingStatus('in_progress', 'completed'), true);

const [unaccepted, terminal] = redactAssignmentCustomerData([
  { status: 'confirmed', assembler_accepted_at: null, customer_name: 'Private', customer_email: 'private@example.com', customer_phone: '1', address: 'Private', details: 'Private', assignment_token: 'a' },
  { status: 'completed', assembler_accepted_at: '2026-07-12', customer_name: 'Private', customer_email: 'private@example.com', customer_phone: '1', address: 'Private', details: 'Private', assignment_token: 'b' },
]);
assert.equal(unaccepted.customer_email, null);
assert.equal(terminal.customer_email, null);
assert.equal(terminal.assignment_token, null);

process.env.GUEST_ACCESS_TOKEN_SECRET = 'g'.repeat(48);
const guestBooking = { id: '00000000-0000-4000-8000-000000000001', ref: 'AAE-TEST1234', customer_email: 'customer@example.com' };
const guestToken = deriveGuestMutationToken({ bookingId: guestBooking.id, ref: guestBooking.ref, email: guestBooking.customer_email });
const guestHash = guestMutationTokenHash(guestBooking);
assert.equal(safeTokenHashMatch(guestToken, guestHash), true);
assert.equal(safeTokenHashMatch(guestToken + 'x', guestHash), false);

process.env.OWNER_SESSION_SECRET = 's'.repeat(48);
process.env.OWNER_PASSWORD = 'owner-password-long-enough-for-local-test';
process.env.VERCEL_ENV = 'production';
const { createOwnerSessionToken, verifyOwner } = await import('../api/_email.js');
const session = createOwnerSessionToken();
assert.ok(session?.token);
assert.equal(verifyOwner({ headers: { authorization: `Bearer ${session.token}` } }), true);
assert.equal(verifyOwner({ headers: { 'x-owner-password': process.env.OWNER_PASSWORD }, body: {} }), false, 'Production password headers must be disabled');

// Static launch guards catch route regressions that otherwise look harmless in
// isolated unit tests.
const legacyAccept = source('api/booking/accept.js');
assert.doesNotMatch(legacyAccept, /\.from\(['"]bookings['"]\)|\.update\(/, 'Legacy GET assignment route must never mutate state');
assert.match(legacyAccept, /status\(410\)/);

const trackApi = source('api/booking/track.js');
assert.match(trackApi, /customerBookingAccess\(sb, req, booking, \{ email, token \}\)/);
assert.match(source('api/booking/_customer-access.js'), /bookingEmailMatches\(booking, email\) && safeTokenHashMatch\(token, booking\.guest_mutation_token_hash\)/);
assert.match(trackApi, /email, ref, token/);

const ownerPage = source('owner/index.html');
assert.doesNotMatch(ownerPage, /x-owner-password|owner_pw|bulk-delete-btn/);
assert.match(ownerPage, /Authorization': 'Bearer/);
assert.match(ownerPage, /Quote sent for customer approval/);
assert.doesNotMatch(ownerPage, /Card authorized & booking confirmed|Finalize Quote & Authorize Card/);
assert.match(ownerPage, /id="new-booking-btn"/);
assert.match(ownerPage, /owner-create-booking-modal/);
assert.match(ownerPage, /\/api\/owner\/create-booking/);
assert.match(ownerPage, /<label[^>]*for="ae-phone"[^>]*>Phone \*<\/label>/);
assert.match(ownerPage, /id="ae-phone"[^>]*required/);
assert.match(ownerPage, /phoneDigits\.length !== 10/);
assert.match(ownerPage, /function hasValidUsPhone\(value\)/);
assert.doesNotMatch(ownerPage, /var dispatchEligible =/,
  'owner dashboard must use server-authoritative Easer readiness');
assert.match(ownerPage, /authoritativeDispatchChip\.textContent = presentation\.label/);
assert.match(ownerPage, /\['Valid Phone On File', readinessChip\(!!r\.phoneAvailable\)\]/,
  'the requirement checklist must show the server phone verdict, not a duplicate cached check');
assert.match(ownerPage, /hasValidUsPhone\(w\.phone\)/);
assert.match(ownerPage, /Number\(d\.failed \|\| 0\) > 0 \? 'error' : 'success'/);

const browserApi = source('assets/js/api.js');
assert.doesNotMatch(browserApi, /\.from\(['"]bookings['"]\)/, 'Browser code must not query the bookings base table');
assert.doesNotMatch(browserApi, /\.from\(['"]reviews['"]\)/, 'Review reads and mutations must use the secured server APIs');
assert.doesNotMatch(browserApi, /\.from\(['"](?:jobs|bids)['"]\)/, 'The retired browser marketplace must not expose direct job or bid mutations');
assert.match(browserApi, /user\.id !== userId/);
assert.match(browserApi, /rpc\(['"]update_own_easer_profile_safe['"]/, 'Browser profile writes must use the allowlisted response RPC');
assert.doesNotMatch(browserApi, /rpc\(['"]update_own_easer_profile['"]/, 'Browser profile writes must not call the legacy full-row response RPC');
assert.match(browserApi, /APP\.privateFetch\(userId, ['"]\/api\/assembler\/reviews['"][\s\S]*?cache:\s*['"]no-store['"]/, 'Easer reviews must be identity-bound and bypass browser HTTP caches');

const easerProfileReviewsPage = source('assembler/profile.html');
const easerHomeApiPage = source('assembler/index.html');
assert.doesNotMatch(easerHomeApiPage, /rpc\(['"]update_own_easer_profile['"]/, 'Home availability writes must not call the legacy full-row response RPC');
assert.match(easerHomeApiPage, /rpc\(['"]update_own_easer_profile_safe['"]/, 'Home availability writes must use the allowlisted response RPC');
const easerCriticalAssetVersion = '20260818a';
const easerApiAssetVersion = (html) => html.match(/assets\/js\/api\.js\?v=([0-9A-Za-z_-]+)/)?.[1] || '';
assert.equal(easerApiAssetVersion(easerProfileReviewsPage), easerCriticalAssetVersion, 'Easer profile must load the current secured browser API asset');
assert.equal(easerApiAssetVersion(easerHomeApiPage), easerApiAssetVersion(easerProfileReviewsPage), 'Easer pages must use one browser API asset version');
for (const file of [
  'assembler/apply.html',
  'assembler/contractor-agreement.html',
  'assembler/my-assignments.html',
  'assembler/index.html',
  'assembler/payouts.html',
  'assembler/profile.html',
  'assembler/verify-identity.html',
]) {
  const criticalAssets = [...source(file).matchAll(/(?:config|assets\/js\/(?:app|api))\.js(?:\?v=([^"']+))?/g)];
  for (const asset of criticalAssets) {
    assert.equal(asset[1], easerCriticalAssetVersion, `${file} must bypass stale Easer caches for ${asset[0].split('?')[0]}`);
  }
}
assert.match(source('assets/js/app.js'), /if \(reg\) reg\.update\(\)/, 'Every current Easer route must ask the installed service worker to check for updates');
const easerAppSource = source('assets/js/app.js');
assert.doesNotMatch(easerAppSource, /from\(['"]profiles['"]\)[\s\S]{0,120}\.select\(['"]\*['"]\)/, 'Easer auth bootstrap must not select the full profile row');
assert.match(easerAppSource, /bindPrivateSession\(expectedUserId\)/, 'Easer pages must have a shared identity-bound session guard');
assert.match(easerAppSource, /document\.body\.style\.visibility = ['"]hidden['"]/, 'Identity changes must hide private Easer content before navigation');
for (const file of [
  'assembler/index.html',
  'assembler/my-assignments.html',
  'assembler/payouts.html',
  'assembler/profile.html',
]) {
  assert.match(source(file), /APP\.bindPrivateSession\(/, `${file} must bind rendered private state to the authenticated Easer`);
  assert.match(source(file), /easer-booting/, `${file} must render the non-private loading shell before private data`);
}
const assignmentsSource = source('api/booking/my-assignments.js');
assert.match(assignmentsSource, /Cache-Control['"], ['"]private, no-store['"]/, 'Authenticated assignments must never be publicly cacheable');
const easerHomeSource = source('assembler/index.html');
assert.doesNotMatch(easerHomeSource, /writeDashboardCache|readDashboardCache|DASHBOARD_CACHE_TTL_MS/, 'Home must not restore full assignment snapshots before live truth');
assert.equal((easerHomeSource.match(/loadEaserReadinessStatus\(freshTok\)/g) || []).length, 2, 'Home may check readiness once at bootstrap and once only when availability is changed');
const easerJobsSource = source('assembler/my-assignments.html');
assert.equal((easerJobsSource.match(/addEventListener\(['"]visibilitychange['"]/g) || []).length, 1, 'Jobs must have one resume refresh controller');
assert.match(easerJobsSource, /fetchAssignments[\s\S]{0,300}cache: ['"]no-store['"]/, 'Every Jobs assignment read must bypass caches');
const easerPayoutsSource = source('assembler/payouts.html');
assert.match(easerPayoutsSource, /id=['"]manual-payout-card['"][^>]*style=['"]display:none['"]/, 'Manual payout controls must remain hidden until payout-mode truth loads');
assert.match(easerPayoutsSource, /id=['"]payout-mode-loading['"]/, 'Earnings must show one neutral payout-mode loading state');
assert.match(easerPayoutsSource, /window\.location\.assign\(data\.url\)/, 'Payout management must use reliable same-tab mobile navigation');
assert.doesNotMatch(easerPayoutsSource, /window\.open\(data\.url/, 'Payout management must not use an async popup blocked by mobile browsers');
const easerProfileSource = source('assembler/profile.html');
assert.match(easerProfileSource, /No customer reviews yet\. Feedback from completed jobs will appear here\./, 'Profile review empty state must speak naturally to the current Easer');
assert.doesNotMatch(easerProfileSource, /No customer reviews yet for this Easer/, 'Profile must not describe the signed-in person as this Easer');
assert.match(easerProfileSource, /redirectTo: window\.location\.origin \+ ['"]\/auth\/set-password['"]/, 'Profile password recovery must open the canonical set-password flow');
assert.doesNotMatch(easerProfileSource, /redirectTo: window\.location\.origin \+ ['"]\/auth\/login['"]/, 'Profile password recovery must not redirect to login');
assert.match(easerProfileSource, />Profile completion</, 'Profile completion meter must remain clearly labeled');
assert.match(easerProfileSource, /Your profile information is complete\./, 'Profile completion copy must describe profile information, not canonical job readiness');
assert.match(easerProfileSource, /id=['"]account-status-notice['"]/, 'Job-readiness blockers must remain separate from profile completion');
assert.match(easerProfileSource, /href=['"]\/assembler\/verify-identity['"]/, 'Not-started identity state must have a direct secure verification action');
assert.match(easerProfileSource, /Verification in progress\.[\s\S]*No action is required unless Stripe asks for more information/, 'In-progress identity state must state whether action is required');
assert.match(easerProfileSource, /const MAX = 384/, 'Profile avatars must be resized for mobile bootstrap payloads');
assert.match(easerProfileSource, /renderProfileIdentity\(document\.getElementById\(['"]full-name['"]\)\.value, persistedProfilePhoto\)/, 'Failed profile-photo saves must restore the persisted avatar');
assert.match(easerProfileSource, /applySavedProfile\(savedData\)/, 'Profile summary and identity UI must render from confirmed save truth');
assert.match(easerProfileSource, /APP\.clearFieldErrors\(['"]profile-form['"]\)/, 'Profile validation must clear stale field errors before each submit');
assert.match(easerProfileSource, /role=['"]dialog['"][^>]*aria-modal=['"]true['"]/, 'Account closure must expose modal dialog semantics');
assert.match(easerProfileSource, /event\.key === ['"]Escape['"]/, 'Account closure dialog must support Escape');
assert.match(easerProfileSource, /deleteSheetReturnFocus\.focus\(\)/, 'Account closure dialog must restore trigger focus');
const easerServiceWorker = source('sw.js');
assert.match(easerServiceWorker, /const CACHE = ['"]aae-easer-v7['"]/, 'Easer service-worker cache must invalidate the prior Easer shell');
assert.match(easerServiceWorker, /const OFFLINE_URL = ['"]\/assembler\/offline\.html['"]/, 'Offline navigation must use a non-private Easer screen');
assert.match(easerServiceWorker, /e\.request\.destination === ['"]script['"][\s\S]*?e\.request\.destination === ['"]style['"][\s\S]*?fetch\(e\.request\)[\s\S]*?caches\.match\(e\.request, \{ ignoreSearch: true \}\)/, 'Critical versioned Easer scripts and styles must be network-first with an offline cache fallback');
const serviceWorkerListeners = {};
const cachedScriptResponse = { source: 'cached' };
const networkScriptResponse = { source: 'network', status: 200, clone() { return this; } };
let serviceWorkerNetworkFails = false;
let serviceWorkerCacheMatchCount = 0;
runInNewContext(easerServiceWorker, {
  self: {
    location: { origin: 'https://www.assembleatease.com' },
    addEventListener(type, handler) { serviceWorkerListeners[type] = handler; },
    skipWaiting() {},
    clients: { claim() {} },
    registration: { showNotification() {} },
  },
  caches: {
    open: async () => ({ addAll: async () => {}, put: async () => {} }),
    keys: async () => [],
    delete: async () => true,
    match: async () => {
      serviceWorkerCacheMatchCount += 1;
      return cachedScriptResponse;
    },
  },
  fetch: async () => {
    if (serviceWorkerNetworkFails) throw new Error('offline');
    return networkScriptResponse;
  },
  URL,
  Date,
  Promise,
});
async function dispatchServiceWorkerFetch(request) {
  let responsePromise;
  serviceWorkerListeners.fetch({ request, respondWith(value) { responsePromise = value; } });
  return responsePromise ? responsePromise : null;
}
const criticalScriptRequest = {
  url: 'https://www.assembleatease.com/assets/js/api.js?v=20260716a',
  destination: 'script',
  mode: 'no-cors',
};
const networkFirstScript = await dispatchServiceWorkerFetch(criticalScriptRequest);
assert.equal((await networkFirstScript).source, 'network', 'Critical Easer scripts must ignore a stale cached response while online');
assert.equal(serviceWorkerCacheMatchCount, 0, 'Online critical script loading must not consult the stale cache first');
serviceWorkerNetworkFails = true;
const offlineScriptFallback = await dispatchServiceWorkerFetch(criticalScriptRequest);
assert.equal((await offlineScriptFallback).source, 'cached', 'Critical Easer scripts must retain an offline cached fallback');
let apiIntercepted = false;
serviceWorkerListeners.fetch({
  request: { url: 'https://www.assembleatease.com/api/assembler/reviews', destination: '', mode: 'cors' },
  respondWith() { apiIntercepted = true; },
});
assert.equal(apiIntercepted, false, 'Review API requests must bypass the service-worker cache entirely');

const bookingApi = source('api/booking.js');
assert.match(bookingApi, /isActiveInstantBookingZip/);
assert.match(bookingApi, /MARKET_NOT_ACTIVE/);
assert.match(bookingApi, /formatUsPhone\(phone\)/);
assert.match(bookingApi, /requiresOwnerAssignment = !isAutomaticDispatchZip\(zip, await loadAutomaticDispatchMarkets\(sb\)\)/, 'Bookings outside established Central Texas dispatch must require owner assignment');
assert.match(bookingApi, /needs_manual_dispatch: requiresOwnerAssignment/, 'Booking creation must persist statewide manual-dispatch truth');
const bookingConfirmedApi = source('api/booking-confirmed.js');
assert.match(bookingConfirmedApi, /booking\.needs_manual_dispatch\) return/, 'Payment confirmation must not auto-dispatch owner-assigned statewide jobs');
assert.match(bookingConfirmedApi, /requiresOwnerAssignment = !isAutomaticDispatchZip\(booking\.service_zip \|\| '', await loadAutomaticDispatchMarkets\(sb\)\)/, 'Payment-hold recovery must decide by the same automatic-dispatch rule as booking creation (a missing ZIP stays manual)');
assert.match(bookingConfirmedApi, /call_zone, service_zip,/, 'Payment-hold recovery must read the booking ZIP it decides by');
assert.match(bookingConfirmedApi, /booking\.needs_manual_dispatch = updatePayload\.needs_manual_dispatch/, 'Recovered dispatch truth must update the current request before dispatch runs');
const homePage = source('index.html');
assert.doesNotMatch(homePage, /p===['"]788['"]|786xx through 788xx/);
assert.equal((homePage.match(/<h1\b/gi) || []).length, 1, 'Homepage must expose one semantic H1 across responsive layouts');
assert.doesNotMatch(homePage, /Verified Google review|Real jobs in real spaces every week/);
const bookingFlowPage = source('book.html');
assert.equal((bookingFlowPage.match(/<h1\b/gi) || []).length, 1, 'Booking flow must expose one semantic H1');
assert.doesNotMatch(bookingFlowPage, /&#9989;/, 'Booking UI must not use emoji symbols');
assert.match(bookingFlowPage, /esc\(formatUsPhoneForDisplay\(phone\)\)/, 'Booking summary must display a dashed phone number');
assert.match(bookingFlowPage, /texas_statewide: \{ label: 'Statewide Texas service', fee: 5/, 'Browser pricing must show the statewide $5 fee');
assert.doesNotMatch(source('assembler/my-assignments.html'), /&#9888;/, 'Easer UI must not use emoji symbols');
assert.doesNotMatch(source('locations.html'), /A national brand|built to serve customers across the United States/);
const contractorAgreement = source('assembler/contractor-agreement.html');
assert.doesNotMatch(contractorAgreement, /786xx through 788xx/);
const marketDemand = source('api/market-demand.js');
assert.doesNotMatch(marketDemand, /parseInt\(body\.totalCents/);
assert.match(marketDemand, /estimatedRevenue: 0/);
const easerWaitlist = source('api/waitlist.js');
// Phone normalization and state validation now live in api/_waitlist-core.js,
// the module BOTH waitlist doors share — the public form and the owner adding
// someone by hand. The rules are unchanged; moving them is what stops the owner
// path from quietly growing a second, weaker copy (Article 3). So the gate
// checks that the rules exist in their one home, and that the public form
// delegates to it rather than reimplementing anything.
const waitlistCore = source('api/_waitlist-core.js');
assert.match(waitlistCore, /normalizeUsPhone/);
assert.match(waitlistCore, /US_STATE_CODES/);
assert.match(easerWaitlist, /validateWaitlistInput/, 'The public waitlist form must validate through the shared module');
assert.doesNotMatch(easerWaitlist, /US_STATE_CODES = new Set/, 'The public form must not keep a second copy of the state list');
assert.match(easerWaitlist, /formatUsPhone/);
assert.match(easerWaitlist, /database is the waitlist source of truth/i);
assert.doesNotMatch(easerWaitlist, /No upfront fees to join/i);
assert.doesNotMatch(easerWaitlist, /api\.resend\.com/, 'Waitlist email attempts must use the logged email helper');
assert.match(easerWaitlist, /status: saved\.status/);
const easerApplicationApi = source('api/assembler/apply.js');
assert.match(easerApplicationApi, /const cleanPhone = normalizeUsPhone\(phone\)/, 'Easer applications must normalize phone numbers server-side');
assert.match(easerApplicationApi, /formatUsPhone\(cleanPhone\)/, 'Owner application email must display a dashed phone number');
const easerApplicationPage = source('assembler/apply.html');
assert.match(easerApplicationPage, /formatUsPhoneForDisplay\(d\.phone\)/, 'Waitlist invite phone must be displayed with dashes');
assert.match(easerApplicationPage, /isValidUsPhoneForApplication\(data\.phone\)/, 'Easer application must reject invalid phones before fee processing');
assert.doesNotMatch(easerApplicationPage, /\[\\d\\s\(\)\.\-\]\{7,/,
  'Easer application must not use the old seven-character phone check');
const easerDashboard = source('assembler/index.html');
assert.match(easerDashboard, /done: hasValidUsPhone\(currentProfile\.phone\)/, 'Easer onboarding must not mark an invalid phone complete');
const easerProfilePage = source('assembler/profile.html');
assert.match(easerProfilePage, /label: ['"]Phone['"],\s+ok: normalizeUsPhone\(/, 'Profile completion must require a valid phone');
const phoneNudgeApi = source('api/owner/check-phones.js');
assert.match(phoneNudgeApi, /filter\(easer => !normalizeUsPhone\(easer\.phone\)\)/, 'Owner phone follow-up must include invalid legacy phones');
const businessInquiryApi = source('api/business-inquiry.js');
assert.match(businessInquiryApi, /const cleanPhone = rawPhone \? normalizeUsPhone\(rawPhone\) : null/);
assert.match(businessInquiryApi, /row\(['"]Phone['"], displayPhone\)/, 'Business lead email must display a dashed phone number');
const assignmentsPage = source('assembler/my-assignments.html');
assert.doesNotMatch(assignmentsPage, /from\(['"]messages['"]\)/, 'Easer messages must use the assignment-authorized API');
assert.match(assignmentsPage, /\/api\/booking\/message\?bookingId=/);
const membershipApi = source('api/assembler/membership.js');
assert.match(membershipApi, /Easer membership is not available at launch/);
const stripeWebhook = source('api/assembler/stripe-webhook.js');
assert.match(stripeWebhook, /metadata\?\.role !== ['"]assembler_membership['"]/, 'Non-Easer subscriptions must never grant Easer membership');
assert.match(stripeWebhook, /\.eq\(['"]role['"], ['"]assembler['"]\)/, 'Membership events must be restricted to Easer profiles');
const autoBlog = source('api/cron/auto-blog.js');
assert.match(autoBlog, /CRON_SECRET/);
assert.match(autoBlog, /AUTO_BLOG_PUBLISH_ENABLED/);
assert.match(autoBlog, /status\(401\)/);
for (const file of readdirSync('api/cron').filter(name => name.endsWith('.js') && !name.startsWith('_'))) {
  assert.match(source(`api/cron/${file}`), /CRON_SECRET/, `${file} must authenticate scheduled and direct requests`);
}
for (const file of ['auth/forgot-password.html', 'auth/reset-password.html', 'auth/set-password.html']) {
  assert.match(source(file), /name="robots" content="noindex, nofollow"/);
}

const migration31 = source('api/migrations/031_security_privilege_hardening.sql');
assert.match(migration31, /DROP POLICY IF EXISTS "users_can_update_own_profile"/);
assert.match(migration31, /update_own_easer_profile/);
const migration32 = source('api/migrations/032_payment_truth_and_customer_consent.sql');
assert.match(migration32, /quote_approved_at/);
assert.match(migration32, /stripe_bank_payout_status/);
const migration33 = source('api/migrations/033_launch_compliance_and_schema_state.sql');
assert.match(migration33, /REVOKE ALL ON TABLE public\.bookings FROM PUBLIC, anon, authenticated/);
assert.match(migration33, /platform_schema_state/);
assert.match(migration33, /easer_compliance_events/);

for (const file of ['api/booking/complete.js', 'api/booking/assembler-complete.js']) {
  const text = source(file);
  assert.match(text, /assembler_accepted_at/);
  assert.match(text, /CAPTURE_FAILED|capture failed/i);
}

// Public pricing pages must continue to agree with the booking catalog after a
// generator or flagship-page rebuild.
const servicePagePattern = /^(furniture-assembly|tv-mounting|smart-home-installation|fitness-equipment-assembly|playset-assembly|office-furniture-assembly)-([a-z-]+)-tx\.html$/;
const servicePages = readdirSync('.').filter(file => servicePagePattern.test(file));
assert.equal(servicePages.length, 324, 'Expected six governed service pages across 54 Texas markets');
const marketSlugs = new Set(servicePages.map((file) => file.match(servicePagePattern)[2]));
assert.equal(marketSlugs.size, 54, 'Expected 54 distinct Texas SEO markets');
for (const marketSlug of ['dallas', 'houston', 'san-antonio', 'fort-worth', 'el-paso']) {
  assert.equal(
    servicePages.filter((file) => file.endsWith(`-${marketSlug}-tx.html`)).length,
    6,
    `${marketSlug} must have all six governed service pages`,
  );
}
const locationsPage = source('locations.html');
const marketDirectory = locationsPage.match(/<!-- TEXAS_MARKET_LINKS:START -->([\s\S]*?)<!-- TEXAS_MARKET_LINKS:END -->/);
assert.ok(marketDirectory, 'Locations must contain the governed Texas market directory');
assert.equal(
  [...marketDirectory[1].matchAll(/href="\/furniture-assembly-[a-z-]+-tx"/g)].length,
  54,
  'Locations must link one furniture assembly page for every governed Texas market',
);
const dresserRange = moneyRange([
  catalogItem('Furniture Assembly', 'Dresser (up to 6 drawers)'),
  catalogItem('Furniture Assembly', 'Dresser (7+ drawers / double)'),
]);
const paxPrice = moneyRange([catalogItem('Furniture Assembly', 'IKEA PAX wardrobe (single unit)')]);
const tvStart = moneyRange([catalogItem('Mounting & Hanging', 'TV up to 40" (standard wall)')]);
// Playsets are sold by size: the page starts at the smallest one-pro playset size.
const playsetStart = moneyRange([catalogItem('Outdoor & Playsets', 'Swing set, playset or playhouse (manual says up to 3 hours)')]).split('–')[0];
const rackPrice = moneyRange([catalogItem('Fitness Equipment', 'Power rack / squat rack')]);

for (const file of servicePages) {
  const html = source(file).replaceAll('&ndash;', '–');
  const jsonLdBlocks = [...html.matchAll(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => JSON.parse(match[1]));
  const serviceEntity = jsonLdBlocks.find((entry) => entry?.['@type'] === 'Service');
  assert.ok(serviceEntity, `${file} must describe the page as a Service`);
  assert.equal(serviceEntity.provider?.['@id'], 'https://www.assembleatease.com/#organization', `${file} must use the shared Organization identity`);
  assert.equal(serviceEntity.url, `https://www.assembleatease.com/${file.slice(0, -5)}`);
  assert.ok(serviceEntity.areaServed?.name, `${file} must identify its verified market`);
  assert.equal(
    jsonLdBlocks.some((entry) => {
      const types = Array.isArray(entry?.['@type']) ? entry['@type'] : [entry?.['@type']];
      return types.includes('LocalBusiness') || types.includes('HomeAndConstructionBusiness');
    }),
    false,
    `${file} must not create a duplicate business entity`,
  );
  const canonicals = [...html.matchAll(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["'][^>]*>/gi)];
  assert.equal(canonicals.length, 1, `${file} must have one canonical URL`);
  assert.equal(canonicals[0][1], serviceEntity.url, `${file} canonical and Service URL must agree`);
  if (file.startsWith('furniture-assembly-')) {
    assert.ok(html.includes(dresserRange), `${file} must display catalog dresser pricing`);
    assert.ok(html.includes(paxPrice), `${file} must display catalog PAX pricing`);
  }
  if (file.startsWith('tv-mounting-')) assert.ok(html.includes(`From ${tvStart}`), `${file} must use the catalog TV start price`);
  if (file.startsWith('playset-assembly-')) {
    assert.ok(html.includes(`From ${playsetStart}`), `${file} must use the catalog playset start price`);
    assert.ok(!html.includes('Swing Set / Backyard Playset'), `${file} must not sell the retired flat playset line`);
    assert.ok(html.includes('Playset sizes'), `${file} must show the playset size table`);
  }
  if (file.startsWith('fitness-equipment-assembly-')) {
    assert.ok(html.includes(rackPrice), `${file} must display catalog rack pricing`);
    assert.ok(!html.includes(`${rackPrice}+`), `${file} must not turn an exact catalog price into an open-ended price`);
  }
  if (file.startsWith('fitness-equipment-assembly-') || file.startsWith('playset-assembly-')) {
    const showcasePrices = [...html.matchAll(/<span class="pr">([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.ok(
      showcasePrices.every((price) => !/\$[\d,]+(?:&ndash;|–|-)\$[\d,]+/.test(price)),
      `${file} must show one exact showcase price or Custom quote, never a price range`,
    );
  }
  if (!file.includes('-austin-tx.html')) {
    assert.doesNotMatch(html, />4\.9</);
    assert.doesNotMatch(html, /11 Google reviews/);
    assert.doesNotMatch(html, /&#9733;/);
    assert.match(html, /Trusted local pros/);
    // Truthful Texas coverage may be declared either on the provider (statewide)
    // or as the specific city market contained within Texas (flagship city page).
    const declaresTexasCoverage = serviceEntity.provider?.areaServed?.name === 'Texas'
      || serviceEntity.areaServed?.containedInPlace?.name === 'Texas';
    assert.ok(declaresTexasCoverage, `${file} must identify truthful Texas booking coverage`);
    assert.ok(jsonLdBlocks.some((entry) => entry?.['@type'] === 'BreadcrumbList'), `${file} must include breadcrumb schema`);
    assert.ok(jsonLdBlocks.some((entry) => entry?.['@type'] === 'FAQPage'), `${file} must include FAQ schema matching visible content`);
    assert.doesNotMatch(html, /Central Texas|local Easer|fast local/i);
  }
  assert.doesNotMatch(html, /1910 W Braker Ln/);
  assert.doesNotMatch(html, /entire Austin metro/i);
}

console.log('Launch regression checks passed');

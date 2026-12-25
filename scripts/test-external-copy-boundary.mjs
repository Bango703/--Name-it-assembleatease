#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { toEaserEarningDto } from '../api/assembler/_earnings.js';
import { PAYOUT_PAUSE_CATEGORIES } from '../api/_payout-pause.js';
import { toPublicEaserReadiness } from '../api/assembler/readiness.js';
import { publicReadinessError } from '../api/_easer-readiness.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

const holdCodes = [
  'offline_payment_not_verified',
  'customer_payment_uncaptured',
  'cancellation_payment_uncaptured',
  'completion_evidence_missing',
  'refund_review_incomplete',
  'damage_review_open',
  'damage_review_incomplete',
  'customer_dispute_open',
  'financial_reconciliation_open',
  'return_visit_open',
  'stripe_connect_path',
  'stripe_transfer_exists',
  'payout_mode_missing',
  'payout_state_reconciliation',
  'easer_not_assigned',
];
const allowedPublicCodes = new Set([
  'on_hold',
  'action_required',
  'pending',
  'processing',
  'paid',
  'unavailable',
]);
const internalLanguage = /owner|admin|internal|dispatch|finance|operations|payment verification|payment collection|manual review|stripe|reconcil|reported job issue|release this earning/i;

// Each ground an owner pause can name (api/_payout-pause.js), plus a pause
// with no ground recorded. The Easer is shown the ground, never the owner's
// note, and never internal words.
const pauseFixtures = [...PAYOUT_PAUSE_CATEGORIES.map(c => c.key), null].map(category => ({
  holdCode: 'owner_payout_paused',
  category,
}));
const OWNER_NOTE = 'Owner note: Luis said the frame was fine; check the call recording before deciding.';
for (const { holdCode, category } of [...holdCodes.map(holdCode => ({ holdCode, category: null })), ...pauseFixtures]) {
  const earning = toEaserEarningDto({
    bookingId: '11111111-1111-4111-8111-111111111111',
    ref: 'AAE-PUBLIC01',
    service: 'Furniture Assembly',
    eventAt: '2026-07-31T12:00:00.000Z',
    owed: 24550,
    payoutStatus: 'pending',
    payoutMode: 'manual',
    payoutDisposition: 'on_hold',
    payoutHoldCodes: [holdCode],
    payoutPauseCategory: category,
    payoutHoldReasons: [OWNER_NOTE],
  });
  assert.ok(allowedPublicCodes.has(earning.payout.status_code), `${holdCode} must map to a public status code`);
  assert.ok(!JSON.stringify(earning).includes('Luis'), `${holdCode} must never carry the owner's note to the Easer`);
  assert.doesNotMatch(earning.payout.status_label, internalLanguage, `${holdCode} leaked through its label`);
  assert.doesNotMatch(earning.payout.status_message, internalLanguage, `${holdCode} leaked through its message`);
}

const publicReadiness = toPublicEaserReadiness({
  isReady: false,
  agreementCurrent: true,
  codeOfConductAccepted: true,
  missingItems: [
    'Owner approved',
    'Stripe Connect status verified',
    'Stripe requirements due: 2',
  ],
});
assert.deepEqual(publicReadiness, {
  isReady: false,
  agreementCurrent: true,
  // Set only while a prior agreement version still counts (api/_agreement-standing.js).
  agreementUpdateDueDate: null,
  codeOfConductAccepted: true,
  missingItems: ['Application approved', 'Payout setup complete'],
  requirementsReady: null,
  photoRequestNote: null,
  accountStatus: null,
  suspended: false,
});
assert.doesNotMatch(JSON.stringify(publicReadiness), internalLanguage);

const [
  rules,
  jobsPage,
  payoutsPage,
  applyPage,
  verifyPage,
  assignmentsApi,
  statusApi,
  completionApi,
  dropApi,
  declineApi,
  feeFinalizeApi,
  readinessApi,
  easerReadinessModule,
  easerOnboardingEmail,
  tierCheckEmails,
  aboutPage,
  acceptDispatchApi,
  uploadEvidenceApi,
  messageApi,
  customerCancelApi,
  guestCancelApi,
  rescheduleApi,
  paymentRecoveryApi,
  requestClosureApi,
  cancelClosureApi,
  connectLinkApi,
  connectLoginApi,
  profilePage,
  ownerPage,
] = await Promise.all([
  read('AGENTS.md'),
  read('assembler/my-assignments.html'),
  read('assembler/payouts.html'),
  read('assembler/apply.html'),
  read('assembler/verify-identity.html'),
  read('api/booking/my-assignments.js'),
  read('api/booking/easer-status.js'),
  read('api/booking/assembler-complete.js'),
  read('api/booking/drop-job.js'),
  read('api/booking/decline-dispatch.js'),
  read('api/assembler/application-fee-finalize.js'),
  read('api/assembler/readiness.js'),
  read('api/_easer-readiness.js'),
  read('api/owner/resend-easer-onboarding.js'),
  read('api/cron/tier-check.js'),
  read('about.html'),
  read('api/booking/accept-dispatch.js'),
  read('api/booking/upload-evidence.js'),
  read('api/booking/message.js'),
  read('api/booking/customer-cancel.js'),
  read('api/booking/guest-cancel.js'),
  read('api/booking/reschedule.js'),
  read('api/booking/payment-recovery.js'),
  read('api/assembler/request-account-closure.js'),
  read('api/assembler/cancel-account-closure.js'),
  read('api/assembler/connect-link.js'),
  read('api/assembler/connect-login.js'),
  read('assembler/profile.html'),
  read('owner/index.html'),
]);

assert.match(rules, /## External-Facing Copy Boundary/);
assert.match(rules, /Detailed internal reasons[\s\S]*belong in owner APIs, owner dashboards, audit logs/);
// The one exception (Contractor Agreement 3.10) is written down where the rule is.
assert.match(rules, /Contractor Agreement 3\.10[\s\S]*never shows the owner's private note/);

for (const [name, source] of [
  ['Easer Jobs', jobsPage],
  ['Easer Earnings', payoutsPage],
  ['Easer application', applyPage],
  ['Easer identity', verifyPage],
]) {
  for (const oldCopy of [
    'Owner Review',
    'Payment Verification',
    'reported job issue',
    'Report damage or an onsite incident',
    'Payment captured and customer notified',
    'Record customer collection separately in the owner dashboard',
    'owner approval',
    'Job update from dispatcher',
    'New message from dispatch',
    'dispatch updates in the app',
    'dispatch matching',
  ]) {
    assert.equal(source.toLowerCase().includes(oldCopy.toLowerCase()), false, `${name} still contains: ${oldCopy}`);
  }
}

assert.match(jobsPage, /Payout Amount/);
assert.match(jobsPage, /Action Required: Completion Photo/);
assert.match(jobsPage, /Report an Issue/);
assert.match(jobsPage, /Your payout status is available in Earnings/);
assert.doesNotMatch(jobsPage, /_owner_manual_live_flow/);

assert.match(assignmentsApi, /const INTERNAL_FINANCIAL_FIELDS = \[/);
assert.match(assignmentsApi, /INTERNAL_FINANCIAL_FIELDS\.forEach\(field => \{ delete booking\[field\]; \}\)/);
assert.match(assignmentsApi, /_can_self_drop = !isOwnerManualLiveFlow/);
assert.doesNotMatch(assignmentsApi, /_owner_manual_live_flow/);
assert.match(assignmentsApi, /New job offers are temporarily paused/);

assert.match(statusApi, /return res\.status\(200\)\.json\(\{ ok: true, stage, label \}\)/);
assert.doesNotMatch(completionApi, /reconciliationRequired|destinationAccount|Total charged to customer|Platform fee \(/);
// The Easer sees their own number and its state, never the customer's price or
// the platform's cut — that boundary is the doesNotMatch above and it holds.
assert.match(completionApi, /Your payout/);
assert.match(completionApi, /Status today[\s\S]{0,240}Pending/);
// And it must say WHEN. "Pending" with no timeframe was the Easer's first
// question after every job; the hold is a real number, so quote it.
assert.match(completionApi, /\$\{PAYOUT_HOLD_HOURS\} hours after completion/);
assert.match(completionApi, /We will email you as soon as it is sent/);
// It is a fragment so it inherits the shared frame. A full document would skip
// it, which is how this email ended up with no logo and no footer.
{
  // Look at what the template STARTS with, not the surrounding prose: the
  // comment above it mentions <!DOCTYPE html> precisely because that is the
  // thing being avoided, and the first version of this assertion caught the
  // comment instead of the code.
  const from = completionApi.indexOf("here's what you earned");
  assert.ok(from > 0, 'the payout email must still be findable');
  const opener = completionApi.indexOf('html: `', from);
  assert.ok(opener > from, 'the payout email must pass an html template');
  assert.doesNotMatch(completionApi.slice(opener, opener + 60), /<!DOCTYPE/,
    'the payout email must be a fragment so it inherits the shared frame');
}

const dropResponse = dropApi.slice(dropApi.lastIndexOf('return res.status(200).json'));
assert.match(dropResponse, /You will not receive further updates for this job/);
assert.doesNotMatch(dropResponse, /redispatch|dispatchAction|warning|owner review|customer payment/i);

const declineResponse = declineApi.slice(declineApi.lastIndexOf('return res.status(200).json'));
const declineResponseAssigned = declineApi.slice(declineApi.indexOf('assignedJob: true') - 300, declineApi.indexOf('assignedJob: true') + 300);
assert.match(declineResponse, /You will not receive further offers for this job/);
assert.doesNotMatch(declineResponse, /dispatchAction|warning|owner review/i);

for (const oldPublicError of [
  'requires owner reconciliation',
  'under owner review',
  'blocked for owner review',
  'Stripe has not confirmed the application fee',
  'Stripe confirmed payment could not be reconciled',
]) {
  assert.equal(feeFinalizeApi.includes(oldPublicError), false, `Application payment response still contains: ${oldPublicError}`);
}

assert.match(readinessApi, /readiness: toPublicEaserReadiness\(readiness, profile\)/);
// The internal-to-public label mapping lives beside the internal labels in
// api/_easer-readiness.js, so both readiness.js and accept-dispatch.js read one copy.
assert.match(easerReadinessModule, /Application approved/);
assert.match(easerReadinessModule, /Payout setup complete/);
assert.match(readinessApi, /publicMissingItems/);

// An Easer who cannot accept a job must be told what THEY still need, never
// that they are waiting on an "owner".
assert.doesNotMatch(acceptDispatchApi, /error: readinessError\(readiness\)/);
assert.match(acceptDispatchApi, /publicReadinessError\(readiness\)/);
assert.match(acceptDispatchApi, /missingItems: publicMissingItems\(readiness\)/);
assert.doesNotMatch(publicReadinessError({ isReady: false, missingItems: ['Owner approved'] }), /owner/i);

// AssembleAtEase is a company, not a person. Outbound copy naming "the owner"
// makes the platform read as one individual, and it reached real Easers: the
// onboarding email said "the owner issued a new time-limited link", the Elite
// tier perk promised "a quarterly call with the owner", and declining a job
// answered "handed back to the owner". These assert the message bodies an Easer
// or customer actually reads - internal logs, owner dashboards and audit trails
// are deliberately not covered here.
// Scoped to the exact constructs an Easer reads. tier-check.js and
// resend-easer-onboarding.js also build owner-facing alerts in the same file,
// and those may keep saying "owner" - only the Easer-facing pieces are asserted.
const tierBenefits = tierCheckEmails.slice(
  tierCheckEmails.indexOf('const TIER_BENEFITS'),
  tierCheckEmails.indexOf('function shell('),
);
assert.ok(tierBenefits.includes('Elite Pro'), 'tier benefit list not found - update this slice');
assert.doesNotMatch(
  tierBenefits,
  /owner/i,
  'Easer tier benefits name the owner - AssembleAtEase is a company, not a person',
);

const onboardingEmailBody = easerOnboardingEmail.slice(
  easerOnboardingEmail.indexOf('function buildEmail('),
);
assert.ok(onboardingEmailBody.includes("'Verify your ID'"), 'onboarding email body not found');
assert.doesNotMatch(
  onboardingEmailBody,
  /the owner|owner issued/i,
  'Easer onboarding email names the owner - use AssembleAtEase',
);

// Both Easer-visible strings from declining a job.
assert.doesNotMatch(
  declineApi.slice(declineApi.indexOf('ALREADY_ACCEPTED') - 400, declineApi.indexOf('ALREADY_ACCEPTED')),
  /the owner/i,
  'already-accepted error names the owner',
);
assert.doesNotMatch(declineResponseAssigned, /the owner/i, 'declined-job message names the owner');

assert.doesNotMatch(aboutPage, /Owner-led/i, 'About page still calls the business owner-led');


const uploadResponse = uploadEvidenceApi.slice(uploadEvidenceApi.lastIndexOf('return res.status(201).json'));
assert.match(uploadResponse, /Your issue report was received/);
assert.doesNotMatch(uploadResponse, /ownerNotified|damageReviewStatus|warning|owner review|notification/i);

assert.match(messageApi, /if \(resolvedSender === 'owner'\) \{[\s\S]*response\.notification/);
assert.doesNotMatch(messageApi, /Job update from dispatcher|New message from dispatch/);

for (const cancellationApi of [customerCancelApi, guestCancelApi]) {
  assert.doesNotMatch(cancellationApi, /requires owner-assisted cancellation/);
  assert.doesNotMatch(cancellationApi, /We could not fully reconcile the payment portion/);
  assert.match(cancellationApi, /Your booking remains unchanged/);
}

const rescheduleResponse = rescheduleApi.slice(rescheduleApi.lastIndexOf('return res.status(200).json'));
assert.doesNotMatch(rescheduleResponse, /notificationFailures|notificationAuditFailures|easerReconfirmationRequired/);
assert.match(rescheduleApi, /temporarily unavailable for rescheduling/);

assert.doesNotMatch(paymentRecoveryApi, /publicError: 'Stripe|error: 'Stripe could not continue/);

for (const closureApi of [requestClosureApi, cancelClosureApi]) {
  const closureResponse = closureApi.slice(closureApi.lastIndexOf('return res.status(200).json'));
  assert.doesNotMatch(closureResponse, /ownerNotified|warning|notification/i);
}
assert.doesNotMatch(profilePage, /support notification failed|support will review the request/);
assert.doesNotMatch(profilePage, /dispatch basics|dispatch and support details/);
assert.match(profilePage, /We will email you when the status changes/);

assert.doesNotMatch(connectLinkApi, /error: 'Stripe/);
const connectLinkResponse = connectLinkApi.slice(connectLinkApi.lastIndexOf('return res.status(200).json'));
assert.doesNotMatch(connectLinkResponse, /accountId|expiresAt/);
assert.doesNotMatch(connectLoginApi, /error: 'Stripe|Stripe dashboard/);

// Internal owner visibility remains detailed; the boundary must not erase it.
assert.match(ownerPage, /Customer Total/);
assert.match(ownerPage, /Processing Fee/);
assert.match(ownerPage, /Platform Fee/);
assert.match(ownerPage, /Easer Earnings/);

// The engagement emails (api/_engagement-builders.js) and the pages behind
// their links, as the customer reads them: no internal word, no person named
// as the business, no first person. Invented people only.
{
  process.env.UNSUBSCRIBE_SECRET ||= 'copy-boundary-engagement-secret';
  const builders = await import('../api/_engagement-builders.js');
  const { SEASONAL_NOTES, resolveBlock } = await import('../api/_engagement-content.js');
  const page = await import('../api/_email-preferences-page.js');
  const person = { email: 'priya.natarajan@inbox.test', name: 'Priya Natarajan', firstName: 'Priya' };
  const booking = {
    id: '00000000-0000-4000-8000-000000000901', ref: 'AAE-BOUNDARY1', status: 'completed', payment_status: 'captured',
    customer_email: person.email, service: 'TV Mounting', completed_at: '2026-12-10T19:00:00Z', assembler_name: 'Marcus Reed',
  };
  const built = [
    ...[false, true, null].map(crew => builders.buildCareCheckIn({ person, booking, crew, recipientEmail: person.email,
      tipsBlock: resolveBlock([], 'customer_care_check_in', 'tips:mounting'), manageUrl: 'https://www.assembleatease.com/track#bookingCommunication' })),
    builders.buildAssembleCashExpiring({ person, due: [{ expiresAt: '2027-01-21T18:00:00Z', expiringCents: 1840 }], balanceCents: 2600, recipientEmail: person.email }),
    ...Object.keys(SEASONAL_NOTES).map(noteKey => builders.buildSeasonalNote({ person, noteKey, year: 2027,
      noteBlock: resolveBlock([], 'customer_seasonal', `note:${noteKey}`, 2027), recipientEmail: person.email })),
    ...[90, 180].map(stage => builders.buildWinBack({ person, stage, introBlock: resolveBlock([], 'customer_win_back', `intro:${stage}`),
      ideaKey: builders.winBackIdeaFor(3), ideaBlock: resolveBlock([], 'customer_seasonal', `note:${builders.winBackIdeaFor(3)}`, 2027), year: 2027,
      credit: { cents: 1250, firstExpiresAt: '2027-05-03', dates: ['2027-05-03'] }, recipientEmail: person.email })),
  ];
  const pages = [
    page.messagePage(page.PAGE_COPY.invalidTitle, page.PAGE_COPY.invalidBody),
    page.messagePage(page.PAGE_COPY.errorTitle, page.PAGE_COPY.errorBody),
    page.categoryUnsubscribedPage({ category: 'customer_updates', email: person.email, allToken: 'x', preferencesUrl: 'https://www.assembleatease.com/api/email-preferences' }),
    page.categoryUnsubscribedPage({ category: 'customer_updates', email: person.email, allToken: 'x', preferencesUrl: 'x', fallbackAll: true }),
    page.preferencesFormPage({ email: person.email, token: 'x', categories: ['customer_updates', 'customer_reminders'],
      state: { suppressed: true, suppressedReason: 'complaint', categories: { customer_updates: { optedOut: true, source: 'complaint' } } }, saved: true }),
  ];
  const visible = html => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ');
  for (const text of [...built.flatMap(b => [b.subject, b.preheader, b.text, visible(b.renderedHtml)]), ...pages.map(visible)]) {
    assert.doesNotMatch(text, internalLanguage, `engagement copy uses an internal word: ${text.match(internalLanguage)?.[0]}`);
    assert.doesNotMatch(text, /\bTravis\b|\bI\b|\bI'(?:m|ll|ve|d)\b/, 'engagement copy speaks as the business, never one person');
    assert.doesNotMatch(text, /\b(?:PaymentIntent|authoriz|captur|payout|platform fee|status code|null|undefined|NaN)\b/i, 'no payment mechanics or unfilled values');
  }
}

console.log('External-facing copy boundary tests: PASS');

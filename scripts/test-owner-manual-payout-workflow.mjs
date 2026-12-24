#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  deriveManualPayoutReadiness,
  hasVerifiedOfflineOwnerPayment,
} from '../api/owner/_finance-ledger.js';
import { isCurrentCompletionEvidence } from '../api/booking/_completion-evidence.js';
import {
  normalizeOwnerOfflinePaymentMethod,
  OWNER_OFFLINE_PAYMENT_METHODS,
  OFFLINE_METHOD_FEE_RULES,
} from '../api/owner/_offline-payment.js';
import {
  isOfflineLiveFlow,
  isOwnerEaserProfile,
  isOwnerManualLiveFlow,
  isOwnerManualOfflineBooking,
  usesOwnerCreatedStripePayment,
} from '../api/_owner-easer.js';
import { returnVisitPaymentLane, ownerScheduleEditLock } from '../api/owner/_schedule-edit-lock.js';
import { bookingFinanceContext } from '../api/owner/_monitor-jobs.js';

const ownerOfflineBooking = {
  source: 'owner_manual',
  payment_status: 'offline_recorded',
};
const ownerEaserProfile = { role: 'assembler', is_owner: true };
assert.equal(isOwnerManualOfflineBooking(ownerOfflineBooking), true);
assert.equal(isOwnerEaserProfile(ownerEaserProfile), true);
assert.equal(isOwnerManualLiveFlow(ownerOfflineBooking, ownerEaserProfile), true);
for (const [unsafeBooking, unsafeProfile] of [
  [{ ...ownerOfflineBooking, source: 'online' }, ownerEaserProfile],
  [{ ...ownerOfflineBooking, payment_status: 'authorized' }, ownerEaserProfile],
  [ownerOfflineBooking, { role: 'assembler', is_owner: false }],
  [ownerOfflineBooking, { role: 'customer', is_owner: true }],
  [ownerOfflineBooking, { role: 'assembler', is_owner: 'true' }],
]) {
  assert.equal(
    isOwnerManualLiveFlow(unsafeBooking, unsafeProfile),
    false,
    'the live offline exception must require exact owner source, payment truth, role, and boolean identity',
  );
}
// Only the owner-Easer and a demo Easer on a test booking work an offline
// owner job; a regular Easer never does, whatever the job carries.
assert.equal(
  await isOfflineLiveFlow(null, {
    ...ownerOfflineBooking,
    payment_method: 'invoice',
    external_agreement_verified_at: '2026-10-29T20:00:00.000Z',
  }, { id: 'e1', role: 'assembler', is_owner: false, is_demo_account: false }),
  false,
  'a regular Easer never works an offline owner job',
);

// An owner-created job whose money went through our Stripe is counted from
// Stripe like any card booking (Rule 5). The two owner-created jobs that ever
// carried a PaymentIntent have these shapes: one completed and captured, one
// cancelled with its hold released. Whatever lead source they record does not
// change the lane.
const ownerCreatedStripeCompleted = {
  source: 'owner_manual',
  status: 'completed',
  payment_method: null,
  payment_status: 'captured',
  stripe_payment_intent_id: 'pi_owner_created',
};
const ownerCreatedStripeCancelled = {
  ...ownerCreatedStripeCompleted,
  status: 'cancelled',
  payment_status: 'authorization_released',
};
for (const external_platform of [undefined, null, 'lead-marketplace']) {
  assert.equal(usesOwnerCreatedStripePayment({ ...ownerCreatedStripeCompleted, external_platform }), true,
    'a completed owner-created job captured on our Stripe counts from Stripe');
  assert.equal(usesOwnerCreatedStripePayment({ ...ownerCreatedStripeCancelled, external_platform }), true,
    'a cancelled owner-created job whose hold was released stays on the Stripe path');
}
assert.equal(usesOwnerCreatedStripePayment({ ...ownerCreatedStripeCompleted, payment_status: 'offline_recorded' }), false,
  'an offline-recorded owner job stays offline even with a PaymentIntent id on it');
assert.equal(usesOwnerCreatedStripePayment({ ...ownerOfflineBooking, payment_method: 'cash' }), false,
  'an offline owner job with no PaymentIntent');
assert.equal(usesOwnerCreatedStripePayment({ ...ownerCreatedStripeCompleted, stripe_payment_intent_id: null }), false,
  'no PaymentIntent, no Stripe lane');
assert.equal(usesOwnerCreatedStripePayment({ ...ownerCreatedStripeCompleted, source: 'online' }), false,
  'website bookings are not owner-created');
assert.equal(usesOwnerCreatedStripePayment({}), false);
assert.equal(usesOwnerCreatedStripePayment(null), false);

// The readers of that lane agree on both past jobs.
assert.equal(returnVisitPaymentLane(ownerCreatedStripeCompleted), null, 'a finished job has no return-visit lane');
assert.equal(returnVisitPaymentLane(ownerCreatedStripeCancelled), null);
assert.equal(ownerScheduleEditLock(ownerCreatedStripeCompleted), null, 'nothing is held, so nothing is locked');
assert.equal(ownerScheduleEditLock(ownerCreatedStripeCancelled), null);
assert.equal(returnVisitPaymentLane({ ...ownerCreatedStripeCompleted, status: 'confirmed', payment_status: 'authorized' }), 'card_hold',
  'an owner-created job held on our Stripe is a held card booking');
const feeSnapshot = {
  total_price: 16238,
  tax_amount: 1238,
  assembler_id: 'e1',
  easer_fee_snapshot_easer_id: 'e1',
  easer_fee_pct_snapshot: 30,
  easer_estimated_due_snapshot: 10500,
  easer_fee_snapshot_at: '2026-10-26T15:00:00.000Z',
};
assert.equal(bookingFinanceContext({ ...ownerCreatedStripeCompleted, ...feeSnapshot }).estimate.processingFeeBasis,
  'standard_card_fee_estimate', 'the owner monitor estimates the card fee for an owner-created Stripe job');
assert.equal(bookingFinanceContext({ ...ownerOfflineBooking, payment_method: null, ...feeSnapshot }).estimate.processingFeeBasis,
  'unknown_payment_method', 'an offline owner job with no recorded method has no fee estimate');

// The owner records only these offline methods, each with exactly one fee rule.
assert.deepEqual([...OWNER_OFFLINE_PAYMENT_METHODS], ['stripe_manual', 'cash', 'zelle', 'cashapp', 'card_on_site', 'invoice']);
assert.deepEqual(Object.keys(OFFLINE_METHOD_FEE_RULES).sort(), [...OWNER_OFFLINE_PAYMENT_METHODS].sort(),
  'no fee rule outlives its method');

const baseBooking = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'completed',
  assembler_id: '22222222-2222-4222-8222-222222222222',
  payment_status: 'captured',
  payout_status: 'pending',
  payout_mode_snapshot: 'manual',
  payout_review_status: 'not_required',
  damage_review_status: 'not_required',
  stripe_transfer_id: null,
  stripe_dispute_id: null,
  stripe_dispute_status: null,
  stripe_dispute_hold: false,
  financial_operation_key: null,
  financial_reconciliation_required_at: null,
  evidence_requested_at: null,
};

assert.deepEqual(
  deriveManualPayoutReadiness(baseBooking, { owed: 7113 }),
  { disposition: 'pending', holdReasons: [], holdCodes: [] },
  'a captured, manual, pending earning must be recordable',
);
assert.deepEqual(
  deriveManualPayoutReadiness({ ...baseBooking, ...ownerCreatedStripeCompleted }, { owed: 7113 }),
  { disposition: 'pending', holdReasons: [], holdCodes: [] },
  'an owner-created job captured on our Stripe pays out on the captured-job path',
);

const verifiedOfflineOwnerBooking = {
  ...baseBooking,
  source: 'owner_manual',
  payment_status: 'offline_recorded',
  payment_collected: true,
  payment_collected_at: '2026-07-17T14:00:00.000Z',
  payment_collected_by: 'owner',
  payment_method: 'card_on_site',
  amount_charged: 11000,
};
assert.equal(hasVerifiedOfflineOwnerPayment(verifiedOfflineOwnerBooking), true);
assert.equal(normalizeOwnerOfflinePaymentMethod(' CARD_ON_SITE '), 'card_on_site');
assert.equal(normalizeOwnerOfflinePaymentMethod('browser_supplied_value'), null);
assert.equal(
  deriveManualPayoutReadiness(verifiedOfflineOwnerBooking, { owed: 7113 }).disposition,
  'pending',
  'audited owner-manual customer collection must release the canonical manual payout lane',
);

for (const unsafeOfflineBooking of [
  { ...verifiedOfflineOwnerBooking, payment_collected: false, payment_collected_at: null, payment_collected_by: null },
  { ...verifiedOfflineOwnerBooking, payment_collected_at: null },
  { ...verifiedOfflineOwnerBooking, payment_collected_by: null },
  { ...verifiedOfflineOwnerBooking, payment_method: null },
  { ...verifiedOfflineOwnerBooking, payment_method: 'lead_marketplace' },
  { ...verifiedOfflineOwnerBooking, amount_charged: 0, total_price: 0 },
  { ...verifiedOfflineOwnerBooking, source: 'online' },
]) {
  assert.equal(hasVerifiedOfflineOwnerPayment(unsafeOfflineBooking), false);
  const unsafeResult = deriveManualPayoutReadiness(unsafeOfflineBooking, { owed: 7113 });
  assert.equal(unsafeResult.disposition, 'on_hold');
}

const missingMode = deriveManualPayoutReadiness(
  { ...baseBooking, payout_mode_snapshot: null },
  { owed: 7113 },
);
assert.equal(missingMode.disposition, 'on_hold');
assert.match(missingMode.holdReasons.join(' '), /migration 037/i);

const wrongPayoutState = deriveManualPayoutReadiness(
  { ...baseBooking, payout_status: 'unpaid' },
  { owed: 7113 },
);
assert.equal(wrongPayoutState.disposition, 'on_hold');
assert.match(wrongPayoutState.holdReasons.join(' '), /reconciled to pending/i);

const disputeHold = deriveManualPayoutReadiness(
  {
    ...baseBooking,
    stripe_dispute_id: 'dp_test',
    stripe_dispute_status: 'needs_response',
    stripe_dispute_hold: true,
  },
  { owed: 7113 },
);
assert.equal(disputeHold.disposition, 'on_hold');
assert.match(disputeHold.holdReasons.join(' '), /unresolved customer dispute/i);

const completedRefundReview = {
  ...baseBooking,
  payment_status: 'partially_refunded',
  payout_review_status: 'approved_full',
  payout_reviewed_at: '2026-07-16T15:00:00.000Z',
  payout_reviewed_by: 'owner',
  payout_review_notes: 'Verified completed work and refund circumstances.',
};
assert.equal(
  deriveManualPayoutReadiness(completedRefundReview, { owed: 7113 }).disposition,
  'pending',
  'a fully documented refund review may release canonical Easer earnings',
);
assert.equal(
  deriveManualPayoutReadiness(
    { ...completedRefundReview, payout_review_notes: 'short' },
    { owed: 7113 },
  ).disposition,
  'on_hold',
  'an incomplete refund review record must not look payable',
);

const cancellationReady = deriveManualPayoutReadiness({
  ...baseBooking,
  status: 'cancelled',
  payment_status: 'cancellation_fee_captured',
}, { owed: 3500 });
assert.equal(cancellationReady.disposition, 'pending');

assert.equal(
  deriveManualPayoutReadiness(baseBooking, { paidOut: true, owed: 7113 }).disposition,
  'paid',
);

const evidenceBooking = {
  ...baseBooking,
  job_started_at: '2026-07-16T13:00:00.000Z',
  evidence_requested_at: '2026-07-16T14:00:00.000Z',
};
const oldEvidence = {
  evidence_type: 'completion_photo',
  uploaded_by: baseBooking.assembler_id,
  created_at: '2026-07-16T13:30:00.000Z',
};
const currentEvidence = { ...oldEvidence, created_at: '2026-07-16T14:05:00.000Z' };
assert.equal(isCurrentCompletionEvidence(oldEvidence, evidenceBooking), false);
assert.equal(isCurrentCompletionEvidence(currentEvidence, evidenceBooking), true);
assert.equal(
  deriveManualPayoutReadiness(evidenceBooking, {
    owed: 7113,
    hasCurrentCompletionEvidence: false,
  }).disposition,
  'on_hold',
);
assert.equal(
  deriveManualPayoutReadiness(evidenceBooking, {
    owed: 7113,
    hasCurrentCompletionEvidence: true,
  }).disposition,
  'pending',
);

const [
  ownerSource,
  payoutsSource,
  payoutApiSource,
  collectionApiSource,
  migrationSource,
  visualAuditSource,
  ownerEaserMigrationSource,
  ownerEaserHelperSource,
  assignSource,
  acceptSource,
  statusSource,
  completionSource,
  dropSource,
  assignmentsSource,
  assemblersSource,
  customerErrorAlertSource,
  setupIntentSource,
  publicKeySource,
] = await Promise.all([
  fs.readFile(new URL('../owner/index.html', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/owner/payouts.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/payout.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/owner/mark-payment-collected.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/migrations/041_owner_manual_collected_payout.sql', import.meta.url), 'utf8'),
  fs.readFile(new URL('./mobile-visual-audit.mjs', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/migrations/042_owner_easer_live_offline_flow.sql', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/_owner-easer.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/assign.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/accept-dispatch.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/easer-status.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/assembler-complete.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/drop-job.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/my-assignments.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/assemblers.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/_customer-error-alert.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/booking/setup-intent.js', import.meta.url), 'utf8'),
  fs.readFile(new URL('../api/config/public-key.js', import.meta.url), 'utf8'),
]);
assert.match(ownerSource, /data-payout-intent="/);
assert.match(ownerSource, /intent === 'record'/);
assert.match(ownerSource, /\[data-action="payout"\]/);
assert.match(ownerSource, /This dashboard does not send funds/);
assert.match(ownerSource, /Stripe dispute payout hold:/);
assert.match(ownerSource, /data-action="stripe-dispute-review"/);
assert.match(ownerSource, /decision: 'resolve_stripe_dispute'/);
assert.match(ownerSource, /Stripe dispute hold cleared; no payout was sent/);
assert.doesNotMatch(ownerSource, /var label = job\.disposition === 'on_hold' \? 'Review ' : 'Pay '/);
assert.match(payoutsSource, /hold_reasons:\s*b\.payoutHoldReasons/);
assert.match(ownerSource, /Step 1 complete:/);
assert.match(ownerSource, /Step 2 verified:/);
assert.match(ownerSource, /Record External Easer Payout/);
assert.match(ownerSource, /Confirm Offline Customer Payment/);
assert.match(ownerSource, /collection-confirm-cb/);
assert.match(ownerSource, /confirmedAmountCents/);
assert.match(ownerSource, /payoutJobsByBookingId/);
assert.match(ownerSource, /canonicalPayoutJob\.disposition === 'pending'/);
assert.match(ownerSource, /Number\.isInteger\(canonicalPayoutCents\)/);
assert.match(ownerSource, /Number\.isInteger\(assemblerDueCents\)/);
assert.match(ownerSource, /offlineCustomerTotalCents = Number\(b\.amount_charged \?\? b\.total_price \?\? 0\)/);
assert.doesNotMatch(ownerSource, /currentPayoutTruth\.owed \|\|[\s\S]{0,160}assembler_due/);
assert.doesNotMatch(ownerSource, /var offlineDamageReady|var offlineDisputeOpen/);
assert.match(ownerSource, /loadPayoutLedger\(\);[\s\S]*setTimeout\(refreshNavBadges, 0\);/);
assert.match(payoutApiSource, /hasVerifiedOfflineOwnerPayment\(booking\)/);
assert.match(payoutApiSource, /deriveManualPayoutReadiness\(booking/);
assert.match(collectionApiSource, /normalizeOwnerOfflinePaymentMethod\(paymentMethod\)/);
assert.match(collectionApiSource, /confirmedCents !== canonicalAmountCents/);
assert.match(collectionApiSource, /booking\.payment_status !== 'offline_recorded'/);
assert.match(collectionApiSource, /OFFLINE_PAYMENT_BOOKING_STATE_INVALID/);
assert.match(collectionApiSource, /FINANCIAL_OPERATION_IN_PROGRESS/);
assert.match(collectionApiSource, /existingMethod !== normalizedMethod/);
assert.match(collectionApiSource, /stripe_fee:\s*offlineMethodFeeCents\(normalizedMethod, canonicalAmountCents\)/);
assert.match(collectionApiSource, /\.is\('financial_operation_key', null\)/);
assert.match(visualAuditSource, /owner-manual-uncollected/);
assert.match(visualAuditSource, /ownerOfflineCollection/);
assert.match(visualAuditSource, /\/api\/owner\/mark-payment-collected/);
assert.match(visualAuditSource, /requestCountAfterAcknowledgementBlock === requestCountBeforeAcknowledgement/);
assert.match(migrationSource, /booking_row\.source = 'owner_manual'/);
assert.match(migrationSource, /booking_row\.payment_status = 'offline_recorded'/);
assert.match(migrationSource, /booking_row\.payment_collected IS TRUE/);
assert.match(migrationSource, /booking_row\.payment_collected_at IS NOT NULL/);
assert.match(migrationSource, /BTRIM\(booking_row\.payment_collected_by\)/);
assert.match(migrationSource, /BTRIM\(booking_row\.payment_method\)/);
assert.match(migrationSource, /COALESCE\(booking_row\.amount_charged, booking_row\.total_price, 0\) > 0/);
assert.match(migrationSource, /booking_row\.payment_status = 'captured'/);
assert.match(migrationSource, /Payout state must be pending/);

// Owner-Easer live offline flow: one shared API predicate and an independent
// database backstop must both require exact offline truth and singular identity.
assert.match(ownerEaserHelperSource, /isOwnerManualOfflineBooking\(booking\)[\s\S]*isOwnerEaserProfile\(profile\)/);
assert.match(ownerEaserMigrationSource, /CREATE UNIQUE INDEX IF NOT EXISTS uq_profiles_single_owner_easer/);
assert.match(ownerEaserMigrationSource, /CHECK \(is_owner IS NOT TRUE OR role = 'assembler'\)/);
assert.match(ownerEaserMigrationSource, /REVOKE INSERT \(is_owner\), UPDATE \(is_owner\)[\s\S]*FROM PUBLIC, anon, authenticated/);
assert.match(
  ownerEaserMigrationSource,
  /v_owner_manual_easer := COALESCE\(NEW\.source, 'online'\) = 'owner_manual'[\s\S]*NEW\.payment_status = 'offline_recorded'[\s\S]*v_profile\.is_owner/,
);
assert.match(
  ownerEaserMigrationSource,
  /v_record_only_owner_manual := COALESCE\(NEW\.source, 'online'\) = 'owner_manual'[\s\S]*NEW\.status = 'completed'[\s\S]*NEW\.payment_status = 'offline_recorded'[\s\S]*v_profile\.is_owner/,
);
assert.match(ownerEaserMigrationSource, /assignment_token, status, source, payment_status ON public\.bookings/);
assert.match(ownerEaserMigrationSource, /v_readiness_guard_required[\s\S]*Assigned Easer is not ready and eligible for jobs/);
assert.match(assignSource, /ownerEaserManual = isOwnerManualLiveFlow\(booking, assembler\)/);
// Exactly two lanes skip the customer-card gate on an offline owner job: the
// owner-Easer and a demo Easer on a test booking.
assert.match(assignSource, /ownerEaserLiveManual = ownerManualConfirmed\s*&& \(ownerEaserManual \|\| await isDemoTestLiveFlow\(sb, booking, assemblerId\)\)/);
assert.match(assignSource, /import \{ isOwnerManualLiveFlow, isDemoTestLiveFlow \} from '\.\.\/_owner-easer\.js';/);
assert.match(assignSource, /\.select\('id, role,[^']*is_owner/);
assert.match(assignSource, /recordOnlyOwnerManualCompleted && !ownerEaserManual/);
assert.match(assignSource, /code: 'OWNER_EASER_REQUIRED'/);
// Payment truth is now checked through describeDispatchPaymentBlock so the
// refusal can name its cause. The exemptions and the fail-closed 409 are what
// this guard protects, not the spelling of the condition.
assert.match(assignSource, /!recordOnlyOwnerManualCompleted && !ownerEaserLiveManual/);
assert.match(assignSource, /const paymentBlock = describeStaffingPaymentBlock\(booking[^)]*\);[\s\S]{0,200}?res\.status\(409\)/);
assert.match(acceptSource, /ownerEaserLiveManual = await isOfflineLiveFlow\(sb, booking, actorProfile\)/);
assert.match(statusSource, /ownerEaserLiveManual = await isOfflineLiveFlow\(sb, booking, profile\)/);
assert.match(ownerEaserHelperSource.replace(/\r\n/g, '\n'),
  /export async function isOfflineLiveFlow\(sb, booking, profile\) \{\n  if \(isOwnerManualLiveFlow\(booking, profile\)\) return true;\n  return isDemoTestLiveFlow\(sb, booking, profile\?\.id\);\n\}/,
  'the shared live-flow rule is the owner-Easer and demo-test lanes only');

// One predicate decides whether an owner-created job's money is on our Stripe,
// and every reader of that lane imports it rather than deciding for itself.
const readSource = async rel => (await fs.readFile(new URL(`../${rel}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const predicateBody = ownerEaserHelperSource.replace(/\r\n/g, '\n')
  .match(/export function usesOwnerCreatedStripePayment\(booking = \{\}\) \{\n([\s\S]*?)\n\}/)?.[1] || '';
assert.equal(predicateBody.trim(), [
  'return isOwnerManualBooking(booking)',
  "    && Boolean(booking?.stripe_payment_intent_id)",
  "    && String(booking?.payment_status || '') !== 'offline_recorded';",
].join('\n'), 'the lane is the source, the PaymentIntent and the offline flag, nothing else');
const laneReaders = {
  'api/booking/complete.js': [
    /if \(booking\.source === 'owner_manual' && !usesOwnerCreatedStripePayment\(booking\)\) \{\n    return completeOwnerManualBooking\(sb, res, booking\);/,
  ],
  'api/owner/_finance-ledger.js': [
    /\.filter\(booking => booking\.source === 'owner_manual' && !usesOwnerCreatedStripePayment\(booking\)\)/,
    /const ownerManualOffline = b\.source === 'owner_manual' && !usesOwnerCreatedStripePayment\(b\);/,
    /\.from\('bookings'\)\n    \.select\('id, ref, is_test_booking, source,[^']*\bstripe_payment_intent_id\b[^']*\bpayment_status\b/,
  ],
  'api/owner/tax-report.js': [
    /bookings\.filter\(booking => booking\.source === 'owner_manual'\n    && !usesOwnerCreatedStripePayment\(booking\)\)/,
    /if \(b\.source === 'owner_manual' && !usesOwnerCreatedStripePayment\(b\)\) \{/,
    /\.select\('id, ref, source, stripe_payment_intent_id,[^']*\bpayment_status\b/,
  ],
  'api/owner/_monitor-jobs.js': [
    /const ownerCreatedStripePayment = usesOwnerCreatedStripePayment\(booking\);/,
  ],
  'api/owner/_schedule-edit-lock.js': [
    /booking\.source !== 'owner_manual' \|\| usesOwnerCreatedStripePayment\(booking\)/,
  ],
};
for (const [rel, patterns] of Object.entries(laneReaders)) {
  const source = await readSource(rel);
  assert.match(source, /import \{ usesOwnerCreatedStripePayment \} from '\.\.\/_owner-easer\.js';/, `${rel} imports the shared predicate`);
  for (const pattern of patterns) assert.match(source, pattern, `${rel}: ${pattern}`);
  assert.doesNotMatch(source, /external_platform|external_payment_reference/, `${rel} never decides money by lead source`);
}

// The owner record renders the server's verdict on the same predicate and never
// keeps its own copy (Articles 1, 4): api/booking/list.js sends it on every row.
const listSource = await readSource('api/booking/list.js');
assert.match(listSource, /import \{ usesOwnerCreatedStripePayment \} from '\.\.\/_owner-easer\.js';/, 'the booking list imports the shared predicate');
assert.match(listSource, /booking\.owner_created_stripe_payment = usesOwnerCreatedStripePayment\(booking\);/, 'the booking list sends the verdict on every booking');
const ownerPage = ownerSource.replace(/\r\n/g, '\n');
assert.match(ownerPage, /var ownerCreatedStripeFlow = b\.owner_created_stripe_payment === true;/, 'the owner record reads the server verdict');
assert.match(ownerPage, /var isOwnerManual = \(b\.source === 'owner_manual' \|\| b\.source === 'manual'\) && !ownerCreatedStripeFlow;/);
assert.doesNotMatch(ownerPage, /owner_manual'\s*&&\s*!!b\.stripe_payment_intent_id/, 'the owner record does not rebuild the predicate');

// The owner's completion receipt and the offline completion email and app
// notice go to every customer on file; no lead source skips them.
const ownerCompletionSource = await readSource('api/booking/complete.js');
assert.match(ownerCompletionSource, /let completionNotification = \{ ok: false, error: 'Completion email was not attempted\.' \};/);
assert.match(ownerCompletionSource, /\n  try \{\n    \/\/ The completion gate above still requires a photo\./);
const offlineNoticeSource = completionSource.replace(/\r\n/g, '\n');
assert.match(offlineNoticeSource, /const offlineOwnerEaserLiveFlow = isOwnerManualLiveFlow\(booking, profile\) \|\| demoTestJob;/);
assert.match(offlineNoticeSource, /\n    if \(booking\.customer_email\) \{\n      let photoBlock = '';/);
assert.match(offlineNoticeSource, /\/\/ The customer app, when installed: a notification, and the tracker ends\.\n  await notifyCustomerApp\(sb, booking\.id, 'completed'\);/);
for (const rel of ['api/booking/assembler-complete.js', 'api/booking/assign.js']) {
  assert.doesNotMatch(await readSource(rel), /external_platform/, `${rel} has no lead-source branch`);
}

// Offline collection takes a method and the exact total; nothing else.
for (const rel of ['api/owner/mark-payment-collected.js', 'api/owner/_manual-payment-truth.js', 'api/owner/record-manual-payment.js']) {
  assert.doesNotMatch(await readSource(rel), /external_platform|external_payment_reference|externalPaymentReference/,
    `${rel} records no external payment reference`);
}

// Completion must never capture Stripe for this lane, must serialize the money
// write, must pin mutable collection inputs, and must remain a manual payout.
const offlineCompletionSource = completionSource.slice(
  completionSource.indexOf('async function completeOfflineOwnerManualBooking'),
);
assert.ok(offlineCompletionSource.length > 0);
assert.match(offlineCompletionSource, /reserveBookingFinancialOperation\(sb/);
assert.match(offlineCompletionSource, /operationType:\s*'completion_easer'/);
assert.match(offlineCompletionSource, /\.eq\('financial_operation_key', operationKey\)/);
assert.match(offlineCompletionSource, /\.eq\('payment_collected', booking\.payment_collected === true\)/);
assert.match(offlineCompletionSource, /completionUpdate\.is\('payment_method', null\)/);
// Owner-Easer completions stay on the manual payout rail; only a demo (App
// Review) test job is excluded, because it owes nobody anything.
assert.match(offlineCompletionSource, /payout_mode_snapshot: split\.assemblerDueCents > 0 && !demoTestJob \? 'manual' : null/);
assert.match(offlineCompletionSource, /payout_status: split\.assemblerDueCents > 0 && !demoTestJob \? 'pending' : null/);
assert.match(offlineCompletionSource, /offlineMethodFeeCents\(booking\.payment_method, totalCents\)/);
assert.doesNotMatch(offlineCompletionSource, /on_hold_customer_collection/);
assert.doesNotMatch(offlineCompletionSource, /paymentIntents\.capture|captureOrRecoverBookingPayment/);
assert.match(completionSource, /OFFLINE_STRIPE_STATE_CONFLICT/);

// Owner and Easer controls must steer this job through the live Easer flow,
// never expose regular Easers as eligible, and never auto-redispatch it.
assert.match(assemblersSource, /identity_verified, is_owner,/);
assert.match(assemblersSource, /const readiness = await getEaserReadiness\(normalized\)/);
// A not-ready Easer is never assignable; one blocked only by being offline is
// listed separately so the owner can ask them online (api/_easer-go-online.js).
assert.match(assemblersSource, /if \(!readiness\.isReady\) \{[\s\S]*?offlineReady\.push\([\s\S]*?continue;\n    \}\n    assemblers\.push\(/);
assert.match(ownerSource, /ownerEaserOnly[\s\S]*eligibleAssemblers\.filter\(function\(a\) \{\s*return a\.is_owner === true \|\| \(b\.is_test_booking === true && a\.is_demo_account === true\);\s*\}\)/);
assert.match(ownerSource, /Complete from Easer Dashboard/);
assert.match(ownerSource, /b\.status === 'en_route' \|\| b\.status === 'arrived'/);
// A released offline job goes back to the owner, never back out to dispatch.
assert.match(dropSource, /const returnToOwner = isOwnerManualOfflineBooking\(booking\)/);
// An offline job is one of the owner holds (drop-job.js holdReasons); a held job is never redispatched.
assert.match(dropSource, /if \(returnToOwner\) holdReasons\.push\('owner_offline'\);/);
assert.match(dropSource, /const keepOwnerHold = holdReasons\.length > 0;/);
assert.match(dropSource, /if \(!offerCleanupError && !keepOwnerHold\) \{\s*try \{\s*redispatch = await dispatchBooking/);
assert.match(dropSource, /needs_manual_dispatch: keepOwnerHold,/);
assert.match(dropSource, /if \(returnToOwner && easerProfile\.is_owner === true\)/, 'the owner reassigns their own job from the dashboard');
assert.match(assignmentsSource, /_can_self_drop = !isOwnerManualLiveFlow\(booking, easerProfile\)/);

// Customer identity remains first-name-only in public/transactional surfaces.
assert.match(acceptSource, /const easerFirstName =/);
assert.match(acceptSource, /<strong>\$\{esc\(easerFirstName\)\}<\/strong> will be handling/);

// Critical checkout server failures must alert in every server-controlled setup,
// create, confirmation, and quote-approval step with safe recovery context.
assert.match(customerErrorAlertSource, /statusCode >= 500/);
assert.match(customerErrorAlertSource, /Customer email:/);
assert.match(customerErrorAlertSource, /never request or send card details by email/);
assert.match(customerErrorAlertSource, /customer_block_\$\{dedupeKey\}/);
assert.match(setupIntentSource, /guardCustomerFacing\(req, res, 'booking card setup'\)/);
assert.match(publicKeySource, /guardCustomerFacing\(req, res, 'checkout configuration'\)/);

console.log('Owner manual payout workflow tests: PASS');

#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
  summarizeEaserEarnings,
  toEaserEarningDto,
} from '../api/assembler/_earnings.js';

const baseRow = {
  bookingId: '11111111-1111-4111-8111-111111111111',
  ref: 'AAE-PAYOUT01',
  service: 'King Bed Frame Assembly',
  eventAt: '2026-07-17T14:00:00.000Z',
  completedAt: '2026-07-17T14:00:00.000Z',
  assemblerId: '22222222-2222-4222-8222-222222222222',
  owed: 7113,
  payoutStatus: 'pending',
  payoutMode: 'manual',
  payoutDisposition: 'pending',
  payoutHoldCodes: [],
  cancellationEarnings: false,
  paidOut: false,
  customerName: 'Must not leak',
  customerEmail: 'must-not-leak@example.com',
  charged: 11000,
  taxCollected: 825,
  stripeFee: 349,
  platformRevenue: 1713,
};

const ready = toEaserEarningDto(baseRow);
assert.equal(ready.amount_cents, 7113);
assert.equal(ready.payout.disposition, 'pending');
assert.equal(ready.payout.status_code, 'pending');
assert.equal(ready.payout.status_label, 'Pending');
assert.equal(ready.payout.action, 'none');

const held = toEaserEarningDto({
  ...baseRow,
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['offline_payment_not_verified'],
});
assert.equal(held.payout.disposition, 'on_hold');
assert.equal(held.payout.status_label, 'On Hold');
assert.match(held.payout.status_message, /temporarily on hold/i);
assert.doesNotMatch(held.payout.status_message, /customer|owner|Stripe|financial_operation|review|reconcil/i);

const evidenceHeld = toEaserEarningDto({
  ...baseRow,
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['completion_evidence_missing'],
});
assert.equal(evidenceHeld.payout.status_label, 'Action Required');
assert.equal(evidenceHeld.payout.action, 'upload_completion_evidence');

const paid = toEaserEarningDto({
  ...baseRow,
  payoutStatus: 'paid',
  payoutDisposition: 'paid',
  paidOut: true,
  paidOutAt: '2026-07-18T14:00:00.000Z',
});
assert.equal(paid.payout.disposition, 'paid');
assert.equal(paid.payout.status_label, 'Paid');
assert.equal(paid.payout.recorded_at, '2026-07-18T14:00:00.000Z');

const transferred = toEaserEarningDto({
  ...baseRow,
  payoutStatus: 'transferred',
  payoutMode: 'stripe_connect',
  payoutDisposition: 'transferred',
});
assert.equal(transferred.payout.disposition, 'transferred');
assert.equal(transferred.payout.status_label, 'Processing');
assert.match(transferred.payout.status_message, /processing/i);

const unverifiedTransfer = toEaserEarningDto({
  ...baseRow,
  payoutStatus: 'transferred',
  payoutMode: 'stripe_connect',
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['payout_state_reconciliation'],
});
assert.equal(unverifiedTransfer.payout.disposition, 'on_hold');
assert.equal(unverifiedTransfer.payout.status_label, 'On Hold');

const bankPaid = toEaserEarningDto({
  ...baseRow,
  payoutStatus: 'transferred',
  payoutMode: 'stripe_connect',
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['stripe_connect_path', 'stripe_transfer_exists'],
  stripeBankPayoutStatus: 'paid',
  stripeBankPayoutPaidAt: '2026-07-19T14:00:00.000Z',
});
assert.equal(bankPaid.payout.disposition, 'paid');
assert.equal(bankPaid.payout.status_label, 'Paid');
assert.equal(bankPaid.payout.recorded_at, '2026-07-19T14:00:00.000Z');

const connectPending = toEaserEarningDto({
  ...baseRow,
  payoutMode: 'stripe_connect',
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['stripe_connect_path'],
});
assert.equal(connectPending.payout.disposition, 'pending');
assert.equal(connectPending.payout.status_label, 'Pending');

const connectPaymentHold = toEaserEarningDto({
  ...baseRow,
  payoutMode: 'stripe_connect',
  payoutDisposition: 'on_hold',
  payoutHoldCodes: ['stripe_connect_path', 'customer_payment_uncaptured'],
});
assert.equal(connectPaymentHold.payout.disposition, 'on_hold');
assert.equal(connectPaymentHold.payout.status_label, 'On Hold');

const serialized = JSON.stringify(ready);
for (const forbidden of [
  'customerName',
  'customerEmail',
  'charged',
  'taxCollected',
  'stripeFee',
  'platformRevenue',
  'holdReasons',
  'payout_notes',
]) {
  assert.equal(serialized.includes(forbidden), false, `Easer DTO must not expose ${forbidden}`);
}

const summary = summarizeEaserEarnings([ready, held, paid, transferred, bankPaid]);
assert.deepEqual(summary, {
  completed_jobs: 5,
  total_earned_cents: 35565,
  paid_cents: 14226,
  awaiting_payout_cents: 14226,
  on_hold_cents: 7113,
  reimbursed_cents: 0,
});

const load = path => fs.readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [endpointSource, payoutsPage, assignmentsPage, financeSource] = await Promise.all([
  load('api/assembler/earnings.js'),
  load('assembler/payouts.html'),
  load('assembler/my-assignments.html'),
  load('api/owner/_finance-ledger.js'),
]);

assert.match(endpointSource, /authenticateBearerUser\(req\)/);
assert.match(endpointSource, /profile\.role !== 'assembler'/);
assert.match(endpointSource, /normalizeEaserClosureStatus\(profile\) === 'completed'/);
assert.match(endpointSource, /loadLedgerFirstFinanceRows\(sb, \{ assemblerId: authenticated\.user\.id \}\)/);
assert.match(endpointSource, /row\.assemblerId === authenticated\.user\.id/);
assert.match(endpointSource, /Cache-Control['"], ['"]private, no-store/);
assert.doesNotMatch(endpointSource, /req\.query.*assembler|req\.body.*assembler/);
assert.match(financeSource, /if \(assemblerId\) bookingsQuery = bookingsQuery\.eq\('assembler_id', assemblerId\)/);

assert.match(payoutsPage, /APP\.privateFetch\(privateUserId, '\/api\/assembler\/earnings'/);
assert.match(payoutsPage, /visibilitychange/);
assert.match(payoutsPage, /setInterval\(function\(\)/);
assert.match(payoutsPage, /refreshEarnings\(false\)/);
assert.match(payoutsPage, /Each completed job shows your payout amount and current status/);
assert.doesNotMatch(payoutsPage, /Awaiting Manual Payout/);
assert.doesNotMatch(payoutsPage, /fetch\('\/api\/booking\/my-assignments'/);
assert.match(assignmentsPage, /refreshEarningsTruth/);
assert.match(assignmentsPage, /await refreshEarningsTruth\(\);[\s\S]*renderAssignments\(filterList\(allAssignments, cf\)\)/);
assert.match(assignmentsPage, /earningTruth\.payout\.status_label/);
assert.doesNotMatch(assignmentsPage, /Manual payout pending after customer payment capture/);

console.log('Easer payout truth tests: PASS');

// ── The rail that actually pays people must say so ─────────────────────────
// api/cron/release-payouts.js imported sendEmail and called it ZERO times. The
// automated Stripe Connect path — the one that pays almost every job — told the
// Easer nothing at all, while the rarely-used manual path sent a notice. Rule 10:
// an Easer must always know when and how they get paid.
{
  const releaseSrc = await fs.readFile(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8');
  const payoutSrc = await fs.readFile(new URL('../api/booking/payout.js', import.meta.url), 'utf8');

  assert.ok(releaseSrc.includes('await sendEmail({'),
    'the Connect payout cron must actually notify the Easer, not merely import the sender');
  assert.ok(releaseSrc.includes("notificationType: 'easer_payout_transferred'"),
    'the transfer notice needs its own notification type so failures are traceable');
  assert.ok(releaseSrc.includes("recipientType: 'easer'"),
    'the notice must go to the Easer, not only the owner');

  // A notification failure must never affect a transfer that already happened.
  assert.ok(/catch \(notifyErr\)/.test(releaseSrc),
    'a failed payout email must be caught — the money already moved (Rule 7)');

  // Timing is read from Stripe, not hardcoded: the schedule belongs to Stripe
  // and can differ per account.
  assert.ok(releaseSrc.includes('settings?.payouts?.schedule?.delay_days'),
    'payout timing must be read from the Easer\'s own Stripe account');
  assert.ok(payoutSrc.includes('viaStripeConnect'),
    'the payout email must have a Connect variant distinct from the manual one');

  // Number(null) is 0 and 0 is finite — without the null check this renders
  // "about 0 business days", the same trap that once made a null coordinate
  // read as a 3,000km distance.
  // Number(null) is 0 and 0 is finite, so without an explicit absence check the
  // copy renders "about 0 business days" — the same trap that once made a null
  // coordinate read as a 3,000km distance. The guard now lives in
  // expectedPayoutArrival, which returns null rather than a bogus day.
  assert.ok(payoutSrc.includes('if (delayDays == null || !Number.isFinite(days) || days <= 0) return null;'),
    'an unknown or zero schedule must produce no date at all, never "0 business days"');
  console.log('PASS a Stripe Connect payout tells the Easer, with timing read from Stripe');

  // The single-Easer notice reads the row PENDING_PAYOUT_SELECT loaded. Without
  // `service` there every automatic payout email said "Service: your job"; and
  // the UTC slice of completed_at put an evening Texas job on the next day. The
  // manual and crew callers both pass the appointment date.
  const src = releaseSrc.replace(/\r\n/g, '\n');
  const releaseSelect = /const PENDING_PAYOUT_SELECT = '([^']+)'/.exec(src)[1].split(',').map(c => c.trim());
  for (const col of ['service', 'date', 'return_visit_date', 'return_visit_completed_at']) {
    assert.ok(releaseSelect.includes(col), `the payout cron must load ${col} for the Easer's notice`);
  }
  // Each automatic payout email, read call by call rather than by counting lines.
  const emailCalls = src.split('buildPayoutEmail({').slice(1).map(rest => rest.slice(0, rest.search(/\n\s*\}\),/)));
  assert.equal(emailCalls.length, 2, 'the cron sends two payout emails: crew and single Easer');
  for (const call of emailCalls) {
    assert.match(call, /\bdate: payoutJobDay\(b\),/, 'each payout email takes its day from payoutJobDay, the one rule');
  }
  // A cancellation payout is not pay for the service, so its subject does not
  // name one (the owner-recorded sender in api/booking/payout.js does the same).
  assert.match(src, /subject: `Your payment is on the way — \$\{payoutDisplay\}` \+ \(!cancellationPayout && b\.service \?/,
    'the single-Easer subject names the service only for a completed job');

  const { payoutJobDay } = await import('../api/booking/_appt-date.js');
  assert.equal(payoutJobDay({ date: '2026-12-10', completed_at: '2026-12-11T03:00:00Z' }), '2026-12-10',
    'the appointment date, not the UTC day of a 9pm finish');
  assert.equal(payoutJobDay({ date: '2026-12-10', return_visit_date: '2026-12-17', return_visit_completed_at: '2026-12-17T23:00:00Z' }), '2026-12-17',
    'a job finished on its return visit shows that day, as the Payouts page does');
  assert.equal(payoutJobDay({ date: '2026-12-10', return_visit_date: '2026-12-17' }), '2026-12-10',
    'a return visit that never happened does not move the day');
  assert.equal(payoutJobDay({ completed_at: '2026-12-11T03:00:00Z' }), '2026-12-10',
    'with no appointment date, the completion day in Texas time');
  assert.equal(payoutJobDay({ date: 'next Tuesday' }), '', 'an unreadable date shows no date rather than a wrong one');
  assert.equal(payoutJobDay({}), '');
  console.log('PASS a Stripe Connect payout email names the service and the day the work happened');
}

// ── The Easer is told WHEN, not just that it moved ─────────────────────────
// "Transferred" told a pro their money had moved but not when they could spend
// it, which is the only part they needed. "About 2 business days" is a duration,
// not an answer.
{
  const { expectedPayoutArrival, formatPayoutArrival, buildPayoutEmail } =
    await import('../api/booking/payout.js');
  const { instantPayoutMayBeMentioned } = await import('../api/_instant-payout.js');

  // Business days, so a Friday transfer does not promise Sunday.
  const fri = expectedPayoutArrival(new Date('2026-08-28T12:00:00Z'), 2);
  assert.equal(formatPayoutArrival(fri), 'Tuesday, September 1',
    'a Friday transfer with a 2-day delay must land Tuesday, not Sunday');
  assert.equal(formatPayoutArrival(expectedPayoutArrival(new Date('2026-08-27T12:00:00Z'), 2)), 'Monday, August 31');

  // An unknown schedule must produce NO date rather than a wrong one.
  assert.equal(expectedPayoutArrival(new Date(), null), null, 'an unknown schedule must not invent a date');
  assert.equal(expectedPayoutArrival(new Date(), 0), null, 'a zero delay must not render as "today"');
  assert.equal(expectedPayoutArrival('not-a-date', 2), null, 'an unparseable date must not produce a day');

  // The date is computed from when the customer's payment SETTLES and passed in.
  // The email must NOT invent one: doing so made the cron say Friday and the
  // email say Tuesday about the same payout.
  const settles = new Date('2026-09-02T00:00:00Z');
  const withDate = buildPayoutEmail({
    firstName: 'Trapper', ref: 'X', service: 'Furniture Assembly', date: '',
    payoutDisplay: '$419.30', notes: '', method: 'stripe', viaStripeConnect: true,
    delayDays: 2, arrivalAt: expectedPayoutArrival(settles, 2),
  });
  // The date sits inside <strong>, so compare against stripped text rather
  // than raw HTML — a regex across tags silently matches nothing and passes.
  const plain = h => String(h).replace(/<[^>]*>/g, '');
  assert.ok(/Expected in your bank account by Friday, September 4/.test(plain(withDate)),
    'the date must count from settlement, not from when the cron happened to run');
  assert.ok(!/business days? from now/.test(plain(withDate)),
    '"from now" was the wrong basis and must not return');
  assert.ok(/Your payment is processing/.test(plain(withDate)),
    'the Easer should receive a concise external status instead of Stripe settlement mechanics');
  assert.ok(!/queued with Stripe|customer's payment settles|Stripe charges a small fee|to get it the same day|job job/i.test(plain(withDate)),
    'the email must not expose settlement detail, sell another payout path, or duplicate service wording');
  assert.equal((plain(withDate).match(/\$419\.30/g) || []).length, 1,
    'the payment amount should appear once');
  // Instant payout is mentioned only when the caller has asked the rule and it
  // said yes (Stripe's platform limit was $0 on 2026-12-21; owner, 2026-12-24).
  assert.ok(!/instant payout/i.test(plain(withDate)),
    'by default a Connect email never mentions instant payout');
  const withInstant = buildPayoutEmail({
    firstName: 'Trapper', ref: 'X', service: 'Furniture Assembly', date: '',
    payoutDisplay: '$419.30', notes: '', method: 'stripe', viaStripeConnect: true,
    delayDays: 2, arrivalAt: expectedPayoutArrival(settles, 2), instantPayoutOffered: true,
  });
  assert.ok(/Instant payout may be available/.test(plain(withInstant)),
    'when the rule says yes, Connect emails may point to the optional faster payout without promising eligibility');
  assert.ok(/href="https:\/\/www\.assembleatease\.com\/assembler\/payouts"/.test(withInstant),
    'instant payout discovery must lead to the authenticated Payouts page where eligibility and fees are checked');
  const manualWithFlag = buildPayoutEmail({
    firstName: 'T', ref: 'X', service: 'S', date: '', payoutDisplay: '$1.00', notes: '',
    method: 'ach', viaStripeConnect: false, instantPayoutOffered: true,
  });
  assert.ok(!/instant payout/i.test(plain(manualWithFlag)), 'a manual payout email never mentions instant payout');

  // The rule: switched off, paused, or unreadable all answer no.
  // Pause rows come only from the pause query, resume rows only from the resume query.
  const pauseDb = (pauses, { fail = false, resumes = [] } = {}) => ({
    from() {
      let eventType = null;
      const q = {
        select() { return q; }, in() { return q; }, order() { return q; },
        eq(column, value) { if (column === 'event_type') eventType = value; return q; },
        limit() {
          if (fail) return Promise.resolve({ data: null, error: new Error('read failed') });
          return Promise.resolve({ data: eventType === 'instant_payout_paused' ? pauses : resumes, error: null });
        },
      };
      return q;
    },
  });
  const pauseRow = (scope, kind) => ({
    reason_code: kind, reason_detail: scope, created_at: '2026-12-21T19:00:00.000Z',
    payload: { scope, kind, until: null, lastRefusedAt: '2026-12-21T19:00:00.000Z' },
  });
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([]), { easerId: 'e1', env: { INSTANT_PAYOUTS_ENABLED: 'false' } }), false,
    'INSTANT_PAYOUTS_ENABLED=false: never mentioned');
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([], { fail: true }), { easerId: 'e1', env: {} }), false,
    'an unreadable pause state: not mentioned');
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([]), { easerId: 'e1', env: {} }), true,
    'switched on with nothing paused: may be mentioned');
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([pauseRow('platform', 'platform_limit_not_activated')]), { easerId: 'e1', env: {} }), false,
    "Stripe's $0 platform limit remembered: not mentioned to anyone");
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([pauseRow('easer:e1', 'platform_limit_below_amount')]), { easerId: 'e1', env: {} }), false,
    'a pause for this Easer: not mentioned to them');
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([pauseRow('easer:e2', 'platform_limit_below_amount')]), { easerId: 'e1', env: {} }), true,
    "another Easer's pause does not silence this one");
  assert.equal(await instantPayoutMayBeMentioned(pauseDb([pauseRow('platform', 'platform_limit_not_activated')],
    { resumes: [{ reason_detail: 'platform', created_at: '2026-12-22T19:00:00.000Z', payload: { at: '2026-12-22T19:00:00.000Z' } }] }), { easerId: 'e1', env: {} }), true,
    'after the owner turns it back on, it may be mentioned again');

  // Both automated Connect emails ask the rule for the Easer they are sent to.
  const releaseSrc = (await fs.readFile(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal((releaseSrc.match(/viaStripeConnect: true,/g) || []).length, 2, 'two automated Connect payout emails');
  assert.equal((releaseSrc.match(/instantPayoutOffered: await instantPayoutMayBeMentioned\(sb, \{ easerId: (pro\.easerId|b\.assembler_id) \}\)/g) || []).length, 2,
    'each automated Connect payout email asks instantPayoutMayBeMentioned for its own Easer');

  // Given no settlement date, it must promise nothing.
  const noArrival = buildPayoutEmail({
    firstName: 'T', ref: 'X', service: 'S', date: '',
    payoutDisplay: '$1.00', notes: '', method: 'stripe', viaStripeConnect: true,
    delayDays: 2, arrivalAt: null,
  });
  assert.ok(!/Expect it by/.test(plain(noArrival)), 'with no settlement date the email must not name a day');

  const noDate = buildPayoutEmail({
    firstName: 'T', ref: 'X', service: 'S', date: '',
    payoutDisplay: '$1.00', notes: '', method: 'stripe', viaStripeConnect: true, delayDays: null, arrivalAt: null,
  });
  assert.ok(!/Expect it by/.test(noDate), 'with no schedule the email must not promise a day');
  assert.ok(/based on your payout schedule/.test(noDate), 'it must fall back to non-specific wording instead');

  const release = await fs.readFile(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8');
  assert.ok(release.includes('expected_bank_arrival_at:'), 'the estimate must be stored at transfer time');
  assert.ok(release.includes('fundsAvailableAt'),
    'the estimate must be based on when the charge settles, not on when the cron ran');
  // The lookup moved to api/_easer-pay-in-stripe.js (Held-Pay Floor, 2026-12-19);
  // the cron must still get the settlement date from it.
  const payInStripe = await fs.readFile(new URL('../api/_easer-pay-in-stripe.js', import.meta.url), 'utf8');
  assert.ok(/import \{[^}]*resolveChargeSettlement[^}]*\} from '\.\.\/_easer-pay-in-stripe\.js'/.test(release)
      && release.includes('fundsAvailableAt = settlement.availableAt'),
    'the cron must take available_on from the settlement lookup');
  assert.ok(payInStripe.includes("expand: ['latest_charge.balance_transaction']"),
    'available_on must be read from Stripe rather than assumed');
  assert.ok(!/expectedPayoutArrival\(new Date\(\)/.test(release),
    'counting from now() promised a date three days earlier than the truth');
  // The transfer already happened by the time this writes. A missing column must
  // never cost us the record of a real transfer.
  assert.ok(release.includes('const applyTransferState = patch =>'),
    'the transfer-state write must be retryable without the new column');
  assert.ok(/expected_bank_arrival_at\|PGRST204\|42703/.test(release),
    'a missing migration 086 must degrade, not lose the transfer record');

  const easerUi = await fs.readFile(new URL('../assembler/payouts.html', import.meta.url), 'utf8');
  assert.ok(easerUi.includes('Expect it by'), 'the Easer dashboard must show the date too, not only the email');
  console.log('PASS the Easer is told which day the money should land, or nothing at all');
}

// ── The hold is one number, not two that can drift ─────────────────────────
// The cron released after 48 hours from its own constant, while complete.js
// told the Easer "about 48 hours" from a hardcoded string. Changing one would
// have left the other quietly lying about when someone gets paid — and an Easer
// planning around money is exactly who must not be misinformed.
{
  const { PAYOUT_HOLD_HOURS } = await import('../api/_source-of-truth.js');
  assert.equal(PAYOUT_HOLD_HOURS, 24, 'the hold is 24 hours unless the env overrides it');

  const cron = await fs.readFile(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8');
  const complete = await fs.readFile(new URL('../api/booking/complete.js', import.meta.url), 'utf8');

  assert.ok(/import \{[^}]*PAYOUT_HOLD_HOURS[^}]*\} from '\.\.\/_source-of-truth\.js';/.test(cron),
    'the cron must import the canonical hold, not redeclare it');
  assert.ok(!/const PAYOUT_HOLD_HOURS\s*=/.test(cron),
    'a second declaration is how the two numbers drifted apart');

  assert.ok(complete.includes('${PAYOUT_HOLD_HOURS} hours after completion'),
    'the Easer-facing note must derive from the same constant');
  assert.ok(!/about 48 hours/.test(complete),
    'no surface may hardcode an hour count that the cron owns');
  console.log('PASS the payout hold is a single number every surface reads');
}

// ── The payout column must describe how the Easer is ACTUALLY paid ──────────
// Phil Hawkins is fully onboarded on Connect — account live, payouts enabled
// since Sep 23 — and his $275.80 was already pending an automatic transfer.
// The table still showed a red "Not selected", because it read
// payout_method_preference, which only ever describes a MANUAL payout. Red
// text next to a live transfer reads as a blocker on money that is on its way.
{
  const { readFile } = await import('node:fs/promises');
  const load = n => readFile(new URL('../' + n, import.meta.url), 'utf8');
  const api = await load('api/owner/payouts.js');
  const ui = await load('owner/index.html');

  // Scoped to the SELECT itself. Searching the whole file passes on a name
  // that merely appears further down, which is precisely the bug being
  // guarded: the field is read but never fetched, so it is undefined at
  // runtime and the column silently reports the wrong thing.
  const profileSelect = api.match(/\.select\('(id, email, phone[^']*)'\)/);
  if (!profileSelect) throw new Error('payouts.js must still select the Easer profile');
  for (const column of ['stripe_connect_account_id', 'stripe_connect_payouts_enabled',
                        'stripe_connect_onboarding_complete']) {
    if (!profileSelect[1].includes(column)) {
      throw new Error(`the profile SELECT must fetch ${column} or it reads undefined`);
    }
  }
  if (!/connect_payouts_ready/.test(api)) throw new Error('payouts.js must expose connect readiness to the row');
  // Onboarded is not the same as payable. Both must be required for "ready".
  if (!/connect_payouts_ready\s*=\s*easer\.connect_onboarded[\s\S]{0,120}payouts_enabled === true/.test(api)) {
    throw new Error('ready must require BOTH onboarding complete and payouts enabled');
  }

  if (!/if \(e\.connect_payouts_ready\) preferredMethod = 'Stripe Connect \(automatic\)'/.test(ui)) {
    throw new Error('an Easer paid by Connect must be labelled as such, not "Not selected"');
  }
  if (!/else if \(e\.connect_onboarded\) preferredMethod = 'Stripe Connect - payouts not enabled yet'/.test(ui)) {
    throw new Error('onboarded-but-not-payable is its own state and must be named');
  }
  // The red is reserved for a genuine gap: no Connect and no manual method.
  if (!/e\.connect_payouts_ready \|\| e\.payout_method_preference \? 'var\(--text\)' : 'var\(--red\)'/.test(ui)) {
    throw new Error('red must mean there is really no way to pay this Easer');
  }
  console.log('PASS the payout column names how each Easer is actually paid');
}

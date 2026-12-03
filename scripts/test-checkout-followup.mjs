#!/usr/bin/env node
// An unfinished checkout is followed up, and its link works for Klarna.
// Live, 2026-12-03: a Grand Prairie booking for the next day went to Klarna and
// stopped. Every booking email waits for the payment, so the customer heard
// nothing; the owner found it and sent a payment email by hand, and that link
// opened a card form Stripe refuses on a Klarna payment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  needsCheckoutFollowUp,
  createCheckoutFollowUp,
  FOLLOW_UP_AFTER_MINUTES,
  CONTINUATION_TYPE,
} from '../api/cron/checkout-followup.js';
import { isUnfinishedCheckout } from '../api/booking/_pending-payment-recovery.js';
import { isUnfinishedCheckout as marketDemandRule } from '../api/owner/market-demand.js';
import { continuationKind, continuationSubject, buildContinuationEmail } from '../api/owner/send-payment-continuation.js';
import { paymentAcceptsCard, paymentOffersKlarna } from '../api/booking/payment-recovery.js';

const read = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.parse('2026-12-03T21:20:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();
const checkout = (patch = {}) => ({
  id: 'b1', ref: 'AAE-SAMPLE0001', status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_1',
  customer_email: 'customer@example.com', external_platform: null, is_test_booking: false, date: '2026-12-04',
  created_at: minutesAgo(22), ...patch,
});

// ── 1. One rule for "not finished paying" ────────────────────────────────────
assert.equal(marketDemandRule, isUnfinishedCheckout, 'Market Demand and the follow-up share one rule');
assert.equal(isUnfinishedCheckout('pending', 'pending'), true);
assert.equal(isUnfinishedCheckout('pending', 'failed'), true);
assert.equal(isUnfinishedCheckout('pending', 'card_saved'), false);
assert.equal(isUnfinishedCheckout('confirmed', 'pending'), false);

// ── 2. When the follow-up goes, and when it never does ───────────────────────
assert.equal(needsCheckoutFollowUp(checkout(), { now: NOW }), true, 'unfinished for 22 minutes: email');
assert.equal(needsCheckoutFollowUp(checkout({ created_at: minutesAgo(FOLLOW_UP_AFTER_MINUTES - 5) }), { now: NOW }), false, 'still inside the checkout window');
assert.equal(needsCheckoutFollowUp(checkout(), { now: NOW, alreadySent: true }), false, 'once per booking, owner or automatic');
assert.equal(needsCheckoutFollowUp(checkout({ is_test_booking: true }), { now: NOW }), false, 'never a test booking');
assert.equal(needsCheckoutFollowUp(checkout({ external_platform: 'thumbtack' }), { now: NOW }), false, 'Thumbtack stays in Thumbtack');
assert.equal(needsCheckoutFollowUp(checkout({ payment_status: 'authorized' }), { now: NOW }), false, 'paid');
assert.equal(needsCheckoutFollowUp(checkout({ status: 'cancelled' }), { now: NOW }), false);
assert.equal(needsCheckoutFollowUp(checkout({ customer_email: '' }), { now: NOW }), false);
assert.equal(needsCheckoutFollowUp(checkout({ date: '2026-12-02' }), { now: NOW }), false, 'the appointment has passed');
assert.equal(needsCheckoutFollowUp(checkout({ created_at: minutesAgo(49 * 60) }), { now: NOW }), false, 'too old: the stranded alert has it');
assert.equal(needsCheckoutFollowUp(checkout({ payment_status: 'failed' }), { now: NOW }), true, 'a declined checkout is followed up too');

// ── 3. The cron: due bookings get the owner's own sender, once ───────────────
{
  const rows = [checkout({ id: 'b1', ref: 'AAE-DUE' }), checkout({ id: 'b2', ref: 'AAE-SENT' }), checkout({ id: 'b3', ref: 'AAE-TEST', is_test_booking: true })];
  const prior = [{ booking_id: 'b2' }];
  const db = { from(table) {
    const q = {
      select() { return q; }, eq() { return q; }, in() { return q; }, lte() { return q; }, gte() { return q; }, order() { return q; }, limit() { return q; },
      then(resolve) { return Promise.resolve({ data: table === 'bookings' ? rows : prior, error: null }).then(resolve); },
    };
    return q;
  } };
  const calls = [];
  const logs = [];
  process.env.CRON_SECRET = 'test-secret';
  const handler = createCheckoutFollowUp({
    getSb: () => db,
    send: async (args) => { calls.push(args); return { status: 200, body: { emailDelivered: true } }; },
    log: async (name, entry) => { logs.push([name, entry]); },
    now: () => NOW,
  });
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer test-secret' } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(calls.map(c => [c.bookingId, c.actor]), [['b1', 'system']], 'only the due booking, sent as the system');
  assert.equal(calls[0].sb, db);
  assert.equal(res.body.sent, 1);
  assert.equal(logs[0][0], 'checkout-followup');
  const denied = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: {} }, denied);
  assert.equal(denied.code, 401);
}
const cronSource = read('api/cron/checkout-followup.js');
assert.match(cronSource, /notification_type', CONTINUATION_TYPE/);
assert.equal(CONTINUATION_TYPE, 'payment_continuation');
assert.match(cronSource, /if \(priorError\) throw priorError/, 'an unreadable history sends nothing');
assert.ok(JSON.parse(read('vercel.json')).crons.some(c => c.path === '/api/cron/checkout-followup' && c.schedule === '*/10 * * * *'), 'scheduled every 10 minutes');

// ── 4. One sender for the button and the follow-up ───────────────────────────
const ownerSend = read('api/owner/send-payment-continuation.js');
assert.match(ownerSend, /export async function sendPaymentContinuation\(\{ sb, bookingId, actor = 'owner' \}\)/);
assert.match(ownerSend, /const result = await sendPaymentContinuation\(\{ sb: getSupabase\(\), bookingId, actor: 'owner' \}\);/);
assert.match(cronSource, /import \{ sendPaymentContinuation \} from '\.\.\/owner\/send-payment-continuation\.js'/);
assert.ok(!/res\.status/.test(ownerSend.slice(ownerSend.indexOf('export async function sendPaymentContinuation'))), 'the shared sender answers with data, not HTTP');

// ── 4b. A busy email service never turns the link into a dead one ──────────
assert.match(ownerSend, /const emailQueued = !emailDelivered && emailResult\?\.retryScheduled === true;/);
assert.match(ownerSend, /if \(!emailDelivered && !emailQueued\) \{\s*const \{ data: rollbackRows/, 'a queued email keeps its token');
assert.match(ownerSend, /paymentRecoveryTokenHash: nextGuestTokenHash/, 'the queued email records which link it carries');
assert.match(cronSource, /results\.filter\(r => !r\.emailDelivered && !r\.emailQueued\)/, 'queued is not failed');
{
  const { notificationRetryEligibility } = await import('../api/_notification-retry-eligibility.js');
  const owed = { id: 'b1', status: 'pending', payment_status: 'pending', stripe_payment_intent_id: 'pi_1', payment_recovery_token_hash: 'h1', is_test_booking: false };
  const row = { notification_type: 'payment_continuation', booking_id: 'b1' };
  const payload = { meta: { bookingId: 'b1', paymentRecoveryTokenHash: 'h1' } };
  assert.deepEqual(await notificationRetryEligibility(null, row, payload, owed), { ok: true }, 'still owed, same link: resend');
  for (const [label, booking, meta] of [
    ['paid since', { ...owed, status: 'confirmed', payment_status: 'authorized' }, payload.meta],
    ['a newer link was sent', { ...owed, payment_recovery_token_hash: 'h2' }, payload.meta],
    ['queued before this rule existed', owed, { bookingId: 'b1' }],
    ['test booking', { ...owed, is_test_booking: true }, payload.meta],
  ]) {
    const verdict = await notificationRetryEligibility(null, row, { meta }, booking);
    assert.equal(verdict.ok, false, label);
    assert.equal(verdict.reason, 'payment_link_no_longer_current', label);
  }
}
assert.match(read('owner/index.html'), /recoveryData\.emailQueued === true[\s\S]{0,160}will resend automatically with the same link/, 'the owner is told it will resend');

// ── 5. The email says what happened ──────────────────────────────────────────
const booking = { ref: 'AAE-SAMPLE0001', service: 'Office Assembly', date: '2026-12-04', time: '12:00 PM – 2:00 PM', status: 'pending' };
const args = { booking, continuationUrl: 'https://example.test/x', total: '$112.58', firstName: 'Sam' };
assert.equal(continuationKind(booking, false), 'unfinished');
assert.equal(continuationSubject(booking, false), 'Finish your booking - AAE-SAMPLE0001');
const unfinished = buildContinuationEmail({ ...args, declined: false });
assert.match(unfinished, /Finish your booking AAE-SAMPLE0001/);
assert.match(unfinished, /your Office Assembly on Fri, Dec 4, 12:00 PM – 2:00 PM is not confirmed yet/);
assert.match(unfinished, />Finish booking</);
assert.doesNotMatch(unfinished, /did not go through|card/i, 'an unfinished checkout is never called a decline');
const declined = buildContinuationEmail({ ...args, declined: true });
assert.match(declined, /your payment did not go through/);
assert.doesNotMatch(declined, /your card/i, 'Klarna declines too; the email says payment');
const active = buildContinuationEmail({ ...args, booking: { ...booking, status: 'in_progress' }, declined: false });
assert.match(active, /the payment for this booking is not complete/);
assert.doesNotMatch(active, /Dec 4|lock it in/, 'only an unfinished checkout names the appointment');
assert.doesNotMatch(unfinished + declined + active, /<!doctype|<html/i, 'a fragment inside the branded email');
assert.match(ownerSend, /const declined = booking\.payment_status === 'failed' \|\| Boolean\(intent\?\.last_payment_error\)/);

// ── 6. The link works for Klarna: finish with Klarna, or switch to a card ────
assert.equal(paymentAcceptsCard({ payment_method_types: ['card'] }), true);
assert.equal(paymentAcceptsCard({ payment_method_types: ['klarna'] }), false);
assert.equal(paymentOffersKlarna({ payment_method_types: ['klarna'] }), true);
const recovery = read('api/booking/payment-recovery.js');
assert.match(recovery, /if \(!paymentAcceptsCard\(intent\)\) \{/);
assert.match(recovery, /method: 'klarna'/);
assert.match(recovery, /createReplacementIntent\(\{ sb, booking, deadIntent: intent, cancelOpenIntent: true \}\)/);
const replace = recovery.slice(recovery.indexOf('async function createReplacementIntent('));
assert.ok(replace.indexOf("financial_operation_type: 'payment_recovery_replacement'") < replace.indexOf('stripe.paymentIntents.cancel(deadIntent.id)'),
  'the booking is locked before the open payment is cancelled, so the webhook leaves it alone');
assert.match(replace, /if \(live\.status === 'requires_capture'\) \{\s*await releaseReplacementLock[\s\S]{0,80}alreadyAuthorized: true/, 'a payment finished a moment ago is kept');
assert.match(recovery, /Continue with Klarna/);
assert.match(recovery, /Pay by card instead/);
assert.match(recovery, /confirmKlarnaPayment\(startData\.clientSecret/);
assert.match(recovery, /query\.has\('payment_intent'\)/, 'a return from Klarna is recognised by what Stripe appends, not one parameter');
assert.match(recovery, /else if\(returned&&returned!=='failed'\)\{[\s\S]{0,120}finishConfirmation\(\)\.catch\(function\(\)\{start\(\);\}\)/, 'coming back from Klarna confirms the booking, or shows the options again');
assert.match(recovery, /payment_method_type: BOOKING_PAYMENT_METHOD\.CARD/, 'a switch to card records a card booking');
assert.match(recovery, /klarnaDeclined: intent\.last_payment_error\?\.code === 'payment_method_provider_decline'/, 'a decline is named only when Stripe recorded one');
assert.match(recovery, /msg\.textContent=startData\.klarnaDeclined\?'Klarna did not approve this payment/, 'the page states the server verdict, not a guess from the URL');
assert.match(recovery, /paymentMethodType: BOOKING_PAYMENT_METHOD\.CARD/, 'and a card intent, so confirmation and the webhook accept it');

console.log('PASS checkout follow-up: an unfinished checkout gets one secure link after 15 minutes from the owner\'s own sender, the email says what happened, and the link offers Klarna or a card.');

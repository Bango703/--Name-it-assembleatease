#!/usr/bin/env node
// An unpaid booking, from checkout to close, says one true thing everywhere.
//
// AAE-SWYEKDE7TW, 2026-12-04: a Klarna checkout the customer never finished.
// The owner's Cancel dialog warned that 15% "may be charged" and offered to
// waive it (the server would charge nothing); it also offered a Decline the
// server always refuses and a "Resend Details" that would tell the customer
// someone was coming; the Today badge counted it as a job; nothing would have
// closed it until a week after it was made, and its payment link could still
// confirm it for a time already gone. Every rule below is one of those.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  appointmentHasStarted,
  isStandardRecoveryBooking,
  canRecoverPaymentNow,
  paymentClosedReason,
  classifyPendingExpiry,
} from '../api/booking/_pending-payment-recovery.js';
import { ownerCancellationPreview, ownerCancellationSummary, OWNER_FEE_REASON_WORDS } from '../api/booking/_owner-cancel-preview.js';
import { CANCELLATION_REASONS } from '../api/booking/_cancellation-fee-summary.js';
import { closingEmailDecision, customerWasToldAboutBooking } from '../api/booking/_customer-told.js';
import { bookingHasPaymentActivity } from '../api/booking/_cancellation-stripe-truth.js';
import { expiredBookingEmail, expiryDeclineReason, releaseLateAuthorization } from '../api/booking/_pending-expiry.js';
import { checkoutClosesNow, createCheckoutFollowUp, needsCheckoutFollowUp } from '../api/cron/checkout-followup.js';
import { closedPaymentPage, CLOSED_PAYMENT_PAGES } from '../api/booking/payment-recovery.js';
import { bookingLossCause } from '../api/booking/_loss-cause.js';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// Thursday 2026-12-04, 12:00 PM Central is 18:00 UTC.
const BEFORE = Date.parse('2026-12-04T16:30:00Z'); // 10:30 AM CT
const AFTER = Date.parse('2026-12-04T18:05:00Z');  // 12:05 PM CT
const unpaid = (patch = {}) => ({
  id: 'b-unpaid', ref: 'AAE-SAMPLEUNPD', status: 'pending', payment_status: 'pending', payment_method_type: 'klarna',
  stripe_payment_intent_id: 'pi_unpaid', total_price: 11258, tax_amount: 858, service_call_fee: 500,
  reschedule_count: 0, date: '2026-12-04', time: '12:00 PM – 2:00 PM', created_at: '2026-12-03T20:57:00Z',
  customer_name: 'Sam Rivera', customer_email: 'customer@example.com', service: 'Office Assembly', ...patch,
});

// ── 1. A first payment closes when the appointment starts ────────────────────
assert.equal(appointmentHasStarted(unpaid(), BEFORE), false);
assert.equal(appointmentHasStarted(unpaid(), AFTER), true);
assert.equal(appointmentHasStarted(unpaid({ date: null }), AFTER), false, 'no date never closes anything');
assert.equal(isStandardRecoveryBooking(unpaid(), { nowMs: BEFORE }), true, 'before the window: still payable');
assert.equal(isStandardRecoveryBooking(unpaid(), { nowMs: AFTER }), false, 'after it starts: never payable');
assert.equal(canRecoverPaymentNow(unpaid(), { nowMs: AFTER }), false);
const heldConfirmed = unpaid({ status: 'confirmed', dispatch_status: 'payment_hold', payment_status: 'failed' });
assert.equal(canRecoverPaymentNow(heldConfirmed, { nowMs: AFTER }), false, 'a confirmed booking whose hold never completed closes too');
const working = unpaid({ status: 'in_progress' });
assert.equal(canRecoverPaymentNow(working, { nowMs: AFTER }), true, 'a job under way can always be paid');
assert.equal(paymentClosedReason(unpaid(), { nowMs: AFTER }), 'appointment_passed');
assert.equal(paymentClosedReason(heldConfirmed, { nowMs: AFTER }), 'appointment_passed_confirmed');
assert.equal(paymentClosedReason(unpaid({ status: 'cancelled', payment_status: 'authorization_released' }), { nowMs: BEFORE }), 'booking_closed');
assert.equal(paymentClosedReason(unpaid(), { nowMs: BEFORE }), null);
assert.equal(paymentClosedReason(working, { nowMs: AFTER }), null);

// ── 2. The secure page says what is true, never "busy, unaffected" ────────────
const recovery = read('api/booking/payment-recovery.js');
assert.match(recovery, /const BOOKING_SELECT = 'id, ref, source, service, date, time, amount_charged,/, 'the page reads the appointment it judges');
assert.ok(recovery.indexOf('const closedReason = paymentClosedReason(booking);') < recovery.indexOf('if (!canRecoverPaymentNow(booking) && !activeJobAlreadyAuthorized)'),
  'a closed booking is answered before the generic refusal');
assert.match(recovery, /if \(!state\.ok && state\.closedReason\) \{[\s\S]{0,160}res\.status\(410\)\.send/);
const closedPage = closedPaymentPage('booking_closed', { status: 'cancelled', payment_status: 'authorization_released' });
assert.equal(closedPage.title, 'This booking is closed.');
assert.match(closedPage.body, /^Nothing was charged\. <a href="https:\/\/www\.assembleatease\.com\/book">Book a new time<\/a>$/);
assert.doesNotMatch(closedPaymentPage('booking_closed', { payment_status: 'cancellation_fee_captured', amount_charged: 1500 }).body, /Nothing was charged/,
  'never claims nothing was charged when a fee was');
assert.match(closedPaymentPage('appointment_passed', unpaid()).title, /This appointment time has passed/);
assert.match(closedPaymentPage('appointment_passed_confirmed', heldConfirmed).body, /Contact us to choose a new time/);
for (const page of Object.values(CLOSED_PAYMENT_PAGES)) assert.doesNotMatch(page.title + page.error, /busy|unaffected/i);

// ── 3. The unfinished checkout closes itself at the appointment ───────────────
assert.deepEqual(classifyPendingExpiry(unpaid(), { nowMs: AFTER, staleBeforeMs: AFTER - 7 * 86400000 }),
  { eligible: true, kind: 'standard_payment', paymentStatus: 'pending', trigger: 'appointment_passed' });
assert.equal(classifyPendingExpiry(unpaid(), { nowMs: BEFORE, staleBeforeMs: BEFORE - 7 * 86400000 }).eligible, false);
assert.ok(checkoutClosesNow(unpaid(), { now: AFTER }));
assert.equal(checkoutClosesNow(unpaid(), { now: BEFORE }), false);
assert.equal(checkoutClosesNow(unpaid({ payment_status: 'quote_pending_approval' }), { now: AFTER }), false, 'quotes keep their own expiry');
assert.equal(expiryDeclineReason({ kind: 'standard_payment', trigger: 'appointment_passed' }), 'The appointment time passed before payment was finished');
{
  const rows = [unpaid({ id: 'due', ref: 'AAE-DUE' }), unpaid({ id: 'later', ref: 'AAE-LATER', date: '2026-12-05' })];
  const db = { from(table) {
    const q = {
      select() { return q; }, eq() { return q; }, in() { return q; }, lte() { return q; }, gte() { return q; }, order() { return q; }, limit() { return q; },
      then(resolve) { return Promise.resolve({ data: table === 'bookings' ? rows : [], error: null }).then(resolve); },
    };
    return q;
  } };
  const expired = [];
  process.env.CRON_SECRET = 'test-secret';
  const handler = createCheckoutFollowUp({
    getSb: () => db,
    send: async () => ({ status: 200, body: { emailDelivered: true } }),
    expire: async (sb, booking, expiry) => { expired.push([booking.ref, expiry.trigger]); return { expired: true }; },
    log: async () => {},
    now: () => AFTER,
  });
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer test-secret' } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(expired, [['AAE-DUE', 'appointment_passed']], 'only the checkout whose appointment started is closed');
  assert.deepEqual(res.body.closed, ['AAE-DUE']);
}
// No "finish your booking" minutes before "your booking is closed".
assert.equal(needsCheckoutFollowUp(unpaid({ created_at: new Date(AFTER - 30 * 60000).toISOString() }), { now: AFTER }), false,
  'a checkout whose appointment started is closed, not followed up');
assert.equal(needsCheckoutFollowUp(unpaid({ created_at: new Date(BEFORE - 30 * 60000).toISOString() }), { now: BEFORE }), true);
assert.match(read('api/cron/checkout-followup.js'), /is_test_booking, date, time, created_at'\)/, 'the follow-up reads the time it judges');
assert.match(read('api/owner/send-payment-continuation.js'), /The appointment time has passed, so this booking can no longer be paid\. Move the appointment first, or cancel it\./,
  'the owner is told why the link cannot be sent');
const staleJob = read('api/cron/stale-booking.js');
assert.match(staleJob, /expirePendingBooking\(sb, b, \{ expiry, stripe, actorName: 'stale-booking' \}\)/, 'one expiry engine for both jobs');
assert.match(staleJob, /\.in\('payment_status', \['pending', 'failed'\]\)\s*\.lte\('date', chicagoTodayIso\(\)\)/, 'the daily job is the backstop');
assert.doesNotMatch(staleJob, /#1d9e75|prepareExternalPaymentForExpiry\(/, 'no second copy of the engine or its off-brand email');

// ── 4. The customer hears about a close only if we ever wrote to them ────────
const fakeLog = (rows, error = null) => ({ from() {
  const q = { select() { return q; }, eq() { return q; }, in() { return q; }, limit() { return Promise.resolve({ data: rows, error }); } };
  return q;
} });
assert.deepEqual(await customerWasToldAboutBooking(fakeLog([{ id: 'n1' }]), 'b'), { known: true, told: true });
assert.deepEqual(await customerWasToldAboutBooking(fakeLog([], { message: 'down' }), 'b'), { known: false, told: null });
assert.deepEqual(await closingEmailDecision(fakeLog([{ id: 'n1' }]), unpaid()), { send: true, reason: 'customer_was_told' },
  'AAE-SWYEKDE7TW: she had our payment link, so she is told it closed');
assert.deepEqual(await closingEmailDecision(fakeLog([]), unpaid()), { send: false, reason: 'customer_never_told' });
assert.deepEqual(await closingEmailDecision(fakeLog([], { message: 'down' }), unpaid()), { send: false, reason: 'history_unknown' });
assert.deepEqual(await closingEmailDecision(null, unpaid({ status: 'confirmed', confirmed_at: '2026-12-01T00:00:00Z', payment_status: 'authorized' })),
  { send: true, reason: 'customer_knows' });
assert.equal((await closingEmailDecision(fakeLog([]), unpaid(), { moneyMoved: true })).send, true, 'money always overrides silence');
const cancel = read('api/booking/cancel.js');
assert.doesNotMatch(cancel, /customerWasNeverNotified/, 'one rule, not the old status guess');
assert.match(cancel, /const emailDecision = await closingEmailDecision\(sb, booking, \{ moneyMoved: refundAmount > 0 \|\| feeCaptured > 0 \}\);/);
const pendingExpiry = read('api/booking/_pending-expiry.js');
assert.match(pendingExpiry, /const emailDecision = await closingEmailDecision\(sb, b\);/);
const closeEmail = expiredBookingEmail(unpaid(), { kind: 'standard_payment', trigger: 'appointment_passed' });
assert.equal(closeEmail.subject, 'Booking closed — AAE-SAMPLEUNPD');
assert.match(closeEmail.html, /Payment for your <strong>Office Assembly<\/strong> on <strong>[^<]+<\/strong> was not finished before the appointment time, so this booking is closed\. Nothing was charged\./);
assert.match(closeEmail.html, /book\?service=Office%20Assembly[^>]*>Book a new time</);
assert.match(closeEmail.html, /#00BFFF/);
assert.doesNotMatch(closeEmail.html, /#1d9e75|get back to you|Klarna|PaymentIntent|payment_status/i);

// ── 5. The owner's Cancel dialog renders the server's verdict ─────────────────
for (const reason of CANCELLATION_REASONS) assert.ok(OWNER_FEE_REASON_WORDS[reason], `owner words for ${reason}`);
const NOW = BEFORE;
{
  const p = ownerCancellationPreview(unpaid(), { nowMs: NOW, emailDecision: { send: true, reason: 'customer_was_told' } });
  assert.equal(p.stage, 'payment_unfinished');
  assert.equal(p.chargeable, false);
  assert.equal(p.waivable, false, 'nothing to waive on a booking nobody paid for');
  assert.equal(p.feeCents, 0);
  assert.match(p.lines[0], /never finished paying\. Nothing is charged/);
  assert.match(p.lines.at(-1), /customer is emailed/);
}
const accepted = (patch) => unpaid({ status: 'confirmed', payment_status: 'authorized', confirmed_at: '2026-12-03T21:00:00Z',
  assembler_id: 'e1', assembler_accepted_at: '2026-12-03T22:00:00Z', ...patch });
{
  const p = ownerCancellationPreview(accepted(), { nowMs: NOW });
  assert.equal(p.chargeable, true);
  assert.equal(p.waivable, true);
  assert.equal(p.feePct, 15);
  assert.match(p.lines[0], /A 15% fee of \$\d+\.\d\d \(service subtotal, no tax\) is charged from the card hold: within 2 hours/);
}
{
  // The dialog used to hide this fee: rescheduled, more than a day out.
  const p = ownerCancellationPreview(accepted({ date: '2026-12-10', reschedule_count: 1 }), { nowMs: NOW });
  assert.equal(p.chargeable, true, 'a rescheduled booking owes the late fee');
  assert.equal(p.waivable, true, 'so the owner can waive it');
  assert.match(p.lines[0], /this booking was rescheduled/);
}
{
  const p = ownerCancellationPreview(accepted({ assembler_accepted_at: null }), { nowMs: NOW });
  assert.equal(p.chargeable, false);
  assert.match(p.lines[0], /^No fee: no Easer has accepted this job\. The card hold is released in full\.$/);
}
assert.equal(ownerCancellationSummary({ releasedWithoutCharge: true, paymentUnfinished: true, customerEmailed: true }),
  'Booking cancelled. Nothing was charged; the open payment request is closed. The customer was emailed.');
assert.match(cancel, /async function previewHandler\(req, res\)/);
assert.match(cancel, /if \(req\.method === 'GET'\) \{\s*if \(!verifyOwner\(req\)\) return res\.status\(401\)/, 'the preview is owner-only');
assert.match(cancel, /ownerSummary, customerEmailed \}\);/);
assert.match(cancel, /paymentUnfinished \} \}\);/, 'the timeline records an unpaid close for the loss cause');

const owner = read('owner/index.html');
const cancelBranch = owner.slice(owner.indexOf("} else if (action === 'cancel') {"), owner.indexOf("} else if (action === 'cancel-override') {"));
assert.match(cancelBranch, /apiGet\('\/cancel\?bookingId=' \+ encodeURIComponent\(id\)\)/);
assert.match(cancelBranch, /preview\.waivable \? '' : 'none'/);
assert.doesNotMatch(cancelBranch, /may be charged. Add a reason|hoursAway|withinWindow|setHours/, 'no browser copy of the fee policy');
assert.match(cancelBranch, /\$cancelConfirm\.disabled = true;/);
assert.match(cancelBranch, /could not be loaded: '/, 'a disabled Confirm always says why');
assert.match(owner, /var successMessage = data\.ownerSummary \|\| msg \|\| 'Booking updated';/, 'the toast states what happened');

// ── 6. One closing button: the one the server accepts ────────────────────────
assert.equal(bookingHasPaymentActivity(unpaid()), true, 'a Stripe payment request counts');
assert.equal(bookingHasPaymentActivity({ status: 'pending', payment_status: 'not_required' }), false);
assert.match(read('api/booking/decline.js'), /const hasFinancialEvidence = bookingHasPaymentActivity\(booking\);/);
const list = read('api/booking/list.js');
assert.match(list, /booking\._decline_allowed = !bookingHasPaymentActivity\(booking\);/);
assert.match(list, /const stage = describeBookingStage\(booking\);\s*booking\._stage = stage\.key;/);
const actions = owner.slice(owner.indexOf('function renderActions(b)'), owner.indexOf('function pushTestBookingToggle('));
assert.doesNotMatch(actions, /if \(b\.stripe_payment_intent_id\) \{\s*btns\.push\('<button class="btn btn-amber" data-action="cancel"/, 'no browser copy of the decline rule');
assert.equal((actions.match(/b\._decline_allowed === true/g) || []).length, 2, 'both pending branches ask the server');
assert.doesNotMatch(actions, /data-action="decline"[^\n]*\n\s*btns\.push\('<button class="btn btn-amber" data-action="cancel" data-id="' \+ b\.id \+ '">Cancel<\/button>'\);/,
  'never Decline and Cancel side by side');

// ── 7. No "here are your booking details" for a booking nobody paid for ───────
const resend = read('api/owner/resend-booking-details.js');
assert.ok(resend.indexOf('bookingStage(booking) === BOOKING_STAGE.PAYMENT_UNFINISHED') < resend.indexOf('acquireNotificationLease(sb, leaseKey)'),
  'refused before anything is sent');
assert.match(resend, /\.\.\.BOOKING_STAGE_FIELDS\]\.join\(', '\)/, 'the stage is read from the columns it needs');
assert.match(actions, /b\.customer_email && b\._stage !== 'payment_unfinished'\) \{\s*btns\.push\('<button class="btn" data-action="resend-booking-details"/);

// ── 8. The board names it for what it is ─────────────────────────────────────
assert.match(owner, /label = b\._stage === 'payment_unfinished' \? \(b\._stage_label \|\| 'Payment not finished'\) : 'Pending';/);
assert.match(owner, /authorization_released: \['py-not-required', 'Closed, Not Charged'\]/, 'no raw status code on 13 live bookings');
assert.match(owner, /var notAJobStages = \['payment_unfinished', 'quote_open'\];/, 'Today does not count an unpaid checkout as a job');

// ── 9. Why it was lost: payment, not supply ──────────────────────────────────
{
  const expiredLoss = bookingLossCause({ status: 'declined', recordedReason: 'The appointment time passed before payment was finished',
    events: [{ event_type: 'pending_payment_expired', actor_type: 'system', created_at: '2026-12-04T18:05:00Z' }] });
  assert.equal(expiredLoss.cause, 'payment_unfinished');
  assert.equal(expiredLoss.label, 'Payment not finished', 'not "Declined by you"');
  const cancelledLoss = bookingLossCause({ status: 'cancelled',
    events: [{ event_type: 'cancelled', actor_type: 'owner', metadata: { paymentUnfinished: true }, created_at: '2026-12-04T17:00:00Z' }] });
  assert.equal(cancelledLoss.cause, 'payment_unfinished', 'not "No Easer available"');
}

// ── 10. A payment finished after the start is released, never confirmed ───────
{
  const audits = [];
  const fakeSb = (row) => ({ from(table) {
    if (table === 'financial_event_audit') return { insert: async (r) => { audits.push(r); return { error: null }; } };
    const q = { select() { return q; }, eq() { return q; }, maybeSingle: async () => ({ data: row, error: null }) };
    return q;
  } });
  const closed = [];
  const stripeOk = { paymentIntents: { cancel: async (id, _p, opts) => ({ id, status: 'canceled', opts }) } };
  const late = await releaseLateAuthorization(fakeSb(unpaid()), {
    stripe: stripeOk, bookingId: 'b-unpaid', paymentIntentId: 'pi_unpaid', nowMs: AFTER,
    expire: async (sb, booking, { expiry, actorName }) => { closed.push([booking.ref, expiry.trigger, actorName]); return { expired: true }; },
  });
  assert.deepEqual(late, { ok: true, released: true, reason: null });
  assert.deepEqual(closed, [['AAE-SAMPLEUNPD', 'appointment_passed', 'stripe_webhook']], 'released first, then closed by the expiry engine');
  assert.equal(audits[0].event_type, 'capture_release');
  assert.equal(audits[0].idempotency_key, 'late-authorization-release-b-unpaid-pi_unpaid');

  const stillHeld = await releaseLateAuthorization(fakeSb(unpaid()), {
    stripe: { paymentIntents: { cancel: async () => { throw new Error('Stripe down'); }, retrieve: async () => ({ status: 'requires_capture' }) } },
    bookingId: 'b-unpaid', paymentIntentId: 'pi_unpaid', nowMs: AFTER,
    expire: async () => { throw new Error('must not close while the hold is still live'); },
  });
  assert.equal(stillHeld.ok, false);
  assert.equal(stillHeld.released, false);
  assert.match(stillHeld.reason, /stripe_release_not_confirmed: requires_capture/);
}
{
  const webhook = read('api/assembler/stripe-webhook.js');
  const handler = webhook.slice(webhook.indexOf("case 'payment_intent.amount_capturable_updated': {"), webhook.indexOf("case 'payment_intent.payment_failed': {"));
  const lateAt = handler.indexOf("if (existing.status === 'pending' && existing.external_platform !== 'thumbtack' && appointmentHasStarted(existing)) {");
  assert.ok(lateAt > handler.indexOf('const paymentValidation = validateBookingPaymentIntent(existing, liveAuthorization);'), 'only a verified Stripe authorization is acted on');
  assert.ok(lateAt < handler.indexOf("status: 'confirmed',"), 'released before anything is confirmed');
  assert.ok(lateAt < handler.indexOf('await dispatchBooking(bookingId);', lateAt), 'and before any dispatch');
  assert.match(handler, /releaseLateAuthorization\(sb, \{ stripe, bookingId, paymentIntentId: pi\.id, eventSource: 'stripe_webhook' \}\)/);
  assert.match(handler, /webhookError = late\.ok \? null : `Authorization arrived after the appointment started and was not fully closed: \$\{late\.reason\}`;/, 'a failure is recorded, never silent');
}

// ── 11. The owner sees the link already sent before sending another ───────────
{
  const listSrc = read('api/booking/list.js');
  assert.match(listSrc, /\.eq\('notification_type', 'payment_continuation'\)/);
  assert.match(listSrc, /if \(linkError\) \{ booking\._payment_link_last = \{ unknown: true \}; return; \}/, 'an unreadable log is said, not hidden');
  const ownerPage = read('owner/index.html');
  const actionsSrc = ownerPage.slice(ownerPage.indexOf('function renderActions(b)'), ownerPage.indexOf('function pushTestBookingToggle('));
  assert.match(actionsSrc, /function paymentLinkButton\(btnClass\)/, 'inside renderActions, so its harness keeps working');
  assert.equal((actionsSrc.match(/Email Secure Payment Link<\/button>/g) || []).length, 0, 'every payment-link button goes through the one helper');
  assert.match(actionsSrc, />Payment link last sent ' \+ esc\(when\) \+ ': ' \+ esc\(outcome\) \+ '\.<\/div>'/);
  assert.match(actionsSrc, /sentBefore \? 'Resend Secure Payment Link' : 'Email Secure Payment Link'/);
}

console.log('PASS unpaid booking lifecycle: the Cancel dialog shows the server\'s fee verdict, one closing button, no booking details for an unpaid checkout, it closes when its appointment starts, its link says so, the customer is told only if we wrote to them, and the loss reads "Payment not finished".');

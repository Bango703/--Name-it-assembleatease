#!/usr/bin/env node
// Klarna's date window (owner report, 2026-12-17): /book refused Klarna for a
// job three days out and told the customer "Klarna is currently available for
// appointments within six days." The server tied Klarna to the 2-day CARD rule
// while the page claimed six. One number now decides it:
// KLARNA_IMMEDIATE_AUTHORIZATION_DAYS in api/booking/_booking-window.js, sent
// to the browser only as /api/booking-config klarna.windowDays. Cards keep the
// 2-day rule; needsScheduledAuthorization stays the card rule.
//
// Every date below is judged at real Chicago-midnight and DST instants, and
// checked against an independent Intl oracle rather than the code under test.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  BOOKING_PAYMENT_METHOD,
  getKlarnaEligibility,
  klarnaUnavailableMessage,
  normalizeBookingPaymentMethod,
} from '../api/booking/_payment-method.js';
import {
  IMMEDIATE_AUTHORIZATION_DAYS,
  KLARNA_IMMEDIATE_AUTHORIZATION_DAYS,
  addIsoDays,
  bookingWindow,
  klarnaDateEligible,
  klarnaWindowLastDate,
  needsScheduledAuthorization,
} from '../api/booking/_booking-window.js';
import {
  CAPTURE_DEADLINE_FIELDS,
  EXPECTED_COMPLETION_BUFFER_HOURS,
  authorizationStamp,
  authorizedAtFromIntent,
  captureDeadlineMs,
  evaluateAuthorizationWindow,
  klarnaCaptureDeadlineMs,
} from '../api/booking/_authorization-window.js';
import { appointmentTimestampMs, chicagoTodayIso, formatCalendarDayLong } from '../api/booking/_appt-date.js';
import { klarnaCoveredLastDate, reschedulePaymentConflict, rescheduleDateBounds, TIME_SLOTS } from '../api/booking/reschedule.js';
import { customerCancellationResult } from '../api/booking/_cancellation-fee-summary.js';
import { findCustomerLanguageViolations, findJustifyingCopy } from '../api/_customer-language.js';
import { changeOrderEligibility } from '../api/booking/_change-orders.js';
import { processBookingReauthorization } from '../api/cron/reauth-payments.js';
import bookingConfigHandler from '../api/booking-config.js';
import { hasOpenPaymentAction, openPaymentActionMessage, ownerCanMoveAppointment, ownerCanUpdateReturnVisit, ownerScheduleEditLock, paymentOperationInFlight } from '../api/owner/_schedule-edit-lock.js';
import { reassignmentPaymentLine } from '../api/cron/stale-booking.js';

const read = async (path) => (await readFile(new URL(`../${path}`, import.meta.url), 'utf8')).replace(/^﻿/, '').replace(/\r\n/g, '\n');
const DAY_MS = 86400000;

// `a` comes before `b` in `src`, and both are there. indexOf answers -1 for a
// missing string, so a bare `indexOf(a) < indexOf(b)` passes with `a` deleted.
function before(src, a, b, message) {
  const ia = src.indexOf(a);
  const ib = src.indexOf(b);
  assert.ok(ia >= 0, `${message} (missing: ${a})`);
  assert.ok(ib >= 0, `${message} (missing: ${b})`);
  assert.ok(ia < ib, message);
}

// ── 1. The method and the reasons ───────────────────────────────────────────
assert.equal(normalizeBookingPaymentMethod(), BOOKING_PAYMENT_METHOD.CARD);
assert.equal(normalizeBookingPaymentMethod(' KLARNA '), BOOKING_PAYMENT_METHOD.KLARNA);
assert.equal(normalizeBookingPaymentMethod('cash'), null);
assert.equal(KLARNA_IMMEDIATE_AUTHORIZATION_DAYS, 6, 'Chairman decision 2026-12-17: today through today + 6');
assert.equal(IMMEDIATE_AUTHORIZATION_DAYS, 2, 'the card rule is unchanged');
{
  const now = new Date('2026-12-17T20:00:00Z');
  const today = chicagoTodayIso(now);
  const base = { enabled: true, amountCents: 31_900, now };
  assert.deepEqual(getKlarnaEligibility({ ...base, date: addIsoDays(today, 3) }), { eligible: true, reason: null, lastDate: addIsoDays(today, 6) },
    'the owner report: a job three days out is eligible for Klarna');
  assert.equal(getKlarnaEligibility({ ...base, enabled: false, date: today }).reason, 'disabled');
  assert.equal(getKlarnaEligibility({ ...base, quoteRequested: true, date: today }).reason, 'custom_quote');
  assert.equal(getKlarnaEligibility({ ...base, date: addIsoDays(today, 7) }).reason, 'future_booking');
  assert.equal(getKlarnaEligibility({ ...base, date: null }).reason, 'future_booking', 'no date is never eligible');
  assert.equal(getKlarnaEligibility({ ...base, accountMode: 'business', date: today }).reason, 'business_booking');
  assert.equal(getKlarnaEligibility({ ...base, amountCents: 0, date: today }).reason, 'invalid_amount');
  assert.equal(klarnaUnavailableMessage(getKlarnaEligibility({ ...base, date: addIsoDays(today, 7) })),
    'Klarna is available for appointments through Wednesday, December 23. Choose card to finish booking.');
  assert.equal(klarnaUnavailableMessage({ reason: 'custom_quote' }), 'Klarna is not available for custom quotes. Choose card to continue.');
  assert.equal(klarnaUnavailableMessage({ reason: 'business_booking' }), 'Klarna is not available for business bookings. Choose card to continue.');
  assert.equal(klarnaUnavailableMessage({ reason: 'disabled' }), 'Klarna is not available for this booking. Choose card to continue.');
  assert.equal(klarnaUnavailableMessage({ reason: 'invalid_amount' }), 'Klarna is not available for this booking. Choose card to continue.');
}
console.log('PASS reasons: Klarna is offered today through today + 6; every refusal names its reason');

// ── 2. Chicago midnight, DST and leap-day instants, against an Intl oracle ──
const oracleToday = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const oracleAddDays = (iso, days) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const oracleLong = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
const INSTANTS = [
  '2026-12-18T05:30:00Z', // 11:30 PM CST Dec 17
  '2026-12-18T06:05:00Z', // 12:05 AM CST Dec 18
  '2026-12-31T23:30:00Z', // year end, afternoon
  '2027-01-01T05:59:00Z', // 11:59 PM CST Dec 31
  '2027-01-01T06:00:00Z', // midnight Jan 1
  '2027-03-14T07:30:00Z', // 1:30 AM CST, spring forward day
  '2027-03-14T08:30:00Z', // 3:30 AM CDT
  '2027-03-07T18:00:00Z', // a week before spring forward: T+7 crosses it
  '2026-11-01T06:30:00Z', // 1:30 AM CDT, fall back day
  '2026-11-01T07:30:00Z', // 1:30 AM CST, the repeated hour
  '2026-10-25T17:00:00Z', // a week before fall back: T+7 crosses it
  '2028-02-28T12:00:00Z', // leap year: T+1 is Feb 29
];
let minHeadroomDays = Infinity;
let minMarginHours = Infinity;
for (const instant of INSTANTS) {
  const now = new Date(instant);
  const today = oracleToday(now);
  assert.equal(chicagoTodayIso(now), today, `${instant}: Chicago today`);
  const lastKlarna = oracleAddDays(today, 6);
  assert.equal(klarnaWindowLastDate(now), lastKlarna, `${instant}: Klarna last date`);
  for (const offset of [0, 1, 3, 6]) {
    const date = oracleAddDays(today, offset);
    assert.equal(klarnaDateEligible(date, now), true, `${instant}: +${offset} is a Klarna date`);
    assert.equal(getKlarnaEligibility({ enabled: true, date, now, amountCents: 10_000 }).eligible, true, `${instant}: +${offset} eligible`);
  }
  for (const offset of [7, 8, 30]) {
    const verdict = getKlarnaEligibility({ enabled: true, date: oracleAddDays(today, offset), now, amountCents: 10_000 });
    assert.equal(verdict.reason, 'future_booking', `${instant}: +${offset} refused`);
    assert.equal(verdict.lastDate, lastKlarna, `${instant}: +${offset} names the last date`);
    assert.equal(klarnaUnavailableMessage(verdict), `Klarna is available for appointments through ${oracleLong(lastKlarna)}. Choose card to finish booking.`);
  }
  assert.equal(klarnaDateEligible(oracleAddDays(today, -1), now), false, `${instant}: yesterday is not a Klarna date`);
  assert.equal(formatCalendarDayLong(lastKlarna), oracleLong(lastKlarna), `${instant}: long date`);

  // The card rule is untouched: +2 now, +3 saved for later.
  assert.equal(needsScheduledAuthorization(oracleAddDays(today, 2), now), false, `${instant}: card +2 is held now`);
  assert.equal(needsScheduledAuthorization(oracleAddDays(today, 3), now), true, `${instant}: card +3 is saved and held later`);
  const w = bookingWindow(now);
  assert.deepEqual(Object.keys(w), ['firstDate', 'lastDate', 'immediateAuthorizationLastDate'], 'bookingWindow keys unchanged');
  assert.equal(w.immediateAuthorizationLastDate, oracleAddDays(today, 2));

  // Arithmetic: a Klarna payment taken now must still be capturable when the
  // latest job it can be booked for finishes. headroom = covered days beyond
  // the window; margin = hours between that job finishing and the deadline.
  const authorized = { payment_method_type: 'klarna', payment_status: 'authorized', payment_authorized_at: now.toISOString() };
  const covered = klarnaCoveredLastDate(authorized, now);
  const coveredDays = Math.round((Date.parse(`${covered}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / DAY_MS);
  minHeadroomDays = Math.min(minHeadroomDays, coveredDays - KLARNA_IMMEDIATE_AUTHORIZATION_DAYS);
  const lastJob = { ...authorized, date: lastKlarna, time: TIME_SLOTS[TIME_SLOTS.length - 1] };
  assert.equal(evaluateAuthorizationWindow(lastJob, now.getTime()).ok, true, `${instant}: the last Klarna date is covered`);
  const marginHours = (klarnaCaptureDeadlineMs(authorized) - (appointmentTimestampMs(lastKlarna, lastJob.time) + EXPECTED_COMPLETION_BUFFER_HOURS * 3600000)) / 3600000;
  minMarginHours = Math.min(minMarginHours, marginHours);
}
assert.ok(minHeadroomDays >= 0, `a Klarna payment must cover its whole window; shortfall ${-minHeadroomDays} days`);
assert.ok(minMarginHours > 0, `the last Klarna job must finish before the capture deadline; shortfall ${-minMarginHours} hours`);
console.log(`PASS window: ${INSTANTS.length} midnight/DST/leap instants; Klarna +0..+6 offered, +7 refused with the last date; cards still +2. Arithmetic: worst-case headroom ${minHeadroomDays} days beyond the 6-day window, ${Math.floor(minMarginHours)}h between the last job finishing and the capture deadline (shortfall 0).`);

// ── 3. The derived Klarna deadline ──────────────────────────────────────────
{
  const klarna = (at) => ({ payment_method_type: 'klarna', payment_authorized_at: at });
  assert.equal(new Date(klarnaCaptureDeadlineMs(klarna('2026-12-17T23:30:00Z'))).toISOString(), '2027-01-13T00:00:00.000Z');
  assert.equal(new Date(klarnaCaptureDeadlineMs(klarna('2026-12-18T00:30:00Z'))).toISOString(), '2027-01-14T00:00:00.000Z');
  assert.equal(klarnaCaptureDeadlineMs({ payment_method_type: 'card', payment_authorized_at: '2026-12-17T23:30:00Z' }), null, 'cards keep Stripe\'s reported deadline');
  assert.equal(klarnaCaptureDeadlineMs(klarna(null)), null, 'no authorization time, no derived deadline');
  assert.equal(captureDeadlineMs({ ...klarna('2026-12-17T23:30:00Z'), authorization_capture_before: '2027-01-02T00:00:00Z' }), Date.parse('2027-01-02T00:00:00Z'), 'a recorded deadline always wins');
  assert.equal(captureDeadlineMs(klarna('2026-12-17T23:30:00Z')), Date.parse('2027-01-13T00:00:00Z'));
  assert.deepEqual([...CAPTURE_DEADLINE_FIELDS], ['payment_method_type', 'payment_authorized_at', 'authorization_capture_before']);

  // The derived deadline has one day of margin, so the stamp must sit on the
  // charge's UTC day or the next. A writer that can run days after the charge
  // (the owner's reconciliation after a missed webhook) records the charge's
  // own time instead of its clock. Stripe's rule: capture by 00:00 UTC of the
  // charge's UTC date + 28.
  const stripeDeadline = (chargeIso) => { const at = new Date(chargeIso); return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 28); };
  for (const chargeIso of ['2026-12-17T15:00:00Z', '2026-12-17T23:59:00Z', '2026-12-18T00:01:00Z', '2027-02-27T22:00:00Z']) {
    const intent = { latest_charge: { created: Math.floor(Date.parse(chargeIso) / 1000) } };
    assert.equal(authorizedAtFromIntent(intent), new Date(Math.floor(Date.parse(chargeIso) / 1000) * 1000).toISOString());
    for (const lateDays of [0, 1, 2, 5, 20]) {
      const repairedAt = new Date(Date.parse(chargeIso) + lateDays * DAY_MS).toISOString();
      for (const existing of [null, repairedAt]) {
        const stamp = authorizationStamp(existing, authorizedAtFromIntent(intent), repairedAt);
        assert.ok(klarnaCaptureDeadlineMs(klarna(stamp)) < stripeDeadline(chargeIso),
          `a repair ${lateDays} days after a ${chargeIso} charge never moves the deadline past Stripe's`);
      }
    }
  }
  assert.equal(authorizationStamp('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z', 'now'), '2026-12-10T00:00:00.000Z', 'the earlier time is kept');
  assert.equal(authorizationStamp(null, null, '2026-12-17T00:00:00.000Z'), '2026-12-17T00:00:00.000Z', 'nothing known: the repair time');
  assert.equal(authorizedAtFromIntent({ latest_charge: 'ch_unexpanded' }), null, 'an unexpanded charge says nothing');
  const reconcile = await read('api/owner/reconcile-payment-authorization.js');
  assert.match(reconcile, /stripe\.paymentIntents\.retrieve\(booking\.stripe_payment_intent_id, \{ expand: \['latest_charge'\] \}\)/, 'the repair reads the charge');
  assert.match(reconcile, /payment_authorized_at: authorizationStamp\(booking\.payment_authorized_at, authorizedAtFromIntent\(intent\), now\),/, 'and stamps its time');
  assert.doesNotMatch(reconcile, /payment_authorized_at: booking\.payment_authorized_at \|\| now/);

  // The en-route gate (api/booking/easer-status.js) now sees a Klarna payment
  // that ends before the job finishes, instead of an unknown deadline.
  const lapsing = { ...klarna('2026-11-21T15:00:00Z'), payment_status: 'authorized', date: '2026-12-17', time: '2:00 PM - 4:00 PM' };
  const verdict = evaluateAuthorizationWindow(lapsing, Date.parse('2026-12-17T19:00:00Z'));
  assert.equal(verdict.reason, 'authorization_expires_before_completion', 'a Klarna payment ending at 6 PM tonight cannot cover a job that finishes later');
  const fine = evaluateAuthorizationWindow({ ...lapsing, payment_authorized_at: '2026-12-14T15:00:00Z' }, Date.parse('2026-12-17T19:00:00Z'));
  assert.equal(fine.ok, true);
  const easerStatus = await read('api/booking/easer-status.js');
  assert.match(easerStatus, /\.from\('bookings'\)\.select\('\*'\)\.eq\('id', bookingId\)/, 'the en-route gate reads the whole row, payment_authorized_at included');
  assert.match(easerStatus, /const paymentWindow = evaluateAuthorizationWindow\(booking\);/);
}
console.log('PASS deadline: Klarna is captured by 00:00 UTC of authorization day + 27, derived and never stored; the en-route gate uses it');

// ── 4. One number reaches the browser ───────────────────────────────────────
{
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  bookingConfigHandler({ method: 'GET' }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.klarna.windowDays, KLARNA_IMMEDIATE_AUTHORIZATION_DAYS, '/api/booking-config sends the server constant');
  assert.equal(typeof res.body.klarna.enabled, 'boolean');
  assert.equal(res.headers['Cache-Control'], 'public, max-age=60');

  const page = await read('book.html');
  assert.doesNotMatch(page, /six days/i, 'the false "within six days" note is gone');
  const klarnaSentences = page.match(/[^.<>'"]*Klarna[^.<>'"]*/gi) || [];
  for (const sentence of klarnaSentences) {
    assert.doesNotMatch(sentence, /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)[ -]days?\b/i, `book.html writes no Klarna day count: "${sentence.trim()}"`);
  }
  assert.match(page, /function getKlarnaWindowDays\(\) \{[\s\S]{0,300}windowDays[\s\S]{0,200}: IMMEDIATE_AUTHORIZATION_DAYS;/, 'the page falls back to the card window, never a literal');
  assert.match(page, /cfg\.klarna\.windowDays/, 'the page reads klarna.windowDays from /api/booking-config');
  assert.match(page, /'Klarna is available for appointments through ' \+ [^;]*getKlarnaWindowDays\(\)/, 'the note is built from the server window');
  assert.ok(page.includes("paymentMethod: 'card'"), 'card remains the checkout default');
  assert.ok(page.includes('Klarna available at checkout'), 'booking start announces Klarna availability');
  assert.ok(page.includes('klarna-eligibility-note'), 'checkout explains method eligibility');
  assert.ok(page.includes('paymentMethod: BOOK.paymentMethod'), 'selected method is sent to the server');
  assert.ok(page.includes('confirmKlarnaPayment'), 'Klarna uses Stripe redirect confirmation');
  assert.ok(/fetch\('\/api\/booking-confirmed'/.test(page), 'redirect recovery verifies the booking server-side');
  assert.ok((await read('api/booking-config.js')).includes('isKlarnaEnabled()'), 'Klarna visibility is environment gated');
}
console.log('PASS browser: klarna.windowDays is the one number the page gets; no day count is written on /book');

// ── 5. The server refuses with the date, and keeps the card rule ───────────
{
  const bookingApi = await read('api/booking.js');
  assert.match(bookingApi, /const scheduledAuthorization = !quoteRequested && requestedPaymentMethod === BOOKING_PAYMENT_METHOD\.CARD && needsScheduledAuthorization\(date\);/,
    'only a card is saved for later; Klarna inside its window is taken now');
  before(bookingApi, 'const requestedPaymentMethod = normalizeBookingPaymentMethod(', 'const scheduledAuthorization =',
    'the method is known before the date rule is applied');
  assert.match(bookingApi, /getKlarnaEligibility\(\{[^}]*\bdate\b[^}]*\}\)/, 'Klarna is judged on the appointment date');
  assert.match(bookingApi, /error: klarnaUnavailableMessage\(/);
  assert.match(bookingApi, /code: 'KLARNA_NOT_AVAILABLE'/);
  assert.match(bookingApi, /lastDate: /);
  assert.match(bookingApi, /'That date has passed\. Choose today or a later date\.'/);
  assert.doesNotMatch(bookingApi, /getKlarnaEligibility\(\{[^}]*scheduledAuthorization/, 'Klarna no longer reads the card rule');

  const liveBooking = {
    status: 'confirmed',
    stripe_customer_id: 'cus_test',
    stripe_payment_method_id: 'pm_test',
    financial_operation_key: null,
    financial_operation_type: null,
    financial_operation_started_at: null,
    stripe_dispute_id: null,
  };
  assert.equal(changeOrderEligibility({ ...liveBooking, payment_method_type: 'card' }).ok, true);
  assert.match(changeOrderEligibility({ ...liveBooking, payment_method_type: 'klarna' }).reason, /separate card booking/i);
  assert.deepEqual(
    await processBookingReauthorization({ booking: { id: 'booking-klarna', payment_method_type: 'klarna' } }),
    { ok: true, changed: false, recovered: false, skipped: true, reason: 'klarna_authorization_valid_28_days' },
    'a Klarna payment is never placed again off-session',
  );
  const paymentIntentBuilder = bookingApi.slice(bookingApi.indexOf('function buildBookingPaymentIntentParams'), bookingApi.indexOf('function cleanText'));
  assert.ok(paymentIntentBuilder.includes('payment_method_types: [paymentMethodType]'));
  assert.ok(paymentIntentBuilder.includes("paymentMethodType === BOOKING_PAYMENT_METHOD.CARD"));
  assert.ok(paymentIntentBuilder.includes("setup_future_usage: 'off_session'"));
  assert.ok(paymentIntentBuilder.includes('...(cardPayment ? {'));
}
console.log('PASS server: card +3 is saved for later, Klarna +3 is taken now, a refused Klarna date names the last one');

// ── 6. Moving a Klarna booking ──────────────────────────────────────────────
{
  const now = new Date('2026-12-17T20:00:00Z');
  const today = chicagoTodayIso(now);
  const unpaid = { status: 'pending', payment_status: 'pending', payment_method_type: 'klarna', stripe_payment_intent_id: 'pi_k' };
  assert.equal(reschedulePaymentConflict(unpaid, addIsoDays(today, 6), '8:00 AM - 10:00 AM', now), null, 'an unfinished Klarna checkout moves inside the Klarna window');
  const tooFar = reschedulePaymentConflict(unpaid, addIsoDays(today, 7), '8:00 AM - 10:00 AM', now);
  assert.equal(tooFar.code, 'KLARNA_DATE_NOT_AVAILABLE');
  assert.equal(tooFar.error, 'Klarna is available for appointments through Wednesday, December 23. Choose that date or earlier, or finish booking by card.');
  assert.deepEqual(rescheduleDateBounds(unpaid, now), { minDate: today, maxDate: addIsoDays(today, 6) });

  const held = { status: 'confirmed', payment_status: 'authorized', payment_method_type: 'klarna', payment_authorized_at: '2026-12-13T16:00:00Z', stripe_payment_intent_id: 'pi_k' };
  // Authorized Dec 13 UTC: captured by 2027-01-09T00:00Z = Fri Jan 8, 6 PM CST.
  // Every arrival window on Thu Jan 7 finishes in time (6-8 PM plus 12 hours is
  // 6 AM Jan 8); none on Fri Jan 8 does (8 AM plus 12 hours is 8 PM).
  const bounds = rescheduleDateBounds(held, now);
  assert.equal(bounds.maxDate, '2027-01-07');
  assert.equal(reschedulePaymentConflict(held, '2027-01-07', '6:00 PM - 8:00 PM', now), null);
  const late = reschedulePaymentConflict(held, '2027-01-08', '8:00 AM - 10:00 AM', now);
  assert.equal(late.code, 'KLARNA_PAYMENT_ENDS_BEFORE_DATE');
  assert.equal(late.lastDate, '2027-01-07');
  assert.equal(late.error, 'Your Klarna payment covers appointments through Thursday, January 7. Choose that date or earlier.');
  assert.equal(reschedulePaymentConflict({ ...held, payment_authorized_at: null }, addIsoDays(today, 10), '8:00 AM - 10:00 AM', now)?.code,
    'PAYMENT_RESCHEDULE_ASSISTANCE_REQUIRED', 'with no authorization time on record, Klarna keeps the card window');
}
console.log('PASS move: an unfinished Klarna checkout stays in the Klarna window; a paid one moves up to the last date its payment covers');

// ── 7. Owner edits cannot move a held payment's date ────────────────────────
{
  // The rule: a held payment's date changes only through a path that checks
  // it, and the message names the button the dashboard shows for this booking.
  const held = { payment_status: 'authorized', status: 'confirmed', source: 'online' };
  assert.equal(ownerScheduleEditLock({ ...held, payment_status: 'card_saved' }), null, 'a saved card has no hold to protect');
  assert.equal(ownerScheduleEditLock({ ...held, payment_status: 'pending' }), null);
  assert.equal(ownerScheduleEditLock({ ...held, source: 'owner_manual', status: 'completed' }), null, 'a record correction on a finished owner job');
  assert.deepEqual(ownerScheduleEditLock(held), { code: 'PAID_BOOKING_USE_MOVE', message: 'This booking has a payment hold. Use Move to a New Time to change its date or time.' });
  assert.equal(ownerScheduleEditLock({ ...held, status: 'pending' }).code, 'PAID_BOOKING_USE_MOVE');
  assert.deepEqual(ownerScheduleEditLock({ ...held, return_visit_required: true }), { code: 'PAID_BOOKING_USE_RETURN_VISIT', message: 'This booking has a payment hold. Use Update Return Visit to change the return visit date.' },
    'Move is not offered once a return visit is open, so it is not named');
  for (const status of ['en_route', 'arrived', 'in_progress']) {
    const lock = ownerScheduleEditLock({ ...held, status });
    assert.equal(lock.code, 'PAID_BOOKING_SCHEDULE_LOCKED', status);
    assert.doesNotMatch(lock.message, /Move to a New Time/, `${status}: no button that is not on the screen`);
  }
  // A return visit is open on a job the owner put back to confirmed
  // (api/owner/assign.js reassignment keeps return_visit_required). Reviewer
  // repro (2026-12-18): the lock named Update Return Visit, but the website
  // record drew that button only for en_route/arrived/in_progress, so neither
  // the date nor the return date could be changed from the dashboard.
  const reassigned = { ...held, payment_method: 'card', assembler_id: 'e2', return_visit_required: true };
  const ownerCreatedStripe = { ...reassigned, source: 'owner_manual', stripe_payment_intent_id: 'pi_owner_created' };
  for (const [label, booking] of [['website', reassigned], ['owner-created Stripe', ownerCreatedStripe]]) {
    assert.equal(ownerCanUpdateReturnVisit(booking), true, `${label}: Update Return Visit is offered`);
    assert.equal(ownerScheduleEditLock(booking).code, 'PAID_BOOKING_USE_RETURN_VISIT', `${label}: the lock names it`);
    for (const status of ['en_route', 'arrived', 'in_progress']) {
      assert.equal(ownerCanUpdateReturnVisit({ ...booking, status }), true, `${label} ${status}`);
    }
  }
  assert.equal(ownerCanUpdateReturnVisit({ ...reassigned, status: 'completed' }), false, 'schedule-return-visit refuses a completed job');
  assert.equal(ownerCanUpdateReturnVisit({ ...reassigned, return_visit_required: false }), false, 'nothing open to update');
  assert.equal(ownerCanUpdateReturnVisit({ ...reassigned, payment_status: 'card_saved' }), false, 'schedule-return-visit refuses a payment that is not held');
  assert.equal(ownerCanUpdateReturnVisit({ source: 'owner_manual', payment_status: 'offline_recorded', status: 'confirmed', return_visit_required: true }), true, 'owner-created offline jobs');
  // A held booking whose return visit cannot be updated is never sent to that button.
  const noLane = ownerScheduleEditLock({ ...reassigned, source: 'owner_manual' });
  assert.equal(noLane.code, 'PAID_BOOKING_SCHEDULE_LOCKED');
  assert.equal(noLane.message, 'This booking has a payment hold. Its date and time cannot be changed here.', 'a confirmed job is not said to have started');
  // The dashboard's Financial hold: neither button, and the lock says what is
  // in the way. Reviewer repro (2026-12-18): Move was drawn under the red
  // Financial hold banner and reschedule.js answered "Booking changed ...
  // Refresh and try again", which no refresh fixes.
  const openAction = 'This booking has a payment action open. Its date cannot be changed until that is resolved.';
  for (const column of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at', 'financial_reconciliation_required_at', 'cancellation_reconciliation_required_at']) {
    const locked = { ...held, [column]: 'set' };
    assert.equal(hasOpenPaymentAction(locked), true, column);
    assert.equal(ownerCanMoveAppointment(locked), false, `${column}: no Move`);
    assert.equal(ownerCanUpdateReturnVisit({ ...reassigned, [column]: 'set' }), false, `${column}: no Update Return Visit`);
    assert.deepEqual(ownerScheduleEditLock(locked), { code: 'PAID_BOOKING_PAYMENT_ACTION_OPEN', message: openAction }, column);
  }
  assert.equal(hasOpenPaymentAction(held), false);
  // "until that is resolved", never "after it finishes": a reconciliation flag
  // has nothing running, and a cancellation never comes back to be moved.
  assert.equal(openPaymentActionMessage({ financial_operation_type: 'cancel_customer', financial_operation_key: 'cancel:customer:b1' }),
    'A cancellation is in progress on this booking. Its date cannot be changed.');
  assert.equal(openPaymentActionMessage({ financial_reconciliation_required_at: '2026-12-18T15:00:00Z' }), openAction);
  // The customer and the Easer are refused only while a payment step is
  // running: the reschedule write refuses then anyway. Reviewer repro
  // (2026-12-18, round 4): refusing a reconciliation flag too turned away
  // customers that main let move, while /track still drew Reschedule.
  for (const column of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at']) {
    assert.equal(paymentOperationInFlight({ ...held, [column]: 'set' }), true, column);
  }
  for (const column of ['financial_reconciliation_required_at', 'cancellation_reconciliation_required_at']) {
    assert.equal(paymentOperationInFlight({ ...held, [column]: 'set' }), false, `${column}: the customer can still move it`);
  }
  {
    const lockModule = await read('api/owner/_schedule-edit-lock.js');
    const returnVisitApi = await read('api/owner/schedule-return-visit.js');
    assert.match(lockModule, /export function returnVisitPaymentLane\(booking = \{\}\) \{/, 'one owner for the return-visit payment rule');
    assert.doesNotMatch(returnVisitApi, /function returnVisitPaymentLane/, 'the endpoint does not keep a second copy');
    assert.match(returnVisitApi, /import \{ returnVisitPaymentLane \} from '\.\/_schedule-edit-lock\.js';/);
    assert.match(returnVisitApi, /const lane = returnVisitPaymentLane\(booking\);/, 'the endpoint and the button read the same rule');
    assert.match(returnVisitApi, /if \(!\['confirmed', 'en_route', 'arrived', 'in_progress'\]\.includes\(booking\.status\)\)/, 'the statuses the button is offered for are the ones the endpoint accepts');
    const rescheduleApi = await read('api/booking/reschedule.js');
    const gate = 'if (byOwner ? hasOpenPaymentAction(booking) : paymentOperationInFlight(booking)) {';
    assert.ok(rescheduleApi.includes(gate), 'the owner follows the Financial hold; the customer, the running step the write refuses');
    assert.match(rescheduleApi, /error: byOwner \? openPaymentActionMessage\(booking\) : customerPaymentStepMessage\(booking\),\s*code: 'PAYMENT_ACTION_OPEN',/, 'each is told what is actually in the way');
    before(rescheduleApi, gate, 'let rescheduleQuery = sb.from(\'bookings\')', 'refused before the write');
    assert.match(rescheduleApi, /canMove: statusAllows && !held,/, 'the owner Move dialog says no before a date is picked');
    assert.match(rescheduleApi, /: held \? openPaymentActionMessage\(booking\) : null,/, 'with the same sentence');
    const { customerPaymentStepMessage, PAYMENT_STEP_RETRY_MS } = await import('../api/booking/reschedule.js');
    const nowMs = Date.parse('2026-12-18T16:00:00Z');
    assert.equal(customerPaymentStepMessage({ financial_operation_key: 'k', financial_operation_started_at: new Date(nowMs - 60_000).toISOString() }, nowMs),
      "We're finishing an update to your booking. Try again in a few minutes.", 'a step that just started finishes on its own');
    assert.equal(customerPaymentStepMessage({ financial_operation_key: 'k', financial_operation_started_at: new Date(nowMs - PAYMENT_STEP_RETRY_MS - 1).toISOString() }, nowMs),
      "This booking can't be moved online right now. Please call (979) 232-5139 to change it.", 'an old one needs us');
    assert.equal(customerPaymentStepMessage({ financial_operation_key: 'k' }, nowMs), "This booking can't be moved online right now. Please call (979) 232-5139 to change it.");
    assert.equal(customerPaymentStepMessage({ financial_operation_type: 'cancel_guest', financial_operation_started_at: new Date(nowMs).toISOString() }, nowMs), "This booking is being cancelled. It can't be moved.");
    // The customer's Reschedule button and an Easer's proposal use the same test.
    const trackApi = await read('api/booking/track.js');
    assert.match(trackApi, /can_reschedule: RESCHEDULABLE_STATUSES\.includes\(booking\.status\)\s*&& \(rescheduleCount < MAX_RESCHEDULES \|\| easerMissedVisit\(booking\)\)\s*&& !paymentOperationInFlight\(booking\),/, '/track draws Reschedule only where the server will accept it');
    const proposalApi = await read('api/booking/time-proposal.js');
    assert.match(proposalApi, /if \(paymentOperationInFlight\(booking\)\) return 'A payment step on this job is still open\. Contact us to change the time\.';/, 'no proposal the customer could not accept');
    assert.match(proposalApi, /guest_mutation_token_hash, financial_operation_key, financial_operation_type, financial_operation_started_at'\)/, 'the proposal reads the columns it tests');
  }
  // The Move button is drawn from the server's verdict, for EVERY kind of
  // booking the lock can name it on. Reviewer repro (2026-12-18): the button
  // sat only inside the owner-created branch (`if (isOwnerManual) { ...
  // return; }`), so a held website or owner-created Stripe booking was told to use
  // a button its record never showed, and its date could not be changed at all.
  const owner = await read('owner/index.html');
  assert.equal(ownerCanMoveAppointment({ status: 'confirmed' }), true);
  assert.equal(ownerCanMoveAppointment({ status: 'pending' }), true);
  assert.equal(ownerCanMoveAppointment({ status: 'confirmed', return_visit_required: true }), false);
  assert.equal(ownerCanMoveAppointment({ status: 'en_route' }), false);
  assert.match(await read('api/booking/list.js'), /booking\.owner_can_move = ownerCanMoveAppointment\(booking\);/, 'the list sends the verdict on every booking');
  assert.match(await read('api/booking/list.js'), /booking\.owner_can_update_return_visit = ownerCanUpdateReturnVisit\(booking\);/, 'and the return-visit verdict');
  // Update Return Visit: one markup, drawn only where the server said so.
  assert.equal((owner.match(/data-action="schedule-return-visit"/g) || []).length, 1, 'one Schedule/Update Return Visit markup');
  const rvDraws = [...owner.matchAll(/btns\.push\(returnVisitButton\(\)\)/g)].map(m => m.index);
  assert.equal(rvDraws.length, 3, 'owner-created, confirmed website booking, job under way');
  for (const at of rvDraws) {
    assert.match(owner.slice(owner.lastIndexOf('if (', at), at), /owner_can_update_return_visit/, 'an open return visit is offered only where the server allows it');
  }
  // The single place the button's markup lives.
  assert.equal((owner.match(/data-action="move-appointment"/g) || []).length, 1, 'one Move button markup');
  assert.match(owner, /function moveAppointmentButton\(\) \{\s*return '<button class="btn" data-action="move-appointment" data-id="' \+ b\.id \+ '">Move to a New Time<\/button>';\s*\}/);
  assert.doesNotMatch(owner, /\['pending','confirmed'\]\.includes\(b\.status\) && !b\.return_visit_required/, 'the page does not work the rule out for itself');
  // Every place it is drawn reads the server field, and nothing else draws it.
  const draws = [...owner.matchAll(/btns\.push\(moveAppointmentButton\(\)\)/g)].map(m => m.index);
  assert.equal(draws.length, 3, 'owner-created, unfinished website checkout, confirmed website booking');
  for (const at of draws) assert.equal(owner.slice(at - 'if (b.owner_can_move) '.length, at), 'if (b.owner_can_move) ', 'drawn only where the server said so');
  // Brace-matched branches (the reviewer's probe): which blocks hold a draw.
  const blockAt = (marker, from = 0) => {
    const start = owner.indexOf(marker, from);
    assert.ok(start >= 0, `owner/index.html: missing ${marker}`);
    let depth = 0;
    let i = owner.indexOf('{', start);
    for (; i < owner.length; i++) {
      if (owner[i] === '{') depth++;
      else if (owner[i] === '}' && --depth === 0) break;
    }
    return { start, end: i };
  };
  const inside = (at, block) => at > block.start && at < block.end;
  const manual = blockAt('if (isOwnerManual) {');
  assert.match(owner.slice(manual.start, manual.end + 1), /renderOwnerActionCollection\(notices, btns\);\s*return;\s*\}$/, 'the owner-created branch returns: nothing after it reaches those bookings');
  const pending = blockAt("if (b.status === 'pending') {", manual.end);
  const quote = blockAt('if (pendingQuoteStage) {', pending.start);
  const confirmed = blockAt("if (b.status === 'confirmed') {", manual.end);
  assert.equal(draws.filter(at => inside(at, manual)).length, 1, 'owner-created bookings');
  assert.equal(draws.filter(at => inside(at, pending) && !inside(at, quote)).length, 1, 'website and owner-created Stripe bookings waiting on payment (not quote requests)');
  assert.equal(draws.filter(at => inside(at, confirmed)).length, 1, 'confirmed website and owner-created Stripe bookings, the ones a held payment locks');
  assert.equal(rvDraws.filter(at => inside(at, manual)).length, 1, 'Update Return Visit on owner-created bookings');
  assert.equal(rvDraws.filter(at => inside(at, confirmed)).length, 1, 'Update Return Visit on a confirmed website or owner-created Stripe booking');
  // The lock is decided for the same rows the button is: a held website
  // booking is named Move, and its record draws Move.
  const heldWebsite = { source: 'online', status: 'confirmed', payment_status: 'authorized', payment_method_type: 'klarna' };
  assert.equal(ownerScheduleEditLock(heldWebsite).code, 'PAID_BOOKING_USE_MOVE');
  assert.equal(ownerCanMoveAppointment(heldWebsite), true, 'the button the lock names is on that record');
  // The click and the owner path do not care where the booking came from.
  const clickHandler = owner.slice(owner.indexOf("} else if (action === 'move-appointment') {"), owner.indexOf("} else if (action === 'schedule-return-visit') {"));
  assert.ok(clickHandler.includes("fetch('/api/booking/reschedule?ref=' + encodeURIComponent(moveBooking.ref), { headers: headers() })"));
  assert.doesNotMatch(clickHandler, /source|isOwnerManual|owner_manual/, 'the Move dialog works for any booking');
  const reschedule = await read('api/booking/reschedule.js');
  const ownerOptions = reschedule.slice(reschedule.indexOf('async function ownerMoveOptions('), reschedule.indexOf('export default async function handler('));
  assert.match(ownerOptions, /const statusAllows = RESCHEDULABLE_STATUSES\.includes\(booking\.status\);/);
  assert.doesNotMatch(ownerOptions, /source|owner_manual|external_platform/, 'the options the dialog loads do not depend on the source');
  assert.match(reschedule, /const paymentConflict = reschedulePaymentConflict\(booking, date, normalizedTime\);\s*if \(paymentConflict\) \{\s*return res\.status\(409\)\.json\(byOwner\s*\? \{ \.\.\.paymentConflict, error: ownerMoveRefusal\(paymentConflict\) \}/, 'an owner move of a held booking still meets the payment rules');

  // The server refuses with it, before anything is written.
  const editApi = await read('api/owner/edit-booking.js');
  assert.match(editApi, /const scheduleLock = scheduleChanged \? ownerScheduleEditLock\(booking\) : null;\s*if \(scheduleLock\) \{\s*return res\.status\(409\)\.json\(\{ error: scheduleLock\.message, code: scheduleLock\.code \}\);/);
  before(editApi, 'const scheduleLock = scheduleChanged ? ownerScheduleEditLock(booking) : null;', ".from('bookings').update(", 'refused before anything is written');
  assert.doesNotMatch(editApi, /payment_status === 'authorized' && !recordOnlyOwnerManual/, 'the rule is not written twice');
  // The list sends it, and the dialog renders it without a rule of its own.
  assert.match(await read('api/booking/list.js'), /booking\.schedule_edit_lock = ownerScheduleEditLock\(booking\);/);
  assert.match(owner, /<div id="eb-schedule-note"/);
  assert.match(owner, /var ebScheduleLock = bEdit\.schedule_edit_lock \|\| null;\s*document\.getElementById\('eb-date'\)\.disabled = !!ebScheduleLock;\s*document\.getElementById\('eb-time'\)\.disabled = !!ebScheduleLock;/);
  assert.match(owner, /ebScheduleNote\.textContent = ebScheduleLock \? String\(ebScheduleLock\.message \|\| ''\) : '';/);
  assert.doesNotMatch(owner, /var ebPaymentHeld = bEdit\.payment_status === 'authorized'/, 'the dialog no longer works the rule out for itself');
}
console.log('PASS owner edit: a booking with a payment hold changes date or time only through the button the dashboard shows for it; the server decides and the dialog renders');

// ── 8. Every new sentence reads plainly ─────────────────────────────────────
{
  const now = new Date('2026-12-17T20:00:00Z');
  const recovery = await read('api/booking/payment-recovery.js');
  const proposal = await read('api/booking/time-proposal.js');
  const stale = await read('api/cron/stale-booking.js');
  const policy = { reason: 'late_window', feePct: 10, feeCents: 2000, tier: 'late' };
  const { SAVED_CARD_TIMING_SENTENCE } = await import('../api/booking/payment-recovery.js');
  const saveSentence = `Save your card without a charge or temporary hold. ${SAVED_CARD_TIMING_SENTENCE}`;
  const page = await read('book.html');
  const customer = [
    klarnaUnavailableMessage(getKlarnaEligibility({ enabled: true, date: '2026-12-30', now, amountCents: 1000 })),
    klarnaUnavailableMessage({ reason: 'custom_quote' }),
    klarnaUnavailableMessage({ reason: 'business_booking' }),
    klarnaUnavailableMessage({ reason: 'disabled' }),
    reschedulePaymentConflict({ status: 'pending', payment_status: 'pending', payment_method_type: 'klarna' }, '2026-12-30', undefined, now).error,
    reschedulePaymentConflict({ status: 'confirmed', payment_status: 'authorized', payment_method_type: 'klarna', payment_authorized_at: '2026-12-13T16:00:00Z' }, '2027-01-10', undefined, now).error,
    saveSentence,
    customerCancellationResult({ policy, feeCaptured: 0, holdReleased: true, paymentMethod: 'klarna' }),
    'Your booking is still confirmed. We will email you once your new Easer is set. Your Klarna payment is unchanged.',
    'That date has passed. Choose today or a later date.',
    'Klarna is available for appointments through Wednesday, December 23. Pay by card for this date.',
    `Your card is saved. Nothing has been charged. ${SAVED_CARD_TIMING_SENTENCE} Payment is processed only after the job is complete.`,
    reassignmentPaymentLine({ payment_method_type: 'klarna', payment_status: 'authorized' }),
    reassignmentPaymentLine({ payment_method_type: 'card', payment_status: 'card_saved' }),
    reassignmentPaymentLine({ payment_method_type: 'card', payment_status: 'authorized' }),
    'Your payment for this booking is already in place. We are confirming your booking and will email you shortly.',
    'Your payment is in place. We are confirming your booking and will email you shortly. Do not submit another booking.',
    'Review the total, then continue.',
    "This booking can't be moved online right now. Please call (979) 232-5139 to change it.",
    "We're finishing an update to your booking. Try again in a few minutes.",
    "This booking is being cancelled. It can't be moved.",
  ];
  assert.match(recovery, /\$\{jsonForScript\(`Save your card without a charge or temporary hold\. \$\{SAVED_CARD_TIMING_SENTENCE\}`\)\}/, 'the secure page says the saved-card sentence');
  assert.ok(stale.includes('const paymentLine = reassignmentPaymentLine(b);'), 'the reassignment notice says what the booking has');
  assert.ok(stale.includes("We will email you once your new Easer is set.${paymentLine ? `<br/>${paymentLine}` : ''}"), 'and leaves the line out, with its break, when there is nothing to say');
  // A saved card for a later visit has no hold yet: the reassignment email
  // never mentions one (it used to say "The hold on your card is unchanged.").
  assert.equal(reassignmentPaymentLine({ payment_method_type: 'card', payment_status: 'card_saved' }), 'Your saved card is unchanged. Nothing has been charged.');
  assert.equal(reassignmentPaymentLine({ payment_method_type: 'KLARNA', payment_status: 'authorized' }), 'Your Klarna payment is unchanged.');
  assert.equal(reassignmentPaymentLine({ payment_method_type: 'card', payment_status: 'authorized' }), 'The hold on your card is unchanged. You are charged after the work is done.');
  assert.equal(reassignmentPaymentLine({ payment_status: 'authorized' }), 'The hold on your card is unchanged. You are charged after the work is done.', 'an older card booking with no method recorded');
  // Reviewer repro (2026-12-18): every other state was told about a card hold
  // it does not have. An owner-recorded cash or Zelle job (or one with no
  // method recorded), and a hold that has not gone through or failed, get no
  // payment line at all.
  for (const booking of [
    { source: 'owner_manual', payment_status: 'offline_recorded', payment_method: 'cash' },
    { source: 'owner_manual', payment_status: 'offline_recorded', payment_method: 'zelle' },
    { source: 'owner_manual', payment_status: 'offline_recorded' },
    { payment_method_type: 'card', payment_status: 'failed', dispatch_status: 'payment_hold' },
    { payment_method_type: 'card', payment_status: 'pending', dispatch_status: 'payment_hold' },
    { payment_method_type: 'card', payment_status: 'pending' },
    { payment_method_type: 'card', payment_status: 'not_required' },
    { payment_method_type: 'klarna', payment_status: 'pending' },
    { payment_method_type: 'klarna', payment_status: 'failed' },
    { payment_method_type: 'card', payment_status: 'captured' },
    { payment_method_type: 'paypal', payment_status: 'authorized' },
    {},
  ]) {
    assert.equal(reassignmentPaymentLine(booking), '', `no payment line for ${JSON.stringify(booking)}`);
  }
  // One name for a payment that is in place (it is not charged yet).
  assert.doesNotMatch(page, /Your payment went through/, '/book does not call a held payment "went through"');
  assert.doesNotMatch(recovery, /Your payment went through/, 'nor does the secure page');
  assert.doesNotMatch(await read('api/booking.js'), /already went through/, 'nor does checkout');
  // A copy line does not restate the button beside it.
  assert.doesNotMatch(page, /Continue to Klarna to finish booking\./, 'the Klarna subtitle does not repeat the Continue with Klarna button');
  assert.doesNotMatch(page, /Refresh this page (in a minute )?to check again/, 'the payment panels do not repeat their Check again button');
  assert.match(recovery, /`Klarna is available for appointments through \$\{formatCalendarDayLong\(klarnaDate\.lastDate\)\}\. Pay by card for this date\.`/);
  const easer = ["This customer's payment covers appointments through Saturday, January 9. Propose a time on or before then."];
  assert.match(proposal, /`This customer's payment covers appointments through \$\{formatCalendarDayLong\(paymentConflict\.lastDate\)\}\. Propose a time on or before then\.`/);
  for (const sentence of customer) {
    assert.deepEqual(findCustomerLanguageViolations(sentence), [], `customer copy: "${sentence}"`);
    assert.deepEqual(findJustifyingCopy(sentence), [], `customer copy explains itself: "${sentence}"`);
  }
  for (const sentence of [...customer, ...easer]) {
    assert.doesNotMatch(sentence.replace('two days before your visit', ''), /\b(\d+|one|two|three|four|five|six|seven)[ -]days?\b/i, `no Klarna day count: "${sentence}"`);
  }
  for (const sentence of easer) assert.deepEqual(findJustifyingCopy(sentence), [], `Easer copy: "${sentence}"`);
}
console.log('PASS copy: every new Klarna, move, proposal, recovery and cancellation sentence is plain and states the date');

console.log('\nKlarna payment policy checks passed.');

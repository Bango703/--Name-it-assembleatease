#!/usr/bin/env node
// The owner moves a booking to a new time (owner, 2026-11-08). Same route and
// rules as the customer's reschedule; the owner's move never counts against
// the customer, and the owner is not emailed about their own change.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ownerCanMoveAppointment } from '../api/owner/_schedule-edit-lock.js';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const src = read('api/booking/reschedule.js');

// Server: owner access, same rules.
{
  assert.match(src, /const byOwner = verifyOwner\(req\);\n\s*if \(req\.method === 'GET' && byOwner\) return ownerMoveOptions\(req, res\);/, 'GET is owner only');
  assert.match(src, /if \(!ref \|\| !date \|\| !time \|\| \(!byOwner && !viaAccount && \(!email \|\| !token\)\)\)/, 'a customer still needs their link or account');
  assert.match(src, /if \(!booking \|\| \(!byOwner && !\(await customerBookingAccess\(sb, req, booking, \{ email, token \}\)\)\.ok\)\)/, 'only the owner skips the customer check');
  assert.match(src, /const countsAsReschedule = !acceptedProposal && !easerMissedVisit\(booking\) && !byOwner;/, 'the owner\'s move never uses the customer\'s reschedules');
  assert.match(src, /const ownerResult = byOwner \? \{ ok: true, skipped: 'owner_made_this_change' \} : await sendEmail\(/, 'no email to the owner about their own move');
  assert.match(src, /actorType: byOwner \? 'owner' : 'guest',/, 'the timeline says the owner did it');
  assert.match(src, /This booking's payment cannot be held again automatically for that date/, 'the owner gets owner words for a payment refusal');
  assert.match(src, /\? \{ \.\.\.paymentConflict, error: ownerMoveRefusal\(paymentConflict\) \}/, 'every payment refusal reaches the owner in owner words');
  assert.match(src, /This Klarna payment covers appointments through \$\{formatAppointmentDateShort\(conflict\.lastDate\)\}\. Choose a date on or before then, or cancel and rebook\./, 'a Klarna refusal names its last date');
  const options = src.slice(src.indexOf('async function ownerMoveOptions'), src.indexOf('export default async function handler'));
  assert.match(options, /const bounds = rescheduleDateBounds\(booking\);/, 'the owner picker uses the same date rule');
  assert.match(options, /slots: TIME_SLOTS,/, 'and the same arrival windows');
  // Every rule after access still runs for the owner: status, payment, window, offers, Easer reconfirmation.
  for (const rule of ['RESCHEDULABLE_STATUSES.includes(booking.status)', 'reschedulePaymentConflict(booking, date, normalizedTime)', 'validateBookingWindowDate(date)', "update({ offer_status: 'cancelled' })", 'const reconfirmationRequired = Boolean(booking.assembler_id) && !acceptedProposal;']) {
    assert.ok(src.includes(rule), `still enforced: ${rule}`);
  }
  assert.match(src, /\$\{acceptedProposal \? 'This is the time your pro proposed\. ' : ''\}Your cancellation terms are unchanged\./, 'the customer email says only what is true for this move');
  // The Easer is told who moved the job. Reviewer repro (2026-12-18): an owner
  // move told the Easer "The customer moved booking ...", so the Easer could
  // contact the customer about a change the customer never asked for.
  const notifyAt = src.indexOf('if (reconfirmationRequired) {', src.indexOf('const ownerResult = byOwner'));
  assert.ok(notifyAt > 0, 'the Easer reconfirmation notice');
  const reconfirm = src.slice(notifyAt, src.indexOf('if (acceptedProposal) {', notifyAt));
  assert.match(reconfirm, /<p>\$\{byOwner \? 'We' : 'The customer'\} moved booking <strong>/, 'the Easer email names who moved it');
  assert.match(reconfirm, /body: `\$\{byOwner \? 'We' : 'The customer'\} moved \$\{booking\.ref\} to /, 'and so does the push');
  assert.doesNotMatch(reconfirm, /[>`]The customer moved/, 'never "The customer moved" on an owner move');
  // The Easer inbox entry for the same notice says the same thing.
  const inbox = read('api/assembler/notifications.js');
  assert.match(inbox, /reschedule_easer_reconfirmation: notice\('Schedule changed', 'This job was moved\. Review the new time and accept the job\.'/, 'the inbox does not name who moved it');
  assert.doesNotMatch(inbox, /The customer moved/, 'never "The customer moved" for an owner move');
  // An open payment action is named, not "Refresh and try again".
  const gate = 'if (byOwner ? hasOpenPaymentAction(booking) : paymentOperationInFlight(booking)) {';
  assert.ok(src.includes(gate), 'an open payment action is refused by name');
  assert.ok(src.indexOf(gate) < src.indexOf("let rescheduleQuery = sb.from('bookings')"), 'before the write');
  assert.ok(!ownerCanMoveAppointment({ status: 'confirmed', financial_operation_key: 'k' }), 'and Move is not offered meanwhile');
}
console.log('PASS server: the owner moves a booking through the same route and rules; it never counts against the customer');

// Owner screen.
{
  const page = read('owner/index.html');
  // The server decides where the button shows (api/booking/list.js sends
  // owner_can_move); the page draws it from that field alone.
  assert.match(read('api/booking/list.js'), /booking\.owner_can_move = ownerCanMoveAppointment\(booking\);/, 'the server sends where a move is allowed');
  assert.ok(ownerCanMoveAppointment({ status: 'pending' }) && ownerCanMoveAppointment({ status: 'confirmed' }), 'pending and confirmed bookings can move');
  assert.ok(!ownerCanMoveAppointment({ status: 'confirmed', return_visit_required: true }), 'not while a return visit is open');
  assert.ok(!ownerCanMoveAppointment({ status: 'en_route' }) && !ownerCanMoveAppointment({ status: 'completed' }), 'not once the job is under way');
  assert.equal((page.match(/data-action="move-appointment"/g) || []).length, 1, 'one place draws the button');
  assert.ok((page.match(/if \(b\.owner_can_move\) btns\.push\(moveAppointmentButton\(\)\);/g) || []).length >= 1, 'the button shows where the server allows a move');
  assert.doesNotMatch(page, /\['pending','confirmed'\]\.includes\(b\.status\) && !b\.return_visit_required/, 'the page does not decide for itself');
  assert.match(page, /fetch\('\/api\/booking\/reschedule\?ref=' \+ encodeURIComponent\(moveBooking\.ref\), \{ headers: headers\(\) \}\)/, 'times and dates come from the server');
  assert.match(page, /body: JSON\.stringify\(\{ ref: pendingAction\.ref, date: newDate, time: newTime \}\),/);
  assert.match(page, /if \(!moveResponse\.ok\) throw new Error\(moveData\.error \|\| 'The appointment could not be moved\.'\);/, 'a refusal shows the server\'s reason');
  assert.match(page, /setReturnVisitFieldsVisible\(false\);\n\s*setMoveAppointmentFieldsVisible\(false\);/, 'the form resets with the others');
  assert.match(page, /<label class="modal-label" for="move-appointment-date">New date<\/label>/);
}
console.log('PASS owner screen: "Move to a New Time" picks from the server\'s times and dates and shows its reason on a refusal');
console.log('\nOwner move appointment tests passed.');

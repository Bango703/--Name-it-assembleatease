#!/usr/bin/env node
// Emails nobody needed, counted on one real booking.
//
// AAE-DVSNHXE4OO, 15-19 Sep 2026. The customer received six emails in five
// days. Two of them carried the identical subject "Your Easer is confirmed"
// 44 minutes apart, naming two different people, because the first Easer took
// the job and dropped it; nothing in the second email said anything had
// changed. The Easer side was worse: assign, release, assign again sent the
// same person the same "You've got a new job" email four times in ten hours.
//
// The owner's instruction was blunt: stop sending email that does not need to
// be sent. These tests hold that line.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildCustomerEaserEmail } from '../api/booking/accept-dispatch.js';

const booking = {
  id: 'b-1',
  ref: 'AAE-DVSNHXE4OO',
  customer_name: 'Lee Ann Nesloney',
  service: 'Outdoor & Playsets',
};
const common = {
  booking,
  appointmentDate: '2026-09-24',
  appointmentTime: '8:00 AM – 10:00 AM',
  appointmentDescription: 'your Outdoor & Playsets',
  manageUrl: 'https://www.assembleatease.com/track?ref=AAE-DVSNHXE4OO',
};

// ── 1. First time: the customer is told someone is coming ───────────────────
{
  const first = buildCustomerEaserEmail({ ...common, easerFirstName: 'Travis', easerChanged: false });
  assert.equal(first.subject, 'Your Easer is confirmed — AAE-DVSNHXE4OO');
  assert.match(first.html, /Your Easer is confirmed\./);
  assert.match(first.html, /good news/);
  assert.match(first.html, /Travis/);
}

// ── 2. Second time: it is a change, and says so ─────────────────────────────
{
  const second = buildCustomerEaserEmail({ ...common, easerFirstName: 'Phil', easerChanged: true });
  assert.equal(second.subject, 'Your Easer has changed — AAE-DVSNHXE4OO',
    'the second email must not repeat the first subject');
  assert.match(second.html, /Your Easer has changed\./);
  assert.match(second.html, /there is a change to your booking/);
  assert.match(second.html, /Phil/);
  assert.match(second.html, /Everything else stays the same/,
    'and must reassure, not alarm');
  assert.doesNotMatch(second.html, /good news/);
}

// ── 3. Both say the date the way a person reads it ──────────────────────────
for (const changed of [false, true]) {
  const email = buildCustomerEaserEmail({ ...common, easerFirstName: 'Phil', easerChanged: changed });
  assert.match(email.html, /Thursday, September 24, 2026/, 'the appointment date is written out');
  assert.doesNotMatch(email.html, /2026-09-24/, 'never the stored ISO date');
}

// ── 4. The sender asks the log whether we already told them ─────────────────
const acceptSource = await readFile(new URL('../api/booking/accept-dispatch.js', import.meta.url), 'utf8');
assert.match(acceptSource, /customerAlreadyToldOfEaser/, 'the change is decided from what was actually sent');
assert.match(acceptSource, /notification_log[\s\S]{0,260}job_accepted/,
  'by reading the notification log, not a second field that can drift');
assert.match(acceptSource, /easerChanged/, 'and passed into the one email builder');

// ── 5. The same Easer is not re-emailed for the same job within the hour ────
const assignSource = await readFile(new URL('../api/booking/assign.js', import.meta.url), 'utf8');
const assignmentMeta = assignSource.slice(
  assignSource.indexOf("notificationType: 'assignment_confirmation'") - 400,
  assignSource.indexOf("notificationType: 'assignment_confirmation'") + 200,
);
assert.doesNotMatch(assignmentMeta, /disableDedupe:\s*true/,
  'an identical assignment email inside the hour must not be forced through');
assert.match(assignmentMeta, /dedupeWindowMin:\s*60/, 'one hour, keyed on recipient and subject');
// Push is a different channel and still fires every time, so an Easer is never
// left unaware of a job they have been given (Rule 10).
assert.match(assignSource, /sendPushToUser\(assemblerId/, 'push still fires on every assignment');
const smsAssignment = assignSource.slice(assignSource.indexOf('const smsResult = await sendSms'), assignSource.indexOf('// Push notification'));
assert.match(smsAssignment, /dedupeWindowMin:\s*60/, 'the identical assignment SMS has the same one-hour repeat protection');

// ── 6. A second pro adds at most one customer email, and the owner can skip it ─
// The cap: no more than 3 customer emails before the visit on a crew job. The
// customer is emailed when the booking is confirmed and when the Easer is
// confirmed; the second-pro notice is the third, and the only customer email
// any crew action sends. Removing a helper and recording a pro's payout send the
// customer nothing.
{
  const harness = await import('./lib/owner-crew-harness.mjs');
  const { CONTRACTOR_AGREEMENT_VERSION } = await import('../api/_assembler-onboarding.js');
  const { default: crewHandler } = await import('../api/owner/crew.js');
  const { withCrewStandIn, ownerRequest, captureResponse, IDS, readyEaser } = harness;
  const crewState = () => ({
    bookings: [{
      id: IDS.booking, ref: 'AAE-VOLUME', status: 'confirmed', assembler_id: IDS.lead, assembler_name: 'Lead Pro',
      assembler_accepted_at: '2026-12-20T00:00:00Z', total_price: 28000, amount_charged: null, tax_amount: 2134,
      easer_fee_pct_snapshot: 30, payout_status: null, financial_operation_key: null, service: 'Outdoor & Playsets',
      date: '2026-12-30', time: '9:00 AM', customer_name: 'Pat Customer', customer_email: 'pat@example.test',
    }],
    profiles: [readyEaser(IDS.helper, { contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION })],
    booking_crew: [], booking_change_orders: [],
  });
  const rpcs = {
    add_booking_crew_member: body => [{ out_crew_id: 'c1', out_headcount: 2, out_total_due: body.p_pool_cents, out_pool_cents: body.p_pool_cents }],
    remove_booking_crew_member: () => [{ out_freed_cents: 9053, out_headcount: 0 }],
  };
  const customerEmails = async (body) => {
    const res = captureResponse();
    const { seen } = await withCrewStandIn(crewState(), rpcs, () => crewHandler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, ...body }), res));
    return seen.notifications.filter(n => n.recipient_type === 'customer');
  };
  const allocations = [{ easerId: IDS.lead, dueCents: 9053 }, { easerId: IDS.helper, dueCents: 9053 }];
  const added = await customerEmails({ action: 'add', allocations });
  assert.equal(added.length, 1, 'adding a second pro sends the customer one email');
  assert.equal(added[0].notification_type, 'crew_added');
  assert.equal((await customerEmails({ action: 'add', allocations, notifyCustomer: false })).length, 0,
    'and none when the owner has already told them');
  assert.equal((await customerEmails({ action: 'remove', reason: 'not needed' })).length, 0, 'removing a helper emails the customer nothing');

  const crewSource = await readFile(new URL('../api/owner/crew.js', import.meta.url), 'utf8');
  assert.equal((crewSource.match(/recipientType: 'customer'/g) || []).length, 1, 'the crew path has one customer email');
  const payoutSource = await readFile(new URL('../api/owner/_crew-payout.js', import.meta.url), 'utf8');
  assert.doesNotMatch(payoutSource, /recipientType: 'customer'/, 'recording a pro\'s payout emails the customer nothing');

  // The whole sequence before the visit, counted send by send: the booking is
  // confirmed (one email, keyed per booking, whichever of the confirmation
  // page and the Stripe notice arrives first), the Easer is confirmed (one),
  // and the second pro joins (one, driven above). Each sendEmail call that
  // names the customer is counted; texts are not emails.
  const customerEmailSends = (src) => {
    const out = [];
    for (let i = src.indexOf('sendEmail({'); i >= 0; i = src.indexOf('sendEmail({', i + 1)) {
      let depth = 0; let j = i + 'sendEmail'.length;
      for (; j < src.length; j++) {
        if (src[j] === '(') depth++;
        else if (src[j] === ')' && --depth === 0) break;
      }
      const call = src.slice(i, j);
      if (/recipientType: 'customer'/.test(call)) out.push(/notificationType: '([a-z_]+)'/.exec(call)?.[1] || null);
    }
    return out;
  };
  const read = async rel => (await readFile(new URL(`../${rel}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const confirmedPage = customerEmailSends(await read('api/booking-confirmed.js'));
  assert.deepEqual(confirmedPage, ['booking_confirmed'], 'the confirmation page sends the customer one email');
  const confirmedSource = await read('api/booking-confirmed.js');
  const webhookSource = await read('api/assembler/stripe-webhook.js');
  const key = 'notificationKey: `booking_confirmed:${bookingId}:customer`';
  assert.ok(confirmedSource.includes(key) && webhookSource.includes(key), 'the page and the Stripe notice share one key, so only one confirmation is sent');
  const accepted = customerEmailSends(await read('api/booking/accept-dispatch.js'));
  assert.deepEqual(accepted, ['job_accepted'], 'the Easer accepting sends the customer one email');
  const crewSends = customerEmailSends(crewSource.replace(/\r\n/g, '\n'));
  assert.deepEqual(crewSends, ['crew_added'], 'the crew path sends the customer one email');
  const sequence = [...confirmedPage, ...accepted, ...added.map(n => n.notification_type)];
  assert.ok(sequence.length <= 3, `no more than 3 customer emails before the visit on a crew job (got ${sequence.join(', ')})`);
}

console.log('Notification volume tests: PASS');

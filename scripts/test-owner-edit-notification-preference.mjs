import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { appointmentTimestampMs, formatAppointmentDate } from '../api/booking/_appt-date.js';
import { validateBookingWindowDate } from '../api/booking/_booking-window.js';
import { loadEaserJobExtras } from '../api/booking/_easer-job-extras.js';
import { parseServiceLocation } from '../api/_booking-location.js';
import { isQuoteAwaitingPrice } from '../api/booking/_quote-state.js';
import { ownerScheduleEditLock } from '../api/owner/_schedule-edit-lock.js';
import { ARRIVAL_FIX_RESET } from '../api/_geocode.js';

// Execute the production handler with isolated persistence and notification
// boundaries. No environment file, network, live write, or delivery is used.
const source = (await readFile(new URL('../api/owner/edit-booking.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')
  .replace('export default async function', 'async function');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const initialBooking = overrides => ({
  id: 'booking-1', ref: 'AAE-TEST', source: 'website', status: 'confirmed',
  customer_name: 'Customer Test', customer_email: 'customer@example.test',
  date: '2026-10-01', time: '10:00 AM', address: '100 Test Street, Austin, TX 78701', service: 'Furniture assembly',
  payment_status: 'pending', total_price: 10000, reminder_sent: true,
  assembler_id: 'easer-1', assembler_accepted_at: '2026-09-28T10:00:00Z',
  assigned_at: '2026-09-27T10:00:00Z', assignment_token: 'old-token',
  dispatch_status: 'accepted', dispatch_attempt: 2, dispatch_token: 'old-dispatch-token',
  dispatch_paused: false, needs_manual_dispatch: false, ...overrides,
});

async function fixture(overrides = {}, options = {}) {
  const rows = { bookings: [initialBooking(overrides)], profiles: [{ id: 'easer-1', email: 'easer@example.test', full_name: 'Easer Test' }],
    dispatch_offers: [{ booking_id: 'booking-1', offer_status: 'sent' }], quote_price_offers: options.quoteOffers || [] };
  const messages = [], queued = [], activities = [], writes = [];
  const sb = { from(table) {
    const predicates = [];
    let patch, single = false;
    const query = {
      select() { return query; },
      eq(column, value) { predicates.push(row => row[column] === value); return query; },
      is(column, value) { predicates.push(row => row[column] == value); return query; },
      in(column, values) { predicates.push(row => values.includes(row[column])); return query; },
      update(value) { patch = value; return query; },
      single() { single = true; return query; },
      maybeSingle() { single = true; return query; },
      then(resolve, reject) {
        return Promise.resolve().then(() => {
          if (table === 'bookings' && patch && options.saveFails) return { data: null, error: { message: 'Save failed' } };
          if (table === 'bookings' && patch && options.saveConflict) return { data: [], error: null };
          if (table === 'dispatch_offers' && patch && options.cleanupFails) return { data: null, error: { message: 'Cleanup failed' } };
          const matches = rows[table].filter(row => predicates.every(test => test(row)));
          if (patch) { writes.push({ table, patch: structuredClone(patch) }); matches.forEach(row => Object.assign(row, patch)); }
          return { data: structuredClone(single ? matches[0] || null : matches), error: null };
        }).then(resolve, reject);
      },
    };
    return query;
  } };
  const dependencies = {
    randomUUID: () => 'new-assignment-token', getSupabase: () => sb, verifyOwner: () => options.authorized !== false,
    sendEmail: async message => {
      messages.push(message);
      const outcome = options[`${message.meta.recipientType}Outcome`] || { ok: true };
      if (outcome instanceof Error) throw outcome;
      if (outcome.deferred || outcome.retryScheduled) queued.push(message);
      return outcome;
    },
    buildStatusEmail: input => `<h1>${input.headline}</h1>${input.bodyHtml}`,
    ownerEmail: () => 'owner@example.test', esc: value => String(value ?? ''), formatAddress: value => value,
    logActivity: async (_sb, input) => activities.push(input), appointmentTimestampMs, formatAppointmentDate, validateBookingWindowDate, parseServiceLocation, isQuoteAwaitingPrice, ownerScheduleEditLock, ARRIVAL_FIX_RESET,
    console: { log() {}, error() {} },
  };
  const handler = await new AsyncFunction(...Object.keys(dependencies), `${source}\nreturn handler;`)(...Object.values(dependencies));
  return { rows, messages, queued, activities, writes, async run(body, method = 'POST') {
    const response = { status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await handler({ method, body: { bookingId: 'booking-1', ...body } }, response);
    return response;
  } };
}
const recipients = f => f.messages.map(message => message.meta.recipientType);

// Contract invariants 6 and 8 (owner, 2026-11-13): a quote's scope changes,
// so Easer prices for the old scope close and a sent quote link stops working.
{
  const quoteBase = { status: 'pending', payment_status: 'not_required', payment_method_type: 'card', total_price: 0,
    assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null,
    address: '100 Congress Ave, Austin, TX 78701', service_zip: '78701', service_city: 'Austin', service_state: 'TX',
    quote_offers_requested_at: '2026-11-13T10:00:00Z', quote_offer_scope: 'Build a gazebo', selected_quote_offer_id: null, preferred_easer_ids: null };
  const offers = [
    { id: 'o1', booking_id: 'booking-1', status: 'submitted' }, { id: 'o2', booking_id: 'booking-1', status: 'invited' },
    { id: 'o3', booking_id: 'booking-1', status: 'withdrawn' },
  ];
  const f = await fixture(quoteBase, { quoteOffers: offers });
  const result = await f.run({ address: '200 Lavaca St, Austin, TX 78701', notifyCustomer: false });
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(result.body.quoteOffersClosed, 2);
  const patch = f.writes.find(w => w.table === 'bookings').patch;
  assert.equal(patch.quote_offers_requested_at, null);
  assert.equal(patch.quote_offer_scope, null);
  assert.deepEqual(f.rows.quote_price_offers.map(o => o.status), ['closed', 'closed', 'withdrawn']);
  assert.ok(f.activities.some(a => a.eventType === 'quote_offers_closed_scope_changed'));

  // A date-only move is not a scope change: prices stay open.
  const moved = await fixture(quoteBase, { quoteOffers: [{ id: 'o1', booking_id: 'booking-1', status: 'submitted' }] });
  const moveResult = await moved.run({ date: '2026-11-21', notifyCustomer: false });
  assert.equal(moveResult.body.quoteOffersClosed, 0);
  assert.equal(moved.rows.quote_price_offers[0].status, 'submitted');

  // A quote already sent: its link stops working until the owner resends it.
  const sent = await fixture({ ...quoteBase, payment_status: 'quote_pending_approval', quote_token_hash: 'old-hash', quote_amount_cents: 46394 });
  const sentResult = await sent.run({ details: 'Build a larger gazebo', notifyCustomer: false });
  assert.equal(sentResult.code, 200, JSON.stringify(sentResult.body));
  assert.equal(sentResult.body.quoteResendRequired, true);
  assert.equal(sent.writes.find(w => w.table === 'bookings').patch.quote_token_hash, null);
}

// Found in the live test of AAE-DMA4UGNPV2 (2026-11-13): a custom quote
// waiting for a price (payment_status 'not_required', card at approval) was
// locked as if paid, so its address could not be corrected before pricing.
{
  const quote = await fixture({ status: 'pending', payment_status: 'not_required', payment_method_type: 'card', total_price: 0,
    assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null,
    address: '7906 Headwaters Trail, 4101', service_zip: '78254', service_city: 'San Antonio', service_state: 'TX' });
  const edited = await quote.run({ address: '100 Congress Ave, Austin, TX 78701', notifyCustomer: false });
  assert.equal(edited.code, 200, JSON.stringify(edited.body));
  assert.equal(quote.writes.find(w => w.table === 'bookings').patch.service_zip, '78701');
  const sent = await (await fixture({ status: 'pending', payment_status: 'quote_authorization_pending', payment_method_type: 'card', stripe_payment_intent_id: 'pi_1',
    assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null })).run({ address: '100 Congress Ave, Austin, TX 78701' });
  assert.equal(sent.code, 409, 'a quote mid-approval stays locked');
}

// Found in the live test of AAE-DMA4UGNPV2 (2026-11-13): an edited address
// left the stored ZIP behind, and dispatch places a job by the stored ZIP.
{
  const moved = await fixture({ assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null,
    address: '7906 Headwaters Trail, 4101', service_zip: '78254', service_city: 'San Antonio', service_state: 'TX' });
  const ok = await moved.run({ address: '4101 Headwaters Trail, Austin, TX 78746' });
  assert.equal(ok.code, 200);
  const write = moved.writes.find(w => w.table === 'bookings');
  assert.deepEqual([write.patch.service_zip, write.patch.service_city, write.patch.service_state], ['78746', 'Austin', 'TX']);
  const refused = await (await fixture({ assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null, service_zip: '78701' }))
    .run({ address: '12 Somewhere Lane' });
  assert.equal(refused.code, 400);
  assert.equal(refused.body.code, 'ADDRESS_ZIP_REQUIRED');
}

const unassigned = { assembler_id: null, assembler_accepted_at: null, assigned_at: null, assignment_token: null, dispatch_status: null };
// Owner, 2026-11-09: a move from the dashboard left no record of the old
// time, so nobody could tell what the appointment had been. The log keeps both.
{
  const f = await fixture();
  const result = await f.run({ date: '2026-10-02', time: '1:00 PM - 3:00 PM', notifyCustomer: false });
  assert.equal(result.code, 200);
  const log = f.activities.find(a => a.eventType === 'owner_booking_updated');
  assert.deepEqual([log.metadata.oldDate, log.metadata.oldTime, log.metadata.newDate, log.metadata.newTime], ['2026-10-01', '10:00 AM', '2026-10-02', '1:00 PM - 3:00 PM']);
  assert.equal(log.description, 'Owner moved booking AAE-TEST from 2026-10-01 10:00 AM to 2026-10-02 1:00 PM - 3:00 PM and reset schedule dispatch state');
  const details = await fixture(unassigned);
  await details.run({ address: '200 Test Street, Austin, TX 78701' });
  const detailsLog = details.activities.find(a => a.eventType === 'owner_booking_updated');
  assert.equal(detailsLog.metadata.oldDate, undefined, 'no schedule change, no old time recorded');
}

// The Easer's job card shows where an owner move came from, as it already did
// for a customer reschedule; the latest move wins.
{
  const logs = [
    { booking_id: 'booking-1', event_type: 'owner_booking_updated', created_at: '2026-11-08T17:51:00Z', metadata: { oldDate: '2026-11-06', oldTime: '8:00 AM - 10:00 AM', newDate: '2026-11-14', newTime: '9:00 AM - 11:00 AM' } },
    { booking_id: 'booking-1', event_type: 'owner_booking_updated', created_at: '2026-11-07T10:00:00Z', metadata: { updates: ['details'] } },
    { booking_id: 'booking-1', event_type: 'rescheduled', created_at: '2026-11-01T10:00:00Z', metadata: { oldDate: '2026-11-03', oldTime: '1:00 PM' } },
  ];
  const sb = { from(table) {
    const q = { select: () => q, in: () => q, eq: () => q, is: () => q, order: () => q, limit: () => q, gte: () => q,
      then(resolve) { return Promise.resolve({ data: table === 'activity_logs' ? logs : [], error: null }).then(resolve); } };
    return q;
  } };
  const extras = await loadEaserJobExtras(sb, [{ id: 'booking-1' }], 'easer-1', Date.parse('2026-11-09T12:00:00Z'));
  assert.deepEqual(extras.get('booking-1').previousSlot, { date: '2026-11-06', time: '8:00 AM - 10:00 AM', changedAt: '2026-11-08T17:51:00Z' });
}


// An explicit false blocks every customer notification entry point, including
// the shared sender's queue, while the Easer must still accept a new schedule.
for (const patch of [{ date: '2026-10-02' }, { time: '1:00 PM' }, { date: '2026-10-02', time: '1:00 PM' }]) {
  const f = await fixture({}, { customerOutcome: { ok: false, deferred: true }, easerOutcome: { ok: false, deferred: true } });
  const result = await f.run({ ...patch, notifyCustomer: false });
  assert.equal(result.code, 200); assert.equal(result.body.ok, true);
  assert.equal(result.body.easerReconfirmationRequired, true);
  assert.deepEqual(recipients(f), ['easer']);
  assert.deepEqual(f.queued.map(message => message.meta.recipientType), ['easer']);
  assert.ok(result.body.notificationFailures.every(failure => failure.recipient !== 'customer'));
  assert.equal(f.rows.bookings[0].assembler_accepted_at, null);
  assert.equal(f.rows.bookings[0].assignment_token, 'new-assignment-token');
  assert.equal(f.rows.bookings[0].dispatch_status, 'reconfirmation_required');
  assert.equal(f.rows.bookings[0].dispatch_paused, true);
  assert.equal(f.rows.bookings[0].dispatch_attempt, 3);
  assert.equal(f.rows.bookings[0].reminder_sent, false);
  assert.equal(f.rows.dispatch_offers[0].offer_status, 'cancelled');
  assert.match(f.messages[0].html, /token=new-assignment-token/);
}

for (const preference of [false, true, undefined]) {
  for (const patch of [{ date: '2026-10-02' }, { address: '200 Test Street, Austin, TX 78701' }, { service: 'TV mounting' }]) {
    const f = await fixture(unassigned);
    const body = { ...patch, ...(preference === undefined ? {} : { notifyCustomer: preference }) };
    const result = await f.run(body);
    assert.equal(result.code, 200);
    const expected = preference === true || (preference === undefined && Boolean(patch.date));
    assert.deepEqual(recipients(f), expected ? ['customer'] : [], `preference ${preference}, ${Object.keys(patch)[0]}`);
    assert.equal(result.body.easerReconfirmationRequired, false);
    if (expected) assert.equal(f.messages[0].meta.notificationType, 'owner_booking_update_customer');
  }

  const assigned = await fixture();
  const scheduled = await assigned.run({ date: '2026-10-02', ...(preference === undefined ? {} : { notifyCustomer: preference }) });
  assert.equal(scheduled.code, 200);
  assert.deepEqual(recipients(assigned), preference === false ? ['easer'] : ['customer', 'easer']);

  const missingEmail = await fixture({ customer_email: null });
  const missingResult = await missingEmail.run({ date: '2026-10-02', ...(preference === undefined ? {} : { notifyCustomer: preference }) });
  assert.deepEqual(recipients(missingEmail), ['easer']);
  assert.deepEqual(missingResult.body.notificationFailures, preference === false ? [] : [{ recipient: 'customer', error: 'Customer email is missing' }]);

  const noop = await fixture();
  const noopResult = await noop.run({ date: '2026-10-01', time: '10:00 AM', ...(preference === undefined ? {} : { notifyCustomer: preference }) });
  assert.equal(noopResult.code, 200); assert.equal(noopResult.body.easerReconfirmationRequired, false);
  assert.deepEqual(noop.messages, []); assert.deepEqual(noopResult.body.notificationFailures, []);
  assert.equal(noop.rows.bookings[0].assignment_token, 'old-token');
  assert.equal(noop.rows.dispatch_offers[0].offer_status, 'sent');
}

for (const preference of [false, true]) {
  for (const options of [{ saveFails: true }, { saveConflict: true }]) {
    const f = await fixture({}, options);
    const result = await f.run({ date: '2026-10-02', notifyCustomer: preference });
    assert.equal(result.code, 409); assert.deepEqual(f.messages, []); assert.deepEqual(f.queued, []);
    assert.deepEqual(f.activities, []); assert.deepEqual(f.writes, []);
    assert.equal(f.rows.bookings[0].date, '2026-10-01');
  }
}

for (const customerOutcome of [{ ok: false, error: 'Rejected' }, new Error('Provider unavailable'), { ok: false, deferred: true }]) {
  const f = await fixture({}, { customerOutcome });
  const result = await f.run({ date: '2026-10-02', notifyCustomer: true });
  assert.equal(result.code, 200); assert.equal(result.body.ok, true);
  assert.equal(f.rows.bookings[0].date, '2026-10-02');
  assert.deepEqual(recipients(f), ['customer', 'easer']);
  assert.deepEqual(result.body.notificationFailures.map(failure => failure.recipient), ['customer']);
  assert.equal(f.activities.at(-1).eventType, 'owner_booking_update_notification_failed');
}

{
  const f = await fixture({}, { customerOutcome: new Error('Must not be reached'), easerOutcome: new Error('Easer provider unavailable'), cleanupFails: true });
  const result = await f.run({ date: '2026-10-02', notifyCustomer: false });
  assert.equal(result.code, 200); assert.equal(result.body.ok, true);
  assert.deepEqual(recipients(f), ['easer']);
  assert.deepEqual(result.body.notificationFailures.map(failure => failure.recipient), ['easer', 'dispatch']);
  assert.equal(f.rows.bookings[0].date, '2026-10-02');
}
{
  const f = await fixture({ source: 'owner_manual', status: 'completed' });
  const result = await f.run({ date: '2026-10-02', notifyCustomer: true });
  assert.equal(result.code, 200); assert.equal(result.body.recordOnlyOwnerManual, true);
  assert.deepEqual(f.messages, []); assert.equal(result.body.easerReconfirmationRequired, false);
}
{
  const f = await fixture();
  assert.equal((await f.run({ notifyCustomer: true })).code, 400);
  assert.equal((await f.run({ date: '2026-10-02' }, 'GET')).code, 405);
  assert.deepEqual(f.messages, []); assert.deepEqual(f.writes, []);
  const unauthorized = await fixture({}, { authorized: false });
  assert.equal((await unauthorized.run({ date: '2026-10-02', notifyCustomer: true })).code, 401);
  assert.deepEqual(unauthorized.messages, []); assert.deepEqual(unauthorized.writes, []);
}

console.log('PASS: owner edit respects customer notification preference without bypassing Easer reconfirmation or save safety');

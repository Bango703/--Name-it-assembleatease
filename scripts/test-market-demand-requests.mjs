#!/usr/bin/env node
// Market Demand counts a person who asked once, and only if they are real.
//
// Owner, 2026-12-11, looking at the Dallas map: two brown "Not booked" dots.
// One was the owner's own test from June. The other was a started quote shown
// beside the booking it became. Statewide, all 11 requests were false.
import assert from 'node:assert/strict';
import { splitMarketRequests } from '../api/owner/market-demand.js';

const refs = rows => rows.map(row => row.request_ref).sort();

const bookings = [
  { id: 'b-real', customer_email: 'Brenda@Example.com', is_test_booking: false },
  { id: 'b-test', customer_email: 'owner@example.com', is_test_booking: true },
  { id: 'b-mixed-test', customer_email: 'mixed@example.com', is_test_booking: true },
  { id: 'b-mixed-real', customer_email: 'mixed@example.com', is_test_booking: false },
];
const request = (request_ref, over = {}) => ({
  request_ref, source: 'locations_page', status: 'new', customer_name: 'Pat Jones',
  customer_email: `${request_ref}@example.com`, converted_booking_id: null, ...over,
});

const { open, booked, excluded } = splitMarketRequests([
  // Became a booking: the booking is the demand.
  request('quote-sent', { source: 'quote_started', status: 'converted', customer_email: 'brenda@example.com' }),
  request('linked', { status: 'converted', converted_booking_id: 'b-real' }),
  request('linked-to-test', { status: 'converted', converted_booking_id: 'b-test' }),
  // Not demand.
  request('owner-test', { source: 'booking_out_of_market', customer_email: ' OWNER@example.com ' }),
  request('spam-closed', { status: 'closed', customer_name: 'ZGLdcjwSkYfOzsVBeRI' }),
  // Real demand with no booking.
  request('quote-abandoned', { source: 'quote_started', status: 'new' }),
  request('out-of-area', { source: 'booking_out_of_market' }),
  request('closed-person', { status: 'closed', customer_name: 'Christopher McAllister-DeLaCruz' }),
  request('spam-not-closed', { customer_name: 'ZGLdcjwSkYfOzsVBeRI' }),
  request('tests-and-books', { customer_email: 'mixed@example.com' }),
  request('marked-converted-by-hand', { status: 'converted' }),
  request('no-email', { customer_email: null }),
], bookings);

assert.deepEqual(refs(booked), ['linked', 'linked-to-test', 'quote-sent'],
  'A request that became a booking is counted once, as the booking.');
assert.deepEqual(refs(excluded), ['owner-test', 'spam-closed'],
  'An owner test and spam the owner closed are not demand.');
assert.deepEqual(refs(open), ['closed-person', 'marked-converted-by-hand', 'no-email', 'out-of-area', 'quote-abandoned', 'spam-not-closed', 'tests-and-books'],
  'Every real person without a booking stays counted: a real name is never called spam, and one real booking keeps an email.');

// A booking with no email must not make every request without one a test.
const blank = splitMarketRequests([request('blank', { customer_email: '' })], [{ id: 'x', customer_email: null, is_test_booking: true }]);
assert.deepEqual(refs(blank.open), ['blank'], 'A missing email is not a test identity.');

// A database without is_test_booking keeps everything.
assert.deepEqual(refs(splitMarketRequests([request('legacy')], [{ id: 'y', customer_email: 'legacy@example.com' }]).open), ['legacy']);

console.log('PASS market demand requests: bookings counted once, owner tests and closed spam left out, real people kept.');

// Shared by scripts/test-review-attempts-visible.mjs and
// scripts/test-review-crew-credit.mjs: runs the review handlers offline with
// the in-memory Supabase (scripts/lib/fake-supabase.mjs), real rule modules,
// and stubs for everything that would reach a person or the network.
// Every name below is invented; nothing here is a real customer or Easer.
import { readFileSync } from 'node:fs';
import { createFakeSupabase } from './fake-supabase.mjs';

process.env.GUEST_ACCESS_TOKEN_SECRET ||= 'review-harness-secret-that-is-long-enough-0123456789';
process.env.SENTRY_DSN = 'off';
delete process.env.VERCEL_ENV;
// Nothing in these tests may reach the network.
globalThis.fetch = async () => { throw new Error('network is off in review tests'); };

export const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** Loads a handler file with its imports replaced by the given dependencies. */
export function loadHandler(path, dependencies, exports = 'handler') {
  const source = read(path)
    .replace(/^﻿/, '')
    .replace(/^import [\s\S]*?;\n/gm, '')
    .replace(/export default async function/g, 'async function')
    .replace(/export async function/g, 'async function')
    .replace(/export function/g, 'function')
    .replace(/export const/g, 'const');
  return new AsyncFunction(...Object.keys(dependencies), `${source}\nreturn {${exports}};`)(...Object.values(dependencies));
}

export const response = () => ({
  statusCode: 200, body: null, headers: {},
  status(value) { this.statusCode = value; return this; },
  json(value) { this.body = value; return this; },
  setHeader(name, value) { this.headers[name] = value; },
});

export const DAY = 86400000;
export const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// The shape of a reviews row in production (2026-12-24): no assembler_id;
// the Easer comes through the booking.
export function reviewRow(overrides = {}) {
  return {
    id: uuid(900), booking_id: uuid(1), customer_name: 'Pat Testcustomer', service: 'Furniture Assembly',
    rating: 5, body: '', approved: true, featured: false, created_at: '2026-12-21T10:10:00Z',
    ...overrides,
  };
}

export function bookingRow(overrides = {}) {
  return {
    id: uuid(1), ref: 'AAE-FIXTURE01', service: 'Furniture Assembly', status: 'completed',
    customer_name: 'Pat Testcustomer', customer_email: 'pat.testcustomer@example.test', customer_phone: '5125550199',
    customer_id: null, assembler_id: uuid(101), assembler_name: 'Casey Fixture', assembler_accepted_at: '2026-12-15T12:00:00Z',
    completed_at: '2026-12-16T18:00:00Z', review_requested_at: null, review_request_count: 0,
    is_test_booking: false, return_visit_required: false, payout_paused_at: null, stripe_dispute_hold: false, damage_review_status: null,
    source: 'website', payment_status: 'captured', job_started_at: null, evidence_requested_at: null,
    ...overrides,
  };
}

export function crewRow(overrides = {}) {
  return {
    id: uuid(700), booking_id: uuid(1), easer_id: uuid(102), role: 'helper', due_cents: 10000, fee_pct_snapshot: 30,
    funded_from: 'labor_pool', payout_status: 'owed', added_by: 'owner', added_reason: 'two-pro job',
    added_at: '2026-12-15T12:00:00Z', removed_at: null, removed_reason: null,
    ...overrides,
  };
}

/** A fake database with operational_events' UNIQUE (request_id, event_type) and reviews' one per booking. */
export function reviewDatabase(tables = {}, options = {}) {
  return createFakeSupabase({
    tables: { bookings: [], reviews: [], booking_crew: [], profiles: [], operational_events: [], operations_cases: [], notification_log: [], email_suppressions: [], review_reward_codes: [], contact_blocks: [], ...tables },
    unique: { operational_events: [['request_id', 'event_type']], reviews: [['booking_id']], review_reward_codes: [['booking_id']], ...(options.unique || {}) },
    ...options,
  });
}

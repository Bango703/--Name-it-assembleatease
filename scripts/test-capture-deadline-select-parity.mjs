#!/usr/bin/env node
// Every reader of a payment's capture deadline selects the columns it reads.
//
// A Klarna payment has no deadline recorded by Stripe; it is DERIVED from
// payment_authorized_at (api/booking/_authorization-window.js,
// klarnaCaptureDeadlineMs). captureDeadlineMs reads the fields off whatever row
// it is handed, so a query that leaves payment_authorized_at out does not fail:
// it silently computes "deadline unknown" for every Klarna booking. That is the
// same class as the Live Ops readiness alerts of 2026-09-22
// (scripts/test-readiness-select-parity.mjs): a field missing from a select
// reads as a fact about every row.
//
// The test finds every server file that calls a deadline reader, and fails
// until that file's booking query is listed here and selects '*' or every
// column in CAPTURE_DEADLINE_FIELDS.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPTURE_DEADLINE_FIELDS } from '../api/booking/_authorization-window.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = async (file) => (await readFile(join(ROOT, file), 'utf8')).replace(/^﻿/, '').replace(/\r\n/g, '\n');

async function jsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

// The functions that read a capture deadline off a booking row.
const READERS = /\b(captureDeadlineMs|klarnaCaptureDeadlineMs|evaluateAuthorizationWindow|needsAuthorizationRenewal|authorizationReadinessLabel|reschedulePaymentConflict|rescheduleDateBounds|klarnaCoveredLastDate)\s*\(/;
// Where they are defined, and nothing more.
const DEFINITIONS = new Set(['api/booking/_authorization-window.js']);

const allBookingSelects = (src) => [...src.matchAll(/\.from\('bookings'\)\s*\.select\('([^']*)'\)/g)].map(m => m[1]);
const one = (re) => (src) => {
  const match = src.match(re);
  return match ? [match[1]] : [];
};

// file -> the select(s) that feed its deadline readers.
const FEEDS = {
  'api/booking/reschedule.js': allBookingSelects,
  'api/booking/time-proposal.js': one(/\.select\('(id, ref, service, status, date, time, payment_status[^']*)'\)/),
  'api/booking/track.js': one(/\.from\('bookings'\)\s*\.select\('([^']*)'\)\s*\.eq\('ref'/),
  'api/booking/easer-status.js': one(/\.from\('bookings'\)\.select\('([^']*)'\)\.eq\('id', bookingId\)\.single\(\)/),
  'api/owner/schedule-return-visit.js': one(/\.from\('bookings'\)\s*\.select\('(id, ref, source, status, payment_status[^']*)'\)/),
  'api/owner/live-ops.js': one(/const bookingProjection = '([^']+)'/),
  'api/cron/reauth-payments.js': one(/const page = await sb\.from\('bookings'\)\.select\('([^']*)'\)/),
};

const readers = [];
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  if (DEFINITIONS.has(rel)) continue;
  const src = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  // Calls only, not the import line or a comment naming the function.
  const code = src.replace(/^\s*import[\s\S]*?;$/gm, '').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (READERS.test(code)) readers.push(rel);
}

const failures = [];
for (const rel of readers) {
  if (!FEEDS[rel]) {
    failures.push(`${rel} reads a capture deadline but is not listed here: add the booking query that feeds it`);
    continue;
  }
  const selects = FEEDS[rel](await read(rel));
  if (!selects.length) {
    failures.push(`${rel}: the booking query that feeds the deadline reader was not found (update this test with it)`);
    continue;
  }
  for (const select of selects) {
    if (select.trim() === '*') continue;
    const columns = select.split(',').map(c => c.trim());
    for (const field of CAPTURE_DEADLINE_FIELDS) {
      if (!columns.includes(field)) failures.push(`${rel} selects "${select.slice(0, 60)}..." without ${field}`);
    }
  }
}
for (const rel of Object.keys(FEEDS)) {
  if (!readers.includes(rel)) failures.push(`${rel} is listed but no longer reads a capture deadline: remove it here`);
}

// The guard itself must see the readers it is meant to protect.
for (const known of ['api/booking/reschedule.js', 'api/booking/time-proposal.js', 'api/booking/easer-status.js', 'api/owner/live-ops.js']) {
  assert.ok(readers.includes(known), `${known} must be found as a deadline reader`);
}
assert.deepEqual(failures, [], failures.join('\n'));
console.log(`PASS capture deadline select parity: ${readers.length} server files read a payment deadline, and every booking query feeding them selects ${CAPTURE_DEADLINE_FIELDS.join(', ')} (or *).`);

#!/usr/bin/env node

/**
 * The platform must tell the owner what it already knows is broken.
 *
 * Three separate outages in one day were recorded with their exact cause and
 * surfaced nowhere:
 *
 *   notification_audit_failed  x5   "Could not find the 'provider_accepted_at'
 *                                    column of 'notification_log'"
 *                                   -> 12 hours of delivered mail logged as unsent
 *   financial_event_audit      failed  "no valid server-priced booking total"
 *                                   -> a refund that never reached the books
 *   assignment threw after committing -> Easer assigned, no email, owner shown 500
 *
 * Every one was found by hand, hours or months late. The data was always there.
 * Nothing read it back.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { collapseFailureAttempts, isShownAsEaserPayAlert } from '../api/owner/live-ops.js';

const api = await fs.readFile(new URL('../api/owner/live-ops.js', import.meta.url), 'utf8');
const ui = await fs.readFile(new URL('../owner/index.html', import.meta.url), 'utf8');

const collapsed = collapseFailureAttempts([
  { at: '2026-09-01T11:00:00.000Z', kind: 'transfer_attempt', bookingId: 'booking-1', detail: 'same lock' },
  { at: '2026-09-01T10:00:00.000Z', kind: 'transfer_attempt', bookingId: 'booking-1', detail: 'same lock' },
  { at: '2026-09-01T09:00:00.000Z', kind: 'transfer_attempt', bookingId: 'booking-2', detail: 'same lock' },
]);
assert.equal(collapsed.length, 2, 'retries for one booking must be one incident');
assert.equal(collapsed[0].attempts, 2, 'the owner must retain the retry count');
assert.equal(collapsed[0].at, '2026-09-01T11:00:00.000Z', 'incident recency must use the newest attempt');
assert.match(ui, /r\.attempts > 1[\s\S]*attempts/, 'the dashboard must label repeated attempts');

// ── The server reads its own failure records ────────────────────────────────
{
  assert.ok(/loadSelfDiagnosedFailures/.test(api), 'Live Ops must gather self-diagnosed failures');
  assert.ok(/from\('financial_event_audit'\)[\s\S]{0,200}\.eq\('status', 'failed'\)/.test(api),
    'failed financial events must be read back — a refund that never reconciled lives here');
  for (const kind of ['notification_audit_failed', 'dispatch_notification_failed', 'acceptance_notification_failed']) {
    assert.ok(api.includes(kind), `${kind} must be surfaced`);
  }
  assert.ok(/selfDiagnosed,/.test(api), 'the findings must ship in the Live Ops payload');
  assert.ok((api.match(/\.limit\(100\)/g) || []).length >= 2,
    'duplicate retries must not crowd distinct incidents out of the database read');
  assert.ok((api.match(/collapseFailureAttempts[\s\S]{0,500}\.slice\(0, 20\)/g) || []).length >= 2,
    'the owner payload must be capped after retries are collapsed');
  console.log('PASS the server reads back the failures it already recorded');
}

// ── Diagnostics can never break the dashboard ───────────────────────────────
{
  const fn = api.slice(api.indexOf('async function loadSelfDiagnosedFailures'));
  const body = fn.slice(0, fn.indexOf('\nexport default'));
  assert.equal((body.match(/catch \(err\)/g) || []).length, 2,
    'both lookups must be individually caught — one failing must not lose the other');
  assert.ok(!/throw /.test(body), 'the gatherer must never throw');
  assert.ok(/try \{ renderSelfDiagnosed\(d\); \} catch/.test(ui),
    'the renderer must be wrapped — a diagnostics panel must never blank Live Ops');
  console.log('PASS a failing diagnostics lookup can never take down the dashboard');
}

// ── It shows the real cause, and stays quiet when healthy ───────────────────
{
  assert.ok(/r\.error \|\| 'no reason recorded'/.test(api),
    "the server's own error text must be passed through, not replaced with something generic");
  assert.ok(/emailLogError \|\| r\.metadata\?\.pushLogError/.test(api),
    'the captured cause must be surfaced — that string is what made the outage findable');

  const fn = ui.slice(ui.indexOf('function renderSelfDiagnosed('));
  const body = fn.slice(0, fn.indexOf('\n  function arrivalBadge('));
  assert.ok(/if \(!sd \|\| !sd\.total\)[\s\S]{0,80}display = 'none'/.test(body),
    'a healthy platform must show nothing — a permanent banner is ignored within a week');
  assert.ok(/no reason recorded/.test(body), 'a missing cause must say so rather than invent one');
  console.log('PASS it shows the real cause, and disappears entirely when nothing is wrong');
}

// ── A resolved incident must not read as a live fire ───────────────
// Eight notification_audit_failed rows from 2026-08-27 sat in a uniformly red
// panel labelled only 'last 72 hours'. The cause (migration 068's missing
// schema-cache reload) was fixed and nothing had failed for 53 hours, but the
// owner had no way to tell that from the panel and read it as current.
{
  const fn = ui.slice(ui.indexOf('function renderSelfDiagnosed('));
  const body = fn.slice(0, fn.indexOf('\n  function arrivalBadge('));

  // Evaluate the REAL recency block, not a paraphrase of it.
  const start = body.indexOf('var newestMs');
  const tail = "last 72 hours');";
  const end = body.indexOf(tail, body.indexOf("' ago ", start)) + tail.length;
  assert.ok(start > 0 && end > start, 'the recency block must exist in the renderer');
  const snippet = body.slice(start, end);
  const evaluate = new Function('rows', snippet + '; return { recency, settled };');

  const hoursAgo = h => [{ at: new Date(Date.now() - h * 3600000).toISOString() }];

  const stale = evaluate(hoursAgo(53));
  assert.equal(stale.settled, true, 'a 53-hour-old failure is history, not an active incident');
  assert.match(stale.recency, /nothing new in 5[23]h/,
    'a settled panel must say how long it has been quiet');

  const live = evaluate(hoursAgo(0.5));
  assert.equal(live.settled, false, 'a failure 30 minutes old is still active');
  assert.match(live.recency, /newest \d+m ago/,
    'a fresh failure must show minutes, not be rounded away to 0h');

  const edge = evaluate(hoursAgo(6));
  assert.equal(edge.settled, true, 'the six-hour boundary settles');

  // Tone must follow the same fact, or the colour contradicts the words.
  assert.ok(/settled \? '#fed7aa' : '#fecaca'/.test(body),
    'a settled incident must not keep the active-failure red');
  assert.ok(/border:1px solid ' \+ edge \+ '/.test(body),
    'the panel border must follow the computed tone rather than a fixed red');
  console.log('PASS a settled incident is toned and labelled differently from a live one');
}

// ── A payout waiting for Stripe funds is not an incident ────────────────────
// Held-Pay Floor (2026-12-19). A payout whose charge was already paid out to
// the bank waits for funds; release-payouts audits that as 'deferred', which
// this list never reads. A transfer Stripe refused outright, and a failed bank
// transfer, are shown as named Live Ops alerts with the booking ref, so the raw
// row is dropped, but only when those alerts loaded. An ambiguous failure
// (Stripe may have moved the money) stays a raw incident.
{
  const fn = api.slice(api.indexOf('async function loadSelfDiagnosedFailures'));
  const body = fn.slice(0, fn.indexOf('\nexport default'));
  assert.ok(!/'deferred'/.test(body), 'deferred audits are never read as failures');
  assert.match(body, /payoutAlertsShown && isShownAsEaserPayAlert\(r\)/, 'a raw row is dropped only when its named alert is shown');
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt', metadata: { definitive: true } }), true);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt', metadata: { definitive: false } }), false);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_attempt' }), false, 'a row from before 141 stays visible');
  assert.equal(isShownAsEaserPayAlert({ event_type: 'easer_pay_topup_failed' }), true);
  assert.equal(isShownAsEaserPayAlert({ event_type: 'transfer_reconciliation_required' }), false);
  const release = await fs.readFile(new URL('../api/cron/release-payouts.js', import.meta.url), 'utf8');
  assert.match(release.replace(/\r\n/g, '\n'), /eventType: 'transfer_waiting_funds'[\s\S]{0,300}status: 'deferred'/,
    'a payout waiting for funds is audited as deferred');
  console.log('PASS a waiting payout is not an incident; a refused one is a named alert, not a raw row');
}

console.log('\nSelf-diagnosed failure tests passed.');

#!/usr/bin/env node
// A payout covered by money already on its way from the bank is an expected
// wait, not an alarm (backlog COVERED-PAYOUT-NOT-AN-ALARM, 2026-12-21).
//
// Why. AAE-JMVJPSQXFJ, 2026-12-21: Luis is owed $352.37. Stripe had $20.00
// available and the owner's $332.37 Add funds was on its way (pending,
// expected Dec 29), so the payout was fully covered and nothing was asked of
// the owner. Live Ops still showed it three ways as a problem:
//   - a Needs you now row ("Need you now 1 - Waiting on you") that led with a
//     stale refusal ("Stripe did not move $332.37 ... did not have your OK"),
//     sitting there until Dec 29;
//   - a payout with no bank transfer of its own, covered the same way, would
//     have been an alert at high, then critical after 72 hours;
//   - release-payouts logged `partial` every hour ("waiting for Stripe funds:
//     AAE-JMVJPSQXFJ"), so cron health showed "1 Cron errors" for the same wait.
// And Try again now on a covered payout answered as an error (409, red toast)
// although nothing failed (backlog TOPUP-RETRY-COVERED-ANSWER).
//
// One block per rule; every block runs and the file fails naming them:
//   C1 the incident: covered, so no Needs you now row; listed under Waiting on
//      the bank with who, how much, what covers it and when, never the refusal
//   C2 still short (the money on its way is not enough): the alert is back
//   C3 the money on its way failed or was returned, or our own pull was
//      returned: the alert is back with its real severity
//   C4 coverage unreadable (Stripe's list, or a top-up Stripe says nothing
//      about): the alert is back, as before this change
//   C5 covered never escalates with age; uncovered still turns critical
//   C6 release-payouts: waits alone log ok (refs kept), failures, skips and a
//      wait whose mark was not written log partial
//   C7 Try again now on a covered payout is an answer (200, success)
//   C8 the wiring: Live Ops ships the list apart, the page counts only alerts
//   C9 money on its way that is late (48 hours past Stripe's date, or 10 days
//      after an undated top-up was made) covers nothing: the alert is back,
//      says it is late, and escalates by age (review 2026-12-22)
//   C10 our own pull the bank failed stays in Needs you now with the bank's
//      reason, even while other money on its way covers the payout
//   C11 a covered alert still names what happened and how much
//   C12 a capped floor lists nothing as covered (the excess can go to the bank)
//   C13 Allow bank pulls never counts a covered payout as a transfer created
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase, financialLockRpc } from './lib/fake-supabase.mjs';
import * as pay from '../api/_easer-pay-in-stripe.js';
import { releaseOneConnectPayout, releaseRunLog } from '../api/cron/release-payouts.js';
import { topupActionResponse } from '../api/owner/easer-pay-in-stripe.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.now();
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
const sec = ms => Math.floor(ms / 1000);
const ownerDay = ms => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }).format(new Date(ms));

for (const k of ['HELD_PAY_FLOOR_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'EASER_PAY_AUTO_TOPUP_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 'EASER_PAY_AUTO_TOPUP_AFTER_HOURS', 'EASER_PAY_TOPUP_RETRY_HOURS', 'STRIPE_CONNECT_ENABLED']) delete process.env[k];
// Production on 2026-12-21: Connect live, bank transfers on, the floor on.
process.env.STRIPE_CONNECT_ENABLED = 'true';
process.env.EASER_PAY_AUTO_TOPUP_ENABLED = 'true';
process.env.HELD_PAY_FLOOR_ENABLED = 'true';

// When Stripe expects the owner's Add funds (production: Dec 29).
const EXPECTED_AT = NOW + 8 * 24 * H;
const EXPECTED = ownerDay(EXPECTED_AT);
const MANDATE = 'BankAccount ba_1 must have an active mandate to be valid. Please associate a mandate with this BankAccount by passing mandate_data to SetupIntents.';
const COVERED = `Luis Munoz's $352.37 for AAE-JMVJPSQXFJ is approved. Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest, expected ${EXPECTED}. Luis Munoz is paid when the money on its way arrives.`;

let n = 0;
function waiting(over = {}) {
  n++;
  return {
    id: `cb${n}`, ref: `AAE-C${n}`, status: 'completed', assembler_id: `e-${n}`, assembler_name: 'Luis Munoz',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0, cancellation_easer_due_cents: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect', payout_review_status: null,
    stripe_dispute_id: null, stripe_dispute_status: null, damage_review_status: 'not_required',
    evidence_requested_at: null, job_started_at: null, completed_at: iso(NOW - 90 * H), cancelled_at: null,
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null, stripe_transfer_id: null,
    stripe_payment_intent_id: `pi_${n}`, stripe_source_charge_id: `ch_${n}`, stripe_funds_available_at: iso(NOW - 80 * H),
    // Waiting longer than 72 hours: an alert would be critical by now.
    connect_transfer_waiting_since: iso(NOW - 80 * H + n * 60000),
    connect_transfer_last_error: 'Stripe available $20.00 of $352.37', connect_transfer_revision: 0,
    ...over,
  };
}
// AAE-JMVJPSQXFJ as production holds it: the 20:30 run's top-up, refused
// (no bank-pull mandate), is the booking's latest bank transfer.
const luis = () => waiting({ id: 'b-luis', ref: 'AAE-JMVJPSQXFJ' });
const refusedRow = (b, over = {}) => ({
  id: `f-${b.id}-1`, booking_id: b.id, seq: 1, due_cents: 35237, amount_cents: 33237, available_cents_at_request: 2000,
  status: 'refused', stripe_topup_id: null, idempotency_key: `easer-pay-topup-${b.id}-1`,
  failure_code: 'StripeInvalidRequestError', failure_message: MANDATE,
  created_at: iso(NOW - 1.5 * H), updated_at: iso(NOW - 1.5 * H), resolved_at: iso(NOW - 1.5 * H), ...over,
});
// The owner's Add funds, as Stripe lists it.
const addFunds = (over = {}) => ({ id: 'tu_addfunds', object: 'topup', status: 'pending', amount: 33237, currency: 'usd', metadata: {}, created: sec(NOW - H), expected_availability_date: sec(EXPECTED_AT), ...over });
const floorOn = () => [{ id: 'fl-on', created_at: iso(Date.now() - 0.5 * H), status: 'applied', floor_cents: 37237, base_cents: 2000, owed_cents: 35237, owed_booking_ids: [] }];
// The bank: no OK to pull (production today) or allowed.
const NO_OK = [{ currency: 'usd', status: 'needs_owner', reason: 'mandate_missing', attempt: 0 }];
const ALLOWED = [{ currency: 'usd', status: 'active', reason: null, payment_method_id: 'ba_1', bank_account_id: 'ba_1', mandate_id: 'mandate_1', mandate_status: 'active', attempt: 1, activated_at: iso(NOW - 24 * H) }];

function setup({ bookings = [], funding = [], topups = [addFunds()], available = 2000, bank = NO_OK, listFails = null, tables = {} } = {}) {
  const sb = createFakeSupabase({
    tables: { bookings, easer_pay_funding: funding, financial_event_audit: [], profiles: [], booking_evidence: [], platform_held_pay_floor: floorOn(), platform_topup_funding_source: bank, ...tables },
  });
  const calls = { create: 0, lists: 0 };
  const stripe = {
    calls,
    balance: { async retrieve() { return { available: [{ currency: 'usd', amount: available }], pending: [{ currency: 'usd', amount: 0 }] }; } },
    balanceSettings: { async retrieve() { return { payments: { payouts: { minimum_balance_by_currency: { usd: 37237 } } } }; } },
    topups: {
      async list() { calls.lists++; if (listFails) throw listFails; return { object: 'list', data: topups.map(t => ({ ...t })), has_more: false }; },
      async create() { calls.create++; throw new Error('no top-up is created in this file'); },
      async retrieve(id) { const t = topups.find(x => x.id === id); if (!t) throw new Error('no such top-up'); return { ...t }; },
    },
    mandates: { async retrieve(id) { return { id, status: 'active' }; } },
  };
  return { sb, stripe, calls };
}
const live = t => pay.loadEaserPayAlerts(t.sb, { now: NOW, stripe: t.stripe });
const naming = (list, ref) => list.filter(a => String(a.ref || '').split(', ').includes(ref));

const results = [];
async function rule(id, title, fn) {
  try {
    await fn();
    results.push({ id, ok: true });
    console.log(`PASS ${id} ${title}`);
  } catch (err) {
    results.push({ id, ok: false });
    console.log(`FAIL ${id} ${title}`);
    console.log(String(err?.stack || err).split('\n').slice(0, 8).map(l => `     ${l}`).join('\n'));
  }
}

// ── C1 ──────────────────────────────────────────────────────────────────────
await rule('C1', 'the incident: covered by money on its way, so not in Needs you now; listed with what covers it and when', async () => {
  const b = luis();
  for (const bank of [NO_OK, ALLOWED]) {
    const t = setup({ bookings: [b], funding: [refusedRow(b)], bank });
    const out = await live(t);
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(out.alerts, [], `nothing waits on the owner (bank ${bank[0].status})`);
    assert.deepEqual(out.waitingOnBank, [{
      type: 'easer_payout_waiting_on_bank', ref: b.ref, bookingId: b.id, dueCents: 35237, message: COVERED, action: 'review_timeline',
    }]);
    assert.doesNotMatch(out.waitingOnBank[0].message, /did not move|did not have your OK|Allow bank pulls|Try again/, 'the refusal is history, not the current state');
    assert.equal(t.calls.lists, 1, 'Stripe\'s list is read once for the request');
    assert.equal(t.calls.create, 0, 'nothing is asked');
  }
  // A payout with no bank transfer of its own, covered the same way.
  const fresh = waiting({ ref: 'AAE-FRESH' });
  for (const bank of [NO_OK, ALLOWED]) {
    const out = await live(setup({ bookings: [fresh], bank }));
    assert.deepEqual(out.alerts, [], `bank ${bank[0].status}`);
    assert.deepEqual(out.waitingOnBank.map(w => w.ref), ['AAE-FRESH']);
  }
  // A transfer waiting for the owner's OK that money on its way now pays.
  const ok = waiting({ ref: 'AAE-OK' });
  const okRow = refusedRow(ok, { status: 'needs_owner_ok', failure_code: null, failure_message: null, resolved_at: null });
  const okOut = await live(setup({ bookings: [ok], funding: [okRow], bank: ALLOWED }));
  assert.deepEqual([okOut.alerts, okOut.waitingOnBank.map(w => w.ref)], [[], ['AAE-OK']]);
  // The planner's own top-up on its way, for the full need.
  const own = waiting({ ref: 'AAE-OWN' });
  const ownRow = refusedRow(own, { status: 'pending', stripe_topup_id: 'tu_own', failure_code: null, failure_message: null, resolved_at: null, expected_available_at: iso(EXPECTED_AT) });
  const ownOut = await live(setup({ bookings: [own], funding: [ownRow], bank: ALLOWED, topups: [addFunds({ id: 'tu_own', metadata: { bookingId: own.id, seq: '1' } })] }));
  assert.deepEqual([ownOut.alerts, ownOut.waitingOnBank.map(w => w.ref)], [[], ['AAE-OWN']]);
  // The booking line leads with what covers it, not the refusal.
  const t = setup({ bookings: [b], funding: [refusedRow(b)], bank: NO_OK });
  const line = await pay.loadBookingFundingLine(t.sb, t.stripe, b.id);
  assert.match(line.line, new RegExp(`Stripe has \\$20\\.00 of it, and \\$332\\.37 on its way from your bank covers the rest, expected ${EXPECTED}\\. Nothing else is asked\\.$`));
  assert.doesNotMatch(line.line, /did not move/);
});

// ── C2 ──────────────────────────────────────────────────────────────────────
await rule('C2', 'the money on its way does not cover it: the alert is back', async () => {
  const b = luis();
  // No OK to pull: the bank-pulls alert names it, critical.
  const noOk = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [addFunds({ amount: 10000 })], bank: NO_OK }));
  assert.deepEqual(noOk.waitingOnBank, []);
  const bankAlert = noOk.alerts.find(a => a.type === 'easer_pay_bank_pulls');
  assert.ok(bankAlert, 'Allow bank pulls names the payout');
  assert.deepEqual([bankAlert.severity, bankAlert.rows.map(r => r.ref)], ['critical', [b.ref]]);
  // Allowed: its own alert, with a step.
  const allowed = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [addFunds({ amount: 10000 })], bank: ALLOWED }));
  assert.deepEqual(allowed.waitingOnBank, []);
  const mine = naming(allowed.alerts, b.ref);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].type, 'easer_pay_topup_refused');
  assert.ok(['high', 'critical'].includes(mine[0].severity), mine[0].severity);
  // Short by less than the smallest bank transfer: named, never listed as covered.
  const cents = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [addFunds({ amount: 33200 })], bank: ALLOWED }));
  assert.deepEqual(cents.waitingOnBank, []);
  assert.match(naming(cents.alerts, b.ref)[0].message, /Stripe is short \$0\.37/);
  // Paid by the available balance alone: the next :00 run sends it; still an alert, as before.
  const now = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [], available: 40000, bank: ALLOWED }));
  assert.deepEqual(now.waitingOnBank, []);
  assert.match(naming(now.alerts, b.ref)[0].message, /Stripe already has enough to pay this\./);
});

// ── C3 ──────────────────────────────────────────────────────────────────────
await rule('C3', 'the money on its way failed or was returned: the alert is back with its real severity', async () => {
  const b = luis();
  for (const status of ['failed', 'canceled', 'reversed']) {
    const out = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [addFunds({ status })], bank: ALLOWED }));
    assert.deepEqual(out.waitingOnBank, [], `Add funds ${status}: not covered`);
    assert.equal(naming(out.alerts, b.ref).length, 1, `Add funds ${status}: the alert is back`);
  }
  // Succeeded and reversed since (its balance transaction a topup_reversal): Stripe says it is not on its way.
  const reversedBt = await live(setup({ bookings: [b], funding: [refusedRow(b)], topups: [addFunds({ status: 'reversed', balance_transaction: { status: 'available', balance_type: 'payments' } })], bank: ALLOWED }));
  assert.deepEqual(reversedBt.waitingOnBank, []);
  // Our own pull that the bank returned, while other money covers the payout:
  // a return is current state (Stripe takes it back from the bank), so it stays an alert.
  const returned = refusedRow(b, { status: 'reversed', stripe_topup_id: 'tu_back', failure_code: null, failure_message: null, amount_cents: 10000 });
  const back = await live(setup({ bookings: [b], funding: [returned], bank: ALLOWED }));
  assert.deepEqual(back.waitingOnBank, []);
  const mine = naming(back.alerts, b.ref);
  assert.deepEqual(mine.map(a => [a.type, a.severity]), [['easer_pay_topup_reversed', 'critical']]);
  assert.match(mine[0].message, /^Your bank returned the \$100\.00 moved for AAE-JMVJPSQXFJ\./);
});

// ── C4 ──────────────────────────────────────────────────────────────────────
await rule('C4', 'coverage unreadable: the alert is back, as before this change', async () => {
  const b = luis();
  const unread = await live(setup({ bookings: [b], funding: [refusedRow(b)], bank: ALLOWED, listFails: new Error('connection reset') }));
  assert.equal(unread.ok, true, unread.error);
  assert.deepEqual(unread.waitingOnBank, []);
  const mine = naming(unread.alerts, b.ref);
  assert.equal(mine.length, 1);
  assert.match(mine[0].message, /Stripe could not be checked just now\./);
  // A succeeded top-up Stripe says neither is in the balance nor coming: not established.
  const gap = await live(setup({ bookings: [b], funding: [refusedRow(b)], bank: ALLOWED, topups: [addFunds(), { id: 'tu_unknown', status: 'succeeded', amount: 5000, currency: 'usd', metadata: {}, created: sec(NOW - 2 * H) }] }));
  assert.deepEqual(gap.waitingOnBank, []);
  assert.equal(naming(gap.alerts, b.ref).length, 1);
  // No payout row given to the pure rule, or a coverage that failed: null.
  assert.equal(pay.waitingOnBankNeed(null, b), null);
  assert.equal(pay.waitingOnBankNeed({ ok: false, failed: 'stripe' }, b), null);
  // The floor not active: money arriving may be paid on to the bank, so it is not covered.
  const tFloorOff = setup({ bookings: [b], funding: [refusedRow(b)], bank: ALLOWED, tables: { platform_held_pay_floor: [] } });
  const floorOff = await live(tFloorOff);
  assert.deepEqual(floorOff.waitingOnBank, []);
  assert.equal(naming(floorOff.alerts, b.ref).length, 1);
  assert.equal(tFloorOff.calls.lists, 0, 'nothing is read when nothing would be promised');
});

// ── C5 ──────────────────────────────────────────────────────────────────────
await rule('C5', 'covered never escalates with age; uncovered still turns critical after 72 hours', async () => {
  const old = waiting({ ref: 'AAE-OLD', connect_transfer_waiting_since: iso(NOW - 200 * H) });
  const covered = await live(setup({ bookings: [old], bank: ALLOWED }));
  assert.deepEqual(covered.alerts, [], 'no alert at any age');
  assert.deepEqual(covered.waitingOnBank.map(w => w.ref), ['AAE-OLD']);
  assert.ok(!('severity' in covered.waitingOnBank[0]), 'a listed payout has no severity to raise');
  const uncovered = await live(setup({ bookings: [old], bank: ALLOWED, topups: [] }));
  assert.deepEqual(uncovered.waitingOnBank, []);
  assert.deepEqual(naming(uncovered.alerts, 'AAE-OLD').map(a => [a.type, a.severity]), [['easer_payout_waiting_funds', 'critical']]);
  // The pure builder: the same coverage at 80, 200 and 2000 hours.
  const need = { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 };
  for (const hours of [80, 200, 2000]) {
    const b = waiting({ ref: `AAE-H${hours}`, connect_transfer_waiting_since: iso(NOW - hours * H) });
    const v = pay.buildEaserPayLiveOps({
      now: NOW, bookings: [b], availableCents: 2000, topupEnabled: true, floorActive: true,
      coverage: { ok: true, failed: null, tagged: new Map(), onItsWay: new Map([['tu_addfunds', iso(EXPECTED_AT)]]), needs: new Map([[b.id, need]]) },
    });
    assert.deepEqual([v.alerts.length, v.waitingOnBank.length], [0, 1], `${hours} hours`);
    assert.deepEqual(pay.buildEaserPayAlerts({ now: NOW, bookings: [b], availableCents: 2000, topupEnabled: true, floorActive: true, coverage: { ok: true, failed: null, tagged: new Map(), onItsWay: new Map(), needs: new Map([[b.id, need]]) } }), [], 'buildEaserPayAlerts is Needs you now alone');
  }
  // One rule: the builder decides "covered by money on its way" only through waitingOnBankNeed.
  const mod = read('api/_easer-pay-in-stripe.js');
  const body = mod.slice(mod.indexOf('export function buildEaserPayLiveOps('), mod.indexOf('export function buildEaserPayAlerts('));
  assert.ok(body.length > 1000, 'the builder was found');
  assert.match(body, /waitingOnBankNeed\(coverage, b, evidence\.get\(b\.id\), \{ now: nowMs \}\)/);
  assert.doesNotMatch(body, /needCents === 0/, 'no second copy of the covered rule in the builder');
});

// ── C6 ──────────────────────────────────────────────────────────────────────
await rule('C6', 'release-payouts: a wait Live Ops shows logs ok; failures, skips and an unmarked wait log partial', async () => {
  assert.deepEqual(releaseRunLog({ released: [], waited: ['AAE-JMVJPSQXFJ'], waitedUnmarked: [], failed: [], skipped: [] }),
    { status: 'ok', note: 'waiting for Stripe funds (shown in Live Ops): AAE-JMVJPSQXFJ' }, 'the refs stay in the run note');
  assert.deepEqual(releaseRunLog({ released: ['AAE-1'], waited: [], failed: [], skipped: [] }), { status: 'ok', note: null });
  assert.equal(releaseRunLog({ waited: ['AAE-W'], failed: ['AAE-F'] }).status, 'partial');
  assert.equal(releaseRunLog({ waited: ['AAE-W'], skipped: ['AAE-S'] }).status, 'partial');
  assert.deepEqual(releaseRunLog({ waited: ['AAE-W', 'AAE-U'], waitedUnmarked: ['AAE-U'] }),
    { status: 'partial', note: 'waiting for Stripe funds (shown in Live Ops): AAE-W; waiting for Stripe funds, not marked for Live Ops: AAE-U' });
  assert.match(releaseRunLog({ failed: ['AAE-F'], skipped: ['AAE-S'] }).note, /failed: AAE-F; Easer Stripe account not ready: AAE-S/);

  // Driven: a settled, short payout is marked waiting (Live Ops reads the mark).
  const READY = { id: 'easer-ready', email: null, full_name: 'Luis Munoz', stripe_connect_account_id: 'acct_ready1', stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true };
  const drive = async (fundingFeatures) => {
    const b = waiting({ assembler_id: 'easer-ready', connect_transfer_waiting_since: null, connect_transfer_last_error: null, stripe_funds_available_at: iso(NOW - 24 * H) });
    const sb = createFakeSupabase({ tables: { bookings: [b], profiles: [READY], financial_event_audit: [] }, rpc: financialLockRpc });
    const stripe = {
      paymentIntents: { async retrieve() { throw new Error('not cached in this test'); } },
      transfers: { async create() { throw new Error('no transfer in this test'); }, async list() { return { data: [] }; } },
      accounts: { async retrieve() { return { settings: { payouts: { schedule: { delay_days: 2 } } } }; } },
    };
    const run = { runBalance: { availableCents: 2000, pendingCents: 0 }, fundingFeatures, released: [], waited: [], waitedUnmarked: [], failed: [], skipped: [] };
    const outcome = await releaseOneConnectPayout({ sb, stripe, booking: { ...b }, run });
    return { outcome, run, row: sb.db.bookings[0] };
  };
  const marked = await drive(true);
  assert.equal(marked.outcome, 'waiting_funds');
  assert.ok(marked.row.connect_transfer_waiting_since, 'marked waiting');
  assert.deepEqual([marked.run.waited.length, marked.run.waitedUnmarked], [1, []]);
  assert.equal(releaseRunLog(marked.run).status, 'ok');
  // Without migration 141 nothing marks it, so no Live Ops line shows it: partial.
  const unmarked = await drive(false);
  assert.equal(unmarked.outcome, 'waiting_funds');
  assert.equal(unmarked.row.connect_transfer_waiting_since, null);
  assert.deepEqual(unmarked.run.waitedUnmarked, unmarked.run.waited);
  assert.equal(releaseRunLog(unmarked.run).status, 'partial');

  // The handler logs what releaseRunLog says (cron health reads cron_log.status).
  const src = read('api/cron/release-payouts.js');
  assert.match(src, /const \{ status, note \} = releaseRunLog\(run\);\s*await logCron\('release-payouts', \{\s*status,/);
  // cron_log.status has no CHECK constraint (migration 005: ok | error | partial); only 'ok' and 'partial' are written here.
  assert.match(read('api/migrations/005_cron_log.sql'), /status\s+TEXT\s+NOT NULL DEFAULT 'ok',\s+-- ok \| error \| partial/);
});

// ── C7 ──────────────────────────────────────────────────────────────────────
await rule('C7', 'Try again now on a covered payout is an answer: 200, success, which money covers it', async () => {
  const b = luis();
  for (const bank of [NO_OK, ALLOWED]) {
    const t = setup({ bookings: [b], funding: [refusedRow(b)], bank });
    const out = await pay.retryTopup(t.sb, t.stripe, b.id, 'owner', { now: NOW });
    assert.deepEqual([out.ok, out.status], [true, 'covered'], out.error);
    assert.equal(out.message, `Nothing was moved. Stripe has $20.00 of it, and $332.37 on its way from your bank covers the rest, expected ${EXPECTED}. Luis Munoz is paid when the money on its way arrives.`);
    assert.deepEqual(topupActionResponse(out), { code: 200, body: { success: true, status: 'covered', message: out.message } });
    assert.equal(t.calls.create, 0, 'nothing is asked');
  }
  // Still short: an honest refusal stays a refusal.
  const t = setup({ bookings: [b], funding: [refusedRow(b)], bank: NO_OK, topups: [] });
  const short = await pay.retryTopup(t.sb, t.stripe, b.id, 'owner', { now: NOW });
  assert.equal(short.ok, false);
  assert.equal(topupActionResponse(short).code, 409);
});

// ── C8 ──────────────────────────────────────────────────────────────────────
await rule('C8', 'the wiring: Live Ops ships the list apart and the page counts only alerts', async () => {
  const api = read('api/owner/live-ops.js');
  assert.match(api, /if \(payAlerts\.ok\) alerts\.push\(\.\.\.payAlerts\.alerts\)/, 'alerts join Needs you now');
  assert.match(api, /const payWaitingOnBank = payAlerts\.ok \? \(payAlerts\.waitingOnBank \|\| \[\]\) : \[\];/);
  assert.doesNotMatch(api, /alerts\.push\(\.\.\.payWaitingOnBank\)|alerts\.push\(\.\.\.payAlerts\.waitingOnBank\)/, 'never counted as an alert');
  assert.match(api, /const waitingOnBank = payWaitingOnBank\.filter\(w => !testBookingIds\.has\(w\.bookingId\)\);/, 'a test booking is not operations work');
  assert.match(api, /\n    waitingOnBank,\n/, 'shipped as its own list');
  const page = read('owner/index.html');
  assert.match(page, /var alertCount = \(d\.alerts \|\| \[\]\)\.length;/, 'the badge is the length of Needs you now');
  const block = page.slice(page.indexOf("var bankEl = document.getElementById('ops-waiting-bank');"), page.indexOf('// Number cards: the five numbers'));
  assert.ok(block.length > 200, 'the Waiting on the bank block was found');
  assert.match(block, /var onBank = Array\.isArray\(d\.waitingOnBank\) \? d\.waitingOnBank : \[\];/);
  assert.match(block, /onBank\.length \+ \(onBank\.length === 1 \? ' payout' : ' payouts'\)/, 'its count is its list\'s length');
  assert.doesNotMatch(block, /\.filter\(/, 'the browser never filters the server\'s list');
  assert.doesNotMatch(block, /cPill\('bad'|cPill\('warn'|btn-teal/, 'never red, never a call to act');
  assert.match(page, /<div id="ops-waiting-bank" style="display:none"><\/div>/);
});

// ── C9 ──────────────────────────────────────────────────────────────────────
await rule('C9', 'money on its way that is late covers nothing: the alert is back, names it late, and escalates', async () => {
  const LATE_AT = NOW - 10 * 24 * H;
  const lateDay = ownerDay(LATE_AT);
  const LATE = new RegExp(`\\$332\\.37 from your bank was expected ${lateDay} and has not reached Stripe\\. Check the top-up in your Stripe Dashboard\\.`);
  // No bank transfer of its own, waiting 400 hours: critical again.
  const stuck = waiting({ ref: 'AAE-STUCK', connect_transfer_waiting_since: iso(NOW - 400 * H) });
  const out = await live(setup({ bookings: [stuck], bank: ALLOWED, topups: [addFunds({ expected_availability_date: sec(LATE_AT) })] }));
  assert.deepEqual(out.waitingOnBank, [], 'late money is not an expected wait');
  const mine = naming(out.alerts, 'AAE-STUCK');
  assert.deepEqual(mine.map(a => [a.type, a.severity]), [['easer_payout_waiting_funds', 'critical']]);
  assert.match(mine[0].message, LATE);
  assert.doesNotMatch(mine[0].message, /covers|paid when the money on its way arrives/, 'never promised as covering');
  // The production case: the refused row stays in Needs you now, with the money late.
  for (const bank of [NO_OK, ALLOWED]) {
    const b = luis();
    const t = setup({ bookings: [b], funding: [refusedRow(b)], bank, topups: [addFunds({ expected_availability_date: sec(LATE_AT) })] });
    const v = await live(t);
    assert.deepEqual(v.waitingOnBank, [], `bank ${bank[0].status}`);
    const a = naming(v.alerts, b.ref);
    assert.equal(a.length, 1, `bank ${bank[0].status}`);
    assert.equal(a[0].severity, 'critical');
    assert.match(a[0].message, LATE);
    assert.doesNotMatch(a[0].message, /Nothing else is asked/);
    const line = await pay.loadBookingFundingLine(t.sb, t.stripe, b.id);
    assert.match(line.line, LATE, 'the booking line says it is late too');
  }
  // Waiting for the owner's OK: no longer low.
  const ok = waiting({ ref: 'AAE-OKLATE' });
  const okRow = refusedRow(ok, { status: 'needs_owner_ok', failure_code: null, failure_message: null, resolved_at: null });
  const okOut = await live(setup({ bookings: [ok], funding: [okRow], bank: ALLOWED, topups: [addFunds({ expected_availability_date: sec(LATE_AT) })] }));
  assert.deepEqual(okOut.waitingOnBank, []);
  assert.deepEqual(naming(okOut.alerts, 'AAE-OKLATE').map(a => [a.type, a.severity]), [['easer_pay_topup_needs_ok', 'high']]);
  assert.match(naming(okOut.alerts, 'AAE-OKLATE')[0].message, LATE);
  // Within 48 hours of Stripe's date: still an expected wait.
  const recent = await live(setup({ bookings: [waiting({ ref: 'AAE-RECENT' })], bank: ALLOWED, topups: [addFunds({ expected_availability_date: sec(NOW - 24 * H) })] }));
  assert.deepEqual([recent.alerts, recent.waitingOnBank.map(w => w.ref)], [[], ['AAE-RECENT']]);
  // A top-up Stripe gave no date for: due 10 days after it was made.
  const undatedOld = await live(setup({ bookings: [waiting({ ref: 'AAE-UNDATED' })], bank: ALLOWED, topups: [addFunds({ expected_availability_date: null, created: sec(NOW - 13 * 24 * H) })] }));
  assert.deepEqual(undatedOld.waitingOnBank, []);
  assert.match(naming(undatedOld.alerts, 'AAE-UNDATED')[0].message, /\$332\.37 on its way from your bank has no date from Stripe and has not reached Stripe after 10 days\./);
  const undatedNew = await live(setup({ bookings: [waiting({ ref: 'AAE-UNDATEDNEW' })], bank: ALLOWED, topups: [addFunds({ expected_availability_date: null })] }));
  assert.deepEqual([undatedNew.alerts, undatedNew.waitingOnBank.map(w => w.ref)], [[], ['AAE-UNDATEDNEW']]);
  // The pure rule and builder: 47 hours past Stripe's date is covered, 49 is not.
  const need = { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 };
  const b = waiting({ ref: 'AAE-EDGE', connect_transfer_waiting_since: iso(NOW - 400 * H) });
  const coverage = { ok: true, failed: null, tagged: new Map(), onItsWay: new Map([['tu_addfunds', iso(EXPECTED_AT)]]), needs: new Map([[b.id, need]]) };
  const at = hours => pay.buildEaserPayLiveOps({ now: EXPECTED_AT + hours * H, bookings: [b], availableCents: 2000, topupEnabled: true, floorActive: true, coverage });
  assert.deepEqual([at(47).alerts.length, at(47).waitingOnBank.length], [0, 1]);
  assert.deepEqual([at(49).waitingOnBank.length, at(49).alerts.map(a => a.severity)], [0, ['critical']]);
  assert.equal(pay.waitingOnBankNeed(coverage, b, undefined, { now: EXPECTED_AT + 49 * H }), null);
  assert.deepEqual(pay.lateOnItsWay(coverage, { now: EXPECTED_AT + 49 * H }), { at: iso(EXPECTED_AT), dated: true });
  assert.equal(pay.lateOnItsWay(coverage, { now: EXPECTED_AT + 47 * H }), null);
  assert.equal(pay.ON_ITS_WAY_LATE_HOURS, 48);
});

// ── C10 ─────────────────────────────────────────────────────────────────────
await rule('C10', 'our own pull the bank failed stays in Needs you now with the bank\'s reason, even while other money covers the payout', async () => {
  const b = luis();
  const failedRow = refusedRow(b, { status: 'failed', stripe_topup_id: 'tu_fail', failure_code: 'insufficient_funds', failure_message: 'Insufficient funds in bank' });
  const tuFail = { id: 'tu_fail', object: 'topup', status: 'failed', amount: 33237, currency: 'usd', metadata: { bookingId: b.id, seq: '1' }, created: sec(NOW - 30 * H), expected_availability_date: sec(NOW + 24 * H), failure_code: 'insufficient_funds' };
  const t = setup({ bookings: [b], funding: [failedRow], bank: ALLOWED, topups: [addFunds(), tuFail] });
  const out = await live(t);
  assert.deepEqual(out.waitingOnBank, [], 'a bank failure is not listed as a quiet wait');
  const mine = naming(out.alerts, b.ref);
  assert.deepEqual(mine.map(a => a.type), ['easer_pay_topup_failed']);
  assert.match(mine[0].message, /^Stripe did not move \$332\.37 from your bank for AAE-JMVJPSQXFJ: /);
  assert.match(mine[0].message, /insufficient funds/i, 'the bank\'s reason is named');
  const line = await pay.loadBookingFundingLine(t.sb, t.stripe, b.id);
  assert.match(line.line, /Stripe did not move \$332\.37 from your bank: .*insufficient funds/i, 'the booking line keeps it too');
  // A refusal (no money ever asked of the bank) covered the same way stays a quiet wait.
  const refused = await live(setup({ bookings: [b], funding: [refusedRow(b)], bank: ALLOWED }));
  assert.deepEqual([refused.alerts, refused.waitingOnBank.map(w => w.ref)], [[], [b.ref]]);
});

// ── C11 ─────────────────────────────────────────────────────────────────────
await rule('C11', 'a covered alert still names what happened and how much', async () => {
  const b = luis();
  const cases = [
    ['failed', { failure_code: 'insufficient_funds', failure_message: 'Insufficient funds in bank' }, /^Stripe did not move \$332\.37 from your bank for AAE-JMVJPSQXFJ: .*\. Stripe already has enough to pay this\. Nothing else is asked\. Luis Munoz is paid at the start of the next hour\.$/],
    ['canceled', { failure_code: null, failure_message: null }, /^The \$332\.37 transfer from your bank for AAE-JMVJPSQXFJ was canceled\. Stripe already has enough to pay this\. Nothing else is asked\. Luis Munoz is paid at the start of the next hour\.$/],
  ];
  for (const [status, over, want] of cases) {
    const row = refusedRow(b, { status, stripe_topup_id: `tu_${status}`, ...over });
    const out = await live(setup({ bookings: [b], funding: [row], topups: [], available: 40000, bank: ALLOWED }));
    assert.deepEqual(out.waitingOnBank, [], status);
    const mine = naming(out.alerts, b.ref);
    assert.deepEqual(mine.map(a => [a.type, a.severity]), [[`easer_pay_topup_${status}`, 'low']], status);
    assert.match(mine[0].message, want, status);
  }
});

// ── C12 ─────────────────────────────────────────────────────────────────────
await rule('C12', 'a capped floor lists nothing as covered: the payout keeps its alert', async () => {
  const b = waiting({ ref: 'AAE-CAP', connect_transfer_waiting_since: iso(NOW - 400 * H) });
  const need = { dueCents: 35237, needCents: 0, fromAvailableCents: 2000, fromOnItsWayCents: 33237 };
  const coverage = { ok: true, failed: null, tagged: new Map(), onItsWay: new Map([['tu_addfunds', iso(EXPECTED_AT)]]), needs: new Map([[b.id, need]]) };
  const view = status => pay.buildEaserPayLiveOps({
    now: NOW, bookings: [b], availableCents: 2000, topupEnabled: true, floorActive: true, floorEnabled: true, floorMaxCents: 30000,
    floorDecision: { id: 'fl', status, floor_cents: 30000, owed_cents: 35237, owed_booking_ids: [b.id] }, coverage,
  });
  const capped = view('capped');
  assert.deepEqual(capped.waitingOnBank, [], 'money arriving above the cap can go to the bank');
  assert.deepEqual(naming(capped.alerts, 'AAE-CAP').map(a => a.type).sort(), ['easer_payout_waiting_funds', 'held_pay_floor_capped']);
  assert.equal(capped.alerts.find(a => a.type === 'easer_payout_waiting_funds').severity, 'critical');
  for (const status of ['applied', 'unchanged']) assert.deepEqual(view(status).waitingOnBank.map(w => w.ref), ['AAE-CAP'], status);
  // Loaded: the latest floor decision is read the same way.
  const t = setup({ bookings: [b], bank: ALLOWED, tables: { platform_held_pay_floor: [{ ...floorOn()[0], status: 'capped', owed_booking_ids: [b.id] }] } });
  const loaded = await live(t);
  assert.deepEqual(loaded.waitingOnBank, []);
  assert.ok(naming(loaded.alerts, 'AAE-CAP').some(a => a.type === 'easer_payout_waiting_funds'));
});

// ── C13 ─────────────────────────────────────────────────────────────────────
await rule('C13', 'Allow bank pulls never counts a covered payout as a bank transfer created', async () => {
  const mod = read('api/_easer-pay-in-stripe.js');
  const fn = mod.slice(mod.indexOf('async function fundAfterBankPulls('), mod.indexOf('export async function allowBankPulls('));
  assert.ok(fn.length > 500, 'fundAfterBankPulls was found');
  assert.match(fn, /covered: 0 \};/, 'a covered count of its own');
  const coveredAt = fn.indexOf("else if (tried.status === 'covered' || tried.status === 'not_needed') out.covered += 1;");
  const createdAt = fn.indexOf('else if (tried.ok) out.created += 1;');
  assert.ok(coveredAt > 0 && createdAt > coveredAt, 'covered is counted before an ok answer can count as created');
});

const failed = results.filter(r => !r.ok).map(r => r.id);
for (const k of ['STRIPE_CONNECT_ENABLED', 'EASER_PAY_AUTO_TOPUP_ENABLED', 'HELD_PAY_FLOOR_ENABLED']) delete process.env[k];
if (failed.length) {
  console.error(`\nCovered payout tests FAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log('\nCovered payout tests passed.');

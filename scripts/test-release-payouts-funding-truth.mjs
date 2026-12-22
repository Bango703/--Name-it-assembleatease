#!/usr/bin/env node
// The Connect release cron tells the truth about money it cannot send.
//
// AAE-JMVJPSQXFJ, 2026-12: a resumed payout whose charge had already settled
// and been paid out to the bank was refused by Stripe (balance_insufficient).
// The cron kept its lock and its idempotency key, so every later run got the
// same refusal, the booking could not be re-paused or refunded, and the cron
// logged "ok". These tests drive releaseOneConnectPayout with a fake database
// and a fake Stripe.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeSupabase, financialLockRpc } from './lib/fake-supabase.mjs';
import { releaseOneConnectPayout } from '../api/cron/release-payouts.js';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const NOW = Date.now();
const H = 3600000;
const iso = ms => new Date(ms).toISOString();

let n = 0;
function booking(over = {}) {
  n++;
  return {
    id: `rb${n}`, ref: `AAE-R${n}`, status: 'completed', assembler_id: 'easer-ready', assembler_name: 'Luis',
    assembler_due: 35237, easer_bonus_cents: 0, easer_reimbursement_cents: 0,
    cancellation_easer_due_cents: null, cancellation_easer_payout_status: null,
    completed_at: iso(NOW - 72 * H), cancelled_at: null,
    payment_status: 'captured', payout_status: 'pending', payout_mode_snapshot: 'stripe_connect',
    payout_review_status: null, payout_reviewed_at: null, payout_reviewed_by: null, payout_review_notes: null,
    stripe_dispute_id: null, stripe_dispute_status: null, paid_out_at: null,
    damage_review_status: 'not_required', damage_claim_opened_at: null, damage_reviewed_at: null, damage_reviewed_by: null, damage_review_notes: null,
    evidence_requested_at: null, job_started_at: iso(NOW - 74 * H),
    financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
    financial_reconciliation_required_at: null, payout_paused_at: null,
    stripe_payment_intent_id: `pi_r${n}`, stripe_transfer_id: null,
    stripe_source_charge_id: `ch_r${n}`, stripe_funds_available_at: iso(NOW - 24 * H),
    connect_transfer_waiting_since: null, connect_transfer_last_error: null,
    connect_transfer_last_attempt_at: null, connect_transfer_revision: 0,
    ...over,
  };
}
const READY = { id: 'easer-ready', email: null, full_name: 'Luis Test', stripe_connect_account_id: 'acct_ready1', stripe_connect_onboarding_complete: true, stripe_connect_charges_enabled: true, stripe_connect_payouts_enabled: true };
const NOT_READY = { id: 'easer-new', email: null, stripe_connect_account_id: 'acct_new1', stripe_connect_onboarding_complete: false, stripe_connect_charges_enabled: false, stripe_connect_payouts_enabled: false };

function setup(rows, { create, list, missingColumns } = {}) {
  const events = [];
  const sb = createFakeSupabase({
    tables: { bookings: rows, profiles: [READY, NOT_READY], financial_event_audit: [] },
    rpc: financialLockRpc,
    missingColumns,
  });
  const rawRpc = sb.rpc.bind(sb);
  sb.rpc = async (name, args) => { events.push(['rpc', name]); return rawRpc(name, args); };
  const stripe = {
    events,
    paymentIntents: { async retrieve() { throw new Error('not cached in this test'); } },
    transfers: {
      async create(params, opts) {
        events.push(['create', params, opts]);
        if (create) return create(params, opts);
        return { id: `tr_${params.metadata.bookingId}`, amount: params.amount, created: Math.floor(NOW / 1000) };
      },
      async list(params) {
        events.push(['list', params]);
        return list ? list(params) : { data: [] };
      },
    },
    accounts: { async retrieve() { return { settings: { payouts: { schedule: { delay_days: 2 } } } }; } },
  };
  const run = (balance, extra = {}) => ({ runBalance: balance == null ? null : { availableCents: balance, pendingCents: 0 }, fundingFeatures: true, released: [], waited: [], failed: [], skipped: [], ...extra });
  const row = id => sb.db.bookings.find(b => b.id === id);
  const audits = type => sb.db.financial_event_audit.filter(a => a.event_type === type);
  const creates = () => events.filter(e => e[0] === 'create');
  return { sb, stripe, events, run, row, audits, creates };
}
const stripeError = (code, statusCode = 400, type = 'StripeInvalidRequestError') => Object.assign(new Error(`Stripe: ${code}`), { code, statusCode, type, raw: { code } });

// ── Settled and short: no Stripe call, no lock, waiting recorded ────────────
{
  const b = booking();
  const t = setup([b]);
  const r = t.run(2000);
  const outcome = await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r });
  assert.equal(outcome, 'waiting_funds');
  assert.equal(t.creates().length, 0, 'a transfer Stripe would refuse is never requested');
  const after = t.row(b.id);
  assert.equal(after.financial_operation_key, null, 'the lock is released, so the owner can still pause or refund');
  assert.ok(after.connect_transfer_waiting_since, 'the booking is marked waiting for funds');
  assert.equal(after.connect_transfer_last_error, 'Stripe available $20.00 of $352.37');
  assert.ok(after.connect_transfer_last_attempt_at);
  const waiting = t.audits('transfer_waiting_funds');
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].status, 'deferred', 'waiting is deferred, not a failure');
  assert.match(waiting[0].idempotency_key, new RegExp(`^transfer-waiting-${b.id}-\\d{4}-\\d{2}-\\d{2}$`));
  assert.deepEqual(r.waited, [b.ref]);
  const firstSince = after.connect_transfer_waiting_since;
  await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...t.row(b.id) }, run: t.run(2000) });
  assert.equal(t.row(b.id).connect_transfer_waiting_since, firstSince, 'waiting_since keeps the first time');
  assert.equal(t.audits('transfer_waiting_funds').length, 1, 'one waiting audit per day');
  console.log('PASS a settled, short payout waits with no Stripe call and no lock');
}

// ── Charge still pending: the transfer IS made (source_transaction path) ────
{
  const b = booking({ stripe_funds_available_at: iso(NOW + 30 * H), connect_transfer_waiting_since: iso(NOW - 5 * H), connect_transfer_last_error: 'Stripe available $20.00 of $352.37' });
  const t = setup([b]);
  const r = t.run(2000);
  const outcome = await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r });
  assert.equal(outcome, 'released');
  assert.equal(t.creates().length, 1, 'a pending charge funds its own transfer');
  assert.equal(t.creates()[0][1].source_transaction, b.stripe_source_charge_id);
  assert.equal(t.creates()[0][2].idempotencyKey, `transfer-booking-${b.id}`, 'revision 0 keeps the original key');
  const after = t.row(b.id);
  assert.equal(after.payout_status, 'transferred');
  assert.equal(after.connect_transfer_waiting_since, null, 'the success write clears waiting');
  assert.equal(after.connect_transfer_last_error, null);
  assert.equal(r.runBalance.availableCents, 2000, 'a pending-charge transfer does not spend available balance');
  console.log('PASS a pending charge still transfers at once; success clears the waiting state');
}

// ── Oldest first: a settled transfer spends the run balance ─────────────────
{
  const a = booking();
  const b = booking();
  const t = setup([a, b]);
  const r = t.run(40000);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...a }, run: r }), 'released');
  assert.equal(r.runBalance.availableCents, 40000 - 35237);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r }), 'waiting_funds',
    'the second payout is checked against what the first left');
  assert.equal(t.creates().length, 1);
  console.log('PASS one run never promises the same available balance twice');
}

// ── balance_insufficient: list before release, revision 1, next key -r1 ─────
{
  const b = booking();
  const t = setup([b], { create: () => { throw stripeError('balance_insufficient'); } });
  const r = t.run(null); // balance unreadable: the pre-check is skipped
  const outcome = await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r });
  assert.equal(outcome, 'refused');
  const order = t.events.map(e => (e[0] === 'rpc' ? e[1] : e[0]));
  const createAt = order.indexOf('create');
  const listAt = order.indexOf('list', createAt);
  const releaseAt = order.indexOf('release_booking_financial_operation', createAt);
  assert.ok(createAt >= 0 && listAt > createAt && releaseAt > listAt, 'Stripe is asked for an existing transfer before the lock is released');
  const after = t.row(b.id);
  assert.equal(after.financial_operation_key, null, 'a refused transfer releases its lock');
  assert.equal(after.connect_transfer_revision, 1, 'and moves to a new key');
  assert.equal(after.connect_transfer_last_error, 'balance_insufficient');
  assert.ok(after.connect_transfer_waiting_since, 'balance_insufficient means waiting for funds');
  const failed = t.audits('transfer_attempt').find(a => a.status === 'failed');
  assert.equal(failed.metadata.definitive, true);
  assert.equal(failed.metadata.code, 'balance_insufficient');
  assert.equal(failed.metadata.revision, 0);
  assert.deepEqual(r.waited, [b.ref]);

  // Next run: new key, and Stripe is checked first.
  const t2events = t.events.length;
  const outcome2 = await releaseOneConnectPayout({ sb: t.sb, stripe: { ...t.stripe, transfers: { ...t.stripe.transfers, create: async (p, o) => { t.events.push(['create', p, o]); return { id: 'tr_r1', amount: p.amount }; } } }, booking: { ...t.row(b.id) }, run: t.run(null) });
  assert.equal(outcome2, 'released');
  const later = t.events.slice(t2events);
  const kinds = later.map(e => e[0]);
  assert.ok(kinds.indexOf('list') >= 0 && kinds.indexOf('list') < kinds.indexOf('create'), 'revision 1 checks Stripe before creating');
  assert.equal(later.find(e => e[0] === 'create')[2].idempotencyKey, `transfer-booking-${b.id}-r1`);
  assert.equal(t.row(b.id).payout_status, 'transferred');
  console.log('PASS balance_insufficient releases the lock, records why, and retries under -r1 after checking Stripe');
}

// A refusal that is not about funds is a failure, not a wait.
{
  // An older waiting mark is cleared: this is a refusal, not a wait for funds.
  const b = booking({ connect_transfer_waiting_since: iso(NOW - 30 * H), connect_transfer_last_error: 'Stripe available $20.00 of $352.37' });
  const t = setup([b], { create: () => { throw stripeError('account_invalid'); } });
  const r = t.run(null);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r }), 'refused');
  assert.equal(t.row(b.id).connect_transfer_waiting_since, null);
  assert.equal(t.row(b.id).connect_transfer_revision, 1);
  assert.deepEqual(r.failed, [b.ref]);
  console.log('PASS other refusals release the lock and count as failed');
}

// ── An existing transfer is adopted, never paid twice ───────────────────────
{
  const b = booking({ connect_transfer_revision: 1 });
  const existing = { id: 'tr_existing', amount: 35237, reversed: false, created: Math.floor((NOW - 2 * H) / 1000), metadata: { bookingId: b.id } };
  const t = setup([b], { list: () => ({ data: [existing] }) });
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: t.run(100000) }), 'adopted');
  assert.equal(t.creates().length, 0, 'no second transfer');
  assert.equal(t.row(b.id).stripe_transfer_id, 'tr_existing');
  assert.equal(t.row(b.id).payout_status, 'transferred');

  // Found after a refusal on the old key.
  const c = booking();
  const t2 = setup([c], {
    create: () => { throw stripeError('idempotency_error'); },
    list: () => ({ data: [{ id: 'tr_old', amount: 35237, reversed: false, metadata: { bookingId: c.id } }] }),
  });
  assert.equal(await releaseOneConnectPayout({ sb: t2.sb, stripe: t2.stripe, booking: { ...c }, run: t2.run(null) }), 'adopted');
  assert.equal(t2.row(c.id).stripe_transfer_id, 'tr_old');
  assert.equal(t2.creates().length, 1);

  // A different amount is a reconciliation, never a second payment.
  const d = booking({ connect_transfer_revision: 1 });
  const t3 = setup([d], { list: () => ({ data: [{ id: 'tr_other', amount: 100, reversed: false, metadata: { bookingId: d.id } }] }) });
  assert.equal(await releaseOneConnectPayout({ sb: t3.sb, stripe: t3.stripe, booking: { ...d }, run: t3.run(100000) }), 'held');
  assert.equal(t3.creates().length, 0);
  assert.ok(t3.row(d.id).financial_reconciliation_required_at, 'the owner reconciles it');
  console.log('PASS a transfer Stripe already holds is adopted; a mismatched one goes to the owner');
}

// ── Ambiguous: keep the lock and the key; a day-old lock goes to the owner ──
{
  const b = booking();
  const t = setup([b], { create: () => { throw Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' }); } });
  const r = t.run(null);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r }), 'failed');
  const after = t.row(b.id);
  assert.equal(after.financial_operation_key, `payout:connect:${b.id}`, 'Stripe may have made it: the lock stays');
  assert.equal(after.connect_transfer_revision, 0, 'and the key stays');
  assert.equal(after.financial_reconciliation_required_at, null, 'a fresh lock is retried, not escalated');
  assert.equal(t.audits('transfer_attempt').find(a => a.status === 'failed').metadata.definitive, false);
  assert.ok(!t.events.some(e => e[0] === 'list'), 'no adoption check on an ambiguous error');

  const old = booking({ financial_operation_key: null });
  const started = iso(NOW - 30 * H);
  const lockedOld = { ...old, financial_operation_key: `payout:connect:${old.id}`, financial_operation_type: 'payout_connect', financial_operation_started_at: started };
  const t2 = setup([lockedOld], { create: () => { throw Object.assign(new Error('Stripe 500'), { type: 'StripeAPIError', statusCode: 500 }); } });
  assert.equal(await releaseOneConnectPayout({ sb: t2.sb, stripe: t2.stripe, booking: { ...lockedOld }, run: t2.run(null) }), 'failed');
  assert.equal(t2.creates()[0][2].idempotencyKey, `transfer-booking-${old.id}`, 'the resumed lock reuses the same key');
  assert.ok(t2.row(old.id).financial_reconciliation_required_at, 'a lock older than 24h gets a reconciliation hold');
  assert.equal(t2.audits('transfer_reconciliation_required').length, 1);
  console.log('PASS an ambiguous failure keeps the lock and key; after 24h it becomes an owner reconciliation');
}

// ── Ambiguous create, then a short balance: one transfer, never two ─────────
// Run 1: Stripe makes the transfer but the answer is lost. Run 2: that
// transfer is what made available short. Releasing the lock there would drop
// the key, and a run after Stripe forgets the key (24h) would pay again.
{
  const b = booking();
  const t = setup([b]);
  const ledger = [];
  const keys = new Map();
  let clock = NOW;
  let lose = true;
  t.stripe.transfers.create = async (p, o) => {
    t.events.push(['create', p, o]);
    const hit = keys.get(o.idempotencyKey);
    if (hit && clock - hit.at < 24 * H) return hit.tr;
    const tr = { id: `tr_${ledger.length + 1}`, amount: p.amount, reversed: false, metadata: p.metadata, transfer_group: p.transfer_group, created: Math.floor(clock / 1000) };
    ledger.push(tr);
    keys.set(o.idempotencyKey, { tr, at: clock });
    if (lose) { lose = false; throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }); }
    return tr;
  };
  t.stripe.transfers.list = async p => { t.events.push(['list', p]); return { data: ledger.filter(x => x.transfer_group === p.transfer_group) }; };

  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...t.row(b.id) }, run: t.run(37237) }), 'failed');
  assert.equal(t.row(b.id).financial_operation_key, `payout:connect:${b.id}`, 'no answer: the lock stays');

  clock = NOW + H;
  const r2 = t.run(2000);
  const second = await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...t.row(b.id) }, run: r2 });
  assert.equal(second, 'adopted', 'the resumed lock finds the transfer Stripe already made');
  assert.deepEqual(r2.waited, [], 'it is not marked waiting for funds');
  assert.equal(t.row(b.id).stripe_transfer_id, 'tr_1');
  assert.equal(t.row(b.id).payout_status, 'transferred');
  assert.equal(t.row(b.id).connect_transfer_waiting_since, null);

  clock = NOW + 30 * H;
  await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...t.row(b.id) }, run: t.run(40000) }).catch(() => {});
  assert.equal(ledger.length, 1, 'one transfer for one booking');
  console.log('PASS an ambiguous transfer is adopted on resume, never released into waiting and paid twice');
}

// A resumed lock with no transfer at Stripe and a short balance still goes to
// Stripe under the same key; the definitive refusal moves the key.
{
  const started = iso(NOW - 2 * H);
  const b = booking();
  const locked = { ...b, financial_operation_key: `payout:connect:${b.id}`, financial_operation_type: 'payout_connect', financial_operation_started_at: started };
  const t = setup([locked], { create: () => { throw stripeError('balance_insufficient'); } });
  const r = t.run(2000);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...locked }, run: r }), 'refused');
  assert.equal(t.creates().length, 1);
  assert.equal(t.creates()[0][2].idempotencyKey, `transfer-booking-${b.id}`, 'the resumed key is sent, not dropped');
  const kinds = t.events.map(e => e[0]);
  assert.ok(kinds.indexOf('list') >= 0 && kinds.indexOf('list') < kinds.indexOf('create'), 'Stripe is checked for that transfer first');
  assert.equal(t.row(b.id).financial_operation_key, null, 'the refusal releases the lock');
  assert.equal(t.row(b.id).connect_transfer_revision, 1, 'and moves the key');
  assert.deepEqual(r.waited, [b.ref]);

  // The adoption lookup failing keeps the resumed lock.
  const c = booking();
  const lockedC = { ...c, financial_operation_key: `payout:connect:${c.id}`, financial_operation_type: 'payout_connect', financial_operation_started_at: started };
  const t2 = setup([lockedC], { list: () => { throw Object.assign(new Error('Stripe 503'), { type: 'StripeAPIError', statusCode: 503 }); } });
  assert.equal(await releaseOneConnectPayout({ sb: t2.sb, stripe: t2.stripe, booking: { ...lockedC }, run: t2.run(2000) }), 'failed');
  assert.equal(t2.creates().length, 0);
  assert.equal(t2.row(c.id).financial_operation_key, `payout:connect:${c.id}`, 'an unanswered lookup keeps the lock and key');
  console.log('PASS a resumed lock is sent with its own key; a lookup failure keeps it');
}

// ── A hold on a resumed lock never drops the lock before Stripe is asked ────
// RESUMED-LOCK-HOLD-RELEASE (2026-12-19): an early stop on a resumed lock used
// to release it with no Stripe check, so a retry after Stripe forgot the key
// could pay a second time.
{
  const lockOf = (b, ageH) => ({ ...b, financial_operation_key: `payout:connect:${b.id}`, financial_operation_type: 'payout_connect', financial_operation_started_at: iso(NOW - ageH * H) });
  const made = b => ({ data: [{ id: `tr_made_${b.id}`, amount: 35237, reversed: false, created: Math.floor(NOW / 1000), metadata: { bookingId: b.id } }] });

  // Paused after the lock was taken, and Stripe already made the transfer.
  const a = booking();
  const lockedA = lockOf(a, 2);
  const tA = setup([{ ...lockedA, payout_paused_at: iso(NOW - H) }], { list: () => made(a) });
  assert.equal(await releaseOneConnectPayout({ sb: tA.sb, stripe: tA.stripe, booking: { ...lockedA }, run: tA.run(100000) }), 'held');
  assert.equal(tA.creates().length, 0, 'no second transfer');
  assert.equal(tA.row(a.id).financial_operation_key, `payout:connect:${a.id}`, 'the lock stays while Stripe holds a transfer');
  assert.ok(tA.row(a.id).financial_reconciliation_required_at, 'the owner is asked to reconcile');
  assert.match(tA.row(a.id).financial_reconciliation_reason, /Stripe already holds transfer tr_made_/);
  assert.equal(tA.audits('transfer_reconciliation_required').length, 1);

  // Paused after the lock was taken, and Stripe has no transfer: safe to let go.
  const b = booking();
  const lockedB = lockOf(b, 2);
  const tB = setup([{ ...lockedB, payout_paused_at: iso(NOW - H) }]);
  assert.equal(await releaseOneConnectPayout({ sb: tB.sb, stripe: tB.stripe, booking: { ...lockedB }, run: tB.run(100000) }), 'held');
  assert.ok(tB.events.some(e => e[0] === 'list'), 'Stripe is asked before letting go');
  assert.equal(tB.row(b.id).financial_operation_key, null, 'no transfer at Stripe: the lock is released');
  assert.equal(tB.row(b.id).financial_reconciliation_required_at, null);

  // Stripe does not answer: the lock stays; past 24 hours the owner is asked.
  const c = booking();
  const lockedC = lockOf(c, 2);
  const down = () => { throw Object.assign(new Error('Stripe 503'), { type: 'StripeAPIError', statusCode: 503 }); };
  const tC = setup([{ ...lockedC, payout_paused_at: iso(NOW - H) }], { list: down });
  assert.equal(await releaseOneConnectPayout({ sb: tC.sb, stripe: tC.stripe, booking: { ...lockedC }, run: tC.run(100000) }), 'held');
  assert.equal(tC.row(c.id).financial_operation_key, `payout:connect:${c.id}`, 'no answer keeps the lock');
  assert.equal(tC.row(c.id).financial_reconciliation_required_at, null, 'and is retried before 24 hours');
  const d = booking();
  const lockedD = lockOf(d, 30);
  const tD = setup([{ ...lockedD, payout_paused_at: iso(NOW - H) }], { list: down });
  assert.equal(await releaseOneConnectPayout({ sb: tD.sb, stripe: tD.stripe, booking: { ...lockedD }, run: tD.run(100000) }), 'held');
  assert.equal(tD.row(d.id).financial_operation_key, `payout:connect:${d.id}`);
  assert.ok(tD.row(d.id).financial_reconciliation_required_at, 'after 24 hours with no answer the owner is asked');

  // The Easer account stops being ready, and Stripe already made the transfer.
  const e = booking({ assembler_id: 'easer-new' });
  const lockedE = lockOf(e, 2);
  const tE = setup([lockedE], { list: () => made(e) });
  const rE = tE.run(100000);
  assert.equal(await releaseOneConnectPayout({ sb: tE.sb, stripe: tE.stripe, booking: { ...lockedE }, run: rE }), 'connect_not_ready');
  assert.equal(tE.creates().length, 0);
  assert.equal(tE.row(e.id).financial_operation_key, `payout:connect:${e.id}`, 'the lock stays while Stripe holds a transfer');
  assert.ok(tE.row(e.id).financial_reconciliation_required_at);
  assert.equal(tE.audits('transfer_skipped_connect_not_ready').length, 0, 'not recorded as a plain skip');

  // A fresh lock (not resumed) still lets go at once, with no Stripe call.
  const f = booking();
  const tF = setup([{ ...f, payout_paused_at: iso(NOW - H) }]);
  assert.equal(await releaseOneConnectPayout({ sb: tF.sb, stripe: tF.stripe, booking: { ...f }, run: tF.run(100000) }), 'held');
  assert.equal(tF.events.filter(x => x[0] === 'list').length, 0, 'a fresh lock needs no Stripe check');
  assert.equal(tF.row(f.id).financial_operation_key, null);
  console.log('PASS a hold on a resumed lock asks Stripe before letting go, and never pays twice');
}

// ── Connect not ready: skipped, audited, and recorded ───────────────────────
{
  const b = booking({ assembler_id: 'easer-new', connect_transfer_waiting_since: iso(NOW - 30 * H), connect_transfer_last_error: 'Stripe available $20.00 of $352.37' });
  const t = setup([b]);
  const r = t.run(100000);
  assert.equal(await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: r }), 'connect_not_ready');
  assert.equal(t.creates().length, 0);
  const skip = t.audits('transfer_skipped_connect_not_ready');
  assert.equal(skip.length, 1);
  assert.equal(skip[0].status, 'deferred');
  assert.match(skip[0].idempotency_key, new RegExp(`^transfer-skip-${b.id}-\\d{4}-\\d{2}-\\d{2}$`));
  assert.equal(t.row(b.id).connect_transfer_last_error, 'Easer Stripe account not ready');
  assert.equal(t.row(b.id).connect_transfer_waiting_since, null, 'an unready account is not a wait for funds');
  assert.equal(t.row(b.id).financial_operation_key, null);
  assert.deepEqual(r.skipped, [b.ref]);
  console.log('PASS a payout to an unready Stripe account is skipped visibly');
}

// ── Migration 141 missing: payouts never stop ───────────────────────────────
{
  const b = booking();
  for (const k of ['stripe_source_charge_id', 'stripe_funds_available_at', 'connect_transfer_waiting_since', 'connect_transfer_last_error', 'connect_transfer_last_attempt_at', 'connect_transfer_revision']) delete b[k];
  const t = setup([b], { missingColumns: { bookings: ['connect_transfer_waiting_since', 'connect_transfer_last_error', 'connect_transfer_revision', 'stripe_source_charge_id', 'stripe_funds_available_at', 'connect_transfer_last_attempt_at'] } });
  t.stripe.paymentIntents.retrieve = async () => ({ latest_charge: { id: 'ch_nomig', balance_transaction: { status: 'pending', available_on: Math.floor((NOW + 20 * H) / 1000) } } });
  const outcome = await releaseOneConnectPayout({ sb: t.sb, stripe: t.stripe, booking: { ...b }, run: t.run(2000, { fundingFeatures: false }) });
  assert.equal(outcome, 'released', 'without 141 the payout is still sent');
  assert.equal(t.row(b.id).payout_status, 'transferred', 'and recorded');
  assert.equal(t.creates()[0][1].source_transaction, 'ch_nomig');
  console.log('PASS without migration 141 the release still transfers and records');
}

// ── Source guards ───────────────────────────────────────────────────────────
{
  const src = read('api/cron/release-payouts.js');
  const mod = read('api/_easer-pay-in-stripe.js');
  assert.match(src, /import \{[^}]*connectPaymentReleasable[^}]*\} from '\.\.\/_easer-pay-in-stripe\.js'/);
  assert.match(src, /const paymentReady = connectPaymentReleasable\(booking\);/);
  assert.doesNotMatch(src.slice(src.indexOf('const due = (pendingRows'), src.indexOf('}).slice(0, 25);')), /payment_status/,
    'the release filter does not write the payment rule a second time');
  assert.match(mod, /export function connectPaymentReleasable\(b\)/);

  assert.match(src, /if \(error && isMissingColumnError\(error\)\) \{[\s\S]*?fundingFeatures = false;[\s\S]*?selectPendingPayouts\(PENDING_PAYOUT_SELECT\)/,
    'a missing 141 column falls back to the old select');
  assert.match(src, /code === '42703' \|\| code === 'PGRST204'/);
  assert.match(src, /connect_transfer_waiting_since: null, connect_transfer_last_error: null/, 'the success patch clears waiting');
  // 2026-12-21 (COVERED-PAYOUT-NOT-AN-ALARM): a marked wait has its own Live
  // Ops line, so it no longer makes the run partial; failures, skips and a
  // wait whose mark was not written still do (scripts/test-covered-payout-not-alarm.mjs).
  assert.match(src, /const \{ status, note \} = releaseRunLog\(run\);\s*await logCron\('release-payouts', \{\s*status,\s*records: released\.length,\s*errorText: note,/, 'the run status and its refs come from releaseRunLog');
  assert.match(src, /status: \(failed\.length \|\| skipped\.length \|\| unmarked\.length\) \? 'partial' : 'ok'/, 'failures, skips and unmarked waits log partial');
  assert.ok(!/platform balance not yet available/.test(src), 'the false comment is gone');
  const preCheck = src.indexOf('!resumingAmbiguous && settlement.settled === true && run?.runBalance && run.runBalance.availableCents < dueCents');
  assert.ok(preCheck > 0 && preCheck < src.indexOf('transferAttempted = true;'), 'the funds pre-check runs before any transfer attempt');
  const adoption = src.indexOf('if (rev >= 1 || resumingAmbiguous) {');
  assert.ok(adoption > 0 && adoption < preCheck, 'the adoption check runs before the funds pre-check');
  console.log('PASS one payment rule, a schema fallback, and an honest cron status');
}

console.log('\nRelease payouts funding truth tests passed.');

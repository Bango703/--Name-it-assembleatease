#!/usr/bin/env node

/**
 * Tips are charged by AssembleAtEase and passed in full to the Easers
 * (owner rulings, 2026-12-20; api/booking/_tips.js).
 *
 * Drives the real tip module, the real /api/booking/tip route and the real
 * owner refund route against an in-memory database and a fake Stripe, and
 * locks the behaviour the audit asked for:
 *
 *   1. A tip is a platform PaymentIntent: no connected account, no fee taken,
 *      no redirect method (no Klarna), one idempotency key per attempt.
 *   2. The split: solo 100%, crew in proportion to pay with the leftover cents
 *      to the lead, equal when pay is unknown; an Easer who cannot receive
 *      keeps their share waiting and it never goes to anyone else.
 *   3. One transfer per Easer, source_transaction set, never sent twice.
 *   4. A payment Stripe says went through is recorded, never cancelled
 *      ("fail" and resume ask Stripe first).
 *   5. Refunds and disputes take each share back in proportion and never
 *      write to the booking.
 *   6. Works before migration 143 (booking_tip_transfers missing: PGRST205;
 *      new statuses refused by the old CHECK: 23514).
 *   7. The owner refund is owner-only and refunds once.
 *   8. Reconciliation records a tip Stripe took that we never recorded.
 *   9. Tax: thresholds by year, tips counted by the year funds were available.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import { writeFinancialAudit } from '../api/_financial-audit.js';
import { CREW_ROLE, CREW_PAYOUT_STATUS, loadCrew as realLoadCrew } from '../api/booking/_crew.js';
import { esc, buildStatusEmail } from '../api/_email.js';
import { easerTipView, summarizeEaserTipViews, EASER_TIP_TAX_SENTENCE } from '../api/assembler/_easer-tips.js';
import {
  necThresholdCents, tipIncomeForYear, stripeTipUpdateCsv, TIP_OCCUPATION_CODE, FILE_EVEN_IF_BELOW_THRESHOLD,
} from '../api/owner/_contractor-tax.js';

const read = p => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// ── An in-memory database with the chain the tip code uses ──────────────────
function createDb({ tables = {}, missingTables = [], legacyTipStatusCheck = false } = {}) {
  const db = {};
  for (const [name, rows] of Object.entries(tables)) db[name] = rows.map(r => ({ ...r }));
  const log = [];
  let seq = 0;
  const valueOf = (row, col) => {
    const m = /^(\w+)->>(\w+)$/.exec(col);
    if (m) return row[m[1]] == null ? undefined : (row[m[1]][m[2]] == null ? undefined : String(row[m[1]][m[2]]));
    return row[col];
  };
  const OLD_STATUSES = ['pending', 'succeeded', 'refunded', 'disputed', 'failed'];
  // Numbers compare as numbers (Postgres integer columns), everything else as text.
  const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  // Tables whose writes fail (a short database outage), e.g. new Set(['booking_tip_transfers']).
  const failWrites = new Set();
  // Tables whose next N reads fail (a statement timeout), e.g. failReads.set('booking_crew', 2).
  const failReads = new Map();
  function builder(table) {
    const st = { op: 'select', filters: [], orders: [], limit: null, single: null, payload: null, returning: false, conflict: null };
    const q = {
      select() { if (st.op !== 'select') st.returning = true; return q; },
      insert(p) { st.op = 'insert'; st.payload = p; return q; },
      update(p) { st.op = 'update'; st.payload = p; return q; },
      upsert(p, opts = {}) { st.op = 'upsert'; st.payload = p; st.conflict = String(opts.onConflict || 'id').split(','); return q; },
      eq(c, v) { st.filters.push(r => valueOf(r, c) === v); return q; },
      neq(c, v) { st.filters.push(r => valueOf(r, c) !== v); return q; },
      in(c, vs) { st.filters.push(r => vs.includes(valueOf(r, c))); return q; },
      is(c, v) { st.filters.push(r => (v === null ? valueOf(r, c) == null : valueOf(r, c) === v)); return q; },
      gte(c, v) { st.filters.push(r => valueOf(r, c) != null && cmp(valueOf(r, c), v) >= 0); return q; },
      lt(c, v) { st.filters.push(r => valueOf(r, c) != null && cmp(valueOf(r, c), v) < 0); return q; },
      lte(c, v) { st.filters.push(r => valueOf(r, c) != null && cmp(valueOf(r, c), v) <= 0); return q; },
      order(c, { ascending = true } = {}) { st.orders.push({ c, ascending }); return q; },
      limit(n) { st.limit = n; return q; },
      single() { st.single = 'single'; return q; },
      maybeSingle() { st.single = 'maybe'; return q; },
      then(res, rej) { return Promise.resolve().then(run).then(res, rej); },
    };
    const shape = rows => {
      if (st.single === 'maybe') return rows.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'more than one row' } } : { data: rows[0] || null, error: null };
      if (st.single === 'single') return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116' } };
      return { data: rows, error: null };
    };
    function run() {
      if (missingTables.includes(table)) {
        return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` } };
      }
      if (st.op === 'select' && (failReads.get(table) || 0) > 0) {
        failReads.set(table, failReads.get(table) - 1);
        return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
      }
      if (st.op !== 'select' && failWrites.has(table)) {
        return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
      }
      const rows = db[table] || (db[table] = []);
      const hit = () => rows.filter(r => st.filters.every(f => f(r)));
      const checkStatus = p => legacyTipStatusCheck && table === 'booking_tips' && p.status && !OLD_STATUSES.includes(p.status)
        ? { code: '23514', message: 'new row for relation "booking_tips" violates check constraint "booking_tips_status_check"' } : null;
      if (st.op === 'select') {
        let out = hit();
        for (const { c, ascending } of [...st.orders].reverse()) {
          out = [...out].sort((a, b) => (String(a[c]) < String(b[c]) ? -1 : String(a[c]) > String(b[c]) ? 1 : 0) * (ascending ? 1 : -1));
        }
        if (st.limit != null) out = out.slice(0, st.limit);
        return shape(out.map(r => ({ ...r })));
      }
      if (st.op === 'insert') {
        const list = Array.isArray(st.payload) ? st.payload : [st.payload];
        for (const item of list) {
          const bad = checkStatus(item);
          if (bad) return { data: null, error: bad };
          // Column defaults the real table has (migration 081: refunded_cents NOT NULL DEFAULT 0).
          const defaults = table === 'booking_tips' ? { refunded_cents: 0 } : {};
          const row = { id: item.id || `row-${++seq}`, created_at: item.created_at || new Date(Date.now() + seq).toISOString(), ...defaults, ...item };
          rows.push(row);
          log.push({ table, op: 'insert', row: { ...row } });
        }
        return { data: st.returning ? list : null, error: null };
      }
      if (st.op === 'update') {
        const bad = checkStatus(st.payload);
        if (bad) return { data: null, error: bad };
        const found = hit();
        for (const r of found) Object.assign(r, st.payload);
        log.push({ table, op: 'update', patch: { ...st.payload }, ids: found.map(r => r.id) });
        return { data: st.returning ? found.map(r => ({ ...r })) : null, error: null };
      }
      if (st.op === 'upsert') {
        const item = st.payload;
        const at = rows.find(r => st.conflict.every(c => r[c] === item[c]));
        if (at) Object.assign(at, item); else rows.push({ id: `row-${++seq}`, created_at: new Date().toISOString(), ...item });
        log.push({ table, op: 'upsert', row: { ...item } });
        return { data: null, error: null };
      }
      return { data: null, error: { message: 'unsupported' } };
    }
    return q;
  }
  return { db, log, failWrites, failReads, from: t => builder(t) };
}

// ── A fake Stripe that remembers every call ─────────────────────────────────
function createStripe() {
  const calls = [];
  const intents = new Map();
  const transfers = [];
  const keys = new Map();
  let n = 0;
  const replay = (key, make) => {
    if (key && keys.has(key)) return keys.get(key);
    const out = make();
    if (key) keys.set(key, out);
    return out;
  };
  const stripe = {
    calls, intents, transferLog: transfers,
    failTransferFor: new Set(),
    // Faults: a transfer made whose answer is lost; a reversal refused for a
    // destination (balance short); a list that fails N times; a refund error;
    // a retrieve that fails once after a refund; the transfer's created time.
    loseTransferAnswer: false,
    refuseReversalFor: new Set(),
    failListTimes: 0,
    refundError: null,
    failRetrieveOnce: false,
    transferCreated: 1766300000,
    paymentIntents: {
      async create(params, options) {
        calls.push({ api: 'paymentIntents.create', params, options });
        return replay(options?.idempotencyKey, () => {
          const pi = { id: `pi_${++n}`, client_secret: `pi_${n}_secret`, status: 'requires_payment_method', amount: params.amount, metadata: params.metadata, params };
          intents.set(pi.id, pi);
          return pi;
        });
      },
      async retrieve(id, params, options) {
        calls.push({ api: 'paymentIntents.retrieve', id, params, options });
        if (stripe.failRetrieveOnce) {
          stripe.failRetrieveOnce = false;
          throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' });
        }
        const pi = intents.get(id);
        if (!pi) throw Object.assign(new Error('No such payment_intent'), { type: 'StripeInvalidRequestError' });
        return { ...pi };
      },
      async cancel(id, params, options) {
        calls.push({ api: 'paymentIntents.cancel', id, options });
        const pi = intents.get(id);
        if (pi.status === 'succeeded') throw Object.assign(new Error('You cannot cancel this PaymentIntent because it has a status of succeeded.'), { type: 'StripeInvalidRequestError' });
        pi.status = 'canceled';
        return { ...pi };
      },
    },
    transfers: {
      async list(params) {
        calls.push({ api: 'transfers.list', params });
        if (stripe.failListTimes > 0) {
          stripe.failListTimes -= 1;
          throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError', code: 'api_connection_error' });
        }
        return { data: transfers.filter(t => t.transfer_group === params.transfer_group).map(t => ({ ...t })) };
      },
      async retrieve(id) {
        calls.push({ api: 'transfers.retrieve', id });
        const t = transfers.find(x => x.id === id);
        if (!t) throw Object.assign(new Error('No such transfer'), { type: 'StripeInvalidRequestError' });
        return { ...t };
      },
      async create(params, options) {
        calls.push({ api: 'transfers.create', params, options });
        if (stripe.failTransferFor.has(params.destination)) {
          throw Object.assign(new Error('Your destination account needs to have at least one of the following capabilities enabled: transfers'), { type: 'StripeInvalidRequestError', code: 'insufficient_capabilities_for_transfer' });
        }
        const made = replay(options?.idempotencyKey, () => {
          const t = { id: `tr_${++n}`, created: stripe.transferCreated, ...params, amount_reversed: 0 };
          transfers.push(t);
          return t;
        });
        if (stripe.loseTransferAnswer) {
          stripe.loseTransferAnswer = false;
          throw Object.assign(new Error('An error occurred with our connection to Stripe. Request was retried 2 times.'), { type: 'StripeConnectionError' });
        }
        return made;
      },
      async createReversal(id, params, options) {
        calls.push({ api: 'transfers.createReversal', id, params, options });
        const t = transfers.find(x => x.id === id);
        if (stripe.refuseReversalFor.has(t?.destination)) {
          throw Object.assign(new Error('Insufficient funds in the connected account balance.'), { type: 'StripeInvalidRequestError', code: 'balance_insufficient' });
        }
        return replay(options?.idempotencyKey, () => {
          if (t.amount_reversed + params.amount > t.amount) throw Object.assign(new Error('Reversal exceeds the transfer'), { type: 'StripeInvalidRequestError' });
          t.amount_reversed += params.amount;
          return { id: `trr_${++n}`, amount: params.amount };
        });
      },
    },
    refunds: {
      async create(params, options) {
        calls.push({ api: 'refunds.create', params, options });
        if (stripe.refundError) { const e = stripe.refundError; stripe.refundError = null; throw e; }
        return replay(options?.idempotencyKey, () => {
          for (const pi of intents.values()) {
            if (pi.id === params.payment_intent) pi.latest_charge.amount_refunded += params.amount;
          }
          return { id: `re_${++n}`, amount: params.amount, status: 'succeeded' };
        });
      },
    },
    disputes: {
      async list() { calls.push({ api: 'disputes.list' }); return { data: stripe.disputeList || [] }; },
    },
  };
  /** The customer's card went through (what Stripe.js does in the browser). */
  stripe.pay = (id, { fee = 89, availableOn = 1767225600 } = {}) => {
    const pi = intents.get(id);
    pi.status = 'succeeded';
    pi.amount_received = pi.amount;
    pi.latest_charge = { id: `ch_${id}`, amount_refunded: 0, disputed: false, balance_transaction: { fee, net: pi.amount - fee, available_on: availableOn } };
  };
  return stripe;
}

// ── Load the real modules with these fakes in place of their imports ────────
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function stripImports(source) {
  return source
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];\n/gm, '')
    .replace(/export default async function/, 'async function')
    .replace(/^export (const|function|async function) /gm, '$1 ');
}
const exportNames = source => [...source.matchAll(/^export (?:const|function|async function) (\w+)/gm)].map(m => m[1]);

const sent = { emails: [], pushes: [], activity: [] };
const connect = new Map(); // easerId -> getAssemblerConnectAccount answer
// The crew loader the tip module sees: a plain reader by default; case 23 swaps
// in the real api/booking/_crew.js loader to prove how a failed read behaves.
const plainLoadCrew = async (ids, { sb }) => {
  const { data } = await sb.from('booking_crew').select('*').in('booking_id', ids);
  const map = new Map(ids.map(id => [id, []]));
  (data || []).filter(r => !r.removed_at).forEach(r => map.get(r.booking_id).push(r));
  return map;
};
let crewLoader = plainLoadCrew;
const tipsSource = read('api/booking/_tips.js');
const tipsDeps = {
  randomBytes: crypto.randomBytes,
  randomUUID: crypto.randomUUID,
  writeFinancialAudit,
  getAssemblerConnectAccount: async (_sb, id) => connect.get(id) || { ok: false, reason: 'missing-connect-account' },
  loadCrew: (...args) => crewLoader(...args),
  CREW_ROLE,
  CREW_PAYOUT_STATUS,
  logActivity: async (_sb, entry) => { sent.activity.push(entry); return { ok: true }; },
  sendPushToUser: async (userId, payload, meta) => { sent.pushes.push({ userId, payload, meta }); return { ok: true }; },
  sendEmail: async msg => { sent.emails.push(msg); return { ok: true }; },
  ownerEmail: () => 'owner@example.test',
  esc,
  buildStatusEmail,
};
const T = await new AsyncFunction(...Object.keys(tipsDeps),
  `${stripImports(tipsSource)}\nreturn { ${exportNames(tipsSource).join(', ')} };`)(...Object.values(tipsDeps));

let currentDb = null;
let currentStripe = null;
async function loadRoute(path, extra) {
  const source = read(path);
  const deps = {
    Stripe: function FakeStripe() { return currentStripe; },
    getSupabase: () => currentDb,
    logActivity: tipsDeps.logActivity,
    ...T,
    ...extra,
  };
  return new AsyncFunction(...Object.keys(deps), `${stripImports(source)}\nreturn { handler };`)(...Object.values(deps));
}
const { handler: tipRoute } = await loadRoute('api/booking/tip.js', {
  verifyReviewToken: token => token === 'good-token',
  limitOrRespond: async () => true,
  clientIp: req => req.headers?.['x-forwarded-for'] || 'unknown',
  customerAccountUser: async () => null,
  usesCustomerAccount: () => false,
  customerOwnsBooking: () => false,
});
let ownerAllowed = false;
const { handler: ownerTipsRoute } = await loadRoute('api/owner/tips.js', { verifyOwner: () => ownerAllowed });

async function call(handler, { method = 'POST', body = {} } = {}) {
  const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, setHeader() {} };
  await handler({ method, body, query: {}, headers: { 'x-forwarded-for': '1.1.1.1' } }, res);
  return res;
}

process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_tests';
const LEAD = 'easer-lead';
const HELPER = 'easer-helper';
const BOOKING = { id: 'booking-1', ref: 'AAE-TIPTEST01', status: 'completed', customer_email: 'pat@example.test', customer_name: 'Pat Doe', service: 'Furniture Assembly', assembler_id: LEAD, assembler_name: 'Dana Lee', assembler_due: 12000, assembler_accepted_at: '2026-12-01T10:00:00Z', tip_declined_at: null, is_test_booking: false };
const PROFILES = [{ id: LEAD, full_name: 'Dana Lee' }, { id: HELPER, full_name: 'Sam Ortiz' }];
const link = { ref: BOOKING.ref, email: BOOKING.customer_email, token: 'good-token' };

function freshWorld({ crew = false, helperReady = true, leadReady = true, missingTables = [], legacyTipStatusCheck = false, reviewed = false } = {}) {
  sent.emails.length = 0; sent.pushes.length = 0; sent.activity.length = 0;
  connect.clear();
  if (leadReady) connect.set(LEAD, { ok: true, accountId: 'acct_lead' });
  if (helperReady) connect.set(HELPER, { ok: true, accountId: 'acct_helper' });
  else connect.set(HELPER, { ok: false, reason: 'onboarding-incomplete', accountId: 'acct_helper' });
  const crewRows = crew ? [
    { id: 'c1', booking_id: BOOKING.id, easer_id: LEAD, role: CREW_ROLE.LEAD, due_cents: 12000, payout_status: 'pending', removed_at: null },
    { id: 'c2', booking_id: BOOKING.id, easer_id: HELPER, role: CREW_ROLE.HELPER, due_cents: 8000, payout_status: 'pending', removed_at: null },
  ] : [];
  currentDb = createDb({
    tables: { bookings: [{ ...BOOKING }], profiles: PROFILES, booking_crew: crewRows, booking_tips: [], reviews: reviewed ? [{ id: 'rev-1', booking_id: BOOKING.id }] : [] },
    missingTables,
    legacyTipStatusCheck,
  });
  currentStripe = createStripe();
  return { db: currentDb, stripe: currentStripe };
}
const bookingWrites = db => db.log.filter(e => e.table === 'bookings' && e.op !== 'select');

// ── 1. The charge: ours, whole, no redirect, a key per attempt ─────────────
{
  const a = T.tipIntentRequest({ tipId: 'tip-1', booking: BOOKING, amountCents: 2000, attemptNonce: 'aaa' });
  const b = T.tipIntentRequest({ tipId: 'tip-1', booking: BOOKING, amountCents: 2000, attemptNonce: 'bbb' });
  assert.deepEqual(a.params.automatic_payment_methods, { enabled: true, allow_redirects: 'never' },
    'card, Link and wallets only: no redirect method (Klarna, Affirm) can ever be offered for a tip');
  assert.equal(a.params.payment_method_types, undefined, 'no hand-picked method list that could include a redirect method');
  assert.equal(a.params.transfer_group, 'tip_tip-1');
  assert.equal(a.params.statement_descriptor_suffix, 'TIP');
  assert.deepEqual(a.params.metadata, { type: 'tip', booking_id: BOOKING.id, ref: BOOKING.ref, tip_id: 'tip-1' });
  for (const banned of ['application_fee_amount', 'receipt_email', 'on_behalf_of', 'transfer_data']) {
    assert.equal(a.params[banned], undefined, `a tip intent carries no ${banned}`);
  }
  assert.equal(a.options.stripeAccount, undefined, 'charged on the platform, not on an Easer account');
  assert.notEqual(a.options.idempotencyKey, b.options.idempotencyKey,
    'every attempt has its own key, so a retry is never answered with a cancelled intent');
  console.log('PASS a tip is a platform charge with no fee, no redirect method and a key per attempt');
}

// ── 2. The split ────────────────────────────────────────────────────────────
{
  const lead = { easerId: 'L', role: CREW_ROLE.LEAD, payCents: 12000 };
  const helper = { easerId: 'H', role: CREW_ROLE.HELPER, payCents: 8000 };
  assert.deepEqual(T.splitTip(2000, [lead]).map(s => [s.shareCents, s.basis]), [[2000, 'solo']], 'a solo job: all of it to the lead');
  const pay = T.splitTip(1001, [lead, helper]);
  assert.deepEqual(pay.map(s => s.shareCents), [601, 400], 'in proportion to pay; the leftover cent goes to the lead');
  assert.ok(pay.every(s => s.basis === 'pay_share'));
  const eq = T.splitTip(1000, [{ ...lead, payCents: null }, helper, { easerId: 'H2', role: CREW_ROLE.HELPER, payCents: 5000 }]);
  assert.deepEqual(eq.map(s => s.shareCents), [334, 333, 333], 'equal when any pay is unknown, leftover to the lead');
  for (let amount = 100; amount <= 50000; amount += 977) {
    for (const crew of [[lead, helper], [lead, helper, { easerId: 'H3', role: CREW_ROLE.HELPER, payCents: 3333 }]]) {
      const shares = T.splitTip(amount, crew);
      assert.equal(shares.reduce((s, x) => s + x.shareCents, 0), amount, `shares add up to the tip (${amount})`);
    }
  }
  const easers = T.tipEasersForBooking({ assembler_id: 'L', assembler_due: 9000 }, [
    { easer_id: 'L', role: CREW_ROLE.LEAD, due_cents: 12000 },
    { easer_id: 'H', role: CREW_ROLE.HELPER, due_cents: 8000 },
    { easer_id: 'GONE', role: CREW_ROLE.HELPER, due_cents: 8000, removed_at: '2026-12-01' },
    { easer_id: 'VOID', role: CREW_ROLE.HELPER, due_cents: 8000, payout_status: CREW_PAYOUT_STATUS.VOID },
  ]);
  assert.deepEqual(easers.map(e => [e.easerId, e.payCents]), [['L', 12000], ['H', 8000]],
    'a removed or voided helper gets no share; the lead\'s own crew pay is used');
  const back = T.planTipReversals([{ easerId: 'L', amountCents: 601 }, { easerId: 'H', amountCents: 400 }], 500);
  assert.equal(back.get('L') + back.get('H'), 500, 'a reversal adds up exactly');
  assert.ok(Math.abs(back.get('L') - 300) <= 1 && Math.abs(back.get('H') - 200) <= 1, 'a reversal is in proportion to each share');
  const all = T.planTipReversals([{ easerId: 'L', amountCents: 601 }, { easerId: 'H', amountCents: 400 }], 99999);
  assert.deepEqual([all.get('L'), all.get('H')], [601, 400], 'never more than each share');
  assert.equal(T.tipDestinationSentence([{ firstName: 'Dana' }]), 'All of your tip goes to Dana.');
  assert.equal(T.tipDestinationSentence([]), 'All of your tip goes to your pro.');
  assert.equal(T.tipDestinationSentence([{ firstName: 'Dana' }, { firstName: 'Sam' }]), 'All of your tip goes to your pros, shared between them.');
  console.log('PASS the split: solo whole, crew by pay with the leftover to the lead, equal when pay is unknown');
}

// ── 3. The route: quote, send, resume, confirm, one transfer, one receipt ──
{
  const { db, stripe } = freshWorld();
  const quote = await call(tipRoute, { body: { ...link, action: 'quote' } });
  assert.equal(quote.statusCode, 200);
  assert.deepEqual(quote.body.presets, [10, 20, 30]);
  assert.deepEqual(quote.body.presetsCents, [1000, 2000, 3000]);
  assert.equal(quote.body.minCents, 100);
  assert.equal(quote.body.sentence, 'All of your tip goes to Dana.');
  assert.equal(quote.body.canReceive, true);
  assert.equal(quote.body.reviewed, false);
  assert.equal(quote.body.declined, false);

  const tooSmall = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 50 } });
  assert.equal(tooSmall.statusCode, 400, 'under $1 is refused');
  assert.equal(stripe.calls.filter(c => c.api === 'paymentIntents.create').length, 0, 'and nothing reaches Stripe');

  const send = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  assert.equal(send.statusCode, 200);
  assert.equal(send.body.stripeAccount, null, 'the browser confirms on our own account');
  const create = stripe.calls.find(c => c.api === 'paymentIntents.create');
  assert.equal(create.options.stripeAccount, undefined, 'no connected-account header on the create call');
  assert.equal(create.params.metadata.tip_id, send.body.tipId);
  const row = db.db.booking_tips[0];
  assert.equal(row.id, send.body.tipId, 'the row is keyed by the tip id in the intent metadata');
  assert.equal(row.status, 'pending');
  assert.equal(row.stripe_account_id, 'platform');

  // A declined card: the same attempt comes back, nothing new is created.
  const again = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  assert.equal(again.body.resumed, true, 'a retry of the same amount resumes the open intent');
  assert.equal(again.body.clientSecret, send.body.clientSecret);
  assert.equal(stripe.calls.filter(c => c.api === 'paymentIntents.create').length, 1);

  // A different amount retires the old attempt and makes a fresh one with its own key.
  const changed = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 3000 } });
  assert.equal(changed.statusCode, 200);
  const creates = stripe.calls.filter(c => c.api === 'paymentIntents.create');
  assert.equal(creates.length, 2);
  assert.notEqual(creates[0].options.idempotencyKey, creates[1].options.idempotencyKey);
  assert.equal(stripe.intents.get('pi_1').status, 'canceled', 'the first attempt is cancelled before the new one');
  assert.equal(db.db.booking_tips.length, 1, 'still one tip row for the booking');
  assert.equal(db.db.booking_tips[0].amount_cents, 3000);

  // The customer pays; the browser says so; the server asks Stripe.
  const piId = db.db.booking_tips[0].stripe_payment_intent_id;
  stripe.pay(piId, { fee: 117 });
  const confirm = await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(confirm.statusCode, 200);
  const tip = db.db.booking_tips[0];
  assert.equal(tip.status, 'succeeded');
  assert.equal(tip.stripe_fee_cents, 117, 'the Stripe fee is recorded: it is our cost');
  assert.equal(tip.easer_net_cents, 3000, 'the Easer gets every cent');
  const tr = stripe.calls.filter(c => c.api === 'transfers.create');
  assert.equal(tr.length, 1, 'one transfer for a solo job');
  assert.equal(tr[0].params.amount, 3000);
  assert.equal(tr[0].params.destination, 'acct_lead');
  assert.equal(tr[0].params.source_transaction, `ch_${piId}`, 'the transfer is tied to the tip charge');
  assert.equal(tr[0].params.transfer_group, `tip_${tip.id}`);
  assert.equal(tr[0].options.idempotencyKey, `tip-transfer-${tip.id}-${LEAD}`);
  assert.deepEqual(tr[0].params.metadata, { type: 'tip', tip_id: tip.id, booking_id: BOOKING.id, easer_id: LEAD });
  const receipts = sent.emails.filter(e => e.meta?.notificationType === 'customer_tip_receipt');
  assert.equal(receipts.length, 1, 'our own receipt, once');
  assert.equal(receipts[0].meta.notificationKey, `tip-receipt:${tip.id}`);
  assert.match(receipts[0].html, /Hi Pat,/);
  assert.match(receipts[0].html, /Total charged to your card/);
  assert.match(receipts[0].html, /\$30\.00/);
  const push = sent.pushes.find(p => p.meta.notificationType === 'customer_tip');
  assert.equal(push.payload.title, 'You got a $30.00 tip', 'the Easer push shows the amount');
  assert.equal(bookingWrites(db).length, 0, 'a tip never writes to the booking');

  // Confirm again and a late webhook: nothing moves twice.
  const confirm2 = await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(confirm2.body.alreadyRecorded, true);
  const webhook = await T.settleTip({ sb: db, stripe, tip: { ...db.db.booking_tips[0], status: 'pending' }, source: 'stripe_webhook' });
  assert.equal(webhook.promoted, false, 'a second settle promotes nothing');
  assert.equal(stripe.calls.filter(c => c.api === 'transfers.create').length, 1, 'never a second transfer');
  assert.equal(sent.emails.filter(e => e.meta?.notificationType === 'customer_tip_receipt').length, 1, 'never a second receipt');

  const twice = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1000 } });
  assert.equal(twice.statusCode, 409);
  assert.equal(twice.body.code, 'ALREADY_TIPPED');
  console.log('PASS send, resume, re-amount and confirm: one charge, one transfer, one receipt, no booking writes');
}

// ── 4. "fail" asks Stripe first: a paid tip is recorded, never cancelled ───
{
  const { db, stripe } = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  const piId = db.db.booking_tips[0].stripe_payment_intent_id;
  stripe.pay(piId);
  const fail = await call(tipRoute, { body: { ...link, action: 'fail' } });
  assert.equal(fail.statusCode, 200);
  assert.equal(fail.body.alreadyTipped.amountCents, 2000, 'the page is told the tip went through');
  assert.equal(db.db.booking_tips[0].status, 'succeeded', 'a paid tip is never marked failed');
  assert.ok(!stripe.calls.some(c => c.api === 'paymentIntents.cancel'), 'and never cancelled');

  // The page was closed after paying: the next quote records it.
  const w2 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1500 } });
  w2.stripe.pay(w2.db.db.booking_tips[0].stripe_payment_intent_id);
  const quote = await call(tipRoute, { body: { ...link, action: 'quote' } });
  assert.equal(quote.body.alreadyTipped.amountCents, 1500, 'a resumed page sees the tip it already paid');
  assert.equal(w2.db.db.booking_tips[0].status, 'succeeded');

  // Walking away from an unpaid attempt closes it, and a new tip can be sent.
  const w3 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1500 } });
  const closed = await call(tipRoute, { body: { ...link, action: 'fail' } });
  assert.equal(closed.body.closed, true);
  assert.equal(w3.db.db.booking_tips[0].status, 'failed');
  assert.equal(w3.stripe.intents.get(w3.db.db.booking_tips[0].stripe_payment_intent_id).status, 'canceled');
  const retry = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1500 } });
  assert.equal(retry.statusCode, 200, 'a customer can tip again after walking away');
  const keys = w3.stripe.calls.filter(c => c.api === 'paymentIntents.create').map(c => c.options.idempotencyKey);
  assert.equal(new Set(keys).size, 2, 'the retry is a new intent, not a replay of the cancelled one');

  // Paid in the moment between reading and cancelling: recorded, not orphaned.
  const w4 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1500 } });
  const firstPi = w4.db.db.booking_tips[0].stripe_payment_intent_id;
  const realCancel = w4.stripe.paymentIntents.cancel;
  w4.stripe.paymentIntents.cancel = async id => { w4.stripe.pay(id); return realCancel(id); };
  const race = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2500 } });
  assert.equal(race.body.code, 'ALREADY_TIPPED', 'an intent paid during the switch is recorded, not replaced');
  assert.equal(w4.db.db.booking_tips[0].stripe_payment_intent_id, firstPi, 'the paid intent stays on the row');
  assert.equal(w4.db.db.booking_tips[0].status, 'succeeded');
  console.log('PASS fail and resume ask Stripe first; a paid tip is recorded and never cancelled or orphaned');
}

// ── 5. Who can be tipped, a review is not required, "no thanks" ─────────────
{
  freshWorld({ leadReady: false });
  const quote = await call(tipRoute, { body: { ...link, action: 'quote' } });
  assert.equal(quote.body.canReceive, false, 'a tip is offered only when the lead can receive it');
  assert.equal(quote.body.reason, 'Tips are not available for this job yet.');
  const send = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  assert.equal(send.body.code, 'EASER_CANNOT_RECEIVE');
  assert.equal(currentStripe.calls.filter(c => c.api === 'paymentIntents.create').length, 0);

  const { db } = freshWorld({ reviewed: true });
  const reviewed = await call(tipRoute, { body: { ...link, action: 'quote' } });
  assert.equal(reviewed.body.reviewed, true, 'a customer who already reviewed is told so and can still tip');
  assert.equal((await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1000 } })).statusCode, 200);

  freshWorld();
  const declined = await call(tipRoute, { body: { ...link, action: 'decline' } });
  assert.equal(declined.body.declined, true);
  assert.ok(currentDb.db.bookings[0].tip_declined_at, '"No thanks" is recorded');
  assert.equal((await call(tipRoute, { body: { ...link, action: 'quote' } })).body.declined, true);
  const bad = await call(tipRoute, { body: { ...link, token: 'forged', action: 'quote' } });
  assert.equal(bad.statusCode, 403, 'a forged link is refused');
  void db;
  console.log('PASS tips are offered only when the lead can receive, a reviewer can still tip, "no thanks" is kept');
}

// ── 6. A crew: shares by pay, a helper who cannot receive waits ─────────────
{
  const { db, stripe } = freshWorld({ crew: true, helperReady: false });
  const quote = await call(tipRoute, { body: { ...link, action: 'quote' } });
  assert.equal(quote.body.sentence, 'All of your tip goes to your pros, shared between them.');
  assert.equal(quote.body.crew, true);
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1001 } });
  stripe.pay(db.db.booking_tips[0].stripe_payment_intent_id);
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  const tip = db.db.booking_tips[0];
  const shares = db.db.booking_tip_transfers;
  assert.deepEqual(shares.map(s => [s.easer_id, s.amount_cents, s.share_basis]), [[LEAD, 601, 'pay_share'], [HELPER, 400, 'pay_share']]);
  const tr = stripe.calls.filter(c => c.api === 'transfers.create');
  assert.equal(tr.length, 1, 'only the lead, who can receive, is paid now');
  assert.equal(tr[0].params.amount, 601, 'the lead gets their own share, not the helper\'s');
  assert.equal(shares.find(s => s.easer_id === HELPER).status, 'waiting', 'the helper\'s share waits for them');
  assert.ok(sent.emails.some(e => e.meta?.notificationType === 'tip_transfer_waiting_owner'), 'the owner is told a share is waiting');
  const helperPush = sent.pushes.find(p => p.userId === HELPER && p.meta.notificationType === 'customer_tip');
  assert.equal(helperPush.payload.title, 'You got a $4.00 tip');
  assert.match(helperPush.payload.body, /when your payout setup is finished/);

  // The helper finishes setup; the daily check sends their share.
  assert.deepEqual(await T.listTipsWithUnsentShares(db), [tip.id]);
  connect.set(HELPER, { ok: true, accountId: 'acct_helper' });
  const healed = await T.reconcileTip({ sb: db, stripe, tip: { ...tip }, now: Date.now() + 3600e3 });
  assert.equal(healed.findings.length, 0);
  const tr2 = stripe.calls.filter(c => c.api === 'transfers.create');
  assert.equal(tr2.length, 2);
  assert.equal(tr2[1].params.destination, 'acct_helper');
  assert.equal(tr2[1].params.amount, 400);
  assert.deepEqual(await T.listTipsWithUnsentShares(db), [], 'nothing left unsent');

  const allocs = (await T.loadTipAllocations(db, { tipIds: [tip.id] })).get(tip.id);
  const views = [LEAD, HELPER].map(id => easerTipView(db.db.booking_tips[0], allocs.find(a => a.easerId === id), id));
  assert.equal(views[0].line, 'Your share of the $10.01 tip: $6.01');
  assert.equal(views[1].line, 'Your share of the $10.01 tip: $4.00');
  assert.equal(views[0].feeCents, 0, 'no fee is ever shown to an Easer for a platform tip');
  const summary = summarizeEaserTipViews([views[1]]);
  assert.equal(summary.netCents, 400);
  assert.ok(!/You keep/.test(read('api/assembler/_easer-tips.js')), 'no "You keep $X after Stripe\'s fee" line');
  console.log('PASS a crew tip is split by pay; a waiting share waits for its Easer and is sent when they are ready');
}

// ── 7. Before migration 143: the audit trail holds the shares ───────────────
{
  const { db, stripe } = freshWorld({ crew: true, missingTables: ['booking_tip_transfers'], legacyTipStatusCheck: true });
  assert.ok(T.isMissingTipTransfersTable({ code: 'PGRST205', message: "Could not find the table 'public.booking_tip_transfers' in the schema cache" }),
    'the real error production returned on 2026-12-20 is recognised');
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  stripe.pay(db.db.booking_tips[0].stripe_payment_intent_id);
  const confirm = await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(confirm.statusCode, 200);
  const tip = db.db.booking_tips[0];
  const fromAudit = (await T.loadTipAllocations(db, { tipIds: [tip.id] })).get(tip.id);
  assert.deepEqual(fromAudit.map(a => [a.easerId, a.amountCents, a.status, a.source]), [[LEAD, 1200, 'sent', 'audit'], [HELPER, 800, 'sent', 'audit']]);
  assert.equal(stripe.calls.filter(c => c.api === 'transfers.create').length, 2);
  const mine = (await T.loadTipAllocations(db, { easerId: HELPER })).get(tip.id);
  assert.equal(mine[0].amountCents, 800, 'an Easer finds their share by their id');

  // A partial refund under the old CHECK: recorded as succeeded with the exact amount.
  stripe.intents.get(tip.stripe_payment_intent_id).latest_charge.amount_refunded = 500;
  const charge = stripe.intents.get(tip.stripe_payment_intent_id).latest_charge;
  await T.syncTipRefund({ sb: db, stripe, tip: { ...tip }, charge });
  assert.equal(db.db.booking_tips[0].status, 'succeeded', 'partially_refunded falls back to its older status');
  assert.equal(db.db.booking_tips[0].refunded_cents, 500, 'and the refunded amount is exact');
  const rev = stripe.calls.filter(c => c.api === 'transfers.createReversal');
  assert.deepEqual(rev.map(c => c.params.amount), [300, 200], 'each share gives back its part');
  console.log('PASS before migration 143 the shares live in the audit trail and new statuses fall back');
}

// ── 8. Refunds and disputes: in proportion, never the booking ──────────────
{
  const { db, stripe } = freshWorld({ crew: true });
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1000 } });
  stripe.pay(db.db.booking_tips[0].stripe_payment_intent_id);
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  const tip = () => ({ ...db.db.booking_tips[0] });
  const charge = () => stripe.intents.get(tip().stripe_payment_intent_id).latest_charge;

  charge().amount_refunded = 500;
  await T.syncTipRefund({ sb: db, stripe, tip: tip(), charge: charge() });
  assert.equal(tip().status, 'partially_refunded');
  let rev = stripe.calls.filter(c => c.api === 'transfers.createReversal');
  assert.deepEqual(rev.map(c => c.params.amount), [300, 200]);
  await T.syncTipRefund({ sb: db, stripe, tip: tip(), charge: charge() });
  assert.equal(stripe.calls.filter(c => c.api === 'transfers.createReversal').length, 2, 'the same refund twice reverses once');

  const lost = await T.syncTipDispute({ sb: db, stripe, tip: tip(), dispute: { id: 'dp_1', status: 'lost', amount: 1000 } });
  assert.equal(lost.status, 'dispute_lost');
  rev = stripe.calls.filter(c => c.api === 'transfers.createReversal');
  assert.deepEqual(rev.slice(2).map(c => c.params.amount), [300, 200], 'a lost dispute takes back the rest, in proportion');
  const shares = db.db.booking_tip_transfers;
  assert.deepEqual(shares.map(s => s.reversed_cents), [600, 400], 'never more than each share');
  assert.equal(bookingWrites(db).length, 0, 'refunds and disputes never write to the booking');
  assert.ok(sent.pushes.some(p => p.meta.notificationType === 'customer_tip_reversed'), 'the Easers are told');
  assert.equal(T.tipStatusForDispute('needs_response'), 'disputed');
  assert.equal(T.tipStatusForDispute('won'), 'dispute_won');
  assert.equal(T.tipStatusForDispute('lost'), 'dispute_lost');

  // A won dispute moves no money.
  const w2 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 1000 } });
  w2.stripe.pay(w2.db.db.booking_tips[0].stripe_payment_intent_id);
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  await T.syncTipDispute({ sb: w2.db, stripe: w2.stripe, tip: { ...w2.db.db.booking_tips[0] }, dispute: { id: 'dp_2', status: 'won', amount: 1000 } });
  assert.equal(w2.stripe.calls.filter(c => c.api === 'transfers.createReversal').length, 0);
  assert.equal(w2.db.db.booking_tips[0].status, 'dispute_won');

  const webhook = read('api/assembler/stripe-webhook.js');
  const refundCase = webhook.slice(webhook.indexOf("case 'charge.refunded'"));
  assert.ok(refundCase.indexOf('syncTipRefund') > -1 && refundCase.indexOf('syncTipRefund') < refundCase.indexOf('syncEaserApplicationFeeRefund'),
    'the webhook handles a tip refund before any booking refund logic');
  assert.ok(/pi\.metadata\?\.type === 'tip'/.test(webhook), 'payment_intent.succeeded settles a tip');
  assert.ok(/syncTipDispute/.test(webhook), 'a dispute on a tip is handled');
  console.log('PASS refunds and disputes take shares back in proportion, once, and never touch the booking');
}

// ── 9. The owner refund ─────────────────────────────────────────────────────
{
  const { db, stripe } = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  stripe.pay(db.db.booking_tips[0].stripe_payment_intent_id);
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  const tipId = db.db.booking_tips[0].id;

  ownerAllowed = false;
  assert.equal((await call(ownerTipsRoute, { body: { tipId } })).statusCode, 401, 'owner only');
  assert.equal(stripe.calls.filter(c => c.api === 'refunds.create').length, 0);

  ownerAllowed = true;
  const list = await call(ownerTipsRoute, { method: 'GET' });
  assert.equal(list.statusCode, 200);
  assert.equal(list.body.tips.length, 1);
  assert.equal(list.body.summary.paidToEasersCents, 2000, 'tips are shown as paid to Easers');
  assert.equal(list.body.summary.platformFeeCents, 89, 'the Stripe fee on tips is our cost');
  assert.match(list.body.tips[0].stripeUrl, /dashboard\.stripe\.com\/test\/payments\/pi_/);

  const refund = await call(ownerTipsRoute, { body: { tipId } });
  assert.equal(refund.statusCode, 200);
  const r1 = stripe.calls.filter(c => c.api === 'refunds.create');
  assert.equal(r1.length, 1);
  assert.equal(r1[0].options.idempotencyKey, `tip-refund-${tipId}-2000`);
  assert.equal(db.db.booking_tips[0].status, 'refunded');
  assert.equal(stripe.calls.filter(c => c.api === 'transfers.createReversal')[0].params.amount, 2000);
  const again = await call(ownerTipsRoute, { body: { tipId } });
  assert.equal(again.statusCode, 409, 'a second click refunds nothing');
  assert.equal(stripe.calls.filter(c => c.api === 'refunds.create').length, 1);

  db.db.booking_tips.push({ id: 'legacy-tip', booking_id: 'b-old', easer_id: LEAD, amount_cents: 1000, stripe_account_id: 'acct_lead', stripe_payment_intent_id: 'pi_old', status: 'succeeded', refunded_cents: 0 });
  const legacy = await call(ownerTipsRoute, { body: { tipId: 'legacy-tip' } });
  assert.equal(legacy.body.code, 'LEGACY_DIRECT_CHARGE', 'a tip charged on an Easer\'s own account is refunded there');
  console.log('PASS the owner sees every tip, and refunds one once, owner only');
}

// ── 10. Reconciliation records what Stripe took ─────────────────────────────
{
  const { db, stripe } = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  stripe.pay(db.db.booking_tips[0].stripe_payment_intent_id);
  db.db.booking_tips[0].created_at = new Date(Date.now() - 3 * 3600e3).toISOString();
  const out = await T.reconcileTip({ sb: db, stripe, tip: { ...db.db.booking_tips[0] } });
  assert.deepEqual(out.fixed.map(f => f.kind), ['tip_recorded_from_stripe'], 'a paid tip nobody recorded is recorded');
  assert.equal(db.db.booking_tips[0].status, 'succeeded');
  assert.equal(stripe.calls.filter(c => c.api === 'transfers.create').length, 1, 'and its transfer is sent');

  // A transfer created whose answer was lost: adopted from Stripe, not sent again.
  const w2 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  w2.stripe.pay(w2.db.db.booking_tips[0].stripe_payment_intent_id);
  const tipRow = w2.db.db.booking_tips[0];
  w2.stripe.transferLog.push({ id: 'tr_lost', transfer_group: `tip_${tipRow.id}`, destination: 'acct_lead', amount: 2000, created: 1766300000, metadata: { type: 'tip', tip_id: tipRow.id, easer_id: LEAD } });
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(w2.stripe.calls.filter(c => c.api === 'transfers.create').length, 0, 'a transfer Stripe already has is never sent twice');
  assert.equal(w2.db.db.booking_tip_transfers[0].stripe_transfer_id, 'tr_lost');

  // A tip the customer never finished is closed after a day, quietly.
  const w3 = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  const open = w3.db.db.booking_tips[0];
  open.created_at = new Date(Date.now() - 2 * 3600e3).toISOString();
  assert.equal((await T.reconcileTip({ sb: w3.db, stripe: w3.stripe, tip: { ...open } })).closed, undefined, 'a recent unfinished tip is left open');
  assert.equal(w3.db.db.booking_tips[0].status, 'pending');
  open.created_at = new Date(Date.now() - (T.ABANDONED_TIP_HOURS + 1) * 3600e3).toISOString();
  const emailsBefore = sent.emails.length;
  const closedOut = await T.reconcileTip({ sb: w3.db, stripe: w3.stripe, tip: { ...open } });
  assert.equal(closedOut.closed, true, 'a day-old unfinished tip is closed');
  assert.equal(w3.db.db.booking_tips[0].status, 'failed');
  assert.equal(w3.stripe.intents.get(open.stripe_payment_intent_id).status, 'canceled');
  assert.ok(sent.activity.some(a => a.eventType === 'tip_abandoned' && /Nothing was charged/.test(a.description)), 'the timeline says it ended');
  assert.equal(sent.emails.length, emailsBefore, 'nobody is emailed about it');
  assert.equal(closedOut.fixed.length + closedOut.findings.length, 0);
  console.log('PASS reconciliation records a paid tip, adopts a lost transfer answer, and closes an unfinished tip');
}

// ── 11. Tax ─────────────────────────────────────────────────────────────────
{
  assert.equal(necThresholdCents(2025), 60000);
  assert.equal(necThresholdCents(2026), 200000);
  assert.equal(necThresholdCents(2027), 210000);
  assert.equal(necThresholdCents(2028), null, 'an unpublished year is unknown, never guessed');
  assert.equal(TIP_OCCUPATION_CODE, '401');
  assert.equal(FILE_EVEN_IF_BELOW_THRESHOLD, null, 'waits for the CPA (backlog TIP-1099 D3)');
  const income = tipIncomeForYear([
    { easerId: 'L', amountCents: 2000, status: 'sent', stripeTransferId: 'tr_1', fundsAvailableAt: '2027-01-02T00:00:00Z', sentAt: '2026-12-31T22:00:00Z', destinationAccountId: 'acct_lead' },
    { easerId: 'L', amountCents: 1000, status: 'sent', stripeTransferId: 'tr_2', fundsAvailableAt: '2026-06-01T00:00:00Z', destinationAccountId: 'acct_lead' },
    { easerId: 'H', amountCents: 800, status: 'waiting', stripeTransferId: null, fundsAvailableAt: '2026-06-01T00:00:00Z' },
  ], 2026);
  assert.equal(income.get('L').tipCents, 1000, 'a tip counts in the year its funds were available');
  assert.equal(income.has('H'), false, 'a share not sent is not income yet');
  const csv = stripeTipUpdateCsv([{ name: 'Dana', cashTipsCents: 1000, tipAccountIds: ['acct_lead'] }]);
  assert.equal(csv, 'stripe_account_id,cash_tips,ttoc\nacct_lead,10.00,401\n');
  // Only what is settled: which form carries tips waits for the CPA (TIP-1099-CPA D2, D3).
  assert.equal(EASER_TIP_TAX_SENTENCE, 'Tips are yours in full and count as your income.');
  assert.doesNotMatch(EASER_TIP_TAX_SENTENCE, /1099|form|line/i, 'no form is promised to an Easer');
  console.log('PASS tax: thresholds by year, tips by the year funds were available, box 1b/1c file');
}

// ── 12. Customer words ──────────────────────────────────────────────────────
{
  for (const [key, text] of Object.entries(T.TIP_CUSTOMER_MESSAGES)) {
    assert.ok(!/stripe|payment ?intent|requires_|card_error|status|webhook|transfer/i.test(text), `${key} uses plain words: ${text}`);
  }
  assert.equal(T.tipStatusMessage('requires_payment_method'), 'Your card was not charged. Try again or use another card.');
  assert.equal(T.tipStatusMessage('processing'), T.TIP_CUSTOMER_MESSAGES.stillProcessing);
  const route = read('api/booking/tip.js');
  assert.ok(!/err\.message[^\n]*res\.status|error:\s*err/.test(route), 'Stripe\'s own error text never reaches the customer');
  console.log('PASS the customer reads plain words, never Stripe\'s');
}

// ════════════════════════════════════════════════════════════════════════════
// 13 to 22. Review findings, 2026-12-20. Each case runs on its own and every
// failure is listed, so the whole set shows what is broken at once.
// ════════════════════════════════════════════════════════════════════════════
const reviewFailures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    reviewFailures.push(name);
    console.error(`FAIL ${name}\n  ${err?.message || err}`);
  }
}
async function paidTip(world, amountCents) {
  await call(tipRoute, { body: { ...link, action: 'send', amountCents } });
  world.stripe.pay(world.db.db.booking_tips[0].stripe_payment_intent_id);
  const confirm = await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(confirm.statusCode, 200, 'the tip is paid and confirmed');
  return world.db.db.booking_tips[0];
}
const tipRow = world => ({ ...world.db.db.booking_tips[0] });
const chargeOf = world => world.stripe.intents.get(world.db.db.booking_tips[0].stripe_payment_intent_id).latest_charge;
const reversalsOf = world => world.stripe.calls.filter(c => c.api === 'transfers.createReversal');
const pushesOf = (type, userId = null) => sent.pushes.filter(p => p.meta.notificationType === type && (!userId || p.userId === userId));

await check('13. a refund after a transfer whose answer was lost takes it back from Stripe\'s record, never cancels it', async () => {
  const w = freshWorld();
  w.stripe.loseTransferAnswer = true;
  const tip = await paidTip(w, 2000);
  const share = () => w.db.db.booking_tip_transfers.find(r => r.easer_id === LEAD);
  assert.equal(share().status, 'sending', 'the answer was lost: the record says sending');
  assert.equal(share().stripe_transfer_id, null);
  const trX = w.stripe.transferLog[0];
  assert.equal(trX.amount, 2000, 'but Stripe made the transfer');

  ownerAllowed = true;
  const res = await call(ownerTipsRoute, { body: { tipId: tip.id } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(reversalsOf(w).map(c => [c.id, c.params.amount]), [[trX.id, 2000]], 'the Easer gives the $20 back');
  assert.equal(w.stripe.transferLog[0].amount_reversed, 2000);
  assert.equal(share().status, 'sent', 'the transfer is adopted, never called unsent');
  assert.equal(share().stripe_transfer_id, trX.id);
  assert.equal(share().reversed_cents, 2000);
  assert.deepEqual(await T.listTipsWithUnsentShares(w.db), []);
  await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: Date.now() + 3600e3 });
  assert.equal(reversalsOf(w).length, 1, 'nothing is taken twice');
});

await check('13b. a partial refund after a lost transfer answer is taken back at Stripe, and the books match Stripe', async () => {
  const w = freshWorld();
  w.stripe.loseTransferAnswer = true;
  await paidTip(w, 2000);
  chargeOf(w).amount_refunded = 500;
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: chargeOf(w) });
  for (let day = 0; day < 2; day += 1) await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: Date.now() + 3600e3 });
  const share = w.db.db.booking_tip_transfers.find(r => r.easer_id === LEAD);
  assert.equal(w.stripe.transferLog.length, 1, 'never a second transfer');
  assert.equal(w.stripe.transferLog[0].amount_reversed, 500, 'Stripe shows the $5 taken back');
  assert.equal(share.reversed_cents, 500);
  assert.equal(share.status, 'sent');
});

await check('13c. a reversal whose record failed is never taken twice', async () => {
  const w = freshWorld();
  await paidTip(w, 2000);
  chargeOf(w).amount_refunded = 500;
  w.db.failWrites.add('booking_tip_transfers');
  w.db.failWrites.add('financial_event_audit');
  await assert.rejects(T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: chargeOf(w) }), /could not be recorded|could not be saved/);
  w.db.failWrites.clear();
  assert.equal(w.stripe.transferLog[0].amount_reversed, 500, 'Stripe took the $5');
  chargeOf(w).amount_refunded = 1000;
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: chargeOf(w) });
  assert.equal(w.stripe.transferLog[0].amount_reversed, 1000, 'a $10 refund takes back $10 in total, not $15');
  assert.equal(w.db.db.booking_tip_transfers[0].reversed_cents, 1000);
});

await check('14. refund events out of order never lower the books, and one refund is told once', async () => {
  const w = freshWorld();
  const tip = await paidTip(w, 1000);
  chargeOf(w).amount_refunded = 1000;
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: { ...chargeOf(w), amount_refunded: 1000 } });
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: { ...chargeOf(w), amount_refunded: 500 } });
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: { ...tip, refunded_cents: 0 }, charge: { ...chargeOf(w), amount_refunded: 500 } });
  assert.equal(tipRow(w).refunded_cents, 1000, 'an older event never lowers the refunded amount');
  assert.equal(tipRow(w).status, 'refunded');
  assert.equal(pushesOf('customer_tip_reversed').length, 1, 'the Easer is told once');
  ownerAllowed = true;
  const list = await call(ownerTipsRoute, { method: 'GET' });
  assert.equal(list.body.tips[0].canRefund, false, 'a fully refunded tip offers no refund');

  // The owner's refund and the webhook for it: both read the row before either wrote.
  const c = freshWorld({ crew: true });
  const crewTip = await paidTip(c, 3000);
  const stale = tipRow(c);
  const res = await call(ownerTipsRoute, { body: { tipId: crewTip.id } });
  assert.equal(res.statusCode, 200);
  await T.syncTipRefund({ sb: c.db, stripe: c.stripe, tip: stale, charge: chargeOf(c), source: 'stripe_webhook' });
  assert.equal(pushesOf('customer_tip_reversed', LEAD).length, 1, 'the lead is told once');
  assert.equal(pushesOf('customer_tip_reversed', HELPER).length, 1, 'the helper is told once');
  assert.equal(sent.activity.filter(a => a.eventType === 'tip_refunded').length, 1, 'one timeline row');
  assert.deepEqual(reversalsOf(c).map(r => r.params.amount).sort((a, b) => a - b), [1200, 1800], 'each share taken back once');
});

for (const outcome of ['won', 'lost']) {
  await check(`15. before migration 143, a ${outcome} tip dispute is told once, not every day`, async () => {
    const w = freshWorld({ missingTables: ['booking_tip_transfers'], legacyTipStatusCheck: true });
    await paidTip(w, 2000);
    chargeOf(w).disputed = true;
    w.stripe.disputeList = [{ id: 'dp_1', status: 'needs_response', amount: 2000, created: 1 }];
    const later = Date.now() + 3600e3;
    const opened = await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: later });
    assert.equal(tipRow(w).status, 'disputed');
    assert.equal(opened.fixed.filter(f => f.kind === 'tip_dispute_recorded').length, 1);
    w.stripe.disputeList = [{ id: 'dp_1', status: outcome, amount: 2000, created: 1 }];
    const days = [];
    for (let day = 0; day < 3; day += 1) days.push(await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: later }));
    assert.equal(tipRow(w).status, outcome === 'won' ? 'succeeded' : 'disputed', 'the older status is what the old CHECK allows');
    assert.deepEqual(days.map(d => d.fixed.filter(f => f.kind === 'tip_dispute_recorded').length), [1, 0, 0], 'listed as fixed once');
    const pattern = outcome === 'won' ? /closed in our favor/ : /took back/;
    assert.equal(pushesOf('customer_tip_reversed', LEAD).filter(p => pattern.test(p.payload.body)).length, 1, 'the Easer is told once');
    assert.equal(sent.activity.filter(a => a.eventType === 'tip_disputed').length, 2, 'opened, then the outcome: two timeline rows');
    if (outcome === 'lost') assert.equal(w.stripe.transferLog[0].amount_reversed, 2000, 'a lost dispute takes the share back once');
  });
}

await check('16. a lost dispute after a partial refund takes back the refund plus the dispute', async () => {
  const w = freshWorld();
  await paidTip(w, 1000);
  chargeOf(w).amount_refunded = 300;
  await T.syncTipRefund({ sb: w.db, stripe: w.stripe, tip: tipRow(w), charge: chargeOf(w) });
  await T.syncTipDispute({ sb: w.db, stripe: w.stripe, tip: tipRow(w), dispute: { id: 'dp_9', status: 'lost', amount: 700 } });
  assert.deepEqual(reversalsOf(w).map(r => r.params.amount), [300, 700]);
  assert.equal(w.stripe.transferLog[0].amount_reversed, 1000, 'the customer got $10 back in total, and so does the platform');
});

await check('17. the owner is never told "nothing changed" once Stripe has refunded', async () => {
  ownerAllowed = true;
  const a = freshWorld();
  const tip = await paidTip(a, 2000);
  a.stripe.failRetrieveOnce = true;
  const r1 = await call(ownerTipsRoute, { body: { tipId: tip.id } });
  assert.equal(r1.statusCode, 200, 'the refund happened');
  assert.equal(r1.body.syncPending, true);
  assert.match(r1.body.message, /^Refunded in Stripe\./);
  assert.doesNotMatch(JSON.stringify(r1.body), /Nothing changed|did not refund/);
  assert.ok(a.db.db.financial_event_audit.some(r => r.event_type === 'tip_refund_owner'), 'the refund is audited before anything else can fail');
  await T.syncTipRefund({ sb: a.db, stripe: a.stripe, tip: tipRow(a), charge: chargeOf(a), source: 'stripe_webhook' });
  assert.equal(tipRow(a).status, 'refunded', 'the webhook finishes the record');
  assert.equal(a.stripe.transferLog[0].amount_reversed, 2000);

  const b = freshWorld();
  const tipB = await paidTip(b, 2000);
  b.db.failWrites.add('booking_tips');
  const r2 = await call(ownerTipsRoute, { body: { tipId: tipB.id } });
  b.db.failWrites.clear();
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.body.syncPending, true, 'a failed tip row update after the refund is not called a failed refund');

  const c = freshWorld();
  const tipC = await paidTip(c, 2000);
  c.stripe.refundError = Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' });
  const r3 = await call(ownerTipsRoute, { body: { tipId: tipC.id } });
  assert.equal(r3.statusCode, 502);
  assert.match(r3.body.error, /not known/, 'no answer from Stripe is said as unknown');
  assert.doesNotMatch(r3.body.error, /Nothing changed/);

  c.stripe.refundError = Object.assign(new Error('Charge ch_x has already been refunded.'), { type: 'StripeInvalidRequestError' });
  const r4 = await call(ownerTipsRoute, { body: { tipId: tipC.id } });
  assert.equal(r4.statusCode, 502);
  assert.equal(r4.body.error, 'Stripe did not refund the tip: Charge ch_x has already been refunded. Nothing changed here.',
    'only a refusal from Stripe is reported as "did not refund"');
  const ui = read('owner/index.html');
  assert.ok(!/The tip was not refunded/.test(ui), 'the dashboard never claims a refund failed when it cannot know');
  assert.ok(/Whether the tip was refunded is not known/.test(ui));
});

await check('18. a lost dispute is money taken back, not money paid to Easers', async () => {
  const w = freshWorld();
  await paidTip(w, 2000);
  await T.syncTipDispute({ sb: w.db, stripe: w.stripe, tip: tipRow(w), dispute: { id: 'dp_3', status: 'lost', amount: 2000 } });
  ownerAllowed = true;
  const list = await call(ownerTipsRoute, { method: 'GET' });
  assert.equal(list.body.summary.customerPaidCents, 2000);
  assert.equal(list.body.summary.disputeLostCents, 2000);
  assert.equal(list.body.summary.paidToEasersCents, 0, 'the list, the shares and the 1099 agree');
  assert.equal(list.body.tips[0].shares[0].reversedCents, 2000);

  // A refunded share the Easer has not given back yet stays with the Easer, and is listed as owed.
  const o = freshWorld();
  const oTip = await paidTip(o, 2000);
  o.stripe.refuseReversalFor.add('acct_lead');
  await call(ownerTipsRoute, { body: { tipId: oTip.id } });
  const oList = await call(ownerTipsRoute, { method: 'GET' });
  assert.equal(oList.body.summary.refundedCents, 2000);
  assert.equal(oList.body.summary.paidToEasersCents, 2000);
  assert.equal(oList.body.summary.owedBackByEasersCents, 2000);
});

await check('19. a share sent in a later year counts in the year it reached the Easer', async () => {
  const income = tipIncomeForYear([
    { easerId: 'H', amountCents: 800, status: 'sent', stripeTransferId: 'tr_h', fundsAvailableAt: '2026-12-30T00:00:00Z', sentAt: '2027-01-10T00:00:00Z', destinationAccountId: 'acct_helper' },
    { easerId: 'L', amountCents: 1200, status: 'sent', stripeTransferId: 'tr_l', fundsAvailableAt: '2026-12-30T00:00:00Z', sentAt: '2026-12-28T00:00:00Z', destinationAccountId: 'acct_lead' },
  ], 2026);
  assert.equal(income.has('H'), false, 'the helper\'s waiting share is not 2026 income');
  assert.equal(income.get('L').tipCents, 1200);
  assert.equal(tipIncomeForYear([{ easerId: 'H', amountCents: 800, status: 'sent', stripeTransferId: 'tr_h', fundsAvailableAt: '2026-12-30T00:00:00Z', sentAt: '2027-01-10T00:00:00Z' }], 2027).get('H').tipCents, 800);

  // End to end: the charge's funds are available Dec 30; the helper is paid Jan 10.
  const w = freshWorld({ crew: true, helperReady: false });
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  w.stripe.pay(w.db.db.booking_tips[0].stripe_payment_intent_id, { availableOn: Date.UTC(2026, 11, 30) / 1000 });
  w.stripe.transferCreated = Date.UTC(2026, 11, 29) / 1000;
  await call(tipRoute, { body: { ...link, action: 'confirm' } });
  connect.set(HELPER, { ok: true, accountId: 'acct_helper' });
  w.stripe.transferCreated = Date.UTC(2027, 0, 10) / 1000;
  await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: Date.now() + 3600e3 });
  const shares = (await T.loadTipAllocations(w.db, { tipIds: [tipRow(w).id] })).get(tipRow(w).id);
  assert.equal(new Date(shares.find(a => a.easerId === LEAD).fundsAvailableAt).getUTCFullYear(), 2026);
  assert.equal(new Date(shares.find(a => a.easerId === HELPER).fundsAvailableAt).getUTCFullYear(), 2027, 'the helper\'s share lands in 2027, as on Stripe\'s form');
});

await check('20. an Easer reads "Paid" only once Stripe has the transfer', async () => {
  const tip = { id: 't', status: 'succeeded', amount_cents: 2000, stripe_account_id: 'platform', easer_id: LEAD };
  const solo = { amountCents: 2000, basis: 'solo', reversedCents: 0 };
  const line = alloc => easerTipView(tip, alloc, LEAD).line;
  assert.equal(line({ ...solo, status: 'sent', stripeTransferId: 'tr_1' }), 'Paid to your Stripe account.');
  for (const status of ['pending', 'sending']) assert.equal(line({ ...solo, status }), 'On its way to your Stripe account.', status);
  assert.equal(easerTipView(tip, null, LEAD).line, 'On its way to your Stripe account.', 'no share recorded yet');
  assert.equal(line({ ...solo, status: 'waiting', statusReason: 'transfer_refused:insufficient_capabilities_for_transfer' }), 'On its way to your Stripe account.',
    'a transfer Stripe refused is not blamed on payout setup');
  assert.equal(line({ ...solo, status: 'waiting', statusReason: 'easer_cannot_receive:onboarding-incomplete' }), 'Paid to your Stripe account when your payout setup is finished.');
  assert.equal(easerTipView(tip, { amountCents: 800, basis: 'pay_share', reversedCents: 0, status: 'pending' }, HELPER).line,
    'Your share of the $20.00 tip: $8.00. On its way to your Stripe account.');

  // The route: Stripe's transfer list fails once at confirm, so nothing is sent yet.
  const w = freshWorld();
  await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
  w.stripe.pay(w.db.db.booking_tips[0].stripe_payment_intent_id);
  w.stripe.failListTimes = 1;
  const confirm = await call(tipRoute, { body: { ...link, action: 'confirm' } });
  assert.equal(confirm.statusCode, 200);
  assert.equal(w.stripe.transferLog.length, 0);
  const alloc = (await T.loadTipAllocations(w.db, { tipIds: [tipRow(w).id] })).get(tipRow(w).id)[0];
  assert.equal(alloc.status, 'pending');
  assert.equal(easerTipView(tipRow(w), alloc, LEAD).line, 'On its way to your Stripe account.');
  assert.match(pushesOf('customer_tip', LEAD)[0].payload.body, /It is on its way to your Stripe account\./);
});

await check('21. each Easer is told what this refund takes from them, never their whole share', async () => {
  const w = freshWorld({ crew: true });
  const tip = await paidTip(w, 3000);
  assert.deepEqual(w.db.db.booking_tip_transfers.map(r => r.amount_cents), [1800, 1200]);
  w.stripe.refuseReversalFor.add('acct_helper');
  ownerAllowed = true;
  const res = await call(ownerTipsRoute, { body: { tipId: tip.id, amountCents: 500 } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body.message, /One Easer share could not be taken back yet/);
  const lead = pushesOf('customer_tip_reversed', LEAD);
  const helper = pushesOf('customer_tip_reversed', HELPER);
  assert.equal(lead.length, 1);
  assert.equal(lead[0].payload.body, '$3.00 of your tip for Furniture Assembly went back to the customer.');
  assert.equal(helper.length, 1);
  assert.equal(helper[0].payload.body, '$2.00 of your tip for Furniture Assembly went back to the customer. It will be taken from your Stripe balance.');
});

await check('22. the Easers\' tax sentence promises no form', async () => {
  assert.equal(EASER_TIP_TAX_SENTENCE, 'Tips are yours in full and count as your income.');
});

// Review finding TIP-SPLIT-CREW-READ-FAILURE-PAYS-LEAD: the real crew loader
// used to answer a failed read with "no crew", the split was saved as the
// lead's alone, and the helper's share went to the lead for good.
await check('23. a crew that cannot be read splits nothing and pays nobody until it can', async () => {
  crewLoader = realLoadCrew;
  try {
    const w = freshWorld({ crew: true });
    await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
    w.stripe.pay(tipRow(w).stripe_payment_intent_id);
    // Both reads at confirm fail: the route's own and the one at settlement.
    w.db.failReads.set('booking_crew', 2);
    const confirm = await call(tipRoute, { body: { ...link, action: 'confirm' } });
    assert.equal(confirm.statusCode, 200, 'the customer\'s paid tip is recorded');
    assert.equal(tipRow(w).status, 'succeeded');
    assert.deepEqual((w.db.db.booking_tip_transfers || []).map(r => [r.easer_id, r.amount_cents, r.share_basis]), [], 'no split is saved from a failed read');
    assert.deepEqual(w.stripe.transferLog.map(t => [t.destination, t.amount]), [], 'nobody is paid from a failed read');
    assert.equal(confirm.body.sentence, null, 'no sentence about who gets it while the crew is unknown');
    assert.ok(w.db.db.financial_event_audit.some(r => r.event_type === 'tip_transfer_error'), 'the owner trail records the unsent shares');

    // Reconciliation reads the crew and splits it by pay.
    const healed = await T.reconcileTip({ sb: w.db, stripe: w.stripe, tip: tipRow(w), now: Date.now() + 3600e3 });
    assert.deepEqual(healed.findings, []);
    assert.deepEqual(w.db.db.booking_tip_transfers.map(r => [r.easer_id, r.amount_cents, r.share_basis]),
      [[LEAD, 1200, 'pay_share'], [HELPER, 800, 'pay_share']]);
    assert.deepEqual(w.stripe.transferLog.map(t => [t.destination, t.amount]), [['acct_lead', 1200], ['acct_helper', 800]]);

    // No tip is offered or started while who shares it is unknown.
    const q = freshWorld({ crew: true });
    q.db.failReads.set('booking_crew', 1);
    const quote = await call(tipRoute, { body: { ...link, action: 'quote' } });
    assert.equal(quote.statusCode, 503, 'no tip is offered while who shares it is unknown');
    assert.equal(quote.body.error, 'We could not start your tip just now. Try again in a minute.');
    q.db.failReads.set('booking_crew', 1);
    const send = await call(tipRoute, { body: { ...link, action: 'send', amountCents: 2000 } });
    assert.equal(send.statusCode, 503);
    assert.equal(q.stripe.calls.filter(c => c.api === 'paymentIntents.create').length, 0, 'nothing is charged');
    assert.equal((await call(tipRoute, { body: { ...link, action: 'quote' } })).body.crew, true, 'the next read works');

    // A database without booking_crew has no crew: the lead's alone, as before.
    const solo = freshWorld({ missingTables: ['booking_crew'] });
    await paidTip(solo, 1500);
    assert.deepEqual(solo.stripe.transferLog.map(t => [t.destination, t.amount]), [['acct_lead', 1500]]);
  } finally {
    crewLoader = plainLoadCrew;
  }
});

if (reviewFailures.length) {
  console.error(`\ntest-tips-platform-charges: ${reviewFailures.length} review case(s) failed:\n  - ${reviewFailures.join('\n  - ')}`);
  process.exit(1);
}

console.log('\ntest-tips-platform-charges: all checks passed');

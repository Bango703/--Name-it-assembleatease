#!/usr/bin/env node
// Quote and Case Agent, PR 1: what the customer is told while a request waits
// for us, and the owner's "Real customer" action on the Leads board.
//
// A custom quote waiting for its price used to read "Booking received. We will
// confirm your appointment shortly." on the tracker, in the app and in the AI's
// booking facts: an appointment nobody had confirmed, and no word about the
// price. The contact form said "We will get back to you quickly." Both now say
// the one thing that is true and owned: we reply, usually within one business
// day. That promise is held by the owner's alarm ladder (api/_lead-queue.js,
// api/cron/ops-alert.js), so this test also fails if the promise loses its
// backing.
//
// Seat 15: the fact and the next action, never why; no internal terms.
// Article 16: nothing here may claim what the server has not confirmed.

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { customerStatusLabel, QUOTE_REQUESTED_STATUS, QUOTE_REPLY_NEEDED_STATUS } from '../api/booking/_customer-status.js';
import { quoteStatusContexts } from '../api/booking/_quote-turn.js';
import { isQuoteAwaitingPrice } from '../api/booking/_quote-state.js';
import { findCustomerLanguageViolations, findJustifyingCopy } from '../api/_customer-language.js';
import { LEAD_SOURCES } from '../api/_lead-queue.js';
import { replyDeadline, supportHours, parseSupportHours, DEFAULT_SUPPORT_HOURS } from '../api/_business-hours.js';
import handler, {
  LEAD_ACTIONS,
  LEAD_VERDICT_EVENT,
  normalizeLeadAction,
  releaseLead,
  validateLeadAction,
} from '../api/owner/quote-agent.js';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
// Windows checkouts carry CRLF; CI carries LF. Match on one.
const read = async path => (await readFile(join(ROOT, path), 'utf8')).replace(/^﻿/, '').replace(/\r\n/g, '\n');

const PROMISE = "We'll reply, usually within one business day.";
const QUOTE_STEP_TWO = 'Usually within one business day. Nothing is booked until you approve it.';
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

// ── 1. The tracker status for a quote waiting for its price ─────────────────
assert.deepEqual(QUOTE_REQUESTED_STATUS, {
  label: 'Quote requested',
  detail: "We'll email your price, usually within one business day.",
});
assert.ok(Object.isFrozen(QUOTE_REQUESTED_STATUS), 'the quote status is one frozen value, not copied text');

const pendingQuote = { status: 'pending', payment_status: 'not_required', payment_method_type: 'card' };
const legacyQuote = { status: 'pending', payment_status: 'card_saved' };
for (const [name, booking] of [['no-card quote', pendingQuote], ['legacy card_saved quote', legacyQuote]]) {
  assert.ok(isQuoteAwaitingPrice(booking), `${name} is a quote waiting for its price`);
  const status = customerStatusLabel(booking);
  assert.deepEqual(status, QUOTE_REQUESTED_STATUS, `${name} reads "Quote requested"`);
  status.label = 'mutated';
  assert.equal(customerStatusLabel(booking).label, 'Quote requested', 'a caller cannot change the shared value');
}

// Everything that is not a quote waiting for its price keeps its words.
const unchanged = [
  // An ordinary booking still waiting for its card hold.
  [{ status: 'pending', payment_status: 'pending' }, 'Booking received'],
  // A no-charge booking with no card type (owner-entered work) is not a quote.
  [{ status: 'pending', payment_status: 'not_required' }, 'Booking received'],
  [{ status: 'pending', payment_status: 'not_required', payment_method_type: null }, 'Booking received'],
  // A quote the owner has priced and sent: the customer approves it.
  [{ status: 'pending', payment_status: 'quote_pending_approval', payment_method_type: 'card' }, 'Your price is ready'],
  // A confirmed booking whose card was saved is an appointment, not a quote.
  [{ status: 'confirmed', payment_status: 'card_saved' }, 'Booked'],
  [{ status: 'confirmed', payment_status: 'authorized' }, 'Booked'],
  [{ status: 'cancelled', payment_status: 'card_saved' }, 'Booking cancelled'],
];
for (const [booking, label] of unchanged) {
  assert.equal(customerStatusLabel(booking).label, label,
    `${JSON.stringify(booking)} should still read "${label}"`);
}

// ── 1b. After we message the customer, the status says we wait on them ─────
// Review, 2026-12-19: the owner asked a question on an unpriced quote, the
// Leads board moved it to "Waiting on customer", and the tracker still said
// "We'll email your price". One rule (api/booking/_quote-turn.js) now tells
// both sides who moves next. An automatic AI reply is not us asking.
assert.deepEqual(QUOTE_REPLY_NEEDED_STATUS, {
  label: 'Quote requested',
  detail: "We sent you a message about your request. Reply to it and we'll email your price.",
});
assert.ok(Object.isFrozen(QUOTE_REPLY_NEEDED_STATUS));
assert.deepEqual(customerStatusLabel(pendingQuote, { quoteWaitingOnCustomer: true }), QUOTE_REPLY_NEEDED_STATUS);
assert.deepEqual(customerStatusLabel(pendingQuote, { quoteWaitingOnCustomer: false }), QUOTE_REQUESTED_STATUS);
assert.equal(customerStatusLabel({ status: 'confirmed', payment_status: 'authorized' }, { quoteWaitingOnCustomer: true }).label,
  'Booked', 'the quote context never changes a booking that is not a quote');

function fakeDb(tables) {
  const reads = [];
  return {
    reads,
    from(table) {
      const query = { table, filters: [] };
      reads.push(query);
      const chain = {
        select() { return chain; },
        in(col, vals) { query.filters.push(['in', col, vals]); return chain; },
        eq(col, val) { query.filters.push(['eq', col, val]); return chain; },
        order() { return chain; },
        limit() { return chain; },
        then(resolve, reject) {
          const t = tables[table];
          const result = t instanceof Error ? { data: null, error: t } : { data: (t || []).filter(row =>
            query.filters.every(([op, col, val]) => op === 'in' ? val.includes(row[col]) : row[col] === val)), error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return chain;
    },
  };
}
{
  const t0 = Date.parse('2026-12-18T15:00:00Z');
  const at = mins => new Date(t0 + mins * 60000).toISOString();
  const asked = { id: 'b-asked', ...pendingQuote };
  const replied = { id: 'b-replied', ...pendingQuote };
  const autoOnly = { id: 'b-auto', ...pendingQuote };
  const untouched = { id: 'b-new', ...pendingQuote };
  const priced = { id: 'b-priced', status: 'pending', payment_status: 'quote_pending_approval', payment_method_type: 'card' };
  const messages = [
    { id: 'm1', booking_id: 'b-asked', sender: 'customer', recipient_type: 'owner', created_at: at(0) },
    { id: 'm2', booking_id: 'b-asked', sender: 'owner', recipient_type: 'customer', created_at: at(30) },
    { id: 'm3', booking_id: 'b-replied', sender: 'owner', recipient_type: 'customer', created_at: at(30) },
    { id: 'm4', booking_id: 'b-replied', sender: 'customer', recipient_type: 'owner', created_at: at(60) },
    { id: 'm5', booking_id: 'b-auto', sender: 'owner', recipient_type: 'customer', created_at: at(30) },
    { id: 'm6', booking_id: 'b-priced', sender: 'owner', recipient_type: 'customer', created_at: at(30) },
  ];
  const drafts = [{ booking_id: 'b-auto', sent_message_id: 'm5', status: 'auto_sent' }];
  const db = fakeDb({ messages, ai_assist_drafts: drafts });
  const contexts = await quoteStatusContexts(db, [asked, replied, autoOnly, untouched, priced]);
  const say = b => customerStatusLabel(b, contexts.get(b.id)).detail;
  assert.equal(say(asked), QUOTE_REPLY_NEEDED_STATUS.detail, 'we asked last: the customer is told to reply');
  assert.equal(say(replied), QUOTE_REQUESTED_STATUS.detail, 'they answered: we owe the price again');
  assert.equal(say(autoOnly), QUOTE_REQUESTED_STATUS.detail, 'an automatic AI reply is not us asking');
  assert.equal(say(untouched), QUOTE_REQUESTED_STATUS.detail);
  assert.equal(contexts.has('b-priced'), false, 'a priced quote is not read');
  assert.ok(db.reads.every(r => r.filters.some(([op, col, vals]) => op === 'in' && col === 'booking_id' && !vals.includes('b-priced'))),
    'only quotes waiting for their price are read');

  // A thread that cannot be read leaves the default words: never a claim we could not check.
  const missing = Object.assign(new Error('relation "messages" does not exist'), { code: '42P01' });
  const quiet = console.error; console.error = () => {};
  try {
    const failed = await quoteStatusContexts(fakeDb({ messages: missing, ai_assist_drafts: drafts }), [asked]);
    assert.equal(customerStatusLabel(asked, failed.get(asked.id)).detail, QUOTE_REQUESTED_STATUS.detail);
    const noDrafts = Object.assign(new Error('Could not find the table'), { code: 'PGRST205' });
    const partial = await quoteStatusContexts(fakeDb({ messages, ai_assist_drafts: noDrafts }), [asked, replied]);
    assert.equal(customerStatusLabel(asked, partial.get(asked.id)).detail, QUOTE_REPLY_NEEDED_STATUS.detail,
      'a missing AI-draft table still lets our own message count');
  } finally { console.error = quiet; }
  // Nothing is read for a list without an unpriced quote.
  const none = fakeDb({ messages, ai_assist_drafts: drafts });
  assert.equal((await quoteStatusContexts(none, [priced, { id: 'x', status: 'confirmed', payment_status: 'authorized' }])).size, 0);
  assert.equal(none.reads.length, 0, 'no thread read when no quote waits for its price');
}

// The two pages that show a quote's status pass the thread context.
for (const file of ['api/booking/track.js', 'api/booking/customer-bookings.js']) {
  const src = await read(file);
  check(/quoteStatusContexts\(sb,/.test(src) && /customerStatusLabel\([^\n]*\.get\([^\n]*\.id\)\)/.test(src),
    `${file} must pass quoteStatusContexts(...) to customerStatusLabel so a customer we asked is told to reply`);
}

// ── 2. Every reader hands the status the field that tells a quote apart ────
// isQuoteAwaitingPrice needs payment_method_type. A reader that selects named
// columns and leaves it out shows every new quote as "Booking received", and
// nothing fails. That is the Live Ops sms_consent_at bug
// (scripts/test-readiness-select-parity.mjs) in another place, so: every file
// that calls customerStatusLabel either reads the whole row or names the field,
// or names the file it gets its row from.
const ROW_FROM = {
  // The AI drafts read the booking the runner loaded.
  'api/_ai-assist.js': 'api/_ai-assist-runner.js',
};
async function jsFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await jsFiles(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}
const readers = [];
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  if (rel === 'api/booking/_customer-status.js') continue;
  const src = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  if (!/\bcustomerStatusLabel\s*\(/.test(src)) continue;
  readers.push(rel);
  const source = ROW_FROM[rel] ? await read(ROW_FROM[rel]) : src;
  const whereRowComes = ROW_FROM[rel] || rel;
  const wholeRow = /from\('bookings'\)\s*\.select\('\*'\)/.test(source);
  const namesField = /payment_method_type/.test(source);
  check(wholeRow || namesField,
    `${rel} calls customerStatusLabel, but ${whereRowComes} neither selects '*' from bookings nor names payment_method_type, so a quote reads "Booking received". Add the field, or list where the row comes from in ROW_FROM.`);
}
for (const known of ['api/booking/track.js', 'api/booking/customer-bookings.js', 'api/_customer-push.js', 'api/_ai-assist.js', 'api/_ai-research.js']) {
  check(readers.includes(known), `${known} no longer calls customerStatusLabel; update this test's reader list`);
}

// ── 3. The acknowledgement and contact copy ─────────────────────────────────
const bookingApi = await read('api/booking.js');
check(bookingApi.includes(`<strong style="color:#1a1a1a">We email you a price</strong> — ${QUOTE_STEP_TWO}`),
  'api/booking.js quote acknowledgement step 2 must say we email the price within one business day');
check(!bookingApi.includes('A real person checks your notes'),
  'api/booking.js still says "A real person checks your notes" (it argues; it does not say when the price comes)');
// Only step 2 promises the price email (review, 2026-12-19: two steps both
// did). Step 1 is our review, step 3 the customer's approval; the payment
// facts are unchanged: a card is added at approval, nothing is charged before
// the work is done (owner copy, 2026-12-20, PR #557).
{
  const quoteSteps = bookingApi.slice(bookingApi.indexOf('We review your notes</strong>'), bookingApi.indexOf('You approve it</strong>') + 400);
  check(quoteSteps.length > 400 && (quoteSteps.match(/email you a price|email your price|send the final price|send your price/gi) || []).length === 1,
    'api/booking.js quote steps must promise the price email exactly once (step 2)');
  check((quoteSteps.match(/within one business day/gi) || []).length === 1,
    'api/booking.js quote steps must give the reply time exactly once');
  check(bookingApi.includes(`<strong style="color:#1a1a1a">You approve it</strong> — \${verifiedQuotePaymentMethodId ? 'Nothing is charged until the work is done.' : 'You approve the price and add a card then. Nothing is charged until the work is done.'}`),
    'api/booking.js quote step 3 must be the customer approving and keep the charge timing');
}

const contactApi = await read('api/contact.js');
check(contactApi.includes(`const RECEIVED_MESSAGE = "Your message was saved. ${PROMISE}";`),
  'api/contact.js RECEIVED_MESSAGE must carry the one-business-day reply');
check(contactApi.includes(`Hello \${esc(payload.name)}, your request was saved. ${PROMISE}</p>`),
  'api/contact.js customer email must carry the one-business-day reply');
check(!contactApi.includes('We will follow up using the contact information you provided'),
  'api/contact.js still says "We will follow up using the contact information you provided" (no time, no action)');

const contactPage = await read('contact.html');
check(contactPage.includes(`<strong>Message sent!</strong> ${PROMISE}`),
  'contact.html success line must carry the one-business-day reply');
check(!contactPage.includes('We will get back to you quickly'),
  'contact.html still says "We will get back to you quickly" (a promise nothing measures)');

// ── 4. The words themselves ─────────────────────────────────────────────────
const agents = await read('AGENTS.md');
const labelBlock = agents.split('Do not use customer- or Easer-facing labels such as:')[1]?.split('Translate internal truth')[0] || '';
const forbiddenLabels = [...labelBlock.matchAll(/^- (.+)$/gm)].map(m => m[1].trim()).filter(Boolean);
assert.ok(forbiddenLabels.length >= 8, 'the AGENTS.md copy boundary label list could not be read');
const EMOJI = /\p{Extended_Pictographic}/u;

const NEW_CUSTOMER_COPY = [
  QUOTE_REQUESTED_STATUS.label,
  QUOTE_REQUESTED_STATUS.detail,
  QUOTE_REPLY_NEEDED_STATUS.detail,
  `We email you a price. ${QUOTE_STEP_TWO}`,
  `Your message was saved. ${PROMISE}`,
  `Hello, your request was saved. ${PROMISE}`,
  `Message sent! ${PROMISE}`,
];
for (const text of NEW_CUSTOMER_COPY) {
  for (const hit of findCustomerLanguageViolations(text)) {
    failures.push(`"${text}" says "${hit.term}" to a customer; say ${hit.say}`);
  }
  for (const hit of findJustifyingCopy(text)) {
    failures.push(`"${text}" explains itself with "${hit.phrase}"; keep the fact`);
  }
  for (const label of forbiddenLabels) {
    check(!text.toLowerCase().includes(label.toLowerCase()), `"${text}" uses the internal label "${label}" (AGENTS.md)`);
  }
  check(!EMOJI.test(text), `"${text}" contains an emoji`);
  // Business voice: we, never a person or "I".
  check(!/\bI\b|\bTravis\b|\bowner\b|\bagent\b|\bqueue\b|\bSLA\b/i.test(text), `"${text}" names a person, a role or an internal mechanism`);
}

// ── 5. The promise is backed by something that pages the owner ─────────────
// "Usually within one business day" is only honest while the reply clock is
// one business day and an alarm fires before it runs out.
assert.equal(DEFAULT_SUPPORT_HOURS, 'Mon-Sat 08:00-18:00 America/Chicago');
const hours = parseSupportHours(DEFAULT_SUPPORT_HOURS);
const deadline = replyDeadline(new Date('2026-12-21T15:00:00Z'), { hours }); // Mon 9:00 AM Central
assert.equal(deadline.businessMinutes, hours.dayMinutes, 'the reply clock is one business day');
assert.equal(deadline.dueAt.toISOString(), '2026-12-22T15:00:00.000Z', 'Mon 9:00 AM is due Tue 9:00 AM Central');
assert.ok(supportHours({}).valid !== false, 'the default support hours parse');
for (const source of ['booking_quote', 'contact_form', 'phone']) {
  check(Object.values(LEAD_SOURCES).includes(source), `${source} is no longer a lead source, so its reply promise has no clock`);
}
const leadQueue = await read('api/_lead-queue.js');
check(/replyDeadline\(base\.clockStartedAt, \{ hours \}\)/.test(leadQueue),
  'api/_lead-queue.js no longer gives every lead the default one-business-day clock');
const opsAlert = await read('api/cron/ops-alert.js');
check(/import \{[^}]*\bbuildLeadQueue\b[^}]*\bleadAlarmDue\b[^}]*\} from '\.\.\/_lead-queue\.js'/.test(opsAlert),
  'api/cron/ops-alert.js no longer runs the lead alarm ladder, so the reply promise is unwatched');

// ── 6. "Real customer" on the Leads board: api/owner/quote-agent.js ─────────
const NOW = new Date('2026-12-21T17:00:00Z');
const RISK_ID = '11111111-1111-4111-8111-111111111111';
const CASE_ID = '22222222-2222-4222-8222-222222222222';
const BOOKING_ID = '33333333-3333-4333-8333-333333333333';
const caseKey = `case:${CASE_ID}`;
const heldRow = (over = {}) => ({
  id: RISK_ID,
  booking_id: null,
  case_id: CASE_ID,
  market_request_id: null,
  level: 'hold',
  signals: [{ code: 'sales_pitch', label: 'A sales pitch to us that asks for no service', points: 40, hard: false }],
  owner_verdict: null,
  owner_verdict_at: null,
  superseded_at: null,
  ...over,
});

function fakeSb({ row = heldRow(), readError = null, updateRows, updateError = null, activityError = null, rpcError = null } = {}) {
  const calls = { reads: 0, updates: [], inserts: [], rpcs: [] };
  const sb = {
    calls,
    from(table) {
      const q = { table, op: 'select', payload: null, filters: [] };
      const builder = {
        select() { return builder; },
        eq(column, value) { q.filters.push(['eq', column, value]); return builder; },
        is(column, value) { q.filters.push(['is', column, value]); return builder; },
        update(payload) { q.op = 'update'; q.payload = payload; return builder; },
        insert(payload) {
          calls.inserts.push({ table, payload });
          return Promise.resolve({ data: null, error: activityError });
        },
        maybeSingle() {
          calls.reads += 1;
          return Promise.resolve(readError ? { data: null, error: readError } : { data: row, error: null });
        },
        then(resolve, reject) {
          if (q.op !== 'update') return Promise.reject(new Error('unexpected await')).then(resolve, reject);
          calls.updates.push({ table, payload: q.payload, filters: q.filters });
          const data = updateError ? null : (updateRows !== undefined ? updateRows : [{ ...row, ...q.payload }]);
          return Promise.resolve({ data, error: updateError }).then(resolve, reject);
        },
      };
      return builder;
    },
    rpc(name, args) {
      calls.rpcs.push({ name, args });
      return Promise.resolve(rpcError ? { data: null, error: rpcError } : { data: [{ id: 'event' }], error: null });
    },
  };
  return sb;
}
const input = (over = {}) => ({ action: 'release', riskId: RISK_ID, leadKey: caseKey, note: '', ...over });

assert.deepEqual(LEAD_ACTIONS, ['release', 'spam', 'scam'], 'the Leads board verdicts: Real customer, and Spam and Scam from the risk panel (PR 2)');
assert.equal(LEAD_VERDICT_EVENT, 'lead_verdict_recorded');
assert.deepEqual(normalizeLeadAction({ action: ' Release ', riskId: ` ${RISK_ID} `, leadKey: caseKey, note: ' a\n  b ' }),
  { action: 'release', riskId: RISK_ID, leadKey: caseKey, note: 'a b' });
assert.equal(validateLeadAction(input()), null);
assert.equal(validateLeadAction(input({ action: 'spam' })), null);
assert.equal(validateLeadAction(input({ action: 'block' })), 'That action is not available.', 'only the owner blocks, in Cases');
assert.match(validateLeadAction(input({ riskId: 'nope' })), /no risk check/);
assert.match(validateLeadAction(input({ leadKey: 'case:abc' })), /missing its reference/);
assert.match(validateLeadAction(input({ leadKey: `easer:${CASE_ID}` })), /missing its reference/);

// Before migration 145: the route says so and writes nothing.
for (const code of ['42P01', 'PGRST205', '42703', 'PGRST204']) {
  const sb = fakeSb({ readError: { code, message: 'relation "intake_risk_assessments" does not exist' } });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.equal(result.status, 503, code);
  assert.equal(result.code, 'MIGRATION_145_MISSING', code);
  assert.match(result.error, /Migration 145 is not applied/);
  assert.equal(sb.calls.updates.length, 0, `${code}: nothing written`);
}
{
  const sb = fakeSb({ readError: { code: '57014', message: 'canceling statement due to statement timeout' } });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.deepEqual([result.status, result.code], [503, 'RISK_UNAVAILABLE']);
  assert.equal(sb.calls.updates.length, 0);
}

// Each refusal names its reason and writes nothing.
for (const [name, row, over, status, code] of [
  ['missing row', null, {}, 404, 'RISK_NOT_FOUND'],
  ['another request', heldRow({ case_id: '44444444-4444-4444-8444-444444444444' }), {}, 409, 'RISK_LEAD_MISMATCH'],
  ['booking key on a case row', heldRow(), { leadKey: `booking:${CASE_ID}` }, 409, 'RISK_LEAD_MISMATCH'],
  ['superseded check', heldRow({ superseded_at: '2026-12-21T16:00:00Z' }), {}, 409, 'RISK_SUPERSEDED'],
  ['already marked spam', heldRow({ owner_verdict: 'spam', owner_verdict_at: '2026-12-21T16:00:00Z' }), {}, 409, 'RISK_VERDICT_EXISTS'],
  ['blocked level', heldRow({ level: 'block' }), {}, 409, 'SENDER_BLOCKED'],
  ['block-list signal on a hold', heldRow({ signals: [{ code: 'contact_blocked' }] }), {}, 409, 'SENDER_BLOCKED'],
  ['block-list signal as a bare code', heldRow({ signals: ['contact_blocked'] }), {}, 409, 'SENDER_BLOCKED'],
]) {
  const sb = fakeSb({ row });
  const result = await releaseLead(sb, input(over), { now: NOW });
  assert.equal(result.ok, false, name);
  assert.deepEqual([result.status, result.code], [status, code], name);
  assert.ok(result.error && result.error.length > 10, `${name} states its reason`);
  assert.equal(sb.calls.updates.length, 0, `${name}: nothing written`);
  assert.equal(sb.calls.inserts.length + sb.calls.rpcs.length, 0, `${name}: nothing logged`);
}
assert.match((await releaseLead(fakeSb({ row: heldRow({ owner_verdict: 'scam', owner_verdict_at: 'x' }) }), input(), { now: NOW })).error,
  /already marked this request scam/);

// A second tap after a release is a no-op that says so.
{
  const sb = fakeSb({ row: heldRow({ owner_verdict: 'legit', owner_verdict_at: '2026-12-21T16:00:00Z' }) });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyReleased, true);
  assert.equal(result.verdictAt, '2026-12-21T16:00:00Z');
  assert.equal(sb.calls.updates.length, 0, 'an existing verdict is not rewritten');
}

// The release: one compare-and-set on the current check, then the audit trail.
{
  const sb = fakeSb();
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.verdict, 'legit');
  assert.equal(result.previousLevel, 'hold');
  assert.equal(result.verdictAt, NOW.toISOString());
  assert.equal(result.warning, null);
  assert.equal(sb.calls.updates.length, 1);
  const [update] = sb.calls.updates;
  assert.equal(update.table, 'intake_risk_assessments');
  assert.deepEqual(update.payload, {
    owner_verdict: 'legit',
    owner_verdict_at: NOW.toISOString(),
    owner_note: 'Marked a real customer on the Leads board.',
    updated_at: NOW.toISOString(),
  }, 'the verdict and its time are written together (migration 145 CHECK)');
  assert.deepEqual(update.filters, [['eq', 'id', RISK_ID], ['is', 'owner_verdict', null], ['is', 'superseded_at', null]],
    'the write lands only on the current check with no verdict yet');
  assert.equal(sb.calls.inserts.length, 1);
  assert.equal(sb.calls.inserts[0].table, 'activity_logs');
  assert.equal(sb.calls.inserts[0].payload.event_type, LEAD_VERDICT_EVENT);
  assert.equal(sb.calls.inserts[0].payload.actor_type, 'owner');
  assert.deepEqual(sb.calls.inserts[0].payload.metadata.signals, ['sales_pitch']);
  assert.equal(sb.calls.rpcs.length, 1);
  assert.equal(sb.calls.rpcs[0].name, 'append_operations_case_event_v1');
  assert.equal(sb.calls.rpcs[0].args.p_case_id, CASE_ID);
  assert.equal(sb.calls.rpcs[0].args.p_event_type, 'internal_note', 'an allowed case event type (migration 053), never a status change');
  assert.equal(sb.calls.rpcs[0].args.p_public_message, null, 'nothing is published to the customer');
  assert.match(sb.calls.rpcs[0].args.p_note, /held \(sales_pitch\)\. It now waits for a reply\./);
}
// The owner's own note is kept.
{
  const sb = fakeSb();
  await releaseLead(sb, input({ note: 'Called her; real job.' }), { now: NOW });
  assert.equal(sb.calls.updates[0].payload.owner_note, 'Called her; real job.');
}
// A booking lead has no case timeline to write to.
{
  const sb = fakeSb({ row: heldRow({ case_id: null, booking_id: BOOKING_ID, level: 'review' }) });
  const result = await releaseLead(sb, input({ leadKey: `booking:${BOOKING_ID}` }), { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(sb.calls.rpcs.length, 0);
  assert.equal(sb.calls.inserts[0].payload.booking_id, BOOKING_ID);
}
// Someone else got there first, or a newer check replaced this one.
{
  const sb = fakeSb({ updateRows: [] });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.deepEqual([result.status, result.code], [409, 'RISK_CHANGED']);
  assert.equal(sb.calls.inserts.length + sb.calls.rpcs.length, 0, 'no audit row for a write that did not land');
}
// A failed write is not reported as "nothing changed": it may have landed.
{
  const sb = fakeSb({ updateError: { code: '08006', message: 'connection failure' } });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.deepEqual([result.status, result.code], [503, 'RISK_WRITE_FAILED']);
  assert.doesNotMatch(result.error, /nothing was changed/i, 'Article 16: the outcome of a failed write is unknown');
  assert.match(result.error, /Refresh Live Ops/);
}
// The audit trail failing does not undo the verdict; the owner is told which part.
{
  const sb = fakeSb({ activityError: { message: 'activity_logs unavailable' }, rpcError: { message: 'rpc down' } });
  const result = await releaseLead(sb, input(), { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.warning, 'Released. The note was not added to the activity log or the case timeline.');
}

// The route sends nothing to anyone.
const routeSource = await read('api/owner/quote-agent.js');
assert.doesNotMatch(routeSource, /\b(sendEmail|sendSms|sendPushToUser|sendCustomerPush|sendText)\b/,
  'the Leads board release sends nothing; the reply is the owner\'s');
const routeCode = routeSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
assert.doesNotMatch(routeCode, /from\('bookings'\)|stripe|payout|operations_cases'\)\.update|transition_operations_case/i,
  'no booking, case status, payment or payout change');

// The HTTP edge: owner only, POST only, bad input refused before any read.
process.env.OWNER_PASSWORD = 'quote-agent-test';
async function call(req) {
  let status = 0;
  let payload = null;
  const res = { status(code) { status = code; return this; }, json(data) { payload = data; return this; } };
  await handler({ socket: {}, headers: {}, ...req }, res);
  return { status, payload };
}
assert.equal((await call({ method: 'POST', body: input() })).status, 401, 'no owner credential');
assert.equal((await call({ method: 'POST', headers: { 'x-owner-password': 'wrong' }, body: input() })).status, 401);
const owner = { 'x-owner-password': 'quote-agent-test' };
// GET reads the agent's drafts (PR 2); without a request reference it is refused in plain words.
{
  const { status, payload } = await call({ method: 'GET', headers: owner, query: {} });
  assert.equal(status, 400);
  assert.equal(payload.error, 'The request is missing its reference. Refresh Live Ops.');
}
assert.equal((await call({ method: 'PUT', headers: owner, body: input() })).status, 405);
{
  const { status, payload } = await call({ method: 'POST', headers: owner, body: input({ action: 'delete' }) });
  assert.equal(status, 400);
  assert.equal(payload.error, 'That action is not available.');
}
{
  const { status } = await call({ method: 'POST', headers: owner, body: input({ leadKey: '' }) });
  assert.equal(status, 400);
}

assert.deepEqual(failures, [], `quote customer copy:\n  ${failures.join('\n  ')}`);
console.log(`PASS quote customer copy: unpriced quotes read "${QUOTE_REQUESTED_STATUS.label}" in ${readers.length} readers, the reply promise is backed by the alarm ladder, and "Real customer" is a compare-and-set that sends nothing`);

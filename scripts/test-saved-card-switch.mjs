#!/usr/bin/env node
// One way to turn an unfinished booking into a saved-card booking
// (api/booking/_saved-card-switch.js), used by checkout, the secure payment
// link and the owner's rebooking link.
//
// Why it exists (Klarna date window, 2026-12-17): with Klarna offered up to six
// days out, a Klarna checkout that does not finish for a visit 3-6 days away is
// finished by card. A card for that date must be SAVED, not held now (the
// 2-day card rule: AAE-DVSNHXE4OO's hold died before the work). Before this,
//   - a card retry on /book made a SECOND booking beside the unfinished one;
//   - "Pay by card instead" on the secure link took an immediate card hold;
//   - the owner's payment link made a card payment the booking still called
//     Klarna, so confirmation refused it.
// Every case runs the real function against an in-memory database and Stripe.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  prepareSavedCardSetup,
  savedCardSetupMatches,
  savesCardForRecovery,
  switchBookingToSavedCard,
} from '../api/booking/_saved-card-switch.js';
import { addIsoDays, klarnaDateEligible } from '../api/booking/_booking-window.js';
import { chicagoTodayIso } from '../api/booking/_appt-date.js';
import { getKlarnaEligibility } from '../api/booking/_payment-method.js';
import { DEFAULT_AUTOMATIC_DISPATCH_MARKETS, isAutomaticDispatchZip } from '../api/_source-of-truth.js';
import { SCHEDULED_AUTHORIZATION_LEAD_DAYS } from '../api/booking/_booking-window.js';
import { recoveryLinkTokenAccepted, SAVED_CARD_TIMING_SENTENCE } from '../api/booking/payment-recovery.js';
import { deriveGuestMutationToken, guestMutationTokenHash, safeTokenHashMatch, sha256 } from '../api/_payment-security.js';
import { alreadyAuthorizedRetryBody, savedCardRetryMatchesBooking } from '../api/booking/_duplicate-booking-guard.js';

// The checkout's guest token and the reuse lookup need these; never real keys.
process.env.GUEST_ACCESS_TOKEN_SECRET ||= 'test-guest-token-secret';
process.env.STRIPE_SECRET_KEY ||= 'sk_test_saved_card_switch';

const read = async (path) => (await readFile(new URL(`../${path}`, import.meta.url), 'utf8')).replace(/^﻿/, '').replace(/\r\n/g, '\n');
const today = chicagoTodayIso();

// `a` comes before `b` in `src`, and both are there. indexOf answers -1 for a
// missing string, so a bare `indexOf(a) < indexOf(b)` passes with `a` deleted.
function before(src, a, b, message) {
  const ia = src.indexOf(a);
  const ib = src.indexOf(b);
  assert.ok(ia >= 0, `${message} (missing: ${a})`);
  assert.ok(ib >= 0, `${message} (missing: ${b})`);
  assert.ok(ia < ib, message);
}
// The part of `src` from `start` to the next `end`, which must both exist.
function section(src, start, end, message) {
  const from = src.indexOf(start);
  assert.ok(from >= 0, `${message} (missing: ${start})`);
  const to = src.indexOf(end, from);
  assert.ok(to > from, `${message} (missing after it: ${end})`);
  return src.slice(from, to);
}

// ── In-memory Supabase: filters, compare-and-set updates, inserts ──────────
function fakeDb(bookings, { tables: extraTables = {}, failing = [] } = {}) {
  const tables = { bookings: bookings.map(row => ({ ...row })), activity_logs: [], dispatch_area_switches: [] };
  for (const [name, rows] of Object.entries(extraTables)) tables[name] = rows.map(row => ({ ...row }));
  const writes = [];
  function from(table) {
    if (!tables[table]) tables[table] = [];
    let op = 'select';
    let patch = null;
    let limit = Infinity;
    const filters = [];
    const run = () => {
      if (failing.includes(table)) return { data: null, error: { message: `${table} unavailable` } };
      const matched = tables[table].filter(row => filters.every(test => test(row))).slice(0, limit);
      if (op === 'update') {
        matched.forEach(row => Object.assign(row, patch));
        writes.push({ table, patch, matched: matched.length });
      }
      return { data: matched.map(row => ({ ...row })), error: null };
    };
    const query = {
      select() { return query; },
      update(values) { op = 'update'; patch = values; return query; },
      insert(rows) { tables[table].push(...[].concat(rows)); return Promise.resolve({ data: null, error: null }); },
      eq(column, value) { filters.push(row => row[column] === value); return query; },
      is(column, value) { filters.push(row => (row[column] ?? null) === value); return query; },
      in(column, values) { filters.push(row => values.includes(row[column])); return query; },
      gte(column, value) { filters.push(row => row[column] >= value); return query; },
      order() { return query; },
      limit(n) { limit = n; return query; },
      maybeSingle() { const { data, error } = run(); return Promise.resolve({ data: data[0] || null, error }); },
      single() { return query.maybeSingle(); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return query;
  }
  return { tables, writes, from };
}

function fakeStripe(intents = {}, { liveSetupIntents = {} } = {}) {
  const calls = [];
  const setupIntentsById = {};
  return {
    calls,
    liveSetupIntents,
    paymentIntents: {
      retrieve: async (id) => { calls.push(['pi.retrieve', id]); return { ...intents[id] }; },
      cancel: async (id, _params, options) => { calls.push(['pi.cancel', id, options?.idempotencyKey]); intents[id].status = 'canceled'; return { ...intents[id] }; },
      create: async () => { calls.push(['pi.create']); throw new Error('no PaymentIntent may be created on the saved-card path'); },
    },
    setupIntents: {
      // Like Stripe, a create answers with the state at creation; an
      // idempotent replay answers with that same first response.
      create: async (params, options) => {
        calls.push(['si.create', params, options?.idempotencyKey]);
        const created = { id: 'seti_new', status: 'requires_payment_method', client_secret: 'seti_new_secret', ...params };
        setupIntentsById[created.id] = created;
        return { ...created };
      },
      retrieve: async (id) => {
        calls.push(['si.retrieve', id]);
        if (liveSetupIntents.fail) throw new Error('network');
        return { ...setupIntentsById[id], ...(liveSetupIntents[id] || {}) };
      },
    },
    customers: {
      retrieve: async (id) => ({ id }),
      list: async () => ({ data: [] }),
      create: async (params) => { calls.push(['customer.create', params]); return { id: 'cus_new' }; },
    },
  };
}

const unfinishedKlarna = (changes = {}) => ({
  id: 'b-klarna', ref: 'AAE-KLARNA0001', status: 'pending', payment_status: 'pending', payment_method_type: 'klarna',
  date: addIsoDays(today, 4), time: '10:00 AM - 12:00 PM', service: 'TV Mounting', service_zip: '78701',
  customer_name: 'Sam Lee', customer_email: 'sam@example.test', total_price: 18_900,
  stripe_payment_intent_id: 'pi_klarna', stripe_customer_id: null, payment_recovery_token_hash: 'h1',
  financial_operation_key: null, financial_operation_type: null, financial_operation_started_at: null,
  financial_reconciliation_required_at: null, cancellation_reconciliation_required_at: null,
  ...changes,
});
const savedSetup = { id: 'seti_1', status: 'succeeded', customer: 'cus_1', payment_method: 'pm_1' };

// ── 1. A Klarna checkout at +4 finished by card: one booking, card saved ───
{
  const db = fakeDb([unfinishedKlarna()]);
  const stripe = fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action', payment_method_types: ['klarna'] } });
  const result = await switchBookingToSavedCard({ sb: db, stripe, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false });
  assert.equal(result.ok, true);
  assert.equal(db.tables.bookings.length, 1, 'no second booking');
  const row = db.tables.bookings[0];
  assert.equal(row.status, 'confirmed');
  assert.equal(row.payment_status, 'card_saved');
  assert.equal(row.payment_method_type, 'card', 'a Klarna checkout finished by card is a card booking');
  assert.equal(row.stripe_payment_intent_id, null);
  assert.equal(row.authorization_capture_before, null);
  assert.equal(row.payment_authorized_at, null);
  assert.equal(row.stripe_customer_id, 'cus_1');
  assert.equal(row.stripe_payment_method_id, 'pm_1');
  assert.equal(row.dispatch_paused, false, 'offered now, as /book offers a saved-card booking');
  assert.equal(row.financial_operation_key, null, 'the lock is released in the same write');
  assert.deepEqual(stripe.calls.filter(c => c[0] === 'pi.cancel').map(c => c[1]), ['pi_klarna'], 'the unfinished Klarna payment is cancelled');
  assert.ok(!stripe.calls.some(c => c[0] === 'pi.create'), 'no card hold is taken now');
  const lockWrite = db.writes.findIndex(w => w.patch.financial_operation_type === 'payment_recovery_replacement');
  const cancelIndex = stripe.calls.findIndex(c => c[0] === 'pi.cancel');
  assert.ok(lockWrite === 0 && cancelIndex >= 0, 'the booking is locked before the open payment is cancelled');
  assert.equal(db.tables.activity_logs[0]?.event_type, 'payment_switched_to_saved_card', 'the owner timeline says what happened');

  // The same request again (a double click, a retry) changes nothing and succeeds.
  const again = await switchBookingToSavedCard({ sb: db, stripe, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false });
  assert.deepEqual([again.ok, again.alreadyFinalized], [true, true]);
  assert.equal(stripe.calls.filter(c => c[0] === 'pi.cancel').length, 1);
}
console.log('PASS switch: a Klarna checkout 4 days out finished by card becomes one confirmed saved-card booking; its Klarna payment is cancelled under the lock');

// ── 2. A payment finished a moment ago is never cancelled ─────────────────
for (const status of ['requires_capture', 'succeeded', 'processing']) {
  const db = fakeDb([unfinishedKlarna()]);
  const stripe = fakeStripe({ pi_klarna: { id: 'pi_klarna', status } });
  const result = await switchBookingToSavedCard({ sb: db, stripe, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false });
  assert.deepEqual(result, { ok: false, alreadyPaid: true }, status);
  const row = db.tables.bookings[0];
  assert.equal(db.tables.bookings.length, 1, `${status}: no second booking`);
  assert.equal(row.payment_status, 'pending', `${status}: the row is left for the payment that went through`);
  assert.equal(row.stripe_payment_intent_id, 'pi_klarna');
  assert.equal(row.financial_operation_key, null, `${status}: the lock is released`);
  assert.ok(!stripe.calls.some(c => c[0] === 'pi.cancel'), `${status}: nothing cancelled`);
}
console.log('PASS paid already: a Klarna payment that went through is kept; the card is not used and no second booking is made');

// ── 2b. The payment goes through WHILE the switch holds the booking ───────
// Reviewer repro (2026-12-18): Klarna approves in its app between the lock
// write and the PaymentIntent read. Stripe sends the authorization event then;
// the webhook sees the lock, ignores the event with 200, and Stripe never sends
// it again. The switch answers alreadyPaid and releases the lock, so the row is
// still pending. Before the fix /api/booking answered with the ref alone and
// nothing ever confirmed the booking: no confirmation email, no dispatch, and
// the customer was told "we are confirming your booking". Now the 409 carries
// what /api/booking-confirmed needs, and that endpoint accepts this row.
{
  const email = 'sam@example.test';
  const row = unfinishedKlarna({ customer_email: email, guest_mutation_token_hash: null });
  row.guest_mutation_token_hash = guestMutationTokenHash(row); // as api/booking.js stored it at checkout
  const db = fakeDb([row]);
  let webhook = null;
  const stripe = fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action', payment_method_types: ['klarna'] } });
  stripe.paymentIntents.retrieve = async (id) => {
    // stripe-webhook.js (amount_capturable_updated) on the row at this moment.
    const live = db.tables.bookings[0];
    webhook = (live.financial_operation_key || live.financial_operation_type || live.financial_operation_started_at
      || live.financial_reconciliation_required_at || live.cancellation_reconciliation_required_at) ? 'ignored' : 'processed';
    stripe.calls.push(['pi.retrieve', id]);
    return { id, status: 'requires_capture', payment_method_types: ['klarna'] };
  };
  const result = await switchBookingToSavedCard({ sb: db, stripe, booking: row, setupIntent: savedSetup, dispatch: false });
  assert.deepEqual(result, { ok: false, alreadyPaid: true });
  assert.equal(webhook, 'ignored', 'the webhook could not confirm it: the booking was locked when the event came');
  const after = db.tables.bookings[0];
  assert.deepEqual([after.status, after.payment_status, after.stripe_payment_intent_id], ['pending', 'pending', 'pi_klarna'], 'nothing else confirmed it either');

  // What /api/booking answers.
  const message = 'Your payment for this booking is already in place. We are confirming your booking and will email you shortly.';
  const body = alreadyAuthorizedRetryBody(row, { email, message });
  assert.equal(body.code, 'BOOKING_ALREADY_AUTHORIZED');
  assert.equal(body.error, message);
  assert.equal(body.ref, row.ref);
  assert.equal(body.bookingId, row.id);
  assert.equal(body.paymentIntentId, 'pi_klarna', 'the payment that went through');
  assert.equal(body.paymentMethodType, 'klarna', 'so the confirmation describes Klarna, not the card being saved');
  assert.equal(body.guestMutationToken, deriveGuestMutationToken({ bookingId: row.id, ref: row.ref, email }), 'derived exactly as the normal booking response derives it');
  assert.equal(alreadyAuthorizedRetryBody(row, { email: ' SAM@Example.test ', message }).guestMutationToken, body.guestMutationToken, 'the same token whatever the email casing');

  // /api/booking-confirmed accepts exactly this: the guest token matches the
  // stored hash, no lock is left, and the row is in a state it promotes.
  assert.equal(safeTokenHashMatch(body.guestMutationToken, after.guest_mutation_token_hash), true, 'booking-confirmed accepts the token');
  for (const column of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at', 'financial_reconciliation_required_at', 'cancellation_reconciliation_required_at']) {
    assert.equal(after[column] ?? null, null, `no ${column}: booking-confirmed would refuse a locked row`);
  }
  assert.equal(after.stripe_payment_intent_id, body.paymentIntentId, 'booking-confirmed checks this intent');
  const confirmedApi = await read('api/booking-confirmed.js');
  assert.ok(body.bookingId && body.guestMutationToken, 'the body passes its credential check');
  assert.match(confirmedApi, /const \{ bookingId, guestMutationToken, paymentRecoveryToken \} = req\.body \|\| \{\};/);
  assert.match(confirmedApi, /const validGuestToken = !!guestMutationToken && safeTokenHashMatch\(guestMutationToken, booking\.guest_mutation_token_hash\);/);
  assert.match(confirmedApi, /if \(pi\.status !== 'requires_capture'\) \{/, 'it confirms a payment in place (requires_capture) and nothing else');
  assert.match(confirmedApi, /: completionUpdate\.in\('status', \['pending', 'confirmed'\]\);/, 'it promotes a pending row');
  assert.match(confirmedApi, /\.in\('payment_status', \['pending', 'failed', 'authorized'\]\)/);
  assert.match(confirmedApi, /return res\.status\(200\)\.json\(\{ success: true, alreadyConfirmed: true \}\);/, 'and is idempotent if the webhook got there first');
  assert.match(confirmedApi, /subject: `You're booked: \$\{service\}, \$\{formatAppointmentDateShort\(date\)\} — \$\{ref\}`/, 'it sends the confirmation');
  assert.match(confirmedApi, /await ensureDispatch\(\);/, 'and offers the job');

  // api/booking.js answers with it, and /book confirms with it.
  const api = await read('api/booking.js');
  const guard = section(api, 'if (scheduledAuthorization && verifiedSetupIntent) {', '// No hard minimum BLOCK.', 'the saved-card retry guard');
  assert.match(guard, /if \(switched\.alreadyPaid\) \{[\s\S]{0,600}return res\.status\(409\)\.json\(alreadyAuthorizedRetryBody\(candidate, \{\s*email,\s*message: 'Your payment for this booking is already in place\. We are confirming your booking and will email you shortly\.',\s*\}\)\);/,
    'the 409 carries the booking id, payment, method and guest token');
  const page = await read('book.html');
  assert.match(page, /if \(resp\.status === 409 && data\.code === 'BOOKING_ALREADY_AUTHORIZED'\) \{\s*BOOK\._pendingPayment = null;\s*await confirmAlreadyPaidBooking\(data\);\s*return;\s*\}/);
  const confirmFn = section(page, 'async function confirmAlreadyPaidBooking(data) {', '\n}\n', 'the page confirmation');
  const recoverFn = section(page, 'async function recoverRedirectedPayment() {', '\n}\n', 'the return from the payment page');
  assert.ok(recoverFn.includes("fetch('/api/booking-confirmed', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ bookingId: recovery.bookingId, guestMutationToken: recovery.guestMutationToken }) })"),
    'the shape the return from the payment page sends');
  assert.ok(confirmFn.includes("fetch('/api/booking-confirmed', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ bookingId: data.bookingId, guestMutationToken: data.guestMutationToken }) })"),
    'the same body shape, from the 409');
  before(confirmFn, "fetch('/api/booking-confirmed'", 'showConfirmation(data.ref', 'the confirmation shows only after the booking is confirmed');
  assert.match(confirmFn, /if \(!data\.bookingId \|\| !data\.guestMutationToken\) \{\s*showConfirmationPending\(/, 'without a token: the pending screen, never a guess');
  assert.match(confirmFn, /\} catch \(e\) \{\s*showConfirmationPending\(data\.ref \|\| '', e\.message\);\s*return;\s*\}/, 'a failed confirmation: the pending screen');
  // The secure payment page answers the same race the same way (alreadyAuthorized, then booking-confirmed).
  const recovery = await read('api/booking/payment-recovery.js');
  assert.match(recovery, /if \(switched\.alreadyPaid\) \{\s*return res\.status\(200\)\.json\(\{ alreadyAuthorized: true, bookingId: booking\.id, bookingRef: booking\.ref \}\);/);
  assert.match(recovery, /if\(data\.alreadyAuthorized\)\{msg\.textContent='Your payment is already in place\. Checking the booking\.\.\.';await finishConfirmation\(\);return;\}/);
  assert.match(recovery, /async function finishConfirmation\(\)\{const body=\{bookingId\};body\[thumbtack\?'paymentRecoveryToken':'guestMutationToken'\]=token;const response=await fetch\('\/api\/booking-confirmed'/);
}
console.log('PASS race: a payment that goes through while the card retry holds the booking is confirmed through /api/booking-confirmed (id and guest token in the 409), as the secure page does');

// ── 3. Refusals change nothing ─────────────────────────────────────────────
{
  const locked = unfinishedKlarna({ financial_operation_key: 'cancel:b-klarna', financial_operation_type: 'customer_cancel' });
  const db = fakeDb([locked]);
  const stripe = fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action' } });
  const busy = await switchBookingToSavedCard({ sb: db, stripe, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false });
  assert.equal(busy.code, 'SAVED_CARD_STATE_CHANGED', 'another payment operation holds the booking');
  assert.equal(stripe.calls.length, 0, 'Stripe is not touched');
  assert.equal(db.tables.bookings[0].payment_status, 'pending');

  // `match` is part of the lock: a link whose token was replaced between the
  // read and the write (the owner re-sent it) cannot finish the booking.
  const rotatedDb = fakeDb([unfinishedKlarna({ payment_recovery_token_hash: 'h1' })]);
  const rotatedStripe = fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action' } });
  const rotated = await switchBookingToSavedCard({ sb: rotatedDb, stripe: rotatedStripe, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false, match: { payment_recovery_token_hash: 'other' } });
  assert.equal(rotated.code, 'SAVED_CARD_STATE_CHANGED', 'a replaced link token refuses the switch');
  assert.equal(rotatedStripe.calls.length, 0, 'Stripe is not touched for a replaced link token');
  assert.equal(rotatedDb.tables.bookings[0].payment_status, 'pending');
  assert.equal(rotatedDb.tables.bookings[0].financial_operation_key, null, 'and no lock is left behind');
  const pinnedDb = fakeDb([unfinishedKlarna()]);
  const pinned = await switchBookingToSavedCard({ sb: pinnedDb, stripe: fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action' } }), booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false, match: { payment_recovery_token_hash: 'h1' } });
  assert.equal(pinned.ok, true, 'the current link token switches');

  const unsaved = await switchBookingToSavedCard({ sb: fakeDb([unfinishedKlarna()]), stripe, booking: unfinishedKlarna(), setupIntent: { ...savedSetup, status: 'requires_action' } });
  assert.equal(unsaved.code, 'SAVED_CARD_SETUP_INCOMPLETE');

  const unsure = fakeStripe({ pi_klarna: { id: 'pi_klarna', status: 'requires_action' } });
  unsure.paymentIntents.cancel = async () => { throw new Error('network'); };
  const db2 = fakeDb([unfinishedKlarna()]);
  const unresolved = await switchBookingToSavedCard({ sb: db2, stripe: unsure, booking: unfinishedKlarna(), setupIntent: savedSetup, dispatch: false });
  assert.equal(unresolved.code, 'SAVED_CARD_OPEN_PAYMENT_UNRESOLVED');
  assert.equal(db2.tables.bookings[0].payment_status, 'pending', 'a payment that could not be cancelled leaves the booking as it was');
  assert.equal(db2.tables.bookings[0].financial_operation_key, null, 'and unlocked');
}
console.log('PASS refusals: a locked booking, a replaced link token, an unsaved card or a payment that cannot be cancelled change nothing');

// ── 4. Offered to Easers as /book offers a saved-card booking ──────────────
{
  const automatic = isAutomaticDispatchZip('78701', DEFAULT_AUTOMATIC_DISPATCH_MARKETS);
  const offered = [];
  const db = fakeDb([unfinishedKlarna({ stripe_payment_intent_id: null })]);
  await switchBookingToSavedCard({ sb: db, stripe: fakeStripe(), booking: unfinishedKlarna({ stripe_payment_intent_id: null }), setupIntent: savedSetup, dispatcher: async (id) => offered.push(id) });
  assert.deepEqual(offered, automatic ? ['b-klarna'] : [], 'offered now in an automatic area');
  assert.equal(db.tables.bookings[0].needs_manual_dispatch, !automatic);

  const paused = [];
  const db2 = fakeDb([unfinishedKlarna({ stripe_payment_intent_id: null })]);
  await switchBookingToSavedCard({ sb: db2, stripe: fakeStripe(), booking: unfinishedKlarna({ stripe_payment_intent_id: null }), setupIntent: savedSetup, dispatchPaused: true, dispatcher: async (id) => paused.push(id) });
  assert.deepEqual(paused, [], 'a rebooking stays off the board until its hold is placed');
  assert.equal(db2.tables.bookings[0].dispatch_paused, true);
}
console.log('PASS dispatch: the saved-card booking is offered now; a rebooking stays paused');

// ── 5. /book: a card retry lands on the unfinished booking ────────────────
{
  const api = await read('api/booking.js');
  const guard = api.indexOf('if (scheduledAuthorization && verifiedSetupIntent) {');
  const insert = api.indexOf("sb.from('bookings').insert(activeBookingInsertPayload)");
  assert.ok(guard > 0 && insert > guard, 'the saved-card retry guard runs before any insert');
  assert.ok(guard < api.indexOf('reserveRedemption('), 'and before any AssembleCash is held');
  before(api, "code: 'PROMO_CHANGED'", 'if (scheduledAuthorization && verifiedSetupIntent) {', 'after every refusal that would leave the switched booking behind a 409');
  const block = section(api, 'if (scheduledAuthorization && verifiedSetupIntent) {', '// No hard minimum BLOCK.', 'the saved-card retry guard');
  assert.match(block, /candidate = await findSavedCardRetryBooking\(sb, \{/, 'the saved-card guard picks its row through one function');
  assert.match(block, /catch \(reuseErr\) \{[\s\S]{0,200}candidate = null;/, 'a failed lookup never blocks a booking');
  before(block, 'candidate = await findSavedCardRetryBooking(sb, {', 'const switched = await switchBookingToSavedCard({', 'the row is chosen before anything is switched');
  assert.match(block, /if \(switched\.alreadyPaid\) \{[\s\S]{0,600}return res\.status\(409\)\.json\(alreadyAuthorizedRetryBody\(candidate,/, 'a payment that went through is refused, never paid twice');
  assert.match(api, /reusedScheduledBooking\s*\? \{ data: \{ id: reusedScheduledBooking\.id \}, error: null \}\s*: await sb\.from\('bookings'\)\.insert\(activeBookingInsertPayload\)/, 'no row is inserted for a reused booking');
  assert.match(api, /const bookingItemRows = reusedScheduledBooking \? \[\] :/, 'its items are not inserted twice');
  assert.match(api, /if \(guestTokenErr && reusedScheduledBooking\) \{[\s\S]{0,300}\} else if \(guestTokenErr\) \{/, 'a reused, confirmed booking is never deleted on a token hiccup');
  assert.match(api, /\.\.\.\(reusedScheduledBooking \? \{ reusedExistingBooking: true \} : \{\}\)/);
  const finder = section(api, 'async function findReusableUnpaidBooking(', '\n}\n', 'the shared reuse lookup');
  assert.match(finder, /if \(!cartAllowsBookingReuse\(\{ hasPromo, hasAssembleCash \}\)\) return null;/);
  // A row the switch cannot lock is never chosen: it would refuse every retry
  // for the whole reuse window. The saved-card guard asks for unlocked rows,
  // the card-now guard is unchanged.
  const savedCardFinder = section(api, 'export async function findSavedCardRetryBooking(', '\n}\n', 'the saved-card lookup');
  assert.match(savedCardFinder, /findReusableUnpaidBooking\(sb, \{[\s\S]{0,200}unlockedOnly: true,[\s\S]{0,20}\}\);/, 'the saved-card guard asks only for a row it can lock');
  assert.match(savedCardFinder, /savedCardRetryMatchesBooking\(candidate, candidateItems, \{/, 'and only for the same request');
  const unlockedFilter = section(finder, 'if (unlockedOnly) {', '\n  }\n', 'the unlocked-only filter');
  for (const column of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at', 'financial_reconciliation_required_at', 'cancellation_reconciliation_required_at']) {
    assert.ok(unlockedFilter.includes(`.is('${column}', null)`), `an unlocked row has no ${column}`);
  }
  const switchLock = section(await read('api/booking/_saved-card-switch.js'), '// 1. The lock', 'lockQuery = whereExact(', 'the saved-card lock');
  for (const column of ['financial_operation_key', 'financial_operation_type', 'financial_operation_started_at', 'financial_reconciliation_required_at', 'cancellation_reconciliation_required_at']) {
    assert.ok(switchLock.includes(`.is('${column}', null)`), `the lock and the lookup agree on ${column}`);
  }
  const cardNow = section(api, 'async function reuseUnpaidBooking(', '\n}\n', 'the card-now reuse');
  assert.doesNotMatch(cardNow, /unlockedOnly/, 'the card-now retry guard keeps its own lookup');
  assert.doesNotMatch(cardNow, /savedCardRetryMatchesBooking|findSavedCardRetryBooking/, 'and its own match rule');
  // The columns the strict match reads are selected (a missing one would read
  // as "changed" for every row and quietly turn the guard off).
  const selected = (finder.match(/sb\.from\('bookings'\)[\s\S]*?\.select\('([^']+)'\)/) || [])[1] || '';
  for (const column of ['customer_name', 'customer_phone', 'details', 'sms_consent_at', 'service_city', 'service_zip']) {
    assert.ok(selected.split(',').map(c => c.trim()).includes(column), `the reuse lookup selects ${column}`);
  }
}
console.log('PASS /book: a card retry for the same visit converts the unfinished booking instead of creating a second one');

// ── 5b. Only the same request takes the unfinished booking over ───────────
// Reviewer repro (2026-12-18): the takeover matched only email, slot, service,
// address and total, then sent the confirmation built from the retry while the
// stored row kept the first attempt's name, phone, notes, text consent and
// items. Now everything the customer could change must match, or the retry is
// a new booking exactly as before the takeover existed. The real lookup runs
// against an in-memory database.
{
  const { findSavedCardRetryBooking } = await import('../api/booking.js');
  const date = addIsoDays(today, 4);
  const TV = { name: 'TV 41"–55" (standard wall)', qty: 1, price: 129 };
  const BRACKET = { name: 'Cable concealment', qty: 1, price: 49, addon: true };
  const storedItem = (item, category = 'Mounting & Hanging') => ({
    booking_id: 'b-klarna', service_category: category, item_name: item.name, quantity: item.qty, item_price: Math.round(item.price * 100),
  });
  const stored = unfinishedKlarna({
    date, time: '10:00 AM - 12:00 PM', service: 'Mounting & Hanging', address: '100 Congress Ave',
    customer_email: 'sam@example.test', customer_name: 'Sam Lee', customer_phone: '+15125550123',
    details: 'Mount it above the fireplace', sms_consent_at: '2026-12-18T15:00:00Z',
    service_city: 'Austin', service_zip: '78701', total_price: 18_900, assembler_id: null,
    created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    promo_code: null, assemblecash_redeemed_cents: 0, gift_card_applied_cents: 0, gift_card_id: null,
  });
  const request = (changes = {}) => ({
    email: 'sam@example.test', date, time: '10:00 AM - 12:00 PM', service: 'Mounting & Hanging', address: '100 Congress Ave',
    amount: 18_900, hasPromo: false, hasAssembleCash: false, giftCardCode: '',
    name: 'Sam Lee', phone: '+15125550123', details: 'Mount it above the fireplace', smsConsent: true,
    city: 'Austin', zip: '78701', itemsByService: { 'Mounting & Hanging': [TV, BRACKET] },
    ...changes,
  });
  const lookup = (changes, { row = stored, items = [storedItem(TV), storedItem(BRACKET)], failing = [] } = {}) =>
    findSavedCardRetryBooking(fakeDb([row], { tables: { booking_items: items }, failing }), request(changes));

  // The same request: the unfinished booking is taken over (no second booking).
  assert.equal((await lookup({}))?.id, 'b-klarna', 'an identical retry reuses the booking');
  assert.equal((await lookup({ details: '  Mount it above the fireplace \n' }))?.id, 'b-klarna', 'notes are compared trimmed');
  assert.equal((await lookup({ itemsByService: { 'Mounting & Hanging': [BRACKET, TV] } }))?.id, 'b-klarna', 'item order does not matter');
  assert.equal((await lookup({ name: '  Sam Lee ' }))?.id, 'b-klarna', 'names are compared trimmed');

  // Anything the customer changed: a new booking, as before.
  const changed = {
    phone: { phone: '+15125550199' },
    notes: { details: 'Mount it on the bedroom wall' },
    'notes removed': { details: '' },
    name: { name: 'Samantha Lee' },
    'text consent withdrawn': { smsConsent: false },
    'ZIP': { zip: '78702' },
    city: { city: 'Round Rock' },
    'item quantity': { itemsByService: { 'Mounting & Hanging': [{ ...TV, qty: 2 }, BRACKET] } },
    'item price': { itemsByService: { 'Mounting & Hanging': [{ ...TV, price: 139 }, BRACKET] } },
    'item removed': { itemsByService: { 'Mounting & Hanging': [TV] } },
    'item added': { itemsByService: { 'Mounting & Hanging': [TV, BRACKET, { name: 'Soundbar mounting', qty: 1, price: 59 }] } },
    'item swapped': { itemsByService: { 'Mounting & Hanging': [{ ...TV, name: 'TV 56"–75" (standard wall)' }, BRACKET] } },
  };
  for (const [what, change] of Object.entries(changed)) {
    assert.equal(await lookup(change), null, `${what} changed: a new booking`);
  }
  const consentLater = unfinishedKlarna({ ...stored, sms_consent_at: null });
  assert.equal(await lookup({}, { row: consentLater }), null, 'text consent given only on the retry: a new booking');
  assert.equal((await lookup({ smsConsent: false }, { row: consentLater }))?.id, 'b-klarna', 'no consent either time: the same request');
  assert.equal(await lookup({}, { items: [] }), null, 'the first attempt\'s items were not saved: a new booking');
  assert.equal(await lookup({}, { failing: ['booking_items'] }), null, 'its items cannot be read: a new booking');
  assert.equal(await lookup({}, { row: { ...stored, financial_operation_key: 'cancel:b-klarna' } }), null, 'a row another operation holds: a new booking');

  // The pure rule, phone digits and missing inputs.
  const itemRows = [storedItem(TV), storedItem(BRACKET)];
  const same = { name: 'Sam Lee', phone: '(512) 555-0123', details: 'Mount it above the fireplace', smsConsent: true, city: 'austin', zip: '78701', itemRows };
  assert.equal(savedCardRetryMatchesBooking(stored, itemRows, same), true, 'phone digits and city case do not matter');
  assert.equal(savedCardRetryMatchesBooking(stored, null, same), false, 'unread items never match');
  assert.equal(savedCardRetryMatchesBooking({ ...stored, customer_phone: null }, itemRows, { ...same, phone: '' }), false, 'no phone on either side is not a match');
  assert.equal(savedCardRetryMatchesBooking(null, itemRows, same), false);
}
console.log('PASS strict reuse: a card retry takes the unfinished booking over only when name, phone, notes, text consent, city, ZIP and items all match; otherwise a new booking, as before');

// ── 6. The secure payment link saves the card past the card window ────────
{
  const at = (days, changes = {}) => unfinishedKlarna({ date: addIsoDays(today, days), ...changes });
  assert.equal(savesCardForRecovery(at(5)), true, '+5: the card is saved, not held');
  assert.equal(savesCardForRecovery(at(3)), true, '+3: saved');
  assert.equal(savesCardForRecovery(at(2)), false, '+2: held now, as before');
  assert.equal(savesCardForRecovery(at(1)), false, '+1: held now');
  assert.equal(savesCardForRecovery(at(5, { external_platform: 'thumbtack' })), false, 'a Thumbtack job keeps its agreed card hold');
  assert.equal(savesCardForRecovery(at(5, { status: 'confirmed', dispatch_status: 'payment_hold' })), false, 'a confirmed booking keeps its payment path');
  assert.equal(getKlarnaEligibility({ enabled: true, date: addIsoDays(today, 8), amountCents: 18_900 }).reason, 'future_booking', '+8: Klarna is past its window');
  assert.equal(klarnaDateEligible(addIsoDays(today, 5)), true, '+5: Klarna is still offered too');

  // The SetupIntent: card, off-session, no charge, tied to this booking and flow.
  const stripe = fakeStripe();
  const { setupIntent } = await prepareSavedCardSetup(at(5), { stripe, type: 'payment_recovery_setup', idempotencyKey: 'k1', customerSource: 'payment_recovery' });
  const [, params, key] = stripe.calls.find(c => c[0] === 'si.create');
  assert.deepEqual(params.payment_method_types, ['card']);
  assert.equal(params.usage, 'off_session');
  assert.deepEqual(params.metadata, { bookingId: 'b-klarna', bookingRef: 'AAE-KLARNA0001', type: 'payment_recovery_setup', email: 'sam@example.test', appointmentDate: addIsoDays(today, 5) });
  assert.equal(key, 'k1');
  assert.equal(setupIntent.client_secret, 'seti_new_secret');
  assert.equal(setupIntent.status, 'requires_payment_method');
  assert.ok(!stripe.calls.some(c => c[0] === 'pi.create'), 'no PaymentIntent');

  // A reload after the card was saved: the same idempotency key replays the
  // creation response (requires_payment_method), but the live status says the
  // card is saved, so the page goes straight to finalize (setupComplete).
  const savedEarlier = fakeStripe({}, { liveSetupIntents: { seti_new: { status: 'succeeded', payment_method: 'pm_1' } } });
  const replay = await prepareSavedCardSetup(at(5), { stripe: savedEarlier, type: 'payment_recovery_setup', idempotencyKey: 'k1' });
  assert.equal(replay.setupIntent.status, 'succeeded', 'the live status, not the replayed creation status');
  assert.equal(replay.setupIntent.client_secret, 'seti_new_secret');
  assert.equal(replay.setupIntent.payment_method, 'pm_1');
  const unreadable = fakeStripe({}, { liveSetupIntents: { fail: true } });
  const fallback = await prepareSavedCardSetup(at(5), { stripe: unreadable, type: 'payment_recovery_setup', idempotencyKey: 'k1' });
  assert.equal(fallback.setupIntent.status, 'requires_payment_method', 'a failed read keeps the creation response; the page still finishes');
  const finished = { ...setupIntent, status: 'succeeded', customer: 'cus_1', payment_method: 'pm_1', livemode: false };
  assert.equal(savedCardSetupMatches(finished, at(5), { type: 'payment_recovery_setup', secretKey: 'sk_test_x' }), true);
  assert.equal(savedCardSetupMatches(finished, at(5), { type: 'owner_rebook_setup', secretKey: 'sk_test_x' }), false, 'a card saved for another flow cannot finish this one');
  assert.equal(savedCardSetupMatches(finished, at(6), { type: 'payment_recovery_setup', secretKey: 'sk_test_x' }), false, 'or another date');
  assert.equal(savedCardSetupMatches(finished, at(5), { type: 'payment_recovery_setup', secretKey: 'sk_live_x' }), false, 'or another Stripe mode');

  const recovery = await read('api/booking/payment-recovery.js');
  // Three places on the secure page turn a card payment past the card window
  // into a card save: a released payment, "Pay by card instead" on a Klarna
  // checkout, and an open card payment. Each is checked where it sits, and the
  // count holds them all: deleting any one fails here.
  assert.equal((recovery.match(/if \(savesCardForRecovery\(booking\)\) return sendSavedCardSetup\(/g) || []).length, 3, 'three card-save guards on the secure page');
  const canceledBranch = section(recovery, "if (intent.status === 'canceled') {", 'createReplacementIntent(', 'the released-payment branch');
  assert.ok(canceledBranch.includes('if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking);'),
    'a released payment past the card window saves the card instead of a new hold');
  const klarnaBranch = section(recovery, 'if (!paymentAcceptsCard(intent)) {', "method: 'klarna',", 'the Klarna branch');
  assert.match(klarnaBranch, /getKlarnaEligibility\(\{ enabled: true, date: booking\.date/, 'Klarna is offered again only for a date inside its window');
  assert.match(klarnaBranch, /const wantsCard = req\.body\?\.method === 'card' \|\| !paymentOffersKlarna\(intent\) \|\| klarnaPastWindow;/, 'past it, card only');
  before(klarnaBranch, 'if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking, { notice });', 'createReplacementIntent({ sb, booking, deadIntent: intent, cancelOpenIntent: true })',
    '"Pay by card instead" past the card window saves the card; the Klarna payment is cancelled only when the save finishes');
  const openCardBranch = section(recovery, '// An open card payment for a visit past the card window', "return res.status(200).json({\n    method: 'card',", 'the open-card branch');
  assert.ok(openCardBranch.includes('if (savesCardForRecovery(booking)) return sendSavedCardSetup(res, booking);'),
    'an open card payment past the card window is not confirmed as a hold either');
  // setupComplete is the live SetupIntent status (prepareSavedCardSetup reads it).
  const setupSend = section(recovery, 'async function sendSavedCardSetup(', '\n}\n', 'the card-save response');
  assert.match(setupSend, /setupComplete: setupIntent\.status === 'succeeded',/);
  assert.match(await read('api/booking/rebook-payment.js'), /setupComplete: setupIntent\.status === 'succeeded',/);
  assert.match(await read('api/booking/_saved-card-switch.js'), /const live = await stripe\.setupIntents\.retrieve\(setupIntent\.id\);/);
  const finalize = recovery.slice(recovery.indexOf('async function finalizeSavedCard('));
  assert.match(finalize, /savedCardSetupMatches\(setupIntent, booking, \{ type: RECOVERY_CARD_SETUP_TYPE \}\)/);
  assert.match(finalize, /switchBookingToSavedCard\(\{[\s\S]{0,300}match: \{ payment_recovery_token_hash: booking\.payment_recovery_token_hash \}/, 'pinned to the link that was used');
  assert.match(finalize, /if \(switched\.alreadyPaid\) \{\s*return res\.status\(200\)\.json\(\{ alreadyAuthorized: true/, 'a Klarna payment that went through is confirmed instead');
  assert.match(recovery, /if \(req\.body\?\.action === 'finalize_card'\) return finalizeSavedCard\(req, res, state\);/);
  assert.match(recovery, /const savedCardConfirmed = booking\.status === 'confirmed' && booking\.payment_status === 'card_saved';/, 'opening the link again after saving says the booking is confirmed');
  // The page.
  assert.match(recovery, /stripe\.confirmCardSetup\(startData\.clientSecret,\{payment_method:\{card\}\}\)/);
  // One sentence for when a saved card is checked: /book's words, the code's number.
  const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  assert.equal(SAVED_CARD_TIMING_SENTENCE, `We will verify it ${WORDS[SCHEDULED_AUTHORIZATION_LEAD_DAYS]} days before your visit.`, 'the secure page says the lead time the code uses');
  assert.ok((await read('book.html')).includes(SAVED_CARD_TIMING_SENTENCE.replace(/\.$/, '')), 'in the words /book uses');
  assert.match(recovery, /\$\{jsonForScript\(`Save your card without a charge or temporary hold\. \$\{SAVED_CARD_TIMING_SENTENCE\}`\)\}/, 'the page says it');
  assert.match(recovery, /Your card is saved\. Nothing has been charged\. \$\{esc\(SAVED_CARD_TIMING_SENTENCE\)\}/, 'and so does the confirmation email');
  assert.doesNotMatch(recovery, /We place a hold for/, 'no second wording for the same step');
  assert.match(recovery, /action:'finalize_card',setupIntentId:startData\.setupIntentId/);
  assert.match(recovery, /if\(startData\.mode==='save'&&startData\.setupComplete\)\{await finishSavedCard\(\);return;\}/, 'a card already saved goes straight to finalize; the customer never types it twice');
  // A save the card form already finished: Stripe answers confirmCardSetup with
  // an error that carries the succeeded SetupIntent. That is finished, not failed.
  assert.match(recovery, /if\(saved\.error\)\{const already=saved\.error\.setup_intent;if\(already&&already\.status==='succeeded'\)\{await finishSavedCard\(\);return;\}throw new Error\(saved\.error\.message\);\}/);
  assert.match(await read('api/booking/rebook-payment.js'), /if\(result\.error\)\{const already=result\.error\.setup_intent;if\(already&&already\.status==='succeeded'&&already\.id\)\{await finalizeCard\(already\.id\);return;\}/);
}
console.log('PASS secure link: past the card window, card saves the card (SetupIntent, never a PaymentIntent), Klarna past its window offers card only, +1 still holds now');

// ── 6b. Back from Klarna after the follow-up email replaced the link ──────
{
  // /book sends a customer back from an unfinished Klarna payment with the
  // checkout's guest token. The checkout follow-up (15 minutes) replaces the
  // secure link's token; the guest token must still open the page.
  const guest = 'guest-token-from-checkout';
  const rotatedLink = 'token-from-follow-up-email';
  const booking = { guest_mutation_token_hash: sha256(guest), payment_recovery_token_hash: sha256(rotatedLink) };
  assert.equal(recoveryLinkTokenAccepted(booking, rotatedLink), true, 'the current link token opens the page');
  assert.equal(recoveryLinkTokenAccepted(booking, guest), true, 'the checkout guest token still opens it after the follow-up email');
  assert.equal(recoveryLinkTokenAccepted(booking, 'wrong'), false);
  assert.equal(recoveryLinkTokenAccepted(booking, ''), false);
  assert.equal(recoveryLinkTokenAccepted({ ...booking, external_platform: 'thumbtack' }, guest), false, 'a Thumbtack job opens only with its own link');
  assert.equal(recoveryLinkTokenAccepted({ ...booking, external_platform: 'thumbtack' }, rotatedLink), true);
  const recovery = await read('api/booking/payment-recovery.js');
  const load = section(recovery, 'async function loadRecoveryState(', 'if (hasActiveFinancialOperation(booking)) {', 'the secure page token check');
  assert.match(load, /if \(booking\.payment_recovery_token_hash\) \{\s*if \(!recoveryLinkTokenAccepted\(booking, token\)\) return \{ ok: false, status: 410 \};/);
  assert.match(await read('book.html'), /window\.location\.replace\('\/api\/booking\/payment-recovery\?bookingId=' \+ encodeURIComponent\(recovery\.bookingId\) \+ '&token=' \+ encodeURIComponent\(recovery\.guestMutationToken\)\)/, '/book returns with the guest token');
}
console.log('PASS return: the checkout guest token opens the secure page after the follow-up email replaced its link token (not on Thumbtack jobs)');

// ── 7. The owner's payment link: a card payment is a card booking ─────────
{
  const send = await read('api/owner/send-payment-continuation.js');
  assert.match(send, /const savesCard = savesCardForRecovery\(booking\);\s*if \(intent\.status === 'canceled' && !savesCard\) \{/, 'past the card window no hold is created; the page saves the card');
  assert.match(send, /metadata: \{\s*bookingRef: booking\.ref,\s*bookingId: booking\.id,\s*type: 'customer_booking',[\s\S]{0,160}paymentMethodType: BOOKING_PAYMENT_METHOD\.CARD,/, 'the replacement says card in its metadata');
  assert.equal((send.match(/stripe_payment_intent_id: replacement\.id,\s*payment_status: 'pending',[\s\S]{0,200}?payment_method_type: BOOKING_PAYMENT_METHOD\.CARD,/g) || []).length, 2,
    'both writes that link the replacement record a card booking, so confirmation accepts the card');
  assert.match(send, /if \(!isRecoverablePaymentIntentStatus\(intent\.status\) && !\(savesCard && intent\.status === 'canceled'\)\) \{/);
}
console.log('PASS owner link: a Klarna booking re-sent as card is recorded as card; past the card window the link saves the card');

console.log('\nSaved-card switch tests passed.');

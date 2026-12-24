#!/usr/bin/env node
// The same-day lead time holds with the same-day fee on or off (2026-12-22).
//
// AAE-CVWDAVDADY was booked at 1:51 PM Central for the 2:00 PM - 4:00 PM window
// the same day. SAME_DAY_MIN_LEAD_MINUTES (3 hours) was applied only when the
// same-day FEE was charged; SAME_DAY_ENABLED is off in production, so only "the
// window has not started" was checked. The owner assigned an Easer at 1:59 PM,
// he accepted at 2:04 PM and could only propose the next morning.
//
// Locks:
//   - fee off: a window today inside the lead time is refused (SAME_DAY_LEAD_TIME)
//     and not offered; a later window today is offered and accepted;
//   - only today is gated: tomorrow 8 AM booked at 11 PM tonight is fine;
//   - quote requests stay exempt at request time; the owner's quote send and
//     the customer's approval check the rule, on purpose (an approved quote goes
//     straight to dispatch; the owner's override is create-booking);
//   - fee on: the same answers, and the fee is still charged only when on;
//   - one sentence, from the server constant, naming no fee and no product;
//   - every reader: book.html (step 3 leaves out closed windows and closes
//     today, the review step redraws and reopens on a refusal), track.html,
//     the app's catalog and its Change the time sheet, the reschedule route
//     (customer gated, owner and the Easer's own proposal exempt), the Easer's
//     proposal route (exempt), the AI assistant prompt, the config, the
//     owner's quote dialog hint;
//   - the browser fallback equals the server constant.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (f) => readFileSync(new URL(f, ROOT), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');

const priorFlag = process.env.SAME_DAY_ENABLED;
function withFee(on, fn) {
  if (on) process.env.SAME_DAY_ENABLED = 'true'; else delete process.env.SAME_DAY_ENABLED;
  try { return fn(); } finally {
    if (priorFlag === undefined) delete process.env.SAME_DAY_ENABLED; else process.env.SAME_DAY_ENABLED = priorFlag;
  }
}

const { SAME_DAY_MIN_LEAD_MINUTES, SAME_DAY_FEE_CENTS, sameDayFeeForAppointment } = await import('../api/_source-of-truth.js');
const {
  BOOKING_TIME_SLOTS, openBookingSlots, todayOpenBookingSlots,
  meetsSameDayLeadTime, sameDayLeadTimeMessage, sameDayLeadTimeWords,
} = await import('../api/booking/_booking-slots.js');
const { bookingRequestProblem } = await import('../api/booking/_checkout.js');
const { quoteSlotStillOpen } = await import('../api/booking/_quote-state.js');
const { findCustomerLanguageViolations } = await import('../api/_customer-language.js');

// 2026-12-22 is Central Standard Time (UTC-6).
const DAY = '2026-12-22';
const TOMORROW = '2026-12-23';
const AT_151 = new Date('2026-12-22T19:51:00Z');      // 1:51 PM, when AAE-CVWDAVDADY was booked
const AT_205 = new Date('2026-12-22T20:05:00Z');      // 2:05 PM, the 2 PM window has started
const AT_300 = new Date('2026-12-22T21:00:00Z');      // 3:00 PM, exactly 3 hours before 6 PM
const AT_11PM = new Date('2026-12-23T05:00:00Z');     // 11:00 PM tonight
const [EIGHT_AM, , , TWO_PM, FOUR_PM, SIX_PM] = BOOKING_TIME_SLOTS;
const problem = (date, time, now, extra = {}) => bookingRequestProblem({ pricing: null, date, time, now: now.getTime(), ...extra });

// ── The message: one sentence, from the constant, no fee, no product ────────
{
  assert.equal(SAME_DAY_MIN_LEAD_MINUTES, 180, 'update the expected sentence below with the constant');
  assert.equal(sameDayLeadTimeWords(), '3 hours');
  assert.equal(sameDayLeadTimeWords(60), '1 hour');
  assert.equal(sameDayLeadTimeWords(90), '90 minutes', 'never a rounded-down hour count');
  const message = sameDayLeadTimeMessage();
  assert.equal(message, 'Choose an arrival window that starts at least 3 hours from now, or another day.');
  assert.doesNotMatch(message, /fee|same[- ]day|notice|limited|pros|staff|available/i, 'states the rule and the action, nothing else');
  assert.deepEqual(findCustomerLanguageViolations(message), [], 'no internal term reaches the customer');
  console.log('PASS message: one plain sentence from SAME_DAY_MIN_LEAD_MINUTES');
}

// ── Fee off (production today) ───────────────────────────────────────────────
withFee(false, () => {
  assert.equal(sameDayFeeForAppointment(DAY, AT_151), 0, 'the fee stays off');
  // AAE-CVWDAVDADY: 1:51 PM for 2:00 PM today.
  const refused = problem(DAY, TWO_PM, AT_151);
  assert.equal(refused?.code, 'SAME_DAY_LEAD_TIME', '1:51 PM for 2:00 PM today is refused with the fee off');
  assert.equal(refused.error, sameDayLeadTimeMessage());
  assert.equal(problem(DAY, FOUR_PM, AT_151)?.code, 'SAME_DAY_LEAD_TIME', '4 PM is 2h09m away');
  assert.equal(problem(DAY, SIX_PM, AT_151), null, '6 PM is 4h09m away: accepted');
  assert.deepEqual(openBookingSlots(DAY, AT_151), [SIX_PM], 'only 6-8 PM is offered at 1:51 PM');
  assert.deepEqual(todayOpenBookingSlots(AT_151), { today: DAY, slots: [SIX_PM] }, 'the app catalog and the reschedule page read the same list');
  // The boundary is inclusive, in the server's own arithmetic.
  assert.equal(problem(DAY, SIX_PM, AT_300), null, 'exactly 3 hours ahead is enough');
  assert.equal(problem(DAY, SIX_PM, new Date(AT_300.getTime() + 1000))?.code, 'SAME_DAY_LEAD_TIME', 'a second less is not');
  assert.deepEqual(openBookingSlots(DAY, AT_300), [SIX_PM]);
  assert.deepEqual(openBookingSlots(DAY, new Date(AT_300.getTime() + 1000)), []);
  // A started window keeps its own refusal.
  assert.equal(problem(DAY, TWO_PM, AT_205)?.code, 'APPOINTMENT_TIME_PASSED');
  // Only today is gated: 11 PM tonight for 8 AM tomorrow is nine hours ahead.
  assert.equal(problem(TOMORROW, EIGHT_AM, AT_11PM), null, 'tomorrow 8 AM booked at 11 PM tonight');
  assert.deepEqual(openBookingSlots(TOMORROW, AT_11PM), [...BOOKING_TIME_SLOTS], 'every window tomorrow');
  assert.equal(meetsSameDayLeadTime(TOMORROW, Date.parse('2026-12-23T14:00:00Z'), AT_11PM.getTime()), true);
  // Quote requests: nothing is booked until a price is approved.
  assert.equal(problem(DAY, TWO_PM, AT_151, { isQuoteRequest: true }), null, 'a quote request for 2 PM at 1:51 PM is taken');
  assert.equal(problem(DAY, TWO_PM, AT_205, { isQuoteRequest: true })?.code, 'APPOINTMENT_TIME_PASSED', 'but not for a window that has started');
  // Approving that quote meets the rule a booking meets.
  assert.equal(quoteSlotStillOpen({ date: DAY, time: TWO_PM }, AT_151), false, 'a quote for 2 PM cannot be approved at 1:51 PM');
  assert.equal(quoteSlotStillOpen({ date: DAY, time: SIX_PM }, AT_151), true);
  console.log('PASS fee off: 1:51 PM for 2 PM refused and not offered; 6 PM offered; tomorrow untouched; quote requests exempt');
});

// ── Fee on: same answers, fee unchanged ──────────────────────────────────────
withFee(true, () => {
  assert.equal(sameDayFeeForAppointment(DAY, AT_151), SAME_DAY_FEE_CENTS, 'the fee is charged today when on');
  assert.equal(sameDayFeeForAppointment(TOMORROW, AT_151), 0, 'and only today');
  assert.equal(problem(DAY, TWO_PM, AT_151)?.code, 'SAME_DAY_LEAD_TIME');
  assert.equal(problem(DAY, SIX_PM, AT_151), null);
  assert.deepEqual(openBookingSlots(DAY, AT_151), [SIX_PM]);
  assert.equal(problem(TOMORROW, EIGHT_AM, AT_11PM), null);
  assert.equal(problem(DAY, TWO_PM, AT_151, { isQuoteRequest: true }), null);
  console.log('PASS fee on: the same windows, the same refusals, the fee charged only today');
});
{
  const offWindows = withFee(false, () => openBookingSlots(DAY, AT_151));
  const onWindows = withFee(true, () => openBookingSlots(DAY, AT_151));
  assert.deepEqual(offWindows, onWindows, 'the fee never changes which windows open');
}

// ── The server paths that book or move ──────────────────────────────────────
{
  const slots = read('api/booking/_booking-slots.js');
  const checkout = read('api/booking/_checkout.js');
  assert.doesNotMatch(slots, /sameDayFeeForAppointment\(|isSameDayServiceEnabled\(/, 'the lead time is not tied to the fee');
  assert.doesNotMatch(checkout, /sameDayFeeForAppointment\(|isSameDayServiceEnabled\(/, 'nor in the booking check');
  assert.match(checkout, /if \(!isQuoteRequest && !meetsSameDayLeadTime\(date, startsAt, now\)\) \{\n\s+return \{ code: 'SAME_DAY_LEAD_TIME', error: sameDayLeadTimeMessage\(\) \};/);
  assert.match(read('api/booking.js'), /const timeProblem = bookingRequestProblem\(\{ pricing: null, date, time, isQuoteRequest: quoteRequested \}\);/, 'a new booking is checked with its time');
  assert.match(read('api/booking/promo-preview.js'), /time: typeof time === 'string' && time \? time : null,/, 'the price check says it before any card step');
  assert.match(read('api/booking/catalog.js'), /today_open_slots: today\.slots,/, 'the app books from the server list');
  assert.match(read('api/booking/track.js'), /const \{ today, slots \} = todayOpenBookingSlots\(now\);\n\s+return \{ today, today_open_slots: slots \};/, 'the reschedule page is sent the same list');
  assert.match(read('api/_mcp-tools.js'), /const open = openBookingSlots\(date, now\);/, 'the AI connector reads the same list');
  console.log('PASS server paths: booking, price check, app catalog, tracking page and AI connector share one rule');
}

// ── The reschedule route, run for real at 1:51 PM ───────────────────────────
// Imports come from the real modules; only the database, access, rate limit and
// clock are stood in. A move that passes every check up to the write stops at
// randomToken (the first write step), which proves the lead time let it through.
{
  const NOW_MS = AT_151.getTime();
  class FakeDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(NOW_MS); }
    static now() { return NOW_MS; }
  }
  const PASSED = 'reached the write';
  const source = read('api/booking/reschedule.js');
  const deps = {};
  for (const m of source.matchAll(/^import\s+(?:(\w+)|\{([^}]+)\})\s+from\s+'([^']+)';$/gm)) {
    const spec = m[3].startsWith('.') ? new URL(m[3], new URL('api/booking/', ROOT)).href : m[3];
    const mod = await import(spec);
    if (m[1]) deps[m[1]] = mod.default;
    for (const name of (m[2] || '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const [imported, local = imported] = name.split(/\s+as\s+/);
      deps[local] = mod[imported];
    }
  }
  for (const [name, value] of Object.entries(deps)) assert.notEqual(value, undefined, `reschedule.js imports ${name}`);
  assert.ok(deps.meetsSameDayLeadTime && deps.sameDayLeadTimeMessage, 'reschedule.js reads the shared rule');
  const windowMod = await import('../api/booking/_booking-window.js');
  const tables = { bookings: [], easer_time_proposals: [] };
  const sb = {
    from(table) {
      const preds = [];
      const q = {
        select: () => q, order: () => q, limit: () => q,
        eq(field, value) { preds.push((r) => r[field] === value); return q; },
        async maybeSingle() { return { data: (tables[table] || []).find((r) => preds.every((p) => p(r))) || null, error: null }; },
      };
      return q;
    },
  };
  Object.assign(deps, {
    Date: FakeDate,
    getSupabase: () => sb,
    verifyOwner: (req) => req.headers['x-owner-password'] === 'owner',
    limitOrRespond: async () => true,
    clientIp: () => '203.0.113.9',
    usesCustomerAccount: () => false,
    customerBookingAccess: async () => ({ ok: true }),
    validateBookingWindowDate: (date) => windowMod.validateBookingWindowDate(date, new FakeDate()),
    randomToken: () => { throw new Error(PASSED); },
  });
  const body = source
    .replace(/^import\s[\s\S]*?from\s+'[^']+';\n/gm, '')
    .replace(/export default async function/, 'async function')
    .replace(/export (const|function|async function) /g, '$1 ');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const { handler } = await new AsyncFunction(...Object.keys(deps), `${body}\nreturn { handler };`)(...Object.values(deps));

  const booking = {
    id: 'b-lead', ref: 'AAE-LEADTIME1', status: 'confirmed', date: TOMORROW, time: '10:00 AM - 12:00 PM',
    payment_method_type: 'card', payment_status: 'authorized', reschedule_count: 0,
    assembler_id: 'easer-1', assembler_accepted_at: '2026-12-22T15:00:00Z', customer_email: 'c@example.test',
  };
  tables.bookings.push(booking);
  const move = async (time, { owner = false, proposalId = null, date = DAY } = {}) => {
    const res = { statusCode: 0, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const req = { method: 'POST', headers: owner ? { 'x-owner-password': 'owner' } : {}, body: { ref: booking.ref, email: booking.customer_email, token: 'tok', date, time, proposalId } };
    try { await handler(req, res); } catch (err) { if (err.message === PASSED) return 'passed'; throw err; }
    return res;
  };

  delete process.env.SAME_DAY_ENABLED;   // the fee off, as in production
  const customer = await move('2:00 PM - 4:00 PM');
  assert.equal(customer.statusCode, 400, 'a customer cannot move to 2 PM today at 1:51 PM');
  assert.deepEqual(customer.body, { error: sameDayLeadTimeMessage(), code: 'SAME_DAY_LEAD_TIME' });
  assert.equal(await move('6:00 PM - 8:00 PM'), 'passed', 'a customer can move to 6 PM today');
  assert.equal(await move('8:00 AM - 10:00 AM', { date: TOMORROW }), 'passed', 'or to tomorrow morning');
  // Owner tools stay exempt: the owner sets a time on purpose, usually agreed with the Easer.
  assert.equal(await move('2:00 PM - 4:00 PM', { owner: true }), 'passed', 'the owner may set 2 PM today');
  // The assigned Easer's own proposal stays exempt: they chose it and keep the job.
  tables.easer_time_proposals.push({ id: 'p-1', booking_id: booking.id, easer_id: 'easer-1', proposed_date: DAY, proposed_time: '2:00 PM - 4:00 PM', status: 'pending', created_at: '2026-12-22T19:30:00Z' });
  assert.equal(await move('2:00 PM - 4:00 PM', { proposalId: 'p-1' }), 'passed', 'accepting the Easer\'s proposed 2 PM is allowed');
  assert.equal((await move('4:00 PM - 6:00 PM', { proposalId: 'p-1' })).body?.code, 'SAME_DAY_LEAD_TIME', 'a different window is the customer\'s own move');
  // Nobody moves a job into a window that has started.
  const started = await move('12:00 PM - 2:00 PM', { owner: true });
  assert.equal(started.statusCode, 400);
  assert.match(started.body.error, /already passed/);
  if (priorFlag !== undefined) process.env.SAME_DAY_ENABLED = priorFlag;

  assert.match(source, /if \(!byOwner && !acceptedProposal && !meetsSameDayLeadTime\(date, newApptMs, Date\.now\(\)\)\) \{\n\s+return res\.status\(400\)\.json\(\{ error: sameDayLeadTimeMessage\(\), code: 'SAME_DAY_LEAD_TIME' \}\);/,
    'one guard: the customer is gated; the owner and the Easer\'s own proposal are exempt by name');
  console.log('PASS reschedule: a customer cannot move into the lead time; the owner and an accepted Easer proposal can; a started window is refused for all');
}

// ── Readers that stay exempt, on purpose ────────────────────────────────────
{
  // The Easer proposing a time is the one coming at that time: only "not started".
  const proposal = read('api/booking/time-proposal.js');
  assert.doesNotMatch(proposal, /meetsSameDayLeadTime|openBookingSlots/, 'an Easer proposal is not held to the booking lead time');
  assert.match(proposal, /Only "not started" here, not the same-day lead time of a new booking/, 'and the file says why');
  assert.match(proposal, /if \(startMs == null \|\| startMs <= Date\.now\(\)\) return res\.status\(400\)\.json\(\{ error: 'Choose a time that has not passed\.' \}\);/);
  // Owner booking tools set a time deliberately (rebooks, owner-created jobs, edits).
  for (const file of ['api/owner/create-booking.js', 'api/owner/edit-booking.js']) {
    assert.doesNotMatch(read(file), /meetsSameDayLeadTime|openBookingSlots/, `${file}: the owner's time is the owner's call`);
  }
  console.log('PASS exempt: Easer proposals and owner booking tools refuse only a time that has passed');
}

// ── The browser and the assistant say what the server enforces ─────────────
{
  const book = read('book.html');
  const fn = book.slice(book.indexOf('function isPublishedSlotAvailable('), book.indexOf('var CHECK_SVG'));
  assert.match(fn, /var leadMin = Math\.max\(0, Number\(sdCfg\.minLeadMinutes \|\| 0\)\);/, 'book.html applies the lead time with the fee on or off');
  assert.doesNotMatch(fn, /sdCfg\.enabled|\b180\b|\b3 \* 60\b/, 'not gated on the fee flag, no number of its own');
  assert.match(book, /minLeadMinutes: Number\(cfg\.sameDay\.minLeadMinutes\) \|\| 0/, 'the number comes from /api/booking-config');

  const fallback = read('assets/js/booking-source-of-truth.js').match(/sameDay: \{[^}]*minLeadMinutes: (\d+),/);
  assert.ok(fallback, 'the browser fallback is readable');
  assert.equal(Number(fallback[1]), SAME_DAY_MIN_LEAD_MINUTES, 'the fallback used before the config loads equals the server constant');

  const { default: bookingConfig } = await import('../api/booking-config.js');
  delete process.env.SAME_DAY_ENABLED;
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  bookingConfig({ method: 'GET' }, res);
  if (priorFlag !== undefined) process.env.SAME_DAY_ENABLED = priorFlag;
  assert.equal(res.body.sameDay.enabled, false);
  assert.equal(res.body.sameDay.minLeadMinutes, SAME_DAY_MIN_LEAD_MINUTES, 'the page is sent the lead time with the fee off');

  const track = read('track.html');
  const rs = track.slice(track.indexOf('function rsSlotAvailable('), track.indexOf('function renderRescheduleTimes('));
  assert.match(rs, /options\.today === today && Array\.isArray\(options\.today_open_slots\)/, 'the reschedule picker offers today only the server\'s open windows');

  const chat = read('api/chat.js');
  assert.match(chat, /const SAME_DAY_LINE = ` A window today must start at least \$\{sameDayLeadTimeWords\(\)\} from the time of booking\.`;/, 'the assistant states the rule');
  assert.doesNotMatch(chat, /Same-day visits need|isSameDayServiceEnabled\(\)\s*\?/, 'not only when the fee is on');
  assert.match(chat, /\/book shows the open times\.\$\{SAME_DAY_LINE\}/);
  console.log('PASS browser and assistant: /book, /track, the config and the assistant follow the server rule and number');
}

// ── Quotes the owner prices: held to the rule at send and at approval ───────
// Intended (review 2026-12-22): an approved quote goes straight to dispatch
// (api/owner/quote-approve.js dispatchBooking), so a quote for a window inside
// the lead time is the same stranded job as a booking for it. With the fee on
// this was already the behaviour. The owner's override is a booking made in
// create-booking (exempt above).
withFee(false, () => {
  const AT_NOON = new Date('2026-12-22T18:00:00Z');
  assert.equal(quoteSlotStillOpen({ date: DAY, time: TWO_PM }, AT_NOON), false, 'the owner cannot send a quote for 2 PM at noon');
  assert.equal(quoteSlotStillOpen({ date: DAY, time: FOUR_PM }, AT_NOON), true, 'but can for 4 PM');
  assert.equal(quoteSlotStillOpen({ date: TOMORROW, time: EIGHT_AM }, AT_11PM), true, 'or for tomorrow morning at 11 PM');
});
{
  const quote = read('api/owner/quote-approve.js');
  assert.match(quote, /if \(!quoteSlotStillOpen\(\{ date: nextDate, time: nextTime \}\)\) \{\n\s+return res\.status\(409\)\.json\(\{\n\s+error: 'The appointment time on this quote has passed or is too soon to staff\./, 'the owner\'s send names both reasons');
  assert.equal((quote.match(/quoteSlotStillOpen\(/g) || []).length, 3, 'send, approval page and approval: one rule');
  const owner = read('owner/index.html');
  const hint = owner.slice(owner.indexOf("var leadMinutes = Math.max(0, Number(((window.AAE_BOOKING_SOURCE"), owner.indexOf("document.getElementById('qm-error').style.display"));
  assert.match(hint, /sameDay \|\| \{\}\)\.minLeadMinutes/, 'the owner hint takes the lead time from the catalog the page loads');
  assert.match(hint, /'\. Change it if that time has passed, ' \+ \(leadMinutes \? 'starts in less than ' \+ leadWords \+ ', ' : ''\) \+ 'or you agreed a new one\.'/, 'and names it before the owner sends');
  assert.doesNotMatch(hint, /\b180\b|\b3 hours\b/, 'no number of its own');
  console.log('PASS quotes: the owner\'s send and the customer\'s approval keep the lead time; the dialog says so');
}

// ── /book: closed windows left out, today closed, the review step recovers ──
{
  const book = read('book.html');
  // The sentence the page shows is the server's, from the same number.
  const fnSrc = book.slice(book.indexOf('function sameDayLeadTimeSentence('), book.indexOf('var NO_WINDOWS_LEFT'));
  for (const minutes of [180, 60, 90]) {
    const window = { AAE_BOOKING_SOURCE: { sameDay: { minLeadMinutes: minutes } } };
    const sentence = new Function('window', `${fnSrc}\nreturn sameDayLeadTimeSentence();`)(window);
    const expected = sameDayLeadTimeMessage().replace(sameDayLeadTimeWords(), sameDayLeadTimeWords(minutes));
    assert.equal(sentence, expected, `the page's sentence equals the server's at ${minutes} minutes`);
  }
  assert.match(book, /var NO_WINDOWS_LEFT = 'No windows left on this day\. Pick another day\.';/, 'the app\'s words for a day with nothing left');
  const times = book.slice(book.indexOf('function renderTimes()'), book.indexOf("document.getElementById('dt-prev').addEventListener"));
  assert.match(times, /var openSlots = TIME_SLOTS\.filter\(function\(slot\) \{ return isPublishedSlotAvailable\(BOOK\.date, slot\); \}\);/, 'step 3 shows only the windows the server takes');
  assert.doesNotMatch(times, /line-through/, 'nothing struck through to read as sold out');
  assert.match(times, /noWindowsSentence\(\)/, 'and says when none is left');
  // noWindowsSentence is NO_WINDOWS_LEFT unless the cart's outdoor work fits no
  // single visit (scripts/test-long-job-windows.mjs holds that case).
  assert.match(book, /function noWindowsSentence\(\) \{[\s\S]*?return src\.outdoorTooLongForOneVisit;\n  \}\n  return NO_WINDOWS_LEFT;\n\}/, 'otherwise the app\'s words for a day with nothing left');
  const cal = book.slice(book.indexOf('function renderCal()'), book.indexOf('function renderTimes()'));
  assert.match(cal, /var todayHasWindow = TIME_SLOTS\.some\(function\(slot\) \{ return isPublishedSlotAvailable\(todayIso, slot\); \}\);/);
  assert.match(cal, /\(dateStr === todayIso && !todayHasWindow\)/, 'today closes in the calendar once no window is left');
  const s5 = book.slice(book.indexOf('function toggleS5Edit('), book.indexOf('async function saveDtEdit('));
  assert.match(s5, /if \(id === 'dt'\) \{ var dtInput = document\.getElementById\('s5-dt-date'\); renderS5TimeButtons\(dtInput \? dtInput\.value : BOOK\.date\); \}/, 'the review step redraws its windows when Edit opens');
  assert.doesNotMatch(s5, /aria-disabled="true"/, 'and shows only open windows');
  const save = book.slice(book.indexOf('async function saveDtEdit('), book.indexOf('BOOK.time = _s5SelTime;'));
  assert.match(save, /else if \(isToday && chosenTime\) scheduleMsg = sameDayLeadTimeSentence\(\);/, 'a closed window today is refused with the lead-time sentence');
  assert.doesNotMatch(save, /Choose an available time/, 'not the 30-day text, and no supply word');
  assert.match(book, /if \(data\.code === 'SAME_DAY_LEAD_TIME' \|\| data\.code === 'APPOINTMENT_TIME_PASSED'\) reopenS5Schedule\(\);/, 'a refusal at Book now opens the editor');
  console.log('PASS /book: closed windows left out, today closes, the review step redraws and reopens on a refusal');
}

// ── The customer iPhone app's Change the time sheet ─────────────────────────
{
  const models = read('mobile/ios/Customer/Customer/CustomerModels.swift');
  const views = read('mobile/ios/Customer/Customer/CustomerViews.swift');
  assert.match(models, /rescheduleToday = options\?\.string\("today"\) \?\? ""/, 'the app reads today from reschedule_options');
  assert.match(models, /rescheduleTodaySlots = \(try\? options\?\.decodeIfPresent\(\[String\]\.self, forKey: DynamicKey\("today_open_slots"\)\)\) \?\? \[\]/, 'and today\'s open windows');
  assert.match(models, /func rescheduleWindows\(on day: String\) -> \[String\] \{\n\s+!rescheduleToday\.isEmpty && day == rescheduleToday \? rescheduleTodaySlots : slots/);
  const sheet = views.slice(views.indexOf('struct RescheduleSheet: View'), views.indexOf('// MARK: - Messages'));
  assert.match(sheet, /private var windows: \[String\] \{ detail\.rescheduleWindows\(on: Self\.iso\.string\(from: day\)\) \}/);
  assert.match(sheet, /ForEach\(windows, id: \\\.self\)/, 'the sheet lists the chosen day\'s windows');
  assert.doesNotMatch(sheet, /ForEach\(detail\.slots/, 'never every window for today');
  assert.match(sheet, /Text\("No windows left on this day\. Pick another day\."\)/, 'and says when none is left');
  assert.match(sheet, /if let chosen = slot, !windows\.contains\(chosen\) \{ slot = nil \}/, 'a pick the new day lacks is cleared');
  console.log('PASS app: the Change the time sheet offers today only the server\'s open windows');
}

console.log('PASS same-day lead time: a window today starts at least 3 hours out whether or not the same-day fee is on.');

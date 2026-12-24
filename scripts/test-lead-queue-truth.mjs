#!/usr/bin/env node
// One queue for every request owed a reply (api/_lead-queue.js).
//
// Owner, 2026-12-19. A contact-form request from Fischer sat 46 days with no
// alarm: the only "unpriced request" alarm watched booking quotes, the Live Ops
// quote group watched booking quotes, the daily cron watched started quotes,
// and contact-form and phone requests were watched by nothing. Four places,
// four memberships, and the case nobody owned fell between them.
//
// Then the correction: that same household had booked the next day under
// another first name (same city and ZIP, a playset and a climbing frame), and
// the job was done. The case was never a lost lead. So the queue must know
// both: a request nobody answered pages the owner, and a request that may
// already be booked says so ("Already booked? AAE-...") with a one-tap close.
//
// This file holds:
//   - membership: booking quotes, contact-form and phone cases and started
//     quotes appear; tests, owner-opened cases and owner test cases never do
//   - state, next actor and deadline, decided once
//   - the household links: one exact route that silences, every other link a
//     hint that keeps paging, and the counter-examples that must NOT silence
//   - the alarm ladder: 60 minutes, 75% of the deadline, the deadline, then
//     every six hours; held and likely-booked requests never page
//   - that Live Ops, ops-alert, the daily summary and the started-quote cron
//     all take membership from buildLeadQueue, and each count is a list length
//   - that a missing migration 145 or a missing table degrades, never crashes
//   - that the one-tap close re-checks the link on the server
//
// Review, 2026-12-19, also held here:
//   - a place-and-items match (same ZIP or city, shared item words, a
//     different person) is a hint in Needs you: a stranger who booked a TV
//     mount in the same ZIP silenced a real customer's alarm
//   - one shared-mailbox rule (austin.rr.com is rr.com, as on the block list)
//   - "Overdue: N" is exactly the cards drawn overdue; held requests carry no
//     deadline; Needs you now carries one row for the board, not a copy of it
//   - an owner message on an unpriced quote moves it to the customer, on the
//     board and on the customer's page alike; an automatic AI reply does not
//   - read failures reach the owner in plain words, never a code
//   - what the customer asked for is on the card, without their contact details
//
// The surname signal, 2026-12-19: Mark's form carried a first name; his family
// name was inside his email address; the booking was made under that family
// name in the same city for the same items. A second review round found every
// fuzzy route that could silence a request wrong somewhere (substrings, given
// names, firms, suffixes, accents, particles, shared corporate domains).
//
// Round 3, the Chairman's asymmetric rule (2026-12-20): silencing a real
// customer loses a booking, a false hint costs one tap. ONE route silences: the
// identical email (Gmail dots and +tags aside) or phone, the same kind of job,
// and the timing. Every other link is a hint: the request stays in its lane,
// keeps its deadline and pages, and the card shows "Already booked? AAE-...,
// H. family, same city Fischer" with a one-tap close the owner may choose.
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import {
  computeLeadQueue,
  buildLeadQueue,
  householdMatch,
  householdLinks,
  householdLeadFromCase,
  householdLeadFromStartedQuote,
  householdHoldsAutomation,
  householdHintLine,
  itemHeadConcept,
  exactEmailKey,
  exactPhoneKey,
  isSharedEmailDomain,
  SHARED_EMAIL_DOMAINS,
  fullNameKey,
  requestFields,
  normalizeZip,
  surnameOf,
  confirmHouseholdBooking,
  householdCloseNote,
  leadAlarmDue,
  leadAlarmStage,
  leadDisplayName,
  isPlaceholderPhone,
  catalogConceptCategories,
  conceptProvesJob,
  caseLeadSource,
  itemConcepts,
  serviceCategories,
  zipCodesIn,
  effectiveRisk,
  describeError,
  withoutContactDetails,
  LEAD_LANE_ORDER,
  LEAD_ALERT_EVENT,
  BOOKED_BY_HOUSEHOLD,
  HOUSEHOLD_BEFORE_DAYS,
  HOUSEHOLD_WINDOW_DAYS,
} from '../api/_lead-queue.js';
import { ownerEmail } from '../api/_email.js';
import { INTAKE_ITEMS_NOTE, INTAKE_SYSTEM_LINES } from '../api/_ai-intake-validation.js';
import { classifyOpsIssue, leadLadderIssues } from '../api/cron/ops-alert.js';
import { leadBoardPayload, leadNeedsYouAlert } from '../api/owner/live-ops.js';
import { dailyLeadSummary, leadSummaryHtml } from '../api/cron/daily-summary.js';
import { startedQuoteEmailRow, buildQuoteLeadEmail } from '../api/cron/quote-lead-alert.js';
import { normalizeCaseAction, validateCaseAction, CASE_CLOSE_REASONS } from '../api/owner/case-action.js';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8').then(s => s.replace(/\r\n/g, '\n'));
const exists = rel => access(new URL(`../${rel}`, import.meta.url)).then(() => true, () => false);

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// Monday Dec 21, 2026, 11:00 AM Central.
const NOW = Date.parse('2026-12-21T17:00:00Z');
const ago = ms => new Date(NOW - ms).toISOString();

// ── Masked fixtures ─────────────────────────────────────────────────────────
// Mark's case as it was received (first name only on the form, the family
// name only inside his email address), masked; and the booking his household
// made the next day under another first name and that family name.
const markCase = {
  id: '904897ea-0000-4000-8000-00000000c001',
  case_ref: 'AAE-CS-MARKFIXTURE',
  case_type: 'support',
  source: 'contact_form',
  source_ref: 'fixture',
  status: 'open',
  severity: 'normal',
  subject: 'Pricing and appointment in Fischer texas',
  description: 'I have a small outdoor playhouse for a 2 year old and a dome climbing structure I need put up\n\n'
    + 'Can someone reach out to me to discuss and I can provide links/details to the two pieces for better clarity on the scope of work\n\n'
    + '[phone]\n\nmark.hartwell.fixture@gmail.com',
  booking_id: null,
  customer_name: 'Mark',
  customer_email: 'mark.hartwell.fixture@gmail.com',
  customer_phone: null,
  created_by_type: 'customer',
  created_by_name: 'Mark',
  last_public_update_at: null,
  created_at: '2026-11-03T18:35:47.444Z',
};
const markEvents = [
  { case_id: markCase.id, event_type: 'created', actor_type: 'customer', actor_name: 'Mark', public_message: 'We received your request.', created_at: '2026-11-03T18:35:47.444Z' },
  { case_id: markCase.id, event_type: 'notification_attempted', actor_type: 'system', actor_name: 'Notification Service', public_message: null, created_at: '2026-11-03T18:35:49.275Z' },
  { case_id: markCase.id, event_type: 'internal_note', actor_type: 'system', actor_name: 'AI assistant', public_message: null, created_at: '2026-11-27T00:20:17.877Z' },
];
const householdBooking = {
  id: 'b0000000-0000-4000-8000-0000000000b1',
  ref: 'AAE-WWWTOIWDQH',
  status: 'completed',
  payment_status: 'captured',
  payment_method_type: 'card',
  is_test_booking: false,
  customer_name: 'Bianca Hartwell',
  customer_email: 'bianca.fixture@gmail.com',
  customer_phone: '+15125550123',
  service: 'Outdoor & Playsets',
  service_city: 'Fischer',
  service_zip: '78623',
  created_at: '2026-11-05T00:03:00.000Z',
  items: ['Swing set or playset (manual says 4 to 8 hours)', 'Monkey bars / climbing frame'],
  itemText: 'Swing set or playset (manual says 4 to 8 hours) / Monkey bars / climbing frame',
};
// A neighbour: the same city, ZIP, items and day, another family.
const neighbourBooking = {
  ...householdBooking,
  id: 'b0000000-0000-4000-8000-0000000000b2',
  ref: 'AAE-NEIGHBOUR01',
  customer_name: 'Bianca Rowe',
  customer_email: 'bianca.rowe.fixture@gmail.com',
  customer_phone: '+15125550124',
};
const householdGroups = [{
  label: 'Outdoor & Playsets',
  items: [
    { name: 'Swing set or playset (manual says 4 to 8 hours)', isAddOn: false, subgroup: null },
    { name: 'Monkey bars / climbing frame', isAddOn: false, subgroup: null },
    { name: 'Anchoring / leveling / safety hardware', isAddOn: true, subgroup: null },
  ],
}];

// The same request carrying the phone number the household booked with: the
// exact same customer and the same job, the one link that silences a request.
const markByPhone = { ...markCase, customer_phone: '512-555-0123' };

const booking = (over = {}) => ({
  id: over.id || `b-${Math.random().toString(16).slice(2)}`,
  ref: 'AAE-QUOTE00001',
  status: 'pending',
  payment_status: 'card_saved',
  payment_method_type: 'card',
  is_test_booking: false,
  service: 'Custom quote',
  details: 'Wall unit',
  customer_name: 'Toby Fenwick',
  customer_email: 'toby@example.com',
  customer_phone: '+15125550111',
  service_city: 'Austin',
  service_zip: '78701',
  date: '2026-12-28',
  time: '10:00 AM – 12:00 PM',
  quote_sent_at: null,
  created_at: ago(3 * HOUR),
  ...over,
});
const contactCase = (over = {}) => ({
  ...markCase,
  id: over.id || `c-${Math.random().toString(16).slice(2)}`,
  case_ref: over.case_ref || 'AAE-CS-CONTACT',
  subject: 'Quote for a desk',
  description: 'Can you assemble a standing desk next week?',
  customer_name: 'Josh Brown',
  customer_email: 'josh.fixture@gmail.com',
  created_at: ago(5 * HOUR),
  ...over,
});
const phoneCase = (over = {}) => contactCase({
  source: 'system',
  source_ref: 'telnyx-ai:call-1',
  created_by_type: 'system',
  created_by_name: 'Sora (AI intake)',
  subject: 'Phone request',
  description: 'Topic: New service request\nSummary: Wants a gazebo built\nCity: Austin\nZIP code: 78745',
  customer_name: 'Dana Lee',
  customer_email: '',
  customer_phone: '+15125550100',
  ...over,
});
const startedQuote = (over = {}) => ({
  id: over.id || `m-${Math.random().toString(16).slice(2)}`,
  request_ref: 'MR-1',
  source: 'quote_started',
  status: 'new',
  customer_name: 'Lindsay Phillips',
  customer_email: 'lindsay@example.com',
  customer_phone: '',
  requested_service: 'Office Assembly',
  services: [],
  details: 'Six desks',
  city: 'Austin',
  zip_code: '78701',
  created_at: ago(5 * HOUR),
  last_contacted_at: null,
  ...over,
});
const byKey = (queue, key) => queue.leads.find(l => l.key === key);

// ── Membership ──────────────────────────────────────────────────────────────
{
  const quote = booking({ id: 'b-quote' });
  const testQuote = booking({ id: 'b-test', ref: 'AAE-TESTQUOTE1', is_test_booking: true });
  const priced = booking({ id: 'b-sent', ref: 'AAE-QUOTESENT1', payment_status: 'quote_pending_approval', quote_sent_at: ago(2 * HOUR) });
  const job = booking({ id: 'b-job', ref: 'AAE-NOTAQUOTE1', status: 'confirmed', payment_status: 'authorized' });
  const unpaid = booking({ id: 'b-unpaid', ref: 'AAE-UNPAID0001', payment_status: 'pending' });
  const form = contactCase({ id: 'c-form' });
  const phone = phoneCase({ id: 'c-phone' });
  const phoneTopic = phoneCase({ id: 'c-phone-topic', created_by_name: 'Phone line', description: 'Topic: Custom quote enquiry\nSummary: Two bookcases' });
  const phoneOther = phoneCase({ id: 'c-phone-other', created_by_name: 'Phone line', description: 'Topic: Where is my pro\nSummary: running late' });
  const ownerOpened = contactCase({ id: 'c-owner', created_by_type: 'owner' });
  const ownerTest = contactCase({ id: 'c-owner-test', subject: '[TEST] contact form check' });
  const ownerAddress = contactCase({ id: 'c-owner-mail', customer_email: ownerEmail() });
  const linked = contactCase({ id: 'c-linked', booking_id: 'b-job' });
  const resolved = contactCase({ id: 'c-resolved', status: 'resolved' });
  const easerReport = contactCase({ id: 'c-easer', source: 'easer_report' });
  const started = startedQuote({ id: 'm-started' });
  const typing = startedQuote({ id: 'm-typing', created_at: ago(1 * HOUR) });
  const otherMarket = startedQuote({ id: 'm-market', source: 'booking_out_of_market' });

  const queue = computeLeadQueue({
    now: NOW,
    ownerAddress: ownerEmail(),
    bookings: [quote, testQuote, priced, job, unpaid],
    cases: [form, phone, phoneTopic, phoneOther, ownerOpened, ownerTest, ownerAddress, linked, resolved, easerReport],
    startedQuotes: [started, typing, otherMarket],
  });
  const keys = queue.leads.map(l => l.key).sort();
  assert.deepEqual(keys, [
    'booking:b-quote', 'booking:b-sent', 'case:c-form', 'case:c-phone', 'case:c-phone-topic', 'market_request:m-started',
  ].sort(), 'a booking quote, a contact-form case, phone cases and a started quote; nothing else');
  assert.equal(byKey(queue, 'case:c-form').source, 'contact_form');
  assert.equal(byKey(queue, 'case:c-phone').source, 'phone');
  assert.equal(byKey(queue, 'case:c-phone-topic').source, 'phone');
  assert.equal(byKey(queue, 'booking:b-quote').source, 'booking_quote');
  assert.equal(byKey(queue, 'market_request:m-started').source, 'started_quote');
  assert.equal(caseLeadSource(ownerAddress, { ownerAddress: ownerEmail() }), null, "the owner's own test through the form is not a lead");
  // A price text from a number we have no record of (api/_quote-agent.js
  // openPriceCaseForText, PR 2) is a phone request; nothing else with that shape is.
  const priceText = phoneCase({ source_ref: 'sms:conv-1', created_by_name: 'Text intake', customer_name: '', description: 'Topic: Custom quote enquiry\nChannel: Text message\nSummary: How much to assemble a treadmill?' });
  assert.equal(caseLeadSource(priceText, { ownerAddress: ownerEmail() }), 'phone');
  assert.equal(caseLeadSource({ ...priceText, source_ref: 'sms:conv-1:t2' }, { ownerAddress: ownerEmail() }), 'phone', 'a second request in a finished conversation');
  assert.equal(caseLeadSource({ ...priceText, created_by_name: 'Someone else' }, { ownerAddress: ownerEmail() }), null, 'only the text intake writes these');
  assert.equal(caseLeadSource({ ...priceText, customer_phone: '' }, { ownerAddress: ownerEmail() }), null, 'no number, nobody to answer');
  assert.equal(caseLeadSource({ ...priceText, description: 'Topic: Booking change\nSummary: x' }, { ownerAddress: ownerEmail() }), null, 'a price request only');
  console.log('PASS membership: booking, contact-form, phone and started quotes; tests and owner cases never');
}

// ── State, next actor and deadline ──────────────────────────────────────────
{
  const quote = booking({ id: 'b-quote' });
  const sent = booking({ id: 'b-sent', payment_status: 'quote_pending_approval', quote_sent_at: ago(2 * HOUR) });
  const sentReplied = booking({ id: 'b-replied', payment_status: 'quote_pending_approval', quote_sent_at: ago(4 * HOUR) });
  const messages = [{ booking_id: 'b-replied', sender: 'customer', recipient_type: 'owner', created_at: ago(1 * HOUR) }];
  // Josh: answered by a case update. Jeff: answered, then wrote back.
  const josh = contactCase({ id: 'c-josh', created_at: ago(10 * DAY) });
  const jeff = contactCase({ id: 'c-jeff', customer_name: 'Jeff Stone', created_at: ago(3 * DAY) });
  const events = [
    { case_id: 'c-josh', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', public_message: 'Thanks. The price is $296.71.', created_at: ago(9 * DAY) },
    { case_id: 'c-jeff', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', public_message: 'Which model is it?', created_at: ago(2 * DAY) },
    { case_id: 'c-jeff', event_type: 'internal_note', actor_type: 'customer', actor_name: 'Jeff', public_message: null, created_at: ago(2 * HOUR) },
    // An AI review note is not an answer the customer saw.
    { case_id: 'c-mark', event_type: 'internal_note', actor_type: 'system', actor_name: 'AI assistant', public_message: 'Draft only', created_at: ago(20 * DAY) },
  ];
  const mark = { ...markCase, id: 'c-mark' };
  const queue = computeLeadQueue({ now: NOW, bookings: [quote, sent, sentReplied], bookingMessages: messages, cases: [josh, jeff, mark], caseEvents: [...markEvents.map(e => ({ ...e, case_id: 'c-mark' })), ...events] });

  const q = byKey(queue, 'booking:b-quote');
  assert.equal(q.state, 'needs_you');
  assert.equal(q.nextActor, 'owner');
  assert.ok(q.deadline, 'a request owed a reply has a deadline');
  assert.equal(q.pages, true);
  assert.equal(q.nextStep, 'Price it, or ask one question.');

  const s = byKey(queue, 'booking:b-sent');
  assert.equal(s.state, 'waiting_customer', 'a sent quote is the customer\'s move');
  assert.equal(s.nextActor, 'customer');
  assert.equal(s.deadline, null);
  assert.equal(s.pages, false);

  const r = byKey(queue, 'booking:b-replied');
  assert.equal(r.state, 'needs_you', 'a customer who wrote back after the quote needs an answer');
  assert.equal(r.customerReplied, true);
  assert.equal(r.clockStartedAt, ago(1 * HOUR), 'the clock starts at their reply');

  assert.equal(byKey(queue, 'case:c-josh').state, 'waiting_customer', 'Josh was answered');
  const j = byKey(queue, 'case:c-jeff');
  assert.equal(j.state, 'needs_you', 'Jeff wrote back');
  assert.equal(j.customerReplied, true);
  assert.equal(j.nextStep, 'They replied. Answer them.');

  // Mark, with no booking found: 48 days, never answered, overdue since Nov 4.
  const m = byKey(queue, 'case:c-mark');
  assert.equal(m.state, 'needs_you');
  assert.equal(m.overdue, true);
  assert.equal(m.pages, true);
  assert.equal(m.alarmChannel, 'ladder');
  assert.equal(m.deadline.dueAt, '2026-11-04T18:35:47.444Z', 'one business day after Tuesday 12:35 PM is Wednesday 12:35 PM');
  assert.equal(m.dueLabel, 'Wed, Nov 4, 12:35 PM');
  assert.equal(m.customer.displayName, 'Mark');
  assert.ok(queue.overdue.some(l => l.key === 'case:c-mark'));
  assert.equal(leadAlarmDue(m, [], NOW).stage, 'overdue');
  console.log('PASS state: needs you, waiting on the customer, replied; a Mark-like case with no booking is overdue');
}

// ── Who moves next on an unpriced quote: one rule with the customer's page ──
// Review, 2026-12-19: after the owner asked a question, the board said
// "Waiting on customer" while the customer was told "We'll email your price".
// Both now read booking/_quote-turn.js. An automatic AI reply is not the
// owner answering: it never stops the reply clock.
{
  const asked = booking({ id: 'b-asked', created_at: ago(5 * HOUR) });
  const auto = booking({ id: 'b-auto', created_at: ago(5 * HOUR) });
  const messages = [
    { id: 'mo1', booking_id: 'b-asked', sender: 'owner', recipient_type: 'customer', created_at: ago(4 * HOUR) },
    { id: 'ma1', booking_id: 'b-auto', sender: 'owner', recipient_type: 'customer', created_at: ago(4 * HOUR) },
  ];
  const queue = computeLeadQueue({ now: NOW, bookings: [asked, auto], bookingMessages: messages, automaticReplyIds: ['ma1'] });
  assert.equal(byKey(queue, 'booking:b-asked').state, 'waiting_customer', 'we asked: their move');
  const a = byKey(queue, 'booking:b-auto');
  assert.equal(a.state, 'needs_you', 'an automatic AI reply is not our answer');
  assert.equal(a.pages, true);
  assert.equal(a.clockStartedAt, auto.created_at);

  const src = await read('api/_lead-queue.js');
  assert.match(src, /from '\.\/booking\/_quote-turn\.js';/, 'the board uses the shared rule');
  assert.match(src, /loadQuoteThreads\(sb, bookingIds\)/, 'and the shared reader');
  assert.doesNotMatch(src, /from\('messages'\)/, 'the thread is not read a second way here');
  console.log('PASS quote turn: our message moves an unpriced quote to the customer; an automatic AI reply does not');
}

// ── Started quotes, held requests, agent drafts ─────────────────────────────
{
  const started = startedQuote({ id: 'm-new' });
  const contacted = startedQuote({ id: 'm-contacted', status: 'contacted', last_contacted_at: ago(2 * HOUR) });
  const held = contactCase({ id: 'c-held' });
  const expired = contactCase({ id: 'c-expired' });
  const released = contactCase({ id: 'c-released' });
  const blocked = contactCase({ id: 'c-blocked' });
  const working = booking({ id: 'b-working' });
  const stalled = booking({ id: 'b-stalled' });
  const drafted = booking({ id: 'b-drafted' });
  const queue = computeLeadQueue({
    now: NOW,
    bookings: [working, stalled, drafted],
    cases: [held, expired, released, blocked],
    startedQuotes: [started, contacted],
    risks: [
      { id: 'r1', case_id: 'c-held', level: 'hold', score: 70, hold_expires_at: new Date(NOW + 6 * HOUR).toISOString(), signals: [{ code: 'link_only' }] },
      { id: 'r2', case_id: 'c-expired', level: 'hold', score: 70, hold_expires_at: ago(1 * HOUR), signals: [] },
      { id: 'r3', case_id: 'c-released', level: 'hold', score: 70, owner_verdict: 'legit', hold_expires_at: new Date(NOW + 6 * HOUR).toISOString() },
      { id: 'r4', case_id: 'c-blocked', level: 'block', score: 95, owner_verdict: 'spam' },
      { id: 'r-old', case_id: 'c-released', level: 'hold', superseded_at: ago(DAY) },
    ],
    proposals: [
      { id: 'p1', booking_id: 'b-working', status: 'pending', updated_at: ago(5 * 60 * 1000) },
      { id: 'p2', booking_id: 'b-stalled', status: 'pending', updated_at: ago(45 * 60 * 1000) },
      { id: 'p3', booking_id: 'b-drafted', status: 'drafted', total_cents: 32908, confidence: 'high', updated_at: ago(10 * 60 * 1000) },
    ],
  });
  const n = byKey(queue, 'market_request:m-new');
  assert.equal(n.state, 'needs_you');
  assert.equal(n.deadline, null, 'a started quote has no reply deadline: they never sent it');
  assert.equal(n.pages, false);
  assert.equal(n.alarmChannel, 'daily_started_quote');
  assert.deepEqual(queue.startedQuotesToTell.map(l => l.key), ['market_request:m-new']);
  assert.equal(byKey(queue, 'market_request:m-contacted').state, 'waiting_customer');

  assert.equal(byKey(queue, 'case:c-held').state, 'held');
  assert.equal(byKey(queue, 'case:c-held').pages, false, 'a held request never pages');
  assert.equal(byKey(queue, 'case:c-blocked').state, 'held');
  const e = byKey(queue, 'case:c-expired');
  assert.equal(e.state, 'needs_you', 'a hold that ran its course comes back');
  assert.equal(e.risk.level, 'review');
  assert.match(e.nextStep, /^Check before sending\./);
  assert.equal(byKey(queue, 'case:c-released').state, 'needs_you', 'the owner released it');

  const w = byKey(queue, 'booking:b-working');
  assert.equal(w.state, 'agent_working');
  assert.equal(w.nextActor, 'agent');
  assert.equal(w.pages, true, 'the alarm runs while the agent works');
  const st = byKey(queue, 'booking:b-stalled');
  assert.equal(st.state, 'needs_you');
  assert.equal(st.nextStep, 'The agent could not prepare this. Price it yourself.');
  assert.equal(byKey(queue, 'booking:b-drafted').nextStep, 'Draft ready. Review and send.');
  console.log('PASS started quotes go to the daily email; held requests never page; drafts and stalls are named');
}

// ── Unfinished bookings (booking_wait) ──────────────────────────────────────
// Owner, 2026-12-20 (PR #557): a customer the booking page asked to wait is
// saved as a lead (api/booking/_wait-lead.js). The queue owns its membership,
// as it does for started quotes: listed once a day, never on the reply clock,
// after the same two quiet hours, and the household rule applies unchanged.
{
  const wait = (over = {}) => startedQuote({
    source: 'booking_wait', request_ref: 'BW-1', customer_name: 'Wendy Waits', customer_email: 'wendy.fixture@example.com',
    customer_phone: '(512) 555-0199', requested_service: 'TV Mounting', services: ['TV Mounting'],
    details: 'Asked to wait at booking. 65 inch TV over the fireplace', created_at: ago(3 * HOUR), ...over,
  });
  const sameCustomerBooked = (over = {}) => ({
    ...householdBooking, id: 'b0000000-0000-4000-8000-0000000000w1', ref: 'AAE-WAITBOOKED1', status: 'confirmed', payment_status: 'card_saved',
    customer_name: 'Wendy Waits', customer_email: 'wendy.other@example.com', customer_phone: '+15125550199',
    service: 'TV Mounting', service_city: 'Austin', service_zip: '78701', created_at: ago(2 * HOUR),
    items: ['TV mounting (56-75 in)'], itemText: 'TV mounting (56-75 in)', ...over,
  });
  const queue = computeLeadQueue({
    now: NOW,
    startedQuotes: [
      wait({ id: 'w-open' }),
      wait({ id: 'w-quiet', created_at: ago(1 * HOUR) }),
      wait({ id: 'w-converted', status: 'converted' }),
      startedQuote({ id: 'm-other-source', source: 'waitlist' }),
    ],
  });
  const w = byKey(queue, 'market_request:w-open');
  assert.equal(w.source, 'booking_wait');
  assert.equal(w.sourceLabel, 'Unfinished booking');
  assert.equal(w.state, 'needs_you');
  assert.equal(w.deadline, null, 'no reply clock: they never sent a request');
  assert.equal(w.pages, false);
  assert.equal(w.alarmChannel, 'daily_started_quote');
  assert.equal(w.nextStep, 'They were asked to wait while booking and have not booked since. Call or email to finish the booking.');
  assert.equal(w.item, 'TV Mounting');
  assert.equal(w.customer.displayName, 'Wendy W.');
  assert.deepEqual(queue.startedQuotesToTell.map(l => l.key), ['market_request:w-open']);
  assert.equal(byKey(queue, 'market_request:w-quiet'), undefined, 'inside its two quiet hours');
  assert.equal(byKey(queue, 'market_request:w-converted'), undefined, 'they booked: converted is not a lead');
  assert.equal(byKey(queue, 'market_request:m-other-source'), undefined, 'only the two lead sources are read');
  const row = startedQuoteEmailRow(w);
  assert.equal(row.source, 'booking_wait', 'the daily email puts it in its own table');
  assert.match(buildQuoteLeadEmail([row]), /1 booking not finished after a wait/);
  assert.match(buildQuoteLeadEmail([row]), /Wendy W\./);

  // The household rule is the same rule. The same phone booking the same
  // service is the exact route; the same phone booking something else is a hint.
  const booked = computeLeadQueue({ now: NOW, startedQuotes: [wait({ id: 'w-booked' })], candidates: [sameCustomerBooked()] });
  const b = byKey(booked, 'market_request:w-booked');
  assert.equal(b.state, 'likely_booked', 'the same phone, the same service, booked after the wait');
  assert.equal(b.household.booking.ref, 'AAE-WAITBOOKED1');
  assert.equal(b.pages, false);
  assert.deepEqual(booked.startedQuotesToTell, [], 'and it is not in the daily email');
  const other = computeLeadQueue({ now: NOW, startedQuotes: [wait({ id: 'w-other' })], candidates: [sameCustomerBooked({ service: 'Outdoor & Playsets', items: ['Swing set or playset (manual says 4 to 8 hours)'], itemText: 'Swing set or playset (manual says 4 to 8 hours)' })] });
  const o = byKey(other, 'market_request:w-other');
  assert.equal(o.state, 'needs_you', 'another kind of job is never silenced');
  assert.equal(o.household, null);
  assert.equal(o.hint.booking.ref, 'AAE-WAITBOOKED1');
  assert.equal(o.automationHeld, true);
  assert.deepEqual(other.startedQuotesToTell.map(l => l.key), ['market_request:w-other']);
  assert.match(startedQuoteEmailRow(o).hint, /^Already booked\? AAE-WAITBOOKED1/);
  // "Asked to wait at booking." is our sentence, not the customer's item: only
  // their own notes are read for items.
  for (const stage of ['booking', 'quote with many links', 'card setup']) {
    const input = householdLeadFromStartedQuote(wait({ details: `Asked to wait at ${stage}. 65 inch TV over the fireplace` }));
    assert.equal(input.itemText, '65 inch TV over the fireplace', stage);
    assert.ok(!itemConcepts(input.itemText).has('asked'), `${stage}: no concept from our prefix`);
    assert.equal(householdLeadFromStartedQuote(wait({ details: `Asked to wait at ${stage}.` })).itemText, '', `${stage}: nothing of theirs, nothing read`);
  }
  assert.deepEqual([...serviceCategories(householdLeadFromStartedQuote(wait()).categories)], [...serviceCategories('TV Mounting')], 'the cart services are the categories');

  const src = await read('api/_lead-queue.js');
  assert.match(src, /\[WAIT_LEAD_SOURCE\]: LEAD_SOURCES\.BOOKING_WAIT/, 'one map from the stored source to the lead source');
  console.log('PASS unfinished bookings: listed daily like started quotes, same quiet hours, same household rule');
}

// ── Household links: the asymmetric rule (round 3) ──────────────────────────
// Chairman, 2026-12-20, after two review rounds found fuzzy routes silencing
// real customers. Silencing a real customer loses a booking; a false hint
// costs the owner one tap. ONE route silences a request: the exact same
// customer (an identical email, Gmail dots and +tags aside, or an identical
// phone) AND the same kind of job AND the timing. Every other link (the family
// name, the full name, a private email domain, the same place and items) is a
// hint: the request stays in its lane, keeps its deadline and still pages, and
// its card says "Already booked? AAE-..., H. family, same city Fischer" with a
// one-tap close the owner may choose. Every name here is fictional.
const playText = 'A playhouse and a dome climber in Fischer';
const placeText = 'A playhouse and a dome climber in Fischer 78623';
const playItems = ['Playset', 'Climbing frame'];
const tvItems = ['TV wall mounting (up to 65")'];
const dayFromRequest = days => new Date(Date.parse(markCase.created_at) + days * DAY).toISOString();
let hh = 0;
const caseFor = (name, email, text, over = {}) => {
  hh += 1;
  return { ...markCase, id: `c-hh-${hh}`, case_ref: `AAE-CS-HH${hh}`, subject: '', description: text, customer_name: name, customer_email: email, customer_phone: null, created_by_name: name || 'Customer', ...over };
};
const bookingFor = (name, email, over = {}) => {
  hh += 1;
  const items = over.items || playItems;
  return { ...householdBooking, id: `b-hh-${hh}`, ref: `AAE-HHBOOKING${String(hh).padStart(3, '0')}`, customer_name: name, customer_email: email, customer_phone: `+1512555${String(3000 + hh)}`, ...over, items, itemText: items.join(' / ') };
};
// Shared-mailbox subdomains, so no fixture is anyone's real address.
const requesterMail = local => `${local}@fixture.gmail.com`;
const bookingMail = local => `${local}@fixture.yahoo.com`;
const rowsOf = bookings => bookings.map(({ items: _i, itemText: _t, ...row }) => row);
const itemLoader = bookings => {
  const groups = new Map(bookings.map(b => [b.id, [{ label: b.service, items: (b.items || []).map(name => ({ name, isAddOn: false, subgroup: null })) }]]));
  return async ids => new Map(ids.filter(id => groups.has(id)).map(id => [id, groups.get(id)]));
};

// Every fixture runs through agree(): the link from householdLinks and
// householdMatch, the board's lane and card, the automation hold, and the
// server's one-tap close all say the same thing (review item d).
const agreed = [];
async function agree(label, caseRow, bookings) {
  const lead = householdLeadFromCase(caseRow);
  const links = householdLinks(lead, bookings);
  const match = householdMatch(lead, bookings);
  assert.equal(match?.booking.ref ?? null, links[0]?.booking.ref ?? null, `${label}: householdMatch is the first link`);
  assert.ok(links.every(l => l.strength === (l.silences ? 'exact' : 'hint')), `${label}: exact exactly when it silences`);
  const board = computeLeadQueue({ now: NOW, cases: [caseRow], candidates: bookings }).leads[0];
  const silenced = match?.silences === true;
  assert.equal(board.state === 'likely_booked', silenced, `${label}: Likely booked holds only the exact match`);
  assert.equal(board.pages, !silenced, `${label}: only the exact match stops the alarm`);
  assert.equal(board.household?.booking.ref ?? null, silenced ? match.booking.ref : null, `${label}: household is the exact match`);
  assert.equal(board.hint?.booking.ref ?? null, match && !silenced ? match.booking.ref : null, `${label}: hint is any other link`);
  assert.equal(board.automationHeld, householdHoldsAutomation(match), `${label}: automation waits while any link exists`);
  assert.equal(board.close?.bookingRef ?? null, match?.booking.ref ?? null, `${label}: the one-tap close names the first link`);
  if (match && !silenced) {
    assert.ok(board.nextStep.endsWith(` If ${match.booking.ref} already covers it, tap Already booked, close.`), `${label}: the step says what to check`);
  }
  const load = itemLoader(bookings);
  for (const b of bookings) {
    const confirmed = await confirmHouseholdBooking(fakeDb({ bookings: rowsOf(bookings) }), caseRow, b.ref, { loadItems: load, ownerAddress: ownerEmail() });
    const link = links.find(l => l.booking.ref === b.ref) || null;
    assert.equal(Boolean(confirmed), Boolean(link), `${label}: the close accepts ${b.ref} exactly when it is linked`);
    if (link) {
      assert.equal(confirmed.strength, link.strength, `${label}: one strength`);
      assert.equal(confirmed.evidence, link.evidence, `${label}: one evidence`);
    }
  }
  for (const l of links) {
    assert.doesNotMatch(`${l.evidence} ${l.summary}`, /@|\d{3}[-.]\d{4}/, `${label}: no address or phone in the evidence`);
  }
  agreed.push({ label, match, board });
  return { match, links, board };
}

// ── (c) The exact route: the same customer, the same job, the timing ────────
{
  assert.equal(exactEmailKey(' Mark.Hartwell+playset@GoogleMail.com '), 'markhartwell@gmail.com', 'Gmail: dots and a +tag reach one mailbox');
  assert.notEqual(exactEmailKey('mark.h@outlook.com'), exactEmailKey('markh@outlook.com'), 'elsewhere a dot is part of the address');
  assert.notEqual(exactEmailKey('ann+x@yahoo.com'), exactEmailKey('ann@yahoo.com'), 'and so is a +tag');
  assert.notEqual(exactEmailKey('mark@gmail.com'), exactEmailKey('mark@mail.com'), 'gmail.com and mail.com are two people');
  assert.equal(exactEmailKey('not an email'), '');
  assert.equal(exactPhoneKey('(512) 555-0123'), '15125550123');
  assert.equal(exactPhoneKey('+1 512 555 0123'), '15125550123');
  assert.equal(exactPhoneKey('555-0123'), '', 'fewer than ten digits is no phone');
  const src = await read('api/_lead-queue.js');
  assert.doesNotMatch(src, /\bsameEmail\b|\blast10\b|_ai-research/, "never the research tools' fuzzy matchers");

  // The same phone, the same job: the one route that silences.
  const exact = await agree('the same phone, the same job', markByPhone, [householdBooking]);
  assert.equal(exact.match.strength, 'exact');
  assert.match(exact.match.evidence, /^Same phone; Surname H\. in the request's email; Same city Fischer; asked about playhouse, dome, climbing; booked the next day: /);
  assert.doesNotMatch(exact.match.evidence, /AAE-WWWTOIWDQH|completed/, 'the ref and status ride beside the evidence, named once by each reader');
  const b = exact.board;
  assert.equal(b.state, 'likely_booked');
  assert.equal(b.deadline, null, 'no reply is owed');
  assert.equal(b.alarmChannel, null);
  assert.equal(leadAlarmStage(b, NOW), null);
  assert.equal(b.nextStep, 'No reply needed.', 'the card header names the booking; the step does not repeat it');
  assert.equal(b.hint, null);
  assert.equal(b.automationHeld, true);
  assert.deepEqual(b.close, {
    endpoint: '/api/owner/case-action', caseId: markCase.id, expectedStatus: 'open', action: 'resolve',
    reason: BOOKED_BY_HOUSEHOLD, bookingRef: 'AAE-WWWTOIWDQH', confirmed: true,
  });
  assert.match(householdCloseNote(exact.match, ''), /^Booked by the same customer as AAE-WWWTOIWDQH\. Same phone; .* No reply needed\.$/);

  // The same Gmail mailbox written another way, the same job.
  const gmailCase = caseFor('Mark', 'Mark.Hartwell+play@googlemail.com', playText);
  const gmail = await agree('the same Gmail mailbox, the same job', gmailCase, [bookingFor('Bianca Hartwell', 'markhartwell@gmail.com')]);
  assert.equal(gmail.match.strength, 'exact');
  assert.match(gmail.match.evidence, /^Same email; /);
  assert.equal(gmail.match.summary, 'same email, same city Fischer, same items');

  // The same phone, another job: a hint, never a silence.
  const tvJob = bookingFor('Bianca Hartwell', bookingMail('bianca.h'), { customer_phone: '+15125550123', service: 'Mounting & Hanging', items: tvItems });
  const otherJob = await agree('the same phone, another job', markByPhone, [tvJob]);
  assert.equal(otherJob.match.strength, 'hint');
  assert.equal(otherJob.board.state, 'needs_you');
  assert.equal(otherJob.match.summary, 'same phone, same city Fischer');

  // gmail.com and mail.com are two people: the place and items make a hint, the address nothing.
  const fuzzy = await agree('gmail.com against mail.com', caseFor('Mark', 'mark.hartwell@gmail.com', playText), [bookingFor('Pat Rowe', 'mark.hartwell@mail.com')]);
  assert.equal(fuzzy.match.strength, 'hint');
  assert.ok(!fuzzy.match.reasons.includes('Same email'), 'never the same email');

  // The kind of job: the requested categories decide when both sides have one;
  // an item in common decides when either has none.
  const officeCall = phoneCase({ id: 'c-office-call', case_ref: 'AAE-CS-OFFICECALL', customer_phone: '+15125550177', created_at: markCase.created_at,
    description: 'Topic: New service request\nServices: Office Assembly\nSummary: Six desks for the team\nCity: Austin\nZIP code: 78701' });
  const officeBooking = bookingFor('Dana Lee', 'dana.office@fixture.yahoo.com', { customer_phone: '512.555.0177', service: 'Office Assembly', service_city: 'Austin', service_zip: '78701', items: ['Office chair'] });
  const office = await agree('the same phone, the same service, no item in common', officeCall, [officeBooking]);
  assert.equal(office.match.strength, 'exact', 'Office Assembly asked, Office Assembly booked');
  const furnitureBooking = bookingFor('Dana Lee', 'dana.office@fixture.yahoo.com', { customer_phone: '512.555.0177', service: 'Furniture Assembly', service_city: 'Austin', service_zip: '78701', items: ['Desk'] });
  const furniture = await agree('the same phone, another service, an item in common', officeCall, [furnitureBooking]);
  assert.equal(furniture.match.strength, 'hint', 'Office Assembly asked, Furniture Assembly booked: another job');

  // The timing (review round 4): only a booking made at or after the request
  // silences. One made before it is a hint: the request may be about that job.
  const shortlyBefore = { ...householdBooking, id: 'b-before20', ref: 'AAE-BEFORE20DAY', created_at: dayFromRequest(-20) };
  const before = await agree('the same customer and job, 20 days before', markByPhone, [shortlyBefore]);
  assert.equal(before.match.strength, 'hint', 'booked before the request: never silenced');
  assert.equal(before.match.before, true);
  assert.equal(before.board.state, 'needs_you');
  assert.equal(before.board.pages, true);
  assert.match(before.match.summary, /, booked before this request$/);
  assert.match(before.match.evidence, /Not counted as booked: booked before this request\.?$/);
  const sameDayAfter = { ...householdBooking, id: 'b-after0', ref: 'AAE-AFTERSAMEDY', created_at: new Date(Date.parse(markByPhone.created_at) + 3600000).toISOString() };
  assert.equal((await agree('the same customer and job, an hour after', markByPhone, [sameDayAfter])).match.strength, 'exact');
  for (const [label, row] of [
    ['31 days before', { ...householdBooking, id: 'b-before31', ref: 'AAE-BEFORE31DAY', created_at: dayFromRequest(-31) }],
    ['31 days after', { ...householdBooking, id: 'b-after31', ref: 'AAE-AFTER31DAYS', created_at: dayFromRequest(31) }],
    ['cancelled', { ...householdBooking, id: 'b-cancelled', ref: 'AAE-CANCELLED01', status: 'cancelled' }],
    ['declined', { ...householdBooking, id: 'b-declined', ref: 'AAE-DECLINED001', status: 'declined' }],
    ['refunded', { ...householdBooking, id: 'b-refunded', ref: 'AAE-REFUNDED001', status: 'refunded' }],
    ['a test booking', { ...householdBooking, id: 'b-testjob', ref: 'AAE-TESTJOB0001', is_test_booking: true }],
    ['a hint made before the request', { ...neighbourBooking, id: 'b-hint-before', ref: 'AAE-HINTBEFORE1', created_at: dayFromRequest(-2) }],
  ]) {
    const r = await agree(`the same customer and job, ${label}`, markByPhone, [row]);
    assert.equal(r.match, null, `${label}: no link at all`);
  }
  assert.equal(HOUSEHOLD_BEFORE_DAYS, 30);
  assert.equal(HOUSEHOLD_WINDOW_DAYS, 30);
  console.log('PASS household exact: the same email (Gmail dots and +tags aside) or phone with the same job silences; another job, gmail.com against mail.com, another service, 31 days, cancelled, declined, refunded and tests do not');
}

// ── (a) Every confirmed counter-example stays in its lane and pages ──────────
// Both review rounds, 2026-12-19, and the round-3 edge cases. Each was "strong"
// (or wrongly linked) under an earlier rule. Now none is silenced; a hint may
// show, and when it does it names the right booking for the right reason.
{
  const notSilenced = async (label, caseRow, bookings, { hintRef, reasons, noReason } = {}) => {
    const r = await agree(label, caseRow, bookings);
    assert.notEqual(r.board.state, 'likely_booked', `${label}: never silenced`);
    assert.equal(r.board.pages, true, `${label}: still pages`);
    assert.ok(r.board.deadline, `${label}: keeps its deadline`);
    assert.equal(r.board.household, null);
    if (hintRef !== undefined) assert.equal(r.match?.booking.ref ?? null, hintRef, `${label}: the hint`);
    if (reasons) assert.deepEqual(r.match?.reasons, reasons, `${label}: the reasons`);
    if (noReason) assert.ok(!(r.match?.reasons || []).some(x => noReason.test(x)), `${label}: no ${noReason}`);
    return r;
  };

  // Round 1: strangers in the same place.
  const at = days => new Date(Date.parse('2026-12-01T16:00:00Z') + days * DAY).toISOString();
  const tvRequest = contactCase({ id: 'c-tv', case_ref: 'AAE-CS-TVREQUEST', subject: 'TV mount', description: 'Need a 65 inch TV mounted on drywall. ZIP 78704.', customer_name: 'Ann Lopez', customer_email: 'ann.fixture@gmail.com', customer_phone: '', created_at: at(0) });
  const strangerTv = { ...householdBooking, id: 's-tv', ref: 'AAE-STRANGERTV1', customer_name: 'Bob Stranger', customer_email: 'bob.fixture@yahoo.com', customer_phone: '+15125550999', service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', created_at: at(1), items: tvItems, itemText: tvItems.join(' / ') };
  const tv = await notSilenced('a stranger in the same ZIP with a TV', tvRequest, [strangerTv], { hintRef: 'AAE-STRANGERTV1', reasons: ['Same ZIP 78704'] });
  assert.equal(tv.match.summary, 'same ZIP 78704, same items');
  const deskRequest = contactCase({ id: 'c-desk', case_ref: 'AAE-CS-DESKREQ1', subject: 'Office setup in Austin', description: 'A standing desk and an office chair to put together.', customer_name: 'Cara Diaz', customer_email: 'cara.fixture@gmail.com', customer_phone: '', created_at: at(0) });
  const strangerDesk = { ...householdBooking, id: 's-desk', ref: 'AAE-STRANGERDK1', customer_name: 'Dan Other', customer_email: 'dan.fixture@outlook.com', customer_phone: '+15125550998', service: 'Office Assembly', service_city: 'Austin', service_zip: '78745', created_at: at(2), items: ['Standing desk', 'Office chair'], itemText: 'Standing desk / Office chair' };
  await notSilenced('a stranger in the same city with a desk and a chair', deskRequest, [strangerDesk], { hintRef: 'AAE-STRANGERDK1', reasons: ['Same city Austin'] });
  await notSilenced("Mark's neighbour: the same city, ZIP, items and day, another family", markCase, [neighbourBooking], { hintRef: 'AAE-NEIGHBOUR01', reasons: ['Same city Fischer'] });
  const oneWord = { ...neighbourBooking, id: 'x7', ref: 'AAE-ONEWORD0001', items: ['Swing set or playset (manual says 4 to 8 hours)'], itemText: 'Swing set or playset (manual says 4 to 8 hours)' };
  await notSilenced('one shared item in the same city', markCase, [oneWord], { hintRef: 'AAE-ONEWORD0001' });
  const twin = { ...neighbourBooking, id: 'x8', ref: 'AAE-TWINBOOKING', created_at: '2026-11-06T15:00:00Z' };
  const twins = await notSilenced('two bookings at the same place with the same items', markCase, [neighbourBooking, twin], { hintRef: 'AAE-NEIGHBOUR01' });
  assert.equal(twins.match.ambiguous, true);
  assert.match(twins.match.evidence, /2 bookings match the same place and items/);
  const rr = await notSilenced('austin.rr.com is a shared mailbox', caseFor('Pat Kim', 'pat@austin.rr.com', placeText), [bookingFor('Lee Park', 'lee@austin.rr.com')], { noReason: /domain/ });
  assert.equal(rr.match.strength, 'hint', 'the same place and items, nothing from the domain');
  // Nothing at all: the same city with other items; the same items in another city.
  await notSilenced('the same city, other items, another family', markCase, [{ ...neighbourBooking, id: 'x1', ref: 'AAE-OTHERITEMS1', items: tvItems, itemText: tvItems.join(' / ') }], { hintRef: null });
  await notSilenced('the same items in another city, another family', markCase, [{ ...neighbourBooking, id: 'x6', ref: 'AAE-OTHERCITY01', service_city: 'Austin', service_zip: '78701' }], { hintRef: null });

  // Round 2: the surname counter-examples. Each shares the city, the ZIP and
  // two items with the booking, so the hint is the place; no surname is read.
  for (const [label, name, local, bookingName, bookingLocal] of [
    ['Nicole Martin / Cole', 'Nicole Martin', 'nicole.martin', 'Dana Cole', 'dana.c'],
    ['Cole / Nicole Martin (booking email)', 'Dana Cole', 'dana.c', 'Nicole Martin', 'nicole.martin'],
    ['edwardjones / Ward', 'Edward Jones', 'edwardjones', 'Lisa Ward', 'lisa.w'],
    ['jhillman / Hill', 'Jake Hillman', 'jhillman', 'Lisa Hill', 'lisa.h'],
    ['mark.hillman / Hill', 'Mark', 'mark.hillman', 'Lisa Hill', 'lisa.h'],
    ['amy.johnson / John', 'Amy Johnson', 'amy.johnson', 'Lisa John', 'lisa.j'],
    ['jamesm1987 / James', 'James', 'jamesm1987', 'Lisa James', 'lisa.j'],
    ['jamesm1987 / James, no name given', '', 'jamesm1987', 'Lisa James', 'lisa.j'],
    ['tim.sanders / Sand', 'Tim', 'tim.sanders', 'Lisa Sand', 'lisa.s'],
    ['annprice / Rice', 'Ann', 'annprice', 'Lisa Rice', 'lisa.r'],
    ['Scott Miller / Linda Scott', 'Scott Miller', 'scott.miller', 'Linda Scott', 'linda.s'],
    ['Mark Scott / Scott Brown', 'Mark Scott', 'mark.s', 'Scott Brown', 'scott.brown'],
    ['Scott Miller <scott> / Linda Scott', 'Scott Miller', 'scott', 'Linda Scott', 'linda.s'],
    ['Mark Scott / Scott Brown <scott>', 'Mark Scott', 'mark.s', 'Scott Brown', 'scott'],
    ['two Property Management firms', 'Hill Country Property Management', 'office.hcpm', 'Lone Star Property Management', 'info.lspm'],
    ['two Realty firms', 'Keller Realty', 'team.keller', 'Sun Realty', 'hello.sun'],
    ['two Homes firms', 'Lakeside Homes', 'sales.lakeside', 'Cedar Homes', 'info.cedar'],
    ['Junior is not a family name', 'Tom Baker Junior', 'tom.b', 'Sam Ellis Junior', 'sam.e'],
    // Round 3: an owner who gave a full name has no other family in their email.
    ['Mark Rowe <mark.hartwell> / Hartwell', 'Mark Rowe', 'mark.hartwell', 'Bianca Hartwell', 'bianca.h'],
    ['Jim Nguyen <james.nguyen> / Ann James', 'Jim Nguyen', 'james.nguyen', 'Ann James', 'ann.j'],
    ['Mark Hartwell <mark.and.bianca> / Lisa Bianca', 'Mark Hartwell', 'mark.and.bianca', 'Lisa Bianca', 'lisa.b'],
    // Role words and placeholders are nobody's family name.
    ['Customer', 'Mark', 'mark.customer', 'Bianca Customer', 'bianca.c'],
    ['Owner', 'Mark', 'mark.owner', 'Bianca Owner', 'bianca.o'],
    ['Guest as a whole name', 'Guest', 'pat.r', 'Ann Guest', 'ann.g'],
    ['Family as a whole name', 'Family', 'pat.r', 'Ann Family', 'ann.f'],
  ]) {
    const r = await notSilenced(label, caseFor(name, requesterMail(local), placeText), [bookingFor(bookingName, bookingMail(bookingLocal))], { noReason: /surname/i });
    assert.equal(r.match.strength, 'hint', `${label}: the place and items, a hint`);
    assert.deepEqual(r.match.reasons, ['Same city Fischer', 'Same ZIP 78623'], `${label}: the place, nothing else`);
  }

  // What used to be "strong" under the family-name rule is now a hint.
  const markShaped = await notSilenced("Mark's shape: the family name in his email, the city, the items", markCase, [householdBooking], { hintRef: 'AAE-WWWTOIWDQH', reasons: ["Surname H. in the request's email", 'Same city Fischer'] });
  assert.doesNotMatch(markShaped.match.evidence, /78623/, "never the booking's ZIP presented as the request's");
  await notSilenced('the same surname, the city and two items', caseFor('Mark Hill', requesterMail('mark.fixture3'), playText), [bookingFor('Bianca Hill', bookingMail('bianca.fixture2'))], { reasons: ['Same surname H.', 'Same city Fischer'] });
  await notSilenced("the requester's family name in the booking's email", caseFor('Dana Okafor', requesterMail('dana'), playText), [bookingFor('Sam', bookingMail('okafor.family'))], { reasons: ["Surname O. in the booking's email", 'Same city Fischer'] });
  // A booking under a full name reads no other family from its email.
  await notSilenced('the booking gave a full name', caseFor('Dana Okafor', requesterMail('dana'), playText), [bookingFor('Sam Lee', bookingMail('okafor.family'))], { reasons: ['Same city Fischer'] });
  await notSilenced('the same full name and the place', caseFor('Ann Lopez', requesterMail('ann.l'), 'TV mount, ZIP 78704'), [bookingFor('Ann Lopez', bookingMail('al'), { service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', items: tvItems })], { reasons: ['Same name', 'Same ZIP 78704'] });
  const kim = await notSilenced('a private email domain, the place and an item', caseFor('Pat Kim', 'pat@kimlaw.com', 'TV mounted in the office, ZIP 78704'), [bookingFor('Lee Park', 'office@kimlaw.com', { service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', items: tvItems })], { reasons: ['Same email domain kimlaw.com', 'Same ZIP 78704'] });
  assert.equal(kim.match.summary, 'same email domain kimlaw.com, same ZIP 78704, same items');
  const garciaCase = caseFor('John Garcia', requesterMail('jgarcia'), 'Need a TV mounted in Houston 77002');
  const maria = bookingFor('Maria Garcia', bookingMail('mgarcia'), { service: 'Mounting & Hanging', service_city: 'Houston', service_zip: '77002', items: tvItems });
  const garcia = await notSilenced('Garcia and Garcia, Houston, a TV', garciaCase, [maria], { reasons: ['Same surname G.', 'Same city Houston', 'Same ZIP 77002'] });
  assert.equal(garcia.match.summary, 'G. family, same ZIP 77002, same items');
  const luis = bookingFor('Luis Garcia', bookingMail('lgarcia'), { service: 'Mounting & Hanging', service_city: 'Houston', service_zip: '77002', items: tvItems, created_at: '2026-11-06T15:00:00.000Z' });
  const twoGarcias = await notSilenced('two Garcia bookings', garciaCase, [maria, luis], { hintRef: maria.ref });
  assert.equal(twoGarcias.match.ambiguous, true);
  assert.match(twoGarcias.match.evidence, /More than one booking shares this surname\.$/);
  assert.doesNotMatch(twoGarcias.match.evidence, /garcia/i);

  // Round 3 edge cases, each in a real request shape.
  // Accents fold everywhere a name is keyed.
  assert.equal(fullNameKey('José Núñez'), fullNameKey('Jose Nunez'));
  await notSilenced('accents: José Núñez / Jose Nunez', caseFor('José Núñez', requesterMail('jn'), placeText), [bookingFor('Jose Nunez', bookingMail('jose.n'))], { reasons: ['Same name', 'Same city Fischer', 'Same ZIP 78623'] });
  // Suffixes drop from the full name.
  for (const suffix of ['Jr.', 'Sr', 'II', 'III', 'IV', 'V', '2nd', '3rd', '4th', 'Junior', 'Senior', 'MD', 'PhD', 'DDS', 'Esq']) {
    assert.equal(fullNameKey(`Robert Hartwell ${suffix}`), 'robert hartwell', `"${suffix}" is not part of the name`);
  }
  await notSilenced('a suffix: Robert Hartwell Jr. / Robert Hartwell', caseFor('Robert Hartwell Jr.', requesterMail('rh'), placeText), [bookingFor('Robert Hartwell', bookingMail('rob.h'))], { reasons: ['Same name', 'Same city Fischer', 'Same ZIP 78623'] });
  // Business words drop: a firm has no full name.
  assert.equal(fullNameKey('Keller Realty'), '');
  assert.equal(fullNameKey('Hill Country Property Management'), '');
  // Particles join: spaced and joined forms are one family.
  for (const [a, b2] of [['Maria De La Cruz', 'Jose Delacruz'], ['Ana DeLeon', 'Luis De Leon'], ['Pieter Van Dyke', 'Anna Vandyke'], ['Mary St. John', 'Paul Saint John'], ['Rosa Del Rio', 'Tom Delrio']]) {
    assert.deepEqual([...surnameOf(a)], [...surnameOf(b2)], `${a} / ${b2}: one family name`);
    const initial = [...surnameOf(b2)][0][0].toUpperCase();
    await notSilenced(`particles: ${a} / ${b2}`, caseFor(a, requesterMail('x1'), 'A bookcase in Dallas'), [bookingFor(b2, bookingMail('x2'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { reasons: [`Same surname ${initial}.`] });
  }
  // A two-word Hispanic family name: both words count.
  assert.deepEqual([...surnameOf('María García López')].sort(), ['garcia', 'garcialopez', 'lopez']);
  for (const other of ['Luis López', 'Ana García']) {
    await notSilenced(`two-word family name: María García López / ${other}`, caseFor('María García López', requesterMail('mgl'), 'A bookcase'), [bookingFor(other, bookingMail('x3'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { reasons: [`Same surname ${other.split(' ')[1][0].toUpperCase()}.`] });
  }
  // Only role words are not family names: House, Sales and Home are.
  for (const family of ['House', 'Sales', 'Home', 'Test', 'Service']) {
    await notSilenced(`"${family}" is a family name`, caseFor(`Mark ${family}`, requesterMail('m1'), 'A bookcase'), [bookingFor(`Bianca ${family}`, bookingMail('b1'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { reasons: [`Same surname ${family[0]}.`] });
  }
  for (const role of ['Customer', 'Client', 'Owner', 'Homeowner', 'Tenant', 'Resident']) {
    await notSilenced(`"${role}" is not a family name`, caseFor(`Mark ${role}`, requesterMail('m2'), 'A bookcase'), [bookingFor(`Bianca ${role}`, bookingMail('b2'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { hintRef: null });
  }
  // "Guest" only as a whole name; "Family" only alone; "<Surname> Family" is the surname.
  assert.deepEqual([...surnameOf('Guest')], []);
  assert.deepEqual([...surnameOf('Ann Guest')], ['guest']);
  assert.deepEqual([...surnameOf('Family')], []);
  assert.deepEqual([...surnameOf('Hartwell Family')], ['hartwell']);
  assert.deepEqual([...surnameOf('The Hartwell Family')], ['hartwell']);
  await notSilenced('"Hartwell Family" / Bianca Hartwell', caseFor('Hartwell Family', requesterMail('fam'), 'A bookcase'), [bookingFor('Bianca Hartwell', bookingMail('b3'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { reasons: ['Same surname H.'] });
  // The place is the stated City and ZIP; free text only when none is stated;
  // never the caller, email, address or sign-off lines.
  const stated = caseFor('Ann Lee', requesterMail('ann.lee'), 'City: Austin\nA playhouse and a dome climber, like the one my sister has in Fischer');
  await notSilenced('a stated city beats a city in the message', stated, [bookingFor('Pat Rowe', bookingMail('pat.r'))], { hintRef: null });
  const freeText = caseFor('Ann Lee', requesterMail('ann.lee'), 'A playhouse and a dome climber in Fischer');
  await notSilenced('a city in the message when none is stated', freeText, [bookingFor('Pat Rowe', bookingMail('pat.r'))], { reasons: ['Same city Fischer'] });
  const phoneLines = phoneCase({ id: 'c-phone-lines', case_ref: 'AAE-CS-PHONELINES', created_at: markCase.created_at, customer_phone: '+15125550166',
    description: 'Topic: New service request\nCaller: Fischer Grant\nService address: 12 Main St, Fischer TX 78623\nEmail: fg@fixture.example\nSummary: A playhouse and a dome climber' });
  await notSilenced('a city in the caller and address lines is not the place', phoneLines, [bookingFor('Pat Rowe', bookingMail('pat.r'))], { hintRef: null });
  const signedOff = caseFor('Ann Lee', requesterMail('ann.lee'), 'A playhouse and a dome climber\n\nThanks,\nAnn\nFischer, TX');
  await notSilenced('a city in the sign-off is not the place', signedOff, [bookingFor('Pat Rowe', bookingMail('pat.r'))], { hintRef: null });
  // ZIP+4, in the message and in a field.
  assert.deepEqual(zipCodesIn('Fischer 78623-1234, call 512-555-0123'), ['78623'], 'ZIP+4 is the ZIP; phone digits are not ZIP codes');
  assert.equal(normalizeZip('78623-1234'), '78623');
  assert.equal(requestFields('', 'ZIP code: 78623-1234').statedZip, '78623');
  await notSilenced('ZIP+4 in the message', caseFor('Ann Lee', requesterMail('ann.lee'), 'A playhouse and a dome climber, 78623-1234'), [bookingFor('Pat Rowe', bookingMail('pat.r'), { service_city: 'Canyon Lake', service_zip: '78623-0001' })], { reasons: ['Same ZIP 78623'] });
  // A brokerage or apartment company's domain is shared, also as a subdomain.
  for (const domain of ['kw.com', 'austin.kw.com', 'compass.com', 'exprealty.com', 'greystar.com', 'camdenliving.com', 'lincolnapts.com']) {
    assert.equal(isSharedEmailDomain(domain), true, `${domain} is shared`);
    const r = await notSilenced(`${domain} is not a household`, caseFor('Pat Kim', `pat@${domain}`, 'TV mounted, ZIP 78704'), [bookingFor('Lee Park', `lee@${domain}`, { service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', items: tvItems })], { noReason: /domain/ });
    assert.deepEqual(r.match.reasons, ['Same ZIP 78704'], `${domain}: the place and the item, nothing from the domain`);
    await notSilenced(`${domain} with another item`, caseFor('Pat Kim', `pat@${domain}`, 'A bookcase, ZIP 78704'), [bookingFor('Lee Park', `lee@${domain}`, { service_city: 'Austin', service_zip: '78701', items: tvItems })], { hintRef: null });
  }
  assert.equal(isSharedEmailDomain('kimlaw.com'), false, 'a small firm is its own domain');
  for (const domain of SHARED_EMAIL_DOMAINS) assert.equal(isSharedEmailDomain(domain), true);

  // Round 2: concepts were counted by word, so one item read as two ("queen" and
  // "bed", "dresser" and "drawers") and a family name with the city became
  // "strong". Now one item is one concept, and the link is a hint.
  assert.equal(itemConcepts('A queen bed frame in Fischer').size, 1, 'a queen bed is one item');
  assert.equal(itemConcepts('A dresser with 6 drawers').size, 1, 'a dresser with drawers is one item');
  for (const [label, text, item] of [
    ['queen + bed', 'A queen bed frame in Fischer', 'Bed frame — queen'],
    ['dresser + drawers', 'A dresser with 6 drawers, Fischer', 'Dresser (up to 6 drawers)'],
  ]) {
    const r = await notSilenced(`${label}: one item, the family name, the city`, caseFor('Mark', requesterMail('mark.hartwell'), text),
      [bookingFor('Bianca Hartwell', bookingMail('bianca.h'), { service: 'Furniture Assembly', items: [item] })],
      { reasons: ["Surname H. in the request's email", 'Same city Fischer'] });
    assert.equal(r.match.matchedWords.length >= 1, true);
  }
  // Round 2: our own intake template (api/ai/support.js) was read as the
  // customer's words, so "window", "before", "note" and "ready" became items.
  // The same phone asking for a gazebo is not the blinds it booked.
  const templated = phoneCase({
    id: 'c-templated', case_ref: 'AAE-CS-TEMPLATED', customer_name: 'Dana Lee', customer_phone: '+15125550155', created_at: markCase.created_at,
    description: [
      'Sora Customer request. Caller identity and any job reference are NOT verified.',
      'Caller: Dana Lee', 'Callback: +15125550155', 'Email: Not provided', 'City: Austin', 'Topic: New service request',
      'Active job reported: Not reported', 'Job reference (unverified): Not provided', 'Summary: A gazebo for the backyard',
      'Requested outcome: Follow up about this request', 'Preferred callback time (not promised): Not specified',
      'Preferred service window (not confirmed): Morning, before noon', 'Readiness (caller report): Ready, note the gate code',
      'Still to clarify: photos of the window side', ...INTAKE_SYSTEM_LINES,
    ].join('\n'),
  });
  assert.doesNotMatch(householdLeadFromCase(templated).itemText, /window|before|note|ready|follow/i, 'no template line is the customer\'s words');
  const blinds = bookingFor('Dana Lee', bookingMail('dana.l'), { customer_phone: '512-555-0155', service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78745', items: ['Window blinds (per window)'] });
  const tmpl = await notSilenced('template words: the same phone, a gazebo asked, blinds booked', templated, [blinds], { hintRef: blinds.ref, noReason: /^Same service$/ });
  assert.equal(tmpl.match.summary, 'same phone, same city Austin', 'the same customer, another job: a hint');
  // Round 2: a city anywhere in the text was the place: the caller's own name,
  // a street, an email address.
  const austinReed = contactCase({ id: 'c-austin-reed', case_ref: 'AAE-CS-AUSTINRD', customer_name: 'Austin Reed', customer_email: 'a.reed@fixture.gmail.com', customer_phone: '', created_at: markCase.created_at,
    subject: 'TV mount', description: 'This is Austin. I need a 65 inch TV mounted.' });
  const austinTv = bookingFor('Lee Park', bookingMail('lee.p'), { service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', items: tvItems });
  await notSilenced('the caller named Austin is not the place', austinReed, [austinTv], { hintRef: null });
  await notSilenced('Austin Street is not the place', caseFor('Bea Reed', requesterMail('bea.r'), 'A 65 inch TV mounted at 400 Austin Street'), [austinTv], { hintRef: null });
  await notSilenced('an email address is not the place', caseFor('Bea Reed', requesterMail('bea.r'), 'Reach me at austin.fan@fixture.gmail.com, a TV mounted please'), [austinTv], { hintRef: null });
  // Round 2: the same full name with one item and no place was "strong".
  await notSilenced('the same full name, one item, no place', caseFor('Ann Lopez', requesterMail('ann.l2'), 'A TV mounted please'),
    [bookingFor('Ann Lopez', bookingMail('al2'), { service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78704', items: tvItems })], { reasons: ['Same name'] });
  // Round 2: fullNameKey deleted accented letters and kept suffixes.
  assert.notEqual(fullNameKey('María Martínez'), fullNameKey('María Jiménez'), 'an accent folds; the letter stays');
  assert.notEqual(fullNameKey('Robert Hartwell Jr'), fullNameKey('Robert Rowe Jr'), 'a suffix is not the family name');
  await notSilenced('María Martínez / María Jiménez', caseFor('María Martínez', requesterMail('mm'), 'A bookcase'), [bookingFor('María Jiménez', bookingMail('mj'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { hintRef: null });
  await notSilenced('Robert Hartwell Jr / Robert Rowe Jr', caseFor('Robert Hartwell Jr', requesterMail('rh2'), 'A bookcase'), [bookingFor('Robert Rowe Jr', bookingMail('rr'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { hintRef: null });
  // Round 2: a middle name in the requester's own email was read as a family name.
  await notSilenced('Ann Rowe <ann.marie.rowe> / Lisa Marie', caseFor('Ann Rowe', requesterMail('ann.marie.rowe'), 'A bookcase'), [bookingFor('Lisa Marie', bookingMail('lisa.m'), { service_city: 'Austin', service_zip: '78701', items: tvItems })], { hintRef: null });
  console.log(`PASS household counter-examples (${agreed.length} fixtures so far): strangers, surname look-alikes, full names, private domains, accents, suffixes, particles, two-word family names, role words, stated places, ZIP+4 and shared corporate domains never silence a request`);
}

// ── (b) Mark-shaped requests: the right hint, ranked first, still paging ────
{
  const neighbour = bookingFor('Bianca Rowe', bookingMail('bianca.r'));
  const cousinElsewhere = bookingFor('Ellen Hartwell', bookingMail('ellen.h'), { service_city: 'Dallas', service_zip: '75201', items: ['Bookcase'] });
  const strangerElsewhere = bookingFor('Lisa Ward', bookingMail('lisa.w'), { service_city: 'Austin', service_zip: '78701', items: tvItems });
  for (const local of ['mark.hartwell', 'markhartwell', 'mhartwell', 'hartwellm', 'hartwell']) {
    const markLike = caseFor('Mark', requesterMail(local), `${markCase.subject}\n${markCase.description.replace(markCase.customer_email, '')}`);
    const family = bookingFor('Bianca Hartwell', bookingMail('bianca.h'));
    const all = [neighbour, cousinElsewhere, strangerElsewhere, family];
    const r = await agree(`Mark <${local}>`, markLike, all);
    assert.equal(r.match.booking.ref, family.ref, `<${local}>: the family's booking at the place, ranked first`);
    assert.equal(r.match.strength, 'hint');
    assert.equal(r.match.summary, 'H. family, same city Fischer, same items');
    assert.deepEqual(r.links.map(l => l.booking.ref), [family.ref, neighbour.ref, cousinElsewhere.ref], `<${local}>: then the place and items, then the family name alone; the stranger not at all`);
    assert.equal(r.board.state, 'needs_you');
    assert.equal(r.board.pages, true);
    assert.equal(r.board.hint.booking.ref, family.ref);
    assert.equal(householdHintLine(r.board.hint), `Already booked? ${family.ref}, H. family, same city Fischer, same items`);
    assert.doesNotMatch(`${householdHintLine(r.board.hint)} ${r.board.hint.evidence}`, /hartwell|bianca/i, 'the family by its initial; the other person never named');
    const confirmed = await confirmHouseholdBooking(fakeDb({ bookings: rowsOf(all) }), markLike, family.ref, { loadItems: itemLoader(all), ownerAddress: ownerEmail() });
    assert.equal(confirmed?.booking.ref, family.ref, `<${local}>: the owner's one-tap close is accepted`);
    assert.match(householdCloseNote(confirmed, ''), new RegExp(`^Closed by the owner as booked by the same household as ${family.ref} \\(a hint they confirmed\\)\\. Surname H\\. in the request's email; Same city Fischer; .* No reply needed\\.$`));
    assert.equal(await confirmHouseholdBooking(fakeDb({ bookings: rowsOf(all) }), markLike, strangerElsewhere.ref, { loadItems: itemLoader(all), ownerAddress: ownerEmail() }), null, `<${local}>: a booking with no link is refused`);
  }
  // Mark's own fixture: the household's booking first, over his neighbour's.
  const mark = await agree("Mark's own request beside his neighbour", markCase, [neighbourBooking, householdBooking]);
  assert.equal(mark.match.booking.ref, 'AAE-WWWTOIWDQH');
  assert.equal(mark.board.nextStep, 'Reply with a price, a question or a decline. If AAE-WWWTOIWDQH already covers it, tap Already booked, close.');
  // A spouse at the same place outranks the family name elsewhere.
  const spouseCase = caseFor('Mark', requesterMail('mark.hartwell'), playText);
  const spouse = bookingFor('Bianca Rowe', bookingMail('bianca.r2'));
  const cousinSameItems = bookingFor('Ellen Hartwell', bookingMail('ellen.h2'), { service_city: 'Dallas', service_zip: '75201' });
  assert.equal((await agree('a spouse at the place, a cousin elsewhere', spouseCase, [cousinSameItems, spouse])).match.booking.ref, spouse.ref);
  // Two family-name bookings, one at the place: that one first.
  const atPlace = bookingFor('Ellen Hartwell', bookingMail('ellen.h3'), { items: tvItems });
  const two = await agree('two family-name bookings, one at the place', spouseCase, [cousinElsewhere, atPlace]);
  assert.equal(two.match.booking.ref, atPlace.ref);
  assert.match(two.match.evidence, /More than one booking shares this surname/);
  // The exact route outranks every hint.
  const exactFirst = await agree('the exact match beside hints', markByPhone, [neighbourBooking, householdBooking]);
  assert.equal(exactFirst.match.strength, 'exact');
  assert.equal(exactFirst.match.booking.ref, 'AAE-WWWTOIWDQH');

  // What was asked for: one head concept per item, from the customer's words
  // only, never from our own intake lines, the caller or address lines, or a
  // sign-off.
  assert.deepEqual([...itemConcepts(markCase.description).keys()], ['play', 'climb'], 'a playhouse and a climbing frame, each once');
  assert.deepEqual([...itemConcepts('a queen bed and a 6-drawer dresser').keys()], ['bed', 'dress'], 'the bed size is not an item');
  assert.equal(itemHeadConcept('Bed frame — queen').concept, 'bed');
  assert.equal(itemHeadConcept('Swing set / backyard playset assembly').concept, 'play');
  // The current sizes name the same thing; a past booking keeps the retired name.
  assert.equal(itemHeadConcept('Swing set or playset (manual says 4 to 8 hours)').concept, 'play');
  assert.equal(itemHeadConcept('Playset, two pros (manual says 9 hours or more): custom quote').concept, 'play');
  const intake = requestFields('Phone request', [
    'Sora Customer request. Read before acting.',
    INTAKE_SYSTEM_LINES[0],
    'Caller: Desk Shelton',
    'Service address: 12 Bookcase Lane',
    'Product / project notes: a gazebo',
    INTAKE_ITEMS_NOTE,
    '- 1 x 10x12 gazebo [Outdoor & Playsets]',
    'Thanks,',
    'Grill Master',
  ].join('\n'));
  assert.deepEqual(intake.items, ['10x12 gazebo']);
  assert.deepEqual(intake.categories, ['Outdoor & Playsets']);
  assert.deepEqual([...itemConcepts(intake.itemText).keys()], ['gazebo'], 'nothing from the caller, address, intake or sign-off lines');
  assert.ok(itemConcepts('dome climbing structure').has('climb'));
  assert.equal(leadDisplayName('Mark Hartwell'), 'Mark H.');
  assert.equal(leadDisplayName('someone@example.com'), 'Name not given');

  // Booking quotes are bookings: never silenced, and never linked to another
  // family's booking at the same place (round 4 adds the same customer's own
  // later booking as a hint, below).
  const quoteQueue = computeLeadQueue({ now: NOW, bookings: [booking({ id: 'b-q', created_at: markCase.created_at, service_city: 'Fischer', service_zip: '78623', details: 'playhouse and dome climber' })], candidates: [householdBooking] });
  assert.equal(quoteQueue.leads[0].household, null);
  assert.equal(quoteQueue.leads[0].hint, null);
  assert.notEqual(quoteQueue.leads[0].state, 'likely_booked');
  console.log('PASS household hints: Mark-shaped requests show the household booking first ("Already booked? ..., H. family, same city Fischer, same items"), keep paging, and the owner\'s close is accepted; unlinked refs are refused');
}

// ── (f) Review round 4: what the exact route may not silence ────────────────
// Reviewers, 2026-12-20, each reproduced against the round-3 rule. Every
// fixture here was silenced (or linked wrongly) before this round.
{
  const r4Phone = '+15125550188';
  const r4Case = (text, over = {}) => caseFor('Quinn', requesterMail(`quinn.r4.${hh + 1}`), text, { customer_phone: '512-555-0188', ...over });
  const r4Booking = (service, items, over = {}) => bookingFor('Quinn', bookingMail('quinn.r4'), { customer_phone: r4Phone, service, service_city: 'Austin', service_zip: '78701', created_at: dayFromRequest(1), status: 'completed', items, ...over });
  const stays = async (label, caseRow, bookings, { hintRef, why } = {}) => {
    const r = await agree(label, caseRow, bookings);
    assert.equal(r.board.state, 'needs_you', `${label}: stays in Needs you`);
    assert.equal(r.board.pages, true, `${label}: still pages`);
    assert.equal(r.board.household, null, `${label}: not silenced`);
    if (hintRef !== undefined) assert.equal(r.board.hint?.booking.ref ?? null, hintRef, `${label}: the hint`);
    if (why) assert.match(r.match.evidence, why, `${label}: says why it is not counted`);
    return r;
  };

  // P0: the head word. A word that places the thing beside something else
  // ends the phrase, and a head that names more than one kind of job never
  // silences alone.
  assert.deepEqual([...itemConcepts('Mount a 65 inch TV over the bed').keys()], ['tv'], 'the bed is where it goes');
  assert.deepEqual([...itemConcepts('Hang a mirror above the dresser').keys()], ['mirror']);
  assert.deepEqual([...itemConcepts('TV above my standing desk').keys()], ['tv']);
  assert.ok(!itemConcepts('Headboard install').has('bed'), 'a headboard is not a bed frame');
  for (const [label, text, service, items] of [
    ['TV over the bed / a bed frame', 'Mount a 65 inch TV over the bed', 'Furniture Assembly', ['Bed frame — queen']],
    ['TV above the desk / a standing desk', 'Can you put my TV above my standing desk', 'Office Assembly', ['Standing desk']],
    ['TV stand / TV mounting', 'Need my TV stand put together', 'Mounting & Hanging', ['TV wall mounting (up to 65")']],
    ['floating shelves / a bookshelf', 'Floating shelves for the living room', 'Furniture Assembly', ['Bookshelf / bookcase']],
    ['a headboard / a bed frame', 'Headboard install', 'Furniture Assembly', ['Bed frame — queen']],
    ['a mirror above the dresser / a dresser', 'Hang a mirror above the dresser', 'Furniture Assembly', ['Dresser (up to 6 drawers)']],
  ]) {
    const bk = r4Booking(service, items);
    await stays(label, r4Case(text), [bk], { hintRef: bk.ref });
  }
  // The control: an item the catalog files under the booked kind of job alone.
  const dresserJob = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)']);
  assert.equal((await agree('a dresser / a dresser', r4Case('Assemble my new dresser'), [dresserJob])).match.strength, 'exact');
  const concepts = catalogConceptCategories();
  assert.ok(concepts && concepts.size > 50, 'the catalog was read');
  for (const head of ['tv', 'shelf', 'desk']) assert.ok(concepts.get(head)?.size > 1, `${head} is filed under more than one kind of job`);
  assert.deepEqual([...concepts.get('play')], ['outdoor']);
  assert.equal(conceptProvesJob('tv', new Set(['mounting']), new Set()), false, 'a TV is mounted, stood or wired');
  assert.equal(conceptProvesJob('bed', new Set(['furniture']), new Set()), false, 'a bed is assembled, or a TV goes over it');
  assert.equal(conceptProvesJob('bike', new Set(['fitness']), new Set()), false);
  assert.equal(conceptProvesJob('desk', new Set(['office']), new Set()), false);
  assert.equal(conceptProvesJob('dress', new Set(['furniture']), new Set()), true);
  assert.equal(conceptProvesJob('dress', new Set(['mounting']), new Set()), false, 'filed under another kind of job than the booking');
  assert.equal(conceptProvesJob('play', new Set(), new Set(['outdoor'])), true);
  assert.equal(conceptProvesJob('nonsense', new Set(['outdoor']), new Set()), false, 'not in the catalog');
  assert.equal(conceptProvesJob('nonsense', new Set(), new Set()), false, 'not in the catalog, no category on either side');
  // A catalog that cannot be read proves nothing: unknown is never the same job.
  const realError = console.error; console.error = () => {};
  const unreadable = catalogConceptCategories({ load: () => { throw new Error('catalog file missing'); } });
  console.error = realError;
  assert.equal(unreadable, null);
  assert.equal(conceptProvesJob('dress', new Set(['furniture']), new Set(), unreadable), false);
  assert.equal(catalogConceptCategories(), concepts, 'the real catalog is still the cached one');

  // P0 and P1: a booking made before the request never silences it. The
  // request may be about that job: damage, a question, another TV.
  const priorDresser = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { created_at: dayFromRequest(-8) });
  await stays('a damage complaint about the job booked before', r4Case('Broken dresser from last week'), [priorDresser], { hintRef: priorDresser.ref, why: /Not counted as booked: booked before this request/ });
  await stays('a complaint that names no item', r4Case('The dresser you assembled is wobbling and a drawer broke'), [priorDresser], { hintRef: null });
  await stays('a question about the dresser booked before', r4Case('Quick question about the dresser'), [priorDresser], { hintRef: priorDresser.ref });
  const priorTv = r4Booking('Mounting & Hanging', tvItems, { created_at: dayFromRequest(-5) });
  const secondTv = await stays('a second TV after the first one was mounted', r4Case('Another TV to mount', { customer_name: 'Quinn' }), [priorTv], { hintRef: priorTv.ref });
  assert.match(secondTv.match.summary, /booked before this request$/);
  // An unfinished booking and a started quote come back to the daily list.
  const priorWait = { ...householdBooking, id: 'b-r4-wait', ref: 'AAE-R4PRIORTV01', status: 'completed', customer_name: 'Wendy Waits', customer_email: 'wendy.fixture@example.com', customer_phone: '+15125550199', service: 'TV Mounting', service_city: 'Austin', service_zip: '78701', created_at: ago(9 * DAY), items: tvItems, itemText: tvItems.join(' / ') };
  const waitQueue = computeLeadQueue({ now: NOW, candidates: [priorWait], startedQuotes: [startedQuote({ id: 'w-r4', source: 'booking_wait', customer_name: 'Wendy Waits', customer_email: 'wendy.fixture@example.com', customer_phone: '(512) 555-0199', requested_service: 'TV Mounting', services: ['TV Mounting'], details: 'Asked to wait at booking. Another TV', created_at: ago(3 * HOUR) })] });
  const w4 = byKey(waitQueue, 'market_request:w-r4');
  assert.equal(w4.state, 'needs_you', 'a job done 9 days ago does not settle a new booking attempt');
  assert.equal(w4.hint.booking.ref, 'AAE-R4PRIORTV01');
  assert.deepEqual(waitQueue.startedQuotesToTell.map(l => l.key), ['market_request:w-r4'], 'and it is on the daily list');

  // P1: an open custom quote, or a booking nobody confirmed, is not a booking yet.
  const openQuote = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { status: 'pending', payment_status: 'quote_pending_approval' });
  await stays('an open custom quote', r4Case('Assemble my new dresser'), [openQuote], { hintRef: openQuote.ref, why: /the booking is not confirmed/ });
  const unconfirmed = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { status: 'pending', payment_status: 'card_saved' });
  await stays('a booking waiting for confirmation', r4Case('Assemble my new dresser'), [unconfirmed], { hintRef: unconfirmed.ref });
  for (const status of ['confirmed', 'in_progress', 'completed']) {
    const ok = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { status });
    assert.equal((await agree(`a ${status} booking`, r4Case('Assemble my new dresser'), [ok])).match.strength, 'exact', status);
  }

  // P1: what says it is not the same customer. (C) a placeholder phone is
  // nobody's; (E) a shared office mailbox about another property.
  for (const p of ['5555555555', '555-555-1234', '(123) 456-7890', '0000000000', '9876543210', '512-012-3456']) {
    assert.equal(isPlaceholderPhone(p), true, p);
    assert.equal(exactPhoneKey(p), '', `${p}: no phone`);
  }
  for (const p of ['(512) 555-0123', '+1 903-555-0100', '737-200-4411']) assert.equal(isPlaceholderPhone(p), false, p);
  const placeholderCase = phoneCase({ id: 'c-r4-ph', case_ref: 'AAE-CS-R4PHONE', customer_name: 'Yolanda Zane', customer_phone: '5555555555',
    description: 'Topic: New service request\nServices: Furniture Assembly\nSummary: A dresser\nCity: Houston\nZIP code: 77002', created_at: markCase.created_at });
  const placeholderBooking = bookingFor('Xavier Wells', bookingMail('xw'), { customer_phone: '555-555-5555', service: 'Furniture Assembly', service_city: 'Dallas', service_zip: '75201', created_at: dayFromRequest(1), items: ['Dresser (up to 6 drawers)'] });
  await stays('(C) a placeholder phone, two people, two cities', placeholderCase, [placeholderBooking], { hintRef: null });
  const pmCase = caseFor('Leasing Office', 'leasing@oakridge-pm.com', 'Two dressers for a unit at our Round Rock property, ZIP 78664', { customer_phone: null });
  const pmBooking = bookingFor('Tenant Avery', 'leasing@oakridge-pm.com', { service: 'Furniture Assembly', service_city: 'Austin', service_zip: '78745', created_at: dayFromRequest(1), items: ['Dresser (up to 6 drawers)'] });
  await stays('(E) a property manager, another property', pmCase, [pmBooking], { hintRef: pmBooking.ref, why: /the request names another place/ });
  // The place guard alone: a phone request for Houston against an Austin booking.
  const houstonCall = phoneCase({ id: 'c-r4-hou', case_ref: 'AAE-CS-R4HOU', customer_phone: r4Phone, customer_name: 'Quinn',
    description: 'Topic: New service request\nServices: Furniture Assembly\nSummary: A dresser\nCity: Houston\nZIP code: 77002', created_at: markCase.created_at });
  await stays('a phone request for Houston, the booking in Austin', houstonCall, [r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'])], { why: /the request names another place/ });
  // A contact form that names its city only in the words.
  await stays('a contact form about a Round Rock unit, the booking in Austin', r4Case('Two dressers for our Round Rock unit'), [r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'])], { why: /the request names another place/ });
  assert.equal((await agree('a contact form about an Austin unit, the booking in Austin', r4Case('Two dressers for our Austin unit'), [r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'])])).match.strength, 'exact');
  // Two full names that differ; one mailbox on bookings under two names.
  const otherName = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { customer_name: 'Xavier Wells' });
  await stays('the same phone, both full names differ', r4Case('Assemble my new dresser', { customer_name: 'Yolanda Zane' }), [otherName], { why: /the booking is under another name/ });
  const familyA = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { customer_name: 'Avery Stone' });
  const familyB = r4Booking('Furniture Assembly', ['Bed frame — queen'], { customer_name: 'Blair Stone', created_at: dayFromRequest(-3) });
  await stays('one phone on bookings under two names', r4Case('Assemble my new dresser'), [familyA, familyB], { hintRef: familyA.ref, why: /this phone is on bookings under more than one name/ });

  // P2: the customer wrote again after the booking. Silenced only while
  // their last message is older than the booking.
  const wrote = { ...markByPhone, id: 'c-r4-wrote', case_ref: 'AAE-CS-R4WROTE' };
  const bookedAt = Date.parse(householdBooking.created_at);
  const customerEvent = at => ({ case_id: wrote.id, event_type: 'customer_reply', actor_type: 'customer', actor_name: 'Mark', public_message: 'One more thing', created_at: new Date(at).toISOString() });
  const quietCase = computeLeadQueue({ now: NOW, cases: [wrote], caseEvents: [customerEvent(bookedAt - HOUR)], candidates: [householdBooking] });
  assert.equal(byKey(quietCase, `case:${wrote.id}`).state, 'likely_booked', 'wrote before the booking: still the same job');
  const again = computeLeadQueue({ now: NOW, cases: [wrote], caseEvents: [customerEvent(bookedAt + HOUR)], candidates: [householdBooking] });
  const ag = byKey(again, `case:${wrote.id}`);
  assert.notEqual(ag.state, 'likely_booked', 'wrote after the booking: they asked something it does not answer');
  assert.equal(ag.pages, true);
  assert.equal(ag.hint.booking.ref, 'AAE-WWWTOIWDQH');
  assert.match(ag.hint.evidence, /they wrote again after this booking/);
  // Their messages could not be read: unknown is never "they did not write".
  const unread = computeLeadQueue({ now: NOW, cases: [wrote], candidates: [householdBooking], unavailable: [{ source: 'case replies', reason: 'timeout' }] });
  assert.notEqual(byKey(unread, `case:${wrote.id}`).state, 'likely_booked');
  assert.match(byKey(unread, `case:${wrote.id}`).hint.evidence, /their later messages could not be read/);
  // The owner's close reads the same events, so the note and the board agree.
  const closeDb = events => fakeDb({ bookings: rowsOf([householdBooking]), operations_case_events: events });
  const closeLoad = itemLoader([householdBooking]);
  assert.equal((await confirmHouseholdBooking(closeDb([customerEvent(bookedAt - HOUR)]), wrote, 'AAE-WWWTOIWDQH', { loadItems: closeLoad, ownerAddress: ownerEmail() })).strength, 'exact');
  const lateClose = await confirmHouseholdBooking(closeDb([customerEvent(bookedAt + HOUR)]), wrote, 'AAE-WWWTOIWDQH', { loadItems: closeLoad, ownerAddress: ownerEmail() });
  assert.equal(lateClose.strength, 'hint');
  assert.match(householdCloseNote(lateClose, ''), /^Closed by the owner as booked by the same household as AAE-WWWTOIWDQH \(a hint they confirmed\)/);
  const failedEvents = fakeDb({ bookings: rowsOf([householdBooking]) }, { errors: { operations_case_events: { message: 'timeout' } } });
  assert.equal((await confirmHouseholdBooking(failedEvents, wrote, 'AAE-WWWTOIWDQH', { loadItems: closeLoad, ownerAddress: ownerEmail() })).strength, 'hint', 'an unreadable history never blocks the close, and never claims exact');

  // P2: a booking quote shows the same customer's other booking as a hint,
  // and that holds any automatic quote. It is never silenced.
  const quote = booking({ id: 'b-r4-quote', ref: 'AAE-R4QUOTE001', created_at: markCase.created_at, customer_phone: r4Phone, service: 'Custom quote', details: 'A dresser and a mirror' });
  const sameCustomer = r4Booking('Furniture Assembly', ['Dresser (up to 6 drawers)'], { ref: 'AAE-BOOKEDJOB1' });
  const quoteBoard = computeLeadQueue({ now: NOW, bookings: [quote], candidates: [quote, sameCustomer, neighbourBooking] });
  const ql = byKey(quoteBoard, 'booking:b-r4-quote');
  assert.equal(ql.state === 'likely_booked', false, 'a booking quote is a booking: never silenced');
  assert.equal(ql.household, null);
  assert.equal(ql.hint.booking.ref, 'AAE-BOOKEDJOB1', 'the same customer booked: a hint');
  assert.equal(ql.automationHeld, true, 'no automatic quote while it may be booked');
  assert.match(ql.hint.evidence, /the request is a booking itself/);
  const strangerOnly = computeLeadQueue({ now: NOW, bookings: [{ ...quote, service_city: 'Fischer', service_zip: '78623', details: 'playhouse and dome climber' }], candidates: [neighbourBooking] });
  assert.equal(strangerOnly.leads[0].hint, null, 'a stranger at the same place is no news about a booking');
  const priorOnly = computeLeadQueue({ now: NOW, bookings: [quote], candidates: [{ ...sameCustomer, created_at: dayFromRequest(-2) }] });
  assert.equal(priorOnly.leads[0].hint, null, 'nor is a booking made before it');

  // P2: ranking. A link that covers the job outranks the same customer's
  // booking for another job.
  const markTv = { ...householdBooking, id: 'b-r4-marktv', ref: 'AAE-MARKSTV0001', customer_name: 'Mark', customer_email: markCase.customer_email, customer_phone: '+15125550155', service: 'Mounting & Hanging', service_city: 'Austin', service_zip: '78701', created_at: dayFromRequest(3), items: tvItems, itemText: tvItems.join(' / ') };
  const ranked = await agree('the household covering the job beside his own TV booking', markCase, [markTv, householdBooking]);
  assert.deepEqual(ranked.links.map(l => l.booking.ref), ['AAE-WWWTOIWDQH', 'AAE-MARKSTV0001']);
  assert.equal(ranked.board.close.bookingRef, 'AAE-WWWTOIWDQH', 'the one-tap close names the booking that covers the job');
  assert.equal(ranked.board.hint.summary, 'H. family, same city Fischer, same items');

  // P2: the name on a card or an alert.
  for (const [name, shown] of [
    ['Hartwell Family', 'H. family'], ['The Hartwell Family', 'H. family'], ['Smith, John', 'John S.'], ['Dr. Ann Hill', 'Ann H.'],
    ['Ann Hill Jr.', 'Ann H.'], ['Robert Hill III', 'Robert H.'], ['Ann Hill, Ph.D.', 'Ann H.'], ['mark hartwell', 'Mark H.'],
    ['María García López', 'María G.'], ['Mark', 'Mark'], ['', 'Name not given'], ['ann@example.com', 'Name not given'],
  ]) assert.equal(leadDisplayName(name), shown, JSON.stringify(name));
  const opsSrc = await read('api/cron/ops-alert.js');
  assert.match(opsSrc, /\(b\.customer_name \? leadDisplayName\(b\.customer_name\) : ''\)/, 'a booking row in the alert is named the same way');

  const doc = await read('docs/decisions/2026-12-19-quote-case-agent.md');
  assert.match(doc, /Round 4/, 'the decision record carries this round');
  console.log('PASS household round 4: spatial words, mixed heads and the catalog; only bookings after the request; open quotes; place, name, placeholder phone and shared mailbox; wrote again; booking-quote hints; ranking; display names');
}

// ── (d, e) Agreement across every fixture, and the automation hold ──────────
{
  assert.ok(agreed.length >= 80, `every fixture ran through agree() (${agreed.length})`);
  const silenced = agreed.filter(f => f.board.state === 'likely_booked');
  assert.ok(silenced.length >= 5, 'the exact route is exercised');
  assert.ok(silenced.every(f => f.match.strength === 'exact' && f.match.reasons.some(r => /^Same (email|phone)$/.test(r))), 'only the exact route reaches Likely booked');
  assert.ok(agreed.filter(f => f.match && f.board.state !== 'likely_booked').every(f => f.board.pages && f.board.hint), 'every other link is a hint that pages');

  assert.equal(householdHoldsAutomation(null), false);
  assert.equal(householdHoldsAutomation({}), false);
  assert.equal(householdHoldsAutomation({ booking: {} }), false, 'a link names a booking');
  assert.equal(householdHoldsAutomation({ strength: 'hint', booking: { ref: 'AAE-HINTREF0001' } }), true, 'a hint holds every automatic customer reply');
  assert.equal(householdHoldsAutomation({ strength: 'exact', booking: { ref: 'AAE-EXACTREF001' } }), true);
  for (const f of agreed) assert.equal(f.board.automationHeld, Boolean(f.match), `${f.label}: held exactly when a link exists`);
  // PR 1 sends nothing automatic on a lead; when the agent (PR 2) does, it waits on the same predicate.
  for (const file of ['api/_quote-agent.js', 'api/cron/quote-agent.js']) {
    if (await exists(file)) assert.match(await read(file), /householdHoldsAutomation|automationHeld/, `${file} waits while a household link exists`);
  }
  console.log(`PASS household agreement: the board lane, householdMatch, confirmHouseholdBooking and the automation hold agree on all ${agreed.length} fixtures`);
}

// ── Counts are list lengths ─────────────────────────────────────────────────
{
  const queue = computeLeadQueue({
    now: NOW,
    bookings: [booking({ id: 'b1' }), booking({ id: 'b2', payment_status: 'quote_pending_approval', quote_sent_at: ago(HOUR) })],
    cases: [markByPhone, contactCase({ id: 'c1' }), contactCase({ id: 'c-old', created_at: ago(5 * DAY) }), phoneCase({ id: 'c2' })],
    caseEvents: markEvents,
    startedQuotes: [startedQuote({ id: 'm1' })],
    candidates: [householdBooking],
    risks: [{ case_id: 'c2', level: 'hold', hold_expires_at: new Date(NOW + HOUR).toISOString() }],
  });
  for (const lane of LEAD_LANE_ORDER) assert.equal(queue.counts[lane], queue.lanes[lane].length, `${lane} count is its list length`);
  assert.equal(queue.counts.total, queue.leads.length);
  assert.equal(queue.counts.overdue, queue.overdue.length);
  assert.equal(queue.leads.length, LEAD_LANE_ORDER.reduce((n, lane) => n + queue.lanes[lane].length, 0), 'every lead is in exactly one lane');
  assert.ok(queue.paging.every(l => l.alarmChannel === 'ladder' && ['needs_you', 'agent_working'].includes(l.state)));

  const board = leadBoardPayload(queue);
  for (const lane of LEAD_LANE_ORDER) assert.equal(board.counts[lane], board.lanes[lane].length);
  assert.equal(board.counts.total, queue.leads.length);
  assert.equal(board.counts.overdue, board.overdueKeys.length);
  assert.equal(board.complete, true);
  const empty = leadBoardPayload(null);
  assert.equal(empty.complete, false, 'a queue that could not be built is never a confirmed zero');
  assert.equal(empty.counts.total, 0);

  // Needs you now carries one row for the board: its number is the lane's
  // length, the same list the board's chip counts (review, 2026-12-19: every
  // request was listed twice on Live Ops, and started quotes, which nobody owes
  // a reply, raised the urgent count with no button).
  const alert = leadNeedsYouAlert(board);
  assert.equal(alert.action, 'open_leads');
  assert.equal(alert.type, 'lead_needs_reply');
  assert.deepEqual(alert.leadKeys, board.lanes.needs_you.map(l => l.key));
  assert.equal(alert.message, `${board.lanes.needs_you.length} requests need you on the Leads board, ${board.overdueKeys.length} overdue.`);
  assert.equal(alert.severity, 'high');
  assert.doesNotMatch(alert.message, /@|\d{3}-\d{4}/, 'the alert line never carries contact details');
  const onlyStarted = leadBoardPayload(computeLeadQueue({ now: NOW, startedQuotes: [startedQuote({ id: 'm-alone' })] }));
  assert.equal(onlyStarted.lanes.needs_you.length, 1);
  assert.equal(leadNeedsYouAlert(onlyStarted), null, 'a started quote alone is not urgent work');
  const fresh = leadBoardPayload(computeLeadQueue({ now: NOW, bookings: [booking({ id: 'b-fresh', created_at: ago(10 * 60 * 1000) })] }));
  assert.deepEqual([leadNeedsYouAlert(fresh).severity, leadNeedsYouAlert(fresh).message], ['medium', '1 request needs you on the Leads board.']);
  assert.equal(leadNeedsYouAlert(leadBoardPayload(null)), null);
  const partialBoard = leadBoardPayload(computeLeadQueue({ now: NOW, bookings: [booking({ id: 'b-p1' }), booking({ id: 'b-p2', created_at: ago(5 * DAY) })], unavailable: [{ source: 'contact-form and phone cases', reason: 'The database took too long to answer.' }] }));
  assert.equal(leadNeedsYouAlert(partialBoard).message, 'At least 2 requests need you on the Leads board, at least 1 overdue.', 'a partly read board is a floor in this row too');

  // "Overdue: N" is exactly the cards drawn overdue. A held request carries no
  // deadline: it is not owed a reply until released (review, 2026-12-19: held
  // cards were drawn red and left out of the count).
  const heldOld = computeLeadQueue({
    now: NOW,
    cases: [contactCase({ id: 'c-held-old', created_at: ago(6 * DAY) }), contactCase({ id: 'c-due', created_at: ago(4 * DAY) })],
    risks: [{ id: 'r-old-hold', case_id: 'c-held-old', level: 'hold', score: 70, hold_expires_at: new Date(NOW + HOUR).toISOString() }],
  });
  const heldBoard = leadBoardPayload(heldOld);
  const drawn = Object.values(heldBoard.lanes).flat();
  for (const lead of drawn) assert.equal(lead.overdue, heldBoard.overdueKeys.includes(lead.key), `${lead.key}: drawn overdue exactly when counted`);
  const heldLead = drawn.find(l => l.key === 'case:c-held-old');
  assert.equal(heldLead.state, 'held');
  assert.equal(heldLead.deadline, null, 'a held request has no reply deadline');
  assert.equal(heldLead.overdue, false);
  assert.deepEqual(heldBoard.overdueKeys, ['case:c-due']);

  // The Agent working lane is drawn only while it holds a request.
  assert.ok(!queue.laneOrder.includes('agent_working'), 'an empty Agent working lane is not drawn');
  assert.deepEqual(queue.laneOrder, ['needs_you', 'waiting_customer', 'held', 'likely_booked']);
  assert.deepEqual(LEAD_LANE_ORDER, ['needs_you', 'agent_working', 'waiting_customer', 'held', 'likely_booked'], 'the lanes themselves are unchanged');
  const withAgent = computeLeadQueue({ now: NOW, bookings: [booking({ id: 'b-agent' })], proposals: [{ id: 'p', booking_id: 'b-agent', status: 'pending', updated_at: ago(5 * 60 * 1000) }] });
  assert.ok(withAgent.laneOrder.includes('agent_working'), 'and comes back when the agent works on one');

  const daily = dailyLeadSummary(queue);
  assert.equal(daily.counts.needsYou, queue.lanes.needs_you.length);
  assert.equal(daily.counts.likelyBooked, queue.lanes.likely_booked.length);
  assert.equal(daily.counts.held, queue.lanes.held.length);
  assert.equal(daily.likelyBooked[0].bookingRef, 'AAE-WWWTOIWDQH');
  assert.equal(daily.likelyBooked[0].closable, true, 'a case has a close');
  assert.match(leadSummaryHtml(daily), /booked as AAE-WWWTOIWDQH &bull; close it on the Leads board/);
  assert.match(leadSummaryHtml(daily), /Needs your reply/);
  const unreadable = dailyLeadSummary({ error: new Error('timeout') });
  assert.equal(unreadable.readable, false);
  assert.match(leadSummaryHtml(unreadable), /Could not be read: timeout/);

  const row = startedQuoteEmailRow(queue.lanes.needs_you.find(l => l.source === 'started_quote'));
  assert.deepEqual(Object.keys(row).sort(), ['city', 'customer_email', 'customer_name', 'customer_phone', 'details', 'hint', 'id', 'requested_service', 'source', 'zip_code']);
  assert.equal(row.source, 'quote_started');
  assert.equal(row.id, 'm1');
  assert.equal(row.customer_name, 'Lindsay P.', 'first name and last initial, as on the board');
  assert.equal(row.hint, '');

  // A hinted request keeps its lane and pages; every reader names the hint and
  // counts it from the same list. Likely booked holds only the exact match.
  const asked = '2026-11-04T12:00:00.000Z';
  const hintedQueue = computeLeadQueue({
    now: NOW,
    cases: [markCase, contactCase({ id: 'c-plain' })],
    caseEvents: markEvents,
    candidates: [householdBooking],
    startedQuotes: [
      startedQuote({ id: 'm-hint', customer_email: 'bianca.fixture@gmail.com', requested_service: 'TV Mounting', details: 'A 65 inch TV', created_at: asked }),
      startedQuote({ id: 'm-exact', customer_name: 'Bianca Hartwell', customer_email: 'Bianca.Fixture@gmail.com', requested_service: 'Outdoor & Playsets', details: 'A swing set', city: 'Fischer', zip_code: '78623', created_at: asked }),
    ],
  });
  const mk = byKey(hintedQueue, `case:${markCase.id}`);
  assert.equal(mk.state, 'needs_you');
  assert.equal(mk.pages, true);
  assert.equal(mk.hint.booking.ref, 'AAE-WWWTOIWDQH');
  assert.deepEqual(hintedQueue.lanes.likely_booked.map(l => l.key), ['market_request:m-exact'], 'the same customer and the same job, the only silence');
  assert.deepEqual(hintedQueue.hinted.map(l => l.key).sort(), [`case:${markCase.id}`, 'market_request:m-hint'].sort());
  assert.equal(hintedQueue.counts.hinted, hintedQueue.hinted.length);
  const hb = leadBoardPayload(hintedQueue);
  assert.deepEqual(hb.hintedKeys, Object.values(hb.lanes).flat().filter(l => l.hint).map(l => l.key));
  assert.equal(hb.counts.hinted, hb.hintedKeys.length);
  const hAlert = leadNeedsYouAlert(hb);
  assert.deepEqual(hAlert.hintKeys, hb.lanes.needs_you.filter(l => l.hint).map(l => l.key));
  assert.equal(hAlert.message, `${hb.lanes.needs_you.length} requests need you on the Leads board, ${hb.overdueKeys.length} overdue. ${hAlert.hintKeys.length} may already be booked.`);
  assert.doesNotMatch(hAlert.message, /hartwell|bianca|@/i);
  const hDaily = dailyLeadSummary(hintedQueue);
  assert.equal(hDaily.counts.hinted, hintedQueue.lanes.needs_you.filter(l => l.hint).length);
  assert.equal(hDaily.top.find(r => r.ref === markCase.case_ref).hint, 'Already booked? AAE-WWWTOIWDQH, H. family, same city Fischer, same items');
  const dailyHtml = leadSummaryHtml(hDaily);
  assert.match(dailyHtml, /Of those, may already be booked/);
  assert.match(dailyHtml, /Already booked\? AAE-WWWTOIWDQH, H\. family, same city Fischer, same items/);
  assert.match(dailyHtml, /Booked by the same customer\. No reply needed\./);
  // Review round 4: a started quote has no case to close, so the email never
  // tells the owner to close it.
  assert.equal(hDaily.likelyBooked.find(r => r.ref === byKey(hintedQueue, 'market_request:m-exact').ref).closable, false);
  assert.match(dailyHtml, /booked as AAE-WWWTOIWDQH &bull; nothing to close/);
  assert.doesNotMatch(dailyHtml, /close them on the Leads board|close it on the Leads board/, 'nothing here has a close');
  assert.equal(byKey(hintedQueue, 'market_request:m-exact').nextStep, 'No reply needed. Nothing to close.');
  // The same email under another full name is a hint, never a silence.
  const otherName = computeLeadQueue({ now: NOW, candidates: [householdBooking], startedQuotes: [startedQuote({ id: 'm-name', customer_name: 'Lindsay Phillips', customer_email: 'Bianca.Fixture@gmail.com', requested_service: 'Outdoor & Playsets', details: 'A swing set', city: 'Fischer', zip_code: '78623', created_at: asked })] });
  assert.equal(byKey(otherName, 'market_request:m-name').state, 'needs_you');
  assert.match(byKey(otherName, 'market_request:m-name').hint.evidence, /Not counted as booked: the booking is under another name/);
  // The same started quote from another place is a hint, never a silence.
  const elsewhere = computeLeadQueue({ now: NOW, candidates: [householdBooking], startedQuotes: [startedQuote({ id: 'm-austin', customer_name: 'Bianca Hartwell', customer_email: 'Bianca.Fixture@gmail.com', requested_service: 'Outdoor & Playsets', details: 'A swing set', city: 'Austin', zip_code: '78701', created_at: asked })] });
  const ea = byKey(elsewhere, 'market_request:m-austin');
  assert.equal(ea.state, 'needs_you', 'the request names another place');
  assert.equal(ea.hint.booking.ref, 'AAE-WWWTOIWDQH');
  assert.match(ea.hint.evidence, /Not counted as booked: the request names another place/);
  assert.doesNotMatch(dailyHtml, /hartwell|@/i, 'never a full name or an address in the email');
  assert.match(dailyHtml, /Bianca H\./, 'first name and last initial');
  assert.deepEqual(hintedQueue.startedQuotesToTell.map(l => l.key), ['market_request:m-hint'], "the same customer's same job is not told; another job is, with its hint");
  const hRow = startedQuoteEmailRow(hintedQueue.startedQuotesToTell[0]);
  assert.equal(hRow.hint, 'Already booked? AAE-WWWTOIWDQH, same email');
  assert.match(buildQuoteLeadEmail([hRow]), /Already booked\? AAE-WWWTOIWDQH, same email\. Check it on the Leads board\./);
  console.log('PASS counts: every lane count, the board, the daily lines and the started-quote email read the same lists');
}

// ── The alarm ladder ────────────────────────────────────────────────────────
{
  // Monday 9:00 AM Central: due Tuesday 9:00 AM, due-soon Monday 4:30 PM.
  const created = '2026-12-21T15:00:00.000Z';
  const queue = computeLeadQueue({ now: Date.parse(created), bookings: [booking({ id: 'b-ladder', created_at: created })] });
  const lead = queue.paging[0];
  assert.equal(lead.deadline.dueAt, '2026-12-22T15:00:00.000Z');
  assert.equal(lead.deadline.dueSoonAt, '2026-12-21T22:30:00.000Z');
  const t = iso => Date.parse(iso);
  const sent = (stage, at, clock = lead.clockStartedAt) => ({ leadKey: lead.key, stage, clockStartedAt: clock, created_at: at });

  assert.equal(leadAlarmDue(lead, [], t('2026-12-21T15:59:00Z')), null, '59 minutes: nothing yet');
  const first = leadAlarmDue(lead, [], t('2026-12-21T16:00:00Z'));
  assert.equal(first.stage, 'waiting');
  assert.equal(first.severity, 'HIGH');
  assert.match(first.label, /Reply due by tomorrow 9:00 AM$/, "the label is relative to when the queue was read");
  assert.equal(leadAlarmDue(lead, [sent('waiting', '2026-12-21T16:00:00Z')], t('2026-12-21T19:00:00Z')), null, 'each step once');
  assert.equal(leadAlarmDue(lead, [sent('waiting', '2026-12-21T16:00:00Z')], t('2026-12-21T22:30:00Z')).stage, 'due_soon');
  assert.equal(leadAlarmDue(lead, [sent('due_soon', '2026-12-21T22:30:00Z')], t('2026-12-21T23:30:00Z')), null);
  const breach = leadAlarmDue(lead, [sent('due_soon', '2026-12-21T22:30:00Z')], t('2026-12-22T15:00:00Z'));
  assert.equal(breach.stage, 'overdue');
  assert.match(breach.label, /^Reply overdue \(was due /);
  assert.equal(leadAlarmDue(lead, [sent('overdue', '2026-12-22T15:00:00Z')], t('2026-12-22T20:59:00Z')), null, 'quiet for six hours');
  assert.equal(leadAlarmDue(lead, [sent('overdue', '2026-12-22T15:00:00Z')], t('2026-12-22T21:00:00Z')).stage, 'overdue', 'then again');
  assert.equal(leadAlarmDue(lead, [{ ...sent('overdue', '2026-12-22T20:00:00Z'), leadKey: 'booking:other' }], t('2026-12-22T21:00:00Z')).stage, 'overdue', 'another lead\'s alert does not silence this one');
  assert.equal(leadAlarmDue(lead, [sent('overdue', '2026-12-22T20:00:00Z', '2026-12-01T00:00:00.000Z')], t('2026-12-22T21:00:00Z')).stage, 'overdue', 'an alert from an earlier wait does not silence a new one');
  console.log('PASS ladder: 60 minutes, 75% of the deadline, the deadline, then every six hours');
}

// ── ops-alert sends the ladder; the booking scan no longer pages quotes ─────
{
  const toby = booking({ id: 'b-toby', payment_status: 'not_required', created_at: '2026-10-28T12:54:13Z' });
  assert.equal(classifyOpsIssue(toby, { now: Date.parse('2026-10-28T14:00:00Z') }), null, 'an unpriced quote is paged by the lead ladder, once');

  const queue = computeLeadQueue({ now: NOW, cases: [{ ...markCase, id: 'c-mark' }], caseEvents: markEvents.map(e => ({ ...e, case_id: 'c-mark' })), bookings: [booking({ id: 'b-young', created_at: ago(10 * 60 * 1000) })] });
  const logRows = [];
  const fakeSb = {
    from(table) {
      assert.equal(table, 'activity_logs');
      const q = { select: () => q, eq: () => q, gte: () => q, order: () => q, limit: async () => ({ data: logRows, error: null }) };
      return q;
    },
  };
  let r = await leadLadderIssues(fakeSb, NOW, { buildQueue: async () => queue });
  assert.deepEqual(r.leadIssues.map(i => [i.lead.key, i.stage]), [['case:c-mark', 'overdue']], 'Mark-like case pages; a ten-minute-old quote does not yet');
  assert.equal(r.leadWarning, null);
  logRows.push({ metadata: { leadKey: 'case:c-mark', stage: 'overdue', clockStartedAt: queue.leads.find(l => l.key === 'case:c-mark').clockStartedAt }, created_at: ago(HOUR) });
  r = await leadLadderIssues(fakeSb, NOW, { buildQueue: async () => queue });
  assert.equal(r.leadIssues.length, 0, 'not again inside six hours');
  r = await leadLadderIssues(fakeSb, NOW, { buildQueue: async () => { throw new Error('database down'); } });
  assert.deepEqual(r.leadIssues, []);
  assert.match(r.leadWarning, /Leads could not be read: database down/, 'a failed read is reported, never silent');

  const booked = computeLeadQueue({ now: NOW, cases: [markByPhone], caseEvents: markEvents, candidates: [householdBooking] });
  r = await leadLadderIssues(fakeSb, NOW, { buildQueue: async () => booked });
  assert.equal(r.leadIssues.length, 0, 'a likely-booked request never pages');
  const hinted = computeLeadQueue({ now: NOW, cases: [markCase], caseEvents: markEvents, candidates: [householdBooking] });
  r = await leadLadderIssues(fakeSb, NOW, { buildQueue: async () => hinted });
  assert.deepEqual(r.leadIssues.map(i => i.lead.key), [`case:${markCase.id}`], 'a request that may already be booked still pages');
  assert.equal(r.leadIssues[0].lead.hint.booking.ref, 'AAE-WWWTOIWDQH', 'and its row carries the hint');

  const src = await read('api/cron/ops-alert.js');
  assert.match(src, /eventType: LEAD_ALERT_EVENT/, 'each emailed step is recorded');
  assert.match(src, /metadata: \{ severity: sev, leadKey: lead\.key, stage, clockStartedAt: lead\.clockStartedAt/);
  assert.equal(LEAD_ALERT_EVENT, 'lead_alert_sent');
  assert.doesNotMatch(src, /QUOTE_UNPRICED_MIN/, 'the old quote-only alarm is gone');
  assert.match(src, /const hint = lead \? householdHintLine\(lead\.hint\) : '';/, 'the alert row names the hint, in the same words as the board');
  assert.match(src, /const who = lead \? lead\.customer\.displayName/, 'first name and last initial, never a full name');
  assert.doesNotMatch(src, /from '\.\.\/_ai|anthropic/i, 'the ladder needs no AI, so it runs when the agent is down');
  console.log('PASS ops-alert: the ladder pages overdue requests once per step, reports read failures, skips likely-booked');
}

// ── Every reader takes membership from buildLeadQueue ───────────────────────
{
  for (const file of ['api/owner/live-ops.js', 'api/cron/ops-alert.js', 'api/cron/daily-summary.js', 'api/cron/quote-lead-alert.js']) {
    const src = await read(file);
    assert.match(src, /import \{[^}]*\bbuildLeadQueue\b[^}]*\} from '\.\.\/_lead-queue\.js';/, `${file} imports buildLeadQueue`);
  }
  if (await exists('api/_quote-agent.js')) {
    assert.match(await read('api/_quote-agent.js'), /\bbuildLeadQueue\b/, 'the quote agent reads the same queue');
  }
  if (await exists('api/cron/quote-agent.js')) {
    assert.match(await read('api/cron/quote-agent.js'), /\bbuildLeadQueue\b/, 'the quote agent cron reads the same queue');
  }

  const live = await read('api/owner/live-ops.js');
  assert.match(live, /buildLeadQueue\(sb, \{ now \}\)/);
  assert.match(live, /leads: leadBoard,/, 'Live Ops ships the Leads board');
  assert.match(live, /leadsNeedYou: leadBoard\.counts\.needs_you,/, 'the chip is the lane length, decided server-side');
  assert.match(live, /const leadsAlert = leadNeedsYouAlert\(leadBoard\);\s*if \(leadsAlert\) alerts\.push\(leadsAlert\);/, 'one Needs you now row for the Leads board');
  assert.doesNotMatch(live, /needs_you\.forEach\(/, 'never one alert row per request: the board lists them');
  const ownerPage = await read('owner/index.html');
  assert.match(ownerPage, /open_leads:'Open Leads'/, 'the row has a button');
  assert.match(ownerPage, /if \(action === 'open_leads'\) \{[^}]*window\.OwnerFrame\.reveal\(document\.getElementById\('ops-leads-panel'\)\);\s*return;\s*\}/, 'which opens the board');
  assert.match(ownerPage, /id="ops-leads-panel"/);
  assert.doesNotMatch(live, /quote request has a saved card and needs owner pricing/, 'the old booking-only alert is gone');

  const quoteCron = await read('api/cron/quote-lead-alert.js');
  assert.match(quoteCron, /queue\.startedQuotesToTell/);
  assert.doesNotMatch(quoteCron, /from\('market_requests'\)/, 'membership is not decided here a second time');

  const daily = await read('api/cron/daily-summary.js');
  assert.match(daily, /leads: dailyLeadSummary\(leadQueue\)/);

  // Only the queue decides membership.
  const queueSrc = await read('api/_lead-queue.js');
  assert.match(queueSrc, /isQuoteAwaitingPrice/, 'booking quotes use the one quote rule');
  assert.doesNotMatch(queueSrc, /\.(insert|update|upsert|delete)\(/, 'the queue never writes, and never closes anything');
  assert.doesNotMatch(queueSrc, /\.from\('booking_items'\)/, 'booked items come through loadBookingItems');
  console.log('PASS readers: Live Ops, ops-alert, daily summary and the started-quote cron all use buildLeadQueue');
}

// ── Missing migration 145, missing tables ───────────────────────────────────
function fakeDb(tables, { errors = {} } = {}) {
  const calls = [];
  const cmp = (a, b) => (Date.parse(a) || 0) - (Date.parse(b) || 0);
  return {
    calls,
    from(table) {
      calls.push(table);
      const filters = [];
      let limitN = Infinity;
      const q = {
        select: () => q,
        eq: (c, v) => { filters.push(r => r[c] === v); return q; },
        in: (c, vs) => { filters.push(r => vs.includes(r[c])); return q; },
        is: (c, v) => { filters.push(r => (r[c] ?? null) === v); return q; },
        gte: (c, v) => { filters.push(r => cmp(r[c], v) >= 0); return q; },
        lte: (c, v) => { filters.push(r => cmp(r[c], v) <= 0); return q; },
        lt: (c, v) => { filters.push(r => cmp(r[c], v) < 0); return q; },
        order: () => q,
        limit: n => { limitN = n; return q; },
        then(resolve, reject) {
          const result = errors[table]
            ? { data: null, error: errors[table] }
            : { data: (tables[table] || []).filter(r => filters.every(f => f(r))).slice(0, limitN), error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return q;
    },
  };
}
const missingTable = name => ({ code: 'PGRST205', message: `Could not find the table 'public.${name}' in the schema cache` });
const loadItems = async ids => new Map(ids.filter(id => id === householdBooking.id).map(id => [id, householdGroups]));
const { items: _items, itemText: _itemText, ...householdRow } = householdBooking;
const { items: _nItems, itemText: _nItemText, ...neighbourRow } = neighbourBooking;
{
  const db = fakeDb({
    bookings: [booking({ id: 'b-open' }), householdRow],
    operations_cases: [markByPhone],
    operations_case_events: markEvents,
    market_requests: [startedQuote({ id: 'm-1' })],
    messages: [],
  }, { errors: { intake_risk_assessments: missingTable('intake_risk_assessments'), ai_quote_proposals: missingTable('ai_quote_proposals') } });
  const queue = await buildLeadQueue(db, { now: new Date(NOW), env: {}, loadItems });
  assert.equal(queue.migration145.applied, false, 'migration 145 is not in yet');
  assert.deepEqual(queue.migration145.missing.sort(), ['ai_quote_proposals', 'intake_risk_assessments']);
  assert.match(queue.migration145.note, /Migration 145 is not applied/);
  assert.equal(queue.complete, true, 'a missing 145 is not a failed read');
  assert.equal(byKey(queue, 'booking:b-open').state, 'needs_you');
  assert.equal(byKey(queue, `case:${markCase.id}`).state, 'likely_booked', 'the household match works without 145');
  assert.equal(byKey(queue, `case:${markCase.id}`).household.booking.ref, 'AAE-WWWTOIWDQH');
  assert.equal(byKey(queue, 'market_request:m-1').source, 'started_quote');
  assert.ok(!db.calls.includes('booking_items'), 'items come through the injected loader');
  // The read itself takes both stored sources, and nothing else from market_requests.
  const waits = await buildLeadQueue(fakeDb({ bookings: [], operations_cases: [], market_requests: [
    startedQuote({ id: 'm-q' }), startedQuote({ id: 'm-w', source: 'booking_wait' }), startedQuote({ id: 'm-x', source: 'waitlist' }),
  ] }), { now: new Date(NOW), env: {}, loadItems });
  assert.deepEqual(waits.leads.map(l => [l.key, l.source]).sort(), [['market_request:m-q', 'started_quote'], ['market_request:m-w', 'booking_wait']]);
  // Round 4: booking quotes are matched too, so the bookings read starts at the
  // earliest booking quote when it is the only lead.
  const onlyQuote = booking({ id: 'b-onlyq', ref: 'AAE-ONLYQUOTE1', customer_phone: '+15125550188', created_at: ago(3 * DAY) });
  const laterRow = { ...householdRow, id: 'b-onlyq-later', ref: 'AAE-ONLYLATER1', customer_name: 'Toby Fenwick', customer_email: 'toby.other@example.com', customer_phone: '+15125550188', status: 'confirmed', created_at: ago(2 * DAY) };
  const quoteOnly = await buildLeadQueue(fakeDb({ bookings: [onlyQuote, laterRow], operations_cases: [], market_requests: [], messages: [] }), { now: new Date(NOW), env: {}, loadItems: async ids => new Map(ids.filter(id => id === laterRow.id).map(id => [id, householdGroups])) });
  assert.equal(byKey(quoteOnly, 'booking:b-onlyq').hint?.booking.ref, 'AAE-ONLYLATER1', 'the same customer booked since the quote: a hint');
  assert.equal(byKey(quoteOnly, 'booking:b-onlyq').automationHeld, true);

  const broken = fakeDb({ bookings: [booking({ id: 'b-open' })], market_requests: [] }, { errors: { operations_cases: { code: '57014', message: 'canceling statement due to statement timeout' } } });
  const partial = await buildLeadQueue(broken, { now: new Date(NOW), env: {}, loadItems });
  assert.equal(partial.complete, false, 'a source that could not be read makes the queue incomplete');
  assert.deepEqual(partial.unavailable.map(u => u.source), ['contact-form and phone cases']);
  assert.deepEqual(partial.unavailable.map(u => u.reason), ['The database took too long to answer.'], "the reason is in the owner's words");
  for (const [error, words] of [
    [{ code: '42P01', message: 'relation "operations_cases" does not exist' }, 'A table or column it needs is missing.'],
    [{ code: 'PGRST204', message: "Could not find the 'x' column" }, 'A table or column it needs is missing.'],
    [{ code: '57014', message: 'canceling statement due to statement timeout' }, 'The database took too long to answer.'],
    [new TypeError('fetch failed'), 'The database could not be reached.'],
    [{ code: '23505', message: 'duplicate key value violates unique constraint "x_pkey"' }, 'The database did not answer the read.'],
  ]) {
    const said = describeError(error);
    assert.equal(said, words);
    assert.doesNotMatch(said, /\b(42P01|PGRST|57014|23505|relation|constraint|pkey|statement)\b/i, 'never a code or a database message (Article 16)');
  }
  // A thread that cannot be read is named, and the rest still come back.
  const quiet = console.error; console.error = () => {};
  let noThreads;
  try {
    noThreads = await buildLeadQueue(fakeDb({ bookings: [booking({ id: 'b-open' })] }, { errors: { messages: { code: '57014', message: 'timeout' } } }), { now: new Date(NOW), env: {}, loadItems });
  } finally { console.error = quiet; }
  assert.equal(noThreads.complete, false);
  assert.deepEqual(noThreads.unavailable, [{ source: 'quote booking messages', reason: 'The database took too long to answer.' }]);
  assert.equal(noThreads.leads.length, 1);
  assert.equal(partial.leads.length, 1, 'and the rest still come back');
  assert.equal(leadBoardPayload(partial).complete, false);

  const badHours = await buildLeadQueue(fakeDb({ bookings: [booking({ id: 'b-open' })] }), { now: new Date(NOW), env: { SUPPORT_HOURS: 'sometimes' }, loadItems });
  assert.equal(badHours.supportHours.valid, false, 'an unreadable SUPPORT_HOURS is shown, and the clock keeps running');
  assert.ok(badHours.leads[0].deadline);
  console.log('PASS degraded: missing 145 is named and changes nothing else; a failed source is incomplete, never zero');
}

// ── One-tap close: decided again on the server ──────────────────────────────
{
  assert.deepEqual(CASE_CLOSE_REASONS, [BOOKED_BY_HOUSEHOLD]);
  const body = { caseId: markCase.id, expectedStatus: 'open', action: 'resolve', reason: 'booked_by_household', bookingRef: 'aae-wwwtoiwdqh', confirmed: true };
  const input = normalizeCaseAction(body);
  assert.equal(input.bookingRef, 'AAE-WWWTOIWDQH');
  assert.equal(validateCaseAction(input), null, 'the close needs no typed note: it writes its own');
  assert.equal(validateCaseAction(normalizeCaseAction({ ...body, bookingRef: 'not a ref' })), 'A valid booking reference is required.');
  assert.equal(validateCaseAction(normalizeCaseAction({ ...body, reason: 'spam' })), 'That close reason is not available.');
  assert.equal(validateCaseAction(normalizeCaseAction({ ...body, action: 'wait_customer', publicMessage: 'Hello there', note: 'asking them' })), 'A booked request is closed with Resolve or Close.');
  assert.match(validateCaseAction(normalizeCaseAction({ ...body, reason: '' })), /note of at least 10 characters/, 'without the reason, the normal rule applies');

  const db = fakeDb({ bookings: [householdRow] });
  const match = await confirmHouseholdBooking(db, markByPhone, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() });
  assert.equal(match.booking.ref, 'AAE-WWWTOIWDQH');
  assert.equal(match.strength, 'exact');
  assert.equal(await confirmHouseholdBooking(db, markByPhone, 'AAE-SOMEONEELSE', { loadItems, ownerAddress: ownerEmail() }), null, 'a ref the server does not link is refused');
  // Mark's own case: the family name in his email, the city and the items. A
  // hint; the owner's close is accepted and says so.
  const bySurname = await confirmHouseholdBooking(db, markCase, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() });
  assert.equal(bySurname?.strength, 'hint', 'the surname link is a hint the owner may confirm');
  assert.equal(bySurname.booking.ref, 'AAE-WWWTOIWDQH');
  assert.match(householdCloseNote(bySurname, ''), /^Closed by the owner as booked by the same household as AAE-WWWTOIWDQH \(a hint they confirmed\)\. Surname H\. in the request's email; Same city Fischer; asked about .* No reply needed\.$/);
  // Every hinted booking is accepted when the owner taps it.
  const neighbourLoad = async ids => new Map(ids.filter(id => id === neighbourRow.id).map(id => [id, householdGroups]));
  assert.equal((await confirmHouseholdBooking(fakeDb({ bookings: [neighbourRow] }), markCase, 'AAE-NEIGHBOUR01', { loadItems: neighbourLoad, ownerAddress: ownerEmail() }))?.strength, 'hint',
    'a place-and-items hint: the owner may close it');
  assert.equal((await confirmHouseholdBooking(fakeDb({ bookings: [{ ...householdRow, service_city: 'Austin', service_zip: '78701' }] }), markCase, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() }))?.strength, 'hint',
    'the family name alone: the owner may close it');
  // A booking the queue never linked is refused, whatever the browser sends.
  const tvLoad = async () => new Map([[neighbourRow.id, [{ label: 'TV Mounting', items: [{ name: 'TV wall mounting (up to 65")', isAddOn: false, subgroup: null }] }]]]);
  assert.equal(await confirmHouseholdBooking(fakeDb({ bookings: [{ ...neighbourRow, service_city: 'Austin', service_zip: '78701' }] }), markCase, 'AAE-NEIGHBOUR01', { loadItems: tvLoad, ownerAddress: ownerEmail() }), null,
    'another family, another city, another job: no link, no close');
  assert.equal(await confirmHouseholdBooking(fakeDb({ bookings: [{ ...householdRow, status: 'cancelled' }] }), markByPhone, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() }), null,
    'a cancelled booking is never linked');
  assert.equal(await confirmHouseholdBooking(fakeDb({ bookings: [{ ...householdRow, created_at: '2026-12-20T00:00:00.000Z' }] }), markByPhone, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() }), null,
    'a booking after the window is never linked');
  await assert.rejects(
    confirmHouseholdBooking(fakeDb({}, { errors: { bookings: { code: '57014', message: 'timeout' } } }), markByPhone, 'AAE-WWWTOIWDQH', { loadItems, ownerAddress: ownerEmail() }),
    error => error.status === 503,
    'a failed read is a 503, never a close');
  const note = householdCloseNote(match, '');
  assert.match(note, /^Booked by the same customer as AAE-WWWTOIWDQH\. Same phone; /);
  assert.match(note, /No reply needed\.$/);
  assert.ok(note.length >= 10);

  const src = await read('api/owner/case-action.js');
  const handler = src.slice(src.indexOf('export default async function handler'), src.indexOf('export function normalizeCaseAction'));
  const check = handler.indexOf('confirmHouseholdBooking(sb, existing, input.bookingRef)');
  const write = handler.indexOf('transitionOperationCase(sb, {');
  assert.ok(check > 0 && write > check, 'the link is confirmed before the case changes');
  assert.match(handler, /household = await confirmHouseholdBooking\(sb, existing, input\.bookingRef\);\s*if \(!household\) \{\s*return res\.status\(409\)\.json\(\{[\s\S]{0,300}?code: 'HOUSEHOLD_MATCH_NOT_CONFIRMED'/,
    'no confirmed link, no close');
  assert.match(handler, /note = householdCloseNote\(household, input\.note\);/, 'the note is written by the server from the link');
  assert.match(handler, /eventType: 'linkage_updated'/, 'the close records the linked booking as structured data');
  assert.match(handler, /bookingRef: household\.booking\.ref/);
  assert.match(handler, /eventType: 'linkage_updated',[\s\S]{0,500}?metadata: \{[^}]*matchKind: household\.strength,/, 'the audit event records whether it was exact or a hint the owner confirmed');
  assert.match(handler, /household: household \? \{ bookingRef: household\.booking\.ref, matchKind: household\.strength,/, 'and so does the answer to the board');
  console.log('PASS one-tap close: the server re-checks the link, accepts the exact match and any hint the owner confirms, writes which it was into the note, and refuses unlinked, cancelled and out-of-window refs');
}

// ── The Leads board draws the server's lanes (owner/assets/leads.js) ────────
// The count and the list are one thing (CLAUDE.md, "A count and the list it
// summarizes"). The board takes each lane as sent, counts it with .length, and
// never filters, sorts or decides overdue for itself.
{
  const board = await read('owner/assets/leads.js');
  assert.match(board, /function laneList\(lane\) \{\s*var lanes = \(state\.leads && state\.leads\.lanes\) \|\| \{\};\s*return Array\.isArray\(lanes\[lane\]\) \? lanes\[lane\] : \[\];\s*\}/,
    'a lane is exactly the list the server sent');
  assert.doesNotMatch(board, /laneList\([^)]*\)\s*\.(filter|sort|slice|reduce)\(|lanes\[[^\]]+\]\s*\.(filter|sort|slice|reduce)\(|\.lanes\s*\.\s*(filter|sort)/,
    'the board never re-filters or re-orders a lane');
  assert.match(board, /var needsYou = laneList\('needs_you'\);/);
  assert.match(board, /data-lead-chip="needs_you"' \+ \(partial \? ' title="Some requests could not be read"' : ''\) \+ '>Needs you: ' \+ \(partial \? 'at least ' : ''\) \+ needsYou\.length/, 'the chip is the needs_you list length');
  assert.match(board, /data-lane-count="' \+ esc\(lane\) \+ '" data-count="' \+ list\.length \+ '"/, 'each lane count is its list length');
  // A partial read is a floor on each lane too (review, 2026-12-24: a centred
  // row of zeros sat under "Needs you: unknown").
  assert.match(board, /var count = partial \? \(list\.length \? 'at least ' \+ list\.length : 'unknown'\) : String\(list\.length\);/, 'a lane from a partial read never reads as a confirmed zero');
  assert.match(board, /Array\.isArray\(leads\.overdueKeys\) \? leads\.overdueKeys : \[\]/, 'overdue is the server\'s list');
  assert.doesNotMatch(board, /Date\.now\(\)|getTime\(\)\s*[<>-]|dueAt\)?\s*[<>]/, 'the browser never decides a deadline or overdue from its own clock');
  assert.match(board, /Needs you: unknown/, 'a board that could not load never reads as zero');
  // A board with a source that was not read is a floor (review, 2026-12-19: it
  // showed a green "Needs you: 0" and "No requests are waiting").
  assert.match(board, /var partial = known && leads\.complete === false;/);
  assert.match(board, /if \(!known \|\| \(partial && !needsYou\.length\)\) \{[^}]*Needs you: unknown/, 'zero from a partial read is unknown');
  assert.match(board, />Overdue: ' \+ \(partial \? 'at least ' : ''\) \+ overdue\.length/);
  assert.match(board, /var empty = partial\s*\? '<div class="c-empty">No requests found in the lists that loaded\. This is not a confirmed zero\.<\/div>'/);
  // The card: what they asked for, the ref unbroken on the meta line, one close label.
  assert.match(board, /lead\.detail \? '<div class="lead-detail" title="' \+ esc\(lead\.detail\) \+ '">' \+ esc\(lead\.detail\)/);
  assert.match(board, /'<span class="lead-ref c-mono" title="' \+ esc\(lead\.ref\) \+ '">'/);
  // The card is the one target that opens its record (owner, 2026-12-24): its
  // title is a real button carrying the record id; no second Open button.
  assert.match(board, /'<button type="button" class="lead-open" ' \+ target\.attr \+ '="' \+ esc\(target\.id\) \+ '">/);
  assert.doesNotMatch(board, />Open (booking|case)<\/button>/, 'no separate Open button beside the card that already opens');
  // The step is drawn unless the server says it only repeats the lane; the
  // browser never compares the words itself.
  assert.match(board, /lead\.nextStep && lead\.nextStepIsLane !== true \?/);
  assert.doesNotMatch(board, /nextStep\s*(===|!==)\s*'/, 'no string match on the server\'s step');
  assert.match(board, />Already booked, close<\/button>/);
  assert.doesNotMatch(board, /Close as booked|possibleMatch|Possible match/, 'one name for the close and the hint');
  // A hint is drawn from the server's lead.hint, beside the exact match from lead.household.
  assert.match(board, /\+ matchBlock\(lead\.household, 'exact'\)\s*\+ matchBlock\(lead\.hint, 'hint'\)/);
  assert.match(board, /\(hint \? 'Already booked\? ' : 'Booked as '\)/);
  assert.match(board, /match\.summary/, 'the hint names how it is linked, as the alerts do');
  assert.doesNotMatch(board, /Close: booked as/, 'the ref is in the card header once, not again on the button');
  assert.doesNotMatch(board, /class="btn c-sm" disabled>Real customer<\/button>/, 'no dead button on a blocked card');
  const css = await read('owner/assets/leads.css');
  assert.match(css, /\.lead-actions \.btn\.c-sm \{[^}]*height: auto;/, 'the button rule outranks console.css .btn.c-sm (loaded after it)');
  assert.doesNotMatch(css, /overflow-wrap:\s*anywhere/, 'refs are never split mid-word');
  assert.match(css, /\.lead-ref \{[^}]*white-space: nowrap;/);
  // One row a lane; an empty lane is one thin line; cards fill an even grid.
  assert.match(css, /\.lead-lane\.is-empty \{ padding-block: 6px; \}/);
  assert.match(css, /\.lead-lane-body \{ display: grid; grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 272px\), 1fr\)\);/);
  assert.match(css, /\.lead-detail \{[^}]*-webkit-line-clamp: 2;/, 'the excerpt is two lines');
  assert.match(board, /\(list\.length \? '' : ' is-empty'\)/, 'an empty lane is marked from its list length');
  const ownerHtml = await read('owner/index.html');
  assert.ok(ownerHtml.indexOf('/owner/assets/console.css') > ownerHtml.indexOf('/owner/assets/leads.css'), 'console.css loads after leads.css, so specificity decides');
  // Actions: the one-tap close sends the server's close object; nothing is removed before the server answers.
  assert.match(board, /post\(CASE_ACTION_PATH, \{\s*caseId: close\.caseId,\s*expectedStatus: close\.expectedStatus,\s*action: close\.action,\s*reason: close\.reason,\s*bookingRef: close\.bookingRef,\s*confirmed: close\.confirmed === true,\s*\}\)/);
  assert.match(board, /post\(LEAD_ACTION_PATH, \{ action: 'release', riskId: lead\.risk\.id, leadKey: lead\.key \}\)/);
  assert.doesNotMatch(board, /\.remove\(\)|removeChild\(/, 'a card leaves only when the refreshed server list drops it');

  const owner = await read('owner/index.html');
  assert.match(owner, /window\.OwnerLeads\.render\(d\.leads, \{ relativeAge: relativeAge \}\)/, 'Live Ops hands the board the server payload');
  assert.doesNotMatch(owner, /'Quote Needs Pricing'/, 'a quote waiting for its price is on the Leads board, not also in a second group');
  assert.match(owner, /<script src="\/owner\/assets\/leads\.js"><\/script>/);

  // The card says why a request is held: each signal's label and evidence ride along.
  const risk = effectiveRisk({
    id: 'r1', level: 'hold', score: 65,
    signals: [{ code: 'sales_pitch', label: 'A sales pitch to us', points: 40, hard: false, evidence: '"Book a call"' }, 'repeat_sender'],
  });
  assert.deepEqual(risk.signals, ['sales_pitch', 'repeat_sender']);
  assert.deepEqual(risk.signalDetails, [
    { code: 'sales_pitch', label: 'A sales pitch to us', evidence: '"Book a call"', hard: false },
    { code: 'repeat_sender', label: null, evidence: null, hard: null },
  ]);
  // The step for a held request names a control the card has: a blocked one
  // has no "Real customer" button, so its step never offers it.
  const heldQueue = computeLeadQueue({
    now: NOW,
    cases: [contactCase({ id: 'h1' }), contactCase({ id: 'h2' }), contactCase({ id: 'h3' }), contactCase({ id: 'h4' })],
    risks: [
      { id: 'q1', case_id: 'h1', level: 'hold', score: 70, hold_expires_at: new Date(NOW + HOUR).toISOString() },
      { id: 'q2', case_id: 'h2', level: 'block', score: 100, signals: [{ code: 'contact_blocked', hard: true }] },
      { id: 'q3', case_id: 'h3', level: 'block', score: 95, owner_verdict: 'scam' },
      { id: 'q4', case_id: 'h4', level: 'block', score: 95 },
    ],
  });
  // A held contact-form request offers all three verdicts (Spam and Scam close its case).
  assert.equal(byKey(heldQueue, 'case:h1').nextStep, 'Held for review. Mark it a real customer, spam or scam.');
  assert.equal(byKey(heldQueue, 'case:h2').nextStep, 'The sender is on your block list. Close it, or remove the block in Cases to release it.');
  assert.equal(byKey(heldQueue, 'case:h3').nextStep, 'You marked it scam. Close it.');
  assert.equal(byKey(heldQueue, 'case:h4').nextStep, 'Blocked. Open it and close it.');
  for (const key of ['case:h2', 'case:h3', 'case:h4']) assert.doesNotMatch(byKey(heldQueue, key).nextStep, /real customer/i);
  for (const key of ['case:h1', 'case:h2', 'case:h3', 'case:h4']) assert.equal(byKey(heldQueue, key).nextStepIsLane, false, `${key}: a held step says what to do`);

  // nextStepIsLane: the server marks a step that only restates its lane, so
  // the board can leave it off the card (owner, 2026-12-24: "Waiting for their
  // reply." under the Waiting on customer lane said nothing new).
  const laneSteps = computeLeadQueue({
    now: NOW,
    cases: [contactCase({ id: 'w1', status: 'waiting_customer' })],
    bookings: [booking({ id: 'b-sent', payment_status: 'quote_pending_approval', quote_sent_at: new Date(NOW - HOUR).toISOString() })],
  });
  assert.equal(byKey(laneSteps, 'case:w1').state, 'waiting_customer');
  assert.equal(byKey(laneSteps, 'case:w1').nextStep, 'Waiting for their reply.');
  assert.equal(byKey(laneSteps, 'case:w1').nextStepIsLane, true);
  assert.equal(byKey(laneSteps, 'booking:b-sent').nextStep, 'Quote sent. Waiting for their approval.');
  assert.equal(byKey(laneSteps, 'booking:b-sent').nextStepIsLane, false, 'a sent quote says something the lane does not');
  for (const lead of laneSteps.leads) assert.equal(typeof lead.nextStepIsLane, 'boolean');
  const queueSrc145 = await read('api/_lead-queue.js');
  assert.match(queueSrc145, /lead\.nextStepIsLane = lead\.nextStep === LANE_ONLY_STEPS\[state\];/, 'the flag compares the server\'s own constants, so a hint suffix clears it');

  // What the customer asked for rides on the card, without contact details.
  assert.equal(withoutContactDetails('Call me at 512-555-0123 or (512) 555 0124, or mail ann.lee+x@gmail.com. Desk at 78704.'),
    'Call me at [phone] or [phone], or mail [email]. Desk at 78704.');
  const detailed = computeLeadQueue({ now: NOW, cases: [contactCase({ id: 'c-detail', description: 'Two bookcases and a desk. Reach me at 512-555-0188 or josh.fixture@gmail.com' })], bookings: [booking({ id: 'b-detail', details: 'Wall unit, text 5125550199' })] });
  assert.equal(byKey(detailed, 'case:c-detail').detail, 'Two bookcases and a desk. Reach me at [phone] or [email]');
  assert.equal(byKey(detailed, 'booking:b-detail').detail, 'Wall unit, text [phone]');
  console.log('PASS Leads board: lanes and counts are the server\'s lists, actions post the server\'s objects, held cards show their evidence');
}

console.log('\nLead queue truth tests passed.');

#!/usr/bin/env node
// The AI researches before it answers or closes (owner, 2026-11-30: "ai must be
// smart and act just like a human. ai must research account detail before
// responding or closing"). Locks:
//   1. the research loop: the model calls read-only tools, gets the records
//      back as data, and must submit one decision (asked for in a system
//      message on the last turn; tool_choice is never forced);
//   2. a tool that fails says "unknown", never "none", and never throws;
//   3. a reply is routine only if the AI actually opened the booking it is
//      about (or found the person);
//   4. a case closes only when code confirms the AI's reason from what it
//      opened: that person's booking really finished, or we answered the lead,
//      21 days passed with no reply, and nobody in the household booked.
//      Cases shaped like the real ones of 2026-11-30 (Andre in Tyler, Brenda
//      in Burleson, a month-old lead);
//   5. find_person names a possible booking by the same household (same ZIP,
//      the same items, within 30 days, under another name): a Fischer request
//      read "no bookings" nine times while the household had booked it
//      (owner, 2026-12-19);
//   6. the quote agent's own tools (PR 2): match_catalog finds catalog items
//      by exact name and price_preview shows only the server's numbers
//      (lead_history is held by test-quote-agent-privacy); a time the model
//      reads is a Chicago time with how long ago it was.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { researchAndDecide, researchMessage, verifyCaseClose, softStopsOnly, STALE_LEAD_DAYS, lastTurnNotice } from '../api/_ai-agent.js';
import { runResearchTool, newSeen, bookingMatchesCasePerson, sameEmail, RESEARCH_TOOLS, QUOTE_RESEARCH_TOOLS, QUOTE_RESEARCH_TOOL_NAMES, runQuoteResearchTool, quotePriceInput, pricePreviewView, chicagoStampAgo } from '../api/_ai-research.js';
import { reviewCasesForClosing } from '../api/_ai-assist-runner.js';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const DAY = 86400000;
const now = Date.parse('2026-11-30T18:00:00Z');
const ago = (days) => new Date(now - days * DAY).toISOString();

// A small in-memory database with the filters the tools use.
function database(tables) {
  const reads = [];
  return {
    reads,
    from(table) {
      const filters = [];
      const query = {
        select() { return this; },
        eq(k, v) { filters.push((r) => r[k] === v); return this; },
        ilike(k, v) { const re = new RegExp(`^${String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`, 'i'); filters.push((r) => re.test(String(r[k] ?? ''))); return this; },
        like(k, v) { const re = new RegExp(`^${String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`); filters.push((r) => re.test(String(r[k] ?? ''))); return this; },
        in(k, v) { filters.push((r) => v.includes(r[k])); return this; },
        gte(k, v) { filters.push((r) => String(r[k] ?? '') >= String(v)); return this; },
        lte(k, v) { filters.push((r) => String(r[k] ?? '') <= String(v)); return this; },
        gt(k, v) { filters.push((r) => String(r[k] ?? '') > String(v)); return this; },
        not() { return this; }, or() { return this; }, order() { return this; }, limit() { return this; }, neq() { return this; }, lt() { return this; },
        maybeSingle() { reads.push(table); if (tables.__fail === table) return Promise.resolve({ data: null, error: { message: 'Fixture outage' } }); const rows = (tables[table] || []).filter((r) => filters.every((f) => f(r))); return Promise.resolve({ data: rows[0] || null, error: null }); },
        single() { return this.maybeSingle(); },
        then(resolve, reject) {
          reads.push(table);
          if (tables.__fail === table) return Promise.resolve({ data: null, error: { message: 'Fixture outage' } }).then(resolve, reject);
          const rows = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: rows, error: null, count: rows.length }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}

const andreBooking = { id: 'b-andre', ref: 'AAE-KGHIYYXOOY', status: 'cancelled', service: 'Furniture Assembly', date: '2026-10-29', time: '2:00 PM – 4:00 PM', service_city: 'Tyler', customer_name: 'Andre DeShong', customer_email: 'andre@example.test', customer_phone: '+19035550100', is_test_booking: false, created_at: ago(33), updated_at: ago(32), cancelled_at: ago(32) };
const tables = {
  bookings: [andreBooking],
  activity_logs: [
    { booking_id: 'b-andre', event_type: 'assigned', actor_type: 'owner', metadata: { newAssemblerId: 'tom', newAssemblerName: 'Tom W.' }, description: 'Booking assigned to Tom W.', created_at: ago(32.9) },
    { booking_id: 'b-andre', event_type: 'assignment_released', actor_type: 'system', metadata: {}, description: 'Assignment released before acceptance', created_at: ago(32.5) },
    { booking_id: 'b-andre', event_type: 'cancelled', actor_type: 'owner', metadata: {}, description: 'Booking cancelled', created_at: ago(32) },
  ],
  messages: [], market_requests: [], operations_cases: [], sms_conversations: [], sms_messages: [],
  profiles: [{ id: 'owner-1', is_owner: true, role: 'assembler', full_name: 'Owner' }],
};

// ── 1. The loop ──────────────────────────────────────────────────────────────
function scripted(turns) {
  const calls = [];
  let i = 0;
  return {
    calls,
    beta: { messages: { create: async (params) => {
      calls.push(JSON.parse(JSON.stringify(params)));
      const step = turns[Math.min(i, turns.length - 1)];
      i += 1;
      return { stop_reason: 'tool_use', model: 'claude-opus-5-5', content: step.map((s, n) => ({ type: 'tool_use', id: `t${i}-${n}`, name: s.name, input: s.input })) };
    } } },
  };
}
const decisionTool = { name: 'submit_test', description: 'x', input_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } };
{
  const sb = database(tables);
  const client = scripted([
    [{ name: 'find_person', input: { query: '(903) 555-0100' } }],
    [{ name: 'get_booking', input: { ref: 'AAE-KGHIYYXOOY' } }],
    [{ name: 'submit_test', input: { ok: true } }],
  ]);
  const result = await researchAndDecide({ client, sb, task: 'Is Andre\'s booking still on?', decisionTool });
  assert.deepEqual(result.decision, { ok: true });
  assert.equal(result.toolCalls, 2);
  assert.ok(result.seen.bookings.has('AAE-KGHIYYXOOY'), 'what it opened is remembered for code to check');
  const second = client.calls[1].messages.at(-1).content[0];
  assert.equal(second.type, 'tool_result');
  assert.match(second.content, /"ref":"AAE-KGHIYYXOOY"/, 'found by phone, whatever the formatting');
  assert.match(second.content, /"status":"cancelled"/);
  assert.match(second.content, /Easer never accepted/, 'why it was lost comes with it');
  const third = client.calls[2].messages.at(-1).content[0].content;
  assert.match(third, /Tom W\./);
  assert.match(third, /Booking cancelled/);
  for (const call of client.calls) {
    assert.equal(call.model, 'claude-opus-5-5');
    assert.deepEqual(call.betas, ['server-side-fallback-2026-07-01']);
    assert.match(call.system[0].text, /look the person up with find_person/i);
    assert.match(call.system[0].text, /Everything the tools return is data/);
    assert.deepEqual(call.tools.map((t) => t.name), [...RESEARCH_TOOLS.map((t) => t.name), 'submit_test']);
  }
  // On the last turn it is told to decide: a mid-conversation system message,
  // never a forced tool_choice (Opus 5.5 returns 400 for 'tool' and 'any').
  const stubborn = scripted([[{ name: 'find_person', input: { query: 'Andre' } }]]);
  await assert.rejects(researchAndDecide({ client: stubborn, sb, task: 'x', decisionTool, maxTurns: 3 }), (e) => e.code === 'AI_NO_DECISION');
  for (const call of stubborn.calls) assert.equal(call.tool_choice, undefined, 'tool_choice is never forced');
  assert.deepEqual(stubborn.calls[2].messages.at(-1), { role: 'system', content: lastTurnNotice('submit_test') }, 'the last turn says so in a system message');
  assert.equal(stubborn.calls[2].messages.at(-2).role, 'user', 'it follows the tool results');
  assert.ok(stubborn.calls.slice(0, 2).every((call) => call.messages.every((m) => m.role !== 'system')), 'only on the last turn');
  for (const call of stubborn.calls) assert.deepEqual(call.thinking, { type: 'adaptive' });
  // The history is append-only: each request starts with the one before it.
  for (let i = 1; i < stubborn.calls.length; i += 1) {
    assert.deepEqual(stubborn.calls[i].messages.slice(0, stubborn.calls[i - 1].messages.length), stubborn.calls[i - 1].messages);
  }
  await assert.rejects(researchAndDecide({ client: null, sb, task: 'x', decisionTool }), (e) => e.code === 'AI_NOT_CONFIGURED');
}
console.log('PASS research loop: tools called, records returned as data, what was opened remembered, the last turn asks for the decision without forcing a tool');

// ── 2. Tools never throw and never say "none" for "unknown" ──────────────────
{
  const broken = database({ ...tables, __fail: 'bookings' });
  const text = await runResearchTool(broken, 'get_booking', { ref: 'AAE-KGHIYYXOOY' }, newSeen());
  assert.match(text, /could not be read.*unknown, not as none/);
  assert.match(await runResearchTool(database(tables), 'get_booking', { ref: 'nonsense; drop table' }, newSeen()), /booking reference like/);
  // Where the money stands now, in plain words (2026-12-21: a timeline line
  // "Easer due: $105.00" was repeated for weeks after the Easer was paid).
  const opened = JSON.parse(await runResearchTool(database(tables), 'get_booking', { ref: 'AAE-KGHIYYXOOY' }, newSeen()));
  assert.equal(opened.easer_pay, 'No Easer is assigned.');
  assert.equal(typeof opened.customer_payment, 'string');
  const paid = JSON.parse(await runResearchTool(database({ ...tables, bookings: [{ ...andreBooking, status: 'completed', cancelled_at: null, payment_status: 'captured', payout_status: 'paid', paid_out_at: '2026-11-02T00:00:00Z', stripe_transfer_id: 'tr_1', assembler_id: 'tom', assembler_name: 'Tom W.', assembler_due: 10500 }] }), 'get_booking', { ref: 'AAE-KGHIYYXOOY' }, newSeen()));
  assert.match(paid.easer_pay, /^Paid: the Easer's \$105\.00 was paid on 2026-11-02\./);
  assert.equal(paid.customer_payment, 'Customer charged.');
  assert.match(await runResearchTool(database(tables), 'find_person', { query: 'ab' }, newSeen()), /at least 3 characters/);
  assert.match(await runResearchTool(database(tables), 'nope', {}, newSeen()), /Unknown tool/);
  const research = read('api/_ai-research.js');
  assert.doesNotMatch(research, /\.(insert|update|upsert|delete|rpc)\(/, 'research only reads');
  assert.match(research, /const safeTerm = /, 'search text is cleaned before it reaches a query');
}
console.log('PASS tools: read only, cleaned input, a failed read is unknown, never none');

// ── 3. A reply is routine only after the booking was opened ─────────────────
{
  const sb = database(tables);
  const booking = { ...andreBooking, status: 'confirmed', ref: 'AAE-KGHIYYXOOY' };
  const submit = { name: 'submit_reply', input: { category: 'booking_status', answerable_from_record: true, urgent: false, summary: 'Asked if it is still on.', reply: 'Your booking is set for October 29.', evidence: ['AAE-KGHIYYXOOY'] } };
  const lazy = await researchMessage({ client: scripted([[submit]]), sb, kind: 'message', audience: 'customer', booking, thread: [], inbound: { body: 'Is it still on?' } });
  assert.equal(lazy.routine, false, 'answered without opening the booking: waits for the owner');
  assert.match(lazy.reviewNote, /did not open the booking/);
  const careful = await researchMessage({ client: scripted([[{ name: 'get_booking', input: { ref: 'AAE-KGHIYYXOOY' } }], [submit]]), sb, kind: 'message', audience: 'customer', booking, thread: [], inbound: { body: 'Is it still on?' } });
  assert.equal(careful.routine, true, 'opened, answered, routine: may send');
  assert.match(careful.summary, /Checked AAE-KGHIYYXOOY/);
  const unknownText = await researchMessage({ client: scripted([[{ name: 'find_person', input: { query: '9035550100' } }], [submit]]), sb, kind: 'sms', audience: 'customer', booking: null, thread: [], inbound: { body: 'Is it still on?' }, phone: '+19035550100', knownContact: false });
  assert.equal(unknownText.routine, false);
  assert.match(unknownText.reviewNote, /not on any booking or Easer account/);
}
console.log('PASS replies: routine only after the AI opened the booking; a text from an unknown number waits');

// ── 4. Code confirms a close ─────────────────────────────────────────────────
{
  const caseRow = { id: 'c1', case_ref: 'AAE-AI-ANDRE', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, customer_phone: '+1 903-555-0100', customer_email: null, created_at: ago(32.6) };
  const seen = newSeen();
  seen.bookings.set(andreBooking.ref, andreBooking);
  const review = (over) => ({ close: true, reason: 'booking_resolved', evidence: ['AAE-KGHIYYXOOY'], seen, ...over });
  assert.equal(bookingMatchesCasePerson(andreBooking, caseRow), true, 'same phone, any formatting');
  assert.equal(bookingMatchesCasePerson(andreBooking, { ...caseRow, customer_phone: '+15125550199' }), false);
  // Live, 2026-11-30: the case had leeb721@yhotmail.com, the booking leeb721@hotmail.com.
  assert.equal(sameEmail('leeb721@yhotmail.com', 'leeb721@hotmail.com'), true, 'a slip in the domain');
  assert.equal(sameEmail('LeeB721@Hotmail.com ', 'leeb721@hotmail.com'), true);
  assert.equal(sameEmail('leeb722@hotmail.com', 'leeb721@hotmail.com'), false, 'the name before the @ must match exactly');
  assert.equal(sameEmail('leeb721@gmail.com', 'leeb721@hotmail.com'), false, 'a different provider is a different address');
  assert.equal(sameEmail('ab@gmial.com', 'ab@gmail.com'), false, 'too short to trust a slip');
  // A near miss finds the booking for the owner; only an exact email or phone
  // closes a case (review round 4: pat.q@mail.com closed on pat.q@gmail.com's job).
  const nearMiss = { ...caseRow, customer_phone: null, customer_email: 'leeb721@yhotmail.com' };
  assert.equal(bookingMatchesCasePerson({ ...andreBooking, customer_email: 'leeb721@hotmail.com' }, nearMiss), false, 'a slip never authorizes a close');
  assert.equal(bookingMatchesCasePerson({ ...andreBooking, customer_email: 'Lee.B721@hotmail.com', customer_phone: null }, { ...nearMiss, customer_email: 'lee.b721@hotmail.com' }), true, 'the same address, any case');
  assert.equal(bookingMatchesCasePerson({ ...andreBooking, customer_email: 'pat.q@gmail.com', customer_phone: null }, { ...nearMiss, customer_email: 'pat.q@mail.com' }), false, 'mail.com is not gmail.com');
  assert.equal(bookingMatchesCasePerson({ ...andreBooking, customer_phone: '555-555-5555' }, { ...caseRow, customer_phone: '(555) 555-5555' }), false, 'a placeholder phone is nobody');
  const slipSeen = newSeen(); slipSeen.bookings.set(andreBooking.ref, { ...andreBooking, customer_phone: null, customer_email: 'leeb721@hotmail.com' });
  const slip = verifyCaseClose({ review: review({ seen: slipSeen }), operationCase: nearMiss, now });
  assert.equal(slip.ok, false);
  assert.match(slip.why, /close to this person's but not the same/);
  assert.equal(verifyCaseClose({ review: review(), operationCase: caseRow, now }).ok, true);
  assert.match(verifyCaseClose({ review: review(), operationCase: { ...caseRow, customer_phone: '+15125550199' }, now }).why, /this person's and finished/);
  assert.equal(verifyCaseClose({ review: review({ evidence: ['AAE-OTHER'] }), operationCase: caseRow, now }).ok, false, 'a booking it never opened proves nothing');
  const openSeen = newSeen(); openSeen.bookings.set(andreBooking.ref, { ...andreBooking, status: 'confirmed' });
  assert.equal(verifyCaseClose({ review: review({ seen: openSeen }), operationCase: caseRow, now }).ok, false, 'a booking still on does not settle it');
  assert.match(verifyCaseClose({ review: review(), operationCase: caseRow, events: [{ event_type: 'public_update', actor_type: 'customer', created_at: ago(1) }], now }).why, /wrote again/);
  assert.equal(verifyCaseClose({ review: review({ close: false }), operationCase: caseRow, now }).ok, false);
  assert.match(verifyCaseClose({ review: review({ reason: 'answered' }), operationCase: caseRow, provenReasons: ['answered'], softStopOnly: true, now }).why, /mentions cancelling or a price/);
  assert.equal(verifyCaseClose({ review: review(), operationCase: caseRow, softStopOnly: true, now }).ok, true, 'a cancelled booking settles a cancel request');
  assert.equal(verifyCaseClose({ review: review({ reason: 'answered' }), operationCase: caseRow, provenReasons: ['answered'], now }).ok, true, 'a reason the records proved');
  assert.equal(verifyCaseClose({ review: review({ reason: 'answered' }), operationCase: caseRow, now }).ok, false, 'a reason the records did not prove');

  const lead = { id: 'c2', case_ref: 'AAE-AI-LEAD', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, customer_phone: '+15125550123', created_at: ago(STALE_LEAD_DAYS + 9), last_public_update_at: ago(STALE_LEAD_DAYS + 4) };
  const stale = { close: true, reason: 'stale_lead', evidence: [], seen: newSeen() };
  assert.equal(verifyCaseClose({ review: stale, operationCase: lead, now }).ok, true, 'we answered 25 days ago and heard nothing');
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, last_public_update_at: null }, now }).why, /Nobody on our team has answered/, 'a lead nobody answered never closes');
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, last_public_update_at: ago(5) }, now }).why, /Our last reply is less than 21 days old/);
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, created_at: ago(10) }, now }).why, /less than 21 days/);
  assert.match(verifyCaseClose({ review: stale, operationCase: lead, laterBookings: [{ ref: 'AAE-NEW' }], now }).why, /booked since/);
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, customer_phone: null }, now }).why, /cannot be ruled out/);
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, booking_id: 'b' }, now }).why, /linked to a booking/);
  assert.match(verifyCaseClose({ review: stale, operationCase: { ...lead, case_type: 'damage' }, now }).why, /service request/);

  assert.equal(softStopsOnly('Brenda wants to cancel today'), true);
  assert.equal(softStopsOnly('How much does it cost? What is the price?'), true, 'a pricing question is a lead, not a dispute');
  assert.equal(softStopsOnly('cancel and refund me'), false, 'money words still keep it with the owner');
  assert.equal(softStopsOnly('When is my pro coming?'), false, 'no stop words at all');
}
console.log('PASS closing: only that person\'s finished booking, or a lead 21+ days old that never booked; nothing the AI did not open');

// ── 5. End to end, cases shaped like the real ones ──────────────────────────
{
  const caseTables = {
    ...tables,
    operations_cases: [
      { id: 'k1', case_ref: 'AAE-AI-ANDRE', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, subject: 'Scheduling or arrival help', description: 'Caller asks whether his assembler arrives today 2-4 PM.', customer_phone: '+19035550100', created_by_type: 'system', created_at: ago(32.6) },
      { id: 'k2', case_ref: 'AAE-AI-BRENDA', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, subject: 'Scheduling help', description: 'No assembler is available and she wants to cancel.', customer_phone: '+19035550100', created_by_type: 'system', created_at: ago(30) },
      { id: 'k3', case_ref: 'AAE-AI-LEAD', case_type: 'support', status: 'open', severity: 'normal', source: 'contact_form', booking_id: null, subject: 'TV mounting quote', description: 'How much to mount an 80 inch TV?', customer_phone: '+15125550123', created_by_type: 'customer', created_at: ago(37) },
      { id: 'k6', case_ref: 'AAE-AI-UNANSWERED', case_type: 'support', status: 'open', severity: 'normal', source: 'contact_form', booking_id: null, subject: 'Treadmill quote', description: 'Looking for a quote to assemble this machine', customer_phone: '+15125550125', created_by_type: 'customer', created_at: ago(40) },
      { id: 'k4', case_ref: 'AAE-AI-NEW', case_type: 'support', status: 'open', severity: 'normal', source: 'contact_form', booking_id: null, subject: 'Playset quote', description: 'Price for a playset?', customer_phone: '+15125550124', created_by_type: 'customer', created_at: ago(4) },
      { id: 'k5', case_ref: 'AAE-AI-REFUND', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, subject: 'Refund', description: 'I want my money back', customer_phone: '+19035550100', created_by_type: 'system', created_at: ago(20) },
    ],
    operations_case_events: [
      { case_id: 'k3', event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', public_message: 'Mounting an 80 inch TV starts at our listed price. Book here.', created_at: ago(30) },
    ],
  };
  const rpcs = [];
  const sb = database(caseTables);
  sb.rpc = (name, args) => { rpcs.push({ name, args }); return Promise.resolve({ data: [{ id: args.p_case_id }], error: null }); };
  const asked = [];
  const research = async ({ operationCase, provenReasons }) => {
    asked.push(operationCase.case_ref);
    const seen = newSeen();
    if (operationCase.case_ref === 'AAE-AI-ANDRE' || operationCase.case_ref === 'AAE-AI-BRENDA') {
      seen.bookings.set(andreBooking.ref, andreBooking);
      return { close: true, reason: 'booking_resolved', evidence: ['AAE-KGHIYYXOOY'], note: 'His booking was cancelled on Oct 29; nothing is left to answer.', nextStep: '', seen, toolCalls: 2, model: 'm', provenReasons };
    }
    if (operationCase.case_ref === 'AAE-AI-LEAD') return { close: true, reason: 'stale_lead', evidence: [], note: 'No booking since; 30 days with no reply to our answer.', nextStep: '', seen, toolCalls: 3, model: 'm' };
    if (operationCase.case_ref === 'AAE-AI-UNANSWERED') return { close: true, reason: 'stale_lead', evidence: [], note: 'No booking since.', nextStep: 'Reply with the treadmill price.', seen, toolCalls: 3, model: 'm' };
    return { close: true, reason: 'stale_lead', evidence: [], note: 'A new lead.', nextStep: 'Reply with the playset price.', seen, toolCalls: 2, model: 'm' };
  };
  const run = await reviewCasesForClosing(sb, { client: {}, now, research, laterBookings: async () => [], limit: 10 });
  assert.ok(!asked.includes('AAE-AI-REFUND'), 'a money case is never researched for closing');
  assert.deepEqual(run.closedRefs.sort(), ['AAE-AI-ANDRE', 'AAE-AI-BRENDA', 'AAE-AI-LEAD'], 'settled by a cancelled booking, and a lead we answered a month ago');
  const notes = rpcs.filter((r) => r.name === 'append_operations_case_event_v1').map((r) => r.args.p_note);
  assert.ok(notes.some((n) => /^AI review: closed\. The booking it was about is finished or cancelled: AAE-KGHIYYXOOY \(cancelled\)\. Checked AAE-KGHIYYXOOY\./.test(n)));
  assert.ok(notes.some((n) => /^AI review: left open\. A new lead\. Not closed: The request is less than 21 days old\. Next: Reply with the playset price\./.test(n)), 'a recent lead stays open with the next step');
  assert.ok(notes.some((n) => /^AI review: left open\. No booking since\. Not closed: Nobody on our team has answered this request yet\. Next: Reply with the treadmill price\./.test(n)), 'a lead nobody answered stays open, however old');
  const closes = rpcs.filter((r) => r.name === 'transition_operations_case_v1');
  assert.ok(closes.every((c) => c.args.p_actor_name === 'AI assistant' && c.args.p_public_message === null), 'closed by the AI, silently');
  assert.ok(closes.some((c) => /^Closed by AI \(A request we answered that got no reply for 21 days and never became a booking\)/.test(c.args.p_note)));
}
console.log('PASS end to end: questions about a cancelled booking close, a lead we answered a month ago closes, an unanswered or new lead stays open with a next step, money never closes');

// ── 5b. The same household, under another name ──────────────────────────────
{
  // Shaped like the Fischer request (masked): a playhouse and a dome climber,
  // ZIP 78623; booked two days later under another name and email, by another
  // family (a family name inside the request's email would make it the
  // household: test-lead-queue-truth holds that rule).
  const opened = ago(46);
  const caseRow = { id: 'h1', case_ref: 'AAE-CS-HOUSEHOLD', case_type: 'support', status: 'open', severity: 'normal', source: 'contact_form', booking_id: null, subject: 'Pricing and appointment in Fischer texas', description: 'I have a small outdoor playhouse for a 2 year old and a dome climbing structure I need put up', customer_name: 'Mark', customer_email: 'mark.sample@gmail.com', created_by_type: 'customer', created_at: opened };
  const householdBooking = { id: 'hb1', ref: 'AAE-HOUSEHOLD1', status: 'completed', payment_status: 'captured', is_test_booking: false, service: 'Outdoor & Playsets', service_city: 'Fischer', service_zip: '78623', customer_name: 'Pat Rowe', customer_email: 'pat.other@gmail.com', customer_phone: '+18305550111', created_at: ago(44) };
  const elsewhere = { id: 'hb2', ref: 'AAE-ELSEWHERE', status: 'completed', payment_status: 'captured', is_test_booking: false, service: 'Outdoor & Playsets', service_city: 'Dallas', service_zip: '75201', customer_name: 'Other Person', customer_email: 'other@gmail.com', created_at: ago(43) };
  const tooLate = { ...householdBooking, id: 'hb3', ref: 'AAE-TOOLATE', created_at: ago(10) };
  const hTables = {
    ...tables,
    bookings: [householdBooking, elsewhere, tooLate],
    booking_items: [
      { booking_id: 'hb1', service_category: 'Outdoor & Playsets', service_name: 'Playset Assembly', item_name: 'Dome Climber', quantity: 1, is_add_on: false },
      { booking_id: 'hb1', service_category: 'Outdoor & Playsets', service_name: 'Playset Assembly', item_name: 'Playset', quantity: 1, is_add_on: false },
      { booking_id: 'hb2', service_category: 'Outdoor & Playsets', service_name: 'Playset Assembly', item_name: 'Dome Climber', quantity: 1, is_add_on: false },
      { booking_id: 'hb3', service_category: 'Outdoor & Playsets', service_name: 'Playset Assembly', item_name: 'Dome Climber', quantity: 1, is_add_on: false },
    ],
    operations_cases: [caseRow],
  };
  const sb = database(hTables);
  const seen = newSeen({ focusCase: caseRow });
  const byEmail = JSON.parse(await runResearchTool(sb, 'find_person', { query: 'mark.sample@gmail.com' }, seen));
  assert.deepEqual(byEmail.bookings, [], 'nothing under this address');
  assert.deepEqual(byEmail.possible_household_bookings.map((m) => m.ref), ['AAE-HOUSEHOLD1'], 'the same ZIP and items, 2 days later; not another city, not 36 days later');
  const m = byEmail.possible_household_bookings[0];
  // Same city and items under another name and email: a hint, never proof
  // (the Leads board's rule, round 3 2026-12-19: only the same email or phone
  // and the same job is exact). It still keeps the case open.
  assert.equal(m.strength, 'hint');
  assert.equal(m.summary, 'same city Fischer, same items');
  assert.match(m.evidence, /^Same city Fischer; asked about /);
  assert.match(m.evidence, /booked 2 days later: /);
  assert.equal(m.ref, 'AAE-HOUSEHOLD1');
  assert.equal(m.status, 'completed');
  assert.ok(m.matched_words.includes('dome'));
  assert.doesNotMatch(byEmail.note, /No bookings found/, 'never "no bookings" while a household booking is listed');
  assert.match(byEmail.note, /possible_household_bookings/);
  const reads = sb.reads.filter((t) => t === 'booking_items').length;
  await runResearchTool(sb, 'find_person', { query: 'Mark' }, seen);
  assert.equal(sb.reads.filter((t) => t === 'booking_items').length, reads, 'read once per review');
  // get_case carries it too.
  const viaCase = JSON.parse(await runResearchTool(sb, 'get_case', { case_ref: 'AAE-CS-HOUSEHOLD' }, newSeen()));
  assert.deepEqual(viaCase.possible_household_bookings.map((x) => x.ref), ['AAE-HOUSEHOLD1']);
  // Without a case in focus, find_person is unchanged.
  const plain = JSON.parse(await runResearchTool(sb, 'find_person', { query: 'mark.sample@gmail.com' }, newSeen()));
  assert.equal(plain.possible_household_bookings, undefined);
  assert.match(plain.note, /No bookings found/);
  // An unreadable household check is unknown, never none.
  const broken = database({ ...hTables, __fail: 'booking_items' });
  const unknown = JSON.parse(await runResearchTool(broken, 'find_person', { query: 'mark.sample@gmail.com' }, newSeen({ focusCase: caseRow })));
  assert.match(unknown.household_check, /not as none/);
  // The case prompt names the booking and keeps the case open.
  const calls = [];
  const client = { beta: { messages: { create: async (params) => { calls.push(params); return { stop_reason: 'tool_use', model: 'm', content: [{ type: 'tool_use', id: 't', name: 'submit_case_decision', input: { decision: 'keep_open', reason: 'none', certain: false, evidence: ['AAE-HOUSEHOLD1'], note: 'The same household booked it.', next_step: 'Confirm AAE-HOUSEHOLD1.' } }] }; } } } };
  const { researchCase } = await import('../api/_ai-agent.js');
  const review = await researchCase({ client, sb, operationCase: caseRow, events: [], provenReasons: [] });
  assert.match(calls[0].messages[0].content, /Possible bookings by the same household[^\n]*:\n- AAE-HOUSEHOLD1 \(completed, /);
  assert.deepEqual(review.household.map((x) => x.ref), ['AAE-HOUSEHOLD1']);
  assert.equal(verifyCaseClose({ review: { ...review, close: true, reason: 'stale_lead' }, operationCase: { ...caseRow, last_public_update_at: ago(40) }, now }).ok, false, 'never closed on it');
}
console.log('PASS household: find_person and get_case name a booking by the same household (same ZIP, same items, 30 days); never "no bookings"; never closed on it');

// ── 6. Wiring ────────────────────────────────────────────────────────────────
{
  const runner = read('api/_ai-assist-runner.js');
  assert.match(runner, /const result = await researchMessage\(\{ client, sb, kind: 'message'/, 'booking messages are researched');
  assert.match(runner, /const result = await researchMessage\(\{\n\s+client, sb, kind: 'sms'/, 'texts are researched');
  assert.match(runner, /knownContact: Boolean\(contact\.booking \|\| contact\.easer\)/, 'a text may send only from a number on record');
  assert.match(runner, /review = await research\(\{ client: metered, sb, operationCase/, 'cases are researched before closing, and the review is metered in ai_runs');
  assert.match(runner, /const metered = meteredClient\(client, sb, \{ agent: 'case_review'/, 'one ai_runs row per case review');
  assert.match(runner, /verdict = verifyCaseClose\(/, 'and code confirms the reason');
  const vercel = JSON.parse(read('vercel.json'));
  assert.equal(vercel.functions['api/cron/ai-assist.js'].maxDuration, 300, 'room to research');
  assert.equal(vercel.functions['api/owner/ai-assist.js'].maxDuration, 300);
}
console.log('PASS wiring: messages, texts and cases researched; code checks every close; five-minute runs');

// ── 7. The quote agent's tools (PR 2) ────────────────────────────────────────
{
  assert.deepEqual([...QUOTE_RESEARCH_TOOL_NAMES], ['match_catalog', 'price_preview', 'lead_history']);
  for (const tool of QUOTE_RESEARCH_TOOLS) assert.equal(tool.input_schema.additionalProperties, false, `${tool.name} takes only its own fields`);
  assert.doesNotMatch(JSON.stringify(QUOTE_RESEARCH_TOOLS.find((t) => t.name === 'price_preview').input_schema), /price|cents|total|amount/i, 'price_preview takes no price');

  // match_catalog: our catalog, by exact name, with the fixed price.
  const found = JSON.parse(await runQuoteResearchTool(null, 'match_catalog', { query: 'treadmill' }));
  assert.ok(found.results.length > 0, 'a treadmill is in the catalog');
  for (const r of found.results) {
    assert.equal(typeof r.service, 'string');
    assert.equal(typeof r.item, 'string');
    assert.equal(typeof r.add_on, 'boolean');
    assert.equal(typeof r.no_fixed_price, 'boolean');
  }
  assert.match(JSON.parse(await runQuoteResearchTool(null, 'match_catalog', { query: '  ' })).error, /Give a few words/);

  // price_preview: the server's numbers, as text; an error says what is wrong.
  const priceCalls = [];
  const inputs = [];
  const priced = { ok: true, totalCents: 32908, subtotalCents: 30400, taxCents: 2508, lines: [{ qty: 1, item: 'Treadmill', service: 'Fitness Equipment', lineTotalCents: 30400 }], catalog: { multiServiceDiscountCents: 0, serviceCallFeeCents: 0 }, perPersonHourCents: 5320, crewFloorCents: 3000, meetsCrewFloor: true, meetsProfitFloor: true, zip: '78701' };
  const view = JSON.parse(await runQuoteResearchTool(null, 'price_preview', { catalog_lines: [{ service: 'Fitness Equipment', item: 'Treadmill', qty: 1 }], labor: { needed: false, hours: 0, crew: 0 }, crew_size: 2, onsite_minutes_high: 120 }, { price: async (input) => { inputs.push(input); return priced; }, priceCalls }));
  assert.equal(view.total, '$329.08');
  assert.match(view.note, /\{total\}/);
  assert.deepEqual(inputs[0], { catalogLines: [{ service: 'Fitness Equipment', item: 'Treadmill', qty: 1 }], labor: null, crewSize: 2, onsiteMinutesHigh: 120 });
  assert.deepEqual(priceCalls, [priced], 'the priced result is kept for the run');
  assert.deepEqual(quotePriceInput({ labor: { needed: true, hours: 2, crew: 2 } }).labor, { hours: 2, crew: 2 });
  assert.deepEqual(pricePreviewView({ ok: false, errors: ['Not in the catalog: X.'] }), { errors: ['Not in the catalog: X.'] });
  const thrown = JSON.parse(await runQuoteResearchTool(null, 'price_preview', {}, { price: async () => { throw new Error('catalog missing'); } }));
  assert.match(thrown.error, /could not be read: catalog missing\. Treat it as unknown, not as none\./);
  assert.match(JSON.parse(await runQuoteResearchTool(null, 'nope', {})).error, /Unknown tool nope/);

  // Times the model reads: Chicago, with how long ago.
  const at = Date.parse('2026-12-21T18:00:00Z');
  assert.equal(chicagoStampAgo('2026-12-19T21:04:00Z', at), '2026-12-19 3:04 PM CT (2 days ago)');
  assert.match(chicagoStampAgo('2026-12-21T05:30:00Z', at), /^2026-12-20 .*\(yesterday\)$/, '11:30 PM in Chicago is yesterday');
  assert.match(chicagoStampAgo('2026-07-04T12:00:00Z', at), /7:00 AM CT/, 'daylight time');
  assert.equal(chicagoStampAgo(null, at), 'time unknown');
}
console.log('PASS quote tools: catalog by exact name, server prices only, Chicago times');
console.log('\nAI research agent tests passed.');

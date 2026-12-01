#!/usr/bin/env node
// The AI researches before it answers or closes (owner, 2026-11-30: "ai must be
// smart and act just like a human. ai must research account detail before
// responding or closing"). Locks:
//   1. the research loop: the model calls read-only tools, gets the records
//      back as data, and must submit one decision (forced on the last turn);
//   2. a tool that fails says "unknown", never "none", and never throws;
//   3. a reply is routine only if the AI actually opened the booking it is
//      about (or found the person);
//   4. a case closes only when code confirms the AI's reason from what it
//      opened: that person's booking really finished, or the lead really is
//      old, unanswered and never booked. Cases shaped like the real ones of
//      2026-11-30 (Andre in Tyler, Brenda in Burleson, a month-old lead).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { researchAndDecide, researchMessage, verifyCaseClose, softStopsOnly, STALE_LEAD_DAYS } from '../api/_ai-agent.js';
import { runResearchTool, newSeen, bookingMatchesCasePerson, sameEmail, RESEARCH_TOOLS } from '../api/_ai-research.js';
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
  // On the last turn it must decide.
  const stubborn = scripted([[{ name: 'find_person', input: { query: 'Andre' } }]]);
  await assert.rejects(researchAndDecide({ client: stubborn, sb, task: 'x', decisionTool, maxTurns: 3 }), (e) => e.code === 'AI_NO_DECISION');
  assert.deepEqual(stubborn.calls[2].tool_choice, { type: 'tool', name: 'submit_test' }, 'the last turn forces a decision');
  assert.equal(stubborn.calls[0].tool_choice, undefined);
  await assert.rejects(researchAndDecide({ client: null, sb, task: 'x', decisionTool }), (e) => e.code === 'AI_NOT_CONFIGURED');
}
console.log('PASS research loop: tools called, records returned as data, what was opened remembered, a decision forced on the last turn');

// ── 2. Tools never throw and never say "none" for "unknown" ──────────────────
{
  const broken = database({ ...tables, __fail: 'bookings' });
  const text = await runResearchTool(broken, 'get_booking', { ref: 'AAE-KGHIYYXOOY' }, newSeen());
  assert.match(text, /could not be read.*unknown, not as none/);
  assert.match(await runResearchTool(database(tables), 'get_booking', { ref: 'nonsense; drop table' }, newSeen()), /booking reference like/);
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
  assert.equal(bookingMatchesCasePerson({ ...andreBooking, customer_email: 'leeb721@hotmail.com' }, { ...caseRow, customer_phone: null, customer_email: 'leeb721@yhotmail.com' }), true);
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

  const lead = { id: 'c2', case_ref: 'AAE-AI-LEAD', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, customer_phone: '+15125550123', created_at: ago(STALE_LEAD_DAYS + 9) };
  const stale = { close: true, reason: 'stale_lead', evidence: [], seen: newSeen() };
  assert.equal(verifyCaseClose({ review: stale, operationCase: lead, now }).ok, true);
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
      { id: 'k4', case_ref: 'AAE-AI-NEW', case_type: 'support', status: 'open', severity: 'normal', source: 'contact_form', booking_id: null, subject: 'Playset quote', description: 'Price for a playset?', customer_phone: '+15125550124', created_by_type: 'customer', created_at: ago(4) },
      { id: 'k5', case_ref: 'AAE-AI-REFUND', case_type: 'support', status: 'open', severity: 'normal', source: 'system', booking_id: null, subject: 'Refund', description: 'I want my money back', customer_phone: '+19035550100', created_by_type: 'system', created_at: ago(20) },
    ],
    operations_case_events: [],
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
    if (operationCase.case_ref === 'AAE-AI-LEAD') return { close: true, reason: 'stale_lead', evidence: [], note: 'No booking since; 37 days with no reply.', nextStep: '', seen, toolCalls: 3, model: 'm' };
    return { close: true, reason: 'stale_lead', evidence: [], note: 'A new lead.', nextStep: 'Reply with the playset price.', seen, toolCalls: 2, model: 'm' };
  };
  const run = await reviewCasesForClosing(sb, { client: {}, now, research, laterBookings: async () => [], limit: 10 });
  assert.ok(!asked.includes('AAE-AI-REFUND'), 'a money case is never researched for closing');
  assert.deepEqual(run.closedRefs.sort(), ['AAE-AI-ANDRE', 'AAE-AI-BRENDA', 'AAE-AI-LEAD'], 'settled by a cancelled booking, and a month-old lead');
  const notes = rpcs.filter((r) => r.name === 'append_operations_case_event_v1').map((r) => r.args.p_note);
  assert.ok(notes.some((n) => /^AI review: closed\. The booking it was about is finished or cancelled: AAE-KGHIYYXOOY \(cancelled\)\. Checked AAE-KGHIYYXOOY\./.test(n)));
  assert.ok(notes.some((n) => /^AI review: left open\. A new lead\. Not closed: The request is less than 21 days old\. Next: Reply with the playset price\./.test(n)), 'a recent lead stays open with the next step');
  const closes = rpcs.filter((r) => r.name === 'transition_operations_case_v1');
  assert.ok(closes.every((c) => c.args.p_actor_name === 'AI assistant' && c.args.p_public_message === null), 'closed by the AI, silently');
  assert.ok(closes.some((c) => /^Closed by AI \(A request that never became a booking, unanswered for 21 days\)/.test(c.args.p_note)));
}
console.log('PASS end to end: questions about a cancelled booking close, a month-old lead closes, a new lead stays open with a next step, money never closes');

// ── 6. Wiring ────────────────────────────────────────────────────────────────
{
  const runner = read('api/_ai-assist-runner.js');
  assert.match(runner, /const result = await researchMessage\(\{ client, sb, kind: 'message'/, 'booking messages are researched');
  assert.match(runner, /const result = await researchMessage\(\{\n\s+client, sb, kind: 'sms'/, 'texts are researched');
  assert.match(runner, /knownContact: Boolean\(contact\.booking \|\| contact\.easer\)/, 'a text may send only from a number on record');
  assert.match(runner, /review = await research\(\{ client, sb, operationCase/, 'cases are researched before closing');
  assert.match(runner, /verdict = verifyCaseClose\(/, 'and code confirms the reason');
  const vercel = JSON.parse(read('vercel.json'));
  assert.equal(vercel.functions['api/cron/ai-assist.js'].maxDuration, 300, 'room to research');
  assert.equal(vercel.functions['api/owner/ai-assist.js'].maxDuration, 300);
}
console.log('PASS wiring: messages, texts and cases researched; code checks every close; five-minute runs');
console.log('\nAI research agent tests passed.');

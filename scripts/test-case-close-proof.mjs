#!/usr/bin/env node
// What may close a case without the owner (design section 4, owner 2026-12-19).
//
// Two real failures this holds shut:
//   - Every unlinked contact-form case carried the proven reason "spam", so a
//     model's word was enough to close a real request (Josh B., the X16
//     treadmill quote, carried it on every review).
//   - A request from Fischer (Mark, AAE-CS-MW113CR5-84C65FF6) was read as an
//     unanswered lead with "no bookings" nine times. Nobody had answered it,
//     and the same household had booked it under another name
//     (AAE-WWWTOIWDQH: same ZIP, the dome climber and playset, 2 days later).
//
// Rules:
//   1. "spam" is proven only by the intake check (a hold or block on a hard
//      signal, a pitch from a repeat sender) or by the owner's own earlier
//      verdict; a quote request never closes as spam without the owner; a
//      model-only "spam" closes nothing.
//   2. stale_lead needs OUR last customer-visible answer to be 21+ days old,
//      with no reply since. A request nobody answered never closes.
//   3. A possible booking by the same household (same city or ZIP, the same
//      items, within 30 days) never closes the case on its own: it is named for
//      the owner, and it blocks a spam or stale-lead close.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { caseCloseCandidate, AI_REVIEW_ACTOR } from '../api/_ai-assist.js';
import { verifyCaseClose, researchCase, lastAnswerToPerson, laterBookingsFor, AI_RESEARCH_CLOSE_REASONS, STALE_LEAD_DAYS } from '../api/_ai-agent.js';
import { reviewCasesForClosing } from '../api/_ai-assist-runner.js';
import { spamCloseProof } from '../api/_intake-risk.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

const DAY = 86400000;
const now = Date.parse('2026-12-19T18:00:00Z');
const ago = (days) => new Date(now - days * DAY).toISOString();
const created = (days) => ({ event_type: 'created', actor_type: 'customer', actor_name: 'Customer', created_at: ago(days) });
const ourAnswer = (days, over = {}) => ({ event_type: 'public_update', actor_type: 'owner', actor_name: 'Owner', public_message: 'Thanks for reaching out. A playhouse and dome climber start at $189. Book here.', created_at: ago(days), ...over });
const lead = (over = {}) => ({
  id: 'case-lead', case_ref: 'AAE-CS-LEAD', status: 'open', case_type: 'support', severity: 'normal', source: 'contact_form',
  subject: 'Pricing and appointment in Fischer texas', description: 'I have a small outdoor playhouse and a dome climbing structure I need put up',
  customer_name: 'Mark', customer_email: 'mark.sample@gmail.com', booking_id: null, created_by_type: 'customer', created_at: ago(46), ...over,
});
const seen = () => ({ bookings: new Map(), cases: new Map(), households: new Map() });
const stale = (over = {}) => ({ close: true, reason: 'stale_lead', certain: true, evidence: [], note: 'Old lead.', nextStep: '', seen: seen(), household: [], ...over });

await check('spam is proven only by the intake check or the owner, never by the source or the model', async () => {
  const c = lead({ subject: 'General inquiry', description: 'A 24/7 receptionist for your calls.' });
  const bare = caseCloseCandidate({ operationCase: c, events: [created(10)], now });
  assert.deepEqual(bare.reasons, [], 'an unlinked contact-form case proves nothing by itself');
  assert.equal(bare.spamProof.proven, false);
  const modelOnly = verifyCaseClose({ review: { close: true, reason: 'spam', evidence: [], seen: seen() }, operationCase: c, events: [created(10)], provenReasons: bare.reasons, now });
  assert.equal(modelOnly.ok, false, 'the model saying spam closes nothing');
  // The decision tool never even offers "spam" when it is not proven.
  const calls = [];
  const client = { beta: { messages: { create: async (params) => { calls.push(params); return { stop_reason: 'tool_use', model: 'm', content: [{ type: 'tool_use', id: 't', name: 'submit_case_decision', input: { decision: 'keep_open', reason: 'none', certain: false, evidence: [], note: 'x', next_step: '' } }] }; } } } };
  await researchCase({ client, sb: null, operationCase: c, events: [created(10)], provenReasons: bare.reasons });
  assert.deepEqual(calls[0].tools.find((t) => t.name === 'submit_case_decision').input_schema.properties.reason.enum, ['booking_resolved', 'stale_lead', 'none']);

  const hard = { level: 'hold', intent: 'unknown', signals: [{ code: 'bot_speed', hard: true }] };
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: hard }).reasons, ['spam']);
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: { level: 'hold', intent: 'pitch', signals: [{ code: 'sales_pitch' }, { code: 'repeat_sender' }] } }).reasons, ['spam']);
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: { level: 'review', intent: 'pitch', signals: [{ code: 'sales_pitch' }] } }).reasons, [], 'one pitch is not proof');
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: { level: 'hold', intent: 'unknown', signals: [{ code: 'disposable_email' }, { code: 'links_2plus' }, { code: 'gibberish_name' }] } }).reasons, [], 'a soft-only hold is not proof');
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, ownerSpamBefore: true }).reasons, ['spam'], 'the owner called this sender spam before');
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: { level: 'normal', intent: 'unknown', signals: [], owner_verdict: 'spam' } }).reasons, ['spam'], 'the owner marked this one');
  // A quote request is never spam without the owner, whatever else holds.
  const quote = { ...hard, intent: 'quote' };
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: quote, ownerSpamBefore: true }).reasons, []);
  assert.match(spamCloseProof({ risk: quote }).why, /quote/);
  assert.deepEqual(caseCloseCandidate({ operationCase: c, events: [created(10)], now, risk: { ...hard, owner_verdict: 'legit' } }).reasons, [], 'the owner said real');
  // A linked or owner-made case is never a spam candidate at all.
  assert.equal(caseCloseCandidate({ operationCase: { ...c, booking_id: 'b1' }, events: [created(10)], now, risk: hard }).spamProof, null);
  assert.equal(caseCloseCandidate({ operationCase: { ...c, created_by_type: 'owner' }, events: [created(10)], now, risk: hard }).spamProof, null);
  // The rule has one home.
  assert.doesNotMatch(read('api/_ai-assist.js'), /includes\(c\.case_type\)\) \{\n    reasons\.push\('spam'\);/, 'the old unconditional push is gone');
  assert.match(read('api/_ai-assist.js'), /if \(spamProof\.proven\) reasons\.push\('spam'\);/);
});

await check('stale_lead needs our answer, 21 days old, with no reply since', () => {
  const c = lead();
  const base = { review: stale(), operationCase: c, provenReasons: [], laterBookings: [], now };
  const nobody = verifyCaseClose({ ...base, events: [created(46)] });
  assert.equal(nobody.ok, false, 'Mark\'s case: 46 days old and nobody answered it');
  assert.match(nobody.why, /Nobody on our team has answered/);
  assert.equal(verifyCaseClose({ ...base, events: [created(46), ourAnswer(10)] }).ok, false, 'answered 10 days ago: too soon');
  assert.match(verifyCaseClose({ ...base, events: [created(46), ourAnswer(10)] }).why, new RegExp(`less than ${STALE_LEAD_DAYS} days`));
  const ok = verifyCaseClose({ ...base, events: [created(46), ourAnswer(25)] });
  assert.equal(ok.ok, true);
  assert.equal(ok.why, AI_RESEARCH_CLOSE_REASONS.stale_lead);
  assert.match(AI_RESEARCH_CLOSE_REASONS.stale_lead, /we answered/);
  assert.equal(verifyCaseClose({ ...base, events: [created(46), ourAnswer(25), { event_type: 'customer_reply', actor_type: 'customer', created_at: ago(20) }] }).ok, false, 'they replied');
  // The AI's own notes and our internal notes are not an answer to the person.
  const aiNote = { event_type: 'internal_note', actor_type: 'system', actor_name: AI_REVIEW_ACTOR, public_message: 'x', created_at: ago(30) };
  const internal = { event_type: 'internal_note', actor_type: 'owner', actor_name: 'Owner', note: 'call them', public_message: null, created_at: ago(30) };
  assert.equal(verifyCaseClose({ ...base, events: [created(46), aiNote, internal] }).ok, false);
  assert.equal(lastAnswerToPerson(c, [created(46), aiNote, internal]), null);
  // The case's own last public update counts when the event is not loaded.
  assert.equal(verifyCaseClose({ ...base, operationCase: { ...c, last_public_update_at: ago(30) }, events: [created(46)] }).ok, true);
  assert.equal(verifyCaseClose({ ...base, events: [created(10), ourAnswer(9)], operationCase: lead({ created_at: ago(10) }) }).ok, false, 'a young case');
});

await check('a booking by the same household never closes the case, and blocks a spam or stale-lead close', () => {
  const c = lead();
  const match = { ref: 'AAE-HOUSEHOLD1', status: 'completed', created: ago(44).slice(0, 10), strength: 'hint', evidence: 'Same ZIP 78623; asked about dome, playset; booked 2 days later as AAE-HOUSEHOLD1 (completed).' };
  const answered = [created(46), ourAnswer(25)];
  const later = verifyCaseClose({ review: stale(), operationCase: c, events: answered, provenReasons: [], laterBookings: [{ ref: 'AAE-HOUSEHOLD1', household: true, evidence: match.evidence }], now });
  assert.equal(later.ok, false);
  assert.match(later.why, /same household may have booked since \(AAE-HOUSEHOLD1\)/);
  const inReview = verifyCaseClose({ review: stale({ household: [match] }), operationCase: c, events: answered, provenReasons: [], laterBookings: [], now });
  assert.equal(inReview.ok, false);
  assert.match(inReview.why, /Confirm that booking to close the case/);
  const spamWithHousehold = verifyCaseClose({ review: { close: true, reason: 'spam', evidence: [], seen: seen(), household: [match] }, operationCase: c, events: answered, provenReasons: ['spam'], now });
  assert.equal(spamWithHousehold.ok, false, 'not even a proven spam');
  assert.equal(verifyCaseClose({ review: stale({ householdUnknown: true }), operationCase: c, events: answered, provenReasons: [], laterBookings: [], now }).ok, false, 'unknown is never none');
  // Review round 4: a duplicate does not close a request a booking may cover
  // (the earlier twin may be the one the board marked booked), and without a
  // household match it still does.
  const dupWithHousehold = verifyCaseClose({ review: { close: true, reason: 'duplicate', evidence: [], seen: seen(), household: [match] }, operationCase: c, events: answered, provenReasons: ['duplicate'], now });
  assert.equal(dupWithHousehold.ok, false);
  assert.match(dupWithHousehold.why, /A booking may cover this request \(AAE-HOUSEHOLD1\)/);
  assert.equal(verifyCaseClose({ review: { close: true, reason: 'duplicate', evidence: [], seen: seen(), household: [] }, operationCase: c, events: answered, provenReasons: ['duplicate'], now }).ok, true);
  // There is no reason the AI can give that closes on a household match.
  assert.ok(!Object.keys(AI_RESEARCH_CLOSE_REASONS).some((r) => /household/.test(r)));
});

await check('a request for work never closes as booked on the AI\'s word, and a closed twin is not a duplicate', () => {
  // Review round 4, repro: pat.q@mail.com closed as booked on pat.q@gmail.com's completed job.
  const c = lead({ customer_email: 'pat.q@mail.com' });
  const old = { id: 'b-old', ref: 'AAE-OLDTV00001', status: 'completed', customer_email: 'pat.q@gmail.com', completed_at: ago(40) };
  const s = seen(); s.bookings.set(old.ref, old);
  const resolved = (over = {}) => ({ close: true, reason: 'booking_resolved', evidence: [old.ref], seen: s, household: [], ...over });
  const fuzzy = verifyCaseClose({ review: resolved(), operationCase: c, events: [created(46)], provenReasons: [], now });
  assert.equal(fuzzy.ok, false);
  assert.match(fuzzy.why, /closes as booked only when you confirm the booking/);
  // Even the exact same email: a lead closes as booked only by the owner's tap.
  const exact = verifyCaseClose({ review: resolved(), operationCase: lead({ customer_email: 'pat.q@gmail.com' }), events: [created(46)], provenReasons: [], now });
  assert.equal(exact.ok, false);
  // Any unlinked case with a household match: the owner confirms it.
  const support = { ...c, source: 'system', customer_email: 'pat.q@gmail.com' };
  const withHousehold = verifyCaseClose({ review: resolved({ household: [{ ref: old.ref }] }), operationCase: support, events: [created(46)], provenReasons: [], now });
  assert.equal(withHousehold.ok, false);
  assert.match(withHousehold.why, /A booking may cover this request \(AAE-OLDTV00001\)/);
  // A non-lead case on that person's own finished booking still closes.
  assert.equal(verifyCaseClose({ review: resolved(), operationCase: support, events: [created(46)], provenReasons: [], now }).ok, true);
  assert.equal(verifyCaseClose({ review: resolved(), operationCase: { ...support, customer_email: 'pat.q@mail.com' }, events: [created(46)], provenReasons: [], now }).ok, false, 'near-miss email');

  // caseCloseCandidate: an unlinked case duplicates only an open earlier case.
  const second = lead({ id: 'case-2', case_ref: 'AAE-CS-2', created_at: ago(3) });
  const twin = { id: 'case-1', case_ref: 'AAE-CS-1', case_type: 'support', customer_email: second.customer_email, created_at: ago(3.5) };
  assert.deepEqual(caseCloseCandidate({ operationCase: second, events: [created(3)], earlierCases: [{ ...twin, status: 'open' }], now }).reasons, ['duplicate']);
  assert.deepEqual(caseCloseCandidate({ operationCase: second, events: [created(3)], earlierCases: [{ ...twin, status: 'closed' }], now }).reasons, [], 'a closed twin was settled before this request arrived');
  assert.deepEqual(caseCloseCandidate({ operationCase: second, events: [created(3)], earlierCases: [{ ...twin, status: 'resolved' }], now }).reasons, []);
});

await check('laterBookingsFor adds the household and treats an unreadable check as unknown', async () => {
  const c = lead();
  const empty = { from() { const q = { select: () => q, like: () => q, ilike: () => q, gte: () => q, then: (r) => r({ data: [], error: null }) }; return q; } };
  const household = async () => ({ matches: [{ ref: 'AAE-HOUSEHOLD1', created: '2026-11-05', evidence: 'Same ZIP 78623' }], unavailable: [] });
  const found = await laterBookingsFor(empty, c, { household });
  assert.deepEqual(found, [{ ref: 'AAE-HOUSEHOLD1', created_at: '2026-11-05', household: true, evidence: 'Same ZIP 78623' }]);
  await assert.rejects(laterBookingsFor(empty, c, { household: async () => ({ matches: [], unavailable: ['bookings: down'] }) }), /could not be checked/);
  assert.deepEqual(await laterBookingsFor(empty, { ...c, booking_id: 'b1' }, { household: async () => { throw new Error('not called'); } }), []);
});

// ── The runner, end to end, with a fake database ─────────────────────────────
function runnerDb(cases, eventsByCase) {
  const rpcs = [];
  return {
    rpcs,
    rpc(name, args) { rpcs.push({ name, args }); return Promise.resolve({ data: [{ id: args.p_case_id, case_ref: 'x' }], error: null }); },
    from(table) {
      let caseId = null;
      const q = {
        select() { return q; }, gte() { return q; }, order() { return q; }, limit() { return q; }, neq() { return q; }, in() { return q; },
        eq(c, v) { if (c === 'case_id') caseId = v; return q; },
        maybeSingle() { return Promise.resolve({ data: null, error: null }); },
        then(resolve) {
          resolve(table === 'operations_cases' ? { data: cases, error: null }
            : table === 'operations_case_events' ? { data: eventsByCase[caseId] || [], error: null }
              : { data: [], error: null });
        },
      };
      return q;
    },
  };
}

await check('runner: proof comes from the intake check, is recorded, and a household match is named for the owner', async () => {
  const pitch = lead({ id: 'p1', case_ref: 'AAE-CS-PITCH', subject: 'General inquiry', description: 'A 24/7 receptionist.', customer_email: 'rep@receptionist.example', created_at: ago(5) });
  const mark = lead({ id: 'm1', case_ref: 'AAE-CS-MARK' });
  const db = runnerDb([pitch, mark], { p1: [created(5)], m1: [created(46)] });
  const asked = [];
  const spamContext = async (_sb, c) => (c.id === 'p1'
    ? { risk: { level: 'hold', intent: 'pitch', signals: [{ code: 'sales_pitch' }, { code: 'repeat_sender' }] }, ownerSpamBefore: false, source: 'stored', missing145: false }
    : { risk: { level: 'normal', intent: 'quote', signals: [] }, ownerSpamBefore: false, source: 'computed', missing145: true });
  const match = { ref: 'AAE-HOUSEHOLD1', status: 'completed', created: '2026-11-05', strength: 'hint', evidence: 'Same ZIP 78623; asked about dome, playset; booked 2 days later as AAE-HOUSEHOLD1 (completed).' };
  const research = async ({ operationCase, provenReasons }) => {
    asked.push({ ref: operationCase.case_ref, provenReasons });
    return operationCase.id === 'p1'
      ? { close: true, reason: 'spam', certain: true, evidence: [], note: 'A sales pitch for a phone service.', nextStep: '', seen: seen(), household: [], toolCalls: 1, model: 'm' }
      : { close: true, reason: 'stale_lead', certain: true, evidence: [], note: 'No bookings under this name.', nextStep: '', seen: seen(), household: [match], toolCalls: 3, model: 'm' };
  };
  const laterBookings = async () => [];
  const run = await reviewCasesForClosing(db, { client: {}, now, research, laterBookings, spamContext, ownerAddress: 'owner@example.com' });
  assert.deepEqual(asked, [{ ref: 'AAE-CS-PITCH', provenReasons: ['spam'] }, { ref: 'AAE-CS-MARK', provenReasons: [] }]);
  assert.deepEqual(run.closedRefs, ['AAE-CS-PITCH'], 'the pitch closes; the lead with a household booking does not');
  const notes = db.rpcs.filter((x) => x.name === 'append_operations_case_event_v1').map((x) => x.args);
  const markNote = notes.find((n) => n.p_case_id === 'm1');
  assert.match(markNote.p_note, /^AI review: left open\./);
  assert.match(markNote.p_note, /AAE-HOUSEHOLD1/);
  assert.deepEqual(markNote.p_metadata.householdBookings, [{ ref: 'AAE-HOUSEHOLD1', strength: 'hint', evidence: match.evidence }]);
  assert.equal(markNote.p_metadata.spamProof.proven, false);
  assert.equal(markNote.p_metadata.spamProof.missing145, true, 'the owner can see the check was not saved');
  const pitchNote = notes.find((n) => n.p_case_id === 'p1');
  assert.equal(pitchNote.p_metadata.spamProof.proven, true);
  assert.equal(pitchNote.p_metadata.spamProof.riskSource, 'stored');
  const closeRpc = db.rpcs.find((x) => x.name === 'transition_operations_case_v1');
  assert.equal(closeRpc.args.p_case_id, 'p1');
  assert.equal(closeRpc.args.p_public_message, null, 'closing sends nobody a message');
});

await check('the household reaches the AI: find_person and the case prompt, never "no bookings" when one is listed', async () => {
  const research = read('api/_ai-research.js');
  assert.match(research, /import \{ householdLeadFromCase, householdLinks, loadHouseholdCandidates, exactEmailKey, exactPhoneKey, HOUSEHOLD_BEFORE_DAYS, HOUSEHOLD_WINDOW_DAYS \} from '\.\/_lead-queue\.js';/, 'one owner of the household rule and of an exact email or phone');
  assert.doesNotMatch(research, /samePlace|zipCodesIn/, 'no second household rule in the research tools');
  assert.match(research, /possible_household_bookings/);
  const agent = read('api/_ai-agent.js');
  assert.match(agent, /If a possible booking by the same household is listed, keep the case open, name that booking in next_step, and never write that they have no bookings\./);
  assert.match(agent, /Never close a request nobody on our team answered\./);
});

console.log(`\nCase close proof: ${passed} checks passed.`);

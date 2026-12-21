#!/usr/bin/env node
// What the quote agent may know about the person, and what it may send out
// (api/_quote-agent.js and api/_ai-research.js lead_history; design
// 2026-12-19 section 7 "Privacy"; PR 2).
//
// Holds shut:
//   1. The text the research model and the triage model read carries the
//      first name only: no email, phone, street or family name.
//   2. Every web search the model sends is checked in code against the
//      sender's details; a search carrying them stops the run (AI_PRIVACY,
//      final: no automatic retry), is stored in ai_runs as a marker and never
//      as typed, flags the run, and tells the owner once.
//   3. lead_history matches only the same email or the same phone (an
//      underscore in a database pattern matches any letter), skips test
//      bookings, and returns no contact detail.
//   4. The owner's privacy email names the request by first name and family
//      initial only.
import assert from 'node:assert/strict';
import {
  modelRequestText, triageText, requestTextFor, personalDetails, searchQueryPrivacy, scrubForModel, firstNameOf,
  privacyStopEmail, runQuoteAgent, PRIVATE_QUERY_TEXT,
} from '../api/_quote-agent.js';
import { runQuoteResearchTool } from '../api/_ai-research.js';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import {
  agentDb, scriptedClient, x16Script, contactFormLead, caseRow, queueOf, ENABLED_ENV, NOW, CASE_ID, CONTACT,
} from './lib/quote-agent-fixtures.mjs';

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

// Everything that identifies the invented sender beyond the first name.
const PERSONAL = [/Rivera/i, /sam\.rivera/i, /@/, /555[\s.-]?0142/, /5125550142/, /1200 Example/i, /Example Street/i];
const assertNoPersonal = (text, label) => {
  for (const re of PERSONAL) assert.doesNotMatch(String(text), re, `${label} carries ${re}`);
};

await check('the research and triage text carry the first name only', () => {
  const lead = contactFormLead();
  const source = { kind: 'case', row: caseRow(), groups: [] };
  const task = modelRequestText(lead, source, { now: NOW, bookLink: true });
  assertNoPersonal(task, 'the research task');
  assert.match(task, /First name: Sam\b/);
  assert.match(task, /NordicTrack X16 incline trainer/);
  const triage = triageText(lead, source);
  assertNoPersonal(triage, 'the triage text');
  assert.match(triage, /First name: Sam\b/);

  // A booking quote's own notes: the same rule.
  const booking = {
    kind: 'booking',
    row: { service: 'Fitness Equipment', details: 'Sam Rivera here. Call 512-555-0142 or sam.rivera@example.com. Rivera family garage, 1200 Example Street. Treadmill on the ground floor.', date: '2026-12-28', time: '10:00 AM' },
    groups: [{ label: 'Fitness Equipment', items: [{ name: 'Treadmill', quantity: 1 }] }],
  };
  const notes = requestTextFor(contactFormLead({ bookingId: 'b-1', caseId: null, source: 'booking_quote' }), booking);
  assertNoPersonal(notes, 'a booking quote\'s notes');
  assert.match(notes, /1 x Treadmill/);
  // A dismissed draft's reason goes back to the model scrubbed too.
  const again = modelRequestText(lead, source, { now: NOW, dismissed: 'Sam Rivera called 512-555-0142; price it for two.' });
  assertNoPersonal(again, 'a dismissed draft\'s reason');
  assert.equal(firstNameOf('Rivera Family'), '', 'a family name is never used as a first name');
  assert.equal(firstNameOf(''), '', 'no name, no first name');
});

await check('a search carrying the sender\'s details is caught; a product search is not', () => {
  const personal = personalDetails(CONTACT, 'Please quote assembly of a NordicTrack X16 incline trainer.');
  const kinds = (q) => searchQueryPrivacy(q, personal).kinds.sort();
  assert.deepEqual(kinds('Sam Rivera NordicTrack X16'), ['name']);
  assert.deepEqual(kinds('Rivera treadmill Austin'), ['name']);
  assert.deepEqual(kinds('sam.rivera@example.com'), ['email']);
  assert.deepEqual(kinds('"sam.rivera" reviews'), ['email']);
  assert.deepEqual(kinds('anyone@else.org treadmill'), ['email'], 'any email address');
  assert.deepEqual(kinds('512-555-0142'), ['phone']);
  assert.deepEqual(kinds('5125550142 treadmill'), ['phone']);
  assert.deepEqual(kinds('1200 Example Street Austin'), ['street']);
  assert.deepEqual(kinds('Sam treadmill review'), ['name'], 'the first name is personal when they did not use it as a product word');
  for (const ok of ['NordicTrack X16 incline trainer boxed weight', 'treadmill assembly price Austin', 'X16 assembly manual pdf', 'rivera treadmill'.toUpperCase().toLowerCase()]) {
    assert.deepEqual(kinds(ok), [], ok);
  }
  // A first name that is also a product word they wrote is not a name.
  const ashley = personalDetails({ name: 'Ashley Smith', email: 'a.smith@example.com' }, 'Assemble an Ashley dresser');
  assert.deepEqual(searchQueryPrivacy('Ashley dresser assembly time', ashley).kinds, []);
  assert.deepEqual(searchQueryPrivacy('Ashley Smith dresser', ashley).kinds, ['name']);
  assert.equal(scrubForModel('Smith family, call 512-555-0199', ashley).includes('Smith'), false);
});

await check('end to end: a private search stops the run, is never stored, and the owner is told once', async () => {
  const sb = agentDb();
  const client = scriptedClient(x16Script({ searchQuery: 'Sam Rivera NordicTrack X16' }));
  const mails = [];
  const s = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async (m) => { mails.push(m); return { ok: true }; }, loadQueue: queueOf(contactFormLead()) });
  assert.equal(s.privacyStops, 1, JSON.stringify(s));
  assert.equal(client.calls.length, 1, 'no turn after the search');
  assertNoPersonal(JSON.stringify(client.calls[0].params.messages), 'the request sent to the model');
  const run = sb.db.ai_runs[0];
  assert.deepEqual(run.search_queries, [PRIVATE_QUERY_TEXT]);
  assert.ok(run.privacy_flags.some((f) => f.code === 'personal_data_in_search' && f.detail === 'name'));
  assert.equal(run.error_code, 'AI_PRIVACY');
  assertNoPersonal(JSON.stringify(run), 'the ai_runs row');
  const row = sb.db.ai_quote_proposals[0];
  assert.deepEqual([row.status, row.error_code, row.next_attempt_at], ['failed', 'AI_PRIVACY', null], 'final: no automatic retry');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].meta.recipientType, 'owner');
  assert.equal(mails[0].meta.notificationKey, `quote-agent-privacy:${run.id}`);
  assert.match(mails[0].subject, /^Quote agent stopped: a web search included personal details \(AAE-CS-TEST-0001\)$/);
  assertNoPersonal(mails[0].html, 'the owner email');
  assert.match(mails[0].html, /Sam R\./);
  assert.ok(sb.caseEvents.some((e) => /Quote agent: no draft\. A web search included the customer's personal details/.test(e.p_note || '')));
  for (const e of sb.caseEvents) assertNoPersonal(e.p_note, 'the case note');
  // The next sweep does not retry it.
  const again = await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW + 3 * 3600e3, clock: () => NOW + 3 * 3600e3, notify: async (m) => { mails.push(m); return { ok: true }; }, loadQueue: queueOf(contactFormLead()) });
  assert.equal(client.calls.length, 1);
  assert.equal(again.privacyStops, 0);
  assert.equal(mails.length, 1);
  // The email itself, for a request with only a first name.
  const plain = privacyStopEmail({ lead: { ref: 'AAE-CS-X', contact: { name: 'Sam' } }, kinds: ['phone', 'street'], runKey: 'r1' });
  assert.match(plain.html, /customer's phone, street\./);
});

await check('lead_history: only the same email or phone, no test bookings, no contact details back', async () => {
  const email = 'sam_rivera@example.com';
  const at = (days) => new Date(NOW - days * 86400000).toISOString();
  const sb = createFakeSupabase({
    tables: {
      bookings: [
        { id: 'b1', ref: 'AAE-B1', status: 'completed', service: 'TV Mounting', service_city: 'Austin', customer_email: 'Sam_Rivera@Example.com', customer_phone: null, created_at: at(40), is_test_booking: false },
        { id: 'b2', ref: 'AAE-B2', status: 'completed', service: 'Furniture Assembly', service_city: 'Austin', customer_email: 'samxrivera@example.com', customer_phone: null, created_at: at(30), is_test_booking: false },
        { id: 'b3', ref: 'AAE-B3', status: 'cancelled', service: 'Smart Home', service_city: 'Austin', customer_email: 'someone@example.com', customer_phone: '+15125550142', created_at: at(20), is_test_booking: false },
        { id: 'b5', ref: 'AAE-B5', status: 'completed', service: 'Office Assembly', service_city: 'Austin', customer_email: 'other@example.com', customer_phone: '512-555-0142', created_at: at(15), is_test_booking: false },
        { id: 'b4', ref: 'AAE-B4', status: 'completed', service: 'TV Mounting', service_city: 'Austin', customer_email: email, customer_phone: '+15125550142', created_at: at(10), is_test_booking: true },
      ],
      operations_cases: [
        { id: CASE_ID, case_ref: 'AAE-CS-TEST-0001', status: 'open', subject: 'Quote request', source: 'contact_form', customer_email: email, created_at: at(0) },
        { id: 'c2', case_ref: 'AAE-CS-OLD', status: 'resolved', subject: 'Desk quote, call 512-555-0142 or sam_rivera@example.com', source: 'contact_form', customer_email: email, created_at: at(60) },
      ],
      market_requests: [],
      intake_risk_assessments: [{ id: 'r2', case_id: 'c2', booking_id: null, owner_verdict: 'legit' }],
      ai_quote_proposals: [{ id: 'p2', case_id: 'c2', booking_id: null, status: 'sent', outcome: 'priced', total_cents: 18999, dismiss_reason: null, updated_at: at(59) }],
    },
  });
  const lead = contactFormLead({ contact: { name: 'Sam Rivera', email, phone: '(512) 555-0142' } });
  const text = await runQuoteResearchTool(sb, 'lead_history', {}, { lead, now: NOW });
  const found = JSON.parse(text);
  assert.deepEqual(found.earlier_bookings.map((b) => b.ref), ['AAE-B5', 'AAE-B3', 'AAE-B1'], 'the same email (any case) or phone, in either stored format; not a near-miss email; no test booking');
  assert.deepEqual(found.earlier_requests.map((r) => r.ref), ['AAE-CS-OLD'], 'the request itself is not "earlier"');
  assert.equal(found.earlier_requests[0].our_verdict, 'marked a real customer');
  assert.equal(found.earlier_requests[0].our_quote, 'sent at $189.99');
  assert.equal(found.could_not_read, undefined);
  assertNoPersonal(text, 'lead_history');
  assert.doesNotMatch(text, /customer_(email|phone)/);
  // No contact detail at all: nothing is matched, and it says so.
  const none = JSON.parse(await runQuoteResearchTool(sb, 'lead_history', {}, { lead: contactFormLead({ contact: { name: 'Sam' } }), now: NOW }));
  assert.match(none.note, /cannot be matched/);
  // A read that fails is unknown, never "none".
  const broken = createFakeSupabase({ tables: { bookings: [], operations_cases: [], market_requests: [] }, failOn: { bookings: { select: { code: 'XX000', message: 'x' } } } });
  const partial = JSON.parse(await runQuoteResearchTool(broken, 'lead_history', {}, { lead, now: NOW }));
  assert.match(partial.could_not_read, /^bookings\. Treat those as unknown, not as none\.$/);
});

console.log(`\nQuote agent privacy: ${passed} checks passed.`);

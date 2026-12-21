#!/usr/bin/env node
// Contact-form bot checks (design section 4; owner 2026-12-19: ten of the
// thirteen contact-form requests since September were pitches, and the form
// had no hidden field or timing check at all).
//
// Holds shut:
//   1. contact.html carries a hidden field people never see and sends when the
//      form opened, as elapsed milliseconds measured in the browser.
//   2. A filled hidden field or a form sent in under 3 seconds still saves the
//      case (never dropped) and still gets the same acknowledgement, but the
//      owner gets no email once the check is saved: it waits under Held.
//   3. A real person at 3 seconds or more passes like before.
//   4. Before migration 145 the check cannot be saved, so a held request is
//      still emailed to the owner, with the reason, never hidden.
//   5. A check that fails never loses a request; the switch turns it off.
//   6. The response is the same for everyone: a bot learns nothing.
//   7. A customer's payment question (Zelle, a check, a gift card, "my husband
//      will pay") is not held: the owner hears the same day (review, 2026-12-19).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as operationCases from '../api/_operation-cases.js';
import { assessAndRecordIntakeRisk, intakeRiskEnabled, riskSummaryLine } from '../api/_intake-risk.js';
import { normalizeContactRequest } from '../api/contact.js';
import { EMAIL_SIGN_OFF_SLOT } from '../api/_email.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }
const OWNER = 'owner@personal-mail.example';

function fakeDb({ failRisk = null } = {}) {
  const tables = { operations_cases: [], intake_risk_assessments: [] };
  return {
    tables,
    from(table) {
      let insertRow = null;
      const q = {
        select() { return q; }, eq() { return q; }, gte() { return q; }, lte() { return q; }, order() { return q; },
        limit() { return q; }, not() { return q; }, in() { return q; }, is() { return q; }, neq() { return q; }, ilike() { return q; },
        insert(row) { insertRow = row; return q; },
        single() { return q.then((x) => x); },
        then(resolve, reject) {
          if (table === 'intake_risk_assessments' && failRisk) return Promise.resolve({ data: null, error: failRisk }).then(resolve, reject);
          if (insertRow) {
            (tables[table] = tables[table] || []).push({ id: `${table}-1`, ...insertRow });
            return Promise.resolve({ data: { id: `${table}-1` }, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: tables[table] || [], error: null }).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

async function loadContactHandler(dependencies) {
  const source = read('api/contact.js')
    .replace(/^import [\s\S]*?from '[^']+';\n/gm, '')
    .replace('export default async function handler', 'async function handler')
    .replace(/^export function /gm, 'function ');
  assert.doesNotMatch(source, /^import /m);
  return new AsyncFunction(...Object.keys(dependencies), `${source}\nreturn handler;`)(...Object.values(dependencies));
}

function harness(db, { assess } = {}) {
  const calls = { cases: [], emails: [], events: [], hubspot: [] };
  const deps = {
    getSupabase: () => db,
    upsertContact: async (c) => { calls.hubspot.push(c); return null; },
    addNote: async () => {},
    rateLimit: async () => true,
    sendEmail: async (m) => { calls.emails.push(m); return { ok: true, providerId: 'p' }; },
    ownerEmail: () => OWNER,
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    EMAIL_SIGN_OFF_SLOT,
    checkContactBlock: async () => ({ blocked: false, match: null }),
    recordBlockedAttempt: async () => ({ ok: true }),
    OPERATION_CASE_SOURCES: operationCases.OPERATION_CASE_SOURCES,
    OPERATION_CASE_TYPES: operationCases.OPERATION_CASE_TYPES,
    appendOperationCaseEvent: async (_sb, e) => { calls.events.push(e); },
    buildOperationCaseRef: () => 'AAE-CS-LOCAL-1',
    createOperationCase: async (_sb, input) => { calls.cases.push(input); return { id: '11111111-2222-4333-8444-555555555555', case_ref: input.caseRef, status: 'open', created_at: new Date().toISOString() }; },
    isMissingOperationCasesError: operationCases.isMissingOperationCasesError,
    operationCasePublicStatus: operationCases.operationCasePublicStatus,
    assessAndRecordIntakeRisk: assess || ((sb, input, options) => assessAndRecordIntakeRisk(sb, input, { ...options, resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }] })),
    intakeRiskEnabled,
    riskSummaryLine,
  };
  return { calls, deps };
}
const response = () => ({ statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const request = (over = {}) => ({ method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' }, body: { name: 'Customer A', email: 'customer.a@example.com', subject: 'NordicTrack X16 Treadmill Assembly', message: 'Looking for a quote to assemble this machine', formElapsedMs: 42000, formStartedAt: Date.now() - 42000, ...over } });
const ownerMails = (calls) => calls.emails.filter((m) => m.to === OWNER);
const customerMails = (calls) => calls.emails.filter((m) => m.to !== OWNER);

await check('contact.html: a hidden field people never see, and the time the form was open', () => {
  const html = read('contact.html');
  assert.match(html, /<div aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden"><label>Website \(leave this field blank\)<input type="text" id="c-website" name="website" tabindex="-1" autocomplete="off"\/><\/label><\/div>/);
  assert.match(html, /var contactFormStartedAt = Date\.now\(\);/);
  assert.match(html, /website:\(document\.getElementById\('c-website'\)\|\|\{\}\)\.value\|\|''/);
  assert.match(html, /formStartedAt:contactFormStartedAt/);
  assert.match(html, /formElapsedMs:contactFormStartedPerf === null \? null : Math\.round\(window\.performance\.now\(\) - contactFormStartedPerf\)/, 'measured in the browser, so a wrong clock never looks fast');
  const n = normalizeContactRequest({ name: 'A', email: 'a@b.co', message: 'hello there', website: ' http://x ', formStartedAt: '1700000000000', formElapsedMs: 'abc' });
  assert.equal(n.website, 'http://x');
  assert.equal(n.formStartedAt, 1700000000000);
  assert.equal(n.formElapsedMs, null, 'not a number: unknown');
  assert.equal(normalizeContactRequest({}).formElapsedMs, null);
});

await check('a real person at 3 seconds or more passes like before', async () => {
  for (const elapsed of [3000, 42000, null]) {
    const db = fakeDb();
    const { calls, deps } = harness(db);
    const handler = await loadContactHandler(deps);
    const res = response();
    await handler(request({ formElapsedMs: elapsed }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.cases.length, 1);
    assert.equal(ownerMails(calls).length, 1, `owner emailed (${elapsed})`);
    assert.doesNotMatch(ownerMails(calls)[0].html, /Held|Check before/, 'no warning on a normal request');
    assert.equal(customerMails(calls).length, 1);
    assert.equal(db.tables.intake_risk_assessments[0].level, 'normal');
    assert.equal(calls.events[0].metadata.intake.ownerAlerted, true);
  }
});

await check('a filled hidden field or a 1-second send: saved, acknowledged, held without an owner email', async () => {
  for (const [label, over, code] of [['hidden field', { website: 'https://spam.example' }, 'honeypot_filled'], ['too fast', { formElapsedMs: 1100 }, 'bot_speed']]) {
    const db = fakeDb();
    const { calls, deps } = harness(db);
    const handler = await loadContactHandler(deps);
    const held = response();
    await handler(request(over), held);
    assert.equal(held.statusCode, 200, label);
    assert.equal(calls.cases.length, 1, `${label}: the case is saved, never dropped`);
    assert.equal(ownerMails(calls).length, 0, `${label}: no owner email`);
    assert.equal(customerMails(calls).length, 1, `${label}: the same acknowledgement`);
    const row = db.tables.intake_risk_assessments[0];
    assert.equal(row.level, 'hold');
    assert.equal(row.case_id, '11111111-2222-4333-8444-555555555555');
    assert.ok(row.signals.some((s) => s.code === code));
    const event = calls.events[0];
    assert.equal(event.eventType, 'notification_attempted');
    assert.match(event.note, /^Held for review, so no owner alert was sent\./);
    assert.deepEqual(event.metadata.owner, { ok: false, skipped: true, reason: 'held' });
    assert.equal(event.metadata.intake.ownerAlerted, false);
    assert.equal(event.metadata.intake.saved, true);
    // A bot learns nothing from the answer.
    const { calls: c2, deps: d2 } = harness(fakeDb());
    const normal = response();
    await (await loadContactHandler(d2))(request(), normal);
    assert.deepEqual(held.body, normal.body, `${label}: the same answer as a real request`);
    assert.equal(c2.cases.length, 1);
  }
});

await check('before migration 145: a held request still reaches the owner, with the reason', async () => {
  const db = fakeDb({ failRisk: { code: '42P01', message: 'relation "intake_risk_assessments" does not exist' } });
  const { calls, deps } = harness(db);
  const handler = await loadContactHandler(deps);
  const res = response();
  await handler(request({ website: 'filled' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(ownerMails(calls).length, 1, 'not hidden while it cannot be listed');
  assert.match(ownerMails(calls)[0].html, /Held: a hidden form field that only bots see was filled in\./);
  assert.match(ownerMails(calls)[0].html, /migration 145/);
  assert.equal(calls.events[0].metadata.intake.missing145, true);
  assert.equal(calls.events[0].metadata.intake.saved, false);
});

await check('a check that fails never loses a request; the switch turns it off', async () => {
  const { calls, deps } = harness(fakeDb(), { assess: async () => { throw new Error('should not be called'); } });
  process.env.INTAKE_RISK_ENABLED = 'false';
  try {
    const res = response();
    await (await loadContactHandler(deps))(request({ website: 'filled' }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(ownerMails(calls).length, 1, 'off: everything as before');
    assert.equal(calls.events[0].metadata.intake.checked, false);
  } finally {
    delete process.env.INTAKE_RISK_ENABLED;
  }
  const dead = { from() { throw new Error('database down'); } };
  const { calls: c2, deps: d2 } = harness(dead);
  const res2 = response();
  await (await loadContactHandler(d2))(request({ website: 'filled' }), res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(c2.cases.length, 1);
  assert.equal(ownerMails(c2).length, 1, 'the check could not be saved: the owner still hears');
});

// Review, 2026-12-19: ordinary payment questions ("Can I pay with Zelle?",
// "my husband will pay", a gift card, "return the extra") were hard holds:
// no owner email, while the customer was told we reply within one business
// day. A customer asking how to pay is a customer. Only the scam structures
// hold (scripts/test-intake-risk.mjs).
await check("a customer's payment question reaches the owner the same day, and the reply promise holds", async () => {
  const asks = [
    ['TV mount', 'Can I pay with Zelle or Venmo? Need my TV mounted Saturday.'],
    ['Dressers', "Do you take a personal check? I'd like two dressers assembled."],
    ['Bed frame', 'I have a gift card from you. Can I use it to book a bed frame assembly?'],
    ['Crib', 'My husband will pay when he gets home. Can you assemble a crib on Friday?'],
    ['Desk', 'If I overpay by mistake will you return the extra? Need a desk built.'],
  ];
  for (const [subject, message] of asks) {
    const db = fakeDb();
    const { calls, deps } = harness(db);
    const handler = await loadContactHandler(deps);
    const res = response();
    await handler(request({ subject, message }), res);
    assert.equal(res.statusCode, 200, subject);
    const row = db.tables.intake_risk_assessments[0];
    assert.ok(row && !['hold', 'block'].includes(row.level), `${subject}: ${row?.level} is not held`);
    assert.equal(ownerMails(calls).length, 1, `${subject}: the owner is emailed`);
    assert.equal(calls.events[0].metadata.intake.ownerAlerted, true, subject);
    assert.equal(customerMails(calls).length, 1, `${subject}: acknowledged`);
    assert.match(customerMails(calls)[0].html, /We'll reply, usually within one business day\./, `${subject}: and the promise is one the owner was told about`);
  }
});

await check('the order: block list, then the case, then the check, then the emails', () => {
  const src = read('api/contact.js');
  const at = (s) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
  assert.ok(at('checkContactBlock(sb, payload.email') < at('await createOperationCase'));
  assert.ok(at('await createOperationCase') < at('await assessAndRecordIntakeRisk('));
  assert.ok(at('await assessAndRecordIntakeRisk(') < at('const notificationResults = await Promise.allSettled'));
  assert.match(src, /const heldQuietly = riskSaved && \(risk\?\.level === 'hold' \|\| risk\?\.level === 'block'\);/);
  assert.match(src, /checkBlock: false,/, 'the block list is read once');
});

console.log(`\nContact form bot checks: ${passed} checks passed.`);

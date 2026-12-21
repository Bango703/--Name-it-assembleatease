#!/usr/bin/env node
// One owner alert when the AI stops working for everyone (api/_ai-outage.js).
//
// Before: only partner outreach told the owner the AI account was out of
// credit. AI assist (message suggestions, case reviews) failed on every item,
// every five minutes, in silence, and each failure used up one of the item's
// three tries, so nothing was written even after credit was added.
//
// Holds shut:
//   1. Out of credit and a rejected key are outages; busy, unreachable and
//      other errors are not (they retry on their own).
//   2. One email for the whole platform: the subject and body depend only on
//      the error, never on the job that hit it, so the send governor's
//      six-hour window (dedupeWindowMin 360) holds across partner outreach
//      and AI assist.
//   3. AI assist stops its AI work for the run at the first outage, and the
//      cron tells the owner; a draft that failed only because of the outage
//      keeps its try.
//   4. The quote agent (PR 2) does the same: one call, then no more drafts
//      that run, the try given back, and its cron sends the same email. Off
//      by its switch, its cron only logs "disabled".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { AI_OUTAGE_CODES, AI_OUTAGE_DEDUPE_MINUTES, isAiOutage, aiOutageEmail, notifyAiOutage } from '../api/_ai-outage.js';
import { AiAssistError, aiServiceError } from '../api/_ai-assist.js';
import { reviewCasesForClosing, runAiAssist, draftForMessage } from '../api/_ai-assist-runner.js';
import { createAiAssistCron } from '../api/cron/ai-assist.js';
import { prepareNotification } from '../api/_notification-policy.js';
import { runQuoteAgent } from '../api/_quote-agent.js';
import { createQuoteAgentCron } from '../api/cron/quote-agent.js';
import { agentDb, caseRow, contactFormLead, queueOf, ENABLED_ENV, NOW } from './lib/quote-agent-fixtures.mjs';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

const creditApiError = () => Anthropic.APIError.generate(400,
  { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, undefined, new Headers());
const credit = aiServiceError(creditApiError());
const authError = aiServiceError(Anthropic.APIError.generate(401, { error: { message: 'invalid x-api-key' } }, undefined, new Headers()));
const emptyAccount = () => {
  const calls = [];
  return { calls, beta: { messages: { create: async (params) => { calls.push(params); throw creditApiError(); } } } };
};

await check('which errors are outages', () => {
  assert.deepEqual([...AI_OUTAGE_CODES], ['AI_CREDIT_EXHAUSTED', 'AI_AUTH_FAILED']);
  assert.equal(credit.code, 'AI_CREDIT_EXHAUSTED');
  assert.equal(authError.code, 'AI_AUTH_FAILED');
  assert.equal(isAiOutage(credit), true);
  assert.equal(isAiOutage(authError), true);
  assert.equal(isAiOutage({ code: 'AI_CREDIT_EXHAUSTED' }), true, 'a plain { code } works');
  for (const code of ['AI_RATE_LIMITED', 'AI_API_ERROR', 'AI_UNREACHABLE', 'AI_NO_DECISION', 'AI_NOT_CONFIGURED', '', undefined]) {
    assert.equal(isAiOutage({ code }), false, String(code));
    assert.equal(aiOutageEmail({ code, message: 'x' }), null);
  }
  assert.equal(isAiOutage(null), false);
});

await check('the email: what stopped, what still runs, the one thing to do; once every six hours', () => {
  const mail = aiOutageEmail(credit);
  assert.equal(mail.subject, 'AI credit is used up');
  assert.deepEqual(mail.meta, { notificationType: 'ai_credit_exhausted', recipientType: 'owner', dedupeWindowMin: 360 });
  assert.equal(AI_OUTAGE_DEDUPE_MINUTES, 360);
  assert.match(mail.html, /credit balance is too low/, 'the service\'s own reason');
  assert.match(mail.html, /Emails already written still go out on schedule\./);
  assert.match(mail.html, /Message suggestions, automatic replies and AI case reviews stop\. Open cases stay open for you\./);
  assert.match(mail.html, /Plans &amp; Billing/);
  const key = aiOutageEmail(authError);
  assert.equal(key.subject, 'The AI key was rejected');
  assert.equal(key.meta.notificationType, 'ai_auth_failed');
  assert.equal(key.meta.dedupeWindowMin, 360);
  assert.match(key.html, /ANTHROPIC_API_KEY/);
  const hostile = aiOutageEmail(new AiAssistError('<script>x</script>', 'AI_AUTH_FAILED'));
  assert.doesNotMatch(hostile.html, /<script>/, 'the service text is escaped');
});

await check('caller-independent: the same email, and the same delivery key, from any job', async () => {
  // A second copy of the same failure (another request id, another job).
  const again = aiServiceError(creditApiError());
  again.requestId = 'req_other';
  assert.deepEqual(aiOutageEmail(again), aiOutageEmail(credit));
  // The runner hands the cron { code, message }; same email.
  assert.deepEqual(aiOutageEmail({ code: credit.code, message: credit.message }), aiOutageEmail(credit));
  // The send governor keys on the subject and body, so both jobs land on one key.
  const keys = [];
  const sb = { rpc: async (name, args) => { keys.push(args); return { data: { action: 'already_sent' }, error: null }; }, from() { throw new Error('no booking read expected'); } };
  const now = new Date('2026-12-19T15:00:00Z');
  for (const error of [credit, { code: credit.code, message: credit.message }]) {
    const mail = aiOutageEmail(error);
    await prepareNotification(sb, { channel: 'email', recipient: 'owner@example.com', subject: mail.subject, meta: mail.meta, payload: { kind: 'email', body: { to: 'owner@example.com', subject: mail.subject, html: mail.html } }, now });
  }
  assert.equal(keys.length, 2);
  assert.equal(keys[0].p_key, keys[1].p_key);
  assert.equal(keys[0].p_dedupe_minutes, 360);
  // Both jobs send it from here, and nowhere keeps its own copy.
  assert.match(read('api/cron/partner-outreach.js'), /await notifyAiOutage\(aiOutage, \{ notify \}\);/);
  assert.match(read('api/cron/partner-outreach.js'), /if \(isAiOutage\(error\)\) \{ aiOutage = error; break; \}/);
  assert.doesNotMatch(read('api/cron/partner-outreach.js'), /AI credit is used up|ai_credit_exhausted/);
  assert.doesNotMatch(read('api/cron/partner-outreach.js'), /aiOutOfCredit/, 'one name for the outage in the whole handler');
  assert.match(read('api/cron/ai-assist.js'), /if \(summary\.aiOutage\) await tell\(summary\.aiOutage\);/);
  // notify never throws through.
  assert.deepEqual(await notifyAiOutage(credit, { notify: async () => { throw new Error('mail down'); } }), { notified: false, reason: 'mail down' });
  assert.deepEqual(await notifyAiOutage({ code: 'AI_RATE_LIMITED' }, { notify: async () => { throw new Error('not called'); } }), { notified: false, reason: 'Not an outage.' });
});

// A database that answers every chain with the rows given, and records writes.
function anyDb(rows = {}) {
  const writes = [];
  const make = (table) => {
    let op = null;
    let payload = null;
    const result = () => {
      if (op === 'insert') return { data: { id: `${table}-new`, attempts: rows.__attempts || 1, status: 'pending', ...payload }, error: null };
      return { data: rows[table] || [], error: null };
    };
    const q = new Proxy(function () {}, {
      get(_, prop) {
        if (prop === 'then') return (res, rej) => Promise.resolve(result()).then(res, rej);
        if (prop === 'insert' || prop === 'update') return (p) => { op = prop; payload = p; writes.push({ table, op, payload: p }); return q; };
        if (prop === 'single' || prop === 'maybeSingle') {
          return () => Promise.resolve(op === 'insert' ? result() : { data: op === 'update' ? null : (rows[table] || [])[0] || null, error: null });
        }
        return () => q;
      },
    });
    return q;
  };
  return { writes, rpc: async () => ({ data: [], error: null }), from: (table) => make(table) };
}

await check('AI assist stops at the first outage and says so; the cron tells the owner', async () => {
  const now = Date.now();
  const phoneCase = (id) => ({ id, case_ref: `AAE-AI-${id}`, status: 'open', case_type: 'support', severity: 'normal', source: 'system', booking_id: null, subject: 'Scheduling help', description: 'Wants to know if Saturday is open', customer_phone: '+15125550100', created_by_type: 'system', created_at: new Date(now - 3 * 86400000).toISOString() });
  let researched = 0;
  const research = async () => { researched += 1; throw credit; };
  const db = anyDb({ operations_cases: [phoneCase('1'), phoneCase('2')] });
  const closing = await reviewCasesForClosing(db, { client: {}, research, now, limit: 5, spamContext: async () => ({ risk: null, ownerSpamBefore: false }), ownerAddress: 'owner@example.com' });
  assert.equal(researched, 1, 'the second case is not tried against an empty account');
  assert.equal(closing.aiOutage.code, 'AI_CREDIT_EXHAUSTED');

  // The whole run, with the real researcher and an empty account.
  const client = emptyAccount();
  const summary = await runAiAssist(anyDb({ operations_cases: [phoneCase('1'), phoneCase('2')] }), { env: { ANTHROPIC_API_KEY: 'k' }, client });
  assert.equal(client.calls.length, 1, 'one call, then no more this run');
  assert.equal(summary.aiOutage.code, 'AI_CREDIT_EXHAUSTED');
  assert.match(summary.aiOutage.message, /credit balance is too low/);

  // The cron.
  process.env.CRON_SECRET = 'cron-test';
  try {
    const told = [];
    const logs = [];
    const res = () => ({ statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
    const req = { headers: { authorization: 'Bearer cron-test' } };
    const base = { drafted: 0, autoSent: 0, reconciled: 0, casesReviewed: 0, casesClosed: 0, failed: 1, errors: ['x'] };
    const handler = createAiAssistCron({ getSb: () => ({}), run: async () => ({ ...base, aiOutage: { code: credit.code, message: credit.message } }), log: async (...a) => { logs.push(a); }, notify: async (m) => { told.push(m); return { ok: true }; } });
    const out = res();
    await handler(req, out);
    assert.equal(out.statusCode, 200);
    assert.equal(told.length, 1);
    assert.deepEqual(told[0], aiOutageEmail(credit), 'the same email partner outreach sends');
    const quiet = createAiAssistCron({ getSb: () => ({}), run: async () => ({ ...base }), log: async () => {}, notify: async (m) => { told.push(m); } });
    await quiet(req, res());
    assert.equal(told.length, 1, 'no outage, no email');
    const thrown = createAiAssistCron({ getSb: () => ({}), run: async () => { throw authError; }, log: async () => {}, notify: async (m) => { told.push(m); } });
    const failed = res();
    await thrown(req, failed);
    assert.equal(failed.statusCode, 500);
    assert.equal(told.at(-1).subject, 'The AI key was rejected');
    const denied = res();
    await handler({ headers: {} }, denied);
    assert.equal(denied.statusCode, 401);
  } finally {
    delete process.env.CRON_SECRET;
  }
});

await check('a draft that failed because of the outage keeps its try; any other failure uses one', async () => {
  const message = { id: 'm1', booking_id: 'b1', sender: 'customer', body: 'When does my pro arrive?', created_at: new Date().toISOString() };
  // A draft on its second try (attempts 2) when the account runs dry.
  const db = anyDb({ bookings: [], messages: [], __attempts: 2 });
  const failed = await draftForMessage(db, { message, audience: 'customer' }, { client: emptyAccount() });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error_code, 'AI_CREDIT_EXHAUSTED');
  const save = db.writes.filter((w) => w.table === 'ai_assist_drafts' && w.op === 'update').at(-1).payload;
  assert.equal(save.status, 'failed');
  assert.equal(save.attempts, 1, 'the try is given back (the database keeps attempts at 1 or more)');
  const first = anyDb({ bookings: [], messages: [] });
  await draftForMessage(first, { message, audience: 'customer' }, { client: emptyAccount() });
  assert.equal(first.writes.filter((w) => w.table === 'ai_assist_drafts' && w.op === 'update').at(-1).payload.attempts, 1, 'never below 1 (the CHECK is 1 to 10)');
  const db2 = anyDb({ bookings: [], messages: [] });
  const busy = { beta: { messages: { create: async () => { throw Anthropic.APIError.generate(500, { error: { message: 'overloaded' } }, undefined, new Headers()); } } } };
  const other = await draftForMessage(db2, { message, audience: 'customer' }, { client: busy });
  assert.equal(other.error_code, 'AI_API_ERROR');
  const save2 = db2.writes.filter((w) => w.table === 'ai_assist_drafts' && w.op === 'update').at(-1).payload;
  assert.equal('attempts' in save2, false, 'an ordinary failure counts');
});

await check('the quote agent: an outage stops its drafts, keeps the try, and its cron tells the owner', async () => {
  // The outage email names what stops, the quote agent included.
  assert.match(aiOutageEmail(credit).html, /The quote agent prepares no new drafts\. Every request stays on the Leads board with its reply deadline\./);
  assert.match(aiOutageEmail(authError).html, /The quote agent prepares no new drafts\./);

  // Two requests waiting, an empty account: one call, then no more this run.
  const second = '44444444-4444-4444-8444-444444444444';
  const sb = agentDb({ tables: { operations_cases: [caseRow(), caseRow({ id: second, case_ref: 'AAE-CS-TEST-0002' })] } });
  const client = emptyAccount();
  const summary = await runQuoteAgent(sb, {
    env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }),
    loadQueue: queueOf(contactFormLead(), contactFormLead({ key: `case:${second}`, caseId: second, ref: 'AAE-CS-TEST-0002' })),
  });
  assert.equal(client.calls.length, 1, 'the second request is not tried against an empty account');
  assert.equal(summary.aiOutage.code, 'AI_CREDIT_EXHAUSTED');
  assert.match(summary.aiOutage.message, /credit balance is too low/);
  const [row] = sb.db.ai_quote_proposals;
  assert.deepEqual([row.error_code, row.attempts], ['AI_CREDIT_EXHAUSTED', 1], 'the try is given back');
  assert.equal(sb.db.ai_quote_proposals.length, 1);

  process.env.CRON_SECRET = 'cron-test';
  try {
    const told = [];
    const logs = [];
    const res = () => ({ statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
    const req = { headers: { authorization: 'Bearer cron-test' } };
    const base = { enabled: true, paused: false, missing145: false, riskChecked: 0, triaged: 0, drafted: 0, superseded: 0, failed: 1, errors: ['x'], budgetStopped: null };
    const handler = createQuoteAgentCron({ getSb: () => ({}), run: async () => ({ ...base, aiOutage: { code: credit.code, message: credit.message } }), log: async (...a) => { logs.push(a); }, notify: async (m) => { told.push(m); return { ok: true }; } });
    const out = res();
    await handler(req, out);
    assert.equal(out.statusCode, 200);
    assert.equal(told.length, 1);
    assert.deepEqual(told[0], aiOutageEmail(credit), 'the same email AI assist and partner outreach send');
    assert.equal(logs[0][0], 'quote-agent');
    const thrown = createQuoteAgentCron({ getSb: () => ({}), run: async () => { throw authError; }, log: async () => {}, notify: async (m) => { told.push(m); } });
    const failed = res();
    await thrown(req, failed);
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.error, 'The quote agent run failed. The reason is in the cron log.');
    assert.equal(told.at(-1).subject, 'The AI key was rejected');
    const denied = res();
    await handler({ headers: { authorization: 'Bearer wrong' } }, denied);
    assert.equal(denied.statusCode, 401);

    // Off by its switch: the real sweep, which only logs "disabled" and calls nothing.
    const offLogs = [];
    const off = createQuoteAgentCron({ getSb: () => agentDb(), env: {}, log: async (...a) => { offLogs.push(a); }, notify: async (m) => { told.push(m); } });
    const offOut = res();
    await off(req, offOut);
    assert.equal(offOut.statusCode, 200);
    assert.equal(offOut.body.enabled, false);
    assert.deepEqual(offLogs, [['quote-agent', { status: 'ok', records: 0, errorText: 'disabled: QUOTE_AGENT_ENABLED is not true.', duration: offLogs[0][1].duration }]]);
  } finally {
    delete process.env.CRON_SECRET;
  }
});

console.log(`\nAI outage alert: ${passed} checks passed.`);

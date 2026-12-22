#!/usr/bin/env node
// What the AI costs, and the quote agent's limits (api/_ai-cost.js, design
// 2026-12-19 section 7 "Cost" and 8.3; migration 145 table ai_runs; PR 2).
//
// Holds shut:
//   1. The price math: Opus 5.5 at $4 in / $20 out, 5-minute cache writes at
//      $5 and 1-hour at $8, cache reads at $0.20, web searches at $10 per
//      1,000; a server-side fallback attempt priced at the model that
//      answered; a model the table does not know priced at the dearest row
//      and flagged, never at zero.
//   2. One ai_runs row per run: started 'running', rewritten with running
//      totals, closed with its outcome. A search that carried personal data is
//      stored as the private marker. Before migration 145 recording turns
//      itself off and the model call still goes ahead.
//   3. meteredClient: one run per piece of work; a failed call closes the run.
//   4. Limits: the per-run cap stops issuing turns (AI_BUDGET, final: the
//      same research would cost the same again, so it is never retried on its
//      own); every research request carries top-level automatic caching, so
//      later turns re-read the history from the cache;
//      the day's budget (America/Chicago) stops the model for the day with one
//      owner email keyed by the day, and a run that crosses it gives its try
//      back; unknown spend counts as used up; at most 5 web searches per lead.
//   5. Every model call in api/ is metered, or named on the not-yet-metered
//      list that backlog AI-RUNS-COVERAGE tracks.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  usageCost, priceFor, dollarsFromMicrousd, AiRun, startAiRun, meteredClient, quoteAgentBudget, chicagoDayStart, chicagoMonthStart,
  spentTodayMicrousd, searchesUsedForLead, budgetReachedEmail, runStatusForError, MODEL_PRICES, WEB_SEARCH_MICROUSD, PRICE_TABLE_VERSION,
} from '../api/_ai-cost.js';
import { researchAndDecide } from '../api/_ai-agent.js';
import { runQuoteAgent, failureText, RETRY_DELAYS_MIN, GIVE_BACK_DELAY_MIN } from '../api/_quote-agent.js';
import { createFakeSupabase } from './lib/fake-supabase.mjs';
import {
  agentDb, scriptedClient, x16Script, contactFormLead, queueOf, response, toolUse, serverSearch, ENABLED_ENV, NOW, CASE_ID,
} from './lib/quote-agent-fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }
const MIN = 60 * 1000;
const iso = (t) => new Date(t).toISOString();

await check('the price math: Opus 5.5 rates, both cache writes, searches, fallback attempts, unknown models', () => {
  assert.deepEqual({ ...MODEL_PRICES['claude-opus-5-5'] }, { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 });
  assert.equal(WEB_SEARCH_MICROUSD, 10000);
  assert.equal(PRICE_TABLE_VERSION, '2026-11');
  assert.equal(priceFor('claude-opus-5-5').key, 'claude-opus-5-5');
  assert.equal(priceFor('claude-opus-5').key, 'claude-opus-5', 'Opus 5 is not priced as Opus 5.5, nor the reverse');

  const one = usageCost({
    model: 'claude-opus-5-5',
    usage: {
      input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 800, cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 300 },
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 3 },
    },
  });
  // 1000x4 + 200x20 + 500x5 + 300x8 + 2000x0.2 + 2 searches x 10,000; fetches cost only their tokens.
  assert.equal(one.costMicrousd, 4000 + 4000 + 2500 + 2400 + 400 + 20000);
  assert.deepEqual([one.inputTokens, one.outputTokens, one.cacheWriteTokens, one.cacheReadTokens, one.webSearchRequests, one.webFetchRequests], [1000, 200, 800, 2000, 2, 3]);
  assert.equal(one.fallbackServed, false);

  const fell = usageCost({
    model: 'claude-opus-5',
    usage: {
      input_tokens: 1000, output_tokens: 100,
      iterations: [
        { type: 'message', model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 0 },
        { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 1000, output_tokens: 100 },
      ],
    },
  });
  assert.equal(fell.costMicrousd, 1000 * 4 + (1000 * 5 + 100 * 25), 'each attempt at its own model\'s rates');
  assert.equal(fell.inputTokens, 2000);
  assert.equal(fell.fallbackServed, true);

  const unknown = usageCost({ model: 'claude-future-9', usage: { input_tokens: 1000, output_tokens: 100 } });
  const dearest = Math.max(...Object.values(MODEL_PRICES).map((p) => p.output));
  assert.ok(unknown.costMicrousd >= 100 * dearest, 'never priced at zero');
  assert.deepEqual(unknown.unknownModels, ['claude-future-9']);
  assert.equal(dollarsFromMicrousd(1_500_000), '$1.50');
  assert.equal(dollarsFromMicrousd(null), '$0.00');
});

await check('one ai_runs row per run: running, rewritten with totals, closed; a private search is never stored', async () => {
  const sb = createFakeSupabase({ tables: { ai_runs: [] } });
  let t = NOW;
  const run = await startAiRun(sb, { agent: 'quote_agent', step: 'research', caseId: CASE_ID, modelRequested: 'claude-opus-5-5', effort: 'high', now: () => t });
  assert.equal(sb.db.ai_runs.length, 1);
  let row = sb.db.ai_runs[0];
  assert.equal(row.id, run.id);
  assert.deepEqual([row.status, row.agent, row.step, row.case_id, row.model_requested, row.effort, row.price_table_version, row.started_at], ['running', 'quote_agent', 'research', CASE_ID, 'claude-opus-5-5', 'high', '2026-11', iso(NOW)]);
  run.scrubQuery = (q) => (/Rivera/.test(q) ? 'A search with personal details (not stored).' : q);
  const searched = { server_tool_use: { web_search_requests: 1 } };
  await run.record(response({ stop_reason: 'pause_turn', content: serverSearch('treadmill assembly price'), usage: searched }));
  await run.record(response({ stop_reason: 'tool_use', content: serverSearch('Sam Rivera treadmill'), usage: searched }));
  await run.record(response({ model: 'claude-future-9', stop_reason: 'tool_use', content: [toolUse('look')] }));
  row = sb.db.ai_runs[0];
  assert.equal(row.status, 'running');
  assert.equal(row.turns, 3);
  assert.deepEqual(row.search_queries, ['treadmill assembly price', 'A search with personal details (not stored).']);
  assert.ok(row.privacy_flags.some((f) => f.code === 'model_not_in_price_table' && f.detail === 'claude-future-9'));
  t += 2500;
  await run.finish({ status: 'ok' });
  row = sb.db.ai_runs[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.duration_ms, 2500);
  assert.equal(row.finished_at, iso(NOW + 2500));
  assert.equal(row.web_search_requests, 2);
  assert.equal(row.input_tokens, 3000);
  assert.equal(row.cost_microusd, run.costMicrousd);
  await run.finish({ status: 'failed' });
  assert.equal(sb.db.ai_runs[0].status, 'ok', 'a run closes once');
  assert.equal(sb.db.ai_runs.length, 1, 'one row for the whole run');

  const odd = new AiRun({ sb: null, agent: 'someone_else', effort: 'extreme' });
  assert.equal(odd.agent, 'ai_assist');
  assert.equal(odd.effort, null);
  await odd.finish({ status: 'running' });
  assert.equal(odd.status, 'failed', 'a run is never closed as running');
  assert.deepEqual(['AI_REFUSED', 'AI_DECLINED', 'AI_NO_DECISION', 'AI_BUDGET', 'AI_TIMEOUT', 'AI_PRIVACY'].map(runStatusForError), ['refused', 'refused', 'no_decision', 'budget_stopped', 'timeout', 'failed']);
});

await check('before migration 145 nothing is recorded and the model call still goes ahead', async () => {
  const sb = agentDb({ missing145: true });
  const run = await startAiRun(sb, { agent: 'quote_agent', step: 'research' });
  assert.equal(run.recording, false);
  assert.equal(run.missing145, true);
  assert.equal(run.note, 'Migration 145 is not applied, so AI spend is not recorded.');
  const cost = await run.record(response());
  assert.equal(cost.costMicrousd, 8000);
  assert.equal(run.costMicrousd, 8000, 'the meter still counts, so the per-run cap still works');

  const decided = scriptedClient([response({ stop_reason: 'tool_use', content: [toolUse('submit_test', { ok: true })] })]);
  const metered = meteredClient(decided, sb, { agent: 'case_review', step: 'close_review' });
  const decisionTool = { name: 'submit_test', description: 'x', input_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } };
  const result = await researchAndDecide({ client: metered, sb, task: 't', decisionTool, tools: [], runTool: async () => '', system: 's' });
  assert.equal(result.decision.ok, true);
  assert.equal(metered.aiRun.missing145, true);

  const broken = createFakeSupabase({ tables: { ai_runs: [] }, failOn: { ai_runs: { insert: { code: 'XX000', message: 'disk full' } } } });
  const r2 = await startAiRun(broken, { agent: 'quote_agent', step: 'research' });
  assert.equal(r2.recording, false);
  assert.equal(r2.missing145, false);
  assert.match(r2.note, /could not be recorded: disk full/);
  await r2.record(response());
  await r2.finish({ status: 'ok' });
});

await check('meteredClient: one run per piece of work; a failed call closes the run and is rethrown', async () => {
  assert.equal(meteredClient(null, null), null, 'a missing client stays missing');
  const sb = createFakeSupabase({ tables: { ai_runs: [] } });
  const plain = scriptedClient([response({ content: [{ type: 'text', text: '{}' }] })]);
  const m = meteredClient(plain, sb, { agent: 'ai_assist', step: 'message_reply', bookingId: 'booking-1' });
  assert.equal(meteredClient(m, sb), m, 'never metered twice');
  await m.beta.messages.create({ model: 'claude-opus-5-5', output_config: { effort: 'medium' }, messages: [] });
  let row = sb.db.ai_runs[0];
  assert.deepEqual([row.agent, row.step, row.booking_id, row.effort, row.model_requested, row.status, row.turns], ['ai_assist', 'message_reply', 'booking-1', 'medium', 'claude-opus-5-5', 'ok', 1]);

  const refusing = meteredClient(scriptedClient([response({ stop_reason: 'refusal' })]), sb, { agent: 'ai_assist', step: 'case_summary' });
  await refusing.beta.messages.create({ model: 'claude-opus-5-5', messages: [] });
  assert.equal(sb.db.ai_runs[1].status, 'refused');

  const looping = meteredClient(scriptedClient([response({ stop_reason: 'tool_use', content: [toolUse('look')] })]), sb, { agent: 'case_review', step: 'close_review' });
  await looping.beta.messages.create({ model: 'claude-opus-5-5', tools: [{ name: 'look' }], messages: [] });
  assert.equal(sb.db.ai_runs[2].status, 'running', 'a tool loop stays open until the loop closes it');

  const outage = Object.assign(new Error('Service unavailable'), { status: 503 });
  const failing = meteredClient(scriptedClient([outage]), sb, { agent: 'ai_assist', step: 'text_reply' });
  await assert.rejects(failing.beta.messages.create({ model: 'claude-opus-5-5', messages: [] }), (e) => e === outage);
  row = sb.db.ai_runs[3];
  assert.deepEqual([row.status, row.error_code], ['failed', 'HTTP_503']);
});

await check('the caps: $1.50 a run, $5.00 a day, 5 searches a lead; the day is America/Chicago', () => {
  const caps = quoteAgentBudget({});
  assert.deepEqual([caps.runCapCents, caps.dailyCapCents, caps.searchesPerLead], [150, 500, 5]);
  assert.equal(caps.runCapMicrousd, 1_500_000);
  assert.equal(quoteAgentBudget({ QUOTE_AGENT_DAILY_BUDGET_CENTS: 'lots' }).dailyCapCents, 500, 'a bad value keeps the default');
  assert.equal(quoteAgentBudget({ QUOTE_AGENT_RUN_CAP_CENTS: '0' }).runCapCents, 150, 'zero is not a cap');
  // 2026-12-21 18:00Z is noon in Chicago (CST, UTC-6): the day began at 06:00Z.
  assert.equal(iso(chicagoDayStart(NOW)), '2026-12-21T06:00:00.000Z');
  assert.equal(iso(chicagoMonthStart(NOW)), '2026-12-01T06:00:00.000Z');
  assert.equal(iso(chicagoDayStart(Date.parse('2026-07-04T03:00:00Z'))), '2026-07-03T05:00:00.000Z', 'CDT');
  const a = budgetReachedEmail({ spentMicrousd: 5_010_000, capMicrousd: 5_000_000, now: NOW });
  const b = budgetReachedEmail({ spentMicrousd: 5_010_000, capMicrousd: 5_000_000, now: Date.parse('2026-12-22T03:00:00Z') });
  const c = budgetReachedEmail({ spentMicrousd: 5_010_000, capMicrousd: 5_000_000, now: Date.parse('2026-12-22T07:00:00Z') });
  assert.equal(a.meta.notificationKey, 'quote-agent-budget:2026-12-21');
  assert.equal(b.meta.notificationKey, a.meta.notificationKey, '9 PM in Chicago is still the same day');
  assert.equal(c.meta.notificationKey, 'quote-agent-budget:2026-12-22');
  assert.equal(a.meta.recipientType, 'owner');
  assert.equal(a.meta.dedupeWindowMin, 1440);
  assert.match(a.html, /\$5\.01 of its \$5\.00/);
  assert.doesNotMatch(a.html, /\b(error|stack|undefined|null)\b/i);
});

await check('the per-run cap stops issuing turns; the draft is final, never retried on its own', async () => {
  const sb = agentDb();
  const client = scriptedClient(x16Script());
  const s = await runQuoteAgent(sb, { env: { ...ENABLED_ENV, QUOTE_AGENT_RUN_CAP_CENTS: '1' }, client, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(s.failed, 1, JSON.stringify(s));
  assert.equal(client.calls.length, 1, 'no turn after the cap');
  const run = sb.db.ai_runs[0];
  assert.deepEqual([run.status, run.error_code, run.cost_microusd], ['budget_stopped', 'AI_BUDGET', 18000]);
  const row = sb.db.ai_quote_proposals[0];
  assert.deepEqual([row.status, row.error_code, row.attempts], ['failed', 'AI_BUDGET', 1]);
  assert.equal(row.next_attempt_at, null, 'a draft over its cap is final: the same research would cost the same again');
  assert.equal(row.error_text, failureText('AI_BUDGET'));
  assert.equal(s.budgetStopped, null, 'one draft over its cap does not stop the day');
  // A later sweep does not try it again.
  const later = await runQuoteAgent(sb, { env: { ...ENABLED_ENV, QUOTE_AGENT_RUN_CAP_CENTS: '1' }, client, now: NOW + 60 * MIN, clock: () => NOW + 60 * MIN, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(client.calls.length, 1);
  assert.ok(later.skipped.some((k) => k.reason === 'The agent could not prepare this.'));
});

await check('caching: every research request carries top-level automatic caching beside the system breakpoint', async () => {
  const sb = agentDb();
  const client = scriptedClient(x16Script());
  await runQuoteAgent(sb, { env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(client.calls.length, 3);
  for (const { params } of client.calls) {
    assert.deepEqual(params.cache_control, { type: 'ephemeral' }, 'top-level automatic caching');
    assert.deepEqual(params.system[0].cache_control, { type: 'ephemeral' }, 'the system breakpoint');
    // At most four breakpoints in one request (the API's limit).
    const marks = JSON.stringify(params).match(/"cache_control"/g) || [];
    assert.ok(marks.length <= 4, `${marks.length} breakpoints`);
  }
  // The tool list is the same on every turn (a change would invalidate the cache and the thinking blocks).
  const tools = client.calls.map((c) => JSON.stringify(c.params.tools));
  assert.ok(tools.every((x) => x === tools[0]));
});

await check('the day\'s budget: no model call once used, one email keyed by the day; a crossing run gives its try back', async () => {
  const today = (cost, extra = {}) => ({ id: `run-${cost}-${Math.random()}`, agent: 'quote_agent', status: 'ok', cost_microusd: cost, web_search_requests: 0, started_at: iso(NOW - 60 * MIN), ...extra });
  const spentDb = agentDb({ tables: { ai_runs: [
    today(4_000_000),
    today(1_000_000, { agent: 'intake_risk' }),
    today(9_000_000, { started_at: iso(Date.parse('2026-12-21T05:00:00Z')) }), // 11 PM yesterday in Chicago
    today(9_000_000, { agent: 'ai_assist' }), // not the quote agent's budget
  ] } });
  const spent = await spentTodayMicrousd(spentDb, { now: NOW });
  assert.deepEqual([spent.microusd, spent.known], [5_000_000, true]);
  const client = scriptedClient(x16Script());
  const mails = [];
  const s = await runQuoteAgent(spentDb, { env: ENABLED_ENV, client, now: NOW, clock: () => NOW, notify: async (m) => { mails.push(m); return { ok: true }; }, loadQueue: queueOf(contactFormLead()) });
  assert.equal(client.calls.length, 0);
  assert.equal(s.budgetStopped, 'The day\'s AI budget is used.');
  assert.equal(spentDb.db.ai_quote_proposals.length, 0, 'nothing claimed');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].meta.notificationKey, 'quote-agent-budget:2026-12-21');
  assert.equal(mails[0].subject, 'Quote agent paused for today: AI budget used');

  // 4.99 spent: the run starts, crosses the line after its first turn, and gives the try back.
  const nearDb = agentDb({ tables: { ai_runs: [today(4_990_000)] } });
  const c2 = scriptedClient(x16Script());
  const s2 = await runQuoteAgent(nearDb, { env: ENABLED_ENV, client: c2, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(c2.calls.length, 1);
  assert.equal(s2.budgetStopped, 'The day\'s AI budget is used.');
  const row = nearDb.db.ai_quote_proposals[0];
  assert.equal(row.error_code, 'AI_DAILY_BUDGET');
  assert.equal(Date.parse(row.next_attempt_at), NOW + GIVE_BACK_DELAY_MIN * MIN);
  assert.equal(row.error_text, 'The day\'s AI budget is used. The agent tries again later.');

  // Spend that cannot be read counts as used up.
  const unreadable = agentDb({ failOn: { ai_runs: { select: { code: 'XX000', message: 'timeout' } } } });
  const c3 = scriptedClient(x16Script());
  const s3 = await runQuoteAgent(unreadable, { env: ENABLED_ENV, client: c3, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
  assert.equal(c3.calls.length, 0);
  assert.equal(s3.budgetStopped, 'Today\'s AI spend could not be read.');
});

await check('at most five web searches per lead, counted from the quote agent\'s own runs', async () => {
  const past = (searches, extra = {}) => ({ id: `past-${searches}-${Math.random()}`, agent: 'quote_agent', case_id: CASE_ID, status: 'failed', cost_microusd: 0, web_search_requests: searches, started_at: iso(NOW - 3 * 86400000), ...extra });
  const toolsFor = async (rows, env = ENABLED_ENV) => {
    const client = scriptedClient(x16Script());
    await runQuoteAgent(agentDb({ tables: { ai_runs: rows } }), { env, client, now: NOW, clock: () => NOW, notify: async () => ({ ok: true }), loadQueue: queueOf(contactFormLead()) });
    return client.calls[0].params.tools;
  };
  const fresh = await toolsFor([]);
  assert.equal(fresh.find((t) => t.name === 'web_search').max_uses, 5);
  assert.equal(fresh.find((t) => t.name === 'web_search').type, 'web_search_20260318');
  assert.equal(fresh.find((t) => t.name === 'web_fetch').type, 'web_fetch_20260318');
  const three = await toolsFor([past(2), past(1), past(9, { agent: 'ai_assist' })]);
  assert.equal(three.find((t) => t.name === 'web_search').max_uses, 2);
  const used = await toolsFor([past(5)]);
  assert.equal(used.find((t) => t.name === 'web_search'), undefined, 'no search tool once five are used');
  assert.ok(used.find((t) => t.name === 'web_fetch'), 'the request\'s own pages can still be opened');
  const off = await toolsFor([], { ...ENABLED_ENV, QUOTE_AGENT_WEB_RESEARCH: 'false' });
  assert.equal(off.filter((t) => t.type).length, 0, 'no web tools when web research is off');
  const unknown = await searchesUsedForLead(createFakeSupabase({ tables: {}, failOn: { ai_runs: { select: { code: 'XX000', message: 'x' } } } }), { caseId: CASE_ID });
  assert.deepEqual(unknown, { used: 5, known: false }, 'unknown counts as the whole allowance');
});

// Every place in api/ that calls the model. Metered ones are checked for their
// meter; the rest are named here until backlog AI-RUNS-COVERAGE meters them.
const METERED = Object.freeze({
  'api/_ai-agent.js': [/if \(records\) await meter\.record\(response\);/, /await meter\.finish\(/],
  'api/_quote-agent.js': [/await run\?\.record\(response\);/, /new AiRun\(\{ sb, agent: 'quote_agent', step: 'research'/, /new AiRun\(\{ sb, agent: 'intake_risk', step: 'triage'/],
  // Reached only through api/_ai-assist-runner.js, which wraps every client it passes in meteredClient.
  'api/_ai-assist.js': [],
});
const NOT_YET_METERED = Object.freeze([
  'api/chat.js', 'api/cron/auto-blog.js', 'api/owner/monitor.js', 'api/_call-summary.js', 'api/_content-kit.js', 'api/_outreach-ai.js',
]);

function jsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...jsFiles(p));
    else if (/\.(m?js)$/.test(name)) out.push(p);
  }
  return out;
}
const read = (rel) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

await check('every model call in api/ is metered or named on the AI-RUNS-COVERAGE list', () => {
  const callers = jsFiles(join(root, 'api'))
    .map((file) => file.slice(root.length).replace(/\\/g, '/').replace(/^\//, ''))
    .filter((rel) => rel !== 'api/_ai-cost.js')
    .filter((rel) => /\.messages\.(create|stream)\(|api\.anthropic\.com\/v1\/messages/.test(read(rel)));
  const unlisted = callers.filter((rel) => !(rel in METERED) && !NOT_YET_METERED.includes(rel));
  assert.deepEqual(unlisted, [], 'a new model call must be metered (meteredClient or AiRun) or added to the list and the backlog');
  for (const [rel, markers] of Object.entries(METERED)) {
    const src = read(rel);
    for (const marker of markers) assert.match(src, marker, `${rel} records its spend`);
  }
  const runner = read('api/_ai-assist-runner.js');
  for (const step of ['message_reply', 'text_reply', 'case_summary']) {
    assert.match(runner, new RegExp(`const client = meteredClient\\(baseClient, sb, \\{ agent: 'ai_assist', step: '${step}'`), `the ${step} call is metered`);
  }
  assert.match(runner, /const metered = meteredClient\(client, sb, \{ agent: 'case_review', step: 'close_review'/);
  // Advise mode (high, critical and never-close cases) is a model call of its own.
  assert.match(runner, /const metered = meteredClient\(client, sb, \{ agent: 'case_review', step: 'advise'/);
  assert.match(runner, /await advise\(\{ client: metered,/, 'the advice call gets the metered client');
  for (const rel of ['api/_ai-agent.js', 'api/_ai-assist-runner.js', 'api/owner/ai-assist.js', 'api/owner/cases.js']) {
    assert.doesNotMatch(read(rel).replace(/^\s*\/\/.*$/gm, ''), /\bassess(Message|Case)\(\{ client: (?!client\b)/, `${rel} passes only the metered client`);
  }
  const importers = jsFiles(join(root, 'api')).filter((f) => /\bassess(Message|Case)\b/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(root.length).replace(/\\/g, '/').replace(/^\//, ''));
  assert.deepEqual(importers.sort(), ['api/_ai-assist-runner.js', 'api/_ai-assist.js'], 'the assist calls are reached only through the runner');
  for (const rel of NOT_YET_METERED) {
    const src = read(rel);
    assert.match(src, /\.messages\.(create|stream)\(/, `${rel} still calls the model (drop it from the list if not)`);
    assert.doesNotMatch(src, /meteredClient|new AiRun|startAiRun/, `${rel} is metered now: move it to METERED and close it on AI-RUNS-COVERAGE`);
  }
  const backlog = read('business-artifacts/backlog.md');
  assert.match(backlog, /AI-RUNS-COVERAGE/, 'the not-yet-metered list is tracked');
});

console.log(`\nAI cost accounting: ${passed} checks passed.`);

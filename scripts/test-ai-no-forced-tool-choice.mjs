#!/usr/bin/env node
// The research loop's rules (api/_ai-agent.js researchAndDecide; design
// 2026-12-19 section 7 "Loop rules"; PR 2).
//
// Claude Opus 5.5 returns 400 for a forced tool_choice ('tool' or 'any'). The
// case-close reviews forced one on their last turn: every review that reached
// it would have failed. Holds shut:
//   1. No forced tool_choice anywhere in api/.
//   2. The last turn adds a mid-conversation system message, after a user
//      message, and only on the last turn.
//   3. History is append-only: each response goes back unchanged, thinking
//      and server tool blocks included.
//   4. pause_turn: appended and resumed, at most 5 times, inside the turn cap
//      of 10.
//   5. Every client tool call gets a tool_result; an unknown tool an error one.
//   6. refusal -> AI_REFUSED, max_tokens -> AI_INCOMPLETE, no decision ->
//      AI_NO_DECISION.
//   7. Web tool errors (HTTP 200, inside the result) are recorded; retrieved
//      URLs and queries are returned.
//   8. A server-side fallback: the model that answered is recorded, and the
//      blocks before a mid-output fallback boundary are echoed as the API
//      requires; a code-execution container is reused.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  researchAndDecide, lastTurnNotice, echoContent, webToolEvidence, MAX_TURNS, MAX_PAUSE_RESUMES, FALLBACK_BETA,
} from '../api/_ai-agent.js';
import { response, toolUse, serverSearch, serverFetch, serverError, scriptedClient } from './lib/quote-agent-fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

const decisionTool = { name: 'submit_test', description: 'x', input_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } };
const tools = [{ name: 'look', description: 'x', input_schema: { type: 'object', properties: {}, additionalProperties: false } }];
const runTool = async () => 'looked';
const decide = (extra = []) => response({ stop_reason: 'tool_use', content: [...extra, toolUse('submit_test', { ok: true })] });
const base = (client, over = {}) => researchAndDecide({ client, sb: null, task: 'Do the thing.', decisionTool, tools, runTool, system: 'Test system.', ...over });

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

await check('no forced tool_choice anywhere in api/', () => {
  const offenders = [];
  for (const file of jsFiles(join(root, 'api'))) {
    const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (/tool_choice\s*:\s*\{[^}]*type\s*:\s*['"](tool|any)['"]/.test(src) || /tool_choice\s*:\s*['"](tool|any)['"]/.test(src)) offenders.push(file.slice(root.length));
  }
  assert.deepEqual(offenders, []);
});

await check('the last turn asks for the decision in a system message, after a user message, once', async () => {
  const client = scriptedClient([response({ stop_reason: 'tool_use', content: [toolUse('look')] })]);
  await assert.rejects(base(client, { maxTurns: 3 }), (e) => e.code === 'AI_NO_DECISION');
  assert.equal(client.calls.length, 3);
  for (const { params } of client.calls) {
    assert.equal(params.tool_choice, undefined);
    assert.deepEqual(params.thinking, { type: 'adaptive' });
    assert.deepEqual(params.betas, [FALLBACK_BETA]);
    assert.equal(params.fallbacks, 'default');
    assert.equal(params.model, 'claude-opus-5-5');
  }
  const last = client.calls[2].params.messages;
  assert.deepEqual(last.at(-1), { role: 'system', content: lastTurnNotice('submit_test') });
  assert.equal(last.at(-2).role, 'user');
  assert.equal(client.calls.slice(0, 2).flatMap((c) => c.params.messages).filter((m) => m.role === 'system').length, 0);
  // A caller's own last-turn text (the quote agent's) is used as given.
  const c2 = scriptedClient([response({ stop_reason: 'tool_use', content: [toolUse('look')] })]);
  await assert.rejects(base(c2, { maxTurns: 2, lastTurnText: 'Last turn: call submit_test now.' }));
  assert.deepEqual(c2.calls[1].params.messages.at(-1), { role: 'system', content: 'Last turn: call submit_test now.' });
  assert.equal(MAX_TURNS, 10);
});

await check('append-only history; every client tool call answered; an unknown tool gets an error result', async () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig-1' };
  const client = scriptedClient([
    response({ stop_reason: 'tool_use', content: [thinking, ...serverSearch('treadmill assembly price', [{ url: 'https://a.example.com' }]), toolUse('look'), toolUse('nope')] }),
    decide(),
  ]);
  const result = await base(client);
  assert.equal(result.decision.ok, true);
  const second = client.calls[1].params.messages;
  assert.deepEqual(second.slice(0, client.calls[0].params.messages.length), client.calls[0].params.messages, 'append-only');
  const assistant = second[1];
  assert.equal(assistant.role, 'assistant');
  assert.deepEqual(assistant.content[0], thinking, 'thinking goes back unchanged');
  assert.ok(assistant.content.some((b) => b.type === 'web_search_tool_result'), 'server tool blocks go back unchanged');
  const results = second[2].content;
  assert.equal(results.length, 2);
  assert.equal(results[0].type, 'tool_result');
  assert.equal(results[0].content, 'looked');
  assert.equal(results[1].is_error, true);
  assert.match(results[1].content, /no tool named nope/);
  assert.equal(result.toolCalls, 1);
  assert.deepEqual(result.searchQueries, ['treadmill assembly price']);
  assert.ok(result.retrieved.has('https://a.example.com'));
});

await check('pause_turn: appended and resumed, at most five times, counted against the cap', async () => {
  const paused = response({ stop_reason: 'pause_turn', content: serverSearch('q', [{ url: 'https://p.example.com' }]) });
  const client = scriptedClient([paused, paused, decide()]);
  const result = await base(client);
  assert.equal(result.turns, 3);
  const third = client.calls[2].params.messages;
  assert.equal(third.at(-1).role, 'assistant', 'resumed with the paused content last, no "continue" message');
  assert.equal(third.filter((m) => m.role === 'user').length, 1);
  assert.equal(MAX_PAUSE_RESUMES, 5);
  const forever = scriptedClient([paused]);
  await assert.rejects(base(forever), (e) => e.code === 'AI_INCOMPLETE');
  assert.equal(forever.calls.length, MAX_PAUSE_RESUMES + 1);
});

await check('refusal, max_tokens and no decision each have their own code', async () => {
  await assert.rejects(base(scriptedClient([response({ stop_reason: 'refusal', content: [] })])), (e) => e.code === 'AI_REFUSED');
  await assert.rejects(base(scriptedClient([response({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] })])), (e) => e.code === 'AI_INCOMPLETE');
  const prose = scriptedClient([response({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'I think it is fine.' }] })]);
  await assert.rejects(base(prose, { maxTurns: 2 }), (e) => e.code === 'AI_NO_DECISION');
  const asked = prose.calls[1].params.messages;
  assert.deepEqual(asked.at(-2), { role: 'user', content: 'Submit your decision with submit_test.' }, 'prose is answered by asking for the decision');
  assert.equal(asked.at(-1).role, 'system', 'the last-turn notice follows that user message');
  await assert.rejects(base(null), (e) => e.code === 'AI_NOT_CONFIGURED');
});

await check('web tool errors are recorded; fetched pages and their text are kept', () => {
  const state = webToolEvidence([
    ...serverError('web_search', 'max_uses_exceeded'),
    ...serverError('web_fetch', 'url_not_accessible'),
    ...serverFetch('https://f.example.com', 'Price $189.99'),
  ]);
  assert.deepEqual(state.webErrors, [{ tool: 'web_search', code: 'max_uses_exceeded' }, { tool: 'web_fetch', code: 'url_not_accessible' }]);
  assert.equal(state.retrieved.get('https://f.example.com').via, 'fetch');
  assert.equal(state.retrieved.get('https://f.example.com').text, 'Price $189.99');
});

await check('fallback: the answering model is recorded; blocks before a mid-output boundary are echoed as the API requires', async () => {
  const served = response({
    stop_reason: 'tool_use',
    model: 'claude-opus-5',
    content: [toolUse('submit_test', { ok: true })],
    usage: { iterations: [{ type: 'message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 0 }, { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 10, output_tokens: 5 }] },
  });
  const r = await base(scriptedClient([served]));
  assert.equal(r.model, 'claude-opus-5');
  assert.equal(r.modelRequested, 'claude-opus-5-5');
  assert.equal(r.fallbackServed, true);

  const before = [
    { type: 'thinking', thinking: '', signature: 's1' },
    { type: 'redacted_thinking', data: 'x' },
    { type: 'text', text: 'Looking it up.' },
    { type: 'tool_use', id: 'toolu_old', name: 'look', input: {} },
    { type: 'server_tool_use', id: 'srv_paired', name: 'web_search', input: { query: 'a' } },
    { type: 'web_search_tool_result', tool_use_id: 'srv_paired', content: [] },
    { type: 'server_tool_use', id: 'srv_unpaired', name: 'web_search', input: { query: 'b' } },
    { type: 'something_internal' },
  ];
  const boundary = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' } };
  const after = [{ type: 'thinking', thinking: '', signature: 's2' }, toolUse('look')];
  const echoed = echoContent([...before, boundary, ...after]);
  assert.deepEqual(echoed.map((b) => b.type), ['text', 'server_tool_use', 'web_search_tool_result', 'fallback', 'thinking', 'tool_use']);
  assert.equal(echoed[1].id, 'srv_paired');
  assert.equal(echoContent(after), after, 'no fallback block: unchanged, the same array');
  // In the loop: the declined model's tool call is never answered.
  const client = scriptedClient([response({ stop_reason: 'tool_use', model: 'claude-opus-5', content: [...before, boundary, ...after] }), decide()]);
  const loop = await base(client);
  assert.equal(loop.toolCalls, 1, 'only the call after the boundary runs');
  assert.deepEqual(loop.fallbacks, [{ from: 'claude-opus-5-5', to: 'claude-opus-5' }]);
  const sent = client.calls[1].params.messages[1].content;
  assert.deepEqual(sent.map((b) => b.type), echoed.map((b) => b.type));
});

await check('a container named by a response is sent on later requests', async () => {
  const client = scriptedClient([response({ stop_reason: 'pause_turn', content: [], container: { id: 'container_abc', expires_at: '2026-12-21T19:00:00Z' } }), decide()]);
  await base(client);
  assert.equal(client.calls[0].params.container, undefined);
  assert.equal(client.calls[1].params.container, 'container_abc');
});

console.log(`\nAI loop rules (no forced tool_choice): ${passed} checks passed.`);

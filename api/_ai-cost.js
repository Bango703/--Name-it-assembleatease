// What the AI costs, recorded where the owner can see it (design 2026-12-19,
// section 7 "Cost"; migration 145 table ai_runs).
//
// One ai_runs row per run: a run is every model call made for one piece of work
// (one draft, one case review, one quote proposal, one triage). The row starts
// as 'running' and is rewritten after each response with the running totals,
// then finished with its outcome. The row is a meter, never the record of what
// was said.
//
// Prices: $ per million tokens is micro-dollars per token, so
//   cost_microusd = input x in + 5m cache write x w5 + 1h cache write x w1h
//                 + cache read x read + output x out + web searches x 10,000
// priced by the model that answered (response.model, or each attempt's model
// in usage.iterations when a server-side fallback ran). The table is versioned;
// every row stores the version it was priced with.
//
// Recording never breaks a model call: before migration 145 (PGRST205/42P01)
// it turns itself off for the run, and any other write error is noted on the
// run object and dropped.
//
// Caps (quote agent only; the flags are api/_quote-agent.js's):
//   QUOTE_AGENT_RUN_CAP_CENTS       per run: stop issuing turns (AI_BUDGET).
//   QUOTE_AGENT_DAILY_BUDGET_CENTS  per America/Chicago day: after it, runs are
//                                   code-only and the owner gets one email a day.
//   5 web searches per lead, counted from this table.

import { sendEmail, ownerEmail, esc } from './_email.js';
import { isMissingSchemaError } from './_lead-queue.js';
import { localDateIso, localParts, zonedTime } from './_business-hours.js';

export const PRICE_TABLE_VERSION = '2026-11';
export const AI_RUNS_TABLE = 'ai_runs';
const CHICAGO = 'America/Chicago';

/**
 * $ per million tokens (= micro-dollars per token), from the Claude API skill's
 * model-migration and pricing notes, read 2026-12-21:
 *   Opus 5.5: $4 in, $20 out, 5-minute cache write $5, 1-hour $8, cache read $0.20.
 *   Opus 5, 4.8, 4.7: $5 / $25, writes 1.25x and 2x, cache read 0.1x.
 *   Sonnet 5.5: $2 / $10, writes $2.50 / $4, cache read $0.10. Sonnet 5: read $0.20.
 *   Fable 5.2: $8 / $40, writes $10 / $16, cache read $0.20.
 * The server-side fallback can answer with another model; it is billed at that
 * model's rates, so every model a fallback can reach for Opus 5.5 is listed.
 */
export const MODEL_PRICES = Object.freeze({
  'claude-opus-5-5': Object.freeze({ input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 }),
  'claude-opus-5': Object.freeze({ input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 }),
  'claude-opus-4-8': Object.freeze({ input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 }),
  'claude-opus-4-7': Object.freeze({ input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 }),
  'claude-sonnet-5-5': Object.freeze({ input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 }),
  'claude-sonnet-5': Object.freeze({ input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10 }),
  'claude-fable-5-2': Object.freeze({ input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2, output: 40 }),
});
/** $10 per 1,000 searches. Failed searches are not billed (the API does not count them). */
export const WEB_SEARCH_MICROUSD = 10000;
/** Web fetch has no charge beyond the tokens it adds. */
export const WEB_FETCH_MICROUSD = 0;
export const MICROUSD_PER_CENT = 10000;

const RUN_STATUSES = Object.freeze(['running', 'ok', 'failed', 'refused', 'no_decision', 'budget_stopped', 'timeout']);
export const AI_RUN_AGENTS = Object.freeze(['quote_agent', 'intake_risk', 'ai_assist', 'case_review', 'partner_outreach', 'call_summary', 'blog']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

// The most expensive row prices a model the table does not know, so spend is
// never under-counted; the run is flagged so the table gets the new model.
const MOST_EXPENSIVE = Object.values(MODEL_PRICES).reduce((a, b) => (b.output > a.output ? b : a));
const KEYS_LONGEST_FIRST = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length);

/** The price row for a model id ('claude-opus-5-5', or a dated id that starts with it). */
export function priceFor(model) {
  const id = String(model || '').trim().toLowerCase();
  const key = KEYS_LONGEST_FIRST.find((k) => id === k || id.startsWith(`${k}-2`));
  return key ? { key, prices: MODEL_PRICES[key], known: true } : { key: null, prices: MOST_EXPENSIVE, known: false };
}

const n = (value) => {
  const x = Math.round(Number(value) || 0);
  return x > 0 ? x : 0;
};

function attemptTokens(usage = {}) {
  const cacheWrite = n(usage.cache_creation_input_tokens);
  const w1h = Math.min(cacheWrite, n(usage.cache_creation?.ephemeral_1h_input_tokens));
  return {
    input: n(usage.input_tokens),
    cacheWrite,
    cacheWrite5m: cacheWrite - w1h,
    cacheWrite1h: w1h,
    cacheRead: n(usage.cache_read_input_tokens),
    output: n(usage.output_tokens),
  };
}

/**
 * The tokens, web tool use and cost of one response. Pure.
 * usage.iterations, when present, is the per-attempt billing record (a
 * server-side fallback adds a fallback_message attempt billed at the fallback
 * model's rates); the top-level usage then covers only the final attempt.
 */
export function usageCost(response) {
  const usage = response?.usage || {};
  const iterations = Array.isArray(usage.iterations) && usage.iterations.length ? usage.iterations : null;
  const attempts = iterations
    ? iterations.map((it) => ({ model: typeof it?.model === 'string' && it.model ? it.model : response?.model, usage: it || {} }))
    : [{ model: response?.model, usage }];
  const totals = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  let tokenMicro = 0;
  const unknownModels = new Set();
  for (const attempt of attempts) {
    const t = attemptTokens(attempt.usage);
    const { prices, known } = priceFor(attempt.model);
    if (!known) unknownModels.add(String(attempt.model || 'unknown'));
    tokenMicro += t.input * prices.input + t.cacheWrite5m * prices.cacheWrite5m + t.cacheWrite1h * prices.cacheWrite1h
      + t.cacheRead * prices.cacheRead + t.output * prices.output;
    totals.inputTokens += t.input;
    totals.cacheWriteTokens += t.cacheWrite;
    totals.cacheReadTokens += t.cacheRead;
    totals.outputTokens += t.output;
  }
  const iterTools = (key) => (iterations || []).reduce((sum, it) => sum + n(it?.server_tool_use?.[key]), 0);
  const webSearchRequests = Math.max(n(usage.server_tool_use?.web_search_requests), iterTools('web_search_requests'));
  const webFetchRequests = Math.max(n(usage.server_tool_use?.web_fetch_requests), iterTools('web_fetch_requests'));
  const fallbackServed = Boolean(iterations?.some((it) => it?.type === 'fallback_message'));
  return {
    ...totals,
    webSearchRequests,
    webFetchRequests,
    costMicrousd: Math.ceil(tokenMicro) + webSearchRequests * WEB_SEARCH_MICROUSD + webFetchRequests * WEB_FETCH_MICROUSD,
    model: response?.model || null,
    fallbackServed,
    unknownModels: [...unknownModels],
  };
}

/** "$1.50" from micro-dollars, for the owner. */
export function dollarsFromMicrousd(micro) {
  return `$${(Math.max(0, Number(micro) || 0) / 1e6).toFixed(2)}`;
}

const clip = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
};

/**
 * One run's meter. Never throws from its own bookkeeping.
 *   const run = await startAiRun(sb, { agent, step, bookingId, caseId, marketRequestId, modelRequested, effort });
 *   run.record(response)  after every response;
 *   run.finish({ status, errorCode, errorText })  once.
 * run.recording is false before migration 145 (nothing is written) and
 * run.note says why a write was dropped.
 */
export class AiRun {
  constructor({ sb = null, agent, step, bookingId = null, caseId = null, marketRequestId = null, modelRequested, effort = null, now = () => Date.now() } = {}) {
    this.sb = sb;
    this.agent = AI_RUN_AGENTS.includes(agent) ? agent : 'ai_assist';
    this.step = clip(step || 'call', 60);
    this.ids = { booking_id: bookingId || null, case_id: caseId || null, market_request_id: marketRequestId || null };
    this.modelRequested = String(modelRequested || 'unknown');
    this.effort = EFFORTS.includes(effort) ? effort : null;
    this.clock = typeof now === 'function' ? now : () => Number(now);
    this.startedAt = this.clock();
    this.id = null;
    this.recording = Boolean(sb);
    this.note = null;
    this.missing145 = false;
    this.status = 'running';
    this.errorCode = null;
    this.errorText = null;
    this.stopReason = null;
    this.modelUsed = null;
    this.fallbackServed = false;
    this.turns = 0;
    this.totals = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, webSearchRequests: 0, webFetchRequests: 0, costMicrousd: 0 };
    this.searchQueries = [];
    this.privacyFlags = [];
    // (query) => the text stored for it. The quote agent sets it once it holds
    // the sender's details, so a search that carried them is never stored.
    this.scrubQuery = null;
    this.finished = false;
    this.started = false;
  }

  get costMicrousd() { return this.totals.costMicrousd; }
  get webSearchRequests() { return this.totals.webSearchRequests; }

  row() {
    return {
      model_used: this.modelUsed,
      status: this.status,
      error_code: this.errorCode,
      error_text: this.errorText,
      stop_reason: this.stopReason,
      turns: Math.min(this.turns, 32000),
      input_tokens: this.totals.inputTokens,
      cache_write_tokens: this.totals.cacheWriteTokens,
      cache_read_tokens: this.totals.cacheReadTokens,
      output_tokens: this.totals.outputTokens,
      web_search_requests: Math.min(this.totals.webSearchRequests, 32000),
      web_fetch_requests: Math.min(this.totals.webFetchRequests, 32000),
      cost_microusd: this.totals.costMicrousd,
      price_table_version: PRICE_TABLE_VERSION,
      search_queries: this.searchQueries.slice(0, 50),
      privacy_flags: this.privacyFlags.slice(0, 50),
    };
  }

  async start() {
    if (this.started) return this;
    this.started = true;
    if (!this.recording) return this;
    try {
      const { data, error } = await this.sb.from('ai_runs').insert({
        agent: this.agent,
        step: this.step,
        ...this.ids,
        model_requested: this.modelRequested,
        effort: this.effort,
        started_at: new Date(this.startedAt).toISOString(),
        ...this.row(),
      }).select('id').single();
      if (error) throw error;
      this.id = data?.id || null;
      if (!this.id) { this.recording = false; this.note = 'The run row was not returned.'; }
    } catch (error) {
      this.recording = false;
      this.missing145 = isMissingSchemaError(error);
      this.note = this.missing145 ? 'Migration 145 is not applied, so AI spend is not recorded.' : clip(`The run could not be recorded: ${error?.message || error}`, 200);
    }
    return this;
  }

  async save(extra = {}) {
    if (!this.recording || !this.id) return;
    try {
      const { error } = await this.sb.from('ai_runs').update({ ...this.row(), ...extra }).eq('id', this.id);
      if (error) throw error;
    } catch (error) {
      this.note = clip(`The run total could not be saved: ${error?.message || error}`, 200);
    }
  }

  /** Add one response to the totals. Returns the response's own usageCost. */
  async record(response) {
    if (!this.started) await this.start();
    const cost = usageCost(response);
    this.turns += 1;
    for (const key of Object.keys(this.totals)) this.totals[key] += cost[key] || 0;
    this.modelUsed = cost.model || this.modelUsed;
    this.fallbackServed = this.fallbackServed || cost.fallbackServed;
    this.stopReason = response?.stop_reason || null;
    for (const model of cost.unknownModels) this.flag({ code: 'model_not_in_price_table', detail: model });
    if (response?.stop_reason === 'refusal') this.status = 'refused';
    else if (!this.finished) this.status = 'running';
    for (const block of response?.content || []) {
      if (block?.type === 'server_tool_use' && block.name === 'web_search' && typeof block.input?.query === 'string') {
        const query = clip(block.input.query, 200);
        this.searchQueries.push(typeof this.scrubQuery === 'function' ? clip(this.scrubQuery(block.input.query) ?? query, 200) : query);
      }
    }
    await this.save();
    return cost;
  }

  /** A privacy or pricing flag for the owner, kept on the run. */
  flag({ code, detail = null }) {
    if (!code) return;
    if (this.privacyFlags.some((f) => f.code === code && f.detail === (detail ? clip(detail, 200) : null))) return;
    this.privacyFlags.push({ code: String(code), detail: detail ? clip(detail, 200) : null });
  }

  /** Close the run. status is one of ai_runs' statuses; anything else is 'failed'. */
  async finish({ status = 'ok', errorCode = null, errorText = null } = {}) {
    if (this.finished) return;
    if (!this.started) await this.start();
    this.finished = true;
    this.status = RUN_STATUSES.includes(status) && status !== 'running' ? status : 'failed';
    this.errorCode = errorCode ? clip(errorCode, 60) : null;
    this.errorText = errorText ? clip(errorText, 500) : null;
    const end = this.clock();
    await this.save({ finished_at: new Date(end).toISOString(), duration_ms: Math.max(0, Math.min(2147483647, Math.round(end - this.startedAt))) });
  }
}

/** The ai_runs status for an AiAssistError code. */
export function runStatusForError(code) {
  switch (code) {
    case 'AI_REFUSED': case 'AI_DECLINED': return 'refused';
    case 'AI_NO_DECISION': return 'no_decision';
    case 'AI_BUDGET': return 'budget_stopped';
    case 'AI_TIMEOUT': return 'timeout';
    default: return 'failed';
  }
}

export async function startAiRun(sb, options = {}) {
  return new AiRun({ sb, ...options }).start();
}

/**
 * The same client with every beta.messages.create recorded as ONE run (one
 * draft or one review). Used by AI assist so its existing calls are metered
 * without changing their code; client.aiRun is the run. A missing client stays
 * missing (callers report "The AI key is not set").
 */
export function meteredClient(client, sb, labels = {}) {
  if (!client || !client.beta?.messages?.create || client.aiRun) return client;
  const run = new AiRun({ sb, modelRequested: labels.modelRequested || 'claude-opus-5-5', ...labels });
  const create = async (params, options) => {
    if (!run.started) {
      run.modelRequested = String(params?.model || run.modelRequested);
      if (!run.effort && EFFORTS.includes(params?.output_config?.effort)) run.effort = params.output_config.effort;
      await run.start();
    }
    let response;
    try {
      response = await client.beta.messages.create(params, options);
    } catch (error) {
      run.turns += 1;
      await run.finish({ status: 'failed', errorCode: error?.code || (error?.status ? `HTTP_${error.status}` : 'AI_API_ERROR'), errorText: error?.message || String(error) });
      throw error;
    }
    await run.record(response);
    // A single structured call (no tools) is complete when it returns.
    if (!Array.isArray(params?.tools) || !params.tools.length) {
      await run.finish({ status: response?.stop_reason === 'refusal' ? 'refused' : response?.stop_reason === 'max_tokens' ? 'failed' : 'ok', errorCode: response?.stop_reason === 'max_tokens' ? 'AI_INCOMPLETE' : response?.stop_reason === 'refusal' ? 'AI_REFUSED' : null });
    }
    return response;
  };
  return {
    aiRun: run,
    beta: { messages: { create } },
  };
}

// ── Budgets (quote agent) ───────────────────────────────────────────────────

const cents = (value, fallback, { min = 1, max = 1_000_000 } = {}) => {
  const x = Number(value);
  return Number.isFinite(x) && x >= min && x <= max ? Math.round(x) : fallback;
};

/** The quote agent's caps, in micro-dollars, from its flags (design 8.3). */
export function quoteAgentBudget(env = process.env) {
  const runCapCents = cents(env.QUOTE_AGENT_RUN_CAP_CENTS, 150);
  const dailyCapCents = cents(env.QUOTE_AGENT_DAILY_BUDGET_CENTS, 500);
  return {
    runCapCents,
    dailyCapCents,
    runCapMicrousd: runCapCents * MICROUSD_PER_CENT,
    dailyCapMicrousd: dailyCapCents * MICROUSD_PER_CENT,
    searchesPerLead: 5,
  };
}

/** The instant the America/Chicago day holding `now` began. */
export function chicagoDayStart(now = Date.now()) {
  const p = localParts(now, CHICAGO);
  return zonedTime(p.year, p.month, p.day, 0, CHICAGO);
}

/** The instant the America/Chicago month holding `now` began. */
export function chicagoMonthStart(now = Date.now()) {
  const p = localParts(now, CHICAGO);
  return zonedTime(p.year, p.month, 1, 0, CHICAGO);
}

/** The agents whose spend counts against the quote agent's daily budget. */
export const QUOTE_BUDGET_AGENTS = Object.freeze(['quote_agent', 'intake_risk']);

/**
 * Micro-dollars spent today (America/Chicago) by these agents.
 * Returns { microusd, known, missing145, reason }. Unknown is never zero:
 * the caller treats an unreadable total as over budget.
 */
export async function spentTodayMicrousd(sb, { agents = QUOTE_BUDGET_AGENTS, now = Date.now() } = {}) {
  try {
    const { data, error } = await sb.from('ai_runs').select('cost_microusd')
      .in('agent', agents)
      .gte('started_at', new Date(chicagoDayStart(now)).toISOString())
      .limit(5000);
    if (error) throw error;
    return { microusd: (data || []).reduce((sum, r) => sum + n(r.cost_microusd), 0), known: true, missing145: false, reason: null };
  } catch (error) {
    const missing145 = isMissingSchemaError(error);
    return { microusd: null, known: false, missing145, reason: missing145 ? 'Migration 145 is not applied.' : 'Today\'s AI spend could not be read.' };
  }
}

/** Web searches already used for one lead by the quote agent. Unknown counts as the whole allowance. */
export async function searchesUsedForLead(sb, { bookingId = null, caseId = null, marketRequestId = null } = {}, { cap = 5 } = {}) {
  const [column, id] = bookingId ? ['booking_id', bookingId] : caseId ? ['case_id', caseId] : ['market_request_id', marketRequestId];
  if (!id) return { used: cap, known: false };
  try {
    const { data, error } = await sb.from('ai_runs').select('web_search_requests').eq('agent', 'quote_agent').eq(column, id).limit(500);
    if (error) throw error;
    return { used: (data || []).reduce((sum, r) => sum + n(r.web_search_requests), 0), known: true };
  } catch {
    return { used: cap, known: false };
  }
}

/**
 * Runs left 'running' by a process that died: closed as timed out so the
 * owner's numbers never show a run still going. Never throws.
 */
export async function closeAbandonedRuns(sb, { now = Date.now(), olderThanMinutes = 15 } = {}) {
  try {
    const at = new Date(now).toISOString();
    const { data, error } = await sb.from('ai_runs')
      .update({ status: 'timeout', error_code: 'AI_TIMEOUT', error_text: 'The run stopped without finishing.', finished_at: at })
      .eq('status', 'running')
      .lt('started_at', new Date(now - olderThanMinutes * 60000).toISOString())
      .select('id');
    if (error) throw error;
    return { closed: (data || []).length };
  } catch {
    return { closed: 0 };
  }
}

/**
 * One owner email per America/Chicago day when the quote agent's daily budget
 * is used up. notificationKey makes it exactly-once for the day. Never throws.
 */
export function budgetReachedEmail({ spentMicrousd, capMicrousd, now = Date.now() }) {
  const day = localDateIso(now, CHICAGO);
  return {
    subject: 'Quote agent paused for today: AI budget used',
    html: `<p>The quote agent used ${esc(dollarsFromMicrousd(spentMicrousd))} of its ${esc(dollarsFromMicrousd(capMicrousd))} daily AI budget.</p>
      <p>No more drafts are written today. Every request stays on the Leads board with its reply deadline. Drafts resume tomorrow on their own.</p>
      <p>To allow more, raise QUOTE_AGENT_DAILY_BUDGET_CENTS in Vercel.</p>`,
    meta: { notificationType: 'quote_agent_budget', recipientType: 'owner', notificationKey: `quote-agent-budget:${day}`, dedupeWindowMin: 1440 },
  };
}

export async function notifyBudgetReached(details, { notify = (message) => sendEmail({ ...message, to: ownerEmail() }) } = {}) {
  try {
    const result = await notify(budgetReachedEmail(details));
    return { notified: true, result };
  } catch (error) {
    return { notified: false, reason: clip(error?.message || error, 200) };
  }
}

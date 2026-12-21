// Fixtures for the quote agent guards (PR 2): an in-memory database with the
// migration 145 tables, a scripted Anthropic client that never calls the API,
// and a lead shaped as buildLeadQueue (api/_lead-queue.js) returns it.
//
// Every name, email and phone here is invented (backlog
// REAL-CUSTOMER-NAMES-IN-CODE): example.com addresses and 555-01xx numbers.
import { createFakeSupabase } from './fake-supabase.mjs';

export const CASE_ID = '11111111-1111-4111-8111-111111111111';
export const RISK_ID = '22222222-2222-4222-8222-222222222222';
export const X16 = Object.freeze({ service: 'Fitness Equipment', item: 'Incline trainer treadmill (NordicTrack X-series)', qty: 1 });
export const CONTACT = Object.freeze({ name: 'Sam Rivera', email: 'sam.rivera@example.com', phone: '(512) 555-0142' });
export const NOW = Date.parse('2026-12-21T18:00:00Z');
export const ENABLED_ENV = Object.freeze({ QUOTE_AGENT_ENABLED: 'true', INTAKE_RISK_ENABLED: 'false', ANTHROPIC_API_KEY: 'test-key' });

/** One contact-form request, already risk-checked and triaged as a quote. */
export function contactFormLead(overrides = {}) {
  return {
    key: `case:${CASE_ID}`,
    source: 'contact_form',
    state: 'agent_working',
    ref: 'AAE-CS-TEST-0001',
    caseId: CASE_ID,
    bookingId: null,
    marketRequestId: null,
    contact: { ...CONTACT },
    city: 'Austin',
    zip: '78701',
    item: 'Treadmill',
    detail: 'Please quote assembly of a NordicTrack X16 incline trainer.',
    receivedAt: new Date(NOW - 3 * 3600 * 1000).toISOString(),
    deadline: { dueAt: new Date(NOW + 3600 * 1000).toISOString() },
    risk: { id: RISK_ID, level: 'normal', intent: 'quote', signalDetails: [] },
    priced: false,
    automationHeld: false,
    hint: null,
    ...overrides,
  };
}

export function caseRow(overrides = {}) {
  return {
    id: CASE_ID,
    case_ref: 'AAE-CS-TEST-0001',
    source: 'contact_form',
    status: 'open',
    subject: 'Quote request',
    description: [
      'Name: Sam Rivera',
      'Email: sam.rivera@example.com',
      'Phone: (512) 555-0142',
      'Address: 1200 Example Street, Austin TX 78701',
      'Message: Please quote assembly of a NordicTrack X16 incline trainer. It is in the garage, ground floor.',
    ].join('\n'),
    customer_name: CONTACT.name,
    customer_email: CONTACT.email,
    customer_phone: CONTACT.phone,
    created_at: new Date(NOW - 3 * 3600 * 1000).toISOString(),
    ...overrides,
  };
}

/** The database the agent reads and writes, with migration 145's open-draft rule. */
export function agentDb({ tables = {}, controls = [{ agent: 'quote_agent', paused: false, autosend_paused: true, updated_at: new Date(NOW - 86400000).toISOString() }], missing145 = false, failOn = {}, rpc = {} } = {}) {
  const events = [];
  const sb = createFakeSupabase({
    tables: {
      operations_cases: [caseRow()],
      intake_risk_assessments: [{ id: RISK_ID, case_id: CASE_ID, booking_id: null, intent: 'quote', level: 'normal', signals: [], owner_verdict: null, model_view: { intent: 'quote', risk_view: 'normal' }, superseded_at: null }],
      ai_quote_proposals: [],
      ai_agent_controls: controls,
      ai_runs: [],
      cron_log: [],
      operational_events: [],
      ...tables,
    },
    unique: {
      // One open draft per request (migration 145's partial unique indexes).
      ai_quote_proposals: [{ cols: ['case_id'], where: (r) => ['pending', 'drafted'].includes(r.status) }],
      ai_agent_controls: [['agent']],
    },
    failOn,
    rpc: {
      append_operations_case_event_v1(args) {
        events.push(args);
        return { data: [{ id: `evt-${events.length}` }], error: null };
      },
      ...rpc,
    },
  });
  sb.caseEvents = events;
  if (missing145) {
    const from = sb.from;
    sb.from = (table) => (['ai_quote_proposals', 'ai_agent_controls', 'ai_runs', 'intake_risk_assessments'].includes(table)
      ? missingTable(table)
      : from(table));
  }
  return sb;
}

/** A query on a table that does not exist: PostgREST's 404 PGRST205 on a normal select. */
function missingTable(table) {
  const error = { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` };
  const q = new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return (resolve) => resolve({ data: null, error });
      return () => q;
    },
  });
  return q;
}

/** A model response with usage, as the Messages API returns it. */
export function response({ content = [], stop_reason = 'end_turn', model = 'claude-opus-5-5', usage = {}, container = undefined } = {}) {
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage },
    ...(container ? { container } : {}),
  };
}

let toolSeq = 0;
export const toolUse = (name, input = {}) => ({ type: 'tool_use', id: `toolu_${++toolSeq}`, name, input });
export const serverSearch = (query, results = []) => {
  const id = `srvtoolu_${++toolSeq}`;
  return [
    { type: 'server_tool_use', id, name: 'web_search', input: { query } },
    { type: 'web_search_tool_result', tool_use_id: id, content: results.map((r) => ({ type: 'web_search_result', url: r.url, title: r.title || r.url, encrypted_content: 'x', page_age: r.page_age || null })) },
  ];
};
export const serverFetch = (url, text) => {
  const id = `srvtoolu_${++toolSeq}`;
  return [
    { type: 'server_tool_use', id, name: 'web_fetch', input: { url } },
    { type: 'web_fetch_tool_result', tool_use_id: id, content: { type: 'web_fetch_result', url, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: text }, title: 'Page' }, retrieved_at: '2026-12-21T17:59:00Z' } },
  ];
};
export const serverError = (name, code) => {
  const id = `srvtoolu_${++toolSeq}`;
  return [
    { type: 'server_tool_use', id, name, input: name === 'web_search' ? { query: 'x' } : { url: 'https://example.com/x' } },
    { type: `${name}_tool_result`, tool_use_id: id, content: { type: `${name}_tool_result_error`, error_code: code } },
  ];
};

/**
 * A client whose beta.messages.create answers from a script: each entry is a
 * response, a function (params, callIndex) -> response, or an Error to throw.
 * Records every request. Never touches the network.
 */
export function scriptedClient(script = []) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        async create(params, options) {
          calls.push({ params: structuredClone(params), options });
          const step = script[Math.min(calls.length - 1, script.length - 1)];
          if (step instanceof Error) throw step;
          return typeof step === 'function' ? step(params, calls.length - 1) : structuredClone(step);
        },
      },
    },
  };
}

/** A complete, priced decision for the X16 request. */
export function x16Decision(overrides = {}) {
  return {
    outcome: 'priced',
    catalog_lines: [{ ...X16 }],
    labor: { needed: false, hours: 0, crew: 0 },
    crew_size: 2,
    onsite_minutes_low: 60,
    onsite_minutes_high: 120,
    scope_included: ['Assemble the incline trainer in the room it will stay in', 'Break down the packaging'],
    price_changes_if: [],
    questions: [],
    easer_notes: ['Two people; the crate is heavy.'],
    product_facts: [{ fact: 'Boxed weight', value: '445', unit: 'lb', urls: ['https://maker.example.com/x16'], estimate: false }],
    market_anchors: [{ label: 'A retailer\'s assembly service', amount_text: '$189.99', scope: 'Treadmill assembly over 150 lbs', url: 'https://market.example.com/assembly', comparable: true }],
    risk_notes: [],
    model_confidence: 'high',
    rationale: 'The catalog lists this exact model line.',
    customer_message: 'Hi Sam, thanks for reaching out. Assembling your incline trainer is {total}, packaging breakdown included. Reply to this email and we will set a time.',
    ...overrides,
  };
}

/** The research script for one X16 draft: search, fetch, catalog, price, decide. */
export function x16Script({ decision = x16Decision(), searchQuery = 'NordicTrack X16 incline trainer boxed weight' } = {}) {
  return [
    response({ stop_reason: 'tool_use', content: [
      ...serverSearch(searchQuery, [{ url: 'https://maker.example.com/x16' }, { url: 'https://market.example.com/assembly' }]),
      ...serverFetch('https://maker.example.com/x16', 'NordicTrack X16. Boxed weight 445 lb.'),
      ...serverFetch('https://market.example.com/assembly', 'Treadmill assembly, over 150 lbs: $189.99 per unit.'),
      toolUse('match_catalog', { query: 'incline trainer treadmill' }),
    ], usage: { server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 } } }),
    response({ stop_reason: 'tool_use', content: [toolUse('price_preview', { catalog_lines: decision.catalog_lines, labor: decision.labor, crew_size: decision.crew_size, onsite_minutes_high: decision.onsite_minutes_high })] }),
    response({ stop_reason: 'tool_use', content: [toolUse('submit_quote_proposal', decision)] }),
  ];
}

/** The queue loader the agent is given: buildLeadQueue's shape, fixed. */
export const queueOf = (...leads) => async () => ({ leads, complete: true, unavailable: [] });

#!/usr/bin/env node
// The model never sets a price (design 2026-12-19, section 3; PR 2).
//
// Holds shut:
//   1. submit_quote_proposal has no price field: no cents, total, subtotal,
//      tax, fee, discount or cost, and its only numbers are quantities, hours,
//      people and minutes.
//   2. quoteMessageProblems refuses a dollar amount, a price in words, a link,
//      a phone number, an email address, "I", a hardware promise, more than two
//      questions and any placeholder but {total} and {book_link}.
//   3. {total} and {book_link} are filled only from the server's priced
//      snapshot; without a price {total} is refused.
//   4. End to end: a decision that smuggles money fields is saved at the
//      server price; the money columns come from priceColumns only.
//   5. Static scan: in the agent's modules no money column is written except
//      through priceColumns (api/booking/_quote-draft.js), and the price only
//      enters the proposal row there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SUBMIT_QUOTE_PROPOSAL, MODEL_NUMBER_FIELDS, quoteMessageProblems, renderCustomerMessage, quoteBookLink, proposalDraftRow,
  runQuoteAgent,
} from '../api/_quote-agent.js';
import { QUOTE_RESEARCH_TOOLS } from '../api/_ai-research.js';
import { priceQuoteDraft } from '../api/booking/_quote-draft.js';
import { agentDb, scriptedClient, x16Script, x16Decision, contactFormLead, queueOf, ENABLED_ENV, NOW, X16 } from './lib/quote-agent-fixtures.mjs';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
const code = (p) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS  ${name}`); }

const MONEY_NAME = /cents|total|subtotal|tax|fee|discount|cost|dollar|^price$|unit_price|^amount$|^rate$/i;
function walk(schema, path, visit) {
  if (!schema || typeof schema !== 'object') return;
  for (const [name, prop] of Object.entries(schema.properties || {})) {
    visit(name, prop, `${path}.${name}`);
    walk(prop, `${path}.${name}`, visit);
    if (prop.items) walk(prop.items, `${path}.${name}[]`, visit);
  }
}

await check('the decision tool has no price field; its only numbers are quantities, hours, people and minutes', () => {
  assert.equal(SUBMIT_QUOTE_PROPOSAL.strict, true);
  const numbers = [];
  walk(SUBMIT_QUOTE_PROPOSAL.input_schema, 'decision', (name, prop, path) => {
    assert.doesNotMatch(name, MONEY_NAME, `${path} looks like a price field`);
    if (['number', 'integer'].includes(prop.type)) numbers.push(name);
  });
  assert.ok(numbers.length > 0);
  for (const name of numbers) assert.ok(MODEL_NUMBER_FIELDS.includes(name), `${name} is a number the model sets`);
  assert.match(SUBMIT_QUOTE_PROPOSAL.description, /no price fields/i);
  // price_preview takes the same inputs and returns the server's numbers as text.
  const preview = QUOTE_RESEARCH_TOOLS.find((t) => t.name === 'price_preview');
  walk(preview.input_schema, 'price_preview', (name, prop, path) => assert.doesNotMatch(name, MONEY_NAME, path));
});

await check('the customer message: no amount, link, phone, email, "I", hardware promise or third question', () => {
  const ok = 'Hi Sam, thanks for reaching out. Assembling your incline trainer is {total}, packaging breakdown included. Reply to this email and we will set a time.';
  assert.deepEqual(quoteMessageProblems(ok, { allowTotal: true }), []);
  const cases = [
    ['Hi Sam, the visit is $299. The total is {total}.', /price/i],
    ['Hi Sam, it is 300 dollars all in. {total}', /quotes a price/],
    ['Hi Sam, the total is {total}. Book at https://www.assembleatease.com/book.', /link/],
    ['Hi Sam, the total is {total}. Call 512-555-0142.', /phone/],
    ['Hi Sam, the total is {total}. Email sam.rivera@example.com.', /email/],
    ['Hi Sam, I can do it for {total}.', /"I"/],
    ['Hi Sam, the total is {total}. We will bring the wall anchors.', /hardware/],
    ['Hi Sam, the total is {total}. Upstairs? Which model? Parking?', /more than two questions/],
    ['Hi Sam, the total is {total} plus {tip}.', /\{tip\}/],
    ['Hi Sam, we will set a time.', /does not state the total/],
  ];
  for (const [text, want] of cases) {
    const problems = quoteMessageProblems(text, { allowTotal: true });
    assert.ok(problems.some((p) => want.test(p)), `${text} -> ${problems.join(' | ')}`);
  }
  // A question-only draft may not carry {total}.
  assert.ok(quoteMessageProblems('Hi Sam, which model is it? The total is {total}.', { allowTotal: false, outcome: 'needs_info' }).some((p) => /\{total\} where no price applies/.test(p)));
  assert.ok(quoteMessageProblems('Hi Sam, book here: {book_link}. {total}', { allowTotal: true, allowBookLink: false }).some((p) => /\{book_link\}/.test(p)));
});

await check('placeholders are filled only from the server\'s priced snapshot', () => {
  const priced = priceQuoteDraft({ zip: '78701', catalogLines: [X16], env: {}, now: NOW });
  const msg = 'Hi Sam, assembling your incline trainer is {total}. Book it here: {book_link}';
  const link = quoteBookLink(priced);
  assert.match(link, /^https:\/\/www\.assembleatease\.com\/book\?/);
  assert.match(link, /utm_campaign=quote_agent/);
  const filled = renderCustomerMessage(msg, { priced, bookLink: link, outcome: 'priced' });
  assert.equal(filled.ok, true, filled.problems.join(' | '));
  assert.ok(filled.text.includes('$329.08'));
  assert.ok(filled.text.includes(link));
  assert.ok(!/\{(total|book_link)\}/.test(filled.text));
  // No price: {total} cannot be filled, so the message is refused, never filled with nothing.
  const unpriced = renderCustomerMessage(msg, { priced: { ok: false, errors: ['x'] }, bookLink: null, outcome: 'priced' });
  assert.equal(unpriced.ok, false);
  // Labor has no booking link (it needs an Easer's price first).
  const labor = priceQuoteDraft({ zip: '78701', labor: { hours: 2, crew: 2 }, env: {}, now: NOW });
  assert.equal(quoteBookLink(labor), null);
});

await check('a decision that smuggles money fields is saved at the server price', async () => {
  const decision = { ...x16Decision(), total_cents: 100, subtotal_cents: 90, tax_cents: 10, easer_due_cents: 1, price: 1 };
  const priced = priceQuoteDraft({ zip: '78701', catalogLines: [X16], crewSize: 2, onsiteMinutesHigh: 120, env: {}, now: NOW });
  const row = proposalDraftRow({ decision, evidence: { dropped: {} }, priced, confidence: 'medium', lead: contactFormLead(), now: NOW });
  assert.deepEqual([row.subtotal_cents, row.tax_cents, row.total_cents, row.easer_due_cents], [30400, 2508, 32908, 21280]);
  assert.equal(row.price, undefined);
  // Unpriced: no money columns at all.
  const none = proposalDraftRow({ decision: { ...decision, outcome: 'needs_info' }, evidence: { dropped: {} }, priced: null, confidence: 'low', lead: contactFormLead(), now: NOW });
  for (const col of ['subtotal_cents', 'tax_cents', 'total_cents', 'easer_due_cents', 'platform_fee_cents']) assert.equal(none[col], undefined, col);
  // Through a whole sweep.
  const sb = agentDb();
  await runQuoteAgent(sb, { env: ENABLED_ENV, client: scriptedClient(x16Script({ decision })), now: NOW, clock: () => NOW, notify: async () => {}, loadQueue: queueOf(contactFormLead()) });
  const saved = sb.db.ai_quote_proposals[0];
  assert.equal(saved.status, 'drafted');
  assert.equal(saved.total_cents, 32908);
  assert.equal(saved.easer_due_cents, 21280);
});

await check('static: the agent\'s modules write money columns only through priceColumns', () => {
  const MONEY_KEYS = /\b(subtotal_cents|tax_cents|total_cents|easer_due_cents|platform_fee_cents|est_card_fee_cents|contribution_cents|promo_discount_cents|per_person_hour_cents)\s*:/;
  for (const file of ['api/_quote-agent.js', 'api/_ai-agent.js', 'api/_ai-research.js', 'api/_ai-cost.js', 'api/_ai-assist-runner.js', 'api/cron/quote-agent.js', 'api/owner/quote-agent.js']) {
    const src = code(file);
    // Object keys that write a money column (reading row.total_cents is fine).
    const lines = src.split('\n').filter((l) => MONEY_KEYS.test(l));
    assert.deepEqual(lines, [], `${file} writes a money column outside priceColumns:\n${lines.join('\n')}`);
  }
  const draft = code('api/booking/_quote-draft.js');
  assert.match(draft, /export function priceColumns\(priced\)/);
  const agent = code('api/_quote-agent.js');
  assert.match(agent, /\.\.\.\(priced\?\.ok \? priceColumns\(priced\) : unpriced\)/, 'the draft row takes its money from priceColumns');
  // Every price the agent computes goes through priceQuoteDraft.
  const pricedCalls = agent.match(/priceQuoteDraft\(/g) || [];
  assert.ok(pricedCalls.length >= 1);
  assert.doesNotMatch(agent, /SALES_TAX_RATE|computeBookingSplit|getPlatformFeePct|0\.0825/, 'no tax or split math in the agent');
});

console.log(`\nQuote agent no model prices: ${passed} checks passed.`);

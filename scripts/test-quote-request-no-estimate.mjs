#!/usr/bin/env node
// A quote request on /book shows no dollar total (2026-12-22). With the
// "Request a custom quote instead of instant pricing" box ticked, the page
// printed the catalog total as "Estimated total" through the last step, and
// all four real quotes priced above it were declined ($437.33 shown, $899
// quoted; $353.98 / $650; $512.02 / $1,895; $512.02 / $849). Article 16: the
// page asserted a price the quote would not honor.
//
// This guard locks, at source level:
//   - one test, isQuoteRequestCart, decides "quote request" for display, with
//     the same terms goToStep5Payment uses to choose the quote flow, and the
//     two cannot drift apart unnoticed;
//   - every summary that prints a total or subtotal asks it and shows the one
//     phrase in place of the figure;
//   - any NEW function that formats money is either a known item/catalog
//     formatter or asks the same test;
//   - instant-priced bookings keep their figures and copy;
//   - what is sent to the server is not touched.
// The browser walk is tests/e2e/quote-request-no-estimate.spec.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const book = read('book.html');
const PHRASE = 'Price sent after review';

// Top-level `function name(` declarations of the page script, by body.
function topLevelFunctions(src) {
  const out = {};
  let name = null;
  let body = [];
  for (const line of src.split('\n')) {
    const m = line.match(/^(?:async )?function ([A-Za-z0-9_$]+)\(/);
    if (m) { name = m[1]; body = [line]; continue; }
    if (name) {
      body.push(line);
      if (/^}/.test(line)) { out[name] = body.join('\n'); name = null; }
    }
  }
  return out;
}
const fns = topLevelFunctions(book);
const fn = (name) => {
  assert.ok(fns[name], `book.html still declares function ${name}`);
  return fns[name];
};

// ── One test, one phrase ────────────────────────────────────────────────────
{
  assert.match(book, /var QUOTE_PRICE_PENDING = 'Price sent after review';/);
  assert.equal(book.split(PHRASE).length - 1, 1, 'the phrase is written once and every summary reads QUOTE_PRICE_PENDING');
  assert.doesNotMatch(PHRASE, /because|so that|since/i, 'the phrase states the fact, never the reason');
  const helper = fn('isQuoteRequestCart');
  assert.match(helper, /if \(BOOK\.isEmergingMarket\) return false;/, 'emerging markets keep their own display');
  assert.match(helper, /return !!BOOK\.wantsQuote \|\| !!s\.hasCustom \|\| cents === 0;/);
}
console.log('PASS one test (isQuoteRequestCart) and one phrase (QUOTE_PRICE_PENDING)');

// ── The display test and the flow decision agree, for every cart ───────────
{
  const decision = book.match(/\n  var isQuoteFlow = (\(BOOK\._grandTotalCents === 0\) \|\| BOOK\.wantsQuote \|\| BOOK\._hasCustomQuoteItems);\n/);
  assert.ok(decision, 'goToStep5Payment still decides the quote flow with the same three terms; change isQuoteRequestCart with it');
  assert.match(book, /\n  BOOK\._hasCustomQuoteItems = pricingSnapshotForFlow\.hasCustom;\n/);
  assert.match(book, /\n  BOOK\._grandTotalCents = itemsBlock\.hasCustom && localPricing\.itemSubtotalCents === 0 \? 0 : Math\.max\(0, Number\(pricing\.totalCents \|\| 0\)\);\n  var quotePending = isQuoteRequestCart\(snapshot, BOOK\._grandTotalCents\);\n/,
    'step 5 asks the test with the total the decision reads, right after computing it');
  assert.match(book, /if \(BOOK\.isEmergingMarket\) \{\n\n    BOOK\._isQuoteFlow = false;/, 'an emerging-market request is never the quote flow');

  const decide = new Function('BOOK', `return ${decision[1]};`);
  const helper = new Function('BOOK', 'getPricingSnapshot', `${fn('centsFromDollars')}\n${fn('isQuoteRequestCart')}\nreturn isQuoteRequestCart;`);
  let cases = 0;
  for (const emerging of [false, true]) for (const wantsQuote of [false, true]) for (const hasCustom of [false, true]) for (const totalCents of [0, 1, 43733]) {
    const BOOK = { isEmergingMarket: emerging, wantsQuote, zip: '78701' };
    const snapshot = { hasCustom, grandTotal: totalCents / 100 };
    const isQuoteFlow = !emerging && decide({ _grandTotalCents: totalCents, wantsQuote, _hasCustomQuoteItems: hasCustom });
    const test = helper(BOOK, () => snapshot);
    assert.equal(test(snapshot, totalCents), isQuoteFlow, `step 5 display matches the decision: ${JSON.stringify({ emerging, wantsQuote, hasCustom, totalCents })}`);
    assert.equal(test(snapshot), isQuoteFlow, `earlier steps (total from the cart) match too: ${JSON.stringify({ emerging, wantsQuote, hasCustom, totalCents })}`);
    assert.equal(test(), isQuoteFlow, 'with no snapshot it prices the cart itself');
    cases += 1;
  }
  assert.equal(cases, 24);
}
console.log('PASS the display test equals the step-5 quote decision for all 24 carts');

// ── Every summary asks the test and shows the phrase in place of the figure ─
{
  const step5 = fn('renderStep5OrderTotal');
  assert.match(step5, /var taxLineHtml = pricing\.totalCents > 0 && !quotePending\n/, 'no subtotal, fee or tax lines in a quote request');
  assert.match(step5, /var totalDisplay = quotePending\n    \? QUOTE_PRICE_PENDING\n    : itemsBlock\.hasCustom && localPricing\.itemSubtotalCents === 0\n/, 'the total line shows the phrase');
  assert.match(step5, /\(itemsBlock\.html && !quotePending \?/, 'no priced item lines under the total');
  assert.match(step5, /var totalNote = quotePending \? '' : BOOK\.isEmergingMarket \? 'No payment collected' :/, 'no "Secure checkout" under a quote request');
  // The gift-card total replaces the total only where the tax lines exist.
  assert.match(step5, /if \(giftCardCents > 0 && taxLineHtml\) \{/);

  const plan = fn('renderJobPlanCards');
  assert.match(plan, /var quotePriceHtml = isQuoteRequestCart\(snapshot\)\n    \? '<div class="job-plan-price is-quote">' \+ esc\(QUOTE_PRICE_PENDING\) \+ '<\/div>'\n    : '';/);
  assert.equal(plan.split('(quotePriceHtml || (').length - 1, 2, 'both job-plan cards (preview and plan summary) use it');
  assert.match(plan, /var finalPrice = BOOK\.isEmergingMarket\n    \? 'Service request'/, 'emerging markets keep "Service request"');

  const bar = fn('updateMobileStepSummary');
  assert.match(bar, /\? \(isQuoteRequestCart\(snapshot\)\n      \? '<strong class="mss-total mss-quote" data-testid="running-subtotal">' \+ esc\(QUOTE_PRICE_PENDING\) \+ '<\/strong>'/, 'the sticky bar on phones');

  const rows = fn('updateSvcRows');
  assert.match(rows, /var quotePending = isQuoteRequestCart\(\);/);
  assert.match(rows, /\(svcSubtotal > 0 && !quotePending \? ' - \$' \+ svcSubtotal\.toFixed\(0\) : ''\)/, 'the service list badge drops its subtotal');

  const sidebar = fn('updateOrderSummary');
  assert.match(sidebar, /var quotePending = isQuoteRequestCart\(\);/);
  assert.match(sidebar, /\(quotePending && !item\.customQuote \? '' : '<span class="order-line-price">' \+ esc\(fmtLinePrice\(item\)\) \+ '<\/span>'\)/, 'summary lines drop their amounts');

  const bundle = fn('renderBundleWelcome');
  assert.match(bundle, /var quoteMetricsHtml = isQuoteRequestCart\(\)\n/);
  assert.match(bundle, /<strong>' \+ esc\(QUOTE_PRICE_PENDING\) \+ '<\/strong>/);
  assert.equal(bundle.split('(quoteMetricsHtml || (').length - 1, 2, 'both bundle banners drop "Starts at" and the dollar reward');

  // The phrase slot styles (no shrink-wrap of the card title on phones).
  assert.match(book, /\.book-page \.job-plan-price\.is-quote \{[^}]*flex-shrink: 1;[^}]*text-wrap: balance;[^}]*\}/);
  assert.match(book, /\.mobile-step-summary \.mss-quote \{[^}]*\}/);
}
console.log('PASS step 5, both job-plan cards, the phone bar, service badges, summary lines and bundle banners show the phrase');

// ── A new money renderer must decide too ────────────────────────────────────
{
  // Functions that format money and are allowed to without the test, each for
  // a stated reason. Anything else that formats money must call
  // isQuoteRequestCart (or be added here with its reason).
  const ALLOWED = {
    dollars: 'the formatter itself',
    moneyDisplay: 'the formatter itself',
    fmtPrice: 'a catalog price beside an item in the picker',
    fmtLinePrice: 'one line\'s price; its summary callers decide',
    serviceFromLabel: 'the catalog "From $" label on a service row',
    buildStep5ItemLinesHtml: 'item lines, shown only by renderStep5OrderTotal when not a quote request',
    submitBooking: 'the AssembleCash refresh message, priced bookings only',
  };
  const formatsMoney = (body) => /\bdollars\(|\bmoneyDisplay\(|\bfmtLinePrice\(|' - \$'|'\$' \+|From \$/.test(body);
  const offenders = Object.entries(fns)
    .filter(([name, body]) => formatsMoney(body) && !ALLOWED[name] && !/\bisQuoteRequestCart\(/.test(body))
    .map(([name]) => name);
  assert.deepEqual(offenders, [], 'a function that prints money on /book decides with isQuoteRequestCart, or is listed with its reason');
  for (const name of Object.keys(ALLOWED)) assert.ok(fns[name], `allowlisted ${name} still exists (remove it from the list if not)`);
  // buildStep5ItemLinesHtml's lines are only ever shown by step 5, gated.
  const callers = Object.entries(fns).filter(([name, body]) => name !== 'buildStep5ItemLinesHtml' && /buildStep5ItemLinesHtml\(\)/.test(body)).map(([name]) => name);
  assert.deepEqual(callers, ['renderStep5OrderTotal']);
}
console.log('PASS every function that prints money on /book decides with the same test or is a listed formatter');

// ── Instant-priced copy and the request sent are untouched ──────────────────
{
  const plan = fn('renderJobPlanCards');
  assert.match(plan, /'<div class="job-plan-price">' \+ esc\(schedulePrice\) \+ '<span>' \+ \(snapshot\.hasCustom \? 'Priced items only' : 'Items subtotal'\) \+ '<\/span><\/div>'/);
  assert.match(plan, /\(BOOK\.isEmergingMarket \? 'No payment collected' : \(snapshot\.hasCustom \? 'Estimated priced total' : 'Estimated total'\)\)/);
  const step5 = fn('renderStep5OrderTotal');
  assert.match(step5, /'<div class="booking-money-row"><span>Subtotal<\/span><span>' \+ dollars\(pricing\.itemSubtotalCents \/ 100\) \+ '<\/span><\/div>'/);
  assert.match(step5, /: \(promoApplied \? 'Offer applied' : 'Secure checkout'\)\)\);/);
  assert.match(fn('updateMobileStepSummary'), /: '<strong class="mss-total" data-testid="running-subtotal">' \+ esc\(dollars\(snapshot\.itemSubtotal\)\) \+ '<\/strong>'\)/);
  // The request body: the quote flag still comes from the step-5 decision.
  assert.match(book, /isQuoteRequest: BOOK\._isQuoteFlow \|\| false,/);
  assert.match(book, /\n  BOOK\._isQuoteFlow = isQuoteFlow;\n/);
  assert.doesNotMatch(book, /isQuoteRequest: isQuoteRequestCart/, 'the display test never decides what is sent');
  const decidingReaders = (book.match(/isQuoteRequestCart\(/g) || []).length;
  assert.equal(decidingReaders, 7, 'the test is read by the six summaries and declared once; nothing else (payment, submit) reads it');
}
console.log('PASS instant-priced copy unchanged; the request sent still uses the step-5 decision');

console.log('\nQuote request no-estimate guard passed.');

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
//     two cannot drift apart unnoticed; a cart with nothing chosen (which
//     step 1 never lets past) is no request;
//   - every summary that prints a total or subtotal asks it and shows the one
//     phrase in place of the figure; step 4's button asks it too, and step 5
//     hides the AssembleCash box on a quote request;
//   - any NEW function that formats money, top-level or an inline
//     window.name = function handler, is either a known item/catalog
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
// The inline handlers in the step-5 <script> blocks: `window.name = function`
// (or async function), at any indent, to the `};` at the same indent, or the
// one line when the function closes on it.
function inlineWindowFunctions(src) {
  const out = {};
  let name = null;
  let indent = '';
  let body = [];
  for (const line of src.split('\n')) {
    const m = line.match(/^(\s*)window\.([A-Za-z0-9_$]+) = (?:async )?function\s*\(/);
    if (m && !name) {
      if (/};\s*$/.test(line)) { out[m[2]] = line; continue; }
      name = m[2]; indent = m[1]; body = [line]; continue;
    }
    if (name) {
      body.push(line);
      if (line === `${indent}};`) { out[name] = body.join('\n'); name = null; }
    }
  }
  return out;
}
const fns = topLevelFunctions(book);
const inlineFns = inlineWindowFunctions(book);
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
  assert.match(helper, /if \(!BOOK\.selectedServices\.length \|\| \(!BOOK\.wantsQuote && getJobPlanItemCount\(\) === 0\)\) return false;/,
    'a cart with nothing chosen is no quote request (a bundle whose items were all removed)');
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
  // Which carts reach step 5: step 1 refuses no service, and a service with no
  // item unless the quote box is ticked. So a cart there has a service, and an
  // item or the quote box.
  const step1 = fn('goToStep2Account');
  assert.match(step1, /if \(!hasService\) \{ showErr\('s1-err', 'Please select at least one service\.'\); return; \}/);
  assert.match(step1, /if \(missingItems\.length > 0 && !document\.getElementById\('s1-quote'\)\.checked\) \{/);
  assert.match(step1, /BOOK\.wantsQuote = selectedQuote;/);

  const decide = new Function('BOOK', `return ${decision[1]};`);
  const helper = new Function('BOOK', 'getPricingSnapshot', `${fn('centsFromDollars')}\n${fn('getJobPlanItemCount')}\n${fn('isQuoteRequestCart')}\nreturn isQuoteRequestCart;`);
  let reachable = 0;
  let unreachable = 0;
  for (const emerging of [false, true]) for (const wantsQuote of [false, true]) for (const hasCustom of [false, true]) for (const totalCents of [0, 1, 43733]) for (const items of [0, 1]) for (const services of [0, 1]) {
    // A custom-quote item is an item, and an item belongs to a service; with
    // no item there is nothing to price.
    if (items && !services) continue;
    if (!items && (hasCustom || totalCents > 0)) continue;
    const svc = 'Furniture Assembly';
    const BOOK = {
      isEmergingMarket: emerging, wantsQuote, zip: '78701',
      selectedServices: services ? [svc] : [],
      selectedItems: services ? { [svc]: items ? [{ name: 'item', qty: 1 }] : [] } : {},
    };
    const snapshot = { hasCustom, grandTotal: totalCents / 100 };
    const test = helper(BOOK, () => snapshot);
    const label = JSON.stringify({ emerging, wantsQuote, hasCustom, totalCents, items, services });
    const reachesStep5 = services > 0 && (items > 0 || wantsQuote);
    if (reachesStep5) {
      const isQuoteFlow = !emerging && decide({ _grandTotalCents: totalCents, wantsQuote, _hasCustomQuoteItems: hasCustom });
      assert.equal(test(snapshot, totalCents), isQuoteFlow, `step 5 display matches the decision: ${label}`);
      assert.equal(test(snapshot), isQuoteFlow, `earlier steps (total from the cart) match too: ${label}`);
      assert.equal(test(), isQuoteFlow, `with no snapshot it prices the cart itself: ${label}`);
      reachable += 1;
    } else {
      for (const result of [test(snapshot, totalCents), test(snapshot), test()]) assert.equal(result, false, `nothing chosen is no quote request: ${label}`);
      unreachable += 1;
    }
  }
  assert.equal(reachable, 26);
  assert.equal(unreachable, 6);
}
console.log('PASS the display test equals the step-5 quote decision for all 26 carts that reach it, and is false for the 6 with nothing chosen');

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

  // Step 4's button names the step 5 a cart will reach.
  const step4 = fn('goToStep4Contact');
  assert.match(step4, /if \(BOOK\.isEmergingMarket\) \{\n      s4Btn\.innerHTML = 'Review service request <span>&#8594;<\/span>';\n    \} else if \(isQuoteRequestCart\(\)\) \{\n      s4Btn\.innerHTML = 'Review quote request <span>&#8594;<\/span>';\n    \} else \{\n      s4Btn\.innerHTML = 'Continue to payment <span>&#8594;<\/span>';/,
    'a mixed cart (priced plus custom-quote item) is a quote request at step 4 as at step 5');
  assert.doesNotMatch(step4, /allCustom/, 'no second copy of the quote decision on step 4');

  // AssembleCash is never applied to a quote request; its box is hidden there.
  assert.match(fn('renderStep5OrderTotal'), /var acBox = document\.getElementById\('s5-ac-box'\);\n  if \(acBox\) acBox\.hidden = quotePending;/);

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
console.log('PASS step 5, both job-plan cards, the phone bar, service badges, summary lines and bundle banners show the phrase; step 4 and the AssembleCash box follow the same test');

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

  // The inline step-5 handlers. Each that prints money writes into a box that
  // renderStep5OrderTotal hides on a quote request; the hiding is asserted here.
  const step5 = fn('renderStep5OrderTotal');
  const INLINE_ALLOWED = {
    acCheckoutVerify: ['#s5-ac-box', /if \(acBox\) acBox\.hidden = quotePending;/],
    giftCardRefresh: ['#s5-gc-box', /var giftUsable = !!BOOK\._giftCardsAccepting && !BOOK\._isQuoteFlow && /],
  };
  assert.ok(Object.keys(inlineFns).length >= 5, `the inline handlers were found (${Object.keys(inlineFns).join(', ')})`);
  const inlineOffenders = Object.entries(inlineFns)
    .filter(([name, body]) => formatsMoney(body) && !INLINE_ALLOWED[name] && !/\bisQuoteRequestCart\(/.test(body))
    .map(([name]) => name);
  assert.deepEqual(inlineOffenders, [], 'an inline window.* handler that prints money on /book is hidden on a quote request (listed here) or decides with isQuoteRequestCart');
  for (const [name, [box, hidden]] of Object.entries(INLINE_ALLOWED)) {
    assert.ok(inlineFns[name], `allowlisted inline ${name} still exists`);
    assert.match(step5, hidden, `${box}, where ${name} prints money, is hidden on a quote request`);
  }
  // buildStep5ItemLinesHtml's lines are only ever shown by step 5, gated.
  const callers = Object.entries(fns).filter(([name, body]) => name !== 'buildStep5ItemLinesHtml' && /buildStep5ItemLinesHtml\(\)/.test(body)).map(([name]) => name);
  assert.deepEqual(callers, ['renderStep5OrderTotal']);
}
console.log('PASS every function that prints money on /book, top-level or inline, decides with the same test or is a listed formatter or hidden box');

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
  assert.equal(decidingReaders, 8, 'the test is declared once and read by the six summaries and the step-4 button; nothing else (payment, submit) reads it');
}
console.log('PASS instant-priced copy unchanged; the request sent still uses the step-5 decision');

console.log('\nQuote request no-estimate guard passed.');

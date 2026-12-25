#!/usr/bin/env node
// Panel seat 15: no internal vocabulary reaches a customer.
//
// Seat 13 owns the colour token, so #5eead4 fails the build. Nothing owned the
// words, so "Your card is authorized, not charged. Payment is captured only
// after completed work" shipped, and so did "Upload failed (server said 502)".
// Both are true. Neither is readable by the person they were written for, and
// Article 16 only ever asked about the first thing.
//
// Scope is deliberate. Customer-addressed email, SMS and push, plus the visible
// copy on the customer pages. Owner surfaces are exempt: the owner dashboard is
// an operator console and needs the real terms.

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  CUSTOMER_FORBIDDEN_TERMS,
  CUSTOMER_SUPPLY_TERMS,
  visibleCustomerText,
  findCustomerLanguageViolations,
  findJustifyingCopy,
  JUSTIFYING_PHRASES,
} from '../api/_customer-language.js';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

// ── The map itself must stay usable ─────────────────────────────────────────
assert.ok(CUSTOMER_FORBIDDEN_TERMS.length >= 15, 'the term map was gutted');
for (const rule of CUSTOMER_FORBIDDEN_TERMS) {
  assert.ok(rule.pattern instanceof RegExp && rule.say, 'every term needs a pattern and a replacement');
}

// Ordinary English must survive, or the guard gets deleted by the next person
// in a hurry rather than obeyed.
for (const safe of [
  'Avoid the stairs if you can.',
  'We will send a reminder the day before.',
  'Your Easer is on the way and will text you.',
  'Nothing has been charged yet.',
  'We placed a hold on your card.',
  'A second pro is joining your appointment.',
  'Please try again in 4 minutes. Nothing was charged.',
  "We email you your pro's name when they confirm.",
  'Online booking is available in this Texas ZIP.',
  // Where the pro is, said the one way a customer is told it (2026-12-22).
  'Your service pro is on the way. About 15 minutes away.',
  'Track your booking here.',
]) {
  assert.deepEqual(findCustomerLanguageViolations(safe), [],
    `false positive on ordinary copy: ${safe}`);
}

// And the real offenders must be caught.
for (const bad of [
  'Your card is authorized, not charged.',
  'Payment is captured after completed work.',
  'Your booking is in_progress.',
  'Upload failed (server said 502). HTTP error.',
  'Your payout is pending.',
  'The assembler will arrive soon.',
  // Owner, 2026-12-20, from the app's price box and a refused booking.
  'Pros are limited near this ZIP.',
  'We confirm local coverage before your visit.',
  "We're matching you with a verified Easer.",
  'Our team is reviewing local Easer availability.',
  'Too many requests. Please wait a moment.',
  // An Easer's location is never shown to a customer, only about how far away.
  'See your pro on the live map.',
  'Your pro is sharing GPS coordinates.',
  'ETA 12 minutes.',
  'Track your pro as they drive over.',
]) {
  assert.ok(findCustomerLanguageViolations(bad).length > 0, `missed: ${bad}`);
}

// ── Copy must not argue with the reader ─────────────────────────────────────
for (const plain of [
  'Your Easer is on the way.',
  'We placed a hold on your card. Nothing has been taken.',
  'Cancelling now carries the reschedule cancellation fee.',
  'We will email you as soon as it is sent.',
]) {
  assert.deepEqual(findJustifyingCopy(plain), [], `false positive on plain copy: ${plain}`);
}
for (const preachy of [
  'That window is there so a refund or a dispute is settled before money moves.',
  'Because this booking was rescheduled, a later cancellation incurs a fee.',
  'We hold the payout for 24 hours to ensure disputes are settled first.',
  'Please note that your card will not be charged today.',
]) {
  assert.ok(findJustifyingCopy(preachy).length > 0, `missed self-justifying copy: ${preachy}`);
}

// Interpolations are values, not our words: ${booking.assembler_name} renders a
// person's name, and flagging it would train everyone to ignore this test.
assert.deepEqual(
  findCustomerLanguageViolations('Hi ${customerFirstName}, ${booking.assembler_name} is on the way.'),
  [],
  'a template interpolation is a value, not copy',
);
// Markup and its attributes are not read either.
assert.deepEqual(
  findCustomerLanguageViolations('<div id="stripe-card-element" class="capture"><p>You are all set.</p></div>'),
  [],
  'HTML attributes are not customer copy',
);
assert.equal(visibleCustomerText('<p>Hello</p>').trim(), 'Hello');

// ── Every customer-addressed notification ───────────────────────────────────
async function jsFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await jsFiles(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const SENDERS = /\b(sendEmail|sendSms|sendPushToUser)\s*\(/g;
const failures = [];

/**
 * The text of one send call, from its opening paren to the paren that closes
 * it. Slicing a fixed window instead swept up whatever code happened to follow
 * — SELECT lists, other calls — and reported column names as customer copy.
 * That is exactly the noise that gets a guard switched off instead of obeyed.
 */
function callSource(src, openParen) {
  let depth = 0;
  for (let i = openParen; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '`' || ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openParen, i + 1);
    }
  }
  return src.slice(openParen, openParen + 8000);
}

for (const file of await jsFiles(join(ROOT, 'api'))) {
  const src = await readFile(file, 'utf8');
  for (const call of src.matchAll(SENDERS)) {
    const block = callSource(src, src.indexOf('(', call.index));
    const recipientExpr = (block.match(/\b(?:to|recipient)\s*:\s*([^,\n]+)/) || [])[1] || '';
    const goesToOwner = /ownerEmail\(\)/.test(recipientExpr);
    // Labelled at all, versus labelled with a value we can classify here. A
    // dynamic `recipientType: recipient.type` is a real label — the send is
    // attributable at runtime — it simply cannot be sorted into customer or
    // Easer copy rules from source, so it is exempt from those, not from this.
    const labelled = /recipientType\s*:/.test(block);
    const who = block.match(/recipientType:\s*'([a-z_]+)'/);

    // Not every match is a send site. The shared modules ARE the send function,
    // and several callers inject it (`email = options => sendEmail(options)`)
    // or fan out a payload built elsewhere. Those forward someone else's meta;
    // the label belongs at the real call, which this loop reaches separately.
    const forwards = !recipientExpr
      || /^\s*(options|message|payload|body)\s*$/.test(recipientExpr)
      || /=>\s*send/.test(src.slice(Math.max(0, call.index - 60), call.index));
    const sharedModule = /[\\/]_[a-z-]+\.js$/.test(file);
    // A meta built above the call (`meta` shorthand, or `meta: someVar`) is
    // still a label; it just is not written inline.
    const metaByReference = /\bmeta\s*[,}]/.test(block) || /meta:\s*[A-Za-z_$][\w$]*\s*[,}]/.test(block);

    // An unlabelled send is not merely badly logged — it is INVISIBLE to every
    // check below, because they all key on recipientType. That is how
    // "Your existing payment authorization has not changed; capture occurs
    // only after completion" sat in a customer email while this guard passed.
    // Anything not addressed to the owner must say who it is for.
    if (!labelled && !goesToOwner && !forwards && !sharedModule && !metaByReference) {
      failures.push(`${relative(ROOT, file)}:${src.slice(0, call.index).split('\n').length} sends to "${recipientExpr.trim()}" with no recipientType — an unlabelled send escapes every copy rule here`);
      continue;
    }
    if (!who || !['customer', 'easer'].includes(who[1])) continue;
    // Only string literals; identifiers and object keys are not copy.
    const literals = block.match(/`[^`]*`|'[^']*'|"[^"]*"/g) || [];
    const line = src.slice(0, call.index).split('\n').length;
    for (const literal of literals) {
      // The jargon map is customer-only. An Easer genuinely HAS a payout and is
      // dispatched to jobs; banning those words for them would be false.
      if (who[1] === 'customer') {
        for (const hit of findCustomerLanguageViolations(literal)) {
          failures.push(`${relative(ROOT, file)}:${line} says "${hit.term}" to a customer — say ${hit.say}`);
        }
      }
      // Arguing the rule is wrong for both. Say what happened and what to do.
      for (const hit of findJustifyingCopy(literal)) {
        failures.push(`${relative(ROOT, file)}:${line} explains itself to the ${who[1]} with "${hit.phrase}" — cut the reason, keep the fact: "${hit.sentence}"`);
      }
    }
  }
}

// ── Customer pages the SERVER renders ───────────────────────────────────────
// The first version of this guard checked emails plus track.html and book.html
// and called that the customer surface. It was not. The secure card page is
// built as a string inside api/booking/payment-recovery.js, so it was never
// scanned, and it told people their card would be "authorized now and captured
// after completed work" and that "a disclosed late-cancellation fee may apply"
// — on the one page where someone types a card number. Anything served as HTML
// to a customer counts, wherever it is built.
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const src = await readFile(file, 'utf8');
  if (!/<!doctype html|<!DOCTYPE html/.test(src)) continue;
  if (!/res\.(?:send|status\(\d+\)\.send)|text\/html/.test(src)) continue;
  // The owner has his own served pages; they may use the real terms.
  if (/[\/]owner[\/]/.test(file) && !/quote-approve/.test(file)) continue;
  // A served page puts half its words in its own <script>: status lines
  // assigned to textContent and thrown Error messages. visibleCustomerText
  // strips script blocks, so "Authorizing securely..." and "Authorization
  // complete" sat on the card page unseen. Pull those strings out too.
  for (const [, msg] of src.matchAll(/(?:textContent|innerHTML)\s*=\s*'([^']{12,})'/g)) {
    for (const hit of findCustomerLanguageViolations(msg)) {
      failures.push(`${relative(ROOT, file)} shows "${hit.term}" in a page message — say ${hit.say}`);
    }
  }
  for (const [, msg] of src.matchAll(/new Error\(\s*'([^']{12,})'\s*\)/g)) {
    for (const hit of findCustomerLanguageViolations(msg)) {
      failures.push(`${relative(ROOT, file)} throws "${hit.term}" at a customer — say ${hit.say}`);
    }
  }
  for (const page of src.match(/`[^`]{120,}`/g) || []) {
    if (!/<!doctype html/i.test(page)) continue;
    for (const hit of findCustomerLanguageViolations(page)) {
      failures.push(`${relative(ROOT, file)} serves a page saying "${hit.term}" to a customer — say ${hit.say}`);
    }
    for (const hit of findJustifyingCopy(page)) {
      failures.push(`${relative(ROOT, file)} serves a page that explains itself with "${hit.phrase}" — keep the fact: "${hit.sentence}"`);
    }
  }
}

// ── Visible copy on the customer pages ──────────────────────────────────────
// "Secured by Stripe" is deliberately not a banned term: naming the processor
// is a trust signal the customer benefits from. The mechanics are what they
// never asked about.
for (const page of ['track.html', 'book.html']) {
  const src = await readFile(join(ROOT, page), 'utf8');
  for (const hit of findCustomerLanguageViolations(src)) {
    failures.push(`${page} shows "${hit.term}" to a customer — say ${hit.say}`);
  }
}

// ── The tip (api/booking/_tips.js) ──────────────────────────────────────────
// Its customer messages are constants and its receipt is built outside the
// send call, so neither is reached by the scan above. Read them here, with the
// review page's own tip copy.
{
  const tips = await import('../api/booking/_tips.js');
  const tipCopy = [
    ...Object.values(tips.TIP_CUSTOMER_MESSAGES),
    tips.tipDestinationSentence([]),
    tips.tipDestinationSentence([{ firstName: 'Dana' }, { firstName: 'Sam' }]),
    visibleCustomerText(tips.buildTipReceiptEmail({
      booking: { customer_name: 'Pat Doe', ref: 'AAE-TEST', service: 'Furniture Assembly' },
      tip: { amount_cents: 2000 }, crew: false, leadFirst: 'Dana',
    })),
  ];
  const review = await readFile(join(ROOT, 'review.html'), 'utf8');
  const tipScript = review.slice(review.indexOf('// ─── Tip'), review.indexOf('async function submitReview'));
  for (const [, msg] of tipScript.matchAll(/'([^'\n]{12,})'/g)) {
    // Sentences only: a capital first, no code punctuation.
    if (!/^[A-Z][^=<>(){};]* [^=<>(){};]*$/.test(msg)) continue;
    tipCopy.push(msg);
  }
  for (const text of tipCopy) {
    for (const hit of findCustomerLanguageViolations(text)) {
      failures.push(`tip copy says "${hit.term}" to a customer: say ${hit.say} ("${text}")`);
    }
    for (const hit of findJustifyingCopy(text)) {
      failures.push(`tip copy explains itself with "${hit.phrase}": keep the fact ("${hit.sentence}")`);
    }
  }

  // The Easer's side of the same tip (api/assembler/_easer-tips.js): states the
  // fact, never the why, and promises no tax form the CPA has not settled.
  const easerTips = await import('../api/assembler/_easer-tips.js');
  const tip = { status: 'succeeded', amount_cents: 2000, stripe_account_id: 'platform', easer_id: 'e1' };
  const easerTipCopy = [
    easerTips.EASER_TIP_TAX_SENTENCE,
    ...['sent', 'pending', 'sending', 'waiting'].map(status => easerTips.easerTipView(tip, { amountCents: 2000, basis: 'solo', status, statusReason: status === 'waiting' ? 'easer_cannot_receive:x' : null }, 'e1').line),
    easerTips.easerTipView(tip, { amountCents: 800, basis: 'pay_share', status: 'pending' }, 'e1').line,
  ];
  for (const text of easerTipCopy) {
    for (const hit of findJustifyingCopy(text)) {
      failures.push(`Easer tip copy explains itself with "${hit.phrase}": keep the fact ("${hit.sentence}")`);
    }
    if (/1099|tax form|box 1/i.test(text)) failures.push(`Easer tip copy promises a tax form the CPA has not settled ("${text}")`);
  }
}

// ── Server answers a customer reads (owner, 2026-12-20) ─────────────────────
// The app shows a server's { error } as written, and the price box shows its
// notes and labels. "Pros are limited near this ZIP" reached the app that way,
// and "Too many requests" reached the booking page. Every string literal in an
// error, message, note, detail, label, title or reason of a customer endpoint
// is held to the same words as an email.
const CUSTOMER_ENDPOINTS = [
  'api/booking.js', 'api/booking-confirmed.js', 'api/_promotions.js',
  'api/booking/setup-intent.js', 'api/booking/promo-preview.js', 'api/booking/_checkout.js',
  'api/booking/track.js', 'api/booking/_customer-status.js', 'api/booking/_customer-payment-summary.js',
  'api/booking/_cancellation-fee-summary.js', 'api/booking/guest-cancel.js', 'api/booking/customer-bookings.js',
  'api/booking/area-coverage.js', 'api/booking/request-track-link.js', 'api/booking/_wait-lead.js',
  'api/customer/sign-in.js', 'api/customer/payment-methods.js', 'api/customer/account.js',
  'api/track/request-code.js', 'api/track/verify-code.js',
  'api/assemblecash/request-code.js', 'api/assemblecash/verify-code.js',
  'api/booking/reschedule.js', 'api/booking/tip.js', 'api/booking/time-proposal.js', 'api/booking/change-order-approve.js',
  // The pages behind an engagement email's links (2026-12-24).
  'api/email-preferences.js', 'api/unsubscribe.js',
  // Only the functions a customer reaches; prepareQuote is the owner's.
  ['api/owner/quote-approve.js', ['respondToQuote', 'renderQuoteApproval', 'authorizeCustomerApprovedQuote', 'finalizeQuote']],
];
// The source of the named top-level functions only, each up to the next one.
function functionBodies(src, names) {
  const starts = [...src.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].map(m => ({ name: m[1], at: m.index }));
  return starts.map((f, i) => names.includes(f.name) ? src.slice(f.at, starts[i + 1]?.at ?? src.length) : '').join('\n');
}
const LITERAL_PROPS = /\b(?:error|message|note|detail|label|title|reason)\s*:\s*(['"`])((?:(?!\1)[^\\\n]|\\.){8,}?)\1/g;
for (const entry of CUSTOMER_ENDPOINTS) {
  const [rel, only] = Array.isArray(entry) ? entry : [entry, null];
  const whole = (await readFile(join(ROOT, rel), 'utf8')).replace(/\r\n/g, '\n');
  const src = only ? functionBodies(whole, only) : whole;
  if (only) assert.equal(only.filter(name => !new RegExp(`function ${name}\\b`).test(src)).length, 0, `${rel} must still define ${only.join(', ')}`);
  for (const [, , text] of src.matchAll(LITERAL_PROPS)) {
    for (const hit of findCustomerLanguageViolations(text)) {
      failures.push(`${rel} answers a customer with "${hit.term}" — say ${hit.say}`);
    }
  }
}

// ── The customer app's own words ────────────────────────────────────────────
const swiftDirs = ['mobile/ios/Customer/Customer', 'mobile/ios/Shared'];
for (const dir of swiftDirs) {
  for (const name of (await readdir(join(ROOT, dir))).filter(f => f.endsWith('.swift'))) {
    const src = await readFile(join(ROOT, dir, name), 'utf8');
    for (const [, text] of src.matchAll(/(?:String\(localized:\s*|Text\(\s*)"((?:[^"\\\n]|\\.)*)"/g)) {
      for (const hit of findCustomerLanguageViolations(text)) {
        failures.push(`${dir}/${name} shows "${hit.term}" in the app — say ${hit.say}`);
      }
    }
  }
}

// ── Words the booking pages set from script ─────────────────────────────────
// visibleCustomerText strips <script>, so a status line or a thrown fallback
// was never read: "Too many requests. Please wait a few minutes." sat there.
for (const page of ['track.html', 'book.html']) {
  const src = await readFile(join(ROOT, page), 'utf8');
  const literals = [
    ...src.matchAll(/(?:textContent|innerHTML)\s*=\s*'([^'\n]{12,})'/g),
    ...src.matchAll(/new Error\((?:[^'()\n]*\|\|\s*)?'([^'\n]{12,})'\)/g),
  ];
  for (const [, text] of literals) {
    for (const hit of findCustomerLanguageViolations(text)) {
      failures.push(`${page} sets "${hit.term}" from script — say ${hit.say}`);
    }
  }
}

// Every prose string a booking page script builds, concatenated HTML included:
// "Final reward is 5% of the captured total" sat in a bundle panel assembled
// from '+' pieces that neither scan above reads. Code fragments are not prose,
// so only the payment-mechanics and supply words are held here.
const SCRIPT_RULES = [
  ...CUSTOMER_FORBIDDEN_TERMS.filter(r => /authoriz|captur|payment\[_ \]intent|dispatch\(\?:ed/.test(r.pattern.source)),
  ...CUSTOMER_SUPPLY_TERMS,
];
assert.equal(SCRIPT_RULES.length, CUSTOMER_SUPPLY_TERMS.length + 4, 'script scan must hold authorize, capture, PaymentIntent and dispatch');
for (const page of ['track.html', 'book.html']) {
  const src = (await readFile(join(ROOT, page), 'utf8')).replace(/\r\n/g, '\n');
  for (const [, script] of src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const [, , text] of script.matchAll(/(['"])((?:(?!\1)[^\\\n]|\\.){12,}?)\1/g)) {
      if (!/\s/.test(text)) continue;
      const prose = visibleCustomerText(text);
      for (const rule of SCRIPT_RULES) {
        const hit = prose.match(rule.pattern);
        if (hit) failures.push(`${page} builds "${hit[0]}" in script — say ${rule.say}`);
      }
    }
  }
}

// ── Public pages say nothing about supply or card mechanics ─────────────────
// "Online booking remains open across Texas; an eligible local Easer is
// confirmed before the visit is assigned" sat on the locations page, and
// "Booking is limited to active Easer coverage" on the contact page. Every
// customer-facing page at the root and in blog/ is read. Easer recruiting
// pages and the legal documents are written for other readers.
{
  const PUBLIC_RULES = SCRIPT_RULES;
  const isPublic = (name) => name.endsWith('.html') && !/^(?:easer-jobs-|become-an-easer|terms\.|privacy\.)/.test(name);
  const pages = [
    ...(await readdir(ROOT)).filter(isPublic),
    ...(await readdir(join(ROOT, 'blog'))).filter(isPublic).map(name => `blog/${name}`),
  ];
  assert.ok(pages.length > 300, `public page scan found only ${pages.length} pages`);
  for (const page of pages) {
    const text = visibleCustomerText(await readFile(join(ROOT, page), 'utf8'));
    for (const rule of PUBLIC_RULES) {
      const hit = text.match(rule.pattern);
      if (hit) failures.push(`${page} tells a customer "${hit[0]}" — say ${rule.say}`);
    }
  }
}

// ── Every sentence the customer-facing modules hold ─────────────────────────
// The property scan above reads error/message/note/label literals. A note built
// from a variable or a template ("Pros are limited near ${zip}") slipped past
// it, so these modules are read literal by literal, comments skipped.
function stringLiterals(src) {
  const out = [];
  let i = 0;
  let prev = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; if (i < 2) break; continue; }
    if (c === '/' && /[(,=:[!&|?{};+]|^$/.test(prev)) {
      // A regular expression literal: skip it, classes included.
      let j = i + 1; let inClass = false;
      while (j < src.length && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) break;
        j++;
      }
      i = j + 1; prev = '/';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1; let text = ''; let depth = 0;
      while (j < src.length) {
        const d = src[j];
        if (d === '\\') { text += src.slice(j, j + 2); j += 2; continue; }
        if (c === '`' && d === '$' && src[j + 1] === '{') { depth++; text += ' '; j += 2; continue; }
        if (c === '`' && depth > 0) { if (d === '{') depth++; if (d === '}') depth--; j++; continue; }
        if (d === c) break;
        text += d; j++;
      }
      out.push(text);
      i = j + 1; prev = c;
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}
{
  const MODULES = [
    'api/booking/_checkout.js', 'api/booking/_customer-status.js', 'api/booking/_customer-payment-summary.js',
    'api/booking/_cancellation-fee-summary.js', 'api/_easer-coverage.js', 'api/booking/area-coverage.js',
    'api/booking/promo-preview.js', 'api/booking/setup-intent.js', 'api/_promotions.js', 'api/_card-setup.js',
    // The engagement emails and the pages behind their links (2026-12-24).
    'api/_engagement-content.js', 'api/_engagement-builders.js', 'api/_email-preferences-page.js',
  ];
  // A select list ("id, status, assembler_id") is a query, not a sentence.
  const isColumnList = (text) => /_/.test(text) && /^[\w\s,.:()!*-]+$/.test(text);
  for (const rel of MODULES) {
    const src = (await readFile(join(ROOT, rel), 'utf8')).replace(/\r\n/g, '\n');
    for (const text of stringLiterals(src)) {
      if (text.length < 12 || !/\s/.test(text) || isColumnList(text)) continue;
      for (const hit of findCustomerLanguageViolations(text)) {
        failures.push(`${rel} holds "${hit.term}" in "${text.slice(0, 80)}" — say ${hit.say}`);
      }
    }
  }
  // The tokenizer itself must see past comments and find a template's words.
  const probe = stringLiterals("// 'Pros are limited'\n/* \"coverage\" */ const a = /'x'/; const b = `Hi ${name}, pros are limited`;");
  assert.deepEqual(probe, ['Hi  , pros are limited'], 'stringLiterals must skip comments and regexes and read templates');
}

// ── What a customer status and payment line say, for every state ───────────
{
  const { customerStatusLabel, declinedKind } = await import('../api/booking/_customer-status.js');
  const { customerPaymentSummary, customerConfirmationPaymentLine } = await import('../api/booking/_customer-payment-summary.js');
  const { expiryDeclineReason } = await import('../api/booking/_pending-expiry.js');
  const { CUSTOMER_DECLINED_QUOTE_PREFIX } = await import('../api/booking/_quote-state.js');
  // decline_reason is written in two places and read here; the three stay in step.
  const declined = [
    [expiryDeclineReason({ kind: 'quote' }), 'quote_expired'],
    [expiryDeclineReason({ kind: 'quote_request' }), 'quote_expired'],
    [expiryDeclineReason({ kind: 'standard_payment', trigger: 'appointment_passed' }), 'unfinished'],
    [expiryDeclineReason({ kind: 'standard_payment' }), 'unfinished'],
    [expiryDeclineReason({ kind: 'request' }), 'unfinished'],
    [`${CUSTOMER_DECLINED_QUOTE_PREFIX}too expensive`, 'quote_declined'],
    ['Owner declined: outside service hours', 'declined'],
  ];
  for (const [reason, kind] of declined) {
    assert.equal(declinedKind({ status: 'declined', decline_reason: reason }), kind, `"${reason}" reads as ${kind}`);
  }
  assert.equal(declinedKind({ status: 'declined', decline_reason: '', payment_status: 'quote_pending_approval' }), 'quote_expired');
  const far = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const rows = [
    ...declined.map(([decline_reason]) => ({ status: 'declined', decline_reason })),
    { status: 'cancelled' }, { status: 'completed', payment_status: 'captured' }, { status: 'completed' },
    { status: 'in_progress' }, { status: 'arrived' }, { status: 'en_route' },
    { status: 'confirmed', payment_status: 'card_saved', date: far, time: '10:00 AM - 12:00 PM' },
    { status: 'confirmed', payment_status: 'authorized', date: far },
    { status: 'confirmed', assembler_id: 'x', assembler_accepted_at: '2026-12-01T00:00:00Z', assembler_name: 'Sam Lee', date: far, time: '10:00 AM - 12:00 PM' },
    { status: 'pending', payment_status: 'quote_requested', has_custom_quote: true },
    { status: 'pending', payment_status: 'quote_pending_approval', has_custom_quote: true },
    { status: 'pending' }, { status: 'confirmed', return_visit_required: true, return_visit_date: far },
  ];
  for (const row of rows) {
    const words = customerStatusLabel(row);
    for (const hit of findCustomerLanguageViolations(`${words.label}. ${words.detail || ''}`)) {
      failures.push(`customerStatusLabel(${row.status}/${row.payment_status || row.decline_reason || ''}) says "${hit.term}"`);
    }
    let summary = null;
    try { summary = customerPaymentSummary({ ...row, total_price: 216.5, payment_method_type: 'card' }); } catch { summary = null; }
    const strings = (v) => typeof v === 'string' ? [v] : (v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
    for (const hit of findCustomerLanguageViolations(strings(summary).join('. '))) {
      failures.push(`customerPaymentSummary(${row.status}/${row.payment_status || ''}) says "${hit.term}"`);
    }
  }
  // Every sentence the arrival estimate can say (booking/_customer-status.js),
  // over every whole minute from 0 to four hours, plus what it refuses.
  const { arrivalEstimateText } = await import('../api/booking/_customer-status.js');
  const estimateWords = new Set();
  for (let minutes = 0; minutes <= 240; minutes += 1) {
    const text = arrivalEstimateText(minutes);
    if (minutes === 0) assert.equal(text, null, 'no minutes, no line');
    else estimateWords.add(text);
  }
  for (const nothing of [null, undefined, -3, NaN, Infinity, '']) assert.equal(arrivalEstimateText(nothing), null, `${String(nothing)} gives no line`);
  assert.ok(estimateWords.has('Almost there.') && estimateWords.has('About 5 minutes away.') && estimateWords.has('About 25 minutes away.') && estimateWords.has('More than an hour away.'));
  for (const text of estimateWords) {
    for (const hit of findCustomerLanguageViolations(text)) failures.push(`arrivalEstimateText says "${hit.term}": "${text}"`);
    for (const hit of findJustifyingCopy(text)) failures.push(`arrivalEstimateText explains itself: "${hit.sentence}"`);
    if (/\d{1,2}:\d{2}|\b(?:am|pm)\b/i.test(text)) failures.push(`arrivalEstimateText promises a clock time: "${text}"`);
  }
  // The en_route status still says only that the pro is on the way: the
  // estimate is its own field, so an app that never refreshes cannot freeze it.
  assert.deepEqual(customerStatusLabel({ status: 'en_route' }), { label: 'Your service pro is on the way', detail: null });
  for (const args of [
    { totalCents: 21650 }, { totalCents: 21650, paymentMethodType: 'klarna' }, { totalCents: 0 },
    { totalCents: 21650, giftCardAppliedCents: 5000, giftCardLast4: '1234' },
  ]) {
    for (const hit of findCustomerLanguageViolations(customerConfirmationPaymentLine(args))) {
      failures.push(`customerConfirmationPaymentLine(${JSON.stringify(args)}) says "${hit.term}"`);
    }
  }
}

// ── The price box, called the way the booking page and the app call it ─────
// Reading literals cannot see a note composed at run time. The preview is run
// for real across priced, quote and mixed carts, four Texas hubs, no date, a
// same-week and a far date, and a code that does not exist, and every word it
// returns is read.
{
  const { _useMemoryRateLimitsForTests } = await import('../api/_ratelimit.js');
  _useMemoryRateLimitsForTests({ record: async () => {} });
  const { default: promoPreview } = await import('../api/booking/promo-preview.js');
  const empty = { data: null, error: null, count: 0 };
  const chain = new Proxy(function () {}, {
    get(_, prop) { return prop === 'then' ? (ok, bad) => Promise.resolve(empty).then(ok, bad) : () => chain; },
    apply() { return chain; },
  });
  const sb = { from: () => chain, rpc: async () => empty };
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const priced = { 'Furniture Assembly': [{ name: 'Bed frame — queen', qty: 1 }] };
  const quote = { 'Outdoor & Playsets': [{ name: 'Storage shed assembly — custom quote', qty: 1 }] };
  const carts = {
    priced: { services: ['Furniture Assembly'], items: priced },
    quote: { services: ['Outdoor & Playsets'], items: quote, isQuoteRequest: true },
    mixed: { services: ['Furniture Assembly', 'Outdoor & Playsets'], items: { ...priced, ...quote } },
  };
  const sentences = (text) => String(text || '').split(/(?<=[.!?])\s+/).map(t => t.trim().toLowerCase()).filter(Boolean);
  const call = async (body, ip) => {
    let status = 200; let json = null;
    const res = { status(code) { status = code; return this; }, json(data) { json = data; return this; }, setHeader() {}, end() { return this; } };
    await promoPreview({ method: 'POST', headers: { 'x-forwarded-for': ip }, body }, res, { sb });
    return { status, json };
  };
  let n = 0;
  for (const zip of ['78701', '77002', '79901', '75001']) {
    for (const date of [null, day(1), day(20)]) {
      for (const [kind, cart] of Object.entries(carts)) {
        for (const promoCode of ['', 'NOTACODE42']) {
          n++;
          const { status, json } = await call({ ...cart, zip, date, time: '10:00 AM - 12:00 PM', promoCode, email: 'shopper@example.com' }, `198.51.100.${n}`);
          assert.equal(status, 200, `price box ${kind} ${zip} ${date} answered ${status}: ${JSON.stringify(json)}`);
          const said = [
            json.plan?.note, json.plan?.button, json.plan?.problem, json.summary?.note, json.summary?.total_label,
            ...(json.summary?.rows || []).map(r => r.label), json.promo?.message, json.gift_card_error?.error,
          ].filter(Boolean);
          for (const text of said) {
            for (const hit of findCustomerLanguageViolations(text)) failures.push(`price box (${kind}, ${zip}, ${date || 'no date'}) says "${hit.term}" in "${text}"`);
          }
          const all = [...sentences(json.plan?.note), ...sentences(json.plan?.problem), ...sentences(json.summary?.note)];
          const repeated = all.filter((t, i) => all.indexOf(t) !== i);
          if (repeated.length) failures.push(`price box (${kind}, ${zip}, ${date || 'no date'}) says "${repeated[0]}" twice`);
        }
      }
    }
  }
  // A code typed past the guessing limit still gets the price, and the words say when to try it.
  let last = null;
  for (let k = 0; k < 30; k++) last = await call({ ...carts.priced, zip: '78701', promoCode: `GUESS${k}XYZ`, email: 'shopper@example.com' }, '198.51.100.250');
  assert.equal(last.status, 200, 'a code past the guessing limit never blocks the price');
  assert.match(last.json.promo.message, /^Try this code again in \d+ minutes?\.$/, `past the limit the box says when: ${last.json.promo.message}`);
  for (const hit of findCustomerLanguageViolations(last.json.promo.message)) failures.push(`promo try-later says "${hit.term}"`);
}

// ── One way to refuse a customer for going too fast ─────────────────────────
// Every customer 429 goes through api/_ratelimit.js sendRateLimited: the real
// wait, Retry-After, and a record for the owner. Owner, Easer, AI-assistant and
// public photo routes keep their own and are listed here by name.
const OWN_429 = new Set([
  'api/_ratelimit.js', 'api/mcp.js', 'api/job-photos.js', 'api/ai/receptionist.js', 'api/ai/support.js',
  // An Easer's phone posting its location on the way; sendRateLimited records a customer.
  'api/booking/en-route-location.js',
]);
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  if (OWN_429.has(rel) || rel.startsWith('api/owner/') || rel.startsWith('api/assembler/')) continue;
  const src = await readFile(file, 'utf8');
  if (/status\(429\)/.test(src)) failures.push(`${rel} answers a customer 429 itself — use sendRateLimited or limitOrRespond in api/_ratelimit.js`);
}

// ── Say each thing once ─────────────────────────────────────────────────────
// The owner's test booking read "Nothing is charged today. You pay after the
// job is done. ... and you pay only when the job is done." in one box. Every
// note the price box and the booked screen compose is checked for a repeat.
{
  const { checkoutPlan, checkoutSummary } = await import('../api/booking/_checkout.js');
  const sentences = (text) => String(text || '').split(/(?<=[.!?])\s+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const far = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const plans = [
    checkoutPlan({ totalCents: 20000, hasCustomQuote: false, date: null }),
    checkoutPlan({ totalCents: 20000, hasCustomQuote: false, date: far }),
    checkoutPlan({ totalCents: 0, hasCustomQuote: true, date: far }),
    checkoutPlan({ totalCents: 20000, hasCustomQuote: true, date: far, mixedQuote: true }),
  ];
  const pricing = { subtotalCents: 20000, taxCents: 1650, totalCents: 21650, serviceCallFeeCents: 0, hasCustomQuote: false, items: [] };
  let summaryNote = null;
  try { summaryNote = checkoutSummary(pricing, null, null, null)?.note || null; } catch { summaryNote = null; }
  for (const plan of plans) {
    const all = [...sentences(plan.note), ...sentences(summaryNote)];
    const repeated = all.filter((s, i) => all.indexOf(s) !== i);
    if (repeated.length) failures.push(`the ${plan.kind} price box says "${repeated[0]}" twice`);
    for (const s of all) {
      if (/\bpay\b/.test(s) && all.filter(t => t !== s && /\bpay\b/.test(t) && /after the job|when the job/.test(t) && /after the job|when the job/.test(s)).length) {
        failures.push(`the ${plan.kind} price box states when you pay more than once`);
        break;
      }
    }
    for (const hit of findCustomerLanguageViolations(plan.note)) failures.push(`plan note says "${hit.term}"`);
  }
}

// ── Playset sizes and outdoor windows (2026-12-24) ────────────────────
// Built from catalog data, so no literal scan above reaches them: the size
// names, blurbs, hours, the site line, the retired-line refusal and the
// daylight-window refusal. Held to the same words, and to stating the fact.
{
  const { getBookingCatalog } = await import('../api/_pricing.js');
  const { outdoorWindowMessage } = await import('../api/booking/_booking-slots.js');
  const catalog = getBookingCatalog();
  const outdoor = (catalog.subcategories['Outdoor & Playsets'] || []).flatMap(g => g.items || []);
  const texts = [
    catalog.outdoorSiteLine,
    catalog.outdoorTooLongForOneVisit,
    ...(catalog.retiredItems || []).map(r => r.message),
    ...outdoor.filter(i => i.outdoor === true).flatMap(i => [i.name, catalog.hoursText(i), catalog.blurbFor(i)]),
    outdoorWindowMessage('Swing set or playset (manual says 4 to 8 hours)', ['8:00 AM – 10:00 AM']),
    outdoorWindowMessage('Swing set, playset or playhouse (manual says up to 3 hours)', ['8:00 AM – 10:00 AM', '10:00 AM – 12:00 PM']),
    outdoorWindowMessage('Trampoline assembly (15 ft+)', []),
  ].filter(Boolean);
  assert.ok(texts.length >= 10, 'the playset copy is read');
  for (const text of texts) {
    for (const hit of findCustomerLanguageViolations(text)) failures.push(`playset copy "${text}" says "${hit.term}" — say ${hit.say}`);
    for (const hit of findJustifyingCopy(text)) failures.push(`playset copy "${text}" explains itself ("${hit.phrase || hit}")`);
    for (const hit of CUSTOMER_SUPPLY_TERMS.filter(r => r.pattern.test(text))) failures.push(`playset copy "${text}" talks about supply ("${hit.say}")`);
  }
}

// ── Change orders: the email, the approval page and every answer ─────────────
// The approval email is built outside its send call and the approval page has
// no doctype of its own, so neither was reached above; the page's answers are
// positional reply() arguments, not `message:` properties. "authorized on your
// card" sat in the approval answer unseen. Before the visit (P1
// CHANGE-ORDER-PREVISIT-COPY) nobody has been to the home, so the words must
// not say a pro found work while working, or that the booking total is
// unchanged when this adds to it.
{
  const { buildApprovalEmail, changeOrderCustomerCopy } = await import('../api/booking/_change-order-request.js');
  const { approvalPageHtml, changeOrderAttemptVerdict } = await import('../api/booking/change-order-approve.js');
  const { changeOrderBeforeVisit } = await import('../api/booking/_change-orders.js');
  const priced = { subtotalCents: 30000, taxCents: 2475, totalCents: 32475 };
  const changeOrder = { description: 'Larger playset size', subtotal_cents: 30000, tax_cents: 2475, total_cents: 32475 };
  const expiresAt = new Date('2027-01-10T12:00:00Z');
  const said = [];
  for (const [status, beforeVisit] of [['confirmed', true], ['en_route', true], ['arrived', false], ['in_progress', false]]) {
    assert.equal(changeOrderBeforeVisit(status), beforeVisit, `${status} is ${beforeVisit ? 'before' : 'after'} the visit`);
    const booking = { ref: 'AAE-CO', service: 'Outdoor & Playsets', status, customer_name: 'Pat Lee', assembler_name: 'Sam Pro' };
    const copy = changeOrderCustomerCopy({ beforeVisit });
    const email = visibleCustomerText(buildApprovalEmail({ booking, description: changeOrder.description, priced, approvalUrl: 'https://www.assembleatease.com/x', expiresAt }));
    const page = visibleCustomerText(approvalPageHtml({ booking, changeOrder, token: 't', beforeVisit }));
    const answers = [copy.approvedMessage('$324.75'), copy.alreadyApprovedMessage(' on January 3'), copy.alreadyApprovedMessage(), copy.alreadyDeclinedMessage, copy.withdrawnMessage];
    const words = [copy.subject(booking.ref), email, page, copy.declinedMessage, ...answers];
    if (beforeVisit) for (const text of answers) assert.doesNotMatch(text, /additional work/i, `before the visit (${status}) every answer names a change to the booking: "${text}"`);
    said.push(...words);
    if (beforeVisit) {
      for (const text of words) {
        assert.doesNotMatch(text, /found work|while working|original (?:booking )?total is unchanged|do not do this work|Additional work on your/i, `before the visit (${status}) the change order says only what is true: "${text.slice(0, 120)}"`);
      }
      assert.match(copy.subject('AAE-CO'), /a change to your booking/);
    } else {
      assert.match(email, /while working on your job your pro, Sam Pro, found work/, 'after the visit begins the on-site words stay');
    }
  }
  const approve = (await readFile(join(ROOT, 'api/booking/change-order-approve.js'), 'utf8')).replace(/\r\n/g, '\n');
  const replies = [...approve.matchAll(/\breply\(\s*\d{3}\s*,\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1\s*,\s*(?:(['"`])((?:(?!\3)[^\\]|\\.)*)\3)?/gs)];
  assert.ok(replies.length >= 10, `the approval answers are read (${replies.length})`);
  for (const m of replies) said.push(m[2], m[4] || '');
  for (const [, text] of approve.matchAll(/const CUSTOMER_[A-Z_]+_MESSAGE = '([^']+)'/g)) said.push(text);
  for (const intent of [null, { status: 'requires_action' }, { status: 'requires_payment_method', last_payment_error: { code: 'card_declined', type: 'card_error' } }, { status: 'requires_confirmation' }]) {
    const verdict = changeOrderAttemptVerdict({ intent, error: intent ? null : { type: 'StripeConnectionError', message: 'no response' } });
    said.push(verdict.customerTitle, verdict.customerMessage);
    assert.doesNotMatch(verdict.customerMessage, /contact us/i, 'a failed approval never sends the customer to us (Rule 16)');
  }
  for (const type of ['StripeAPIError', 'StripeRateLimitError', 'StripeInvalidRequestError', 'StripeIdempotencyError', undefined]) {
    const verdict = changeOrderAttemptVerdict({ intent: null, error: { type, message: 'x' } });
    said.push(verdict.customerTitle, verdict.customerMessage);
    assert.doesNotMatch(verdict.customerMessage, /contact us|bank/i, `a failure of ours (${type}) never blames the bank or sends the customer to us`);
  }
  for (const text of said.filter(Boolean)) {
    for (const hit of findCustomerLanguageViolations(text)) failures.push(`change-order copy "${text.slice(0, 80)}" says "${hit.term}" — say ${hit.say}`);
    for (const hit of findJustifyingCopy(text)) failures.push(`change-order copy explains itself with "${hit.phrase}": "${hit.sentence}"`);
  }
}

// ── Seasonal campaigns (docs/decisions/2026-12-25-seasonal-campaigns.md, G7) ─
// Every name, line, button and date cue the app and the website show for a
// campaign. The registry's own copy rules run in scripts/test-campaign-registry.mjs.
{
  const { CAMPAIGNS } = await import('../api/_campaign-registry.js');
  const { campaignCopy } = await import('../api/_campaigns.js');
  assert.ok(CAMPAIGNS.length >= 11, 'the campaign registry is read');
  for (const campaign of CAMPAIGNS) {
    const texts = [];
    for (const lang of ['en', 'es']) texts.push(...Object.values(campaignCopy(campaign, lang)));
    texts.push(campaign.cue?.text, campaign.cue?.es, campaign.photo?.alt);
    for (const text of texts.filter(Boolean)) {
      for (const hit of findCustomerLanguageViolations(text)) failures.push(`campaign ${campaign.slug} "${text}" says "${hit.term}" — say ${hit.say}`);
      for (const hit of findJustifyingCopy(text)) failures.push(`campaign ${campaign.slug} explains itself with "${hit.phrase}": "${hit.sentence}"`);
    }
  }
}

assert.deepEqual(failures, [], `internal vocabulary reached a customer:\n  ${failures.join('\n  ')}`);

console.log(`PASS customer language: ${CUSTOMER_FORBIDDEN_TERMS.length} banned terms on customer surfaces, ${JUSTIFYING_PHRASES.length} self-justifying phrases on customer and Easer surfaces`);

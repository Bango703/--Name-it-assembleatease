// Case updates are the email a customer or Easer gets when the owner answers a
// case. Until 2026-12-19 the owner's text was escaped into one <p>, so an
// itemized quote arrived as a single run-on paragraph, with no greeting, no
// sign-off and the case number labelled "Booking Reference". Every email sent
// on behalf of AssembleAtEase must read as professional; this holds that shut.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildCaseUpdateEmail, caseMessageHtml } from '../api/owner/case-action.js';
import { buildStatusEmail, htmlToText } from '../api/_email.js';

const operationCase = { id: 'c1', case_ref: 'AAE-CS-TEST-0001', booking_id: null };
const bookUrl = 'https://www.assembleatease.com/book?add=Outdoor+%26+Playsets%7CSandbox+%2F+outdoor+playhouse%7C1';
const message = [
  'Thank you for contacting AssembleAtEase.',
  '',
  'Outdoor playhouse assembly: $199.00',
  'Service-call fee: $5.00',
  '',
  `You can book here: ${bookUrl}.`,
].join('\n');

const email = buildCaseUpdateEmail(operationCase, { type: 'customer', name: 'mark smith', email: 'm@example.com' }, message);
const text = htmlToText(email.html);

// Paragraphs and line breaks survive.
const body = caseMessageHtml(message);
assert.equal((body.match(/<p /g) || []).length, 3, 'a blank line starts a new paragraph');
assert.match(body, /Outdoor playhouse assembly: \$199\.00<br\/>Service-call fee: \$5\.00/, 'a single line break stays a line break');
assert.match(text, /Outdoor playhouse assembly: \$199\.00\nService-call fee: \$5\.00/, 'the plain-text copy keeps the itemized lines');

// Greeting and sign-off.
assert.match(email.html, />Hello Mark,</, 'greets the recipient by first name, capitalized');
assert.match(email.html, /Best regards,<br\/>The AssembleAtEase Team/, 'signs off as the business');
assert.doesNotMatch(email.html, /Travis/, 'never signs as the founder');
const generic = buildCaseUpdateEmail(operationCase, { type: 'customer', name: 'Customer' }, 'We have checked your request.');
assert.match(generic.html, />Hello,</, 'no "Hello Customer," when the name is unknown');

// Links: short label, full href, trailing period not swallowed, button for booking links.
assert.match(body, new RegExp(`<a href="${bookUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&amp;')}"[^>]*>assembleatease\\.com/book</a>\\.`),
  'a long booking address shows as assembleatease.com/book, keeps its full target, and leaves the sentence period outside');
assert.match(email.html, />Book now</, 'a booking link becomes the email button');
assert.doesNotMatch(email.html, />Contact Us</, 'one button, not two');
const plain = buildCaseUpdateEmail(operationCase, { type: 'customer', name: 'Josh' }, 'We received your photos.');
assert.match(plain.html, />Contact Us</, 'without a booking link the button stays Contact Us');

// Escaping: the owner's text can never inject markup.
const hostile = caseMessageHtml('<script>alert(1)</script> see https://evil.example/"onmouseover="x');
assert.doesNotMatch(hostile, /<script>/, 'message text is escaped');
assert.doesNotMatch(hostile, /href="[^"]*"onmouseover/, 'a quote cannot break out of the link');
assert.doesNotMatch(caseMessageHtml('javascript:alert(1)'), /<a /, 'only http and https addresses become links');

// The letter ends with the sign-off: the button comes before it.
assert.ok(email.html.indexOf('>Book now<') < email.html.indexOf('Best regards'), 'the button sits above the sign-off');
assert.ok(email.html.indexOf('Best regards') < email.html.indexOf('Professional Assembly'), 'the sign-off stays above the footer');
assert.doesNotMatch(other0(), /<div style="margin-top:24px">/, 'emails without a closing get no empty block');

// Reference label and headline.
assert.match(email.html, />Reference</, 'the case number is labelled Reference');
assert.doesNotMatch(email.html, /Booking Reference/, 'a case number is not a booking reference');
assert.match(email.html, /An update on your request/);
assert.equal(email.subject, 'Update on your AssembleAtEase request - AAE-CS-TEST-0001');

// The preview line is the message, not the greeting.
assert.match(email.html, /<div style="display:none[^>]*>Thank you for contacting AssembleAtEase\./, 'inbox preview shows the first line of the update');

function other0() {
  return buildStatusEmail({ customerName: 'A', ref: 'AAE-X', status: 'Confirmed', statusColor: '#000', statusBg: '#fff', headline: 'h', bodyHtml: '<p>x</p>' });
}

// Every other caller keeps "Booking Reference".
const other = buildStatusEmail({ customerName: 'A', ref: 'AAE-X', status: 'Confirmed', statusColor: '#000', statusBg: '#fff', headline: 'h', bodyHtml: '<p>x</p>' });
assert.match(other, />Booking Reference</, 'booking emails keep their label');

// The send path uses the builder, so the tested email is the sent email.
const source = readFileSync(new URL('../api/owner/case-action.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
assert.match(source, /async function sendCaseUpdate[\s\S]*?buildCaseUpdateEmail\(operationCase, recipient, publicMessage\)[\s\S]*?html: email\.html/,
  'sendCaseUpdate sends what buildCaseUpdateEmail builds');

console.log('test-case-update-email: ok');

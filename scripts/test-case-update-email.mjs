// Case updates are the email a customer or Easer gets when the owner answers a
// case. Until 2026-12-19 the owner's text was escaped into one <p>, so an
// itemized quote arrived as a single run-on paragraph, with no greeting, no
// sign-off and the case number labelled "Booking Reference". Every email sent
// on behalf of AssembleAtEase must read as professional; this holds that shut.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildCaseUpdateEmail, caseMessageBody, caseMessageHtml } from '../api/owner/case-action.js';
import { buildStatusEmail, htmlToText, renderEmail, EMAIL_SIGN_OFF_TEXT } from '../api/_email.js';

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
// What the reader gets: the email after sendEmail's frame and sign-off.
const sent = renderEmail({ html: email.html, recipientType: 'customer', notificationType: 'case_update_customer' });
const signOffs = html => (html.match(/Best regards,<br\/>The AssembleAtEase Team/g) || []).length;

// Paragraphs and line breaks survive.
const body = caseMessageHtml(message);
assert.equal((body.match(/<p /g) || []).length, 3, 'a blank line starts a new paragraph');
assert.match(body, /Outdoor playhouse assembly: \$199\.00<br\/>Service-call fee: \$5\.00/, 'a single line break stays a line break');
assert.match(text, /Outdoor playhouse assembly: \$199\.00\nService-call fee: \$5\.00/, 'the plain-text copy keeps the itemized lines');

// Greeting and sign-off.
assert.match(email.html, />Hello Mark,</, 'greets the recipient by first name, capitalized');
assert.equal(signOffs(email.html), 0, 'the template writes no sign-off of its own; sendEmail adds the shared one');
assert.equal(signOffs(sent.html), 1, 'signs off as the business, once');
assert.ok(sent.text.includes(EMAIL_SIGN_OFF_TEXT), 'the plain-text copy signs off too');
const toEaser = buildCaseUpdateEmail(operationCase, { type: 'easer', name: 'Luis' }, 'Your payout was sent.');
assert.equal(signOffs(renderEmail({ html: toEaser.html, recipientType: 'easer', notificationType: 'case_update_easer' }).html), 1, 'an Easer case update signs off once');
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
assert.ok(sent.html.indexOf('>Book now<') < sent.html.indexOf('Best regards'), 'the button sits above the sign-off');
assert.ok(sent.html.indexOf('If you have any questions') < sent.html.indexOf('Best regards'), 'the closing line sits above the sign-off');
assert.ok(sent.html.indexOf('Best regards') < sent.html.indexOf('Professional Assembly'), 'the sign-off stays above the footer');
assert.doesNotMatch(other0(), /<div style="margin-top:24px">/, 'emails without a closing get no empty block');

// Reference label and headline.
assert.match(email.html, />Reference</, 'the case number is labelled Reference');
assert.doesNotMatch(email.html, /Booking Reference/, 'a case number is not a booking reference');
// Many cases were never asked for (a damage report, an account warning to an
// Easer), so nothing may say "your request".
assert.match(email.html, /An update from AssembleAtEase/);
assert.equal(email.subject, 'An update from AssembleAtEase - AAE-CS-TEST-0001');
assert.doesNotMatch(email.html + email.subject, /your request/i, 'no claim that the reader asked for anything');
assert.doesNotMatch(email.html, /related to your booking/, 'the footer does not claim a booking that may not exist');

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

// Review 2026-12-19 (PR #551): each of these produced a wrong email.
// Quotes around a link are not part of it; a balanced parenthesis is.
for (const [input, href] of [
  ['Book here: \u201chttps://www.assembleatease.com/book\u201d', 'https://www.assembleatease.com/book'],
  ["Book here: 'https://www.assembleatease.com/book'", 'https://www.assembleatease.com/book'],
  ['See https://www.assembleatease.com/book\u2026', 'https://www.assembleatease.com/book'],
  ['See https://en.wikipedia.org/wiki/Foo_(bar).', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['(see https://www.assembleatease.com/book)', 'https://www.assembleatease.com/book'],
]) {
  const html = caseMessageHtml(input);
  assert.ok(html.includes(`href="${href.replace(/&/g, '&amp;')}"`), `link target for: ${input} -> ${html}`);
}
const quoted = buildCaseUpdateEmail(operationCase, { name: 'Josh' }, 'Book here: \u201chttps://www.assembleatease.com/book?add=X%7CY%7C1\u201d');
assert.match(quoted.html, /href="https:\/\/www\.assembleatease\.com\/book\?add=X%7CY%7C1"[^>]*>Book now</, 'a quoted booking link still makes the button');

// Two booking links are two options; the button must not pick one.
const twoOptions = buildCaseUpdateEmail(operationCase, { name: 'Josh' },
  'Option A: https://www.assembleatease.com/book?add=A%7Ca%7C1\nOption B: https://www.assembleatease.com/book?add=B%7Cb%7C1');
assert.doesNotMatch(twoOptions.html, />Book now</, 'two booking links: no Book now button');
assert.match(twoOptions.html, />Contact Us</);
const sameTwice = buildCaseUpdateEmail(operationCase, { name: 'Josh' },
  'Book: https://www.assembleatease.com/book?add=A%7Ca%7C1\n\nAgain: https://www.assembleatease.com/book?add=A%7Ca%7C1');
assert.match(sameTwice.html, />Book now</, 'the same link twice is still one option');
assert.doesNotMatch(buildCaseUpdateEmail(operationCase, { name: 'J' }, 'https://assembleatease.com:8443/book').html, />Book now</,
  'only the real site gets the button');

// An apostrophe in an address survives the plain-text copy.
const apostrophe = buildCaseUpdateEmail(operationCase, { name: 'Josh' }, "Manual: https://example.com/owner's-manual.pdf");
assert.match(htmlToText(apostrophe.html), /\(https:\/\/example\.com\/owner's-manual\.pdf\)/, 'the text copy keeps the whole address');

// Names typed in capitals are greeted the way every other email greets them.
for (const [raw, want] of [['JOSH BHATIA', 'Josh'], ['\u00c1NGEL RUIZ', '\u00c1ngel'], ["o'neil smith", "O'Neil"], ['McDonald', 'McDonald'], ['m@example.com', '']]) {
  const html = buildCaseUpdateEmail(operationCase, { name: raw }, 'Thanks for your patience.').html;
  assert.ok(html.includes(want ? `>Hello ${want.replace(/'/g, "'")},<` : '>Hello,<'), `greeting for ${raw}`);
}

// The preview line is the owner's text, never "label (address)".
const linkFirst = buildCaseUpdateEmail(operationCase, { name: 'Josh' }, `Book here: ${bookUrl}`);
assert.doesNotMatch(linkFirst.html, /display:none[^>]*>[^<]*assembleatease\.com\/book \(/, 'no doubled address in the inbox preview');

// A greeting or sign-off the owner typed is not shown twice.
const typed = buildCaseUpdateEmail(operationCase, { name: 'Mark' }, 'Hi Mark,\n\nYour quote is $199.\n\nThanks,\nAssembleAtEase');
assert.equal((typed.html.match(/Hi Mark,|Hello Mark,/g) || []).length, 1, 'one greeting');
assert.doesNotMatch(typed.html, /Thanks,<br\/>AssembleAtEase/, 'the typed sign-off is dropped');
assert.equal(signOffs(renderEmail({ html: typed.html, recipientType: 'customer' }).html), 1, 'the shared sign-off replaces it, once');
assert.match(typed.html, /Your quote is \$199\./);
assert.match(caseMessageBody('Thank you for your patience.\nWe will call tomorrow.'), /Thank you for your patience\./, 'a sentence starting with Thank you is kept');
assert.equal(caseMessageBody('Hello'), 'Hello', 'a one-line message is never emptied');
assert.match(caseMessageBody('Hi, your Easer is on the way.\nThey arrive at 2 PM.'), /^Hi, your Easer is on the way\./, 'a sentence that starts with Hi is kept');
assert.match(caseMessageBody('Hello there, we checked your booking and it is set.\nSee you Friday.'), /^Hello there, we checked/, 'a long opening sentence is kept');
assert.equal(caseMessageBody('Hello Josh Bhatia,\nYour order is ready.'), 'Your order is ready.', 'a full-name greeting line is dropped');

// The plain-text copy reads cleanly: no repeated preview line, cells apart.
const textCopy = htmlToText(email.html);
assert.doesNotMatch(textCopy, /ReferenceStatus|0001Update/, 'table cells do not run together');
assert.equal(textCopy.split('Thank you for contacting AssembleAtEase.').length - 1, 1, 'the first sentence appears once');

console.log('test-case-update-email: ok');

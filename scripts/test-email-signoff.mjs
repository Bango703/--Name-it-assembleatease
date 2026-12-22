// Every email sent on behalf of AssembleAtEase ends with the team sign-off,
// once, and it is written in one place.
//
// Owner, 2026-12-19: every email must sound professional: greeting, full
// sentences, itemized money, one next step, team sign-off. Before this guard
// the sign-off lived in seven templates, each with its own words ("Thanks,",
// "Best regards,", a bare "The AssembleAtEase Team", a bare "AssembleAtEase"),
// and most customer and Easer emails ended on their last sentence. Now
// api/_email.js holds the one sign-off and sendEmail adds it to every customer
// and Easer email, after the body and any button, before the footer. Owner
// alerts never carry it.
//
// (a) renders fragments and full documents for each reader and checks count,
//     placement and the text copy;
// (b) scans api/ so no template writes a sign-off of its own;
// (c) renders real templates the way sendEmail does.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.UNSUBSCRIBE_SECRET = process.env.UNSUBSCRIBE_SECRET || 'test-secret-for-email-signoff';

const {
  renderEmail, ensureEmailShell, applySignOff, buildStatusEmail, htmlToText,
  EMAIL_SIGN_OFF_HTML, EMAIL_SIGN_OFF_TEXT, EMAIL_SIGN_OFF_SLOT,
} = await import('../api/_email.js');
const { broadcastFooter } = await import('../api/_broadcast.js');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = rel => readFile(join(ROOT, rel), 'utf8').then(s => s.replace(/\r\n/g, '\n'));

const SIGN_OFF_HTML = /Best regards,<br\/>The AssembleAtEase Team/g;
const count = (s, re) => (String(s).match(re) || []).length;
const HOUSE_FOOTER = 'Professional Assembly &amp; Handyman Services';
const OWN_FOOTER = /<table\b[^>]*border-top:none;border-radius:0 0 8px 8px/;

/** Exactly one sign-off, after `lastBodyText`, before every kind of footer,
 * and the same words in the text copy. */
function assertSignedOnce({ html, text }, lastBodyText, label) {
  assert.equal(count(html, SIGN_OFF_HTML), 1, `${label}: exactly one sign-off in the html`);
  assert.equal(count(text, /The AssembleAtEase Team/g), 1, `${label}: exactly one sign-off in the text copy`);
  assert.ok(text.includes(EMAIL_SIGN_OFF_TEXT), `${label}: the text copy carries the same words`);
  const at = html.search(SIGN_OFF_HTML);
  if (lastBodyText) {
    assert.ok(html.indexOf(lastBodyText) !== -1 && html.indexOf(lastBodyText) < at, `${label}: the sign-off follows the body ("${lastBodyText}")`);
    assert.ok(text.indexOf(htmlToText(lastBodyText)) < text.indexOf(EMAIL_SIGN_OFF_TEXT), `${label}: the text copy signs off after the body`);
  }
  for (const footer of [html.indexOf(HOUSE_FOOTER), html.search(OWN_FOOTER), html.indexOf('/api/unsubscribe'), html.lastIndexOf('</body>')]) {
    if (footer !== -1) assert.ok(at < footer, `${label}: the sign-off comes before the footer`);
  }
  assert.ok(!html.includes(EMAIL_SIGN_OFF_SLOT), `${label}: no slot left behind`);
}

function assertUnsigned({ html, text }, label) {
  assert.equal(count(html, /The AssembleAtEase Team/g), 0, `${label}: no sign-off in the html`);
  assert.equal(count(text, /The AssembleAtEase Team/g), 0, `${label}: no sign-off in the text copy`);
  assert.ok(!html.includes(EMAIL_SIGN_OFF_SLOT), `${label}: no slot left behind`);
}

// ── The sign-off itself ─────────────────────────────────────────────────────
assert.equal(EMAIL_SIGN_OFF_TEXT, 'Best regards,\nThe AssembleAtEase Team');
assert.equal(htmlToText(EMAIL_SIGN_OFF_HTML), EMAIL_SIGN_OFF_TEXT, 'the html and the text say the same thing');
assert.match(EMAIL_SIGN_OFF_HTML, /font-size:15px;line-height:1\.7;color:#3f3f46/, 'styled like the frame body text');
assert.doesNotMatch(EMAIL_SIGN_OFF_HTML + EMAIL_SIGN_OFF_TEXT, /Travis|—/, 'business voice, no em dash');
console.log('PASS one sign-off: "Best regards, The AssembleAtEase Team", styled like the body text');

// ── (a) Fragments ───────────────────────────────────────────────────────────
const fragment = '<p>Hi Ann,</p><p>Your job AAE-TEST is confirmed.</p><p><a href="https://www.assembleatease.com/track">Track your booking</a></p>';
for (const recipientType of ['customer', 'easer']) {
  const sent = renderEmail({ html: fragment, recipientType });
  assertSignedOnce(sent, 'Track your booking</a>', `${recipientType} fragment`);
  assert.ok(sent.text.endsWith(EMAIL_SIGN_OFF_TEXT), `${recipientType} fragment: the text copy ends with the sign-off`);
  assert.equal(count(ensureEmailShell(fragment, recipientType), SIGN_OFF_HTML), 1, `${recipientType}: the shell alone signs off too (reminders frame their own body)`);
}
assertUnsigned(renderEmail({ html: fragment, recipientType: 'owner' }), 'owner fragment');
assertUnsigned(renderEmail({ html: fragment, recipientType: 'unknown' }), 'unlabelled fragment');

// A fragment that is one padded wrapper keeps the sign-off inside it, lined up with the text.
const wrapped = '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem"><p>Pay went up.</p><div><a href="#">Review</a></div></div>';
const wrappedSent = renderEmail({ html: wrapped, recipientType: 'easer' });
assertSignedOnce(wrappedSent, 'Review</a></div>', 'wrapper fragment');
assert.equal(applySignOff(wrapped, 'easer'), `${wrapped.slice(0, -'</div>'.length)}${EMAIL_SIGN_OFF_HTML}\n</div>`,
  'the sign-off sits inside the wrapper, after its last block');
// Two sibling blocks are not one wrapper: the sign-off goes after both.
assert.ok(applySignOff('<div>a</div><div>b</div>', 'customer').endsWith(EMAIL_SIGN_OFF_HTML), 'siblings: the sign-off follows them');

// A marketing fragment: the sign-off ends the letter, the CAN-SPAM block follows.
const marketing = renderEmail({ html: fragment, recipientType: 'customer', recipientEmail: 'c@example.com', notificationType: 'rebook_card_saved' });
assertSignedOnce(marketing, 'Track your booking</a>', 'marketing fragment');
assert.ok(marketing.text.indexOf(EMAIL_SIGN_OFF_TEXT) < marketing.text.indexOf('Unsubscribe'), 'marketing: the text copy signs off above the unsubscribe line');

// The opt-out is explicit and leaves no trace.
assertUnsigned(renderEmail({ html: fragment, recipientType: 'customer', signOff: false }), 'signOff: false');
assertUnsigned(renderEmail({ html: `${fragment}${EMAIL_SIGN_OFF_SLOT}`, recipientType: 'easer', signOff: false }), 'signOff: false with a slot');

// A closing the owner typed into a job message or a broadcast counts as the
// sign-off, in any case, so the reader never gets two closings.
const ownerTyped = closing => `<div style="padding:24px"><p style="margin:0">Your pro is 10 minutes late.<br><br>${closing}</p><p style="font-size:12px">Reply to this email to respond.</p></div>`;
for (const closing of ['Thanks,<br>The AssembleAtEase team', 'Thanks,<br>AssembleAtEase', 'Best regards,<br>The AssembleAtEase Team', 'Kind regards,</p><p>AssembleAtEase']) {
  const typed = renderEmail({ html: ownerTyped(closing), recipientType: 'customer', notificationType: 'owner_message' });
  assert.equal(count(typed.html, SIGN_OFF_HTML), 0, `owner typed "${closing}": no second sign-off added`);
  assert.equal(count(typed.text, /AssembleAtEase (?:team|Team)\b|\nAssembleAtEase\n/g) <= 1, true, `owner typed "${closing}": one closing in the text copy`);
}
// The brand alone, or "Team" in a sentence, is not a closing.
assertSignedOnce(renderEmail({ html: '<p>AssembleAtEase is on the way.</p>', recipientType: 'customer' }), 'on the way.', 'brand mid-sentence');
assertSignedOnce(renderEmail({ html: '<p>Thanks, our team will call you.</p>', recipientType: 'easer' }), 'call you.', 'closing word without the brand');
console.log('PASS fragments: customer and Easer sign off once after the body, owner and opt-outs never');

// ── (a) Full documents ──────────────────────────────────────────────────────
// buildStatusEmail: after the button and any closing line, before the footer.
const status = buildStatusEmail({
  customerName: 'Ann', ref: 'AAE-TEST', status: 'Confirmed', statusColor: '#166534', statusBg: '#dcfce7',
  headline: 'Your booking is confirmed', bodyHtml: '<p>See you Friday.</p>',
  closingHtml: '<p>If you have any questions, reply to this email.</p>',
});
assert.equal(count(status, SIGN_OFF_HTML), 0, 'buildStatusEmail writes no sign-off itself, only the slot');
assert.equal(count(status, new RegExp(EMAIL_SIGN_OFF_SLOT, 'g')), 1, 'buildStatusEmail marks where the letter ends');
for (const recipientType of ['customer', 'easer']) {
  const sent = renderEmail({ html: status, recipientType });
  assertSignedOnce(sent, 'reply to this email.</p>', `${recipientType} status email`);
  assert.ok(sent.html.indexOf('>Contact Us<') < sent.html.search(SIGN_OFF_HTML), `${recipientType} status email: after the button`);
}
assertUnsigned(renderEmail({ html: status, recipientType: 'owner' }), 'owner status email');

// A bespoke document with no contact details: the house footer is inserted, after the sign-off.
const bare = '<!DOCTYPE html><html><head></head><body><div style="max-width:480px"><p>Your code is 123456.</p></div></body></html>';
const bareSent = renderEmail({ html: bare, recipientType: 'customer' });
assertSignedOnce(bareSent, 'Your code is 123456.</p>', 'bespoke document');
assert.ok(bareSent.html.search(SIGN_OFF_HTML) < bareSent.html.indexOf(HOUSE_FOOTER), 'bespoke document: above the inserted house footer');
assert.equal(renderEmail({ html: bare, recipientType: 'owner' }).html, bare, 'owner documents pass through byte for byte');

// A document that already carries contact details (no house footer added) still signs off.
const withContact = '<!DOCTYPE html><html><body><div style="max-width:600px"><table><tr><td><p>Call (979) 232-5139.</p></td></tr></table></div></body></html>';
const contactSent = renderEmail({ html: withContact, recipientType: 'easer' });
assertSignedOnce(contactSent, 'Call (979) 232-5139.</p>', 'document with contact details');
assert.ok(contactSent.html.search(SIGN_OFF_HTML) < contactSent.html.indexOf('</td>'), 'one-card document: inside the card');
assert.doesNotMatch(contactSent.html, new RegExp(HOUSE_FOOTER), 'and no second footer');

// A house-style document with its own footer table: at the end of the content card.
const houseStyle = `<!DOCTYPE html><html><body><div style="max-width:600px">
  <table width="100%"><tr><td>Logo</td></tr></table>
  <table width="100%"><tr><td style="padding:32px 24px"><p>Your payment is on the way.</p><p>Questions? <a href="mailto:service@assembleatease.com">service@assembleatease.com</a></p>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td>AssembleAtEase &bull; Texas Professional Network</td></tr></table>
</div></body></html>`;
const houseSent = renderEmail({ html: houseStyle, recipientType: 'easer' });
assertSignedOnce(houseSent, 'service@assembleatease.com</a></p>', 'house-style document');
assert.ok(houseSent.html.search(SIGN_OFF_HTML) < houseSent.html.indexOf('Texas Professional Network'), 'house-style document: above its own footer');

// A slot wins over every guess.
const slotted = withContact.replace('</p>', `</p>${EMAIL_SIGN_OFF_SLOT}`);
assert.ok(renderEmail({ html: slotted, recipientType: 'customer' }).html.includes(`232-5139.</p>${EMAIL_SIGN_OFF_HTML}`), 'the sign-off goes exactly where the slot is');
console.log('PASS full documents: the slot, the content card or the column end; owner pass-through untouched');

// ── (a) Exactly once, however many times the frame runs ─────────────────────
for (const html of [fragment, status, bare, withContact, houseStyle]) {
  const once = renderEmail({ html, recipientType: 'customer' }).html;
  assert.equal(count(ensureEmailShell(once, 'customer'), SIGN_OFF_HTML), 1, 'framing an already signed email adds nothing');
  assert.equal(count(renderEmail({ html: once, recipientType: 'customer' }).html, SIGN_OFF_HTML), 1, 'a retry of a signed email adds nothing');
}
// An email queued before this change, or a broadcast the owner signed himself.
for (const legacy of ['<p>Hi,</p><p>Done.</p><p>Thanks,<br>The AssembleAtEase Team</p>', '<p>Hi,</p><p>Done.<br>The AssembleAtEase Team</p>']) {
  assert.equal(count(renderEmail({ html: legacy, recipientType: 'customer' }).html, /The AssembleAtEase Team/g), 1, 'an email that already signs off is not signed twice');
}
console.log('PASS exactly once: re-framing, retries and already-signed emails never get a second sign-off');

// ── (b) No template writes its own sign-off ─────────────────────────────────
// A file may appear here only with a reason, and only while it still needs to.
const ALLOWED = {
  'api/_email.js': 'Defines the one sign-off and the check that finds an existing one.',
};
// Partner outreach goes out by SMTP from the outreach mailbox, never through
// sendEmail, and is signed "AssembleAtEase Partnerships" by outreachSignature()
// in api/_outreach-facts.js; none of the patterns below match it, so it needs no entry.
const OWN_SIGN_OFF = [
  { what: 'a team sign-off', re: /The AssembleAtEase Team/g },
  { what: 'a closing word before a line break', re: /\b(?:Best regards|Kind regards|Warm regards|Regards|Sincerely|Thanks|Thank you|Many thanks|Cheers),\s*<br\s*\/?>/gi },
  { what: 'a bare brand name ending the letter', re: /<p\b[^>]*>\s*AssembleAtEase\s*<\/p>\s*(?:<\/div>\s*)*`/g },
  { what: 'the shared sign-off pasted into a template', re: /\bEMAIL_SIGN_OFF_HTML\b/g },
];

async function jsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

const found = [];
const allowedHits = new Set();
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const src = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  for (const { what, re } of OWN_SIGN_OFF) {
    for (const hit of src.matchAll(re)) {
      if (ALLOWED[rel]) { allowedHits.add(rel); continue; }
      found.push(`${rel}:${src.slice(0, hit.index).split('\n').length} writes ${what}: ${JSON.stringify(hit[0].slice(0, 60))}. Delete it; sendEmail adds the shared one (api/_email.js).`);
    }
  }
}
assert.deepEqual(found, [], `templates with their own sign-off:\n${found.join('\n')}`);
for (const [rel, why] of Object.entries(ALLOWED)) {
  assert.ok(why.length > 10, `${rel}: an allowlisted file needs a reason`);
  assert.ok(allowedHits.has(rel), `${rel} is allowlisted but no longer needs to be; remove the entry`);
}
console.log('PASS no template in api/ writes a sign-off of its own');

// The opt-out stays rare: each use is named here with its reason. None today.
// A relayed message (an Easer's words to a customer, or a customer's to an
// Easer) is signed too: the sign-off lands under our own closing note, not
// under the other person's words.
const OPT_OUTS = {};
const optOuts = {};
for (const file of await jsFiles(join(ROOT, 'api'))) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const n = count(await readFile(file, 'utf8'), /\bsignOff:\s*false\b/g);
  if (n) optOuts[rel] = n;
}
assert.deepEqual(optOuts, OPT_OUTS, 'a new signOff: false must be named here with its reason');
console.log('PASS no email opts out of the sign-off');

// ── (c) Real templates, rendered the way sendEmail renders them ─────────────
const { buildCaseUpdateEmail } = await import('../api/owner/case-action.js');
for (const type of ['customer', 'easer']) {
  const email = buildCaseUpdateEmail({ id: 'c1', case_ref: 'AAE-CS-TEST-0001', booking_id: null }, { type, name: 'Mark Smith' }, 'Your quote is $199.\n\nBook here: https://www.assembleatease.com/book');
  assert.equal(count(email.html, /The AssembleAtEase Team/g), 0, 'the case update writes no sign-off of its own');
  const sent = renderEmail({ html: email.html, recipientType: type, notificationType: `case_update_${type}` });
  assertSignedOnce(sent, 'reply to this email and we will be glad to help.</p>', `case update to ${type}`);
  assert.ok(sent.html.indexOf('>Book now<') < sent.html.search(SIGN_OFF_HTML), `case update to ${type}: after the button`);
}

const { buildPayoutPauseNotice } = await import('../api/_payout-pause-notice.js');
const { PAYOUT_PAUSE_CATEGORIES } = await import('../api/_payout-pause.js');
const notices = [
  buildPayoutPauseNotice({ paused: false, dueCents: 35237, firstName: 'Luis', service: 'Fitness Equipment', ref: 'AAE-JMVJPSQXFJ' }),
  buildPayoutPauseNotice({ paused: false, stillHeld: true, dueCents: 35237, firstName: 'Luis', service: 'Fitness Equipment', ref: 'AAE-JMVJPSQXFJ' }),
  ...PAYOUT_PAUSE_CATEGORIES.map(category => buildPayoutPauseNotice({ paused: true, category, dueCents: 35237, firstName: 'Luis', service: 'Fitness Equipment', ref: 'AAE-JMVJPSQXFJ' })),
];
for (const n of notices) {
  assert.equal(count(n.html, /The AssembleAtEase Team/g), 0, 'the payout notice writes no sign-off of its own');
  const sent = renderEmail({ html: n.html, recipientType: 'easer', notificationType: 'easer_payout_on_hold', preheader: n.preheader });
  assertSignedOnce(sent, 'We will email you as soon as', `payout notice "${n.subject}"`);
}
console.log('PASS case updates and payout notices: the shared sign-off, once, after the last line');

// Other templates, one of each shape.
const { buildReviewEmail } = await import('../api/_review-email.js');
const review = buildReviewEmail(1, { id: 'b1', ref: 'AAE-R', service: 'TV Mounting', customer_name: 'Ann Lee', completed_at: '2026-11-11T20:30:00Z' }, 'https://www.assembleatease.com/review?ref=AAE-R');
// The cron appends the unsubscribe block itself; the slot keeps the sign-off above it.
assertSignedOnce(renderEmail({ html: `${review.html}${broadcastFooter('c@example.com')}`, recipientType: 'customer', notificationType: 'review_request_1' }), 'tell us.</p>', 'review request (cron)');
assertSignedOnce(renderEmail({ html: review.html, recipientType: 'customer', recipientEmail: 'c@example.com', notificationType: 'review_request' }), 'tell us.</p>', 'review request (manual)');

const gc = await import('../api/_gift-cards.js');
const card = { kind: 'gift_card', paid_cents: 10000, bonus_cents: 0, purchaser_name: 'Jane Doe', purchaser_email: 'jane@example.com', recipient_name: 'Sam Lee', recipient_email: 'sam@example.com', message: '', code_last4: 'ABCD' };
assertSignedOnce(renderEmail({ html: gc.buildRecipientEmail(card, 'AAE-GIFT-TEST').html, recipientType: 'customer' }), 'cannot be withdrawn.</p>', 'gift card');
assertSignedOnce(renderEmail({ html: gc.buildPurchaserReceipt(card).html, recipientType: 'customer' }), 'Reply to this email.</p>', 'gift card receipt');

const { buildIdentityFollowupEmail } = await import('../api/_identity-followup.js');
const followup = buildIdentityFollowupEmail({ fullName: 'Pat Doe', stage: 'not_started', url: 'https://www.assembleatease.com/v', esc: s => String(s), expiresAt: '2026-12-24T11:17:00Z' });
assertSignedOnce(renderEmail({ html: followup.html, recipientType: 'easer' }), 'This link works until Thursday, Dec 24 at 5:17 AM Central.</p>', 'identity follow-up');

const { priceApprovedNotice } = await import('../api/booking/_quote-offer-invites.js');
const priceApproved = priceApprovedNotice({ ref: 'AAE-Q', service: 'Custom job', date: null }, { earnings_cents: 15000 }, 'Luis Munoz');
const priceSent = renderEmail({ html: priceApproved.html, recipientType: 'easer' });
assertSignedOnce(priceSent, 'Ref AAE-Q</p>', 'price approved');
assert.match(applySignOff(priceApproved.html, 'easer'), /The AssembleAtEase Team<\/p>\s*<\/div>\s*$/, 'price approved: inside its wrapper');

const { buildRebookPaymentEmail } = await import('../api/booking/_rebook-payment-email.js');
const rebookBooking = { ref: 'AAE-RB', service: 'TV Mounting', customer_name: 'Ann Lee', date: '2027-01-08', time: '9:00 AM', address: '1 Main St', total_price: 21650, tax_amount: 1650 };
assertSignedOnce(renderEmail({ html: buildRebookPaymentEmail({ booking: rebookBooking, paymentUrl: 'https://www.assembleatease.com/x' }), recipientType: 'customer', recipientEmail: 'c@example.com', notificationType: 'rebook_payment_method_requested' }),
  'or email service@assembleatease.com.</p>', 'rebook payment (marketing document)');

const { buildApprovalEmail: buildChangeOrderEmail } = await import('../api/booking/_change-order-request.js');
assertSignedOnce(renderEmail({ html: buildChangeOrderEmail({ booking: rebookBooking, description: 'Mount a shelf', priced: { subtotalCents: 5000, taxCents: 413, totalCents: 5413 }, approvalUrl: 'https://www.assembleatease.com/x', expiresAt: new Date('2027-01-10T12:00:00Z') }), recipientType: 'customer' }),
  'Booking AAE-RB</p>', 'change order');

const { buildRejectionEmail } = await import('../api/assembler/update.js');
assertSignedOnce(renderEmail({ html: buildRejectionEmail('Pat', '', false, true), recipientType: 'easer', notificationType: 'easer_application_rejected' }), 'reply to this email.</p>', 'Easer account email');

const { buildWaitlistEmail } = await import('../api/_waitlist-email.js');
assertSignedOnce(renderEmail({ html: buildWaitlistEmail({ name: 'Pat Doe', city: 'Houston', state: 'TX' }).html, recipientType: 'easer' }), 'Visit AssembleAtEase</a>', 'waitlist (own footer)');

const { buildReminderEmail } = await import('../api/cron/reminders.js');
const reminder = buildReminderEmail({ booking: { ref: 'AAE-RM', service: 'TV Mounting', date: '2027-01-08', time: '9:00 AM', address: '1 Main St', customer_email: 'c@example.com' }, recipientType: 'customer', firstName: 'Ann' });
assertSignedOnce(renderEmail({ html: reminder, recipientType: 'customer', notificationType: 'reminder' }), 'cancellation terms.</p>', 'reminder (framed by its builder)');

// A critical-module template (api/booking/payout.js, not edited here) still
// signs off, above its own footer.
const { buildPayoutEmail } = await import('../api/booking/payout.js');
const payout = buildPayoutEmail({ firstName: 'Luis', ref: 'AAE-P', service: 'TV Mounting', date: 'Jan 8', payoutDisplay: '$120.00', method: 'manual' });
assertSignedOnce(renderEmail({ html: payout, recipientType: 'easer', notificationType: 'easer_payout_recorded' }), 'happy to help.</p>', 'payout email (critical module)');

// The relayed messages are signed: no opt-out on either send path.
const messageSrc = await read('api/booking/message.js');
for (const type of ['easer_customer_relay', 'customer_message']) {
  assert.match(messageSrc, new RegExp(`notificationType: '${type}',`), `${type}: still sent from message.js`);
  assert.doesNotMatch(messageSrc, new RegExp(`notificationType: '${type}',[\\s\\S]{0,260}?signOff: false`), `${type}: signed like every other email`);
}

// The two dispatch emails (api/booking/_dispatch-internal.js) are div
// layouts. Without a slot the sign-off fell after the card, on the grey page
// background. Each carries the slot inside its white card: after its last
// line of content, before the card's own footer strip or the note under it.
const dispatchSrc = await read('api/booking/_dispatch-internal.js');
const fnSource = name => {
  const at = dispatchSrc.indexOf(`function ${name}(`);
  assert.ok(at !== -1, `${name} exists`);
  return dispatchSrc.slice(at, dispatchSrc.indexOf('</body></html>`', at));
};
for (const [name, lastLine, after] of [
  ['buildOfferEmail', 'tap Accept there.</p>', 'View all your assignments'],
  ['buildWorkAvailableNudge', 'go Online</a></p>', 'registered as an AssembleAtEase Easer'],
]) {
  const src = fnSource(name);
  const slot = src.indexOf('${EMAIL_SIGN_OFF_SLOT}');
  assert.equal(count(src, /\$\{EMAIL_SIGN_OFF_SLOT\}/g), 1, `${name}: one slot`);
  assert.ok(src.indexOf(lastLine) !== -1 && src.indexOf(lastLine) < slot, `${name}: the slot follows "${lastLine}"`);
  assert.match(src.slice(slot), /^\$\{EMAIL_SIGN_OFF_SLOT\}\s*<\/div>/, `${name}: the slot closes the card's content block`);
  assert.ok(slot < src.indexOf(after), `${name}: the slot sits above "${after}"`);
}
assert.match(dispatchSrc, /import \{[^}]*\bEMAIL_SIGN_OFF_SLOT\b[^}]*\} from '\.\.\/_email\.js'/, 'dispatch imports the slot');

// The owner's rebook preview is the email the customer gets, sign-off and footer included.
const rebookSrc = await read('api/owner/rebook-invite.js');
assert.match(rebookSrc, /if \(preview\) \{\s*const rendered = renderEmail\(\{ html, recipientType: meta\.recipientType, recipientEmail: email, notificationType: meta\.notificationType \}\);/, 'rebook preview renders the way sendEmail does');
assert.match(rebookSrc, /preview: true, to: email, subject, html: rendered\.html/, 'rebook preview returns the rendered html');
assert.match(rebookSrc, /sendEmail\(\{[\s\S]{0,120}?meta,\s*\}\)/, 'rebook preview and send share one meta');
// sendEmail passes the opt-out through, and the retry queue replays the same meta.
const emailSrc = await read('api/_email.js');
assert.match(emailSrc, /renderEmail\(\{ html, recipientType, recipientEmail, notificationType, preheader: meta\.preheader, signOff: meta\.signOff \}\)/, 'sendEmail renders with the caller\'s signOff');
assert.match(await read('api/cron/notification-retries.js'), /sendEmail\(\{ \.\.\.payload\.original, meta: payload\.meta \}\)/, 'a retry replays the original meta, so an opt-out survives it');
console.log('PASS real templates: one sign-off each, above the footer, in the html and the text copy');

console.log('\nEmail sign-off tests passed.');

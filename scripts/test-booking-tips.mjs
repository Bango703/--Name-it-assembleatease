#!/usr/bin/env node

/**
 * Tips reach the Easers in full, and a declined card never costs a review.
 *
 * Since 2026-12-20 (owner rulings) a tip is charged by AssembleAtEase on the
 * platform account and passed in full to the Easers on the job by Stripe
 * transfer (api/booking/_tips.js). The behaviour is locked in
 * scripts/test-tips-platform-charges.mjs; this file guards the page and the
 * route around it:
 *
 *   1. Nobody takes a cut: no application fee, we pay Stripe's fee, the
 *      Easers get every cent.
 *   2. The review is saved BEFORE the tip is charged and never depends on it.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const api = await fs.readFile(new URL('../api/booking/tip.js', import.meta.url), 'utf8');
const tips = await fs.readFile(new URL('../api/booking/_tips.js', import.meta.url), 'utf8');
const sql = await fs.readFile(new URL('../api/migrations/081_booking_tips.sql', import.meta.url), 'utf8');
const ui = await fs.readFile(new URL('../review.html', import.meta.url), 'utf8');

// ── The offer is a finished control, not raw browser HTML ──────────────────
{
  assert.ok(/\.tip-box\{[^}]*display:none/.test(ui),
    'the optional tip offer must stay hidden until the server says the Easer can receive it');
  assert.ok(/\.tip-chips\{[^}]*grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/.test(ui),
    'the tip choices must render as a stable row');
  assert.ok(/\.tip-chip\{[^}]*min-height:44px/.test(ui),
    'tip choices must remain touch-sized instead of falling back to raw browser buttons');
  assert.ok(/#tip-pay\{[^}]*display:none/.test(ui),
    'the Stripe payment element must be contained and hidden until a tip is sent');
  console.log('PASS the tip offer is styled, touch-sized, and initially hidden');
}

// ── All of it reaches the Easers ────────────────────────────────────────────
{
  const codeOnly = src => src.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.ok(!/application_fee_amount\s*:/.test(codeOnly(api)) && !/application_fee_amount\s*:/.test(codeOnly(tips)),
    'there must be NO application fee assigned: the platform takes nothing from a tip');
  assert.ok(!/stripeAccount:\s*accountId/.test(api),
    'a new tip is a platform charge: no connected-account header on the create call');
  assert.ok(/stripeAccount: null/.test(api), 'the browser and the app confirm on our own account');
  assert.ok(!/receipt_email/.test(codeOnly(tips)) && !/receipt_email/.test(codeOnly(api)),
    'Stripe sends no receipt: our own receipt names the business, not an Easer account');
  assert.ok(!/application_fee|platform_fee|platform_cut/i.test(sql),
    'the schema must offer nowhere to record a platform cut of a tip');
  assert.ok(!/100% goes to your pro/i.test(ui), 'the old claim is gone; the server sentence replaces it');
  assert.ok(/id="tip-sub"/.test(ui) && /d\.sentence/.test(ui),
    'the page shows the server\'s one sentence about where the tip goes');
  console.log('PASS the platform takes nothing, pays the fee, and the page says what the server says');
}

// ── The customer sees one number ────────────────────────────────────────────
{
  const uiCode = ui.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|<!--)/.test(l)).join('\n');
  assert.ok(!/Stripe fee/i.test(uiCode), 'the processing fee is never rendered to the customer');
  assert.ok(!/res\.error\.message/.test(ui), 'Stripe\'s own error text never reaches the customer');
  console.log('PASS the customer sees one number and plain words');
}

// ── The review is never at risk ─────────────────────────────────────────────
{
  const at = ui.indexOf('async function submitReview');
  const body = ui.slice(at);
  const reviewPost = body.indexOf("fetch('/api/review'");
  const tipCall = body.indexOf('startTip()');
  assert.ok(reviewPost > -1 && tipCall > reviewPost,
    'the review must be POSTed before the tip is ever attempted');
  assert.ok(/We have your review\. Thank you\./.test(ui),
    'while the tip is finished, the page says the review is saved');
  assert.ok(/loadTipOffer/.test(ui) && /catch \(e\) \{ \/\* the review must work/.test(ui),
    'the tip offer must fail soft: a broken quote cannot break the review page');
  console.log('PASS the review is saved first and survives any tip failure');
}

// ── Authorisation is exactly as strong as a review's ────────────────────────
{
  assert.ok(/verifyReviewToken\(token/.test(api), 'the same signed token must guard a tip');
  assert.ok(/customer_email\.toLowerCase\(\) !== normalizedEmail/.test(api), 'the email must match the booking');
  assert.ok(/booking\.status !== 'completed'/.test(api), 'only completed jobs may be tipped');
  assert.ok(/!booking\.assembler_id \|\| !booking\.assembler_accepted_at/.test(api),
    'no ACCEPTED Easer means nobody earned a thank-you — assignment is not commitment');
  console.log('PASS a tip is authorised exactly as strongly as the review it sits beside');
}

// ── Money safety ────────────────────────────────────────────────────────────
{
  assert.ok(/MIN_TIP_CENTS = 100/.test(tips) && /MAX_TIP_CENTS = 50000/.test(tips), 'a fat-finger ceiling must exist');
  assert.ok(/amount < MIN_TIP_CENTS \|\| amount > MAX_TIP_CENTS/.test(api),
    'the bounds must be enforced server-side, never trusted from the browser');
  assert.ok(/idempotencyKey: `tip-pi-\$\{tipId\}-\$\{attemptNonce\}`/.test(tips),
    'every attempt has its own idempotency key: a booking+amount key replayed a cancelled intent for 24 hours');
  assert.ok(!/`tip-\$\{booking\.id\}-\$\{amount\}`/.test(api), 'the old booking+amount key is gone');
  assert.ok(/idx_booking_tips_one_per_booking/.test(sql), 'the database must also refuse a second tip on one booking');
  assert.ok(/paymentIntents\.cancel\(intent\.id\)/.test(api),
    'a failed record must cancel the intent rather than leave money collectable with no row');
  assert.ok(/Nothing was charged/.test(tips), 'every failure before payment tells the customer nothing was taken');
  console.log('PASS bounded, idempotent per attempt, and a failed record can never leave a chargeable intent');
}

// ── Declining is an answer, and it is remembered ───────────────────────────
{
  assert.ok(/action === 'decline'/.test(api), 'the customer must be able to say no explicitly');
  assert.ok(/tip_declined_at/.test(api) && /tip_declined_at/.test(sql),
    'the decline must be recorded, not just handled in the browser');
  assert.ok(/declined: Boolean\(booking\.tip_declined_at\)/.test(api),
    'the quote must report a previous decline so the offer never returns');
  assert.ok(/d\.declined\) \{ showThankYou\(null\); return; \}/.test(ui) || /d\.alreadyTipped \|\| d\.declined\)/.test(ui),
    'and the page must honour it by showing nothing');
  // "No thanks" is one static button, never inserted again on each render.
  assert.equal((ui.match(/id="tip-decline"/g) || []).length, 1, '"No thanks" is rendered exactly once');
  assert.ok(!/insertAdjacentHTML\([^)]*tip-decline/.test(ui), 'chips re-rendering must not add another "No thanks"');

  const sendPath = api.slice(api.indexOf("if (action !== 'send')"));
  assert.ok(!/tip_declined_at/.test(sendPath.slice(0, sendPath.indexOf('paymentIntents.create'))),
    'a previous decline must not block a customer who later chooses to tip');
  assert.ok(/ALTER TABLE public\.bookings[\s\S]{0,120}tip_declined_at/.test(sql),
    'the decline belongs on bookings, not in booking_tips where amount_cents is CHECK > 0');
  console.log('PASS declining is explicit, recorded, honoured, rendered once, and never blocks a change of mind');
}

// ── The library the page calls must actually be on the page ────────────────
{
  const pages = ['book.html', 'contact.html', 'index.html', 'review.html',
    'assembler/apply.html', 'assembler/verify-identity.html'];
  for (const page of pages) {
    const html = await fs.readFile(new URL('../' + page, import.meta.url), 'utf8');
    if (!/[^A-Za-z]Stripe\(/.test(html)) continue;
    const loadsLibrary = html.includes('js.stripe.com');
    const guardsForAbsence = /typeof Stripe === ['"]undefined['"]/.test(html) || /typeof Stripe !== ['"]function['"]/.test(html);
    assert.ok(loadsLibrary || guardsForAbsence,
      `${page} calls Stripe(...) but neither loads js.stripe.com nor guards for its absence`);
  }
  assert.ok(ui.includes('https://js.stripe.com/v3/'), 'review.html must load Stripe.js — the tip cannot work without it');
  assert.ok(/var stripe = Stripe\(cfg\.publishableKey\);/.test(ui), 'the page confirms on our own account, not an Easer\'s');
  console.log('PASS every page that calls Stripe either loads it or guards for its absence');
}

// ── A tip claims money only after Stripe says money moved ──────────────────
{
  assert.ok(/status: TIP_STATUS\.PENDING,/.test(api), 'a new tip row is recorded as pending');
  assert.ok(/settleTip\(/.test(api), 'confirm, the webhook and reconciliation share one promotion path');
  assert.ok(/if \(live\.status !== 'succeeded'\) return/.test(tips), 'a tip is promoted only when Stripe reports succeeded');
  assert.ok(/fromStatuses: \[TIP_STATUS\.PENDING, TIP_STATUS\.FAILED\]/.test(tips),
    'promotion is a compare-and-set, and a tip wrongly marked failed is recovered');
  assert.ok(ui.includes("tipPost('confirm')"), 'the page reports a successful charge to the server');
  console.log('PASS a tip is recorded only after Stripe confirms it');
}

// ── A pending tip is not a tip; an abandoned one is asked about first ──────
{
  assert.ok(/SETTLED_TIP_STATUSES = Object\.freeze\(\[/.test(tips), 'the statuses that represent real money are named in one place');
  const failPath = api.slice(api.indexOf("if (action === 'fail')"), api.indexOf("if (action !== 'send')"));
  assert.ok(failPath.indexOf('retrieveTipIntent(') > -1
    && failPath.indexOf('retrieveTipIntent(') < failPath.indexOf('paymentIntents.cancel('),
    'fail asks Stripe before it cancels anything: a payment that went through is recorded, never cancelled');
  assert.ok(/intent\.status === 'succeeded'/.test(failPath), 'a succeeded payment reported as failed is promoted');
  // A card error keeps the attempt open: the page never calls fail for it.
  const confirmFn = ui.slice(ui.indexOf('async function confirmTip'), ui.indexOf("document.getElementById('tip-abandon').addEventListener"));
  assert.ok(!/tipPost\('fail'\)/.test(confirmFn), 'a card or validation error never cancels the attempt');
  assert.ok(/card_error/.test(confirmFn) && /validation_error/.test(confirmFn));

  const migration = await fs.readFile(new URL('../api/migrations/083_booking_tips_pending_state.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes("ALTER COLUMN status SET DEFAULT 'pending'"),
    'the default must understate rather than overstate whether money moved');
  const recon = await fs.readFile(new URL('../api/cron/stripe-reconciliation.js', import.meta.url), 'utf8');
  assert.ok(recon.includes('tip_paid_but_unrecorded') && /reconcileTip\(/.test(recon),
    'reconciliation asks Stripe about every open tip and records one Stripe took');
  console.log('PASS a stuck tip is recorded from Stripe and never blocks a retry');
}

// ── Writing a review is optional; rating is not ────────────────────────────
// Requiring a paragraph cost the rating AND the tip from every customer who did
// not feel like writing, because the tip only runs once the review saves.
{
  const reviewApi = await fs.readFile(new URL('../api/review.js', import.meta.url), 'utf8');
  assert.ok(reviewApi.includes('if (!ref || !email || !rating) {'),
    'the written review must not be a required field');
  assert.ok(!reviewApi.includes('!rating || !body'), 'body must no longer be required');
  assert.ok(reviewApi.includes('reviewBody.length > 0 && reviewBody.length < 10'),
    'empty must be allowed, but a half-word should still be refused');
  assert.ok(reviewApi.includes('body: reviewBody,'), 'the stored body must be the normalised value');

  assert.ok(ui.includes('body.length > 0 && body.length < 10'),
    'the page must not block a rating-only review either');
  assert.ok(/\(optional\)/.test(ui), 'the label must tell the customer writing is optional');
  console.log('PASS a customer can rate and tip without writing anything');
}

console.log('\nBooking tip tests passed.');

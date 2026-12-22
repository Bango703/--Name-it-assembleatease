#!/usr/bin/env node
// Every select that feeds the Easer-pay rules carries every column they read.
//
// The rules in api/_easer-pay-in-stripe.js read their fields off the row they
// are handed and never refetch:
//   - "does anything else hold this payout?" (owedReason, waitingRowEligible,
//     payoutHoldReason, topupReach) on a booking row, and the completion-photo
//     verdict (evidenceHoldActive, api/booking/_completion-evidence.js) on the
//     same row;
//   - "may this booking's bank transfer be asked again, and what is the owner
//     told?" (topupRetryState, topupNextSentence, adoption) on funding rows.
// A select that forgets a column does not fail: the rule reads undefined. A
// booking without evidence_requested_at reads as "no completion-photo hold",
// so a top-up pulls money for a payout that will not be sent; a funding row
// without failure_code reads as "not a reused-key refusal", so the preview
// and the planner disagree. The fake database returns whole rows, so only a
// source check catches it (the same approach as test-readiness-select-parity).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { EVIDENCE_HOLD_BOOKING_COLUMNS } from '../api/booking/_completion-evidence.js';

const ROOT = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, ROOT), 'utf8').replace(/\r\n/g, '\n');
const MOD = 'api/_easer-pay-in-stripe.js';
const src = read(MOD);

// ── Source helpers ──────────────────────────────────────────────────────────
// The body of a top-level function: skip the parameter list by paren matching
// (it can hold { destructuring }), then match the body's braces.
function functionBody(text, name) {
  const m = new RegExp(`(?:^|\\n)(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(text);
  assert.ok(m, `${name} exists`);
  let i = m.index + m[0].length;
  for (let depth = 1; depth > 0; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
  }
  const open = text.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}' && --depth === 0) return text.slice(open, j + 1);
  }
  throw new Error(`unbalanced body for ${name}`);
}

// Columns read through the given variable names, e.g. b.payout_status, row?.seq.
function columnsRead(body, vars) {
  const re = new RegExp(`\\b(?:${vars.join('|')})\\??\\.([a-z][a-z0-9_]*)\\b`, 'g');
  const methods = new Set(['length', 'map', 'filter', 'some', 'find', 'reduce', 'includes', 'get', 'has', 'set', 'push', 'slice', 'join']);
  return [...body.matchAll(re)].map(m => m[1]).filter(c => !methods.has(c));
}

const union = (...lists) => [...new Set(lists.flat())].sort();

// ── What each rule reads ────────────────────────────────────────────────────
const B = ['b', 'booking'];
const ext = {
  isPayoutPaused: functionBody(read('api/_payout-pause.js'), 'isPayoutPaused'),
  easerPayoutDueCents: functionBody(read('api/_source-of-truth.js'), 'easerPayoutDueCents'),
};
const bookingCols = name => columnsRead(ext[name] || functionBody(src, name), B);

// payoutOperationLocked: release-payouts' own transfer lock is a hold (H4).
const OWED_REASON = union(...['owedReason', 'disputeOpen', 'connectPaymentReleasable', 'isPayoutPaused', 'payoutOperationLocked'].map(bookingCols));
const HOLD_RULE = union(OWED_REASON, ...['waitingRowEligible', 'payoutHoldReason', 'topupReach', 'notWaitingLabel', 'stillOwed', 'easerPayoutDueCents'].map(bookingCols));
const WAITING = union(...['waitingForStripeFunds'].map(bookingCols));
// The one completion-photo rule reads these off the booking it is handed.
const EVIDENCE = [...EVIDENCE_HOLD_BOOKING_COLUMNS].sort();
const BOOKING_NEEDS = {
  owedReason: OWED_REASON,
  waitingRowEligible: HOLD_RULE,
  payoutHoldReason: HOLD_RULE,
  topupReach: HOLD_RULE,
  ownerTopupRefusal: HOLD_RULE,
  // The :30 run closes a row waiting for the owner's OK off these (H7).
  waitingOkNoLongerNeeded: union(...['waitingOkNoLongerNeeded', 'connectPaymentReceived', 'easerPayoutDueCents'].map(bookingCols)),
  evidenceHoldActive: EVIDENCE,
  loadEvidenceVerdicts: union(EVIDENCE, bookingCols('loadEvidenceVerdicts')),
  fundingStatusForOwner: union(HOLD_RULE, WAITING, bookingCols('fundingStatusForOwner')),
  // The Live Ops builder (buildEaserPayAlerts is its alerts alone).
  buildEaserPayLiveOps: union(HOLD_RULE, WAITING, bookingCols('buildEaserPayLiveOps')),
};

const F = ['row', 'r', 'latest', 'm', 'fundingRow', 'open', 'returned'];
// buildEaserPayLiveOps also names a floor decision `row` and an aggregate row
// `r`; these fields are theirs, not easer_pay_funding columns.
const NOT_FUNDING = new Set(['owed_booking_ids', 'ref']);
const fundingCols = name => columnsRead(functionBody(src, name), F).filter(c => !NOT_FUNDING.has(c));
// A refusal only the owner fixes (topupBankReason) stands until they allow
// bank pulls again after it (refusalClearedBySource reads the key and when).
const RETRY_STATE = union(...['topupRetryState', 'latestFundingRow', 'returnedSinceLatest', 'topupRetryRunAt', 'refusalMayHaveMoved', 'topupBankReason', 'refusalClearedBySource'].map(fundingCols));
// An earlier bank transfer the bank returned is named by its amount (returnedBefore, bankReturnedWords).
const NEXT_SENTENCE = union(RETRY_STATE, ...['topupNextSentence', 'topupOutcomeUnknown', 'returnedBefore', 'bankReturnedWords'].map(fundingCols));
// The owner sentences for one bank transfer (alert and booking line alike).
const OWNER_WORDS = union(NEXT_SENTENCE, ...['fundingRowWords', 'needsOkWords', 'retriableWords', 'arrivedWords', 'unknownOutcomeWords', 'unansweredRequestWords', 'unansweredRequestPlan'].map(fundingCols));
const FUNDING_NEEDS = {
  topupRetryState: RETRY_STATE,
  topupNextSentence: NEXT_SENTENCE,
  fundingStatusForOwner: union(OWNER_WORDS, fundingCols('fundingStatusForOwner')),
  buildEaserPayLiveOps: union(OWNER_WORDS, fundingCols('buildEaserPayLiveOps')),
};
// Readers that hand their rows on: openFundingByBooking to the planner (retry
// state and adoption), syncTopups to the resend, adoption and close, and
// approveTopup to the close of a row that waits for the owner's OK.
const PROVIDERS = {
  openFundingByBooking: union(RETRY_STATE, fundingCols('adoptStripeTopup')),
  syncTopups: union(...['syncTopups', 'unansweredRequestPlan', 'createTopupForRow', 'adoptStripeTopup', 'closeUnsentRow'].map(fundingCols)),
  approveTopup: union(...['approveTopup', 'closeUnsentRow'].map(fundingCols)),
};

// Sanity: the extraction found the columns this test exists for.
for (const col of ['evidence_requested_at', 'payout_paused_at', 'financial_reconciliation_required_at', 'financial_operation_key', 'financial_operation_type', 'financial_operation_started_at', 'stripe_dispute_status', 'damage_review_status', 'payment_status', 'payout_review_status', 'payout_status', 'stripe_transfer_id', 'assembler_due']) {
  assert.ok(HOLD_RULE.includes(col), `sanity: the hold rule reads ${col}`);
}
for (const col of ['seq', 'status', 'failure_code', 'failure_message', 'resolved_at', 'updated_at', 'created_at']) {
  assert.ok(RETRY_STATE.includes(col), `sanity: topupRetryState reads ${col}`);
}
assert.ok(NEXT_SENTENCE.includes('stripe_topup_id') && NEXT_SENTENCE.includes('amount_cents'), 'sanity: the owner words read the top-up id and amount');
assert.ok(PROVIDERS.openFundingByBooking.includes('idempotency_key'), 'sanity: adoption reads the row key');
assert.ok(RETRY_STATE.includes('idempotency_key'), 'sanity: the retry rule reads the key that names the bank a refusal was given to');

// ── Every select, resolved to its columns ───────────────────────────────────
function resolveSelect(arg) {
  const a = arg.trim();
  const lit = /^(['"`])([\s\S]*)\1$/.exec(a);
  if (lit) return lit[2];
  assert.match(a, /^[A-Z_][A-Z0-9_]*$/, `a select is a literal or a named constant: ${a}`);
  const joined = new RegExp(`const\\s+${a}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*\\.join`).exec(src);
  if (joined) return [...joined[1].matchAll(/'([^']*)'/g)].map(m => m[1]).join(', ');
  const plain = new RegExp(`const\\s+${a}\\s*=\\s*'([^']*)'`).exec(src);
  assert.ok(plain, `${a} is defined in ${MOD}`);
  return plain[1];
}
const columnsOf = text => text.split(',').map(c => c.trim()).filter(Boolean);

const chunks = [];
const fnStart = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm;
const starts = [...src.matchAll(fnStart)];
starts.forEach((m, i) => chunks.push({ name: m[1], text: src.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : src.length) }));

// A consumer is used when called or passed (rows.filter(waitingRowEligible)).
const calls = (text, names) => names.filter(n => new RegExp(`\\b${n}\\b`).test(text));
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
const failures = [];
const checked = { bookings: [], easer_pay_funding: [] };
for (const { name, text } of chunks) {
  // The function's own definition line is not a use; nor is a comment.
  const body = stripComments(text.slice(text.indexOf('(')));
  const selects = [...text.matchAll(/\.from\('(bookings|easer_pay_funding)'\)\s*\.select\(([^)]*)\)/g)];
  for (const [, table, arg] of selects) {
    const cols = new Set(columnsOf(resolveSelect(arg)));
    if (cols.has('*')) continue;
    const consumers = table === 'bookings' ? calls(body, Object.keys(BOOKING_NEEDS)) : calls(body, Object.keys(FUNDING_NEEDS));
    const needs = union(
      ...consumers.map(c => (table === 'bookings' ? BOOKING_NEEDS : FUNDING_NEEDS)[c]),
      table === 'easer_pay_funding' && PROVIDERS[name] ? PROVIDERS[name] : [],
    );
    if (!needs.length) continue;
    checked[table].push(name);
    const missing = needs.filter(c => !cols.has(c));
    if (missing.length) failures.push(`${name}: its ${table} select feeds ${consumers.concat(PROVIDERS[name] ? ['the planner'] : []).join(', ')} but omits ${missing.join(', ')}`);
  }
}
assert.deepEqual(failures, [], `Selects narrower than the rules they feed:\n${failures.join('\n')}`);

// The checks above really ran over the readers this test was written for.
for (const fn of ['loadEaserPayInStripe', 'loadPlannerPayouts', 'syncTopups', 'approveTopup', 'retryTopup', 'loadEaserPayAlerts', 'loadBookingFundingLine']) {
  assert.ok(checked.bookings.includes(fn), `${fn}'s booking select is checked`);
}
for (const col of EVIDENCE) assert.ok(BOOKING_NEEDS.loadEvidenceVerdicts.includes(col), `sanity: the photo rule needs ${col}`);
for (const fn of ['openFundingByBooking', 'syncTopups', 'approveTopup', 'retryTopup', 'previewTopupRoute', 'loadEaserPayAlerts', 'loadBookingFundingLine']) {
  assert.ok(checked.easer_pay_funding.includes(fn), `${fn}'s bank-transfer select is checked`);
}
console.log(`PASS ${checked.bookings.length} booking selects carry every column the hold rule and the photo rule read (${union(HOLD_RULE, EVIDENCE).length} columns, evidence_requested_at and job_started_at among them)`);
console.log(`PASS ${checked.easer_pay_funding.length} bank-transfer selects carry every column topupRetryState and the owner words read`);

// ── No reader outside the module ────────────────────────────────────────────
// The rules are fed only from the selects checked above. A new caller in
// another file must be added here, with its select.
function walk(dir, acc = []) {
  for (const entry of readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(`${rel}/`, acc);
    else if (entry.name.endsWith('.js')) acc.push(rel);
  }
  return acc;
}
const outside = walk('api/').filter(rel => rel !== MOD).filter(rel => {
  const text = read(rel);
  return /\b(fundingStatusForOwner|buildEaserPayLiveOps|buildEaserPayAlerts|topupRetryState|topupNextSentence)\(/.test(text);
});
assert.deepEqual(outside, [], 'no file outside the module feeds the rules rows of its own');
console.log('PASS the rules are fed only from the module\'s own selects');

console.log('\nEaser pay select parity passed.');

#!/usr/bin/env node

/**
 * Instant Payout must match what Stripe actually does, not what we assume.
 *
 * Defects that made it impossible for an Easer to ever use this:
 *
 *   1. balance.retrieve({ stripeAccount }) put an OPTIONS argument in the
 *      PARAMS position. Stripe rejected every call with "Received unknown
 *      parameter: stripeAccount", so the endpoint returned "Could not read your
 *      Stripe balance" 100% of the time.
 *
 *   2. Eligibility was read from `available`. Stripe is explicit that the
 *      eligible amount is `instant_available`, and that card funds qualify
 *      "including pending funds within your payout schedule window", so an
 *      Easer whose money was still settling saw zero, which is exactly when
 *      instant is worth paying for.
 *
 *   3. (2026-12-21) The fee was a hard-coded 1.5% and the payout asked for the
 *      gross amount. For Express accounts Stripe bills its instant fee to the
 *      platform; what the Easer receives is Stripe's
 *      instant_available[].net_available, returned only when expanded. Stripe:
 *      "When using application fees, always use the Balance object's
 *      instant_available.net_available property to determine the maximum
 *      payout amount... Using the gross instant_available.amount instead can
 *      cause payout failures." So the payout asks for the net amount, to the
 *      destination Stripe priced it for.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { EASER_INSTANT_WORDS, INSTANT_PAYOUT_CODE, INSTANT_PAYOUT_RULES, instantQuoteVerdict, priceInstantPayout, readInstantBalance } from '../api/_instant-payout.js';

const src = (await fs.readFile(new URL('../api/assembler/instant-payout.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const bank = (id, instant = true) => ({ id, default_for_currency: true, available_payout_methods: instant ? ['standard', 'instant'] : ['standard'] });

// ── The call shape Stripe requires ─────────────────────────────────────────
{
  assert.match(src, /stripe\.balance\.retrieve\(\s*\{ expand: \['instant_available\.net_available'\] \},\s*\{ stripeAccount: accountId \},?\s*\)/,
    'stripeAccount is an options argument, and net_available exists only when expanded');
  assert.ok(!/balance\.retrieve\(\{ stripeAccount/.test(src),
    'the params-position form must never come back: it fails 100% of the time');
  console.log('PASS the balance call is shaped the way Stripe accepts, with net_available expanded');
}

// ── Eligibility comes from instant_available ───────────────────────────────
{
  // Settling card money: available 0, instantly payable 96.21.
  const balance = {
    available: [{ currency: 'usd', amount: 0 }],
    instant_available: [{ currency: 'usd', amount: 9621, net_available: [{ amount: 9621, destination: 'ba_1' }] }],
  };
  const reading = readInstantBalance(balance, [bank('ba_1')]);
  assert.deepEqual([reading.grossCents, reading.availableCents, reading.netCents, reading.destination], [9621, 0, 9621, 'ba_1'],
    'Stripe says instant_available is the eligible amount, not available');
  assert.equal(instantQuoteVerdict(reading).instantAvailable, true);

  // Nothing instantly payable reads as nothing available, never as a bank problem.
  const empty = readInstantBalance({ instant_available: [{ currency: 'usd', amount: 0, net_available: [] }] }, [bank('ba_1')]);
  assert.equal(instantQuoteVerdict(empty).code, INSTANT_PAYOUT_CODE.NOTHING_AVAILABLE);
  assert.equal(instantQuoteVerdict(empty).instantAvailable, false);

  // Only a destination Stripe can pay instantly, and Stripe priced, is used.
  const notCapable = readInstantBalance(balance, [bank('ba_1', false)]);
  assert.equal(notCapable.instantCapable, false);
  assert.equal(notCapable.destination, null);
  assert.equal(instantQuoteVerdict(notCapable).code, INSTANT_PAYOUT_CODE.NEEDS_DEBIT_CARD);
  console.log('PASS eligibility reads the field Stripe defines it by');
}

// ── What is sent is what Stripe priced ─────────────────────────────────────
{
  assert.match(src, /amount: verdict\.payoutCents/, 'the payout asks for the net amount');
  assert.match(src, /destination: verdict\.destination/, 'to the destination Stripe priced it for');
  assert.match(src, /method: 'instant'/);
  assert.doesNotMatch(src, /amount: (?:quote|verdict)\.grossCents/, 'never the gross amount');
  console.log('PASS the payout requests net_available, to its destination');
}

// ── The published US figures ───────────────────────────────────────────────
{
  assert.equal(INSTANT_PAYOUT_RULES.maxPayoutCents, 999900, "Stripe's US ceiling is $9,999 per instant payout");
  const big = priceInstantPayout({ grossCents: 1500000, netCents: 1500000 });
  assert.equal(big.payoutCents, 999900, 'with no fee the offer is capped at the ceiling');
  assert.equal(big.eligible, true);
  const bigWithFee = priceInstantPayout({ grossCents: 1500000, netCents: 1485000 });
  assert.equal(bigWithFee.eligible, false, "with a fee, the fee on a smaller amount is Stripe's to say: not offered");
  assert.ok(INSTANT_PAYOUT_RULES.minPayoutCents >= 50, "never below Stripe's $0.50 minimum");
  console.log("PASS floor and ceiling match Stripe's published US figures");
}

// ── A refused amount is described truthfully, fee or no fee ─────────────────
// Agreement 2026-12-20 clause 3.14: 1.5% with a $1.00 minimum, set in Stripe's
// Platform Pricing Tool. Once that fee is on, an $8 balance is refused for the
// fee share and a $5.50 balance pays out $4.50; "starts at $5.00" would be
// false for both (review finding 2026-12-21).
{
  const quote = (gross, net) => instantQuoteVerdict(readInstantBalance({
    available: [{ currency: 'usd', amount: 0 }],
    instant_available: [{ currency: 'usd', amount: gross, net_available: [{ amount: net, destination: 'ba_1' }] }],
  }, [bank('ba_1')]));

  const noFee = quote(499, 499);
  assert.equal(noFee.eligible, false);
  assert.equal(noFee.code, INSTANT_PAYOUT_CODE.BELOW_MINIMUM, 'no fee: the balance is the payout, so the floor is named');
  assert.match(noFee.reason, /starts at \$5\.00/);

  for (const [gross, net, why] of [[800, 700, 'fee share over 10%'], [550, 450, 'payout under the floor after the fee']]) {
    const v = quote(gross, net);
    assert.equal(v.eligible, false, why);
    assert.equal(v.code, INSTANT_PAYOUT_CODE.NOT_FOR_THIS_AMOUNT, why);
    assert.equal(v.reason, EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.NOT_FOR_THIS_AMOUNT]);
    assert.doesNotMatch(v.reason, /\$\d/, `${why}: no amount is named when a fee is in the quote`);
  }

  const atTen = quote(1000, 900);
  assert.equal(atTen.eligible, true, 'a $1.00 minimum fee is offered from $10.00');
  console.log('PASS a refused amount never names a floor the fee makes false');
}

console.log('\nInstant payout Stripe-alignment tests passed.');

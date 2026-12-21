#!/usr/bin/env node

/**
 * Instant payout: the Easer's own money, their own choice, and a fee they see
 * before they agree to it.
 *
 * The failure mode this guards against is not a crash. It is a pro in a hurry
 * being shown one amount and sent another, or offered a "convenience" that
 * takes half their pay. Those look fine in production and are only caught here.
 *
 * 2026-12-21: the screen showed "Instant fee (1.5%) -$1.44, You receive
 * $94.77" from a percentage we hard-coded. Our Easers are Express accounts, so
 * Stripe bills its instant fee to the platform; the Easer pays only a fee the
 * platform sets in Stripe, and Stripe reports what they would receive in
 * balance.instant_available[].net_available. That was the full $96.21. The fee
 * on screen is now gross minus Stripe's net, never a number of ours
 * (api/_instant-payout.js).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { INSTANT_PAYOUT_RULES, priceInstantPayout } from '../api/_instant-payout.js';

const read = async p => (await fs.readFile(new URL(`../${p}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

// ── The fee is Stripe's own number ──────────────────────────────────────────
{
  // No fee set in Stripe: net equals gross, so the Easer pays nothing.
  const none = priceInstantPayout({ grossCents: 9621, netCents: 9621 });
  assert.equal(none.feeCents, 0, 'the incident: no fee, not an invented 1.5%');
  assert.equal(none.netCents, 9621, 'You receive $96.21, not $94.77');
  assert.equal(none.payoutCents, 9621);

  // A fee the platform set in Stripe: exactly gross minus Stripe's net.
  const set = priceInstantPayout({ grossCents: 10000, netCents: 9850 });
  assert.equal(set.feeCents, 150);
  assert.equal(set.grossCents - set.feeCents, set.netCents, 'net must reconcile exactly');
  assert.equal(set.payoutCents, 9850, 'the payout asks for what the Easer receives');

  // Nothing priced by Stripe: nothing offered, never a guess.
  assert.equal(priceInstantPayout({ grossCents: 9621, netCents: null }).eligible, false);

  // No percentage of our own anywhere on the money path.
  for (const file of ['api/_instant-payout.js', 'api/assembler/instant-payout.js']) {
    const src = await read(file);
    assert.doesNotMatch(src, /INSTANT_FEE_PCT|INSTANT_FEE_MIN_CENTS|\* ?0\.015\b|\* ?1\.5\b/, `${file}: no local fee rate`);
  }
  console.log("PASS the fee and what the Easer receives are Stripe's numbers, never ours");
}

// ── A fee that eats the payout is not offered ───────────────────────────────
{
  // A fee set in Stripe that takes half the money is never offered as convenience.
  assert.equal(priceInstantPayout({ grossCents: 100, netCents: 50 }).eligible, false, 'a 50% fee must never be offered');
  assert.equal(priceInstantPayout({ grossCents: 1000, netCents: 900 }).eligible, true, '10% is the boundary');
  assert.equal(priceInstantPayout({ grossCents: 1000, netCents: 899 }).eligible, false, 'over 10% is not offered');
  assert.equal(priceInstantPayout({ grossCents: 0, netCents: 0 }).eligible, false, 'nothing settled, nothing to offer');
  assert.equal(INSTANT_PAYOUT_RULES.minPayoutCents, 500);
  assert.equal(priceInstantPayout({ grossCents: 499, netCents: 499 }).eligible, false, 'under $5 is not offered');
  assert.equal(priceInstantPayout({ grossCents: 500, netCents: 500 }).eligible, true);

  // No eligible quote may ever take more than a tenth of the money.
  for (const [gross, net] of [[500, 450], [1000, 900], [3333, 3000], [9894, 9745], [24550, 24200]]) {
    const q = priceInstantPayout({ grossCents: gross, netCents: net });
    if (q.eligible) assert.ok((q.feeCents * 100) / q.grossCents <= INSTANT_PAYOUT_RULES.maxFeeSharePct, `${gross} would charge over 10%`);
  }
  console.log('PASS a fee worth more than a tenth of the payout is never offered');
}

// ── The handler ─────────────────────────────────────────────────────────────
{
  const src = await read('api/assembler/instant-payout.js');

  assert.ok(/authenticate = authenticateBearerUser/.test(src) && /await authenticate\(req\)/.test(src), 'the Easer must be authenticated');
  assert.ok(/stripeAccount: accountId/.test(src), "the payout must target the EASER's connected account");

  // The Easer pays themselves. The platform must never be able to move their money.
  assert.ok(/initiatedBy: 'easer_self_service'/.test(src));
  assert.ok(!/verifyOwner/.test(src), 'the owner must not be able to trigger an Easer payout');

  // Balance comes from Stripe, never a local mirror: offering money that is not
  // actually there is how a payout fails in a pro's hands.
  assert.ok(/stripe\.balance\.retrieve/.test(src), 'the balance must be read live from Stripe');
  assert.ok(!/from\('bookings'\)[\s\S]{0,200}assembler_due/.test(src),
    'the withdrawable amount must not be derived from our own tables');

  // The quoted fee and amount must be confirmed, and re-derived server-side.
  assert.ok(/acknowledgedFeeCents/.test(src), 'the Easer must confirm the fee they were shown');
  assert.ok(/INSTANT_PAYOUT_CODE\.QUOTE_STALE/.test(src), 'a changed balance must re-quote rather than charge a stale fee');
  assert.ok(/acknowledgedFee !== verdict\.feeCents/.test(src),
    'the posted fee must be compared against a server-derived one, never trusted (Rule 4)');
  assert.ok(/acknowledgedNet !== verdict\.netCents/.test(src),
    "a posted amount must be compared against Stripe's, never trusted (Rule 4)");
  assert.ok(/amount: verdict\.payoutCents/.test(src), "the amount sent is the server's, never the browser's");

  // Free alternative shown beside the paid one.
  assert.ok(/Free on the standard schedule/.test(src),
    'the free option must be shown alongside: never sell speed without it');

  // A double tap must not withdraw twice.
  assert.ok(/idempotencyKey: `instant-/.test(src), 'the payout must be idempotent');

  // Errors must reassure, not alarm: the money is never lost, only delayed.
  assert.ok(/Your earnings are safe/.test(src),
    'a failure must tell the pro their money is safe: that is the only thing they care about');

  // Stripe's words never reach the Easer (2026-12-21).
  assert.ok(!/error: err\?\.message/.test(src), "Stripe's message is never the Easer's error");
  assert.ok(/handleInstantPayoutRefusal\(/.test(src), 'every refusal goes through the one module that words it');
  console.log('PASS the Easer pays themselves, confirms the fee and amount, and cannot double-withdraw');
}

// ── The transfer no longer waits on OUR settlement ──────────────────────────
{
  const src = await read('api/cron/release-payouts.js');
  assert.ok(/source_transaction/.test(src),
    'the transfer must name its originating charge, or it waits for the platform balance to settle');
  assert.ok(/latest_charge/.test(src), 'the charge id must be resolved from the PaymentIntent');

  // A lookup failure must degrade, not lose the payout.
  assert.ok(/sourceCharge \? \{ source_transaction: sourceCharge \} : \{\}/.test(src),
    'an unresolved charge must fall back to a plain transfer, never skip the payout');
  console.log('PASS payout transfers are tied to their charge, so the Easer does not wait on settlement');
}

console.log('\nInstant payout tests passed.');

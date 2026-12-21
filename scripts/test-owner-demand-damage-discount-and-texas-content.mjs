import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseServiceLocation } from '../api/_booking-location.js';
import { buildMarketRows, formatBookingSignal, demandRowTag } from '../api/owner/market-demand.js';
import { discountFailure, loadDiscountEligibility } from '../api/owner/close-manual-balance-discount.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = file => readFile(path.join(root, file), 'utf8');

assert.deepEqual(parseServiceLocation({ address: '100 Main St, Houston, TX 77002' }), { city: 'Houston', state: 'TX', zip: '77002' });
assert.deepEqual(parseServiceLocation({ address: '6904 Shumard Circle, Austin, tx, 78759' }), { city: 'Austin', state: 'TX', zip: '78759' });
assert.deepEqual(parseServiceLocation({ address: '500 Street', city: 'El Paso', state: 'TX', zip: '79901' }), { city: 'El Paso', state: 'TX', zip: '79901' });

const houstonBooking = formatBookingSignal({
  id: 'booking-houston', ref: 'AAE-HOUSTON', source: 'website', status: 'confirmed', payment_status: 'authorized',
  customer_name: 'Customer', service: 'Furniture Assembly', date: '2026-08-02', time: '1:00 PM - 3:00 PM',
  address: '100 Main St, Houston, TX 77002', total_price: 22500, needs_manual_dispatch: true,
  created_at: '2026-08-01T12:00:00.000Z',
});
assert.equal(houstonBooking.city, 'Houston');
assert.equal(houstonBooking.zip, '77002');
assert.equal(houstonBooking.recordType, 'booking');
assert.equal(houstonBooking.needsManualDispatch, true);

const rows = buildMarketRows([
  houstonBooking,
  { recordType: 'request', city: 'Houston', state: 'TX', zip: '77003', requestedService: 'TV Mounting', status: 'new', estimatedRevenue: null },
], new Map());
const houston = rows.find(row => row.city === 'Houston');
assert.equal(houston.requestCount, 2);
assert.equal(houston.bookedCount, 1);
assert.equal(houston.unbookedCount, 1);
assert.equal(houston.manualDispatchCount, 1);
assert.equal(houston.potentialRevenue, 22500);

function queryResult(result) {
  return {
    select() { return this; },
    eq() { return this; },
    limit() { return Promise.resolve(result); },
    maybeSingle() { return Promise.resolve(result); },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
}
const kellyEligibility = await loadDiscountEligibility({
  from(table) {
    if (table === 'bookings') return queryResult({ data: {
      id: 'kelly-booking', ref: 'AAE-URF7O9P3XY', source: 'owner_manual', status: 'completed',
      payment_status: 'offline_recorded', total_price: 37965, payment_collected: false, payout_status: 'pending',
      stripe_transfer_id: null, financial_operation_key: null, financial_operation_type: null,
      financial_operation_started_at: null, financial_reconciliation_required_at: null,
    }, error: null });
    if (table === 'owner_manual_payment_events') return queryResult({ data: [
      { amount_cents: 14900, refunded_cents: 0, processing_fee_cents: 407 },
      { amount_cents: 22500, refunded_cents: 0, processing_fee_cents: 613 },
    ], error: null });
    if (table === 'payout_ledger') return queryResult({ data: [], error: null });
    if (table === 'platform_schema_state') return queryResult({ data: { migration_number: 55 }, error: null });
    throw new Error(`Unexpected table: ${table}`);
  },
}, 'kelly-booking');
assert.equal(kellyEligibility.eligible, true);
assert.equal(kellyEligibility.grossCollectedCents, 37400);
assert.equal(kellyEligibility.discountCents, 565);
assert.deepEqual(discountFailure({ code: '42702', message: 'column reference "booking_id" is ambiguous' }), {
  status: 503,
  code: 'MIGRATION_055_REQUIRED',
  error: 'The balance-discount database function is outdated. Apply migration 055; no money or invoice amount was changed.',
});

const [marketApi, bookingApi, ownerBookingApi, ownerUi, damageUpload, damageResolution, casesApi, caseAction, discountApi, migration, discountFixMigration, blogIndex, texasGuide, sitemap] = await Promise.all([
  source('api/owner/market-demand.js'), source('api/booking.js'), source('api/owner/create-booking.js'), source('owner/index.html'),
  source('api/booking/upload-evidence.js'), source('api/booking/payout-review.js'), source('api/owner/cases.js'), source('api/owner/case-action.js'),
  source('api/owner/close-manual-balance-discount.js'), source('api/migrations/054_booking_demand_and_damage_cases.sql'),
  source('api/migrations/055_owner_manual_discount_rpc_ambiguity_fix.sql'),
  source('blog/index.html'), source('blog/texas-furniture-assembly-home-setup-guide.html'), source('sitemap.xml'),
]);

assert.match(marketApi, /loadBookingDemand/);
assert.match(marketApi, /\.from\('bookings'\)/);
assert.match(marketApi, /bookedDemand/);
assert.match(marketApi, /unbookedDemand/);
assert.match(marketApi, /manualDispatchDemand/);
assert.match(marketApi, /unlocatedCount/);
assert.match(bookingApi, /service_city: serviceLocation\.city/);
assert.match(ownerBookingApi, /service_zip: serviceLocation\.zip/);
// Market Demand map (owner, 2026-11-30): bookings and requests together, and booked apart.
const demandMap = await source('owner/assets/market-demand-map.js');
assert.match(demandMap, /figure\('Requests', rows\(data, 'demand'\)\.length, 'demand'/);
assert.match(demandMap, /figure\('Bookings', rows\(data, 'bookings'\)\.length, 'bookings'/);
// What became of each booking is decided on the server (live, 2026-11-30: two
// cancelled Lubbock jobs were tagged "Booked").
const { bookingOutcome, isUnfinishedCheckout } = await import('../api/owner/market-demand.js');
assert.deepEqual(['pending', 'confirmed', 'in_progress', 'completed', 'cancelled', 'declined', 'refunded'].map(status => bookingOutcome(status, 'authorized')),
  ['open', 'open', 'open', 'completed', 'closed', 'closed', 'closed']);
assert.match(marketApi, /outcome: bookingOutcome\(booking\.status, booking\.payment_status\)/);
// A checkout the customer has not finished paying is never "Booked" (live,
// 2026-12-03: a Grand Prairie booking sat on Klarna's page, tagged Booked).
assert.equal(bookingOutcome('pending', 'pending'), 'unpaid');
assert.equal(bookingOutcome('pending', 'failed'), 'unpaid');
for (const paid of ['authorized', 'card_saved', 'deposit_paid', 'not_required', 'quote_pending_approval']) {
  assert.equal(bookingOutcome('pending', paid), 'open', `${paid}: not an unfinished checkout`);
}
assert.equal(bookingOutcome('confirmed', 'pending'), 'open', 'a confirmed job stays booked');
assert.equal(bookingOutcome('cancelled', 'pending'), 'closed');
assert.equal(isUnfinishedCheckout('pending', 'pending'), true);
assert.match(marketApi, /!isUnfinishedCheckout\(signal\.status, signal\.paymentStatus\)\) return true/, 'the retry collapse uses the same rule');
assert.match(marketApi, /function isManualAssignmentSignal[\s\S]{0,200}!isUnfinishedCheckout\(signal\.status, signal\.paymentStatus\)/, 'an unpaid checkout is not waiting for the owner to assign');
// The words are the server's (demandRowTag, from the shared booking stage);
// the row chip and the map dot both draw them (test-booking-stage holds the rest).
assert.equal(demandRowTag({ recordType: 'booking', outcome: 'unpaid', status: 'pending' }).label, 'Payment not finished');
assert.deepEqual(demandRowTag({ recordType: 'booking', outcome: 'closed', status: 'cancelled' }), { key: 'closed_cancelled', label: 'Cancelled', kind: 'info' }, 'a cancelled booking is tagged with its status');
assert.equal(demandRowTag({ recordType: 'booking', outcome: 'open', needsManualDispatch: true }).label, 'You assign');
assert.match(demandMap, /var tag = row\.tag && !inGroup \? chip\(row\.tag\.kind, row\.tag\.label\) : '';/);
assert.match(demandMap, /var label = row\.tag \? row\.tag\.label : '';/, 'the map dot says it too');
assert.match(ownerUi, /openDemandBooking/);

assert.match(damageUpload, /createOperationCase/);
assert.match(damageUpload, /damage-booking:\$\{booking\.id\}/);
assert.match(damageUpload, /operationCaseId: damageCase\?\.id/);
assert.match(damageResolution, /resolveLinkedDamageCase/);
assert.match(damageResolution, /caseStatusSynchronized/);
assert.match(casesApi, /requiresBookingDamageResolution/);
assert.match(caseAction, /BOOKING_DAMAGE_REVIEW_REQUIRED/);
assert.match(ownerUi, /Review Steps and Close Alert/);
assert.match(ownerUi, /Review and Close Alert/);

assert.match(discountApi, /req\.method === 'GET'/);
assert.match(discountApi, /loadDiscountEligibility/);
assert.match(discountApi, /owner_manual_payment_events/);
assert.match(discountApi, /payout_ledger/);
assert.match(discountApi, /close_owner_manual_balance_as_discount_v1/);
assert.match(discountApi, /MIGRATION_055_REQUIRED/);
assert.match(ownerUi, /Checking the payment and payout ledgers/);
assert.match(ownerUi, /No new charge, refund, or Easer payout will be created/);

assert.match(discountFixMigration, /#variable_conflict error/);
assert.match(discountFixMigration, /audit_row\.booking_id = p_booking_id/);
assert.doesNotMatch(discountFixMigration, /WHERE\s+booking_id = p_booking_id/i);
assert.match(discountFixMigration, /VALUES \(55, 'owner_manual_discount_rpc_ambiguity_fix'\)/);

assert.match(migration, /ADD COLUMN IF NOT EXISTS service_city/);
assert.match(migration, /damage-booking:/);
assert.match(migration, /VALUES \(54, 'booking_demand_and_damage_cases'\)/);
assert.doesNotMatch(migration, /payment_collected\s*=/);
assert.doesNotMatch(migration, /payout_status\s*=/);
assert.doesNotMatch(migration, /total_price\s*=/);

// The heading used to read "Texas Home Setup Guides" and this asserted that
// exact string. It now reads "Home Setup Guides", which is CORRECT: the city and
// state belong in the title, meta, JSON-LD, service-area block and FAQ — not
// stuffed through body copy. Asserting the old wording made the guard enforce
// the opposite of the platform's own copy rule.
//
// What actually matters is unchanged and still checked: this is the guides
// index, and it links the statewide guide (asserted on the next line) whose
// Texas coverage and no-nationwide-claim are verified below.
assert.match(blogIndex, /Home Setup Guides/);
assert.match(blogIndex, /texas-furniture-assembly-home-setup-guide/);
for (const place of ['Houston', 'Dallas-Fort Worth', 'San Antonio', 'Austin', 'El Paso', 'Amarillo', 'McAllen', 'Corpus Christi']) {
  assert.match(texasGuide, new RegExp(place.replace('-', '\\-'), 'i'));
}
assert.match(texasGuide, /Online booking is available for valid Texas addresses/);
assert.match(texasGuide, /(?:availability|open appointment times).*service address/i);
// How a visit gets its pro is not the customer's step (owner, 2026-12-20).
assert.doesNotMatch(texasGuide, /assignment (?:confirmation|updates|windows)|eligible (?:local )?(?:Easer|professional)/i);
assert.doesNotMatch(texasGuide, /nationwide (?:booking|service|coverage)/i);
assert.match(sitemap, /blog\/texas-furniture-assembly-home-setup-guide/);

// ── Market Demand counted work that was not waiting on the owner ──────────
// needs_manual_dispatch can be true on a booking that already has an Easer:
// expire-offers sets it after max attempts, and a live offer stays acceptable
// after that. ops-alert.js has always paired the flag with assembler_id; the
// demand count did not, so the "Manual Assignment" tile and the nav badge both
// counted jobs nobody had to assign.
{
  const assigned = formatBookingSignal({
    id: 'b1', ref: 'AAE-A1', status: 'confirmed', service: 'Assembly',
    needs_manual_dispatch: true, assembler_id: 'easer-1',
    service_city: 'Austin', service_state: 'TX', service_zip: '78701',
  });
  assert.equal(assigned.needsManualDispatch, false,
    'a job with an Easer on it is not waiting for the owner to assign one');

  const unassigned = formatBookingSignal({
    id: 'b2', ref: 'AAE-A2', status: 'confirmed', service: 'Assembly',
    needs_manual_dispatch: true, assembler_id: null,
    service_city: 'Austin', service_state: 'TX', service_zip: '78701',
  });
  assert.equal(unassigned.needsManualDispatch, true,
    'a flagged job with no Easer is exactly what the count is for');

  const rows = buildMarketRows([assigned, unassigned], new Map());
  const austin = rows.find(row => row.city === 'Austin');
  assert.equal(austin.manualDispatchCount, 1,
    'per-market manual dispatch must count only the unassigned one');

  const demandSrc = marketApi;
  assert.match(demandSrc, /'assembler_id', 'is_test_booking'/,
    'the demand query must select what its counts depend on');
  assert.match(demandSrc, /booking\.is_test_booking !== true/,
    "the owner's own test bookings are not market demand");
  assert.match(demandSrc, /new Set\(allBookings\.map/,
    'conversion must still see a test booking as converted, or its request reads as unserved demand');
}

console.log('Owner demand, damage, discount, finance clarity, and statewide content checks: PASS');

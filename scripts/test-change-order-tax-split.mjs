#!/usr/bin/env node
// Change-order tax never reaches Easer pay or the platform fee (P0
// CHANGE-ORDER-TAX-SPLIT).
//
// A change order is its own PaymentIntent, captured with the job and added to
// amount_charged. Completion used to subtract only the booking's base tax, so
// the change order's sales tax was split as revenue: 70% to the Easer, 30% to
// the platform fee, and the tax report under-stated what is owed to the state.
//
// Holds, through the real code:
//   1. the capture returns the tax of every change order it captured;
//   2. completion subtracts that tax, so pay and fee are figured on the pretax
//      amount, exactly as if the booking had been priced with the extra work;
//   3. bookings.tax_amount is written with the tax actually charged, and only
//      when a change order was captured (every other booking's update is as
//      before);
//   4. the receipt shows the tax actually charged;
//   5. both completion paths, Easer and owner, use the one split.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { computeBookingSplitFromSnapshot, sameDaySplitParts } from '../api/_source-of-truth.js';
import { captureOrRecoverBookingPayment } from '../api/booking/_stripe-booking-payment.js';
import { computeCompletionSplit, completionTaxPatch, bookingForReceipt } from '../api/booking/_completion-split.js';
import { priceChangeOrder } from '../api/booking/_change-orders.js';
import { receiptFigures } from '../api/booking/_receipt.js';

const read = async rel => (await readFile(new URL(`../${rel}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

// A $280 job (tax included) and $100 of approved extra work.
const booking = {
  id: 'bk-co-1',
  ref: 'AAE-COTAX1',
  status: 'in_progress',
  payment_status: 'authorized',
  stripe_payment_intent_id: 'pi_base',
  total_price: 28000,
  tax_amount: 2134,
  easer_fee_pct_snapshot: 30,
};
const co = priceChangeOrder(10000);
assert.equal(co.ok, true);
assert.equal(co.taxCents, 825);
const changeOrder = { id: 'co-1', subtotal_cents: co.subtotalCents, tax_cents: co.taxCents, total_cents: co.totalCents, stripe_payment_intent_id: 'pi_co', status: 'authorized' };

// ── 1. The capture reports the tax it captured ──────────────────────────────
const updates = [];
function fakeSb() {
  const chain = (table) => {
    const q = {
      filters: [],
      select() { return q; },
      eq(col, val) { q.filters.push([col, val]); return q; },
      not() { return q; },
      in() { return q; },
      insert: async () => ({ error: null }),
      update(values) { updates.push({ table, values }); return { eq: () => ({ eq: async () => ({ error: null }) }) }; },
      then(resolve) {
        if (table === 'booking_change_orders') return resolve({ data: [changeOrder], error: null });
        return resolve({ data: [], error: null });
      },
    };
    return q;
  };
  return { from: chain };
}
const fakeStripe = {
  paymentIntents: {
    retrieve: async (id) => (id === 'pi_base'
      ? { id, status: 'requires_capture', capture_method: 'manual', currency: 'usd', amount: 28000, metadata: { bookingId: booking.id, type: 'customer_booking' } }
      : { id, status: 'requires_capture', currency: 'usd', amount: changeOrder.total_cents, metadata: { bookingId: booking.id, changeOrderId: changeOrder.id, type: 'customer_change_order' } }),
    capture: async (id) => (id === 'pi_base'
      ? { id, status: 'succeeded', currency: 'usd', amount_received: 28000, metadata: { bookingId: booking.id, type: 'customer_booking' }, latest_charge: { balance_transaction: { fee: 842 } } }
      : { id, status: 'succeeded', currency: 'usd', amount_received: changeOrder.total_cents, metadata: { bookingId: booking.id, changeOrderId: changeOrder.id, type: 'customer_change_order' }, latest_charge: { balance_transaction: { fee: 344 } } }),
  },
};
const payment = await captureOrRecoverBookingPayment({ stripe: fakeStripe, sb: fakeSb(), booking, eventSource: 'test' });
assert.equal(payment.amountCharged, 28000 + 10825, 'the base charge and the extra work are both captured');
assert.equal(payment.changeOrderCapturedRows.length, 1, 'the captured change order is reported');
assert.equal(payment.changeOrderCapturedRows[0].tax_cents, 825, 'with its tax');
assert.equal(payment.changeOrderCapturedRows[0].captured_amount_cents, 10825);
console.log('PASS the capture returns the tax of each change order it captured');

// ── 2. Completion subtracts the extra work's tax ────────────────────────────
for (const applySameDay of [true, false]) {
  const result = computeCompletionSplit({
    booking, amountChargedCents: payment.amountCharged, feePct: 30,
    capturedChangeOrderRows: payment.changeOrderCapturedRows, crew: [], applySameDay,
  });
  assert.equal(result.effectiveTaxCents, 2134 + 825, 'tax is the base tax plus the change-order tax');
  // The same split as a booking priced at $280 + $108.25 with all its tax known.
  const expected = computeBookingSplitFromSnapshot({ amountChargedCents: 38825, taxCents: 2959, feePct: 30 });
  assert.equal(result.assemblerDueCents, expected.assemblerDueCents, 'Easer pay is figured on the pretax amount');
  assert.equal(result.platformFeeCents, expected.platformFeeCents, 'the platform fee is figured on the pretax amount');
  assert.equal(result.assemblerDueCents + result.platformFeeCents + result.effectiveTaxCents, 38825,
    'pay, fee and tax add up to exactly what was charged');
  // What the old code paid: the change order's tax split as revenue.
  const old = computeBookingSplitFromSnapshot({ amountChargedCents: 38825, taxCents: 2134, feePct: 30 });
  assert.ok(result.assemblerDueCents < old.assemblerDueCents && result.platformFeeCents < old.platformFeeCents,
    'neither pay nor fee includes any of the $8.25 tax');
  assert.equal((old.assemblerDueCents - result.assemblerDueCents) + (old.platformFeeCents - result.platformFeeCents), 825,
    'exactly the change-order tax comes out of the split');
}
console.log('PASS completion keeps change-order tax out of Easer pay and the platform fee');

// Same-day plus a change order: the same-day layer is unchanged.
{
  const sd = { ...booking, same_day_fee_cents: 6900, same_day_easer_bonus_cents: 3000 };
  const parts = sameDaySplitParts(sd);
  const charged = 28000 + parts.grossCents + 10825;
  const result = computeCompletionSplit({ booking: { ...sd, tax_amount: 2134 + parts.taxCents }, amountChargedCents: charged, feePct: 30, capturedChangeOrderRows: payment.changeOrderCapturedRows, applySameDay: true });
  const base = computeBookingSplitFromSnapshot({ amountChargedCents: 38825, taxCents: 2959, feePct: 30 });
  assert.equal(result.assemblerDueCents, base.assemblerDueCents + parts.bonusCents, 'the same-day bonus still rides on top');
  assert.equal(result.platformFeeCents, base.platformFeeCents + parts.platformExtra);
}
console.log('PASS same-day completion with extra work keeps both layers');

// ── 3. tax_amount is written only when a change order was captured ──────────
{
  const withCo = computeCompletionSplit({ booking, amountChargedCents: 38825, feePct: 30, capturedChangeOrderRows: payment.changeOrderCapturedRows });
  assert.deepEqual(completionTaxPatch(withCo), { tax_amount: 2959 });
  const without = computeCompletionSplit({ booking, amountChargedCents: 28000, feePct: 30, capturedChangeOrderRows: [] });
  assert.deepEqual(completionTaxPatch(without), {}, 'no change order: the completion update has no tax_amount key, exactly as before');
  assert.equal(bookingForReceipt(booking, without), booking, 'no change order: the receipt reads the booking as it always did');

  // ── 4. The receipt shows the tax actually charged ─────────────────────────
  const figures = receiptFigures(bookingForReceipt(booking, withCo), [], 38825);
  assert.equal(figures.tax, 2959, 'the receipt states all the tax charged');
  assert.equal(figures.subtotal, 38825 - 2959);
}
console.log('PASS tax_amount and the receipt carry the tax actually charged, and only then');

// ── 5. Both completion paths use the one split ──────────────────────────────
for (const file of ['api/booking/assembler-complete.js', 'api/booking/complete.js']) {
  const src = await read(file);
  assert.match(src, /computeCompletionSplit\(\{[\s\S]{0,200}capturedChangeOrderRows: changeOrderCapturedRows/, `${file} splits with the captured change orders`);
  assert.match(src, /changeOrderCapturedRows = paymentResult\.changeOrderCapturedRows/, `${file} takes them from the capture`);
  assert.match(src, /\.\.\.completionTaxPatch\(completion\)/, `${file} writes the effective tax`);
  assert.match(src, /buildReceiptHtml\(sb, bookingForReceipt\(booking, completion\)/, `${file} receipts the effective tax`);
  assert.doesNotMatch(src.slice(src.indexOf('Canonical money split'), src.indexOf('Canonical money split') + 900), /taxCents: booking\.tax_amount|taxCents: \(booking\.tax_amount/,
    `${file} no longer splits on the base tax alone`);
}
const capture = await read('api/booking/_stripe-booking-payment.js');
assert.match(capture, /select\('id, subtotal_cents, tax_cents, total_cents, stripe_payment_intent_id, status'\)/);
console.log('PASS both completion paths read the one completion split');

// ── 6. A reader after completion that figured on total_price ───────────────
// The owner's AI job context (api/owner/_monitor-jobs.js) estimated every
// booking from total_price less tax_amount. Once tax_amount carries the extra
// work's tax, a completed change-order job is figured on what was charged.
{
  const { bookingFinanceContext } = await import('../api/owner/_monitor-jobs.js');
  const snap = { assembler_id: 'e1', easer_fee_snapshot_easer_id: 'e1', easer_fee_pct_snapshot: 30, easer_estimated_due_snapshot: 18106, easer_fee_snapshot_at: '2026-12-20T00:00:00Z' };
  const done = { ...booking, ...snap, status: 'completed', amount_charged: 38825, tax_amount: 2959 };
  assert.equal(bookingFinanceContext(done).estimate.serviceSubtotalDollars, ((38825 - 2959) / 100).toFixed(2),
    'the subtotal includes the extra work and none of its tax');
  const plain = { ...booking, ...snap, status: 'completed', amount_charged: 28000 };
  const plainBefore = bookingFinanceContext({ ...plain, amount_charged: undefined });
  assert.deepEqual(bookingFinanceContext(plain).estimate, plainBefore.estimate, 'no extra work: the estimate is exactly as before');
}
console.log('PASS a completed change-order job is estimated on the charge, every other job as before');

console.log('\nChange-order tax split tests passed.');

#!/usr/bin/env node
// The customer's "second pro is joining" notice (P1 CREW-NOTICE-COPY).
//
// The notice said "Your price hasn't changed." When the pool includes approved
// extra work, the customer's price did change, so the line was false. And the
// owner could not skip the notice when the customer had already been told.
//
// Holds, through the real api/owner/crew.js handler:
//   1. with no extra work, the notice says the price has not changed;
//   2. with approved extra work, it does not;
//   3. Add emails the customer by default and not when notifyCustomer is false;
//   4. the preview shows the pool including the extra work, and how much of it
//      came from the extra work;
//   5. copy rules: business voice, no internal terms, no supply talk.
import './lib/owner-crew-harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withCrewStandIn, ownerRequest, captureResponse, IDS, readyEaser } from './lib/owner-crew-harness.mjs';

const { CONTRACTOR_AGREEMENT_VERSION } = await import('../api/_assembler-onboarding.js');
const { default: handler } = await import('../api/owner/crew.js');
const { laborPoolCents } = await import('../api/booking/_crew.js');

const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

function state({ changeOrders = [] } = {}) {
  return {
    bookings: [{
      id: IDS.booking, ref: 'AAE-CREWNOTE', status: 'confirmed', assembler_id: IDS.lead, assembler_name: 'Lead Pro',
      assembler_accepted_at: '2026-12-20T00:00:00Z', total_price: 28000, amount_charged: null, tax_amount: 2134,
      easer_fee_pct_snapshot: 30, payout_status: null, financial_operation_key: null, service: 'Outdoor & Playsets',
      date: '2026-12-30', time: '9:00 AM', customer_name: 'Pat Customer', customer_email: 'pat@example.test', is_test_booking: false,
    }],
    profiles: [readyEaser(IDS.helper, { contractor_agreement_version: CONTRACTOR_AGREEMENT_VERSION })],
    booking_crew: [],
    booking_change_orders: changeOrders,
  };
}
const approvedExtra = { id: 'co-1', booking_id: IDS.booking, subtotal_cents: 10000, tax_cents: 825, total_cents: 10825, status: 'authorized', created_at: '2026-12-21T00:00:00Z' };
const rpcs = { add_booking_crew_member: body => [{ out_crew_id: 'crew-1', out_headcount: 2, out_total_due: body.p_pool_cents, out_pool_cents: body.p_pool_cents }] };

async function run(body, s) {
  const res = captureResponse();
  const { seen } = await withCrewStandIn(s, rpcs, () => handler(ownerRequest({ bookingId: IDS.booking, easerId: IDS.helper, ...body }), res));
  return { res, seen };
}
async function previewThenAdd(s, addExtra = {}) {
  const { res: preview } = await run({ action: 'preview' }, s);
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body));
  const allocations = preview.body.allocations.map(a => ({ easerId: a.easerId, dueCents: a.dueCents }));
  const added = await run({ action: 'add', funding: 'labor_pool', allocations, ...addExtra }, s);
  return { preview: preview.body, ...added };
}
const customerNotices = seen => seen.notifications.filter(n => n.recipient_type === 'customer');
const emailHtml = seen => {
  const rpc = seen.rpcs.filter(r => r.name === 'reserve_notification_send_v1' && r.body.p_log.recipient_type === 'customer');
  return rpc.map(r => r.body.p_payload?.original?.html || '').join('\n');
};

await check('with no extra work the notice says the price has not changed', async () => {
  const { res, seen } = await previewThenAdd(state());
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(customerNotices(seen).length, 1, 'one customer email');
  assert.match(emailHtml(seen), /Your price hasn't changed\./);
});

await check('with approved extra work the notice does not claim the price is unchanged', async () => {
  const { res, seen } = await previewThenAdd(state({ changeOrders: [approvedExtra] }));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(customerNotices(seen).length, 1);
  assert.doesNotMatch(emailHtml(seen), /price hasn't changed|price has not changed/i);
  assert.match(emailHtml(seen), /A second pro is joining your appointment/);
});

await check('Add emails the customer by default and not when notifyCustomer is false', async () => {
  const skipped = await previewThenAdd(state(), { notifyCustomer: false });
  assert.equal(skipped.res.statusCode, 200);
  assert.equal(customerNotices(skipped.seen).length, 0, 'no customer email');
  assert.equal(skipped.res.body.notifications.customerEmail, null, 'and the response says none was attempted');
  assert.equal(skipped.res.body.notifications.customerNotified, false);
  assert.ok(skipped.seen.notifications.some(n => n.recipient_type === 'easer'), 'the helper is still told');
  const asString = await previewThenAdd(state(), { notifyCustomer: 'false' });
  assert.equal(customerNotices(asString.seen).length, 0, 'the string "false" is honoured too');
});

await check('the preview shows the pool including extra work, and the extra work\'s part', async () => {
  const s = state({ changeOrders: [approvedExtra] });
  const { preview } = await previewThenAdd(s);
  const booking = s.bookings[0];
  assert.equal(preview.poolCents, laborPoolCents(booking, [approvedExtra]));
  assert.equal(preview.basePoolCents, laborPoolCents(booking));
  assert.equal(preview.changeOrderPoolCents, preview.poolCents - preview.basePoolCents);
  assert.ok(preview.changeOrderPoolCents > 0);
  const page = readFileSync(new URL('../owner/index.html', import.meta.url), 'utf8');
  assert.match(page, /from approved extra work/, 'the crew panel states it');
  assert.match(page, /id="crew-notify-customer" checked/, 'the panel offers the customer email, on by default');
  assert.match(page, /notifyCustomer: !!\(document\.getElementById\('crew-notify-customer'\)/, 'and sends the choice');
});

await check('copy: business voice, no founder name, no internal terms, no supply talk', async () => {
  const src = readFileSync(new URL('../api/owner/crew.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const customer = src.slice(src.indexOf('if (notifyCustomer && booking.customer_email)'), src.indexOf("recipientType: 'customer'"));
  assert.ok(customer.length > 100, 'the customer notice is found');
  assert.doesNotMatch(customer, /Travis/);
  assert.doesNotMatch(customer, /labor pool|change order|funded|payout|allocation/i);
  assert.doesNotMatch(customer, /limited|availability|short on|busy/i);
});

if (failures.length) {
  console.log(`\n${failures.length} crew notice check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew notice copy tests passed.');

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
//   5. copy rules: business voice, no internal terms, no supply talk;
//   6. when migration 101 keeps the lead from dropping a crew job, drop-job
//      names that cause (P1 DROP-JOB-CREW-REFUSAL-COPY), never "it may have
//      already changed": "A second pro is on this job. Contact us to change
//      the lead." when a helper is on it, and for a lone lead row only what
//      to do ("This job cannot be dropped from the app. Contact us to be
//      released."). Another guard's refusal is not "try again"; a real release
//      error is not dressed up as either.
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

// ── 6. The lead's drop is refused by migration 101 ──────────────────────────
// The real drop-job handler against a stand-in whose bookings write raises the
// trigger's own exception (migration 101) while a crew row is active.
const { default: dropJob, CREW_DROP_REFUSAL } = await import('../api/booking/drop-job.js');
const TRIGGER_101 = { code: '23514', message: 'Active crew allocations require review before changing the lead Easer', details: null, hint: null };
async function runDrop({ crew = [], releaseError = null } = {}) {
  const booking = {
    id: IDS.booking, ref: 'AAE-CREWDROP', service: 'Outdoor & Playsets', status: 'confirmed', payment_status: 'authorized',
    total_price: 28000, tax_amount: 2134, stripe_payment_intent_id: 'pi_test', address: '1 Test St, Houston, TX 77018', service_zip: '77018',
    date: '2027-03-12', time: '9:00 AM', source: 'online', assembler_id: IDS.lead, assembler_name: 'Lead Pro',
    assembler_accepted_at: new Date(Date.now() - 3 * 86400000).toISOString(), dispatch_paused: false, needs_manual_dispatch: false,
    financial_operation_key: null, is_test_booking: false,
  };
  const seen = { releases: 0 };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    if (url.pathname.endsWith('/auth/v1/user')) return json({ id: IDS.lead, aud: 'authenticated', role: 'authenticated' });
    const table = url.pathname.split('/').pop();
    const method = String(init.method || 'GET').toUpperCase();
    const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
    if (table === 'booking_crew') return json(crew.filter(r => !r.removed_at));
    if (table === 'profiles' && method === 'GET') {
      if (url.searchParams.get('select')?.includes('contractor_agreement_version')) return json([]);
      const me = { id: IDS.lead, role: 'assembler', full_name: 'Lead Pro', is_owner: false };
      return json(single ? me : [me]);
    }
    if (table === 'bookings' && method === 'GET') return json(single ? booking : [booking]);
    if (table === 'bookings' && method === 'PATCH') {
      const patch = JSON.parse(init.body);
      if (patch.assembler_id === null) {
        seen.releases += 1;
        if (releaseError) return json(releaseError, 500);
        if (crew.some(r => !r.removed_at)) return json(TRIGGER_101, 400);
        Object.assign(booking, patch);
      }
      return json([{ id: booking.id }]);
    }
    return json(single ? null : []);
  };
  console.log = console.warn = console.error = () => {};
  const res = { status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; return this; }, setHeader() {} };
  try {
    await dropJob({ method: 'POST', headers: { authorization: 'Bearer easer-jwt' }, body: { bookingId: booking.id, reason: 'Vehicle issue' } }, res);
  } finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
  return { res, booking, seen };
}
const leadRow = { id: 'crew-lead', booking_id: IDS.booking, easer_id: IDS.lead, role: 'lead', removed_at: null };
const helperRow = { id: 'crew-helper', booking_id: IDS.booking, easer_id: IDS.helper, role: 'helper', removed_at: null };

await check('drop refused by migration 101 with a helper on the job names the second pro', async () => {
  const { res, booking, seen } = await runDrop({ crew: [leadRow, helperRow] });
  assert.equal(seen.releases, 1, 'the release reached the database');
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'A second pro is on this job. Contact us to change the lead.');
  assert.equal(res.body.error, CREW_DROP_REFUSAL);
  assert.equal(res.body.code, 'CREW_LEAD_CHANGE_BLOCKED');
  assert.doesNotMatch(res.body.error, /may have already changed|refresh/i, 'never an invented cause');
  assert.equal(booking.assembler_id, IDS.lead, 'the job stays with the lead');
});

await check('drop refused by migration 101 with only a lone lead row does not claim a second pro', async () => {
  const { res } = await runDrop({ crew: [leadRow] });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'CREW_LEAD_CHANGE_BLOCKED');
  assert.doesNotMatch(res.body.error, /second pro/i);
  assert.equal(res.body.error, 'This job cannot be dropped from the app. Contact us to be released.');
  assert.doesNotMatch(res.body.error, /crew pay|the lead/i, 'no crew words for a job the Easer may think of as solo');
});

await check('another database guard refusing the release says how to be released, never "try again"', async () => {
  const { res, booking } = await runDrop({ crew: [], releaseError: { code: '23514', message: 'Assigned Easer profile not found', details: null, hint: null } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'EASER_PROFILE_MISSING');
  assert.equal(res.body.error, 'This job cannot be dropped from the app. It is still yours. Contact us to be released.');
  assert.doesNotMatch(res.body.error, /try again|second pro|crew/i);
  assert.equal(booking.assembler_id, IDS.lead);
});

await check('a release error that is not migration 101 is not reported as a crew or a changed job', async () => {
  const { res } = await runDrop({ crew: [], releaseError: { code: '57014', message: 'canceling statement due to statement timeout' } });
  assert.equal(res.statusCode, 503);
  assert.doesNotMatch(res.body.error, /second pro|crew|may have already changed/i);
  assert.match(res.body.error, /still yours/);
});

await check('drop refusal copy: Easer register, no internal terms, no emojis', async () => {
  const src = readFileSync(new URL('../api/booking/drop-job.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const refusals = [...src.matchAll(/export const (?:CREW_|CREW_PAY_|GUARD_)DROP_REFUSAL = '([^']+)'/g)];
  assert.equal(refusals.length, 3, 'all three refusals are read');
  for (const [, text] of refusals) {
    assert.doesNotMatch(text, /allocation|trigger|migration|assembler_id|23514|because/i, `"${text}"`);
    assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}]/u);
  }
});

if (failures.length) {
  console.log(`\n${failures.length} crew notice check(s) failed.`);
  process.exit(1);
}
console.log('\nCrew notice copy tests passed.');

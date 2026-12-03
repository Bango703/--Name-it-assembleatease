#!/usr/bin/env node
// Why a booking was lost, and which Easer did what (owner, 2026-11-30: "all
// cancelled job was easer"). The timelines below are shaped like the real lost
// bookings read that day (names changed): an Easer who accepted then dropped,
// assignments that lapsed, a job left on the owner's own account, card
// failures, quotes nobody approved. Locks:
//   - the rule in api/booking/_loss-cause.js, including that the owner's own
//     account and an assignment still waiting are never blamed;
//   - Market Demand sends the loss with each lost booking, and an unreadable
//     history is a warning, never a guess;
//   - the map panel tags a lost booking with why, and names the Easer;
//   - the Easer reliability panel lists the lost jobs the Easer is named in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bookingLossCause, LOSS_EVENT_TYPES } from '../api/booking/_loss-cause.js';
import { createMarketDemandHandler, demandRowTag, groupDemandOutcomes } from '../api/owner/market-demand.js';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const OWNER = 'owner-account';
let clock = 0;
const at = () => `2026-11-21T${String(10 + Math.floor(clock / 60)).padStart(2, '0')}:${String(clock++ % 60).padStart(2, '0')}:00Z`;
const assign = (id, name) => ({ event_type: 'assigned', actor_type: 'owner', metadata: { newAssemblerId: id, newAssemblerName: name }, created_at: at() });
const reassign = (id, name, fromId) => ({ event_type: 'reassigned', actor_type: 'owner', metadata: { newAssemblerId: id, newAssemblerName: name, previousAssemblerId: fromId }, created_at: at() });
const accept = (id, name) => ({ event_type: 'easer_accepted', actor_type: 'easer', actor_id: id, actor_name: name, metadata: {}, created_at: at() });
const released = () => ({ event_type: 'assignment_released', actor_type: 'system', metadata: {}, created_at: at() });
const declinedAssignment = (id, name) => ({ event_type: 'assignment_declined', actor_type: 'easer', actor_id: id, actor_name: name, metadata: {}, created_at: at() });
const dropped = (id, name, kind = 'grace') => ({ event_type: 'easer_cancelled', actor_type: 'easer', actor_id: id, actor_name: name, metadata: { easerId: id, kind }, created_at: at() });
const flaggedNoShow = (id) => ({ event_type: 'no_show_flagged', actor_type: 'system', metadata: { assemblerId: id }, created_at: at() });
const paymentFailed = () => ({ event_type: 'payment_failed', actor_type: 'system', metadata: {}, created_at: at() });
const quoteSent = () => ({ event_type: 'quote_date_set', actor_type: 'owner', metadata: {}, created_at: at() });
const ownerCancelled = () => ({ event_type: 'cancelled', actor_type: 'owner', metadata: {}, created_at: at() });
const guestCancelled = () => ({ event_type: 'cancelled', actor_type: 'guest', metadata: {}, created_at: at() });
const ownerDeclined = (reasonCode) => ({ event_type: 'declined', actor_type: 'owner', metadata: reasonCode ? { reasonCode } : {}, created_at: at() });
const loss = (status, events, extra = {}) => bookingLossCause({ status, events, ownerEaserIds: [OWNER], ...extra });

// Only a lost booking has a loss.
for (const status of ['pending', 'confirmed', 'in_progress', 'completed']) assert.equal(loss(status, [ownerCancelled()]), null);

// Houston, Nov 21: accepted, dropped inside the grace window, taken again, then
// moved to the owner's account and cancelled. The Easer lost it.
const houston = loss('cancelled', [assign('phil', 'Phil P.'), accept('phil', 'Phil P.'), dropped('phil', 'Phil P.'), assign('phil', 'Phil P.'), accept('phil', 'Phil P.'), reassign(OWNER, 'Owner', 'phil'), ownerCancelled()]);
assert.equal(houston.cause, 'easer_dropped');
assert.equal(houston.label, 'Easer dropped it');
assert.equal(houston.easerCaused, true);
assert.deepEqual(houston.easers.map(e => [e.id, e.act]), [['phil', 'dropped']]);
assert.equal(houston.detail, 'Phil P. cancelled after accepting.');

// Tyler: assignments that lapsed before acceptance; the customer cancelled after.
const tyler = loss('cancelled', [assign('tom', 'Tom W.'), released(), assign('tom', 'Tom W.'), released(), guestCancelled()]);
assert.equal(tyler.cause, 'easer_not_accepted');
assert.equal(tyler.detail, 'Tom W. was assigned and never accepted.');

// An assignment still waiting when the booking closed is not a failure.
assert.equal(loss('cancelled', [assign('tom', 'Tom W.'), guestCancelled()]).cause, 'customer_cancelled');
// An Easer who said no to an owner assignment did not accept it.
assert.equal(loss('cancelled', [assign('luis', 'Luis M.'), declinedAssignment('luis', 'Luis M.'), ownerCancelled()]).cause, 'easer_not_accepted');

// The worst act leads; every Easer involved is listed.
const several = loss('cancelled', [assign('tom', 'Tom W.'), released(), assign('phil', 'Phil P.'), accept('phil', 'Phil P.'), flaggedNoShow('phil'), guestCancelled()]);
assert.equal(several.cause, 'easer_possible_no_show');
assert.deepEqual(several.easers.map(e => e.id), ['phil', 'tom']);
// A confirmed no-show outranks everything.
assert.equal(loss('cancelled', [assign('phil', 'Phil P.'), accept('phil', 'Phil P.'), dropped('phil', 'Phil P.', 'no_show'), ownerCancelled()]).cause, 'easer_no_show');

// The owner's own account is never blamed: a job left on it is "no Easer available".
const ownerHeld = loss('cancelled', [assign(OWNER, 'Owner'), accept(OWNER, 'Owner'), flaggedNoShow(OWNER), declinedAssignment(OWNER, 'Owner'), reassign('tom', 'Tom W.', OWNER), guestCancelled()]);
assert.equal(ownerHeld.cause, 'no_easer');
assert.equal(ownerHeld.easers.length, 0);
assert.match(ownerHeld.detail, /your own account/);
assert.equal(loss('cancelled', [assign(OWNER, 'Owner'), released(), ownerCancelled()]).cause, 'no_easer');

// Not an Easer's doing.
assert.equal(loss('cancelled', [paymentFailed(), ownerCancelled()]).label, 'Card payment failed');
assert.equal(loss('declined', [quoteSent(), ownerDeclined()]).label, 'Quote not approved');
assert.equal(loss('declined', [ownerDeclined()]).label, 'No Easer available');
assert.equal(loss('declined', [quoteSent(), ownerDeclined('hired_someone')]).label, 'Customer found someone else');
assert.equal(loss('cancelled', [ownerCancelled()], { recordedReason: 'Cancelled by customer (guest)' }).label, 'Customer cancelled');
const typed = loss('declined', [ownerDeclined()], { recordedReason: 'Thank you for reaching out. Unfortunately this installation falls outside what our Easers do.' });
assert.equal(typed.label, 'Declined by you');
assert.match(typed.detail, /falls outside/);
assert.equal(loss('cancelled', [ownerCancelled()], { recordedReason: 'Customer moved' }).label, 'Customer moved');
// An Easer failure outranks the owner's typed reason; the reason is kept.
const both = loss('declined', [assign('tom', 'Tom W.'), released(), ownerDeclined('hired_someone')]);
assert.equal(both.cause, 'easer_not_accepted');
assert.equal(both.ownerReason, 'Customer found someone else');
for (const type of ['assigned', 'assignment_released', 'easer_cancelled', 'no_show_flagged', 'payment_failed', 'declined']) assert.ok(LOSS_EVENT_TYPES.includes(type));

// Market Demand sends the loss with each lost booking.
function database(tables) {
  return {
    from(table) {
      let filter = null;
      const query = {
        select() { return this; }, eq(key, value) { filter = [key, value]; return this; }, in() { return this; },
        order() { return this; }, range() { return this; }, limit() { return this; }, gte() { return this; }, or() { return this; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            const rows = (tables[table] || []).filter(row => !filter || row[filter[0]] === filter[1]);
            return { data: rows, error: null, count: rows.length };
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}
const bookingRow = (id, status) => ({ id, ref: `AAE-${id.toUpperCase()}`, status, service: 'Outdoor & Playsets', service_city: 'Houston', service_state: 'TX', service_zip: '77002', is_test_booking: false, created_at: '2026-11-21T16:00:00Z' });
async function marketDemand(lossLoader) {
  const handler = createMarketDemandHandler({
    getSupabase: () => database({ bookings: [bookingRow('lost1', 'cancelled'), bookingRow('done1', 'completed')], market_requests: [], profiles: [], assembler_waitlist: [] }),
    verifyOwner: () => true,
    getEaserReadiness: async () => ({ isReady: false, missingItems: [] }),
    loadLossCauses: lossLoader,
  });
  const res = { code: 200, body: null, setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ method: 'GET', headers: {} }, res);
  return res;
}
const withLoss = await marketDemand(async (sb, bookings) => new Map(bookings.filter(b => b.status === 'cancelled').map(b => [b.id, houston])));
const lostSignal = withLoss.body.summaryRows.bookings.find(row => row.bookingId === 'lost1');
assert.equal(lostSignal.loss.label, 'Easer dropped it');
assert.equal(lostSignal.loss.easerCaused, true);
assert.deepEqual(lostSignal.loss.easers, [{ id: 'phil', name: 'Phil P.', act: 'dropped' }]);
assert.equal(withLoss.body.summaryRows.bookings.find(row => row.bookingId === 'done1').loss, undefined, 'a completed booking has no loss');
const failedLoss = await marketDemand(async () => { throw new Error('history down'); });
assert.equal(failedLoss.code, 200, 'the screen still loads');
assert.ok(failedLoss.body.warnings.some(w => /could not be read/.test(w)), 'an unreadable history is a warning, never a guess');
assert.equal(failedLoss.body.summaryRows.bookings.find(row => row.bookingId === 'lost1').loss, undefined);

// The map panel tags a lost booking with why and names the Easer.
const ctx = vm.createContext({ window: {}, document: { getElementById: () => null } });
vm.runInContext(read('owner/assets/market-demand-map.js'), ctx);
const market = { marketKey: 'houston', marketLabel: 'Houston area', activationStatus: 'LIMITED COVERAGE', requestCount: 1, bookedCount: 1, unbookedCount: 0,
  manualDispatchCount: 0, potentialRevenue: null, demandRows: [lostSignal], outcomeGroups: groupDemandOutcomes([lostSignal]), supplyRows: { all: [], approved: [], ready: [], online: [], pending: [], waitlist: [] }, point: null };
const html = ctx.window.OwnerMarketDemand._cityHtml(market, { supplyAvailable: true, waitlistAvailable: true, sourceStatus: {} });
assert.match(html, /<span class="c-pill c-pill--bad">Easer dropped it<\/span>/);
assert.match(html, /Phil P\. cancelled after accepting\./);
const notEaser = { ...lostSignal, loss: { cause: 'payment_failed', label: 'Card payment failed', detail: null, easerCaused: false, easers: [] } };
notEaser.tag = demandRowTag(notEaser);
assert.match(ctx.window.OwnerMarketDemand._cityHtml({ ...market, demandRows: [notEaser], outcomeGroups: groupDemandOutcomes([notEaser]) }, { sourceStatus: {} }), /<span class="c-pill c-pill--info">Card payment failed<\/span>/);

// The Easer record lists the lost jobs the Easer is named in.
const reliabilityApi = read('api/owner/easer-reliability.js');
assert.match(reliabilityApi, /lostJobs = await loadEaserLostJobs\(sb, easerId, \{ sinceIso: reliabilityWindowStartIso\(\) \}\)/);
const page = read('owner/index.html');
assert.match(page, /function easerLostJobsHtml\(data\)/);
assert.match(page, /Lost jobs could not be read\. This is not a count of zero\./);
assert.match(page, /\+ easerLostJobsHtml\(data\);/);

console.log('PASS booking loss cause: Easer drops, lapsed assignments and no-shows named; owner account and waiting assignments never blamed; Market Demand tags and the Easer record list them');

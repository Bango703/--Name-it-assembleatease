#!/usr/bin/env node
// Job boost (owner, 2026-11-21, AAE-WEIDRMMJRZ): the owner can add pay to a job
// BEFORE anyone accepts it, the offer shows it, it stays with the job, and it is
// capped where the platform would start losing money on that job. The customer's
// price never changes. Runs the real bonus endpoint with its imports replaced by
// local fakes (no database, no email, no network).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  EASER_BONUS_POLICY, EASER_BONUS_REASON_KINDS, DISPATCH_OFFER_STATUS, computeBookingSplitFromSnapshot, easerBonusCents, easerPayoutDueCents, maxEaserBonusCents,
} from '../api/_source-of-truth.js';
import { splitBoostByShares } from '../api/booking/_crew.js';
import { crewPayable } from '../api/booking/_completion-split.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log(`  ok  ${name}`); }

// The real job: $383.21 charged, $29.21 tax, Easer split $247.80, no Easer yet.
const houston = { id: 'b1', ref: 'AAE-WEIDRMMJRZ', service: 'Outdoor & Playsets', status: 'confirmed', total_price: 38321, tax_amount: 2921, payout_status: 'pending', easer_bonus_cents: 0, assembler_id: null };

await check('the cap is what the platform keeps after tax, the Stripe fee and the Easer split', () => {
  // 38321 - 2921 tax - (round(38321*0.029)+30 = 1141) Stripe - 24780 split = 9479
  assert.equal(maxEaserBonusCents(houston), 9479);
  assert.equal(maxEaserBonusCents({ ...houston, stripe_fee: 1200 }), 9420, 'a recorded Stripe fee wins over the estimate');
  assert.equal(maxEaserBonusCents({ ...houston, easer_reimbursement_cents: 2000 }), 7479, 'a reimbursement uses up margin too');
  assert.equal(maxEaserBonusCents({ ...houston, total_price: 0, tax_amount: 0 }), 0, 'an unpriced job carries no bonus');
  assert.ok(maxEaserBonusCents({ ...houston, assembler_due: 36000 }) >= 0, 'never negative');
  assert.equal(EASER_BONUS_POLICY.minPlatformNetCents, 0);
  assert.deepEqual([...EASER_BONUS_POLICY.statuses], ['confirmed', 'en_route', 'arrived', 'in_progress', 'completed']);
});
await check('the bonus is paid with the job and void on a cancellation', () => {
  assert.equal(easerBonusCents({ easer_bonus_cents: 4000 }), 4000);
  assert.equal(easerBonusCents({ easer_bonus_cents: -5 }), 0);
  assert.equal(easerPayoutDueCents({ status: 'completed', assembler_due: 24780, easer_bonus_cents: 4000 }), 28780);
  assert.equal(easerPayoutDueCents({ status: 'cancelled', cancellation_easer_due_cents: 0, easer_bonus_cents: 4000 }), 0);
});

// ── The real endpoint ───────────────────────────────────────────────────────
async function loadHandler(deps) {
  const source = read('api/owner/easer-bonus.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace('export default async function handler', 'async function handler');
  return vm.runInNewContext(`${source}\nhandler`, { ...deps, console: { error() {} } }, { filename: 'easer-bonus.js' });
}
async function call(booking, body, { method = 'POST', query = {}, offers = [], timeline = [], crew = [], crewError = null, routeReady = false } = {}) {
  const updates = [];
  const emails = [];
  const audits = [];
  const pushes = [];
  const offerFilters = [];
  const sb = {
    from(table) {
      if (table === 'profiles') {
        return { select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: { email: 'phil@example.com', full_name: 'Phil Hawkins' }, error: null }) }),
          in: async (_col, ids) => ({ data: ids.map(id => ({ id, email: `${id}@example.com`, full_name: `Easer ${id}` })), error: null }),
        }) };
      }
      if (table === 'activity_logs') {
        // The newest easer_bonus_set event, as the quote reads it.
        const q = { select() { return q; }, eq() { return q; }, order() { return q; }, limit: async () => ({ data: timeline.slice(0, 1), error: null }) };
        return q;
      }
      if (table === 'dispatch_offers') {
        const q = {
          select() { return q; },
          eq(col, val) { offerFilters.push([col, val]); return q; },
          gt: async (col) => { offerFilters.push([col, 'gt']); return { data: offers, error: null }; },
        };
        return q;
      }
      assert.equal(table, 'bookings');
      const q = {
        select() { return q; }, eq() { return q; }, not() { return q; },
        maybeSingle: async () => ({ data: booking ? { ...booking } : null, error: null }),
        update(values) { updates.push(values); return { eq: () => ({ not: async () => ({ error: null }) }) }; },
      };
      return q;
    },
  };
  const handler = await loadHandler({
    getSupabase: () => sb,
    verifyOwner: () => true,
    sendEmail: async (args) => { emails.push(args); return { ok: true }; },
    ownerEmail: () => 'owner@example.com',
    esc: (v) => String(v ?? ''),
    logActivity: async () => {},
    writeFinancialAudit: async (_sb, args) => { audits.push(args); },
    sendPushToUser: async (userId, payload, meta) => { pushes.push({ userId, payload, meta }); return { ok: true }; },
    EASER_BONUS_POLICY, EASER_BONUS_REASON_KINDS, DISPATCH_OFFER_STATUS, computeBookingSplitFromSnapshot, maxEaserBonusCents,
    CREW_ROLE: { LEAD: 'lead', HELPER: 'helper' },
    // Migration 151 (per-pro payouts): recorded only when the test says so.
    crewPayoutRouteReady: async () => routeReady,
    splitBoostByShares, crewPayable,
    loadCrew: async (ids, opts) => {
      assert.equal(opts?.strict, true, 'the boost reads the crew strictly');
      if (crewError) throw crewError;
      return new Map(ids.map(id => [id, crew]));
    },
  });
  const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ method, headers: {}, body, query }, res);
  return { res, updates, emails, audits, pushes, offerFilters };
}

await check('a bonus can be set on a confirmed job nobody has accepted, and no Easer is emailed', async () => {
  const { res, updates, emails, audits } = await call(houston, { bookingId: 'b1', amountCents: 4000, reason: 'Hard-to-fill playset job', reasonKind: 'price' });
  assert.equal(res.statusCode, 200);
  assert.equal(updates[0].easer_bonus_cents, 4000);
  assert.equal(res.body.baseDueCents, 24780, 'the split the job pays, before anyone is assigned');
  assert.equal(res.body.totalDueCents, 28780);
  assert.equal(res.body.stage, 'before_acceptance');
  assert.equal(res.body.platformNetAfterCents, 5479);
  assert.equal(res.body.hasEaser, false);
  assert.equal(emails.length, 0, 'nobody to email yet; the offer carries it');
  assert.equal(audits[0].metadata.fundedBy, 'platform_margin');
  assert.equal(audits[0].metadata.stage, 'before_acceptance');
});
await check('more than the job can carry is refused with the real limit', async () => {
  const { res, updates } = await call(houston, { bookingId: 'b1', amountCents: 9500, reason: 'too much', reasonKind: 'price' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'BONUS_ABOVE_MARGIN');
  assert.equal(res.body.maxBonusCents, 9479);
  assert.match(res.body.error, /\$94\.79/);
  assert.equal(updates.length, 0);
});
await check('an assigned Easer is told; a paid payout, an unpaid booking or a cancelled job are refused', async () => {
  let r = await call({ ...houston, assembler_id: 'e1', assembler_name: 'Phil Hawkins', assembler_due: 24780 }, { bookingId: 'b1', amountCents: 3000, reason: 'Thanks for taking it', reasonKind: 'price' });
  assert.equal(r.res.statusCode, 200);
  assert.equal(r.emails.length, 1);
  assert.equal(r.emails[0].meta.notificationType, 'easer_bonus_added');
  r = await call({ ...houston, status: 'completed', assembler_id: 'e1', payout_status: 'paid' }, { bookingId: 'b1', amountCents: 3000, reason: 'late', reasonKind: 'price' });
  assert.equal(r.res.body.code, 'PAYOUT_ALREADY_SENT');
  for (const status of ['pending', 'cancelled', 'declined', 'refunded']) {
    r = await call({ ...houston, status }, { bookingId: 'b1', amountCents: 3000, reason: 'nope', reasonKind: 'price' });
    assert.equal(r.res.body.code, 'NOT_ELIGIBLE', status);
  }
  r = await call({ ...houston, status: 'completed', assembler_id: null }, { bookingId: 'b1', amountCents: 3000, reason: 'nobody', reasonKind: 'price' });
  assert.equal(r.res.body.code, 'NO_EASER');
  r = await call(houston, { bookingId: 'b1', amountCents: 3000, reason: '' });
  assert.equal(r.res.body.code, 'BONUS_REASON_REQUIRED');
});

await check('a bonus records its kind, timing or price, from the source of truth', async () => {
  assert.deepEqual(EASER_BONUS_REASON_KINDS.map(k => k.code), ['timing', 'price']);
  let r = await call(houston, { bookingId: 'b1', amountCents: 3000, reason: 'Short notice' });
  assert.equal(r.res.statusCode, 400);
  assert.equal(r.res.body.code, 'BONUS_KIND_REQUIRED');
  assert.equal(r.updates.length, 0, 'nothing is written without a kind');
  r = await call(houston, { bookingId: 'b1', amountCents: 3000, reason: 'Short notice', reasonKind: 'hourly' });
  assert.equal(r.res.body.code, 'BONUS_KIND_REQUIRED', 'only a listed kind is accepted');
  r = await call(houston, { bookingId: 'b1', amountCents: 3000, reason: 'Short notice', reasonKind: 'timing' });
  assert.equal(r.res.statusCode, 200);
  assert.equal(r.audits[0].metadata.boostKind, 'timing', 'the kind is in the financial audit');
  assert.equal(r.res.body.boostKind, 'timing');
  r = await call({ ...houston, easer_bonus_cents: 3000 }, { bookingId: 'b1', amountCents: 0, reason: '' });
  assert.equal(r.res.statusCode, 200, 'removing a bonus needs no kind');
  assert.equal(r.audits[0].metadata.boostKind, null);
  r = await call(houston, null, { method: 'GET', query: { bookingId: 'b1' } });
  assert.deepEqual(r.res.body.reasonKinds.map(k => k.code), ['timing', 'price'], 'the editor reads the kinds from the server');
  assert.equal(r.res.body.boostKind, null, 'no bonus: no kind');
  r = await call({ ...houston, easer_bonus_cents: 3000 }, null, { method: 'GET', query: { bookingId: 'b1' }, timeline: [{ metadata: { boostKind: 'price' } }] });
  assert.equal(r.res.body.boostKind, 'price', 'an existing bonus comes back with the kind it was saved with');
  r = await call({ ...houston, easer_bonus_cents: 3000 }, null, { method: 'GET', query: { bookingId: 'b1' }, timeline: [{ metadata: { boostKind: 'hourly' } }] });
  assert.equal(r.res.body.boostKind, null, 'an unknown stored kind is not echoed');
  const owner = read('owner/index.html');
  assert.match(owner, /\(q\.reasonKinds \|\| \[\]\)\.map\(/, 'the dashboard renders the server list');
  assert.match(owner, /q\.boostKind === k\.code \? ' selected' : ''/, 'editing a bonus preselects its saved kind');
  assert.match(owner, /reasonKind: c > 0 \? kindEl\.value : null/);
});
await check('the dashboard can read the numbers before saving anything', async () => {
  let r = await call({ ...houston, easer_bonus_cents: 2000, easer_bonus_reason: 'Long drive' }, null, { method: 'GET', query: { bookingId: 'b1' } });
  assert.equal(r.res.statusCode, 200);
  assert.equal(r.res.body.canSet, true);
  assert.equal(r.res.body.baseDueCents, 24780);
  assert.equal(r.res.body.bonusCents, 2000);
  assert.equal(r.res.body.totalDueCents, 26780);
  assert.equal(r.res.body.maxBonusCents, 9479, 'the same cap the save enforces');
  assert.equal(r.res.body.platformNetAfterCents, 7479);
  assert.equal(r.res.body.reason, 'Long drive');
  assert.equal(r.updates.length, 0, 'a read writes nothing');
  assert.equal(r.pushes.length + r.emails.length + r.audits.length, 0, 'a read tells nobody');
  r = await call({ ...houston, status: 'cancelled' }, null, { method: 'GET', query: { bookingId: 'b1' } });
  assert.equal(r.res.body.canSet, false);
  assert.match(r.res.body.blockedReason, /not on one that is cancelled/);
  assert.equal(r.res.body.maxBonusCents, null);
  r = await call(houston, null, { method: 'GET', query: {} });
  assert.equal(r.res.statusCode, 400);
});
await check('a raise reaches every Easer holding an open offer, with the new pay', async () => {
  const offers = [{ easer_id: 'e7', expires_at: '2099-01-01' }, { easer_id: 'e8', expires_at: '2099-01-01' }, { easer_id: 'e7', expires_at: '2099-01-01' }];
  const r = await call({ ...houston, date: '2026-12-11', time: '8:00 AM', service_city: 'Crawford' }, { bookingId: 'b1', amountCents: 4000, reason: 'Hard-to-fill job', reasonKind: 'price' }, { offers });
  assert.equal(r.res.statusCode, 200);
  assert.equal(r.res.body.offerHoldersNotified, 2, 'one notice per Easer, not per offer row');
  assert.deepEqual(r.pushes.map(p => p.userId), ['e7', 'e8']);
  assert.match(r.pushes[0].payload.body, /now \$287\.80 estimated earnings/);
  assert.equal(r.pushes[0].payload.url, 'https://www.assembleatease.com/assembler/my-assignments?offer=b1');
  assert.equal(r.pushes[0].meta.notificationType, 'offer_pay_raised');
  assert.equal(r.emails.length, 2);
  assert.equal(r.emails[0].subject, 'Pay raised to $287.80: Outdoor & Playsets (AAE-WEIDRMMJRZ)');
  assert.equal(r.emails[0].meta.notificationType, 'offer_pay_raised');
  assert.ok(r.offerFilters.some(([c, v]) => c === 'offer_status' && v === DISPATCH_OFFER_STATUS.SENT), 'only offers still open');
  assert.ok(r.offerFilters.some(([c, v]) => c === 'expires_at' && v === 'gt'), 'only offers not yet expired');
});
await check('a lower bonus, or a job someone already holds, sends no offer notice', async () => {
  const offers = [{ easer_id: 'e7', expires_at: '2099-01-01' }];
  let r = await call({ ...houston, easer_bonus_cents: 5000 }, { bookingId: 'b1', amountCents: 3000, reason: 'Trimmed', reasonKind: 'price' }, { offers });
  assert.equal(r.res.body.offerHoldersNotified, 0);
  assert.equal(r.pushes.length, 0);
  r = await call({ ...houston, assembler_id: 'e1', assembler_name: 'Phil Hawkins', assembler_due: 24780 }, { bookingId: 'b1', amountCents: 3000, reason: 'Thanks', reasonKind: 'price' }, { offers });
  assert.equal(r.res.body.offerHoldersNotified, 0);
  assert.equal(r.pushes.length, 0);
  assert.equal(r.emails.length, 1, 'only the assigned Easer');
});

// ── Every place an Easer sees pay shows it ──────────────────────────────────
await check('offers (push, text, email), the Easer app and the assignment email include the bonus', () => {
  const dispatch = read('api/booking/_dispatch-internal.js');
  assert.match(dispatch, /\}\)\.assemblerDueCents \+ easerBonusCents\(booking\)/, 'push and text');
  assert.match(dispatch, /' \(includes a \$' \+ \(bonusCents \/ 100\)\.toFixed\(2\) \+ ' bonus\)'/, 'offer email');
  const mine = read('api/booking/my-assignments.js');
  assert.match(mine, /const estimateDue = split\.assemblerDueCents \+ sdBonus \+ jobBonus;/);
  assert.match(mine, /if \(jobBonus > 0\) b\._bonus_cents = jobBonus;/);
  assert.match(read('api/booking/assign.js'), /feeSnapshot\.estimatedDueCents \+ easerBonusCents\(booking\)/);
  assert.match(read('assembler/my-assignments.html'), /'Includes a ' \+ formatMoneyCents\(b\._bonus_cents\) \+ ' bonus'/);
  assert.match(read('assembler/index.html'), /pay \+= ' incl\. ' \+ fmtPay\(b\._bonus_cents\) \+ ' bonus'/);
});
await check('the owner can set it on any confirmed job, and the customer price is untouched', () => {
  const owner = read('owner/index.html');
  assert.match(owner, /field\('Bonus Pay', \['confirmed','en_route','arrived','in_progress','completed'\]\.indexOf\(b\.status\) === -1/);
  assert.match(owner, /It shows on the offer to whoever takes the job\./);
  // Owner, 2026-12-10: "i dont see where i can add bonus pay". It lives where the
  // job is staffed, reads the server's numbers before saving, and never uses a
  // browser prompt.
  assert.match(owner, /<div id="assign-pay"/, 'Easer pay sits in the Assign section');
  const assignFn = owner.slice(owner.indexOf('function renderAssignSection(b)'), owner.indexOf('function renderAssignSection(b)') + 4000);
  assert.match(assignFn, /section\.style\.display = '';\n\s*renderAssignPay\(b\);/, 'rendered whenever the Assign section is shown');
  assert.match(owner, /fetch\('\/api\/owner\/easer-bonus\?bookingId=' \+ encodeURIComponent\(bookingId\)/, 'the preview uses the server quote');
  const editor = owner.slice(owner.indexOf('var bonusQuoteSeq = 0;'), owner.indexOf('window.setEaserBonus = function'));
  assert.ok(editor.length > 1000, 'the bonus editor block exists');
  assert.doesNotMatch(editor, /prompt\(/, 'no browser prompt for money');
  const api = read('api/owner/easer-bonus.js');
  assert.doesNotMatch(api, /total_price:\s/, 'the bonus never writes the customer price');
  assert.doesNotMatch(api, /assembler_due:\s/, 'the split stays a pure function of what the customer paid');
  assert.match(api, /if \(req\.method === 'GET'\) return quote\(req, res\);/);
});

await check('a job with a helper takes no boost, and a failed crew read refuses rather than guesses', async () => {
  const held = { ...houston, assembler_id: 'lead-1' };
  const helper = [{ easer_id: 'lead-1', role: 'lead', payout_status: 'owed' }, { easer_id: 'helper-1', role: 'helper', payout_status: 'owed' }];
  const refused = await call(held, { bookingId: 'b1', amountCents: 4000, reason: 'Hard-to-fill', reasonKind: 'price' }, { crew: helper });
  assert.equal(refused.res.statusCode, 409);
  assert.equal(refused.res.body.code, 'CREW_BOOST_NOT_AVAILABLE');
  assert.equal(refused.updates.length, 0, 'nothing is written');
  const unread = await call(held, { bookingId: 'b1', amountCents: 4000, reason: 'Hard-to-fill', reasonKind: 'price' }, { crewError: new Error('db down') });
  assert.equal(unread.res.statusCode, 503);
  assert.equal(unread.res.body.code, 'CREW_UNAVAILABLE');
  assert.equal(unread.updates.length, 0);
  const solo = await call(held, { bookingId: 'b1', amountCents: 4000, reason: 'Hard-to-fill', reasonKind: 'price' }, { crew: [{ easer_id: 'lead-1', role: 'lead', payout_status: 'owed' }] });
  assert.equal(solo.res.statusCode, 200, 'a lead row alone is not a crew');
});
await check('with migration 151 a crew job takes a boost, split by pay, and each pro is told their own part', async () => {
  const held = { ...houston, assembler_id: 'lead-1', status: 'confirmed', assembler_due: null };
  const crew = [
    { easer_id: 'lead-1', role: 'lead', due_cents: 20000, payout_status: 'owed' },
    { easer_id: 'helper-1', role: 'helper', due_cents: 10000, payout_status: 'owed' },
  ];
  const ok = await call(held, { bookingId: 'b1', amountCents: 3000, reason: 'Hard-to-fill', reasonKind: 'price' }, { crew, routeReady: true });
  assert.equal(ok.res.statusCode, 200, JSON.stringify(ok.res.body));
  // JSON: the handler runs in its own vm realm.
  assert.deepEqual(JSON.parse(JSON.stringify(ok.res.body.crewSplit)), [
    { easerId: 'lead-1', role: 'lead', bonusCents: 2000 },
    { easerId: 'helper-1', role: 'helper', bonusCents: 1000 },
  ], 'two thirds and one third, as the pay');
  assert.equal(ok.emails.length, 2, 'each pro is told once');
  assert.match(ok.emails[0].subject, /\$20\.00 bonus/);
  assert.match(ok.emails[1].subject, /\$10\.00 bonus/);
  assert.ok(ok.emails.every(e => !/\$30\.00 bonus/.test(e.subject)), 'never the whole boost to one pro');
  const partial = await call({ ...held, status: 'completed', payout_status: 'partial' }, { bookingId: 'b1', amountCents: 3000, reason: 'Hard-to-fill', reasonKind: 'price' }, { crew, routeReady: true });
  assert.equal(partial.res.statusCode, 409, 'a crew job with a pro already paid keeps its boost');
  assert.equal(partial.res.body.code, 'PAYOUT_ALREADY_SENT');
});
console.log(`job boost: ${passed} checks passed`);

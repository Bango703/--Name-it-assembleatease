#!/usr/bin/env node
// A customer who turns off "Project ideas and news" (customer_updates) gets no
// marketing email from any sender, and an Easer who turns off Easer updates
// the same. sendEmail() (api/_email.js) is the one place that decides it, for
// every caller: follow-ups, broadcasts, rebook invites, review requests and the
// engagement notes all go through it.
//
// This guard runs the real sendEmail against an in-memory database and holds:
//   1. an opted-out customer gets no marketing email of any type, and nothing
//      is claimed in notification_log or sent to the provider
//   2. transactional mail (a booking email, the care check-in) still goes
//   3. turning the category back on, or turning off another category, does not
//      stop marketing email
//   4. an Easer is held by easer_updates, never by a customer category
//   5. an unreadable preference list refuses the send; a missing table
//      (before migration 147) does not
//   6. the full opt-out list still wins, and both checks run before any claim
// Invented people only; the .test domain is reserved and never delivers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { timingSafeEqual, createHmac, randomBytes } from 'node:crypto';
import { createFakeSupabase } from './lib/fake-supabase.mjs';

process.env.UNSUBSCRIBE_SECRET = 'marketing-category-optout-test-secret';
process.env.RESEND_API_KEY = 'offline-fixture';
process.env.SENTRY_DSN = 'off';
globalThis.fetch = async () => { throw new Error('network is off in this test'); };

const { prepareNotification, settleNotification } = await import('../api/_notification-policy.js');
const { unsubscribeUrl, broadcastFooter, normalizeEmail } = await import('../api/_broadcast.js');
const { marketingCategoryOptOut, PREFERENCE_CATEGORIES } = await import('../api/_email-preferences.js');
const { isMarketingNotificationType } = await import('../api/_email.js');

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const emailSource = read('api/_email.js');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const DANA = 'dana@inbox.test';
const MARCUS = 'marcus@inbox.test';
const ago = days => new Date(Date.now() - days * 86400000).toISOString();

// The real sendEmail, with its imports handed in and the database and the
// provider replaced. The reservation answers "skipped", so reaching it is the
// proof that the opt-out checks let the email through.
async function harness(tables = {}, options = {}) {
  const rpcCalls = [];
  const requests = [];
  const db = createFakeSupabase({
    tables: { contact_blocks: [], email_suppressions: [], email_preferences: [], notification_log: [], operational_events: [], ...tables },
    rpc: {
      reserve_notification_send_v1: args => { rpcCalls.push(args); return { data: { action: 'skipped', reason: 'reached the reservation' }, error: null }; },
    },
    ...options,
  });
  const source = emailSource.replace(/^import [\s\S]*?from '[^']+';\n/gm, '').replace(/^export /gm, '');
  assert.doesNotMatch(source, /^import /m, 'every import is handed in');
  const names = ['timingSafeEqual', 'getSupabase', 'prepareNotification', 'settleNotification', 'unsubscribeUrl', 'broadcastFooter',
    'normalizeSuppressionEmail', 'createHmac', 'randomBytes', 'checkContactBlock', 'recordBlockedAttempt', 'marketingCategoryOptOut', 'fetch'];
  const sendEmail = await new AsyncFunction(...names, `${source}\nreturn sendEmail;`)(
    timingSafeEqual, () => db, prepareNotification, settleNotification, unsubscribeUrl, broadcastFooter,
    normalizeEmail, createHmac, randomBytes, async () => ({ blocked: false }), async () => {}, marketingCategoryOptOut,
    async (url, init) => { requests.push({ url, init }); return { ok: true, json: async () => ({ id: 'provider' }) }; },
  );
  const send = (to, notificationType, recipientType = 'customer') => sendEmail({
    to, subject: `A note for ${notificationType}`, html: '<p>Hello</p>', meta: { notificationType, recipientType },
  });
  return { db, send, rpcCalls, requests };
}

const MARKETING = ['followup', 'broadcast', 'announcement', 'customer_rebook_invite', 'review_request', 'waitlist_invite', 'customer_seasonal', 'customer_win_back'];
for (const type of MARKETING) assert.ok(isMarketingNotificationType(type), `${type} is marketing`);
const TRANSACTIONAL = ['booking_confirmation', 'customer_care_check_in', 'customer_assemblecash_expiring'];
for (const type of TRANSACTIONAL) assert.ok(!isMarketingNotificationType(type), `${type} is not marketing`);

const optedOut = (email, category, extra = {}) => ({ email, category, opted_out_at: ago(3), source: 'one_click', ...extra });

// 1. An opted-out customer gets no marketing email from any sender.
{
  const h = await harness({ email_preferences: [optedOut(DANA, 'customer_updates')] });
  for (const type of MARKETING) {
    const result = await h.send('Dana@Inbox.test', type);
    assert.deepEqual(result, { ok: true, suppressed: true, reason: 'unsubscribed', category: 'customer_updates', notificationType: type }, type);
  }
  assert.equal(h.rpcCalls.length, 0, 'nothing is claimed in notification_log');
  assert.equal(h.requests.length, 0, 'nothing reaches the provider');
  assert.equal(h.db.db.notification_log.length, 0);

  // 2. Transactional mail still goes.
  for (const type of TRANSACTIONAL) {
    const result = await h.send(DANA, type);
    assert.equal(result.suppressed, undefined, `${type} is not held by a marketing opt-out`);
  }
  assert.equal(h.rpcCalls.length, TRANSACTIONAL.length, 'each transactional email reaches the reservation');
}

// 3. Turned back on, or another category turned off: marketing email goes.
{
  const h = await harness({ email_preferences: [optedOut(DANA, 'customer_updates', { opted_out_at: null }), optedOut(DANA, 'customer_reminders')] });
  const result = await h.send(DANA, 'broadcast');
  assert.equal(result.suppressed, undefined, 'customer_updates back on, customer_reminders off: the broadcast goes');
  assert.equal(h.rpcCalls.length, 1);
  assert.equal((await h.send(MARCUS, 'followup')).suppressed, undefined, 'another address is not held');
}

// 4. An Easer is held by easer_updates, never by a customer category.
{
  const h = await harness({ email_preferences: [optedOut(MARCUS, 'easer_updates'), optedOut(DANA, 'customer_updates')] });
  assert.deepEqual(await h.send(MARCUS, 'broadcast', 'easer'), { ok: true, suppressed: true, reason: 'unsubscribed', category: 'easer_updates', notificationType: 'broadcast' });
  const other = await harness({ email_preferences: [optedOut(MARCUS, 'customer_updates')] });
  assert.equal((await other.send(MARCUS, 'broadcast', 'easer')).suppressed, undefined, 'a customer category does not hold an Easer');
  assert.equal(other.rpcCalls.length, 1);
  assert.equal(PREFERENCE_CATEGORIES.customer_updates.label, 'Project ideas and news', 'the label names everything it turns off');
}

// 5. An unreadable list refuses; a missing table does not.
{
  const h = await harness({}, { failOn: { email_preferences: { select: { code: '57014', message: 'canceling statement due to statement timeout' } } } });
  const result = await h.send(DANA, 'followup');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Could not verify the opt-out list. Nothing was sent.');
  assert.equal(h.rpcCalls.length + h.requests.length, 0, 'nothing claimed or sent on an unreadable list');
  assert.equal((await h.send(DANA, 'booking_confirmation')).suppressed, undefined, 'a booking email never reads the list');
  assert.equal(h.rpcCalls.length, 1);

  const before147 = await harness({}, { failOn: { email_preferences: { select: { code: '42P01', message: 'relation "email_preferences" does not exist' } } } });
  assert.equal((await before147.send(DANA, 'followup')).suppressed, undefined, 'before migration 147 there is no category to honour');
  assert.equal(before147.rpcCalls.length, 1);
}

// 6. The full opt-out list still wins, and both checks run before any claim.
{
  const h = await harness({ email_suppressions: [{ email: DANA, reason: 'unsubscribe', source: 'one_click' }] });
  assert.deepEqual(await h.send(DANA, 'followup'), { ok: true, suppressed: true, reason: 'unsubscribed', notificationType: 'followup' });
  assert.equal(h.rpcCalls.length, 0);
  const suppressionAt = emailSource.indexOf(".from('email_suppressions')");
  const categoryAt = emailSource.indexOf('await marketingCategoryOptOut(sb, recipientEmail, recipientType)');
  const claimAt = emailSource.indexOf('await prepareNotification(');
  assert.ok(suppressionAt > 0 && categoryAt > suppressionAt, 'the category check follows the full opt-out list');
  assert.ok(categoryAt < claimAt, 'and runs before anything is claimed');
  assert.ok(categoryAt < emailSource.indexOf("fetch('https://api.resend.com/emails'"), 'and before the provider call');
}

// Wired into the regression gate.
const pkg = JSON.parse(read('package.json'));
assert.ok(pkg.scripts['test:launch:recent'].includes('node scripts/test-marketing-category-optout.mjs'), 'this guard runs in test:launch:recent');

console.log('marketing category opt-out: PASS (an opted-out customer gets no marketing email from any sender and nothing is claimed; transactional mail still goes; back on or another category does not hold; an Easer is held by easer_updates only; an unreadable list refuses, a missing table does not; the full opt-out list wins; both checks run before any claim)');

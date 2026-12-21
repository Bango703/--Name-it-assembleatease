#!/usr/bin/env node
// The owner's block list for senders (owner, 2026-12-17: "i need to block this
// email from sending any case or recieving any information").
//
// Holds shut:
//   1. One module (api/_contact-blocks.js) owns the rule: normalisation (case,
//      +tags), exact and parent-domain matches, refusal of shared providers,
//      our own domain and the owner address, and the owner is never blocked.
//   2. It fails OPEN: a missing table, a refused read, a thrown error or a
//      timeout means nobody is blocked. The 60-second cache is per client and
//      is dropped when a block is added or removed.
//   3. A blocked contact form creates no case, sends no email, reaches no CRM,
//      and answers exactly like a normal success.
//   4. sendEmail to a blocked address makes no provider call, writes no log row
//      and answers suppressed/blocked; owner mail is never checked.
//   5. The other inbound doors check before they write, the partner inbox
//      checks before the AI sees a word, outreach checks before it sends, and
//      the booking/payment flow is not gated.
//   6. The owner API needs the owner, closes only open contact-form cases with
//      no booking, warns about bookings, refuses duplicates, and unblocks.
//   7. The dashboard uses inline confirms, escapes stored values and uses
//      console tokens only.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  CONTACT_BLOCK_CACHE_MS, CONTACT_BLOCK_EVENT, PUBLIC_EMAIL_PROVIDERS, _resetContactBlocksForTests,
  addContactBlock, blockOptionsFor, checkContactBlock, invalidateContactBlocks, loadContactBlocks,
  matchContactBlock, normalizeContactEmail, parseBlockTarget, recordBlockedAttempt, removeContactBlock,
} from '../api/_contact-blocks.js';
import * as operationCases from '../api/_operation-cases.js';
import { prepareNotification, settleNotification } from '../api/_notification-policy.js';
import { createContactBlocksHandler } from '../api/owner/contact-blocks.js';
import { createQuoteLeadHandler } from '../api/booking/quote-lead.js';
import { handleInbound } from '../api/cron/partner-inbox.js';
import { assessAndRecordIntakeRisk, intakeRiskEnabled, riskSummaryLine } from '../api/_intake-risk.js';
import { EMAIL_SIGN_OFF_SLOT } from '../api/_email.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8').replace(/\r\n/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`PASS  ${name}`); }

const OWNER = 'owner@personal-mail.example';
const quiet = { warn: console.warn };
console.warn = () => {}; // fail-open warnings are expected below

// ── A small in-memory Supabase ───────────────────────────────────────────────
function likeToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && i + 1 < pattern.length) { out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (c === '%') out += '.*';
    else if (c === '_') out += '.';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

function fakeDb(tables = {}, { failTables = {}, rpc } = {}) {
  const db = { tables, reads: {}, writes: [], rpcCalls: [] };
  db.from = (name) => {
    db.reads[name] = (db.reads[name] || 0) + 1;
    const t = tables[name] || (tables[name] = []);
    const st = { op: 'select', filters: [], payload: null, single: false, limit: null };
    const q = {
      select() { return q; },
      eq(c, v) { st.filters.push(r => r[c] === v); return q; },
      in(c, vs) { st.filters.push(r => vs.includes(r[c])); return q; },
      is(c, v) { st.filters.push(r => (r[c] ?? null) === v); return q; },
      ilike(c, p) { const re = likeToRegex(p); st.filters.push(r => re.test(String(r[c] ?? ''))); return q; },
      order() { return q; },
      limit(n) { st.limit = n; return q; },
      maybeSingle() { st.single = true; return q; },
      insert(p) { st.op = 'insert'; st.payload = p; return q; },
      delete() { st.op = 'delete'; return q; },
      update(p) { st.op = 'update'; st.payload = p; return q; },
      then(resolve, reject) {
        const run = () => {
          if (failTables[name]) return { data: null, error: failTables[name] };
          if (st.op === 'insert') {
            const rows = [].concat(st.payload).map(r => ({ id: randomUUID(), created_at: new Date().toISOString(), ...r }));
            if (name === 'contact_blocks' && rows.some(r => t.some(x => x.kind === r.kind && x.value === r.value))) {
              return { data: null, error: { code: '23505', message: 'duplicate key value' } };
            }
            t.push(...rows); db.writes.push([name, 'insert', rows]);
            return { data: st.single ? rows[0] : rows, error: null };
          }
          const rows = t.filter(r => st.filters.every(f => f(r)));
          if (st.op === 'delete') {
            for (const r of rows) t.splice(t.indexOf(r), 1);
            db.writes.push([name, 'delete', rows]);
            return { data: rows, error: null };
          }
          if (st.op === 'update') {
            rows.forEach(r => Object.assign(r, st.payload)); db.writes.push([name, 'update', st.payload]);
            return { data: rows, error: null };
          }
          const limited = st.limit != null ? rows.slice(0, st.limit) : rows;
          return { data: st.single ? (limited[0] || null) : limited, error: null };
        };
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return q;
  };
  db.rpc = async (name, args) => {
    db.rpcCalls.push([name, args]);
    if (rpc) return rpc(name, args, db);
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  };
  return db;
}

const block = (kind, value, extra = {}) => ({ id: randomUUID(), kind, value, reason: null, created_at: '2026-12-17T15:00:00Z', ...extra });

// ── 1. The rule ──────────────────────────────────────────────────────────────
await check('normalisation: trim, lowercase, +tag removed, mailto stripped', () => {
  assert.equal(normalizeContactEmail('  Joseph+Pitch@AutoMaxRevenue.COM '), 'joseph@automaxrevenue.com');
  assert.equal(normalizeContactEmail('mailto:JOSEPH@automaxrevenue.com'), 'joseph@automaxrevenue.com');
  assert.equal(normalizeContactEmail('not an email'), '');
  assert.equal(normalizeContactEmail(''), '');
  // Nothing before the +: the whole local part stays, so the domain still matches.
  assert.equal(normalizeContactEmail('+x@automaxrevenue.com'), '+x@automaxrevenue.com');
  // Zero-width and other invisible characters, and full-width letters, fold away.
  assert.equal(normalizeContactEmail('joseph@automaxrevenue.com\u200b'), 'joseph@automaxrevenue.com');
  assert.equal(normalizeContactEmail('jo\u200dseph@auto\u00admaxrevenue.com'), 'joseph@automaxrevenue.com');
  assert.equal(normalizeContactEmail('\ufeffJOSEPH@AUTOMAXREVENUE.COM'), 'joseph@automaxrevenue.com');
  assert.equal(normalizeContactEmail('\uff4a\uff4f\uff53\uff45\uff50\uff48@automaxrevenue.com'), 'joseph@automaxrevenue.com');
});

await check('evasion: an empty +tag local part or an invisible character never gets past a block', async () => {
  const list = [block('domain', 'automaxrevenue.com'), block('email', 'joseph@automaxrevenue.com')];
  const emailOnly = [block('email', 'joseph@automaxrevenue.com')];
  for (const sneaky of ['+x@automaxrevenue.com', '+@automaxrevenue.com', 'joseph@automaxrevenue.com\u200b', 'joseph@automaxrevenue\u200b.com', '\u200bjoseph@automaxrevenue.com']) {
    assert.ok(matchContactBlock(list, sneaky), `domain block covers ${JSON.stringify(sneaky)}`);
    _resetContactBlocksForTests();
    const db = fakeDb({ contact_blocks: list.map(r => ({ ...r })) });
    const verdict = await checkContactBlock(db, sneaky, { ownerAddress: OWNER });
    assert.equal(verdict.blocked, true, `checkContactBlock blocks ${JSON.stringify(sneaky)}`);
  }
  for (const sneaky of ['joseph@automaxrevenue.com\u200b', 'jo\u200bseph@automaxrevenue.com', 'Joseph+x@AutoMaxRevenue.com\ufeff']) {
    assert.equal(matchContactBlock(emailOnly, sneaky)?.kind, 'email', `address block covers ${JSON.stringify(sneaky)}`);
  }
  assert.equal(matchContactBlock(emailOnly, '+x@automaxrevenue.com'), null, 'a different mailbox is not the blocked address');
});

await check('parse: an address, a domain, a pasted URL; bad input refused in words', () => {
  assert.deepEqual(parseBlockTarget('Joseph+x@AutoMaxRevenue.com'), { kind: 'email', value: 'joseph@automaxrevenue.com' });
  assert.deepEqual(parseBlockTarget('AutoMaxRevenue.com'), { kind: 'domain', value: 'automaxrevenue.com' });
  assert.deepEqual(parseBlockTarget('@automaxrevenue.com'), { kind: 'domain', value: 'automaxrevenue.com' });
  assert.deepEqual(parseBlockTarget('https://www.automaxrevenue.com/pricing'), { kind: 'domain', value: 'automaxrevenue.com' });
  for (const bad of ['', '   ', 'com', 'joseph@', 'a@b', 'not a domain', 'x'.repeat(300) + '.com']) {
    assert.ok(parseBlockTarget(bad).error, `refused: ${bad.slice(0, 20)}`);
  }
});

await check('parse: shared providers refused as domains, allowed as single addresses', () => {
  for (const provider of PUBLIC_EMAIL_PROVIDERS) {
    assert.match(parseBlockTarget(provider).error || '', /shared email provider/, provider);
    assert.equal(parseBlockTarget(`someone@${provider}`).kind, 'email', provider);
  }
  assert.match(parseBlockTarget('mail.gmail.com').error, /shared email provider/);
  // The brief's 18, plus internet providers and country editions.
  for (const shared of ['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'zoho.com', 'yandex.com',
    'att.net', 'sbcglobal.net', 'bellsouth.net', 'comcast.net', 'verizon.net', 'cox.net', 'charter.net', 'earthlink.net',
    'yahoo.co.uk', 'yahoo.ca', 'hotmail.co.uk', 'outlook.es']) {
    assert.ok(PUBLIC_EMAIL_PROVIDERS.includes(shared), shared);
  }
  assert.equal(blockOptionsFor('x@sbcglobal.net').domain, null, 'no whole-domain choice for an internet provider');
  assert.equal(blockOptionsFor('x@sbcglobal.net').email.value, 'x@sbcglobal.net');
  // A public suffix is nobody's domain.
  for (const suffix of ['co.uk', 'com.au', 'gob.mx', 'org.uk', 'ac.jp']) {
    assert.match(parseBlockTarget(suffix).error || '', /public suffix/, suffix);
  }
  assert.deepEqual(parseBlockTarget('example.co.uk'), { kind: 'domain', value: 'example.co.uk' });
});

await check('parse: our own domain and the owner address refused in any form', () => {
  for (const ours of ['assembleatease.com', 'ASSEMBLEATEASE.COM', 'mail.assembleatease.com', 'service@assembleatease.com', 'Travis+x@AssembleAtEase.com']) {
    assert.ok(parseBlockTarget(ours, { ownerAddress: OWNER }).error, ours);
  }
  for (const owner of [OWNER, ' Owner@Personal-Mail.example ', 'owner+alerts@personal-mail.example']) {
    assert.match(parseBlockTarget(owner, { ownerAddress: OWNER }).error, /owner address/, owner);
  }
  assert.match(parseBlockTarget('personal-mail.example', { ownerAddress: OWNER }).error, /owner address/);
  const options = blockOptionsFor('Joseph@AutoMaxRevenue.com', { ownerAddress: OWNER });
  assert.deepEqual(options.email, { kind: 'email', value: 'joseph@automaxrevenue.com' });
  assert.deepEqual(options.domain, { kind: 'domain', value: 'automaxrevenue.com' });
  const gmail = blockOptionsFor('someone@gmail.com');
  assert.equal(gmail.domain, null);
  assert.match(gmail.domainRefusal, /shared email provider/);
  assert.ok(blockOptionsFor(OWNER, { ownerAddress: OWNER }).refusal);
});

await check('match: exact after normalisation, domain and every parent, never a look-alike', () => {
  const list = [block('email', 'joseph@automaxrevenue.com'), block('domain', 'spam.example')];
  assert.equal(matchContactBlock(list, 'JOSEPH+2@AutoMaxRevenue.com').kind, 'email');
  assert.equal(matchContactBlock(list, 'other@automaxrevenue.com'), null, 'an address block is only that address');
  assert.equal(matchContactBlock(list, 'anyone@spam.example').kind, 'domain');
  assert.equal(matchContactBlock(list, 'anyone@mail.eu.spam.example').value, 'spam.example', 'subdomains are covered');
  assert.equal(matchContactBlock(list, 'anyone@notspam.example'), null, 'a suffix that is not a parent domain is not covered');
  assert.equal(matchContactBlock([{ id: 9 }, { id: 1, kind: 'phone', value: 'x' }, null], 'a@b.example'), null, 'junk rows are ignored');
});

await check('match: the owner and our own domain are never blocked, even by a bad row', () => {
  const list = [block('email', OWNER), block('domain', 'assembleatease.com'), block('domain', 'personal-mail.example')];
  assert.equal(matchContactBlock(list, OWNER, { ownerAddress: OWNER }), null);
  assert.equal(matchContactBlock(list, 'Owner+x@Personal-Mail.example', { ownerAddress: OWNER }), null);
  assert.equal(matchContactBlock(list, 'service@assembleatease.com', { ownerAddress: OWNER }), null);
  assert.equal(matchContactBlock(list, 'someone-else@personal-mail.example', { ownerAddress: OWNER }).kind, 'domain');
});

// ── 2. Fail open, cache ──────────────────────────────────────────────────────
await check('fail open: missing table, refused read, thrown error, timeout, unbuildable client', async () => {
  _resetContactBlocksForTests();
  const missing = fakeDb({}, { failTables: { contact_blocks: { code: 'PGRST205', message: "Could not find the table 'public.contact_blocks'" } } });
  assert.deepEqual(await checkContactBlock(missing, 'joseph@automaxrevenue.com'), { blocked: false, match: null, checked: false });
  const refused = fakeDb({}, { failTables: { contact_blocks: { code: '57014', message: 'canceling statement' } } });
  assert.deepEqual(await checkContactBlock(refused, 'joseph@automaxrevenue.com'), { blocked: false, match: null, checked: false });
  const throwing = { from() { throw new Error('socket closed'); } };
  assert.equal((await checkContactBlock(throwing, 'joseph@automaxrevenue.com')).blocked, false);
  const hanging = { from: () => ({ select: () => ({ limit: () => new Promise(() => {}) }) }) };
  const started = Date.now();
  const slow = await checkContactBlock(hanging, 'joseph@automaxrevenue.com', { timeoutMs: 20 });
  assert.equal(slow.blocked, false); assert.equal(slow.checked, false);
  assert.ok(Date.now() - started < 1000, 'a slow list never holds the request');
  const getterThrows = () => { throw new Error('Missing SUPABASE_URL'); };
  assert.equal((await checkContactBlock(getterThrows, 'joseph@automaxrevenue.com')).blocked, false);
  assert.equal((await checkContactBlock(fakeDb(), 'not-an-address')).blocked, false);
});

await check('cache: one read per client per minute; add/remove drops it; clients never share', async () => {
  _resetContactBlocksForTests();
  let clock = 1_000_000;
  const now = () => clock;
  const db = fakeDb({ contact_blocks: [block('email', 'joseph@automaxrevenue.com')] });
  assert.equal((await checkContactBlock(db, 'joseph@automaxrevenue.com', { now })).blocked, true);
  assert.equal((await checkContactBlock(db, 'joseph@automaxrevenue.com', { now })).blocked, true);
  assert.equal(db.reads.contact_blocks, 1);
  db.tables.contact_blocks.length = 0;
  assert.equal((await checkContactBlock(db, 'joseph@automaxrevenue.com', { now })).blocked, true, 'cached within the minute');
  clock += CONTACT_BLOCK_CACHE_MS + 1;
  assert.equal((await checkContactBlock(db, 'joseph@automaxrevenue.com', { now })).blocked, false, 'expired after a minute');
  assert.equal(db.reads.contact_blocks, 2);
  const added = await addContactBlock(db, { target: 'automaxrevenue.com', ownerAddress: OWNER });
  assert.equal(added.ok, true);
  assert.equal((await checkContactBlock(db, 'sales@automaxrevenue.com', { now })).blocked, true, 'a new block applies at once');
  const removed = await removeContactBlock(db, added.block.id);
  assert.equal(removed.ok, true);
  assert.equal((await checkContactBlock(db, 'sales@automaxrevenue.com', { now })).blocked, false, 'an unblock applies at once');
  const other = fakeDb({ contact_blocks: [] });
  assert.equal((await checkContactBlock(other, 'joseph@automaxrevenue.com', { now })).blocked, false, 'another client has its own list');
  invalidateContactBlocks();
  assert.equal((await loadContactBlocks(fakeDb({ contact_blocks: [{ id: 9 }] }))).blocks.length, 0, 'rows without a kind and value are dropped');
});

await check('attempt record: block id, kind, channel, path; never the address; never throws', async () => {
  const db = fakeDb();
  const match = { id: 'block-1', kind: 'email', value: 'joseph@automaxrevenue.com' };
  const result = await recordBlockedAttempt(db, { match, channel: 'inbound', path: '/api/contact' });
  assert.equal(result.ok, true);
  const row = db.tables.operational_events[0];
  assert.equal(row.event_type, CONTACT_BLOCK_EVENT);
  assert.doesNotMatch(row.event_type, /(_failed|_failure|_error)$/, 'a blocked attempt is not paged to Sentry');
  assert.equal(row.status_code, 200);
  assert.equal(row.reason_detail, 'block-1');
  assert.equal(row.route, '/api/contact');
  assert.ok(row.request_id && row.method && row.actor_role);
  assert.deepEqual(row.payload, { block_id: 'block-1', kind: 'email', channel: 'inbound', path: '/api/contact' });
  assert.doesNotMatch(JSON.stringify(row), /automaxrevenue/, 'the address is never stored with the attempt');
  const broken = fakeDb({}, { failTables: { operational_events: { message: 'refused' } } });
  assert.equal((await recordBlockedAttempt(broken, { match, channel: 'outbound', path: 'email:x' })).ok, false);
  assert.equal((await recordBlockedAttempt({ from() { throw new Error('down'); } }, { match })).ok, false);
});

// ── 3. The contact form ──────────────────────────────────────────────────────
async function loadContactHandler(dependencies) {
  const source = read('api/contact.js')
    .replace(/^import [\s\S]*?from '[^']+';\n/gm, '')
    .replace('export default async function handler', 'async function handler')
    .replace(/^export function /gm, 'function ');
  assert.doesNotMatch(source, /^import /m);
  return new AsyncFunction(...Object.keys(dependencies), `${source}\nreturn handler;`)(...Object.values(dependencies));
}
const response = () => ({ statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

await check('contact form: a blocked sender opens no case, gets no email, reaches no CRM, sees a normal success', async () => {
  _resetContactBlocksForTests();
  process.env.HUBSPOT_ACCESS_TOKEN = 'offline';
  const calls = { cases: [], emails: [], hubspot: [], notes: [], events: [] };
  const db = fakeDb({ contact_blocks: [block('domain', 'automaxrevenue.com')] });
  let serial = 0;
  const handler = await loadContactHandler({
    getSupabase: () => db,
    upsertContact: async (c) => { calls.hubspot.push(c); return 'contact-1'; },
    addNote: async (n) => { calls.notes.push(n); },
    rateLimit: async () => true,
    sendEmail: async (m) => { calls.emails.push(m); return { ok: true, providerId: 'p' }; },
    ownerEmail: () => OWNER,
    esc: (v) => String(v ?? ''),
    EMAIL_SIGN_OFF_SLOT,
    checkContactBlock, recordBlockedAttempt,
    OPERATION_CASE_SOURCES: operationCases.OPERATION_CASE_SOURCES,
    OPERATION_CASE_TYPES: operationCases.OPERATION_CASE_TYPES,
    appendOperationCaseEvent: async (_sb, e) => { calls.events.push(e); },
    buildOperationCaseRef: () => `AAE-CS-LOCAL-${++serial}`,
    createOperationCase: async (_sb, input) => { calls.cases.push(input); return { id: 'case-1', case_ref: input.caseRef, status: 'open' }; },
    isMissingOperationCasesError: operationCases.isMissingOperationCasesError,
    operationCasePublicStatus: operationCases.operationCasePublicStatus,
    // The intake check runs for real, with DNS answered offline.
    assessAndRecordIntakeRisk: (sb, input, options) => assessAndRecordIntakeRisk(sb, input, { ...options, resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }] }),
    intakeRiskEnabled, riskSummaryLine,
  });
  const req = (email) => ({ method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' }, body: { name: 'Joseph Barnes', email, subject: 'AI phone answering', message: 'Never miss a call again with our AI receptionist.' } });

  const blocked = response();
  await handler(req('Joseph+1@AutoMaxRevenue.com'), blocked);
  assert.equal(blocked.statusCode, 200);
  assert.equal(calls.cases.length, 0, 'no case');
  assert.equal(calls.emails.length, 0, 'no email to the owner or the sender');
  assert.equal(calls.hubspot.length + calls.notes.length, 0, 'no CRM record');
  assert.equal(calls.events.length, 0, 'no case event');
  assert.equal(db.tables.operational_events.length, 1, 'the attempt is recorded');
  assert.equal(db.tables.operational_events[0].route, '/api/contact');

  const normal = response();
  await handler(req('customer@example.com'), normal);
  assert.equal(normal.statusCode, 200);
  assert.equal(calls.cases.length, 1);
  assert.equal(calls.emails.length, 2);
  assert.equal(calls.hubspot.length, 1);
  assert.deepEqual(Object.keys(blocked.body).sort(), Object.keys(normal.body).sort(), 'same response shape');
  assert.equal(blocked.body.success, true);
  assert.equal(blocked.body.status, normal.body.status);
  assert.equal(blocked.body.statusLabel, normal.body.statusLabel);
  assert.equal(blocked.body.message, normal.body.message);
  assert.match(blocked.body.ref, /^AAE-CS-/);
  delete process.env.HUBSPOT_ACCESS_TOKEN;

  const source = read('api/contact.js');
  assert.ok(source.indexOf('checkContactBlock(sb, payload.email') < source.indexOf('await createOperationCase'), 'checked before the case');
});

// ── 4. Outbound: sendEmail ───────────────────────────────────────────────────
await check('sendEmail: a blocked address makes no provider call and no log row; owner mail is never checked', async () => {
  _resetContactBlocksForTests();
  process.env.RESEND_API_KEY = 'offline-fixture';
  const source = read('api/_email.js').replace(/^import .*;\n/gm, '').replace(/export /g, '');
  const db = fakeDb({ contact_blocks: [block('email', 'joseph@automaxrevenue.com')] });
  const rpcCalls = [];
  db.rpc = async (name, args) => { rpcCalls.push(name); return { data: { action: 'send', id: 'log-1', token: 't', attempt: 1, key: args.p_key, payload: args.p_payload }, error: null }; };
  const requests = [];
  const sendEmail = await new AsyncFunction('getSupabase', 'prepareNotification', 'settleNotification', 'checkContactBlock', 'recordBlockedAttempt', 'fetch',
    `${source}\nreturn sendEmail;`)(() => db, prepareNotification, settleNotification, checkContactBlock, recordBlockedAttempt,
    async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ id: 'provider' }) }; });
  const result = await sendEmail({ to: 'Joseph+x@AutoMaxRevenue.com', subject: 'We received your message', html: '<p>x</p>', meta: { notificationType: 'support_case_confirmation', recipientType: 'customer' } });
  assert.deepEqual(result, { ok: true, suppressed: true, reason: 'blocked', notificationType: 'support_case_confirmation' });
  assert.equal(requests.length, 0, 'no provider call');
  assert.equal(rpcCalls.length, 0, 'no notification_log claim');
  assert.equal(db.tables.operational_events.length, 1);
  assert.equal(db.tables.operational_events[0].payload.channel, 'outbound');
  const owner = await sendEmail({ to: 'service@assembleatease.com', subject: 'New support case', html: '<p>x</p>', meta: { notificationType: 'support_case_owner', recipientType: 'owner' } });
  assert.equal(owner.ok, true); assert.equal(owner.suppressed, undefined);
  assert.equal(requests.length, 1, 'owner mail still goes out');
  const emailSource = read('api/_email.js');
  const at = emailSource.indexOf('checkContactBlock(sb, recipientEmail');
  assert.ok(at > emailSource.indexOf("if (!KEY) return"), 'after the provider-key check');
  assert.ok(at < emailSource.indexOf('await prepareNotification('), 'before any claim');
  assert.ok(at < emailSource.indexOf("fetch('https://api.resend.com/emails'"), 'before the provider call');
});

// ── 5. Every other door ──────────────────────────────────────────────────────
await check('quote lead: a blocked sender leaves no lead and the page still gets ok', async () => {
  const writes = [];
  const sb = { from: (t) => ({ select: () => ({ eq() { return this; }, gte() { return this; }, limit: async () => ({ data: [] }) }), insert: async (r) => { writes.push([t, r]); return {}; }, update: () => ({ eq: async () => ({}) }) }) };
  const recorded = [];
  const res = response();
  await createQuoteLeadHandler({ getSb: () => sb, limit: async () => true,
    checkBlock: async () => ({ blocked: true, match: { id: 'b1', kind: 'domain', value: 'automaxrevenue.com' }, checked: true }),
    recordBlocked: async (_sb, a) => { recorded.push(a); } })({ method: 'POST', headers: {}, body: { name: 'Joseph', email: 'joseph@automaxrevenue.com', zip: '78701', formStartedAt: Date.now() - 120000 } }, res);
  assert.equal(res.statusCode, 200); assert.deepEqual(res.body, { ok: true });
  assert.equal(writes.length, 0);
  assert.equal(recorded[0].path, '/api/booking/quote-lead');
});

await check('partner inbox: a blocked sender is never shown to the AI, answered, or sent to the owner', async () => {
  const partner = { id: 'p1', name: 'AutoMax', email: 'joseph@automaxrevenue.com', history: [] };
  const tables = { partner_outreach_messages: [{ id: 'd1', partner_id: 'p1', direction: 'out', status: 'draft', step: 'follow_up_1' }], partner_leads: [partner] };
  const db = fakeDb(tables);
  const never = (what) => async () => { throw new Error(`${what} must not run`); };
  const ai = { messages: { create: never('AI') } };
  const outcome = await handleInbound({ sb: db, ai, config: { email: 'partners@x.example', domain: 'x.example' }, send: never('send'), notify: never('notify'),
    control: {}, partner, inbound: { from: 'joseph@automaxrevenue.com', subject: 'Re: hi', text: 'Buy our AI receptionist', messageId: '<m1@x>' },
    checkBlock: async (_sb, address) => ({ blocked: address === 'joseph@automaxrevenue.com', match: { id: 'b1', kind: 'email', value: address }, checked: true }) });
  assert.deepEqual(outcome, { replied: false, alerted: false, classification: null, blocked: true });
  const inbound = tables.partner_outreach_messages.find(r => r.direction === 'in');
  assert.equal(inbound.classification, null);
  assert.equal(inbound.message_id, '<m1@x>', 'kept so the same message is not read twice');
  assert.doesNotMatch(inbound.body, /receptionist/, 'the text is not stored');
  assert.equal(tables.partner_outreach_messages.find(r => r.id === 'd1').status, 'skipped');
  assert.equal(partner.outreach_state, 'finished');
  assert.equal(partner.next_touch_at, null);
  assert.equal(tables.operational_events.length, 1);
});

await check('every door checks before it writes; booking and payment are not gated', () => {
  const before = (file, check, write) => {
    const s = read(file);
    const a = s.indexOf(check), b = s.indexOf(write);
    assert.ok(a > 0, `${file}: block check present`);
    assert.ok(b > 0 && a < b, `${file}: block check before ${write}`);
  };
  before('api/contact.js', 'checkContactBlock(', 'await createOperationCase');
  before('api/business-inquiry.js', 'checkContactBlock(', 'await sendEmail(');
  before('api/market-demand.js', 'checkContactBlock(', ".from('market_requests')");
  before('api/waitlist.js', 'checkContactBlock(', 'saveWaitlistRecord(sb');
  before('api/booking/quote-lead.js', 'await checkBlock(sb, lead.email)', ".from('market_requests')");
  before('api/ai/support.js', 'await checkBlock(sb, input.email', 'saved = await createCase(');
  before('api/cron/partner-inbox.js', 'await checkBlock(sb, address)', 'await decideInbound(');
  before('api/cron/partner-outreach.js', 'await checkBlock(sb, to)', 'await send(config, {');
  assert.match(read('api/business-inquiry.js'), /block\.blocked\) \{[\s\S]{0,200}json\(\{ success: true \}\)/, 'no ref, so the page records no lead');
  assert.match(read('api/market-demand.js'), /block\.blocked\) \{[\s\S]{0,200}botDropResponse\(res\)/);
  assert.match(read('api/waitlist.js'), /block\.blocked\) \{[\s\S]{0,200}success: true, status: 'pending', confirmationSent: true/);
  for (const vital of ['api/booking.js', 'api/booking/setup-intent.js', 'api/booking/tip.js', 'api/booking/payout.js', 'api/booking/refund.js']) {
    assert.doesNotMatch(read(vital), /_contact-blocks/, `${vital} is not gated`);
  }
  assert.doesNotMatch(read('api/_waitlist-core.js'), /_contact-blocks/, 'the owner waitlist add is not gated');
});

await check('only the owner API adds a block: no other file inserts into contact_blocks or calls addContactBlock', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { if (name !== 'migrations') walk(full); continue; }
      if (/\.(m?js)$/.test(name)) files.push(full);
    }
  };
  walk(fileURLToPath(new URL('api/', root)));
  const rel = (f) => f.replace(/\\/g, '/').split('/api/').slice(1).join('/api/');
  const callers = [];
  const inserters = [];
  for (const file of files) {
    const s = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const name = `api/${rel(file)}`;
    if (/\baddContactBlock\s*\(/.test(s) && name !== 'api/_contact-blocks.js') callers.push(name);
    if (/from\(\s*(?:['"]contact_blocks['"]|CONTACT_BLOCKS_TABLE)\s*\)[\s\S]{0,200}?\.(insert|upsert|update)\(/.test(s)) inserters.push(name);
  }
  assert.deepEqual(callers, ['api/owner/contact-blocks.js'], 'addContactBlock is called only by the owner API');
  assert.deepEqual(inserters, ['api/_contact-blocks.js'], 'contact_blocks is written only inside the module the owner API calls');
  assert.match(read('api/owner/contact-blocks.js'), /verifyOwner|requireOwner/, 'the owner API needs the owner');
  for (const agent of ['api/_ai-assist.js', 'api/_ai-agent.js', 'api/_ai-research.js', 'api/_ai-assist-runner.js', 'api/_intake-risk.js']) {
    assert.doesNotMatch(read(agent), /addContactBlock|removeContactBlock|from\(['"]contact_blocks['"]\)|CONTACT_BLOCKS_TABLE/, `${agent} never writes the block list`);
  }
});

await check('a blocked send is named, not mislabelled: retries stop, case updates say blocked, broadcasts skip', () => {
  const retries = read('api/cron/notification-retries.js');
  assert.match(retries, /outcome\.reason === 'blocked'\) \{ await stop\(row, 'Recipient is on the block list\.'\); continue; \}/);
  const caseAction = read('api/owner/case-action.js');
  assert.equal((caseAction.match(/if \(notification\.blocked\) return res\.status\(409\)/g) || []).length, 2);
  assert.match(caseAction, /blocked: result\?\.suppressed === true && result\?\.reason === 'blocked'/);
  const broadcast = read('api/owner/broadcast.js');
  assert.match(broadcast, /matchContactBlock\(blockList\.blocks, e/);
  assert.match(broadcast, /TEST_ADDRESS_BLOCKED/);
  // A blocked customer is never reported as "already sent" or as a sent quote.
  const resend = read('api/owner/resend-booking-details.js');
  const blockedAt = resend.indexOf('if (isBlockedSendResult(emailResult))');
  assert.ok(blockedAt > 0 && blockedAt < resend.indexOf('alreadySent: Boolean(emailResult.suppressed)'), 'resend refuses a blocked send before alreadySent');
  assert.match(resend, /code: 'RECIPIENT_BLOCKED'/);
  const quote = read('api/owner/quote-approve.js');
  assert.match(quote, /isBlockedSendResult\(emailResult\) \? \['quote_approval_email_blocked'\]/);
  assert.match(read('owner/index.html'), /indexOf\('quote_approval_email_blocked'\) !== -1/);
  assert.match(read('api/review-request.js'), /if \(isBlockedSendResult\(result\)\)/);
});

await check('review request: a blocked customer is refused in words, never "no reason"', async () => {
  const { reviewSendRefusal } = await import('../api/review-request.js');
  const refusal = reviewSendRefusal({ ok: true, suppressed: true, reason: 'blocked', notificationType: 'review_request' });
  assert.equal(refusal.status, 409);
  assert.equal(refusal.code, 'RECIPIENT_BLOCKED');
  assert.match(refusal.error, /This address is blocked/);
});

await check('one owner of the rule: no other file keeps the provider list or reads the table', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { if (name !== 'migrations') walk(full); }
      else if (/\.(js|mjs)$/.test(name)) files.push(full.replace(/\\/g, '/'));
    }
  };
  walk(fileURLToPath(new URL('api', root)));
  walk(fileURLToPath(new URL('owner/assets', root)));
  const offenders = files.filter(f => !f.endsWith('api/_contact-blocks.js'))
    .filter(f => { const s = readFileSync(f, 'utf8'); return /'googlemail\.com'|from\(['"]contact_blocks['"]\)/.test(s); });
  assert.deepEqual(offenders, []);
});

// ── 6. Owner API ─────────────────────────────────────────────────────────────
function caseRpc(name, args, db) {
  if (name === 'transition_operations_case_v1') {
    const row = db.tables.operations_cases.find(r => r.id === args.p_case_id);
    if (!row) return { data: null, error: { code: 'P0002', message: 'Case not found' } };
    if (row.status !== args.p_expected_status) return { data: null, error: { code: '40001', message: 'changed' } };
    assert.equal(args.p_confirmed, true); assert.ok(args.p_note.length >= 10);
    row.status = args.p_target_status; row.resolution_summary = row.resolution_summary || args.p_note;
    return { data: [{ ...row }], error: null };
  }
  if (name === 'append_operations_case_event_v1') {
    (db.tables.operations_case_events ||= []).push(args);
    return { data: [{ id: randomUUID() }], error: null };
  }
  return { data: null, error: { message: 'unknown rpc' } };
}

await check('owner API: owner only; missing table answers in plain words', async () => {
  _resetContactBlocksForTests();
  const db = fakeDb();
  const handler = createContactBlocksHandler({ getSupabase: () => db, verifyOwner: req => req.headers.authorization === 'owner', ownerEmail: () => OWNER });
  for (const method of ['GET', 'POST', 'DELETE']) {
    const res = response();
    await handler({ method, headers: {}, query: {}, body: { target: 'joseph@automaxrevenue.com' } }, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['Cache-Control'], 'private, no-store');
  }
  assert.deepEqual(db.writes, []); assert.deepEqual(db.reads, {});
  const missing = fakeDb({}, { failTables: { contact_blocks: { code: 'PGRST205', message: "Could not find the table 'public.contact_blocks' in the schema cache" } } });
  const setup = createContactBlocksHandler({ getSupabase: () => missing, verifyOwner: () => true, ownerEmail: () => OWNER });
  for (const [method, body] of [['GET', {}], ['POST', { target: 'joseph@automaxrevenue.com' }], ['DELETE', { id: randomUUID() }]]) {
    const res = response();
    await setup({ method, headers: {}, query: {}, body }, res);
    assert.equal(res.statusCode, 503, method);
    assert.equal(res.body.error, 'Run migration 140 in Supabase first.');
  }
});

await check('owner API: block closes only the sender\'s open contact-form cases with no booking, and warns', async () => {
  _resetContactBlocksForTests();
  const ids = { form: randomUUID(), formAck: randomUUID(), booking: randomUUID(), sora: randomUUID(), closed: randomUUID(), other: randomUUID() };
  const tables = {
    contact_blocks: [],
    operations_cases: [
      { id: ids.form, case_ref: 'AAE-CS-OPEN', status: 'open', source: 'contact_form', booking_id: null, customer_email: 'joseph@automaxrevenue.com' },
      { id: ids.formAck, case_ref: 'AAE-CS-ACK', status: 'acknowledged', source: 'contact_form', booking_id: null, customer_email: 'joseph+2@automaxrevenue.com' },
      { id: ids.booking, case_ref: 'AAE-CS-BOOKING', status: 'open', source: 'contact_form', booking_id: 'b-1', customer_email: 'joseph@automaxrevenue.com' },
      { id: ids.sora, case_ref: 'AAE-AI-SORA', status: 'open', source: 'system', booking_id: null, customer_email: 'joseph@automaxrevenue.com' },
      { id: ids.closed, case_ref: 'AAE-CS-CLOSED', status: 'closed', source: 'contact_form', booking_id: null, customer_email: 'joseph@automaxrevenue.com' },
      { id: ids.other, case_ref: 'AAE-CS-OTHER', status: 'open', source: 'contact_form', booking_id: null, customer_email: 'customer@example.com' },
    ],
    bookings: [
      { id: 'b-1', customer_email: 'Joseph@AutoMaxRevenue.com' },
      { id: 'b-2', customer_email: 'joseph+home@automaxrevenue.com' },
      { id: 'b-3', customer_email: 'josephine@automaxrevenue.com' },
      { id: 'b-4', customer_email: 'joseph@notautomaxrevenue.com' },
    ],
    profiles: [
      { id: 'p-1', role: 'assembler', email: 'luis@automaxrevenue.com' },
      { id: 'p-2', role: 'customer', email: 'joseph@automaxrevenue.com' },
    ],
    operational_events: [],
  };
  const db = fakeDb(tables, { rpc: caseRpc });
  const handler = createContactBlocksHandler({ getSupabase: () => db, verifyOwner: () => true, ownerEmail: () => OWNER });
  const call = async (method, body = {}, query = {}) => { const res = response(); await handler({ method, headers: {}, query, body }, res); return res; };

  const options = await call('GET', {}, { target: 'Joseph@AutoMaxRevenue.com' });
  assert.equal(options.statusCode, 200);
  assert.deepEqual(options.body.blocks, []);
  assert.equal(options.body.target.options.email.value, 'joseph@automaxrevenue.com');
  assert.equal(options.body.target.options.domain.value, 'automaxrevenue.com');
  assert.equal(options.body.target.blockedBy, null);
  // The confirm is told what each choice reaches BEFORE anything is saved.
  assert.deepEqual(options.body.target.impact.email, ['This address has 2 bookings; booking emails to it will stop.']);
  assert.deepEqual(options.body.target.impact.domain, [
    'This domain has 3 bookings; booking emails to it will stop.',
    'This domain matches 1 Easer account; every email to that Easer will stop. Job offers by app and text continue; deactivate the Easer to stop offers.',
  ]);
  assert.equal(tables.contact_blocks.length, 0, 'the preview saves nothing');
  // Only email stops: dispatch never reads the block list, so the owner is never told offers stop.
  assert.doesNotMatch(read('api/owner/contact-blocks.js'), /job offers and emails will stop/);
  assert.doesNotMatch(read('api/booking/_dispatch-internal.js'), /_contact-blocks|contact_blocks/);

  for (const bad of ['gmail.com', 'service@assembleatease.com', OWNER, '']) {
    const refused = await call('POST', { target: bad });
    assert.equal(refused.statusCode, 400, bad);
    assert.ok(refused.body.error, bad);
  }
  assert.equal(tables.contact_blocks.length, 0);

  const done = await call('POST', { target: 'Joseph@AutoMaxRevenue.com', reason: 'AI phone pitch, six times', caseId: ids.form });
  assert.equal(done.statusCode, 200);
  assert.equal(done.body.block.kind, 'email');
  assert.equal(done.body.block.value, 'joseph@automaxrevenue.com');
  assert.equal(done.body.block.sourceCaseRef, 'AAE-CS-OPEN');
  assert.deepEqual(done.body.closedCases.sort(), ['AAE-CS-ACK', 'AAE-CS-OPEN']);
  const status = Object.fromEntries(tables.operations_cases.map(r => [r.case_ref, r.status]));
  assert.equal(status['AAE-CS-BOOKING'], 'open', 'booking-linked cases are never touched');
  assert.equal(status['AAE-AI-SORA'], 'open', 'only contact-form cases close');
  assert.equal(status['AAE-CS-OTHER'], 'open', 'other senders are untouched');
  assert.equal(tables.operations_cases.find(r => r.id === ids.form).resolution_summary, 'Blocked sender');
  assert.ok(db.rpcCalls.every(([, args]) => ![ids.booking, ids.sora, ids.closed, ids.other].includes(args.p_case_id)));
  assert.equal(tables.operations_case_events.length, 2, 'each closed case records the block');
  assert.ok(done.body.warnings.includes('This address has 2 bookings; booking emails to it will stop.'), JSON.stringify(done.body.warnings));

  const duplicate = await call('POST', { target: 'joseph+again@automaxrevenue.com' });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.body.error, 'Already blocked.');

  tables.operational_events.push(
    { event_type: CONTACT_BLOCK_EVENT, reason_detail: done.body.block.id, created_at: '2026-12-17T16:00:00Z' },
    { event_type: CONTACT_BLOCK_EVENT, reason_detail: done.body.block.id, created_at: '2026-12-17T17:00:00Z' },
  );
  const listed = await call('GET', {}, { target: 'joseph@automaxrevenue.com' });
  const row = listed.body.blocks.find(b => b.id === done.body.block.id);
  assert.equal(row.attempts, 2);
  assert.equal(row.lastAttemptAt, '2026-12-17T17:00:00Z');
  assert.equal(row.reason, 'AI phone pitch, six times');
  assert.equal(listed.body.target.blockedBy.value, 'joseph@automaxrevenue.com', 'the server says it is already blocked');
  assert.equal(listed.body.blocks.length, tables.contact_blocks.length, 'the list is the table');

  assert.equal((await call('DELETE', { id: 'not-a-uuid' })).statusCode, 400);
  const gone = await call('DELETE', { id: done.body.block.id });
  assert.equal(gone.statusCode, 200);
  assert.equal(gone.body.removed.value, 'joseph@automaxrevenue.com');
  assert.equal(tables.contact_blocks.length, 0);
  assert.equal((await call('DELETE', { id: done.body.block.id })).statusCode, 404);
  assert.equal((await call('PUT')).statusCode, 405);
});

await check('owner API: attempts that cannot be read are unknown, never zero', async () => {
  _resetContactBlocksForTests();
  const db = fakeDb({ contact_blocks: [block('domain', 'automaxrevenue.com')] }, { failTables: { operational_events: { message: 'refused' } } });
  const handler = createContactBlocksHandler({ getSupabase: () => db, verifyOwner: () => true, ownerEmail: () => OWNER });
  const res = response();
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  assert.equal(res.body.attemptsKnown, false);
  assert.equal(res.body.blocks[0].attempts, null);
});

// ── 7. Dashboard ─────────────────────────────────────────────────────────────
await check('dashboard: inline confirms, server reasons, escaped values, console tokens, parses', () => {
  const casesJs = read('owner/assets/cases.js');
  const start = casesJs.indexOf('// ── Blocked senders');
  const end = casesJs.indexOf("document.addEventListener('click'");
  assert.ok(start > 0 && end > start);
  const ui = casesJs.slice(start, end);
  assert.doesNotMatch(ui, /confirm\(|alert\(|prompt\(/, 'no browser dialogs');
  assert.match(ui, /No new cases or email from ' \+ value \+ '\. Their open contact-form cases close\./);
  assert.match(ui, /Just this address/);
  // The server's impact is in the confirm before Block, and follows the choice.
  const impactAt = ui.indexOf("id=\"cases-block-impact\">' + esc(blockImpactText('email'))");
  assert.ok(impactAt > 0 && impactAt < ui.indexOf('data-block-confirm>Block<'), 'impact renders above the Block button');
  assert.match(casesJs, /impactLine\.textContent = blockImpactText\(chosen\.kind\)/);
  assert.match(ui, /The whole domain ' \+ esc\(options\.domain\.value\)/);
  assert.match(ui, /if \(options\.domain\)|options\.domain\s*\?/, 'the domain choice appears only when the server offers it');
  assert.doesNotMatch(ui, /gmail|yahoo|outlook/i, 'the dashboard keeps no provider list');
  assert.match(ui, /esc\(row\.value\)/); assert.match(ui, /esc\(row\.reason\)/); assert.match(ui, /esc\(target\.blockedBy\.value\)/);
  assert.match(ui, /row\.attempts == null \? 'unknown'/, 'unknown attempts are not zero');
  assert.match(ui, /The block list could not be read: /, 'a failed load is not an empty list');
  assert.match(ui, /error\.message/, 'the server reason reaches the owner');
  assert.match(casesJs, /toggleBlockedSenders: toggleBlockedSenders/);
  assert.match(casesJs, /blockSectionHtml\(item, customer\)/);
  execFileSync(process.execPath, ['--check', fileURLToPath(new URL('owner/assets/cases.js', root))]);

  const html = read('owner/index.html');
  assert.match(html, /window\.OwnerCases\.toggleBlockedSenders\(\)">Blocked senders<\/button>/);
  assert.match(html, /<div class="cases-blocks-row">\s*<div id="cases-blocked-senders"><\/div>/);
  const css = read('owner/assets/cases.css');
  const cssBlock = css.slice(css.indexOf('/* Blocked senders'));
  assert.match(cssBlock, /\.cases-blocks-row:has\(#cases-blocked-senders:empty\) \{ display: none; \}/);
  assert.doesNotMatch(cssBlock, /#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?(?![\w-])/i, 'no new hex colours');
  assert.doesNotMatch(ui + cssBlock, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');
});

await check('migration 140: table, checks visible to the drift guard, RLS, schema reload, no seed', () => {
  const sql = read('api/migrations/140_contact_blocks.sql');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.contact_blocks/);
  assert.match(sql, /ADD CONSTRAINT contact_blocks_kind_check CHECK \(kind IN \('email', 'domain'\)\);/);
  assert.match(sql, /value = lower\(value\) AND char_length\(value\) BETWEEN 3 AND 254/);
  assert.match(sql, /char_length\(reason\) <= 500/);
  assert.match(sql, /REFERENCES public\.operations_cases\(id\) ON DELETE SET NULL/);
  assert.match(sql, /UNIQUE \(kind, value\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(sql, /CREATE POLICY/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.doesNotMatch(sql, /INSERT INTO public\.contact_blocks/i, 'the owner blocks from the dashboard, not the migration');
  assert.doesNotMatch(sql, /automaxrevenue/i);
});

console.warn = quiet.warn;
console.log(`\nContact block list: ${passed} checks passed.`);

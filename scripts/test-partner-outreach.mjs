#!/usr/bin/env node
// The autonomous partner marketing team (owner, 2026-12-03: "i need this all
// automated ... outbound and inbound ... emails must be short and ... specific
// to the business").
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OUTREACH_STATES, REPLY_CLASSES, OUTREACH_STEPS, dailySendCap, isSendingWindow, addBusinessDays, chicagoDayStartIso,
  outreachCopyViolations, subjectViolations, outreachSignature, OUTREACH_HARD_MAX_PER_DAY, brakeReason,
} from '../api/_outreach-facts.js';
import { extractEmails, safePublicUrl, researchPartner, subpageLinks } from '../api/_outreach-research.js';
import { sequenceViolations, writeSequence, sequenceRows, firstName } from '../api/_outreach-writer.js';
import { matchPartner, decideInbound, INBOX_ACTIONS } from '../api/_outreach-inbox.js';
import { stripQuoted, mailboxConfig, MAILBOX_ENV } from '../api/_outreach-mailbox.js';
import { createPartnerOutreach, sendOne } from '../api/cron/partner-outreach.js';
import { createPartnerInbox, handleInbound } from '../api/cron/partner-inbox.js';
import { createPartnerOutreachHandler } from '../api/owner/partner-outreach.js';
import { partnerBookingLink } from '../api/_partners.js';
import { businessPostalAddress } from '../api/_broadcast.js';

const read = f => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
let checks = 0;
const ok = () => { checks += 1; };

// ── 1. The database allows exactly what the code writes ──────────────────────
{
  const sql = read('api/migrations/136_partner_outreach.sql');
  const list = name => (sql.match(new RegExp(`${name}\\s+IN\\s*\\(([^)]+)\\)`)) || [])[1].split(',').map(s => s.trim().replace(/'/g, ''));
  assert.deepEqual(list('outreach_state'), [...OUTREACH_STATES]);
  assert.deepEqual(list('classification IS NULL OR classification'), [...REPLY_CLASSES]);
  for (const step of OUTREACH_STEPS) assert.ok(list('step').includes(step));
  assert.match(sql, /uq_partner_outreach_step[\s\S]*?WHERE direction = 'out' AND step IN \('intro', 'follow_up_1', 'follow_up_2'\)/, 'one of each step per partner, ever');
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  ok();
}

// ── 2. What an email may say ─────────────────────────────────────────────────
{
  const clean = 'Hi Dana, residents at Barton Hills settle in faster when someone builds the furniture. Would our link help your move-in packet?';
  assert.deepEqual(outreachCopyViolations(clean, { maxWords: 90 }), []);
  const codes = t => outreachCopyViolations(t, { maxWords: 90 }).map(v => v.code);
  assert.ok(codes('I run AssembleAtEase.').includes('founder_voice'), 'the business speaks, never one person');
  assert.ok(codes('Travis here from the team.').includes('founder_voice'));
  assert.ok(codes('The cheapest assembly in town.').includes('cheap_positioning'));
  assert.ok(codes('We pay you a referral fee for each job.').includes('money_offer'), 'no money the business has not offered');
  assert.ok(codes('Satisfaction guaranteed.').includes('guarantee'));
  assert.ok(codes('We are licensed and insured.').includes('insurance_license'));
  assert.ok(codes('Great news!').includes('pressure'));
  assert.ok(codes('See https://evil.example.com/x').includes('unapproved_link'));
  assert.ok(codes('word '.repeat(95)).includes('too_long'));
  assert.ok(subjectViolations('A quick idea for Barton Hills residents').length === 0);
  assert.ok(subjectViolations('THIS IS A VERY LOUD SUBJECT LINE FOR YOU TODAY').length > 0);
  const sig = outreachSignature();
  assert.match(sig, /AssembleAtEase Partnerships/);
  assert.match(sig, /Reply "no" and we will not email again\./, 'a working opt-out in every email (CAN-SPAM)');
  assert.ok(sig.includes(businessPostalAddress()), 'and the postal address');
  ok();
}

// ── 3. Pace: warm-up, weekdays 9 to 4 Central, follow-ups on business days ───
{
  const day = 86400000;
  const start = Date.parse('2026-12-07T15:00:00Z');
  assert.equal(dailySendCap(null, start, {}), 5, 'a new mailbox starts at five a day');
  assert.equal(dailySendCap(new Date(start).toISOString(), start + 3 * day, {}), 5);
  assert.equal(dailySendCap(new Date(start).toISOString(), start + 8 * day, {}), 10);
  assert.equal(dailySendCap(new Date(start).toISOString(), start + 15 * day, {}), 15);
  assert.equal(dailySendCap(new Date(start).toISOString(), start + 30 * day, {}), 20);
  assert.equal(dailySendCap(new Date(start).toISOString(), start + 30 * day, { OUTREACH_DAILY_MAX: '500' }), OUTREACH_HARD_MAX_PER_DAY, 'never a blast');
  assert.equal(isSendingWindow(Date.parse('2026-12-07T16:00:00Z')), true, 'Monday 10 AM Central');
  assert.equal(isSendingWindow(Date.parse('2026-12-07T13:00:00Z')), false, '7 AM Central');
  assert.equal(isSendingWindow(Date.parse('2026-12-07T23:00:00Z')), false, '5 PM Central');
  assert.equal(isSendingWindow(Date.parse('2026-12-05T16:00:00Z')), false, 'Saturday');
  assert.equal(addBusinessDays(Date.parse('2026-12-04T16:00:00Z'), 1).slice(0, 10), '2026-12-07', 'Friday plus one business day is Monday');
  assert.equal(addBusinessDays(Date.parse('2026-12-07T16:00:00Z'), 4), '2026-12-11T16:00:00.000Z', '10 AM Central, four business days on');
  assert.equal(chicagoDayStartIso(Date.parse('2026-12-07T16:00:00Z')), '2026-12-07T06:00:00.000Z');
  ok();
}

// ── 4. Research finds real addresses and cites only what the site says ──────
{
  const html = `<a href="mailto:leasing@bartonhillsapts.com">Email</a> info [at] bartonhillsapts [dot] com
    owner@gmail.com name@company.com sales@othervendor.com logo@2x.png jobs@twomen.com
    <a href="/contact-us">Contact</a><a href="https://elsewhere.com/about">x</a><a href="/blog">Blog</a>`;
  assert.deepEqual(extractEmails(html, 'www.bartonhillsapts.com'), ['leasing@bartonhillsapts.com', 'info@bartonhillsapts.com', 'owner@gmail.com']);
  assert.deepEqual(extractEmails('jobs@twomen.com', 'twomenandatruck.com'), ['jobs@twomen.com'], 'a short form of the business domain');
  assert.equal(safePublicUrl('http://localhost/x'), null);
  assert.equal(safePublicUrl('http://10.0.0.1'), null);
  assert.equal(safePublicUrl('ftp://a.com'), null);
  assert.ok(safePublicUrl('bartonhillsapts.com'));
  assert.deepEqual(subpageLinks(html, new URL('https://www.bartonhillsapts.com/')), ['https://www.bartonhillsapts.com/contact-us']);

  const pages = {
    'https://bartonhillsapts.com/': '<h1>Barton Hills Apartments</h1><p>Pet friendly homes near Zilker Park.</p><a href="/contact">Contact</a>',
    'https://bartonhillsapts.com/contact': '<p>Community manager Dana Ruiz. leasing@bartonhillsapts.com</p>',
  };
  const fakeFetch = async (url) => {
    const body = pages[url];
    return body ? { ok: true, url, headers: { get: () => 'text/html' }, text: async () => body } : { ok: false };
  };
  const reply = (output) => ({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'test-model', content: [{ type: 'text', text: JSON.stringify(output) }] }) } } });
  const partner = { id: 'p1', name: 'Barton Hills Apartments', kind: 'apartment', city: 'Austin', website: 'https://bartonhillsapts.com/', email: null, ref_code: 'abc234' };
  const found = await researchPartner({ client: reply({
    fit: true, fit_reason: 'Apartment community in Austin', summary: 'An apartment community near Zilker Park.',
    specifics: [{ fact: 'Near Zilker Park', evidence: 'near Zilker Park' }, { fact: 'Has a rooftop pool', evidence: 'rooftop pool with views' }],
    contact_email: 'ceo@invented.com', contact_name: 'Dana Ruiz', angle: 'New residents settle in faster.',
  }), partner, fetchImpl: fakeFetch, now: () => new Date('2026-12-03T20:00:00Z') });
  assert.equal(found.outreach_state, 'ready');
  assert.equal(found.email, 'leasing@bartonhillsapts.com', 'an invented address is replaced by one the page shows');
  assert.equal(found.email_source, 'website');
  assert.equal(found.contact_name, 'Dana Ruiz');
  assert.deepEqual(found.research.specifics.map(s => s.fact), ['Near Zilker Park'], 'a specific the page does not say is dropped');
  const noMail = await researchPartner({ client: reply({ fit: true, fit_reason: '', summary: '', specifics: [], contact_email: '', contact_name: 'Nobody Real', angle: '' }),
    partner: { ...partner, website: 'https://nothing.example.org/' }, fetchImpl: fakeFetch });
  assert.equal(noMail.outreach_state, 'no_email');
  assert.equal(noMail.contact_name, null, 'a name not on the page is never used');
  const closed = await researchPartner({ client: reply({ fit: false, fit_reason: 'Permanently closed', summary: '', specifics: [], contact_email: '', contact_name: '', angle: '' }), partner, fetchImpl: fakeFetch });
  assert.equal(closed.outreach_state, 'not_a_fit');
  ok();
}

// ── 5. Writing: short, about them, no link until the follow-up ───────────────
const researched = {
  id: 'p1', name: 'Barton Hills Apartments', kind: 'apartment', city: 'Austin', email: 'leasing@bartonhillsapts.com', ref_code: 'abc234',
  contact_name: 'Dana Ruiz', research: { summary: 'An apartment community near Zilker Park.', specifics: [{ fact: 'Near Zilker Park', evidence: 'near Zilker Park' }], angle: 'Residents settle in faster.' },
};
const link = partnerBookingLink(researched);
const good = {
  subject: 'Move-in help for Zilker Park residents',
  intro: 'Hi Dana, new residents near Zilker Park usually arrive with flat-pack furniture and a TV to mount. We build and mount it in their first week, so they settle in without calling the office. Would our link help in your move-in packet?',
  follow_up_1: `Hi Dana, one more thought: residents book online in a couple of minutes and pay when the job is done. Here is your community's link: ${link} Want it for the move-in packet?`,
  follow_up_2: 'Hi Dana, last note from us. If move-in help ever fits your residents, reply here and we will set it up.',
  specific_used: 'near Zilker Park',
};
{
  assert.deepEqual(sequenceViolations(good, researched), []);
  const codes = d => sequenceViolations({ ...good, ...d }, researched).map(v => `${v.part}:${v.code}`);
  assert.ok(codes({ intro: `${good.intro} ${link}` }).includes('intro:unapproved_link'), 'no link in a first email from a new address');
  assert.ok(codes({ follow_up_1: good.follow_up_1.replace(link, '') }).includes('follow_up_1:missing_link'));
  assert.ok(codes({ intro: good.intro.replace('Hi Dana,', 'Hello,') }).includes('intro:greeting'));
  assert.ok(codes({ specific_used: 'Pickleball courts', intro: `${good.intro} Pickleball courts` }).includes('intro:ungrounded'), 'the specific must be one research found');
  assert.ok(codes({ intro: good.intro.replace('We build', 'I build') }).includes('intro:founder_voice'));
  // How it reads on a phone (2026-12-03: a draft arrived as one block).
  {
    const { formatEmailBody } = await import('../api/_outreach-writer.js');
    const block = `Hi Bay team, We noticed your Tenant Portal. Residents settle in faster. Would it help to have our link?\n${outreachSignature()}`;
    const formatted = formatEmailBody(block);
    assert.ok(formatted.startsWith('Hi Bay team,\n\nWe noticed your Tenant Portal. Residents settle in faster.\n\nWould it help to have our link?\n'), 'greeting and question on their own lines');
    assert.ok(formatted.endsWith(outreachSignature()), 'the signature is untouched');
    // A sentence run on from the greeting starts its paragraph with a capital (2026-12-04).
    assert.ok(formatEmailBody(`Hi Jesse, your crews handle condo moves. Want the link?\n${outreachSignature()}`).startsWith('Hi Jesse,\n\nYour crews handle condo moves.\n\nWant the link?'));
    assert.ok(formatEmailBody(`Hi Jesse,\n\nyour crews handle condo moves.\n\nWant the link?\n${outreachSignature()}`).startsWith('Hi Jesse,\n\nYour crews'));
    const tidy = `Hi Dana,\n\nResidents settle in faster.\n\nWant the link?\n${outreachSignature()}`;
    assert.equal(formatEmailBody(tidy), tidy, 'an email already laid out is left alone');
    assert.match(read('api/cron/partner-outreach.js'), /text: formatEmailBody\(message\.body\)/, 'drafts written before this are tidied when sent');
  }
  // Owner, 2026-12-03: "who the fuck is writing these? not sounding business at
  // all ... ( i )". The Partners screen showed old copy-and-paste templates
  // written as one person and signed "Travis". Each partner now shows the
  // agents' own emails, and no template survives anywhere on the screen.
  {
    const screen = read('owner/assets/partners.js');
    assert.doesNotMatch(screen, /\bI run\b|\bI'd\b|Travis|TEMPLATES|data-partner-pitch/, 'no founder-voice template on the Partners screen');
    assert.match(screen, /fetch\('\/api\/owner\/partner-outreach\?partner=' \+ encodeURIComponent\(partnerId\)/, "each partner shows the agents' real emails");
    assert.match(screen, /No email written yet\. The outreach agents research this partner and write to them in turn\./);
  }
  assert.equal(firstName('Dana Ruiz'), 'Dana');
  assert.equal(firstName('J.R. Smith'), '');

  let calls = 0;
  const twice = { beta: { messages: { create: async (req) => {
    calls += 1;
    const out = calls === 1 ? { ...good, intro: good.intro.replace('We build', 'I build') } : good;
    if (calls === 2) assert.match(req.messages[0].content, /broke these rules[\s\S]*written as one person/, 'the rewrite is told what was wrong');
    return { stop_reason: 'end_turn', model: 'test-model', content: [{ type: 'text', text: JSON.stringify(out) }] };
  } } } };
  const result = await writeSequence({ client: twice, partner: researched });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  const rows = sequenceRows(researched, result.draft, result.model);
  assert.deepEqual(rows.map(r => r.step), ['intro', 'follow_up_1', 'follow_up_2']);
  assert.equal(rows[1].subject, `Re: ${good.subject}`, 'follow-ups stay in the same thread');
  assert.ok(rows.every(r => r.body.endsWith(businessPostalAddress()) && r.status === 'draft'));
  let bad = 0;
  const neverClean = { beta: { messages: { create: async () => { bad += 1; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...good, intro: 'I am the cheapest!' }) }] }; } } } };
  const dropped = await writeSequence({ client: neverClean, partner: researched });
  assert.equal(dropped.ok, false, 'a draft that keeps breaking the rules is dropped');
  assert.equal(bad, 2, 'after one rewrite');
  ok();
}

// ── 6. A fake database, enough for the crons ─────────────────────────────────
function fakeDb(tables) {
  const db = { tables, writes: [] };
  const match = (row, filters) => filters.every(f => f(row));
  db.from = (name) => {
    const t = tables[name] || (tables[name] = []);
    const st = { filters: [], op: 'select', payload: null, limit: null, single: false, head: false, join: false, upsert: false };
    const q = {
      select(cols, opts) { st.join = /partner:partner_leads/.test(cols || ''); st.head = Boolean(opts?.head); if (st.op === 'select') st.op = 'select'; else st.returning = true; return q; },
      eq(c, v) { st.filters.push(r => r[c] === v); return q; },
      in(c, vs) { st.filters.push(r => vs.includes(r[c])); return q; },
      is(c, v) { st.filters.push(r => (r[c] ?? null) === v); return q; },
      not(c, op, v) { st.filters.push(r => (r[c] ?? null) !== v); return q; },
      neq(c, v) { st.filters.push(r => r[c] !== v); return q; },
      lte(c, v) { st.filters.push(r => r[c] != null && r[c] <= v); return q; },
      gte(c, v) { st.filters.push(r => r[c] != null && r[c] >= v); return q; },
      or() { return q; },
      order() { return q; },
      limit(n) { st.limit = n; return q; },
      range(a, b) { st.range = [a, b]; return q; },
      maybeSingle() { st.single = true; return q; },
      update(p) { st.op = 'update'; st.payload = p; return q; },
      insert(p) { st.op = 'insert'; st.payload = p; return q; },
      upsert(p) { st.op = 'upsert'; st.payload = p; return q; },
      then(resolve, reject) {
        try {
          if (st.op === 'insert' || st.op === 'upsert') {
            const rows = [].concat(st.payload).map((r, i) => ({ id: r.id || `${name}-${t.length + i + 1}`, created_at: new Date().toISOString(), ...r }));
            if (name === 'partner_outreach_messages') {
              for (const r of rows) {
                if (r.direction === 'out' && OUTREACH_STEPS.includes(r.step) && t.some(x => x.partner_id === r.partner_id && x.step === r.step && x.direction === 'out')) return Promise.resolve({ data: null, error: { code: '23505' } }).then(resolve, reject);
                if (r.message_id && t.some(x => x.message_id === r.message_id)) return Promise.resolve({ data: null, error: { code: '23505' } }).then(resolve, reject);
              }
            }
            t.push(...rows); db.writes.push([name, st.op, rows]);
            return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
          }
          let rows = t.filter(r => match(r, st.filters));
          if (st.op === 'update') {
            rows.forEach(r => Object.assign(r, st.payload)); db.writes.push([name, 'update', st.payload, rows.map(r => r.id)]);
            return Promise.resolve({ data: rows.map(r => ({ id: r.id })), error: null }).then(resolve, reject);
          }
          if (st.join) rows = rows.map(r => ({ ...r, partner: (tables.partner_leads || []).find(p => p.id === r.partner_id) }));
          if (st.limit != null) rows = rows.slice(0, st.limit);
          if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1);
          if (st.head) return Promise.resolve({ count: rows.length, error: null }).then(resolve, reject);
          return Promise.resolve({ data: st.single ? (rows[0] || null) : rows, error: null }).then(resolve, reject);
        } catch (e) { return Promise.reject(e).then(resolve, reject); }
      },
    };
    return q;
  };
  return db;
}
const res = () => ({ code: 200, body: null, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
process.env.CRON_SECRET = 'test-secret';
const authed = { headers: { authorization: 'Bearer test-secret' } };
const mondayTen = Date.parse('2026-12-07T16:00:00Z');
const config = { email: 'partners@outreach.example.com', domain: 'outreach.example.com' };

// ── 7. The outreach cron: research, write, then send what is due ─────────────
{
  const partner = { ...researched, id: 'p1', stage: 'to_contact', outreach_state: 'ready', outreach_touches: 0, history: [], opted_out_at: null };
  const rows = sequenceRows(partner, good, 'test-model');
  const db = fakeDb({ partner_outreach_control: [{ id: 1, paused: false, first_sent_at: null, imap_uid_validity: 1 }], partner_leads: [partner], partner_outreach_messages: rows.map((r, i) => ({ id: `m${i}`, ...r })), email_suppressions: [] });
  const sent = [];
  const send = async (cfg, msg) => { sent.push(msg); return { messageId: msg.messageId }; };
  const handler = createPartnerOutreach({ getSb: () => db, client: () => null, mailbox: () => config, send, log: async () => {}, now: () => mondayTen });
  const r1 = res(); await handler(authed, r1);
  assert.equal(r1.code, 200);
  assert.equal(sent.length, 1, 'one partner, one intro');
  assert.equal(sent[0].subject, good.subject);
  assert.equal(sent[0].inReplyTo, null);
  assert.equal(partner.outreach_state, 'active');
  assert.equal(partner.stage, 'contacted', 'the pipeline stage moves with it');
  const fu1 = db.tables.partner_outreach_messages.find(m => m.step === 'follow_up_1');
  assert.equal(fu1.send_after, addBusinessDays(mondayTen, 4));
  assert.ok(db.tables.partner_outreach_control[0].first_sent_at, 'the warm-up starts at the first send');

  const r2 = res(); await handler(authed, r2);
  assert.equal(sent.length, 1, 'nothing else is due yet: no double sends');
  const later = addBusinessDays(mondayTen, 4);
  const r3 = res(); await createPartnerOutreach({ getSb: () => db, client: () => null, mailbox: () => config, send, log: async () => {}, now: () => Date.parse(later) + 60000 })(authed, r3);
  assert.equal(sent.length, 2, 'the follow-up goes on its day');
  assert.equal(sent[1].inReplyTo, sent[0].messageId, 'in the same thread');

  // No mailbox, a pause, or a Saturday: nothing goes out.
  for (const [label, opts] of [['no mailbox', { mailbox: () => null }], ['paused', {}], ['weekend', { now: () => Date.parse('2026-12-12T16:00:00Z') }]]) {
    const p = { ...partner, id: 'p2', email: 'office@other.com', ref_code: 'zzz234', outreach_state: 'ready', stage: 'to_contact' };
    const d = fakeDb({ partner_outreach_control: [{ id: 1, paused: label === 'paused', imap_uid_validity: 1 }], partner_leads: [p], partner_outreach_messages: sequenceRows(p, good, 'm').map((r, i) => ({ id: `x${i}`, ...r })), email_suppressions: [] });
    const out = [];
    await createPartnerOutreach({ getSb: () => d, client: () => null, mailbox: () => config, send: async (c, m) => { out.push(m); }, log: async () => {}, now: () => mondayTen, ...opts })(authed, res());
    assert.equal(out.length, 0, `${label}: nothing sent`);
  }

  // A mailbox never proven to sign in sends nothing.
  {
    const p = { ...partner, id: 'p4', email: 'office@unproven.com', ref_code: 'uuu234', outreach_state: 'ready', stage: 'to_contact' };
    const d = fakeDb({ partner_outreach_control: [{ id: 1, paused: false, imap_uid_validity: null }], partner_leads: [p], partner_outreach_messages: sequenceRows(p, good, 'm').map((r, i) => ({ id: `u${i}`, ...r })), email_suppressions: [] });
    const out = [];
    await createPartnerOutreach({ getSb: () => d, client: () => null, mailbox: () => config, send: async (c, m) => { out.push(m); }, log: async () => {}, now: () => mondayTen })(authed, res());
    assert.equal(out.length, 0, 'not signed in yet: nothing sent');
  }

  // Someone on the opt-out list is never mailed, even with an email written.
  const p3 = { ...partner, id: 'p3', email: 'gone@away.com', ref_code: 'yyy234', outreach_state: 'ready', stage: 'to_contact' };
  const d3 = fakeDb({ partner_outreach_control: [{ id: 1, paused: false, imap_uid_validity: 1 }], partner_leads: [p3], partner_outreach_messages: sequenceRows(p3, good, 'm').map((r, i) => ({ id: `y${i}`, ...r })), email_suppressions: [{ email: 'gone@away.com' }] });
  const out3 = [];
  await createPartnerOutreach({ getSb: () => d3, client: () => null, mailbox: () => config, send: async (c, m) => { out3.push(m); }, log: async () => {}, now: () => mondayTen })(authed, res());
  assert.equal(out3.length, 0, 'an opted-out address is never mailed');
  assert.equal(p3.outreach_state, 'opted_out');

  // One business listed twice on Google Maps shares one inbox: one first email (2026-12-04).
  {
    const first = { ...partner, id: 'e1', email: 'info@einstein.com', ref_code: 'ein111', outreach_state: 'active', stage: 'contacted' };
    const second = { ...partner, id: 'e2', email: 'info@einstein.com', ref_code: 'ein222', outreach_state: 'ready', stage: 'to_contact' };
    const msgs = [
      { id: 'sent1', partner_id: 'e1', direction: 'out', step: 'intro', status: 'sent', to_email: 'info@einstein.com', message_id: '<x@y>' },
      ...sequenceRows(second, good, 'm').map((r, i) => ({ id: `dup${i}`, ...r, to_email: 'info@einstein.com' })),
    ];
    const d = fakeDb({ partner_outreach_control: [{ id: 1, paused: false, imap_uid_validity: 1 }], partner_leads: [first, second], partner_outreach_messages: msgs, email_suppressions: [] });
    const out = [];
    await createPartnerOutreach({ getSb: () => d, client: () => null, mailbox: () => config, send: async (c, m) => { out.push(m); }, log: async () => {}, now: () => mondayTen })(authed, res());
    assert.equal(out.length, 0, 'the same address is never sent a second first email');
    assert.deepEqual(msgs.filter(m => m.partner_id === 'e2').map(m => m.status), ['skipped', 'skipped', 'skipped'], 'and its follow-ups are dropped too');
    assert.match(read('api/cron/partner-outreach.js'), /!usedEmails\.has\(String\(p\.email\)\.toLowerCase\(\)\)/, 'the writer does not write to an address already used');
  }

  // A row claimed by an overlapping run is not sent twice.
  const claimed = { id: 'c1', step: 'intro', status: 'sending', partner: { ...partner } };
  const d4 = fakeDb({ partner_outreach_messages: [claimed], email_suppressions: [] });
  assert.equal(await sendOne({ sb: d4, config, send: async () => { throw new Error('must not send'); }, message: claimed }), 'claimed_elsewhere');

  // Migration not run: the cron says so and does nothing.
  const missing = { from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle() { return Promise.resolve({ data: null, error: { code: '42P01', message: 'relation "partner_outreach_control" does not exist' } }); } }) };
  const r5 = res(); await createPartnerOutreach({ getSb: () => missing, log: async () => {} })(authed, r5);
  assert.equal(r5.body.reason, 'migration_136_missing');
  const denied = res(); await handler({ headers: {} }, denied);
  assert.equal(denied.code, 401);
  ok();
}

// ── 7b. The brake: too many bounces or "no"s and sending stops itself ───────
{
  assert.equal(brakeReason({ sends: 10, bounces: 5 }), null, 'too few sends to judge');
  assert.equal(brakeReason({ sends: 20, bounces: 1, optOuts: 2 }), null);
  assert.match(brakeReason({ sends: 20, bounces: 2 }), /2 of the last 20 partner emails bounced/);
  assert.match(brakeReason({ sends: 20, optOuts: 5 }), /5 of the last 20 businesses asked not to be emailed/);
  const recent = new Date(mondayTen - 86400000).toISOString();
  const sentRows = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, partner_id: `q${i}`, direction: 'out', step: 'intro', status: 'sent', sent_at: recent, message_id: `<s${i}@x>` }));
  const bounces = [0, 1].map(i => ({ id: `b${i}`, partner_id: `q${i}`, direction: 'in', step: 'inbound', status: 'received', classification: 'bounce', received_at: recent }));
  const waiting = { ...researched, id: 'w1', stage: 'to_contact', outreach_state: 'ready', history: [] };
  const db = fakeDb({ partner_outreach_control: [{ id: 1, paused: false, first_sent_at: '2026-11-01T00:00:00Z', imap_uid_validity: 1 }], partner_leads: [waiting],
    partner_outreach_messages: [...sentRows, ...bounces, ...sequenceRows(waiting, good, 'm').map((r, i) => ({ id: `w${i}`, ...r }))], email_suppressions: [] });
  const out = []; const owner = [];
  await createPartnerOutreach({ getSb: () => db, client: () => null, mailbox: () => config, send: async (c, m) => out.push(m), notify: async (m) => { owner.push(m); return { ok: true }; }, log: async () => {}, now: () => mondayTen })(authed, res());
  assert.equal(out.length, 0, 'nothing more goes out');
  assert.equal(db.tables.partner_outreach_control[0].paused, true, 'outreach pauses itself');
  assert.match(owner[0].subject, /paused itself/);
  assert.match(owner[0].html, /2 of the last 20 partner emails bounced/, 'and says why');
  ok();
}

// ── 8. The inbox: match, decide, act ─────────────────────────────────────────
{
  const byMessageId = new Map([['<a@x>', 'p1']]);
  const byEmail = new Map([['leasing@bartonhillsapts.com', 'p1']]);
  assert.equal(matchPartner({ inReplyTo: '<a@x>' }, { byMessageId, byEmail }), 'p1');
  assert.equal(matchPartner({ references: ['<z@x>', '<a@x>'] }, { byMessageId, byEmail }), 'p1');
  assert.equal(matchPartner({ from: 'leasing@bartonhillsapts.com' }, { byMessageId, byEmail }), 'p1');
  assert.equal(matchPartner({ isBounce: true, from: 'mailer-daemon@x', quotedIds: ['<a@x>'] }, { byMessageId, byEmail }), 'p1');
  assert.equal(matchPartner({ from: 'stranger@else.com' }, { byMessageId, byEmail }), null, 'other mail is left alone');
  assert.equal(stripQuoted('Yes please send it.\n\nOn Mon, Dec 7, 2026 AssembleAtEase wrote:\n> Hi Dana'), 'Yes please send it.');

  const noModel = { beta: { messages: { create: async () => { throw new Error('the model must not be asked'); } } } };
  assert.equal((await decideInbound({ client: noModel, partner: researched, thread: [], inbound: { text: 'No thanks.' } })).classification, 'opt_out');
  assert.equal((await decideInbound({ client: noModel, partner: researched, thread: [], inbound: { isBounce: true } })).classification, 'bounce');
  assert.equal((await decideInbound({ client: noModel, partner: researched, thread: [], inbound: { autoReply: true, text: 'Out of office' } })).classification, 'auto_reply');

  const answer = (o) => ({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'test-model', content: [{ type: 'text', text: JSON.stringify(o) }] }) } } });
  const yes = await decideInbound({ client: answer({ classification: 'interested', reply: `Great to hear, Dana. Here is your link: ${link} It is yours to share with residents.`, needs_owner: false, owner_note: '' }), partner: researched, thread: [], inbound: { text: 'Sure, send it over.' } });
  assert.equal(yes.classification, 'interested');
  assert.ok(yes.reply.includes(link));
  const risky = await decideInbound({ client: answer({ classification: 'question', reply: 'We are fully insured and licensed!', needs_owner: false, owner_note: '' }), partner: researched, thread: [], inbound: { text: 'Are you insured?' } });
  assert.equal(risky.reply, '', 'a reply that breaks a rule is never sent');
  assert.equal(risky.needsOwner, true, 'the owner is told instead');
  const money = await decideInbound({ client: answer({ classification: 'question', reply: 'Happy to talk terms.', needs_owner: true, owner_note: 'Asks about a revenue split' }), partner: researched, thread: [], inbound: { text: 'What is in it for us financially?' } });
  assert.equal(money.reply, '', 'money questions go to the owner');
  for (const c of REPLY_CLASSES) assert.ok(INBOX_ACTIONS[c], `${c} has an action`);

  // handleInbound: an interested partner gets the link; the follow-ups stop; the owner hears.
  const partner = { ...researched, stage: 'contacted', outreach_state: 'active', history: [] };
  const db = fakeDb({ partner_leads: [partner], partner_outreach_messages: [
    { id: 'o1', partner_id: 'p1', direction: 'out', step: 'intro', status: 'sent', message_id: '<a@x>', body: 'intro' },
    { id: 'o2', partner_id: 'p1', direction: 'out', step: 'follow_up_1', status: 'draft', body: 'fu1' },
  ], email_suppressions: [] });
  const outbox = []; const owner = [];
  const done = await handleInbound({ sb: db, ai: answer({ classification: 'interested', reply: `Here is your link: ${link}`, needs_owner: false, owner_note: '' }), config,
    send: async (c, m) => { outbox.push(m); }, notify: async (m) => { owner.push(m); return { ok: true }; }, control: { paused: false }, partner,
    inbound: { messageId: '<r1@them>', inReplyTo: '<a@x>', references: ['<a@x>'], from: 'leasing@bartonhillsapts.com', subject: 'Re: Move-in help', text: 'Yes, send it.' } });
  assert.equal(done.replied, true);
  assert.equal(outbox[0].inReplyTo, '<r1@them>');
  assert.match(outbox[0].text, /Here is your link/);
  assert.equal(partner.stage, 'interested');
  assert.equal(db.tables.partner_outreach_messages.find(m => m.id === 'o2').status, 'skipped', 'no follow-up after an answer');
  assert.match(owner[0].subject, /Partner reply: Barton Hills Apartments wants to work with us/);

  // "No": honoured, added to the opt-out list, nothing sent back.
  const p2 = { ...researched, id: 'p9', email: 'Owner@Movers.com', stage: 'contacted', outreach_state: 'active', history: [] };
  const db2 = fakeDb({ partner_leads: [p2], partner_outreach_messages: [], email_suppressions: [] });
  const out2 = [];
  await handleInbound({ sb: db2, ai: noModel, config, send: async (c, m) => out2.push(m), notify: async () => ({ ok: true }), control: {}, partner: p2,
    inbound: { messageId: '<n@them>', from: 'owner@movers.com', subject: 'Re: hi', text: 'no thanks' } });
  assert.equal(out2.length, 0);
  assert.equal(p2.outreach_state, 'opted_out');
  assert.deepEqual(db2.tables.email_suppressions.map(r => [r.email, r.source]), [['owner@movers.com', 'partner_outreach']]);

  // First use: sending is proven by a sign-in before the inbox is read; a failure tells the owner.
  {
    const control = [{ id: 1, paused: false, imap_uid_validity: null, imap_last_uid: null }];
    const d = fakeDb({ partner_outreach_control: control });
    const told = []; let verified = 0;
    const failing = createPartnerInbox({ getSb: () => d, mailbox: () => config, verify: async () => { const e = new Error('Invalid login: 535 Authentication credentials invalid'); e.code = 'EAUTH'; throw e; },
      read: async () => { throw new Error('must not read before sending is proven'); }, notify: async (m) => { told.push(m); return { ok: true }; }, log: async () => {} });
    const r1 = res(); await failing(authed, r1);
    assert.equal(r1.code, 500);
    assert.match(told[0].subject, /could not sign in/);
    assert.match(told[0].html, /535 Authentication credentials invalid/, "the owner hears the server's reason");
    assert.equal(control[0].imap_uid_validity, null, 'never marked signed in');
    const working = createPartnerInbox({ getSb: () => d, mailbox: () => config, verify: async () => { verified += 1; return true; },
      read: async () => ({ uidValidity: 77, lastUid: 12, messages: [] }), saveSent: async () => ({ saved: [], alreadyThere: 0, folder: 'Sent' }),
      notify: async () => ({ ok: true }), log: async () => {} });
    const r2 = res(); await working(authed, r2);
    assert.equal(r2.code, 200);
    assert.equal(verified, 1);
    assert.deepEqual([control[0].imap_uid_validity, control[0].imap_last_uid], [77, 12], 'signed in: the inbox position is recorded');
    const r3 = res(); await working(authed, r3);
    assert.equal(verified, 1, 'the sending sign-in is proven once, not every run');
  }

  // The inbox cron with no mailbox does nothing.
  const r = res(); await createPartnerInbox({ mailbox: () => null })(authed, r);
  assert.equal(r.body.mailboxConnected, false);
  ok();
}

// ── 9. Owner controls and the panel ──────────────────────────────────────────
{
  const db = fakeDb({ partner_outreach_control: [{ id: 1, paused: false }], partner_leads: [
    { id: 'a', name: 'A', outreach_state: 'ready', stage: 'to_contact' }, { id: 'b', name: 'B', outreach_state: 'replied', stage: 'interested', last_reply_at: 'x' },
  ], partner_outreach_messages: [{ id: 'd', partner_id: 'a', direction: 'out', step: 'intro', status: 'draft' }] });
  const handler = createPartnerOutreachHandler({ supabase: () => db, authorize: () => true, mailbox: () => null, now: () => mondayTen });
  const g = res(); await handler({ method: 'GET', query: {} }, g);
  assert.equal(g.body.mailbox.connected, false);
  assert.equal(g.body.mailbox.signedIn, false);
  const signed = createPartnerOutreachHandler({ supabase: () => fakeDb({ partner_outreach_control: [{ id: 1, paused: false, imap_uid_validity: 5 }], partner_leads: [], partner_outreach_messages: [] }),
    authorize: () => true, mailbox: () => config, now: () => mondayTen });
  const gs = res(); await signed({ method: 'GET', query: {} }, gs);
  assert.deepEqual([gs.body.mailbox.connected, gs.body.mailbox.signedIn], [true, true]);
  const unsigned = createPartnerOutreachHandler({ supabase: () => fakeDb({ partner_outreach_control: [{ id: 1, paused: false, imap_uid_validity: null }], partner_leads: [], partner_outreach_messages: [] }),
    authorize: () => true, mailbox: () => config, now: () => mondayTen });
  const gu = res(); await unsigned({ method: 'GET', query: {} }, gu);
  assert.deepEqual([gu.body.mailbox.connected, gu.body.mailbox.signedIn], [true, false], 'configured is not the same as working');
  assert.match(read('owner/assets/partner-outreach.js'), /if \(!d\.mailbox\.signedIn\) return pill\('warn', 'Mailbox set up, not signed in yet'\)/);
  assert.equal(g.body.counts.ready, 1);
  assert.equal(g.body.introsWaiting, 1);
  assert.deepEqual(g.body.needsYou.map(p => p.name), ['B']);
  const p = res(); await handler({ method: 'POST', body: { action: 'pause' }, query: {} }, p);
  assert.equal(p.body.paused, true);
  assert.equal(db.tables.partner_outreach_control[0].paused, true);
  // "Send me a test": one real email from the outreach mailbox to the owner only.
  {
    const draftRows = [{ id: 'd1', partner_id: 'a', direction: 'out', step: 'intro', status: 'draft', subject: 'Move-in help for Zilker Park residents', body: 'Hi Dana, ...\nAssembleAtEase Partnerships' }];
    const tdb = fakeDb({ partner_outreach_control: [{ id: 1, paused: false }], partner_leads: [], partner_outreach_messages: draftRows });
    const sent = [];
    const testing = createPartnerOutreachHandler({ supabase: () => tdb, authorize: () => true, mailbox: () => config, send: async (c, m) => { sent.push(m); return { messageId: m.messageId }; }, now: () => mondayTen });
    const t1 = res(); await testing({ method: 'POST', body: { action: 'test' }, query: {} }, t1);
    assert.equal(t1.code, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, t1.body.to, 'to the owner');
    assert.notEqual(sent[0].to, 'leasing@bartonhillsapts.com', 'never to a partner');
    assert.equal(sent[0].subject, '[Test] Move-in help for Zilker Park residents', 'the first written email, marked as a test');
    assert.equal(t1.body.usedDraft, true);
    assert.equal(draftRows[0].status, 'draft', 'the draft is untouched');
    const refused = createPartnerOutreachHandler({ supabase: () => tdb, authorize: () => true, mailbox: () => config, send: async () => { const e = new Error('Invalid login'); e.response = '535 Authentication credentials invalid'; throw e; } });
    const t2 = res(); await refused({ method: 'POST', body: { action: 'test' }, query: {} }, t2);
    assert.equal(t2.code, 502);
    assert.match(t2.body.error, /535 Authentication credentials invalid/, "the mail server's own words");
    const none = createPartnerOutreachHandler({ supabase: () => tdb, authorize: () => true, mailbox: () => null });
    const t3 = res(); await none({ method: 'POST', body: { action: 'test' }, query: {} }, t3);
    assert.equal(t3.code, 409);
    const sample = fakeDb({ partner_outreach_control: [{ id: 1 }], partner_outreach_messages: [] });
    const sentSample = [];
    const t4 = res(); await createPartnerOutreachHandler({ supabase: () => sample, authorize: () => true, mailbox: () => config, send: async (c, m) => { sentSample.push(m); } })({ method: 'POST', body: { action: 'test' }, query: {} }, t4);
    assert.equal(t4.body.usedDraft, false);
    assert.ok(sentSample[0].text.includes(businessPostalAddress()), 'with nothing written yet, a sample with the real signature');
    assert.match(read('owner/assets/partner-outreach.js'), /data-po-action="test">Send me a test</);
  }
  const bad = res(); await handler({ method: 'POST', body: { action: 'blast' }, query: {} }, bad);
  assert.equal(bad.code, 400);
  const denied = res(); await createPartnerOutreachHandler({ supabase: () => db, authorize: () => false })({ method: 'GET', query: {} }, denied);
  assert.equal(denied.code, 401);
  ok();
}

// ── 10. Separation from booking email, and the schedule ──────────────────────
{
  const mailbox = read('api/_outreach-mailbox.js');
  assert.doesNotMatch(mailbox, /^import[^\n]*(resend|_email\.js)/im, 'outreach never goes through the booking email account');
  const outreachCron = read('api/cron/partner-outreach.js');
  assert.equal((outreachCron.match(/sendEmail\(/g) || []).length, 1, 'Resend is called in one place in the outreach cron');
  assert.match(outreachCron, /notify = \(message\) => sendEmail\(\{ \.\.\.message, to: ownerEmail\(\) \}\)/, 'and only ever to the owner: partners are never mailed through Resend');
  assert.match(read('api/cron/partner-inbox.js'), /notify\(\{\s*to: ownerEmail\(\)/, 'Resend is used only to tell the owner');
  assert.deepEqual([...MAILBOX_ENV], ['OUTREACH_EMAIL', 'OUTREACH_PASSWORD', 'OUTREACH_SMTP_HOST', 'OUTREACH_IMAP_HOST']);
  assert.equal(mailboxConfig({}), null);
  assert.equal(mailboxConfig({ OUTREACH_EMAIL: 'P@Out.com', OUTREACH_PASSWORD: 'x', OUTREACH_SMTP_HOST: 's', OUTREACH_IMAP_HOST: 'i' }).domain, 'out.com');
  const alias = mailboxConfig({ OUTREACH_EMAIL: 'partners@assembleatease.com', OUTREACH_LOGIN: 'Founder@assembleatease.com', OUTREACH_PASSWORD: 'x', OUTREACH_SMTP_HOST: 's', OUTREACH_IMAP_HOST: 'i' });
  assert.equal(alias.email, 'partners@assembleatease.com', 'mail goes out as the alias');
  assert.equal(alias.login, 'founder@assembleatease.com', 'signed in as the mailbox it delivers into');
  assert.match(read('api/_outreach-mailbox.js'), /auth: \{ user: config\.login \|\| config\.email/);
  assert.match(read('api/_outreach-mailbox.js'), /requireTLS: config\.smtpPort !== 465/, 'the password never crosses an unencrypted connection');
  const vercel = JSON.parse(read('vercel.json'));
  assert.ok(vercel.crons.some(c => c.path === '/api/cron/partner-outreach' && c.schedule === '*/15 * * * *'));
  assert.ok(vercel.crons.some(c => c.path === '/api/cron/partner-inbox' && c.schedule === '*/10 * * * *'));
  assert.equal(vercel.functions['api/cron/partner-outreach.js'].maxDuration, 300);
  const pkg = JSON.parse(read('package.json'));
  for (const dep of ['nodemailer', 'imapflow', 'mailparser']) assert.match(pkg.dependencies[dep], /^\d+\.\d+\.\d+$/, `${dep} is pinned`);
  const html = read('owner/index.html');
  assert.match(html, /<section id="partners-outreach"/);
  assert.match(html, /\/owner\/assets\/partner-outreach\.js/);
  ok();
}

// ── 11. Real messages: the headers a mail client threads by, and a bounce ────
{
  const nodemailer = (await import('nodemailer')).default;
  const { simpleParser } = await import('mailparser');
  const { sendOutreachEmail, summarizeParsed } = await import('../api/_outreach-mailbox.js');
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  let raw = null;
  const capture = { sendMail: async (opts) => { const info = await transport.sendMail(opts); raw = info.message; return { ...info, rejected: [] }; } };
  await sendOutreachEmail(config, { to: 'dana@bartonhillsapts.com', subject: 'Re: Move-in help', text: 'Hello\n-- sig', messageId: '<m2@outreach.example.com>', inReplyTo: '<m1@outreach.example.com>', references: ['<m1@outreach.example.com>'] }, { transport: capture });
  const parsed = await simpleParser(raw);
  assert.equal(parsed.from.value[0].name, 'AssembleAtEase Partnerships');
  assert.equal(parsed.from.value[0].address, config.email);
  assert.equal(parsed.messageId, '<m2@outreach.example.com>');
  assert.equal(parsed.inReplyTo, '<m1@outreach.example.com>', 'follow-ups thread under the first email');
  // One-to-one mail carries no bulk header (Gmail filed the first test under
  // Promotions, 2026-12-03); the opt-out is in the body of every email.
  assert.equal(parsed.headers.get('list'), undefined, 'no List-Unsubscribe: not marked as bulk mail');
  assert.match(outreachSignature(), /Reply "no" and we will not email again\./);
  assert.equal(parsed.html, false, 'plain text: what a person writes, and what filters trust');

  const reply = await simpleParser('From: Dana <dana@bartonhillsapts.com>\nTo: partners@outreach.example.com\nSubject: Re: Move-in help\nMessage-ID: <r1@them.com>\nIn-Reply-To: <m2@outreach.example.com>\nReferences: <m1@outreach.example.com> <m2@outreach.example.com>\n\nYes please.\n\nOn Mon, Dec 7, 2026 at 10:00 AM AssembleAtEase Partnerships wrote:\n> Hello\n');
  const r = summarizeParsed(reply, 7);
  assert.equal(r.from, 'dana@bartonhillsapts.com');
  assert.equal(r.text, 'Yes please.');
  assert.deepEqual(r.references, ['<m1@outreach.example.com>', '<m2@outreach.example.com>']);
  assert.equal(r.isBounce, false);
  const bounce = await simpleParser('From: Mail Delivery System <MAILER-DAEMON@mx.example.net>\nTo: partners@outreach.example.com\nSubject: Undelivered Mail Returned to Sender\nMessage-ID: <b1@mx>\n\nThe mail could not be delivered.\nMessage-ID: <m2@outreach.example.com>\n');
  const b = summarizeParsed(bounce, 8);
  assert.equal(b.isBounce, true);
  assert.ok(b.quotedIds.includes('<m2@outreach.example.com>'), 'a bounce names the email it returns');
  const ooo = summarizeParsed(await simpleParser('From: x@y.com\nAuto-Submitted: auto-replied\nSubject: Out of office\n\nAway until Monday.\n'), 9);
  assert.equal(ooo.autoReply, true);
  ok();
}

// ── 12. The four major hubs, in turn (owner, 2026-12-03: "4 major hubs") ─────
{
  const { pickAcrossMetros, OUTREACH_METROS, OUTREACH_FACTS } = await import('../api/_outreach-facts.js');
  assert.deepEqual([...OUTREACH_METROS], ['central_texas', 'houston', 'dallas_fort_worth', 'san_antonio']);
  const lead = (id, zip) => ({ id, address: `1 Main St, City, TX ${zip}` });
  const rows = [lead('a1', '78701'), lead('a2', '78704'), lead('a3', '78745'), lead('h1', '77002'), lead('h2', '77494'), lead('d1', '75201'), lead('s1', '78205')];
  assert.deepEqual(pickAcrossMetros(rows, 4, 0).map(r => r.id), ['a1', 'h1', 'd1', 's1'], 'one from each metro before a second from any');
  assert.deepEqual(pickAcrossMetros(rows, 2, 1).map(r => r.id), ['h1', 'd1'], 'the next run starts with the next metro');
  assert.deepEqual(pickAcrossMetros(rows, 6, 0).map(r => r.id), ['a1', 'h1', 'd1', 's1', 'a2', 'h2']);
  assert.deepEqual(pickAcrossMetros([lead('x1', '79401'), lead('a1', '78701')], 2, 0).map(r => r.id), ['a1', 'x1'], 'the hubs come first');
  assert.deepEqual(pickAcrossMetros([], 2, 0), []);

  // No email claims a local presence the business has not proven.
  const codes = t => outreachCopyViolations(t, { maxWords: 90 }).map(v => v.code);
  for (const claim of ['Our local pros can help.', 'We have pros in your area.', "We're local to Katy.", 'Serving your neighborhood every day.', 'Our team near your community is ready.']) {
    assert.ok(codes(claim).includes('local_claim'), claim);
  }
  assert.deepEqual(codes('Residents near Memorial Park settle in faster.'), [], 'their own place is theirs to mention');
  assert.ok(OUTREACH_FACTS.every(f => !/\blocal\b|\baustin\b/i.test(f)), 'the facts claim no local presence and name no city');
  for (const file of ['api/_outreach-ai.js', 'api/_outreach-research.js', 'api/_outreach-writer.js', 'api/_outreach-inbox.js']) {
    assert.doesNotMatch(read(file), /Austin/, `${file} works for every metro`);
  }
  const cron = read('api/cron/partner-outreach.js');
  assert.match(cron, /const fresh = pickAcrossMetros\(freshPool \|\| \[\], RESEARCH_PER_RUN, turn\);/, 'research rotates between metros');
  assert.match(cron, /const ready = pickAcrossMetros\(waiting, WRITE_PER_RUN, turn\);/, 'and so does writing');
  ok();
}

// ── 13. Lists past 1,000 rows are read whole (2026-12-03: 1,196 partners) ───
{
  const { readAllRows, PAGE_SIZE } = await import('../api/_paged-read.js');
  const all = Array.from({ length: 2500 }, (_, i) => ({ id: i }));
  const ranges = [];
  const pager = () => ({ range: async (a, b) => { ranges.push([a, b]); return { data: all.slice(a, b + 1), error: null }; } });
  const whole = await readAllRows(pager);
  assert.equal(whole.data.length, 2500, 'every row, not the first 1,000');
  assert.deepEqual(ranges, [[0, 999], [1000, 1999], [2000, 2999]]);
  assert.equal(PAGE_SIZE, 1000);
  let n = 0;
  const failing = () => ({ range: async () => (n++ ? { data: null, error: { message: 'down' } } : { data: all.slice(0, 1000), error: null }) });
  const partial = await readAllRows(failing);
  assert.deepEqual([partial.data.length, partial.error.message], [0, 'down'], 'a failed page fails the read, never a partial list');
  const huge = await readAllRows(() => ({ range: async (a, b) => ({ data: Array.from({ length: b - a + 1 }, (_, i) => ({ id: a + i })), error: null }) }), { max: 3000 });
  assert.equal(huge.data.length, 0);
  assert.match(huge.error.message, /refusing to return a partial list/);
  for (const [file, pattern] of [
    ['api/owner/partners.js', /readAllRows\(\(\) => sb\.from\('partner_leads'\)/],
    ['api/owner/partner-outreach.js', /readAllRows\(\(\) => sb\.from\('partner_leads'\)/],
    ['api/cron/partner-inbox.js', /readAllRows\(\(\) => sb\.from\('partner_outreach_messages'\)/],
    ['scripts/import-partner-leads.mjs', /\.range\(from, from \+ 999\)/],
  ]) assert.match(read(file), pattern, `${file} reads the whole list`);
  assert.match(read('api/cron/partner-outreach.js'), /\.in\('partner_id', poolIds\.slice\(i, i \+ 150\)\)/, 'intros checked in batches that fit the request');
  ok();
}

// ── 14. Every sent email is in the mailbox's Sent folder ────────────────────
// 2026-12-04: the owner opened partners@ in IONOS and saw none of the emails
// the agent had sent. SMTP keeps no copy; the inbox cron files one.
{
  const { pickSentFolder, saveSentCopies } = await import('../api/_outreach-mailbox.js');
  const { syncSentFolder } = await import('../api/cron/partner-inbox.js');
  const { simpleParser } = await import('mailparser');
  assert.equal(pickSentFolder([{ path: 'INBOX', name: 'INBOX' }, { path: 'Gesendete Objekte', name: 'Gesendete Objekte', specialUse: '\\Sent' }]), 'Gesendete Objekte', 'the folder the server marks as Sent');
  assert.equal(pickSentFolder([{ path: 'INBOX' }, { path: 'Sent Items', name: 'Sent Items' }]), 'Sent Items', 'or the usual name');
  assert.equal(pickSentFolder([{ path: 'INBOX.Sent', name: 'Sent' }]), 'INBOX.Sent');
  assert.equal(pickSentFolder([{ path: 'INBOX', name: 'INBOX' }]), null);

  // A fake IMAP server holding one of the two emails already.
  const appended = [];
  let loggedOut = false;
  const imap = {
    connect: async () => {}, logout: async () => { loggedOut = true; },
    list: async () => [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent Items', name: 'Sent Items', specialUse: '\\Sent' }],
    getMailboxLock: async (path) => { assert.equal(path, 'Sent Items'); return { release() {} }; },
    search: async (query, opts) => { assert.ok(query.since instanceof Date); assert.equal(opts.uid, true); return [41]; },
    fetch: async function* () { yield { uid: 41, envelope: { messageId: '<m1@outreach.example.com>' } }; },
    append: async (path, raw, flags, date) => { appended.push({ path, raw, flags, date }); },
  };
  const result = await saveSentCopies(config, [
    { messageId: '<m1@outreach.example.com>', to: 'a@x.com', subject: 'One', text: 'Hi A,\n\nFirst.', sentAt: '2026-12-04T15:01:00Z' },
    { messageId: '<m2@outreach.example.com>', to: 'dana@bartonhillsapts.com', subject: 'Re: Move-in help', text: 'Hello Dana\n-- sig', inReplyTo: '<m1@outreach.example.com>', sentAt: '2026-12-04T16:30:00Z' },
  ], { client: imap });
  assert.deepEqual(result, { folder: 'Sent Items', saved: ['<m2@outreach.example.com>'], alreadyThere: 1 }, 'one already there is never filed twice');
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0].flags, ['\\Seen'], 'filed as read, like any sent mail');
  assert.equal(appended[0].date.toISOString(), '2026-12-04T16:30:00.000Z', 'dated when it was sent');
  const copy = await simpleParser(appended[0].raw);
  assert.equal(copy.from.value[0].address, config.email);
  assert.equal(copy.from.value[0].name, 'AssembleAtEase Partnerships');
  assert.equal(copy.to.value[0].address, 'dana@bartonhillsapts.com');
  assert.equal(copy.subject, 'Re: Move-in help');
  assert.equal(copy.messageId, '<m2@outreach.example.com>');
  assert.equal(copy.inReplyTo, '<m1@outreach.example.com>');
  assert.equal(copy.text.trim(), 'Hello Dana\n-- sig');
  assert.equal(loggedOut, true);

  // The sync rebuilds the text exactly as it was sent.
  const db = fakeDb({ partner_outreach_messages: [
    { id: 'i1', direction: 'out', status: 'sent', step: 'intro', to_email: 'jesse@crew.com', subject: 'Crews', body: 'Hi Jesse, your crews handle the move.', message_id: '<i1@outreach.example.com>', sent_at: new Date(mondayTen - 3600000).toISOString() },
    { id: 'r1', direction: 'out', status: 'sent', step: 'reply', to_email: 'dana@x.com', subject: 'Re: Hi', body: 'Thanks Dana,\nsee you.', message_id: '<r1@outreach.example.com>', in_reply_to: '<t@them.com>', sent_at: new Date(mondayTen - 1800000).toISOString() },
    { id: 'd1', direction: 'out', status: 'draft', step: 'follow_up_1', body: 'later', message_id: null },
    { id: 'n1', direction: 'in', status: 'received', step: 'inbound', body: 'hi', message_id: '<in@them.com>', sent_at: null },
  ] });
  let handed = null;
  const synced = await syncSentFolder({ sb: db, config, now: () => mondayTen, saveSent: async (cfg, messages) => { handed = messages; return { folder: 'Sent', saved: messages.map(m => m.messageId), alreadyThere: 0 }; } });
  assert.equal(synced.saved, 2);
  assert.deepEqual(handed.map(m => m.messageId), ['<i1@outreach.example.com>', '<r1@outreach.example.com>'], 'only sent emails, never drafts or received mail');
  assert.equal(handed[0].text, 'Hi Jesse,\n\nYour crews handle the move.', 'an intro as the sender formatted it');
  assert.equal(handed[1].text, 'Thanks Dana,\nsee you.', 'a reply exactly as stored');
  assert.equal(handed[1].inReplyTo, '<t@them.com>');

  // A Sent-folder failure is recorded on the run and never stops the inbox.
  const control = [{ id: 1, paused: false, imap_uid_validity: 77, imap_last_uid: 12 }];
  const d2 = fakeDb({ partner_outreach_control: control, partner_outreach_messages: [
    { id: 's1', direction: 'out', status: 'sent', step: 'intro', to_email: 'a@x.com', subject: 'S', body: 'Hi A, b.', message_id: '<s1@outreach.example.com>', sent_at: new Date().toISOString() },
  ] });
  process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-secret';
  const inbox = createPartnerInbox({ getSb: () => d2, mailbox: () => config, verify: async () => true,
    read: async () => ({ uidValidity: 77, lastUid: 15, messages: [] }), saveSent: async () => { throw new Error('IMAP APPEND refused'); },
    notify: async () => ({ ok: true }), log: async () => {} });
  const out = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await inbox({ headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }, out);
  assert.equal(out.code, 200, 'the inbox still ran');
  assert.equal(control[0].imap_last_uid, 15, 'and recorded its read position');
  assert.match(out.body.errors.join(' '), /Sent folder: IMAP APPEND refused/, 'the failure is on the run, retried next time');
  const inboxSrc = read('api/cron/partner-inbox.js');
  assert.ok(inboxSrc.indexOf('await syncSentFolder(') > inboxSrc.indexOf("await sb.from('partner_outreach_control').update({"), 'filed after the inbox, never instead of it');
  assert.doesNotMatch(read('api/_outreach-mailbox.js').slice(read('api/_outreach-mailbox.js').indexOf('export async function saveSentCopies')), /sendMail|smtpTransport/, 'filing a copy never sends anything');
  ok();
}

// ── 15. When the AI is down or out of credit (2026-12-05) ────────────────────
{
  const Anthropic = (await import('@anthropic-ai/sdk')).default;
  const creditError = () => Anthropic.APIError.generate(400,
    { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, undefined, new Headers());
  let calls = 0;
  const empty = { beta: { messages: { create: async () => { calls += 1; throw creditError(); } } } };

  // A reply the AI cannot read is kept, stops the follow-ups and goes to the owner.
  const unread = await decideInbound({ client: empty, partner: researched, thread: [], inbound: { text: 'Sounds interesting, who do I talk to?' } });
  assert.equal(unread.classification, 'other');
  assert.equal(unread.needsOwner, true);
  assert.equal(unread.reply, '', 'nothing is sent back');
  assert.match(unread.ownerNote, /could not read this reply .*credit balance is too low.*Follow-ups to this partner are stopped\./);
  assert.equal(INBOX_ACTIONS.other.stopSequence, true);
  assert.equal(INBOX_ACTIONS.other.alertOwner, true);

  // Research stops at the first credit failure; nobody is marked as failed for it.
  calls = 0;
  const leads = [
    { id: 'n1', name: 'First Movers', kind: 'mover', city: 'Austin', website: 'https://first.example.com/', email: null, stage: 'to_contact', outreach_state: 'new', researched_at: null, outreach_error: null, rank: 1, service_zip: '78701' },
    { id: 'n2', name: 'Second Realty', kind: 'realtor', city: 'Austin', website: 'https://second.example.com/', email: null, stage: 'to_contact', outreach_state: 'new', researched_at: null, outreach_error: null, rank: 2, service_zip: '78701' },
  ];
  const d = fakeDb({ partner_outreach_control: [{ id: 1, paused: false }], partner_leads: leads });
  const told = [];
  const siteFetch = async (url) => ({ ok: true, url, headers: { get: () => 'text/html' }, text: async () => '<html><body><p>We move homes across Austin.</p></body></html>' });
  const out = res();
  await createPartnerOutreach({ getSb: () => d, client: () => empty, fetchImpl: siteFetch, mailbox: () => null, notify: async (m) => { told.push(m); return { ok: true }; },
    log: async () => {}, now: () => mondayTen })(authed, out);
  assert.equal(calls, 1, 'one failed call, then no more this run');
  assert.ok(leads.every(l => l.researched_at === null && l.outreach_error === null), 'no partner is marked as failed for an empty account');
  assert.equal(told.length, 1);
  assert.equal(told[0].subject, 'AI credit is used up');
  assert.equal(told[0].meta.dedupeWindowMin, 360, 'once every six hours, not every run');
  assert.match(told[0].html, /credit balance is too low/);
  assert.match(told[0].html, /Emails already written still go out on schedule\./);
  assert.match(told[0].html, /Plans &amp; Billing/);
  assert.equal(out.body.errors.filter(e => /credit balance/.test(e)).length, 1, 'one line on the run, not one per partner');
  ok();
}

console.log(`PASS partner outreach (${checks} groups): agents research each partner's own site, write short specific emails within the rules, send one-to-one from the outreach mailbox (never Resend) at a warm-up pace, brake on bounces and opt-outs, read and answer replies, honour "no" at once, and tell the owner only when a person is needed.`);

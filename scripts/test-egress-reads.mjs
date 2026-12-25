#!/usr/bin/env node
// Database egress, 2026-12-25. The Supabase Free plan meters every byte the API
// sends back (5 GB a month). On Dec 24 the platform sent 563 MB in one day,
// 98% of it from reads that asked for far more than they used:
//   - the owner dashboard kept polling Live Ops and the bookings list while the
//     tab sat in the background, and Live Ops reloaded the bookings each time
//   - three menu badges each downloaded a whole table to show one number
//     (every partner with its research, every Easer profile with its photo,
//     every column of 500 cases)
//   - the partner-outreach cron read every column of every ready lead every
//     15 minutes to pick two
//   - the AI assist cron read every column of every case ever opened every
//     five minutes to review the open ones
// Over quota, every API call returns 402 and the whole platform stops. These
// checks hold each read to what its reader uses, and check that each badge
// still counts exactly what the full view counts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPartnersHandler } from '../api/owner/partners.js';
import { summarizePartners } from '../api/_partners.js';
import { countPendingEasers, PENDING_COUNT_COLUMNS } from '../api/assembler/_pending-count.js';
import { normalizeAssemblerProfile } from '../api/_assembler-state.js';

const read = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const between = (text, start, end) => {
  const i = text.indexOf(start);
  assert.ok(i >= 0, `${start} exists`);
  const j = text.indexOf(end, i + start.length);
  return text.slice(i, j < 0 ? undefined : j);
};
let passed = 0;
const ok = () => { passed += 1; };

// A small fake of the query builder: records what was asked, answers rows.
function fakeDb(tables) {
  const calls = [];
  const from = (table) => {
    const q = { table, select: null, filters: [] };
    calls.push(q);
    const rows = () => {
      let out = [...(tables[table] || [])];
      for (const f of q.filters) out = out.filter(f);
      return out;
    };
    const chain = {
      select(cols) { q.select = cols; return chain; },
      eq(col, v) { q.filters.push(r => r[col] === v); return chain; },
      in(col, vs) { q.filters.push(r => vs.includes(r[col])); return chain; },
      not(col, op, v) { if (op === 'is' && v === null) q.filters.push(r => r[col] != null); return chain; },
      order() { return chain; },
      limit() { return chain; },
      range(a, b) { return Promise.resolve({ data: rows().slice(a, b + 1), error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: rows(), error: null }).then(resolve, reject); },
    };
    return chain;
  };
  return { from, calls };
}
function response() {
  return { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

// ── 1. A hidden owner tab does not poll ─────────────────────────────────────
{
  const owner = read('owner/index.html');
  assert.match(owner, /_bookingsTimer = setInterval\(function \(\) \{ if \(!document\.hidden\) loadBookings\(\); \}, 60000\);/,
    'the bookings list polls only while the tab is visible');
  assert.match(owner, /_liveOpsTimer = setInterval\(function \(\) \{ if \(!document\.hidden\) loadLiveOps\(\); \}, 30000\);/,
    'Live Ops polls only while the tab is visible');
  assert.match(owner, /_badgesTimer = setInterval\(function\(\) \{ if \(!document\.hidden\) refreshNavBadges\(\); \}, 60000\);/,
    'the menu badges poll only while the tab is visible');
  const liveOps = between(owner, 'async function loadLiveOps()', '} catch(e) {');
  assert.doesNotMatch(liveOps, /loadBookings\(/, 'Live Ops does not reload every booking on each of its refreshes');
  assert.match(owner, /document\.addEventListener\('visibilitychange', function\(\) \{\n    if \(document\.hidden \|\| !ownerSessionToken \|\| \$layout\.classList\.contains\('hidden'\)\) return;\n    loadBookings\(\);\n    if \(currentView === 'liveops'\) loadLiveOps\(\);\n    refreshNavBadges\(\);/,
    'coming back to the tab refreshes the bookings, Live Ops and the badges at once');
  const logout = between(owner, 'function logout(expired)', 'setTimeout(');
  assert.match(logout, /stopLiveOps\(\);/, 'signing out stops the Live Ops refresh');
  const badges = between(owner, 'function refreshNavBadges()', 'Brute-force lockout');
  assert.match(badges, /fetch\('\/api\/assembler\/list\?badge=1'/, 'the Easer badge asks for its count only');
  assert.doesNotMatch(read('owner/assets/messages.js'), /setInterval/, 'the messages badge has one timer, the dashboard\'s');
  ok();
}

// ── 2. Easer and customer pages stop polling in a hidden tab ────────────────
{
  assert.match(read('assembler/my-assignments.html'), /const assignmentsPoll = setInterval\(function\(\) \{\n(?:\s*\/\/[^\n]*\n)?\s*if \(document\.visibilityState !== 'visible'\) return;\n\s*refreshAssignments\(false\);/,
    'my-assignments polls only while visible');
  assert.match(read('track.html'), /_trackPollTimer = setInterval\(function \(\) \{ if \(!document\.hidden\) silentRefreshBooking\(\); \}, 25000\);/,
    'the tracking page polls only while visible');
  ok();
}

// ── 3. The partners badge counts the same follow-ups as the panel ───────────
{
  const now = new Date('2026-12-25T18:00:00Z');
  const partners = [
    { id: 'p1', stage: 'to_contact', follow_up_on: '2026-12-20', research: 'x'.repeat(5000) },
    { id: 'p2', stage: 'contacted', follow_up_on: '2026-12-25' },
    { id: 'p3', stage: 'contacted', follow_up_on: '2026-12-30' },
    { id: 'p4', stage: 'not_a_fit', follow_up_on: '2026-12-01' },
    { id: 'p5', stage: 'to_contact', follow_up_on: null },
  ];
  const db = fakeDb({ partner_leads: partners });
  const res = response();
  await createPartnersHandler({ authorize: () => true, supabase: () => db, now: () => now, seed: [] })({ method: 'GET', query: { badge: '1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.followUpDue, summarizePartners(partners, now).followUpDue, 'same rule, same answer as the panel summary');
  assert.equal(db.calls.length, 1, 'one read, no booking or account lookups');
  assert.equal(db.calls[0].select, 'id, stage, follow_up_on', 'three columns, never research');
  const panel = read('owner/assets/partners.js');
  assert.match(panel, /fetch\('\/api\/owner\/partners\?badge=1'/, 'the badge uses the small read');
  assert.doesNotMatch(between(panel, 'async function loadBadge()', 'if (!state.badgeStarted)'), /state\.data\s*=/,
    'the badge never replaces the panel\'s list with its small answer');
  const route = read('api/owner/partners.js');
  assert.doesNotMatch(between(route, 'async function readPartners(sb)', '\n}\n'), /select\('\*'\)/, 'the panel list names its columns');
  assert.doesNotMatch(route.match(/const PANEL_COLUMNS = '([^']+)'/)[1], /research|outreach_/, 'the panel list leaves research and outreach out');
  ok();
}

// ── 4. The Easer badge counts pending exactly as the full list does ─────────
{
  const profiles = [
    { id: 'e1', role: 'assembler', status: 'pending', tier: null, application_status: 'pending', profile_photo: 'data:'.padEnd(4000, 'x') },
    { id: 'e2', role: 'assembler', status: 'active', tier: 'starter', application_status: 'approved' },
    { id: 'e3', role: 'assembler', status: null, tier: null, application_status: null },
    { id: 'e4', role: 'assembler', status: 'suspended', tier: 'suspended', application_status: 'approved' },
    { id: 'e5', role: 'assembler', status: 'rejected', tier: null, application_status: 'rejected' },
    { id: 'c1', role: 'customer', status: 'pending' },
  ];
  const db = fakeDb({ profiles });
  const { pending, error } = await countPendingEasers(db);
  assert.equal(error, undefined);
  const fullRule = profiles.filter(p => p.role === 'assembler').map(normalizeAssemblerProfile).filter(a => a.status === 'pending').length;
  assert.equal(pending, fullRule, 'the badge and stats.pending use one rule');
  assert.equal(pending, 2);
  assert.equal(db.calls[0].select, PENDING_COUNT_COLUMNS);
  assert.doesNotMatch(PENDING_COUNT_COLUMNS, /profile_photo|\*/, 'never the photo');
  const list = read('api/assembler/list.js');
  assert.match(list, /if \(req\.query\?\.badge === '1'\) \{\n\s*const \{ pending, error \} = await countPendingEasers\(sb\);/, 'the badge answers before the full read');
  assert.match(list, /pending:\s+assemblers\.filter\(a => a\.status === 'pending'\)\.length/, 'the full list still counts pending the same way');
  ok();
}

// ── 5. The cases badge counts what the list summary counts ──────────────────
{
  const route = read('api/owner/cases.js');
  assert.match(route, /if \(normalize\(req\.query\?\.badge\) === '1'\) return loadCaseBadge\(\{ sb, res \}\);/);
  const badge = between(route, 'async function loadCaseBadge', '\n}\n');
  assert.match(badge, /\.select\('id, status, booking_id'\)/, 'three columns');
  assert.match(badge, /visibleOperationCases\(rows, bookingMap\)/, 'test-booking cases hidden by the same rule as the list');
  assert.match(badge, /summarizeOperationCases\(visible\)\.ownerActionRequired/, 'the same count function as the list summary');
  assert.match(read('owner/assets/cases.js'), /request\('\/api\/owner\/cases\?status=active&badge=1'\)/);
  ok();
}

// ── 6. Crons read what they use ─────────────────────────────────────────────
{
  const outreach = read('api/cron/partner-outreach.js');
  const pool = between(outreach, 'const { data: readyPool', ';');
  assert.doesNotMatch(pool, /select\('\*'\)/, 'choosing who to write to reads five columns');
  assert.match(pool, /select\('id, email, address, outreach_error, researched_at'\)/);
  assert.match(outreach, /const ready = pickAcrossMetros\(waiting, WRITE_PER_RUN, turn\);\n\s*let readyRows = \[\];\n\s*if \(ready\.length\) \{\n\s*const \{ data: full, error: fullError \} = await sb\.from\('partner_leads'\)\.select\('\*'\)\.in\('id', ready\.map\(p => p\.id\)\);/,
    'the full row is read only for the partners picked');
  assert.match(outreach, /for \(const partner of readyRows\)/, 'and the writer gets that full row');

  const runner = read('api/_ai-assist-runner.js');
  const review = between(runner, 'export async function reviewCasesForClosing', 'for (const operationCase of open)');
  assert.match(review, /\.select\('\*'\)\.in\('status', OPEN_STATUSES\)/, 'only open cases are read in full');
  assert.match(review, /\.select\('id, case_ref, case_type, status, booking_id, customer_email, customer_phone, created_at'\)/,
    'earlier cases are read with the columns the duplicate check compares');
  assert.doesNotMatch(runner, /earlierCases: all\b/, 'no caller still passes the old all-cases list');
  assert.match(between(runner, 'export async function reconcileDrafts', 'const { data: drafts'), /select\('id, kind, booking_id, sms_conversation_id, source_created_at, audience, draft_body'\)/);
  assert.match(read('api/owner/partner-outreach.js'), /select\('id, name, kind, city, stage, outreach_state, last_reply_at'\)/, 'the outreach panel reads what it shows');
  ok();
}

console.log(`Egress reads: ${passed} checks passed (hidden tabs do not poll, badges read one count by the panel's own rule, crons read what they use).`);

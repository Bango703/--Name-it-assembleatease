#!/usr/bin/env node
// A function a migration closes to the public must be closed to anon too.
//
// Supabase grants EXECUTE on every function in the public schema to anon and
// authenticated directly, not through PUBLIC. So `REVOKE ... FROM PUBLIC` on
// its own leaves the function callable with the anon key that ships in the
// site's JavaScript, through /rest/v1/rpc. Migration 068 did exactly that for
// the Resend delivery functions; the Security Advisor found it on 2026-12-25
// and migration 155 closed it.
//
// Two rules, read from api/migrations/*.sql (comments stripped):
//   1. Every function revoked FROM PUBLIC is also revoked FROM anon, in that
//      migration or a later one.
//   2. Every SECURITY DEFINER function created in a migration is either
//      revoked FROM anon (in that or a later migration) or granted TO anon on
//      purpose. A definer function runs as its owner, so leaving it open to
//      the anon key is a decision, never a default.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve('api/migrations');
const files = fs.readdirSync(dir).filter(f => /^\d+.*\.sql$/.test(f)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
const failures = [];

const stripComments = sql => sql.replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const fnKey = raw => raw.replace(/"/g, '').replace(/^public\./i, '').trim().toLowerCase();
const rolesOf = list => list.split(',').map(r => r.trim().toLowerCase().replace(/;$/, ''));

const revokes = [];   // { file, order, fn, roles }
const grants = [];    // { file, order, fn, roles }
const definers = [];  // { file, order, fn }
const drops = [];     // { order, fn } — DROP then CREATE resets grants to Supabase's defaults

files.forEach((file, order) => {
  const sql = stripComments(fs.readFileSync(path.join(dir, file), 'utf8'));
  for (const m of sql.matchAll(/REVOKE\s+(?:ALL|EXECUTE)(?:\s+PRIVILEGES)?\s+ON\s+FUNCTION\s+([\w."]+)\s*\([^)]*\)\s+FROM\s+([^;]+);/gi)) {
    revokes.push({ file, order, fn: fnKey(m[1]), roles: rolesOf(m[2]) });
  }
  for (const m of sql.matchAll(/GRANT\s+(?:ALL|EXECUTE)(?:\s+PRIVILEGES)?\s+ON\s+FUNCTION\s+([\w."]+)\s*\([^)]*\)\s+TO\s+([^;]+);/gi)) {
    grants.push({ file, order, fn: fnKey(m[1]), roles: rolesOf(m[2]) });
  }
  // CREATE [OR REPLACE] FUNCTION name(...) ... AS $tag$ body $tag$ — look for
  // SECURITY DEFINER between the signature and the body.
  for (const m of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w."]+)\s*\(([\s\S]*?)\$(\w*)\$/gi)) {
    if (/SECURITY\s+DEFINER/i.test(m[2])) definers.push({ file, order, fn: fnKey(m[1]) });
  }
  for (const m of sql.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([\w."]+)/gi)) drops.push({ order, fn: fnKey(m[1]) });
});

const closedToAnonAtOrAfter = (fn, order) => revokes.some(r => r.fn === fn && r.order >= order && r.roles.includes('anon'));
const grantedToAnon = fn => grants.some(g => g.fn === fn && g.roles.includes('anon'));

// Rule 1.
const publicOnly = new Map();
for (const r of revokes) {
  if (!r.roles.includes('public') || r.roles.includes('anon')) continue;
  if (closedToAnonAtOrAfter(r.fn, r.order)) continue;
  if (!publicOnly.has(r.fn)) publicOnly.set(r.fn, r.file);
}
for (const [fn, file] of publicOnly) {
  failures.push(`${file}: ${fn} is revoked FROM PUBLIC only. Supabase grants anon and authenticated directly, so add "FROM PUBLIC, anon, authenticated" in a new migration.`);
}

// Rule 2. CREATE OR REPLACE keeps a function's grants, so the creation that
// counts is the first one after the function was last dropped (a DROP and a
// fresh CREATE hand anon EXECUTE again).
const seenDefiner = new Map();
for (const d of definers) {
  const lastDrop = Math.max(-1, ...drops.filter(x => x.fn === d.fn && x.order <= d.order).map(x => x.order));
  const current = seenDefiner.get(d.fn);
  if (!current || lastDrop >= current.order) seenDefiner.set(d.fn, d);
}
for (const [fn, d] of seenDefiner) {
  if (closedToAnonAtOrAfter(fn, d.order) || grantedToAnon(fn)) continue;
  failures.push(`${d.file}: SECURITY DEFINER function ${fn} is never revoked FROM anon and never granted TO anon on purpose.`);
}

// Rule 1 must have caught the 068 shape before 155 existed: prove the matcher
// still sees it, so a regex drift cannot pass this guard silently.
const sample = stripComments('REVOKE ALL ON FUNCTION public.x_v1(TEXT) FROM PUBLIC;');
if (!/REVOKE\s+(?:ALL|EXECUTE)(?:\s+PRIVILEGES)?\s+ON\s+FUNCTION\s+([\w."]+)\s*\([^)]*\)\s+FROM\s+([^;]+);/i.test(sample)) {
  failures.push('matcher no longer recognises a bare REVOKE ... FROM PUBLIC statement');
}
if (!revokes.some(r => r.fn === 'apply_resend_delivery_event_v1' && r.roles.includes('anon'))) {
  failures.push('apply_resend_delivery_event_v1 is not revoked FROM anon in any migration (migration 155).');
}
if (definers.length < 10) failures.push(`only ${definers.length} SECURITY DEFINER functions found; the matcher has drifted`);

if (failures.length) {
  console.error(`definer-revoke-anon: FAIL (${failures.length})`);
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log(`definer-revoke-anon: PASS (${definers.length} definer functions, ${revokes.length} revokes checked across ${files.length} migrations)`);

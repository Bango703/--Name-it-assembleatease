#!/usr/bin/env node
// Every function runs next to the database (owner report 2026-12-18: Easer
// actions took seconds).
//
// The Supabase database is in AWS us-west-2 (db.<ref>.supabase.co resolves
// inside 2600:1f13::/36, which AWS lists as us-west-2). Vercel ran the
// functions in iad1 (Washington, D.C.), so every query crossed the country:
// one sequential database call measured p50 202 ms in production, and an Easer
// status tap makes 16-20 of them. pdx1 is Vercel's Portland region (us-west-2).
//
// If the database ever moves, change both together: this check and the
// "regions" line in vercel.json.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(path.join(root, 'vercel.json'), 'utf8'));

const EXPECTED = ['pdx1'];
const problems = [];

if (JSON.stringify(config.regions) !== JSON.stringify(EXPECTED)) {
  problems.push(`vercel.json "regions" must be ${JSON.stringify(EXPECTED)} (the database's region); found ${JSON.stringify(config.regions)}`);
}
for (const [pattern, settings] of Object.entries(config.functions || {})) {
  if (settings && Object.prototype.hasOwnProperty.call(settings, 'regions')) {
    problems.push(`vercel.json functions["${pattern}"] overrides regions; every function talks to the same database`);
  }
}

if (problems.length) {
  console.error('Function region check FAILED');
  for (const problem of problems) console.error('  - ' + problem);
  process.exit(1);
}
console.log('Function region check passed: all functions run in pdx1, next to the database.');

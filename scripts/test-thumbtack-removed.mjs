#!/usr/bin/env node
// The lead marketplace the owner stopped using on 2026-11-16 is no longer part
// of AssembleAtEase (owner, 2026-12-23: "remove it completely"; branch
// chore/remove-thumbtack). This guard keeps it out. It fails when:
//   (a) the name appears in a live file: server code, the owner, Easer and
//       customer pages, the native apps, tests, scripts, site config, or the
//       living docs that say what the platform does today;
//   (b) a file deleted by either removal (2026-11-17, #460; 2026-12-23) is back;
//   (c) the two past jobs stop counting from Stripe: usesOwnerCreatedStripePayment
//       (api/_owner-easer.js) must stay true for both historical shapes and
//       false for an offline-recorded or website booking.
//
// Not scanned, on purpose: api/migrations/ (applied schema history, Article 7;
// the columns external_platform, external_agreement_verified_at,
// external_payment_reference and external_payment_authorization_expires_at
// stay, with the two booking rows), dated records and competitor research
// (docs/decisions/, docs/incidents/, business-artifacts/ except the SEO kit
// checklist), CLAUDE.md (its board names competitors) and .claude/settings.json
// (the coding assistant's own permission list, not part of the platform; only
// the owner edits it). Inside the scan, the only lines allowed to carry the
// name are the ALLOWED_LINES below, each with its reason; an allowance that no
// longer matches exactly one line fails too, so the list cannot go stale or
// grow quietly. A new competitor comparison in a live file (a price check in
// docs/business-rules/, say) is allowed: add its line here with the reason.
// Prints every offending file:line, then exits non-zero if anything failed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const SELF = 'scripts/test-thumbtack-removed.mjs';
const NAME = /thumbtack/i;
// The guard's own name is the one unavoidable use: its package.json entry and
// the docs that point at it.
const SELF_NAME = /(?:scripts\/)?test-thumbtack-removed(?:\.mjs)?/gi;

const failures = [];
const fail = message => failures.push(message);

// ---------------------------------------------------------------- (a) scope
// Every tracked file is live (code, pages, apps, tests, scripts, config, docs)
// except the history kept by the Chairman's ruling.
const NOT_SCANNED_DIRS = ['api/migrations/', 'docs/decisions/', 'docs/incidents/', 'business-artifacts/'];
// .claude/settings.json is the coding assistant's permission list: harness
// config, not platform code, and a permission change is the owner's to make.
const NOT_SCANNED_FILES = [SELF, 'CLAUDE.md', '.claude/settings.json'];
// A living checklist inside business-artifacts/: it listed the platform as one
// of our listings.
const SCANNED_ANYWAY = ['business-artifacts/seo-authority-kit.md'];

function inScope(path) {
  if (SCANNED_ANYWAY.includes(path)) return true;
  if (NOT_SCANNED_FILES.includes(path)) return false;
  return !NOT_SCANNED_DIRS.some(dir => path.startsWith(dir));
}

const ALLOWED_LINES = [
  {
    file: 'docs/business-rules/pricing-model-v1.md',
    starts: '- Watch two prices against real bookings:',
    why: 'competitor price comparison (treadmill assembly above the competitor average), not our channel',
  },
  {
    file: 'docs/work-in-progress.md',
    starts: '- Objective: bookable from Claude, ChatGPT and other assistants, as TaskRabbit,',
    why: 'competitor reference: how other marketplaces are bookable from AI assistants',
  },
  {
    file: 'docs/current-state.md',
    starts: '- **Thumbtack removed** (owner, 2026-12-23',
    why: 'the dated removal record',
  },
  {
    file: 'docs/knowledge-index.md',
    starts: '- Thumbtack removed (owner, 2026-12-23',
    why: 'the dated removal record and the pointer to this guard',
  },
];

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  .split('\0').filter(Boolean);

const allowanceHits = new Map(ALLOWED_LINES.map(a => [a, 0]));
const offenders = [];
let scanned = 0;

for (const path of tracked) {
  if (!inScope(path)) continue;
  const abs = root + path;
  if (!existsSync(abs)) continue; // deleted in the working tree, not yet staged
  if (NAME.test(path)) offenders.push(`${path}: the file name itself`);
  const buf = readFileSync(abs);
  if (buf.includes(0)) continue; // binary (images, fonts)
  scanned += 1;
  const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, i) => {
    if (!NAME.test(line.replace(SELF_NAME, ''))) return;
    const allowance = ALLOWED_LINES.find(a => a.file === path && line.startsWith(a.starts));
    if (allowance) { allowanceHits.set(allowance, allowanceHits.get(allowance) + 1); return; }
    offenders.push(`${path}:${i + 1}: ${line.trim().slice(0, 180)}`);
  });
}

if (offenders.length) {
  fail(`the name still appears in ${offenders.length} place(s) in live files:\n  ${offenders.join('\n  ')}`);
}
for (const [allowance, hits] of allowanceHits) {
  if (hits !== 1) {
    fail(`ALLOWED_LINES entry for ${allowance.file} ("${allowance.starts}", ${allowance.why}) matches ${hits} line(s), expected exactly 1: update or delete the allowance`);
  }
}

// ---------------------------------------------------------- (b) deleted files
const DELETED = [
  // Removed 2026-11-17 (#460).
  'api/owner/thumbtack.js',
  'api/webhooks/thumbtack.js',
  'owner/assets/thumbtack.js',
  'scripts/test-thumbtack-owner-area.mjs',
  // Removed 2026-12-23.
  'api/owner/create-thumbtack-payment-link.js',
  'scripts/test-thumbtack-external-bookings.mjs',
  'scripts/test-thumbtack-stripe-authorization.mjs',
  'tests/e2e/owner-thumbtack-retired.spec.mjs',
  'docs/thumbtack-owner-area.md',
];
for (const path of DELETED) {
  if (existsSync(root + path)) fail(`${path} exists again; it was deleted by the removal`);
}

// ------------------------------------------------ (c) the two past jobs count
// An owner-created job whose money went through our Stripe is counted from
// Stripe like any card booking (Rule 5): revenue, tax, fees, Easer pay and the
// owner monitors all read this one predicate.
let usesOwnerCreatedStripePayment;
try {
  ({ usesOwnerCreatedStripePayment } = await import('../api/_owner-easer.js'));
} catch (err) {
  fail(`api/_owner-easer.js did not load: ${err.message}`);
}
if (typeof usesOwnerCreatedStripePayment !== 'function') {
  fail('api/_owner-easer.js does not export usesOwnerCreatedStripePayment');
} else {
  const completedPastJob = {
    source: 'owner_manual', payment_method: null, payment_status: 'captured',
    stripe_payment_intent_id: 'pi_1', status: 'completed',
  };
  const cases = [
    [completedPastJob, true, 'the completed, captured past job (AAE-LP7HC5WZQS shape) counts from Stripe'],
    [{ ...completedPastJob, payment_status: 'authorization_released', status: 'cancelled' }, true,
      'the cancelled, released past job (AAE-UZ9M7GAK1D shape) counts from Stripe'],
    [{ source: 'owner_manual', payment_status: 'offline_recorded', stripe_payment_intent_id: null }, false,
      'an offline-recorded owner job is not a Stripe job'],
    [{ ...completedPastJob, payment_status: 'offline_recorded' }, false,
      'an owner job recorded as paid offline is not a Stripe job, even with a PaymentIntent on it'],
    [{ source: 'website', stripe_payment_intent_id: 'pi_2' }, false,
      'a website booking is not an owner-created job'],
  ];
  for (const [booking, expected, label] of cases) {
    let got;
    try { got = usesOwnerCreatedStripePayment(booking); } catch (err) { got = `threw ${err.message}`; }
    if (got !== expected) fail(`usesOwnerCreatedStripePayment: ${label}; expected ${expected}, got ${got}`);
  }
}

// ------------------------------------------------------------- wired in gate
const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
if (!/(?:^| && )node scripts\/test-thumbtack-removed\.mjs(?: && |$)/.test(pkg.scripts?.['test:launch:recent'] || '')) {
  fail('package.json test:launch:recent does not run this guard');
}

if (failures.length) {
  console.error(`FAIL removal guard: ${failures.length} problem(s)\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS removal guard: ${scanned} live files carry no trace of the removed platform; ${DELETED.length} deleted files stay deleted; the two past jobs count from Stripe through usesOwnerCreatedStripePayment.`);

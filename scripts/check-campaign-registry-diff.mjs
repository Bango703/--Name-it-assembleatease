#!/usr/bin/env node
// G3 (docs/decisions/2026-12-25-seasonal-campaigns.md, section 6): a change to
// the campaign registry changes nothing in the booking catalog. Seasonal copy
// and item picks live in api/_campaign-registry.js; prices, items and bundles
// live in assets/js/booking-source-of-truth.js. A pull request that edits the
// first must leave the second exactly as it is on the base branch. The one
// allowed difference is the removal of the old `seasons` list (seasonal PR 2).
//
//   node scripts/check-campaign-registry-diff.mjs [--base origin/main]
//
// Compares the working tree with the base branch's tree, so a shallow CI fetch
// of the base is enough (no merge base needed). The guards workflow runs it on
// pull requests; scripts/test-campaign-registry.mjs tests the comparison.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const REGISTRY_PATH = 'api/_campaign-registry.js';
export const CATALOG_PATH = 'assets/js/booking-source-of-truth.js';

const lf = text => (text == null ? null : String(text).replace(/\r\n/g, '\n'));

/** The catalog source without its `seasons: [...]` list and the comment lines directly above it. */
export function withoutSeasons(source) {
  const lines = lf(source).split('\n');
  const start = lines.findIndex(line => /^ {2}seasons: \[\s*$/.test(line));
  if (start < 0) return lines.join('\n');
  let end = start + 1;
  while (end < lines.length && !/^ {2}\],?\s*$/.test(lines[end])) end++;
  if (end >= lines.length) throw new Error('the seasons list in the catalog never closes');
  let first = start;
  while (first > 0 && /^ {2}\/\/(?: |$)/.test(lines[first - 1])) first--;
  return [...lines.slice(0, first), ...lines.slice(end + 1)].join('\n');
}

/** Why this change breaks G3, or '' when it does not. */
export function registryDiffProblem({ baseRegistry, headRegistry, baseCatalog, headCatalog }) {
  if (lf(baseRegistry) === lf(headRegistry)) return '';
  if (headCatalog == null) return `${CATALOG_PATH} is missing.`;
  if (baseCatalog == null) return '';
  if (withoutSeasons(baseCatalog) === withoutSeasons(headCatalog) && !/^ {2}seasons: \[/m.test(lf(headCatalog))) return '';
  return `This change edits ${REGISTRY_PATH} and also changes ${CATALOG_PATH}. Move the catalog change (prices, items, bundles) into its own pull request.`;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function atBase(base, path) {
  try { return git(['show', `${base}:${path}`]); } catch { return null; }
}

function main() {
  const i = process.argv.indexOf('--base');
  const base = i > 0 ? process.argv[i + 1] : 'origin/main';
  try { git(['rev-parse', '--verify', `${base}^{tree}`]); } catch {
    console.error(`FAIL campaign registry diff: the base ${base} is not available here. Fetch it first (git fetch origin main).`);
    process.exit(1);
  }
  const read = path => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const problem = registryDiffProblem({
    baseRegistry: atBase(base, REGISTRY_PATH),
    headRegistry: read(REGISTRY_PATH),
    baseCatalog: atBase(base, CATALOG_PATH),
    headCatalog: read(CATALOG_PATH),
  });
  if (problem) {
    console.error(`FAIL campaign registry diff: ${problem}`);
    process.exit(1);
  }
  const touched = lf(atBase(base, REGISTRY_PATH)) !== lf(read(REGISTRY_PATH));
  console.log(touched
    ? `PASS campaign registry diff: ${REGISTRY_PATH} changed against ${base}; ${CATALOG_PATH} is unchanged apart from the old seasons list.`
    : `PASS campaign registry diff: ${REGISTRY_PATH} is unchanged against ${base}; nothing to compare.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();

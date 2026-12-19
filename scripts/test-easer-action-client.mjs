#!/usr/bin/env node
// Easer job page: a saved action lets go of the Easer at once.
//
// Owner report 2026-12-18: sending a message and tapping On my way, Arrived or
// Start job each held the Easer for several seconds. The server had already
// saved the change; the page then waited for a full job-list or thread reload
// before letting go, Enter could post a message twice, and every send
// refetched the customer's photos. This test holds those fixes in place.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const page = readFileSync(path.join(root, 'assembler/my-assignments.html'), 'utf8').replace(/\r\n/g, '\n');

let failures = 0;
function check(name, condition) {
  if (condition) console.log('  PASS', name);
  else { failures += 1; console.log('  FAIL', name); }
}

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  if (start < 0) return '';
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  return '';
}

console.log('Easer job page: actions let go once saved');

// 1. Status taps (On my way, Arrived, Start job)
const statusStart = page.indexOf("fetch('/api/booking/easer-status'");
const statusHandler = statusStart > 0 ? page.slice(statusStart, page.indexOf('stageBlock.append(btn2, stageMessage);', statusStart)) : '';
check('status handler found', statusHandler.length > 0);
check('a saved status never waits for the job list', !/await\s+fetchAssignments\s*\(/.test(statusHandler));
const closeAt = statusHandler.indexOf('closeAssignmentModal(false);');
const refreshAt = statusHandler.indexOf('refreshAssignmentListQuietly();');
check('the window closes before the list refreshes', closeAt > 0 && refreshAt > closeAt);
check('the confirmation uses the server label', /\(d\.label \|\| s\.label\) \+ '\. Saved\.'/.test(statusHandler));
const catchAt = statusHandler.indexOf('} catch {');
const connectionAt = statusHandler.indexOf("'Connection problem'");
check('"Connection problem" appears only in the failed-request branch', catchAt > 0 && connectionAt > catchAt);
const quiet = functionBody(page, 'function refreshAssignmentListQuietly()');
check('background list refresh swallows its own failure', /\.catch\(function\(\)\s*\{\s*\}\)/.test(quiet));
check('background list refresh is not async-awaited by callers', !/await\s+refreshAssignmentListQuietly/.test(page));

// 2. Messages
const send = functionBody(page, 'async function sendMsg()');
check('sendMsg found', send.length > 0);
check('one in-flight guard is the first statement', /^async function sendMsg\(\)\s*\{\s*(\/\/[^\n]*\n\s*)*if \(_messageSendInFlight\) return;/.test(send));
check('the guard is released in finally', /finally\s*\{[^}]*_messageSendInFlight = false;/.test(send));
check('the box is read-only while sending', /input\.readOnly = true;/.test(send) && /input\.readOnly = false;/.test(send));
check('Enter and the button both call the guarded sendMsg',
  /getElementById\('asgn-msg-send'\)\.addEventListener\('click', sendMsg\)/.test(page)
  && /e\.key === 'Enter' && !e\.shiftKey\) \{ e\.preventDefault\(\); sendMsg\(\); \}/.test(page));
for (const fn of ['async function postCustomerRelay(', 'async function postSupportMessage(']) {
  const body = functionBody(page, fn);
  check(`${fn.replace(/async function |\(/g, '')} does not wait for the thread reload`, body.length > 0 && !/await\s+refreshThread/.test(body) && /refreshThread\(selectedBookingId\)/.test(body));
}
const thread = functionBody(page, 'async function refreshThread(');
check('the thread reload no longer refetches customer photos', thread.length > 0 && !thread.includes('loadCustomerPhotosForEaser'));
check('a late thread reload never paints another job', (thread.match(/if \(bId !== selectedBookingId\) return;/g) || []).length === 2);
const openDetail = page.slice(page.indexOf('window.openDetail = function(bookingId)'));
check('customer photos load once when the job opens', /refreshThread\(bookingId, true\);\s*\n\s*loadCustomerPhotosForEaser\(bookingId\);/.test(openDetail));
check('photos are loaded from exactly one place', (page.match(/loadCustomerPhotosForEaser\(/g) || []).length === 2); // definition + open

// 3. Arrived location
const capture = functionBody(page, 'function captureArrivalFix()');
check('the tap keeps high accuracy and a 30-second limit', /enableHighAccuracy: true, timeout: 7000, maximumAge: 30000/.test(capture));
const prime = functionBody(page, 'function primeArrivalFix()');
check('the early fix runs only when location is already allowed', /permission\.state !== 'granted'\) return;/.test(prime));
check('the early fix uses the same settings and sends nothing', /enableHighAccuracy: true, timeout: 7000, maximumAge: 30000/.test(prime) && !/fetch\(/.test(prime));
check('the early fix starts only for a ready Arrived button', /showReadyHint\(\);\s*\n\s*if \(s\.stage === 'arrived'\) primeArrivalFix\(\);/.test(page));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');

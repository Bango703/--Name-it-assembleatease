import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateEaserAppointmentGate } from '../api/booking/_appointment-gates.js';

const jobsPage = await readFile(new URL('../assembler/my-assignments.html', import.meta.url), 'utf8');
const homePage = await readFile(new URL('../assembler/index.html', import.meta.url), 'utf8');
const earningsPage = await readFile(new URL('../assembler/payouts.html', import.meta.url), 'utf8');
const appJs = await readFile(new URL('../assets/js/app.js', import.meta.url), 'utf8');
const assignmentsApi = await readFile(new URL('../api/booking/my-assignments.js', import.meta.url), 'utf8');
const appointmentGates = await readFile(new URL('../api/booking/_appointment-gates.js', import.meta.url), 'utf8');
const messageApi = await readFile(new URL('../api/booking/message.js', import.meta.url), 'utf8');
const dropApi = await readFile(new URL('../api/booking/drop-job.js', import.meta.url), 'utf8');

assert.match(jobsPage, /data-filter="scheduled"[^>]*>Scheduled/,
  'Jobs must distinguish accepted scheduled work.');
assert.match(jobsPage, /data-filter="in_progress"[^>]*>In Progress/,
  'Jobs must distinguish work that has actually started.');
assert.doesNotMatch(jobsPage, /data-filter="(?:active|upcoming)"/,
  'Ambiguous Active and Upcoming filters must not return.');
assert.match(jobsPage, /function isScheduledAssignment\(b\)[\s\S]*b\.status === 'confirmed'/,
  'Scheduled must be driven by accepted confirmed booking truth.');
assert.match(jobsPage, /function isInProgressAssignment\(b\)[\s\S]*LIVE_STATUSES\.includes\(b\.status\)/,
  'In Progress must use the existing live booking statuses.');

// Item scope now comes from the shared loader, so the OWNER dashboard and the
// EASER app read the same rows. They previously did not: the Easer got the full
// itemised scope while the owner list never queried booking_items at all, and a
// custom quote was priced without the customer's add-ons. Assert the guarantee
// (one loader, both consumers, add-on flag preserved) rather than one call site.
const itemsLoader = await readFile(new URL('../api/booking/_booking-items.js', import.meta.url), 'utf8');
const ownerListApi = await readFile(new URL('../api/booking/list.js', import.meta.url), 'utf8');
assert.match(itemsLoader, /\.from\('booking_items'\)/,
  'The shared loader must read from booking_items.');
assert.match(itemsLoader, /item_name, quantity, is_add_on/,
  'The shared loader must select the item name, quantity and add-on flag.');
assert.match(assignmentsApi, /loadBookingItems\(/,
  'The Easer assignments API must take its item scope from the shared loader.');
assert.match(ownerListApi, /loadBookingItems\(/,
  'The owner booking list must take its item scope from the SAME shared loader, so the owner can never price a quote without the add-ons the Easer will be shown.');
assert.doesNotMatch(assignmentsApi, /includePricing/,
  'The Easer must never receive customer pricing with the item scope (Rule 3).');
assert.match(jobsPage, /function physicalWorkItem\(item\)[\s\S]*exactPack[\s\S]*quantity \*= Number\(exactPack\[1\]\)/,
  'Per-item pack sizes must become physical workload quantities.');
assert.match(jobsPage, /queueWorkloadSummary\(b\._booking_items \|\| \[\]\)/,
  'Cards must summarize the real booking workload.');
assert.doesNotMatch(jobsPage, /const workloadLine =|workloadLine \?/,
  'The detail header must not duplicate the item list rendered below it.');
assert.match(appJs, /formatServiceLabel\(service\)[\s\S]*Trampoline Move & Reassembly/,
  'Internal service labels must have one shared Easer-facing translator.');
for (const surface of [homePage, jobsPage, earningsPage]) {
  assert.match(surface, /APP\.formatServiceLabel/,
    'Every core Easer surface must use the shared service-label translator.');
}

assert.match(jobsPage, /function formatJobAddress\(rawAddress\)/,
  'Jobs need a readable local address formatter.');
assert.doesNotMatch(jobsPage, /APP\.formatAddress\(b\.address\)/,
  'Job cards and details must not force accepted-job addresses to all caps.');
assert.match(homePage, /APP\.formatPostalAddress/,
  'Home must use the same readable postal address casing as Jobs.');
assert.match(jobsPage, /e-job-card-chevron/,
  'Cards need a visible open-details cue.');
assert.doesNotMatch(jobsPage, /renderPipeline5|card-help-btn/,
  'Queue cards must leave workflow actions and support inside job details.');
assert.match(jobsPage, /role="button" tabindex="0" aria-label=/,
  'Non-offer cards must be keyboard discoverable.');
assert.match(jobsPage, /addEventListener\('keydown'[\s\S]*e\.key !== 'Enter'[\s\S]*e\.key !== ' '/,
  'Whole-card access must work by keyboard as well as tap.');

assert.doesNotMatch(jobsPage, /function timeAgo\(/,
  'Completed cards must not drift into aging relative-day labels.');
assert.match(jobsPage, /scheduleParts\.push\('Completed ' \+ formatDate/,
  'Completed cards must show a stable calendar date.');
assert.match(jobsPage, /queuePayoutCents\(b, isCompleted\)/,
  'Cards must use one payout resolver for estimates and final earnings.');
assert.match(jobsPage, /accepted \? 'Your payout' : 'Estimated payout'/,
  'Accepted jobs must label the current amount as the Easer payout.');
assert.match(jobsPage, /const payoutPill = !isCompleted && payEst/,
  'Completed details must not repeat the payout status above the authoritative payout card.');
assert.match(earningsPage, /Includes all recorded earnings, whether paid, awaiting payout, or on hold\./,
  'Total Earned must explain that it includes every payout disposition.');

assert.match(jobsPage, /Booking reference:/,
  'The detail sheet must spell out the booking reference label.');
assert.match(jobsPage, /class="booking-ref-copy"/,
  'The booking reference must be easy to copy for support.');
assert.doesNotMatch(jobsPage, />Ref: /,
  'The abbreviated booking reference label must not return.');
assert.match(jobsPage, /id="asgn-modal" role="dialog" aria-modal="true"[\s\S]*aria-hidden="true"/,
  'Job details must expose correct dialog semantics.');
assert.match(jobsPage, /function openAssignmentModal\(\)[\s\S]*asgn-modal-close[\s\S]*\.focus\(\)/,
  'Opening job details must move keyboard focus into the dialog.');
assert.doesNotMatch(jobsPage, /\bconfirm\(/,
  'Jobs must use an in-app confirmation instead of a native browser prompt.');
assert.match(jobsPage, /id="release-confirmation"[\s\S]*id="release-confirm-submit"/,
  'Self-drop must require an explicit in-app confirmation.');
assert.doesNotMatch(homePage, /window\.confirm|\balert\(/,
  'Home must not interrupt job work with native browser dialogs.');
assert.match(homePage, /id="home-decline-sheet" role="dialog"/,
  'Declining a Home offer must use an accessible in-app confirmation.');
assert.match(homePage, /id="home-complete-status" role="alert"/,
  'Completion errors must remain visible inside the completion sheet.');
// Still a native link, so still keyboard-accessible. The destination is now
// chosen per job: a job waiting on this Easer's acceptance opens that job
// directly (?job=), everything else opens the list as before.
assert.match(homePage, /<a class="eh-upcoming-card" href="' \+ esc\(cardHref\) \+ '"/,
  'Upcoming jobs must be native keyboard-accessible links.');
assert.match(homePage, /var cardHref = needsAcceptance \? '\/assembler\/my-assignments\?job=' \+ encodeURIComponent\(b\.id\) : '\/assembler\/my-assignments';/,
  'Both Upcoming destinations must stay inside the jobs page.');

assert.match(assignmentsApi, /evaluateEaserAppointmentGate/,
  'The assignments API must reuse the server appointment gate.');
assert.match(assignmentsApi, /booking\._stage_availability = Object\.fromEntries/,
  'The read-only assignment payload must expose server-calculated stage availability.');
assert.match(jobsPage, /stageAvailabilityDisplay\(b\._stage_availability && b\._stage_availability\[s\.stage\]/,
  'The detail sheet must apply the server-calculated stage gate before a tap.');
assert.match(jobsPage, /setStageButtonReady\(!availability\.disabled\)/,
  'Unavailable stage actions must render disabled.');
assert.match(jobsPage, /setStageMessage\(stageMessage, 'Not available yet'/,
  'Early-stage guidance must render inside the active job sheet.');
assert.match(jobsPage, /d\.code === 'APPOINTMENT_STAGE_TOO_EARLY'/,
  'A server rejection must remain inside the job sheet even when browser state is stale.');
assert.doesNotMatch(appointmentGates, /Contact the owner before updating this job/,
  'Easer-facing appointment errors must not expose the internal owner role.');

assert.equal(
  (jobsPage.match(/Need help with this job\?/g) || []).length,
  1,
  'The job sheet must expose one quiet support entry point.',
);
assert.doesNotMatch(jobsPage, /id="drop-section"|id="drop-toggle"|Need to drop this job\?/,
  'The duplicate drop card and escape link must not return.');
assert.match(jobsPage, /id="support-body" style="display:none"/,
  'Support must stay subordinate to the normal job workflow.');
for (const supportType of ['job_issue', 'cannot_make', 'customer_unavailable', 'safety_concern', 'other']) {
  assert.match(jobsPage, new RegExp(`data-support-type="${supportType}"`));
}
assert.match(jobsPage, /function renderSupportWorkflow\(type\)/);
assert.match(jobsPage, /postSupportMessage\(body, _selectedSupportType \|\| null\)/,
  'Follow-up messages must not create duplicate Operations Cases.');
// Customer unavailable runs the timed flow (api/booking/customer-unavailable.js,
// owner audit 2026-10-12): the customer is told and the 15-minute wait starts.
assert.match(jobsPage, /The customer is told you are here, and the 15-minute wait starts\./);
assert.match(jobsPage, /lifeRequest\('POST', '\/api\/booking\/customer-unavailable', \{ bookingId: selectedBookingId, action: 'start', note: note \}\)/);
assert.match(jobsPage, /Your assignment remains active until support confirms a change/,
  'A release request must not imply that the booking was already mutated.');
assert.match(jobsPage, /If anyone is in immediate danger, call 911/);
assert.match(jobsPage, />Send Urgent Report</);
// 2026-09-30: self-cancel is no longer limited to 15 minutes. It stays inside
// the routed "Can't make it" flow, only for a confirmed accepted job, and the
// server's reliability cost is shown before the Easer confirms
// (test-easer-cancellation-reliability).
assert.match(jobsPage, /canSelfDrop: hasActiveAssignmentForSupport\s*&& b\.status === 'confirmed'\s*&& b\._can_self_drop !== false\s*&& !!acceptedAt,/,
  'Self-cancel remains available only inside the routed exception flow, for a confirmed accepted job.');
assert.match(jobsPage, /if \(canSelfDrop\) loadCancellationImpact\(\)/,
  'The reliability cost is loaded before a self-cancel can be confirmed.');

// The list of help types lives in one shared module (2026-10-12), read by the
// message API and the customer-not-home flow.
const supportTypes = await readFile(new URL('../api/booking/_easer-support.js', import.meta.url), 'utf8');
assert.match(supportTypes, /export const EASER_SUPPORT_TYPES = Object\.freeze/);
assert.match(supportTypes, /safety_concern:[\s\S]*OPERATION_CASE_TYPES\.SAFETY[\s\S]*OPERATION_CASE_SEVERITIES\.CRITICAL/);
assert.match(messageApi, /import \{ EASER_SUPPORT_TYPES \} from '\.\/_easer-support\.js';/);
assert.match(messageApi, /supportType && resolvedSender !== 'assembler'/,
  'Only the assigned Easer path may create structured Easer support cases.');
assert.match(messageApi, /createOperationCase\(sb,[\s\S]*sourceRef: `easer-support-message:\$\{message\.id\}`/);
assert.match(messageApi, /operationCaseId: operationCase\?\.id \|\| null/,
  'Owner notification attempts must link back to the operations case when available.');
// The reasons are one list in api/_source-of-truth.js (EASER_DROP_REASONS).
assert.match(dropApi, /const dropReason = reason \? easerDropReason\(reason\) : null;\n\s*if \(reason && !dropReason\) return res\.status\(400\)/);
assert.match(dropApi, /reason: reason \|\| null,[\s\S]*note: note \|\| null/,
  'A valid self-drop reason must remain in the booking audit trail.');

const earlyGate = evaluateEaserAppointmentGate({
  date: '2026-08-20',
  time: '10:00 AM - 12:00 PM',
  stage: 'en_route',
  nowMs: 0,
});
const earliestEnRouteMs = Date.parse(earlyGate.earliestAt);
assert.equal(earlyGate.earlyWindowMinutes, 120, 'On My Way must retain the two-hour window.');
assert.equal(evaluateEaserAppointmentGate({
  date: '2026-08-20', time: '10:00 AM - 12:00 PM', stage: 'en_route', nowMs: earliestEnRouteMs - 1,
}).allowed, false, 'On My Way must remain blocked immediately before the two-hour boundary.');
assert.equal(evaluateEaserAppointmentGate({
  date: '2026-08-20', time: '10:00 AM - 12:00 PM', stage: 'en_route', nowMs: earliestEnRouteMs,
}).allowed, true, 'On My Way must open exactly two hours before the appointment.');

console.log('Easer Jobs queue checks passed');

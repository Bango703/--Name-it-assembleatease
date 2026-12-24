#!/usr/bin/env node
// Easer scope signals (owner, 2026-12-23). An Easer can say WHY a job does not
// work for them, and "it is bigger than the booking says" is a report with a
// photo that holds the job, not a decline that sends it to the next Easer at
// the same wrong price.
//
// This guard proves:
//   1. the decline, drop and size-report reasons live once, in
//      api/_source-of-truth.js, and the migration's CHECKs accept exactly them;
//   2. decline-dispatch.js validates against that list (no second copy), and
//      the web Easer app renders the lists the server sends;
//   3. the decline sheet no longer claims "This helps us improve future job
//      matching" (nothing read the reason for matching);
//   4. the real POST /api/booking/scope-report: only the assigned Easer
//      (before arrival) or one holding a live offer may report; a photo is
//      required; one open report per booking, and the same Easer retrying gets
//      the open one; the job is held and the reporter kept off it;
//   5. a size report excuses its reporter's cancellation (no strike), and
//      nothing else about the classification changes; a confirmed report
//      excuses only the assignment it was sent in, and an Easer whose report
//      was reviewed cannot send another on that job;
//   6. the hold is written only on the job as it was read, "on hold" is said
//      only when the pause is saved, and on the way the Easer is pointed to Get
//      help (the app cannot give back a job on the way);
//   7. before migration 153 the size reasons are not offered, Live Ops shows no
//      alert for a report on a finished or cancelled job, and the support chip
//      uses the server's words.
// Prints every failing check, then exits non-zero if any failed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
delete process.env.RESEND_API_KEY;

const root = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8').replace(/\r\n/g, '\n');
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(error?.message || error).split('\n')[0]}`); }
}

const sot = await import('../api/_source-of-truth.js');
const { DISPATCH_EXCLUSION_REASONS } = await import('../api/booking/_dispatch-exclusions.js');

/** The values a migration's CHECK (col IN (...)) accepts, for one column. */
function checkValues(sql, column) {
  const m = sql.match(new RegExp(`\\b${column}\\b[^,]*?CHECK \\(\\s*${column} IN \\(([^)]*)\\)`, 'i'));
  assert.ok(m, `no CHECK (${column} IN (...)) in the migration`);
  return m[1].split(',').map(v => v.trim().replace(/^'|'$/g, '')).sort();
}

// ── 1. One list, and the database agrees ───────────────────────────────────
await check('source of truth: every decline reason, old and new, with the words the Easer sees', () => {
  const codes = sot.EASER_DECLINE_REASONS.map(r => r.code);
  assert.deepEqual(codes.slice().sort(), ['bigger_than_booked', 'needs_two_people', 'not_my_skill', 'other', 'pay_too_low', 'scheduling_conflict', 'too_far', 'unavailable']);
  for (const r of sot.EASER_DECLINE_REASONS) {
    assert.ok(r.easerLabel && r.ownerLabel, `${r.code} has both labels`);
    assert.doesNotMatch(r.easerLabel, /hour|\$/i, `${r.code}: no hourly or price words on the button`);
  }
  assert.equal(sot.easerDeclineReason('pay_too_low').easerLabel, 'Pay is too low for this job');
  assert.equal(sot.easerDeclineReason('needs_two_people').easerLabel, 'Needs two people');
  assert.equal(sot.easerDeclineReason('bigger_than_booked').easerLabel, 'Bigger than the booking says');
  assert.equal(sot.easerDeclineReason('bigger_than_booked').opensSizeReport, true, 'only this one opens the size report');
  assert.equal(sot.EASER_DECLINE_REASONS.filter(r => r.opensSizeReport).length, 1);
  assert.equal(sot.easerDeclineReason('not a code'), null);
});

await check('source of truth: the drop reasons gain the two size releases, and only those excuse a strike', () => {
  const labels = sot.EASER_DROP_REASONS.map(r => r.label);
  for (const kept of ['Emergency', 'Vehicle issue', 'Running too late', 'Schedule conflict', 'Other']) assert.ok(labels.includes(kept), kept);
  assert.ok(labels.includes('Bigger than the booking says'));
  assert.ok(labels.includes('Needs two people'));
  assert.deepEqual(sot.EASER_DROP_REASONS.filter(r => r.sizeRelease).map(r => r.label).sort(), ['Bigger than the booking says', 'Needs two people']);
  assert.equal(sot.easerDropReason('Emergency').sizeRelease, false);
});

await check('migration 153: the reason and status CHECKs are exactly the source-of-truth lists', () => {
  const sql = read('api/migrations/153_easer_scope_reports.sql');
  assert.deepEqual(checkValues(sql, 'reason'), sot.SCOPE_REPORT_REASONS.map(r => r.code).sort());
  assert.deepEqual(checkValues(sql, 'status'), Object.values(sot.SCOPE_REPORT_STATUS).sort());
  assert.deepEqual(checkValues(sql, 'reporter_role'), ['assigned', 'offer']);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_easer_scope_reports_one_open\s+ON public\.easer_scope_reports \(booking_id\)\s+WHERE status = 'open'/, 'one open report per booking, enforced by the database');
  assert.match(sql, /REVOKE ALL ON TABLE public\.easer_scope_reports FROM PUBLIC, anon, authenticated/);
});

await check('migration 152: the exclusion reasons CHECK is exactly DISPATCH_EXCLUSION_REASONS', () => {
  const sql = read('api/migrations/152_dispatch_exclusions.sql');
  assert.deepEqual(checkValues(sql, 'reason'), Object.values(DISPATCH_EXCLUSION_REASONS).sort());
  assert.match(sql, /REVOKE ALL ON TABLE public\.dispatch_exclusions FROM PUBLIC, anon, authenticated/);
});

// ── 2-3. One list on every screen ──────────────────────────────────────────
await check('decline-dispatch validates against the source of truth and keeps no list of its own', () => {
  const src = read('api/booking/decline-dispatch.js');
  assert.match(src, /import \{[^}]*\beaserDeclineReason\b[^}]*\} from '\.\.\/_source-of-truth\.js'/);
  assert.doesNotMatch(src, /DECLINE_REASON_LABELS\s*=/, 'the local label map is gone');
  assert.doesNotMatch(src, /scheduling_conflict:\s*'/, 'no hardcoded reason labels');
});

await check('the Easer app renders the reasons the server sends, and the untrue line is gone', () => {
  const page = read('assembler/my-assignments.html');
  assert.doesNotMatch(page, /This helps us improve future job matching/);
  assert.doesNotMatch(page, /data-reason="scheduling_conflict"/, 'no hardcoded decline buttons');
  assert.match(page, /<div [^>]*id="decline-reason-list"[^>]*><\/div>/, 'the list is empty until the server fills it');
  assert.match(page, /var reasonList = \(lists && lists\.decline\) \|\| \[\];/);
  assert.match(page, /_easerReasons\.drop/);
  const api = read('api/booking/my-assignments.js');
  assert.match(api, /reasons: \{\s*decline: EASER_DECLINE_REASONS\s*\.filter\(r => r\.offered !== false && /);
  assert.match(api, /drop: EASER_DROP_REASONS\s*\.filter\(/);
  assert.match(api, /sizeReport: sizeReportsAvailable \? SCOPE_REPORT_REASONS\.map/);
  // The size-report sheet comes after the main script; its buttons are bound on first open.
  const scriptEnd = page.indexOf('</script>', page.indexOf('function bindSizeReportSheet'));
  assert.ok(page.indexOf('id="size-report-sheet"') > scriptEnd, 'the sheet markup follows the script');
  const top = page.slice(page.indexOf('function bindSizeReportSheet'));
  assert.match(top, /if \(_sizeReportBound\) return;/);
  assert.doesNotMatch(page.replace(/function bindSizeReportSheet\(\) \{[\s\S]*?\n  \}\n/, ''), /getElementById\('size-report-send'\)\.addEventListener/, 'no listener attached before the markup exists');
});

await check('iOS: the decline list carries the two new codes the server accepts', () => {
  const swift = read('mobile/ios/App/App/EaserStore.swift');
  const codes = [...swift.slice(swift.indexOf('static let declineReasons'), swift.indexOf('\n    ]', swift.indexOf('static let declineReasons'))).matchAll(/code: "([a-z_]+)"/g)].map(m => m[1]);
  for (const code of codes) assert.ok(sot.easerDeclineReason(code), `iOS sends ${code}, which the server does not know`);
  assert.ok(codes.includes('pay_too_low') && codes.includes('needs_two_people'));
  const es = JSON.parse(read('mobile/ios/Localization/es.json'));
  const flat = JSON.stringify(es);
  assert.ok(flat.includes('"Pay is too low for this job"') && flat.includes('"Needs two people"'), 'Spanish for both');
});

// ── 4. The real endpoint ───────────────────────────────────────────────────
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function withStandIn(route, fn) {
  const seen = [];
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') throw new Error(`unexpected request to ${url.host}`);
    const method = String(init.method || 'GET').toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
    let body = null;
    if (typeof init.body === 'string' && init.body) { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const request = {
      method, path: url.pathname, storage: url.pathname.includes('/storage/v1/'), table: parts.at(-1),
      rpc: parts.includes('rpc') ? parts.at(-1) : null, params: url.searchParams,
      select: (url.searchParams.get('select') || '').replace(/\s/g, ''), single, body,
    };
    seen.push(request);
    const out = route(request);
    if (out instanceof Response) return out;
    if (out === undefined) return json(single ? null : []);
    return json(out);
  };
  console.log = console.warn = console.error = () => {};
  try { return { result: await fn(), seen }; }
  finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
}

const NOW = Date.now();
const JOB = {
  id: '55555555-5555-4555-8555-555555555555', ref: 'AAE-SIZE0001', service: 'Outdoor & Playsets', status: 'confirmed',
  date: '2027-01-14', time: '9:00 AM - 11:00 AM', service_city: 'Houston', assembler_id: 'reporter', assembler_name: 'Rae Porter',
  assembler_accepted_at: new Date(NOW - 3600000).toISOString(), dispatch_paused: false, needs_manual_dispatch: false, financial_operation_key: null,
};
// The smallest thing that passes the JPEG magic check.
const PHOTO = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 74, 70, 73, 70, 0, 1]).toString('base64');
const BODY = { bookingId: JOB.id, reason: 'bigger_set', brand: 'Backyard Discovery', model: 'Skyfort II', manualHours: '9', fileBase64: PHOTO, mimeType: 'image/jpeg' };

function routeFor({ user = 'reporter', booking = JOB, offers = [], openReport = null, reviewedReport = null, reportsMissing = false, holdLost = false } = {}) {
  return (request) => {
    if (request.path.endsWith('/auth/v1/user')) return { id: user, aud: 'authenticated', role: 'authenticated', email: `${user}@example.test` };
    if (request.storage) return { Key: 'booking-evidence/x' };
    if (request.table === 'profiles' && request.method === 'GET') return { role: 'assembler', full_name: user === 'reporter' ? 'Rae Porter' : 'Other Easer' };
    if (request.table === 'bookings' && request.method === 'GET') return request.single ? booking : [booking];
    if (request.table === 'dispatch_offers' && request.method === 'GET') return offers;
    if (request.table === 'easer_scope_reports') {
      if (reportsMissing) return json({ code: 'PGRST205', message: "Could not find the table 'public.easer_scope_reports' in the schema cache" }, 404);
      if (request.method === 'GET') {
        const status = request.params.get('status') || '';
        if (status === 'eq.open') return openReport ? [openReport] : [];
        return reviewedReport ? [reviewedReport] : [];
      }
      if (request.method === 'POST') return { id: 'report-1', booking_id: booking.id, reporter_id: user, reporter_role: request.body.reporter_role, reason: request.body.reason, status: 'open', created_at: new Date(NOW).toISOString() };
    }
    if (request.table === 'dispatch_offers' && request.method === 'PATCH') return [{ id: 'other-offer' }];
    // The hold matches only the job as it was read (assembler_id filter).
    if (request.table === 'bookings' && request.method === 'PATCH') return holdLost ? [] : [{ id: booking.id }];
    return undefined;
  };
}
const { default: scopeReport } = await import('../api/booking/scope-report.js');
async function post(body, opts = {}, headers = { authorization: 'Bearer easer-jwt' }) {
  const res = { status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; }, setHeader() {} };
  const { seen } = await withStandIn(routeFor(opts), () => scopeReport({ method: 'POST', headers, body }, res));
  return { res, seen, inserts: seen.filter(r => r.table === 'easer_scope_reports' && r.method === 'POST'), patches: seen.filter(r => r.table === 'bookings' && r.method === 'PATCH') };
}

await check('endpoint: the assigned Easer reports; the job is held, the reporter kept off it, and the photo stored', async () => {
  const { res, seen, inserts, patches } = await post(BODY);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].body.reporter_role, 'assigned');
  assert.equal(inserts[0].body.status, sot.SCOPE_REPORT_STATUS.OPEN);
  assert.equal(inserts[0].body.manual_hours, 9);
  assert.match(inserts[0].body.photo_path, new RegExp(`^scope-reports/${JOB.id}/[0-9a-f-]{36}\\.jpg$`));
  assert.deepEqual(patches.map(p => p.body), [{ dispatch_paused: true }], 'an Easer is on it: the pause alone holds it');
  const exclusion = seen.find(r => r.table === 'dispatch_exclusions' && r.method === 'POST');
  assert.equal(exclusion?.body?.reason, DISPATCH_EXCLUSION_REASONS.SCOPE_REPORTED);
  assert.equal(exclusion.body.easer_id, 'reporter');
  assert.ok(seen.some(r => r.storage && r.method === 'POST'), 'the photo was uploaded');
  assert.equal(res.body.message, 'Size report sent. The job is on hold. If you give it back now, there is no cancellation strike.');
  assert.doesNotMatch(JSON.stringify(res.body), /owner|review queue|dispatch/i, 'no internal words to the Easer');
});

await check('endpoint: an Easer holding a live offer reports; the job waits for the owner and other offers are withdrawn', async () => {
  const unassigned = { ...JOB, assembler_id: null, assembler_name: null, assembler_accepted_at: null };
  const offers = [{ id: 'offer-r', expires_at: new Date(NOW + 600000).toISOString() }];
  const { res, seen, inserts, patches } = await post(BODY, { booking: unassigned, offers });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(inserts[0].body.reporter_role, 'offer');
  assert.deepEqual(patches.map(p => p.body), [{ dispatch_paused: true, needs_manual_dispatch: true }]);
  const withdraw = seen.find(r => r.table === 'dispatch_offers' && r.method === 'PATCH');
  assert.equal(withdraw?.body?.offer_status, sot.DISPATCH_OFFER_STATUS.CANCELLED);
  assert.equal(withdraw.params.get('easer_id'), 'neq.reporter', 'the reporter\'s own offer is not withdrawn');
});

await check('endpoint IDOR: a stranger, an expired offer, and an Easer who already arrived cannot report', async () => {
  let r = await post(BODY, { user: 'stranger' });
  assert.equal(r.res.code, 403);
  assert.equal(r.inserts.length, 0);
  const unassigned = { ...JOB, assembler_id: null };
  r = await post(BODY, { user: 'stranger', booking: unassigned, offers: [{ id: 'o', expires_at: new Date(NOW - 60000).toISOString() }] });
  assert.equal(r.res.code, 403, 'an expired offer is not an offer');
  assert.equal(r.inserts.length, 0);
  r = await post(BODY, { booking: { ...JOB, status: 'arrived' } });
  assert.equal(r.res.code, 409);
  assert.equal(r.res.body.code, 'ALREADY_ARRIVED');
  r = await post(BODY, {}, {});
  assert.equal(r.res.code, 401);
  assert.equal(r.patches.length + r.inserts.length, 0, 'nothing written without a token');
});

await check('endpoint: a photo is required, and the reason must be on the list', async () => {
  let r = await post({ ...BODY, fileBase64: '' });
  assert.equal(r.res.code, 400);
  assert.equal(r.res.body.code, 'PHOTO_REQUIRED');
  r = await post({ ...BODY, reason: 'too_hard' });
  assert.equal(r.res.body.code, 'REASON_REQUIRED');
  r = await post({ ...BODY, model: '' });
  assert.equal(r.res.body.code, 'MODEL_REQUIRED');
  r = await post({ ...BODY, fileBase64: Buffer.from('not an image at all').toString('base64') });
  assert.equal(r.res.code, 400, 'the magic-byte check from upload-evidence applies');
  assert.equal(r.inserts.length, 0);
});

await check('endpoint: one open report per booking; the same Easer retrying gets the open one, another Easer is told', async () => {
  const open = { id: 'report-0', booking_id: JOB.id, reporter_id: 'reporter', status: 'open' };
  let r = await post(BODY, { openReport: open });
  assert.equal(r.res.code, 200);
  assert.equal(r.res.body.alreadyOpen, true);
  assert.equal(r.inserts.length, 0, 'a retry writes nothing');
  r = await post(BODY, { openReport: { ...open, reporter_id: 'someone-else' } });
  assert.equal(r.res.code, 409);
  assert.equal(r.res.body.code, 'SCOPE_REPORT_OPEN');
});

await check('endpoint: before migration 153 the Easer is told and nothing is half-written', async () => {
  const r = await post(BODY, { reportsMissing: true });
  assert.equal(r.res.code, 503);
  assert.equal(r.res.body.code, 'SCOPE_REPORTS_UNAVAILABLE');
  assert.equal(r.patches.length, 0, 'the job is not held by a report that does not exist');
});

await check('endpoint: the hold is written only on the job as it was read', async () => {
  let r = await post(BODY);
  assert.equal(r.patches[0].params.get('assembler_id'), 'eq.reporter', 'an assignment: still this Easer\'s');
  const unassigned = { ...JOB, assembler_id: null, assembler_name: null, assembler_accepted_at: null };
  const offers = [{ id: 'offer-r', expires_at: new Date(NOW + 600000).toISOString() }];
  r = await post(BODY, { booking: unassigned, offers });
  assert.equal(r.patches[0].params.get('assembler_id'), 'is.null', 'an offer: still unassigned');
  r = await post(BODY, { booking: unassigned, offers, holdLost: true });
  assert.equal(r.res.code, 200, 'the report is saved for the owner');
  assert.equal(r.res.body.held, false);
  assert.equal(r.res.body.message, 'Size report sent. We will let you know when the job changes.', 'never "on hold" when it is not');
  assert.equal(r.seen.filter(x => x.table === 'dispatch_offers' && x.method === 'PATCH').length, 0, 'no offers withdrawn on a job another Easer took');
});

await check('endpoint: on the way, the Easer is pointed to Get help, not to a self-release the app refuses', async () => {
  const r = await post(BODY, { booking: { ...JOB, status: 'en_route' } });
  assert.equal(r.res.code, 200, JSON.stringify(r.res.body));
  assert.equal(r.res.body.message, 'Size report sent. To give the job back, use Get help on this job.');
  assert.match(read('api/booking/drop-job.js'), /if \(booking\.status !== BOOKING_STATUS\.CONFIRMED\)/, 'drop-job still takes only a confirmed job');
});

await check('endpoint: a retry says "on hold" only when the booking is paused', async () => {
  const open = { id: 'report-0', booking_id: JOB.id, reporter_id: 'reporter', status: 'open' };
  let r = await post(BODY, { openReport: open, booking: { ...JOB, dispatch_paused: false } });
  assert.equal(r.res.body.held, false);
  assert.doesNotMatch(r.res.body.message, /on hold/);
  r = await post(BODY, { openReport: open, booking: { ...JOB, dispatch_paused: true } });
  assert.equal(r.res.body.held, true);
  assert.match(r.res.body.message, /on hold/);
});

await check('endpoint: an Easer whose report on this job was reviewed cannot send another', async () => {
  for (const status of ['rejected', 'confirmed']) {
    const r = await post(BODY, { reviewedReport: { id: 'report-old', status, created_at: new Date(NOW - 86400000).toISOString() } });
    assert.equal(r.res.code, 409, status);
    assert.equal(r.res.body.code, 'SCOPE_REPORT_ALREADY_REVIEWED');
    assert.equal(r.res.body.error, 'We already checked your size report for this job. Use Get help on this job.');
    assert.equal(r.inserts.length + r.patches.length, 0, 'nothing written');
  }
});

// ── 5. The cancellation that follows ───────────────────────────────────────
await check('cancellation: a confirmed report excuses only the assignment it was sent in', async () => {
  const { reportExcusesCancellation } = await import('../api/booking/_scope-reports.js');
  const accepted = new Date(NOW - 3600000).toISOString();
  const during = { status: 'confirmed', created_at: new Date(NOW - 1800000).toISOString() };
  const before = { status: 'confirmed', created_at: new Date(NOW - 7200000).toISOString() };
  assert.equal(reportExcusesCancellation(during, { acceptedAt: accepted }), true);
  assert.equal(reportExcusesCancellation(before, { acceptedAt: accepted }), false, 'a report from an earlier assignment (before a reprice) excuses nothing now');
  assert.equal(reportExcusesCancellation({ status: 'open', created_at: before.created_at }, { acceptedAt: accepted }), true, 'an open report is being reviewed: no strike');
  assert.equal(reportExcusesCancellation({ status: 'rejected', created_at: during.created_at }, { acceptedAt: accepted }), false);
  assert.equal(reportExcusesCancellation(during, {}), false, 'no acceptance: only an open report counts');
  assert.match(read('api/booking/drop-job.js'), /loadExcusingScopeReport\(sb, bookingId, user\.id, \{ acceptedAt: booking\.assembler_accepted_at \}\)/);
});

await check('Easer app: before migration 153 the size reasons are not offered; the support chip uses the server words', () => {
  const api = read('api/booking/my-assignments.js');
  assert.match(api, /sizeReportsAvailable \|\| r\.opensSizeReport !== true/, 'the decline list drops "Bigger than the booking says" without the table');
  assert.match(api, /sizeReportsAvailable \|\| r\.sizeRelease !== true/, 'the drop list drops the size reasons without the table');
  assert.match(api, /sizeReportLabel: easerDeclineReason\('bigger_than_booked'\)\?\.easerLabel/);
  const page = read('assembler/my-assignments.html');
  const chip = page.match(/data-support-type="size_report"[^>]*>([^<]*)</);
  assert.equal(chip?.[1], sot.easerDeclineReason('bigger_than_booked').easerLabel, 'one name for one thing');
  assert.match(page, /_easerReasons\.sizeReportsAvailable === false/, 'the chip is hidden when the server says reports are unavailable');
  assert.match(page, /_easerReasons\.sizeReportLabel/, 'the chip takes the server label');
});

await check('Live Ops: an open report on a cancelled or finished job is not an alert, and "on hold" needs the pause', () => {
  const src = read('api/owner/live-ops.js');
  assert.match(src, /if \(!booking \|\| isTerminalBookingStatus\(booking\.status\)\) return;/);
  assert.match(src, /booking\.dispatch_paused === true\s*\?/);
  const signals = read('api/owner/easer-signals.js');
  assert.match(signals, /held: booking\.dispatch_paused === true/, 'the owner card is told whether the job is held');
  assert.match(read('owner/index.html'), /d\.held \?/, 'the owner card says "on hold" only when the server says so');
});


await check('cancellation: a size report excuses the strike; without one nothing changes', () => {
  const appointmentMs = NOW + 6 * 3600000;
  const base = { acceptedAtMs: NOW - 48 * 3600000, nowMs: NOW, appointmentMs };
  const plain = sot.classifyEaserCancellation(base);
  assert.equal(plain.kind, 'late', 'six hours out, accepted two days ago');
  assert.ok(plain.strikes > 0);
  assert.deepEqual(sot.classifyEaserCancellation({ ...base, scopeReport: null }), plain, 'no report: identical');
  for (const status of [sot.SCOPE_REPORT_STATUS.OPEN, sot.SCOPE_REPORT_STATUS.CONFIRMED]) {
    const excused = sot.classifyEaserCancellation({ ...base, scopeReport: { status } });
    assert.equal(excused.kind, 'scope_release');
    assert.equal(excused.strikes, 0);
    assert.equal(excused.waivedKind, plain.kind);
    assert.equal(excused.waivedStrikes, plain.strikes, 'the waived strike is recorded for the owner');
  }
  assert.deepEqual(sot.classifyEaserCancellation({ ...base, scopeReport: { status: sot.SCOPE_REPORT_STATUS.REJECTED } }), plain, 'a rejected report excuses nothing');
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nEaser scope signals: every check passed.');

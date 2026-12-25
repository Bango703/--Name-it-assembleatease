/**
 * The engagement run engine: plans who gets each customer program's email
 * today, sends the live ones through the one delivery path, and records what
 * happened so every figure the owner sees opens the rows it counts.
 *
 *   runEngagement(sb, { now, env, deps })        the daily cron (api/cron/engagement.js)
 *   previewEngagement(sb, { programKey, email })  the email one real customer would get
 *   sendEngagementTest(sb, { programKey, email }) a copy to the owner only
 *
 * Who receives what is decided in api/_engagement.js (decideEngagementSend and
 * the exclusions); what an email says is decided in api/_engagement-builders.js.
 * This module only joins them, in this order: the master switch, migration
 * 147, the program's mode and pause, the customer caps, the daily budget, and
 * a re-read of the program's mode before every single send, so a pause takes
 * effect mid-run.
 *
 * Shadow mode plans exactly as live mode does and sends nothing: it writes one
 * engagement_runs row and no engagement_sends rows.
 *
 * The owner's test copy goes to ownerEmail() only, with "[TEST]" in the
 * subject, under its own notification type. It writes no engagement_sends row
 * and no run, so it is never counted and never blocks a real send.
 */
import { createHash } from 'node:crypto';
import { sendEmail, ownerEmail } from './_email.js';
import { governedSend, remainingDailyBudget, minSendIntervalMs } from './_send-governor.js';
import { guestManageUrl } from './_payment-security.js';
import { loadBookingItems } from './booking/_booking-items.js';
import { normalizeEmail } from './_broadcast.js';
import { SITE, SUPPORT_EMAIL } from './_email-layout.js';
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';
import { loadAssembleCashExpiry, expiringCredit } from './_assemblecash.js';
import { CENTRAL, centralDay, daysBetween, addCalendarDays, upcomingCustomerNotes } from './_engagement-calendar.js';
import {
  ENGAGEMENT_PROGRAMS, ENGAGEMENT_MASTER_ENV, ENGAGEMENT_TEST_TYPE, MIGRATION_147_MESSAGE, MIGRATION_147_REQUIRED,
  CUSTOMER_CAPS, CARE_RULES, CREDIT_RULES, SKIP_REASONS,
  engagementEnabled, engagementSchemaState, findProgram, decideEngagementSend, daysSinceCompleted,
  isChargedCompleted, dueSeasonalNote, creditDue, winBackCredit, winBackStage, engagementNotificationKey,
  engagementDeliveryKey, loadCustomerBase, loadExclusions, loadProgramStates, readProgramState,
  loadCalendarOverrides, personFor, historyFor, careGateReason, selectAll, retryPeriod, ENGAGEMENT_SENT_STATUSES,
} from './_engagement.js';
import { loadContentBlocks, resolveBlock, photosInUse, SEASONAL_NOTES } from './_engagement-content.js';
import {
  buildCareCheckIn, buildAssembleCashExpiring, buildSeasonalNote, buildWinBack, careServicesFor, winBackIdeaFor, winBackIdeasFor,
} from './_engagement-builders.js';

/** Stop starting new sends after this long, so the run answers before the function's limit. */
export const RUN_TIME_LIMIT_MS = 240_000;

const CARE = 'customer_care_check_in';
const CREDIT = 'customer_assemblecash_expiring';
const SEASONAL = 'customer_seasonal';
const WIN_BACK = 'customer_win_back';

// The person a preview shows when there is no customer yet. Invented.
const SAMPLE_PERSON = Object.freeze({ email: 'sample.customer@example.com', name: 'Alex Morgan', firstName: 'Alex' });
const SAMPLE_PRO = 'Marcus Reed';

const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));
const shortHash = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
const skipOf = (reason, detail = null) => ({ reason, label: SKIP_REASONS[reason] || reason, detail });

/* ---------- context ---------- */

/**
 * Every available AssembleCash earn lot that has not expired, by address:
 * Map(email -> [expiresAt|null]). A superset of what the balance rule spends,
 * used only to decide whose balance to read. Throws on a failed read.
 */
export async function loadCreditHolders(sb, { now = new Date() } = {}) {
  const at = new Date(now).toISOString();
  const { data, error } = await selectAll((from, to) => sb.from('assemblecash_ledger')
    .select('customer_email, expires_at').gt('amount_earned_cents', 0).eq('status', 'available')
    .or(`expires_at.is.null,expires_at.gt.${at}`).order('customer_email', { ascending: true }).range(from, to));
  if (error) throw new Error(`AssembleCash could not be read: ${error.message || error}`);
  const holders = new Map();
  for (const row of data || []) {
    const email = normalizeEmail(row.customer_email);
    if (!email) continue;
    if (!holders.has(email)) holders.set(email, []);
    holders.get(email).push(row.expires_at || null);
  }
  return holders;
}

/**
 * What one run (or one preview) reads once: customers, exclusions, saved text
 * and the owner's calendar moves. Any failed read throws.
 */
export async function loadRunContext(sb, { now = new Date(), deps = {} } = {}) {
  const customers = await (deps.loadCustomerBase || loadCustomerBase)(sb, { now });
  const ex = await loadExclusions(sb, customers, { now, deps });
  const blocks = await (deps.loadContentBlocks || loadContentBlocks)(sb, ENGAGEMENT_PROGRAMS.map(p => p.key));
  const overrides = await (deps.loadCalendarOverrides || loadCalendarOverrides)(sb);
  return {
    customers, ex, blockRows: blocks.rows || [], blocksAvailable: blocks.available !== false, overrides,
    liveUpdates: new Map(), shadowUpdates: new Map(), creditHolders: undefined,
  };
}

async function creditHoldersFor(sb, ctx, { now, deps }) {
  if (ctx.creditHolders === undefined) {
    try {
      ctx.creditHolders = await (deps.loadCreditHolders || loadCreditHolders)(sb, { now });
    } catch (error) {
      console.error('[engagement] credit holders unreadable:', error?.message || error);
      ctx.creditHolders = null;
    }
  }
  return ctx.creditHolders;
}

const updatesFor = (ctx, mode) => email => [
  ...(ctx.liveUpdates.get(email) || []),
  ...(mode === 'shadow' ? (ctx.shadowUpdates.get(email) || []) : []),
];

/* ---------- planners ---------- */

/**
 * Each planner returns { considered, idle, error, info }. considered holds one
 * entry per (customer, period) the program applies to today:
 *   { email, name, periodKey, periodKeys, notificationPeriod, bookingRef, skip, build, ... }
 * skip is null when the email goes, else { reason, label, detail }. build(to,
 * { forOwner }) returns the built email for that address (it may throw
 * EngagementBuildError). With force, timing windows are ignored and an entry
 * that is not due is marked not_due (the owner's preview only).
 */

async function planCare(sb, ctx, program, { customers, now, deps = {}, force = false }) {
  const plan = { considered: [], idle: null, error: null, info: null };
  const due = [];
  for (const customer of customers) {
    const jobs = customer.pastJobs.filter(isChargedCompleted);
    for (const booking of jobs) {
      const days = daysSinceCompleted(booking, now);
      if (days !== null && days >= CARE_RULES.FROM_DAY && days <= CARE_RULES.UNTIL_DAY) due.push({ customer, booking, notDue: false });
    }
    if (force && !due.some(d => d.customer === customer) && jobs.length) {
      due.push({ customer, booking: jobs[jobs.length - 1], notDue: true });
    }
  }
  if (!due.length) {
    plan.idle = 'No job is at day 5 after completion today.';
    return plan;
  }
  for (const { customer, booking, notDue } of due) {
    const person = personFor(customer, ctx.ex);
    const history = historyFor(person, ctx.ex, program.key, [booking.id], { bookingId: booking.id });
    const decision = decideEngagementSend(person, program, history, now);
    const gate = decision.send || decision.reason === 'care_recent_email' ? careGateReason(booking, ctx.ex) : null;
    let skip = gate ? skipOf(gate.reason, gate.detail || null) : decision.send ? null : skipOf(decision.reason, decision.detail);
    if (!skip && notDue) skip = skipOf('not_due', `Completed ${daysSinceCompleted(booking, now)} days ago. The check-in goes on day ${CARE_RULES.FROM_DAY}.`);
    plan.considered.push({
      email: person.email, name: person.name, person, booking, bookingId: booking.id, bookingRef: booking.ref,
      periodKey: booking.id, periodKeys: [booking.id], notificationPeriod: retryPeriod(booking.id, history.retryOf), skip,
    });
  }
  // The job's lines (which care tips) and crew (who did it), for those planned.
  // A loader that fails sends nothing: the next run (day 6) tries again.
  const ids = plan.considered.map(c => c.booking.id);
  let groups = new Map();
  let unreadable = null;
  try {
    groups = await (deps.loadBookingItems || loadBookingItems)(ids, { sb });
  } catch (error) {
    console.error('[engagement] care check-in lines unreadable:', error?.message || error);
    unreadable = "The job's items could not be read, so nothing was sent. Tried again on the next run.";
  }
  const crew = await crewSizes(sb, ids, deps);
  if (!crew && !unreadable) unreadable = 'How many pros did the job could not be read, so nothing was sent. Tried again on the next run.';
  for (const c of plan.considered) {
    if (unreadable && !c.skip) c.skip = skipOf('build_failed', unreadable);
    c.itemGroups = groups.get(c.booking.id) || [];
    const size = crew?.get(c.booking.id);
    c.crew = size === undefined ? null : size > 1;
    const services = careServicesFor(c.booking, c.itemGroups);
    c.blockKey = `tips:${services.length === 1 ? services[0].slug : 'general'}`;
    c.build = (recipientEmail, { forOwner = false } = {}) => buildCareCheckIn({
      person: c.person, booking: c.booking, itemGroups: c.itemGroups, crew: c.crew,
      tipsBlock: resolveBlock(ctx.blockRows, program.key, c.blockKey),
      manageUrl: forOwner ? `${SITE}/track#bookingCommunication` : `${guestManageUrl(c.booking, SITE)}#bookingCommunication`,
      recipientEmail,
    });
  }
  return plan;
}

/**
 * bookings.required_crew_size (migration 149): Map(id -> size). A booking sold
 * before 149 has none and was one pro. null when the read fails.
 */
async function crewSizes(sb, ids, deps) {
  if (deps.crewSizes) return deps.crewSizes(ids);
  const sizes = new Map();
  if (!ids.length) return sizes;
  try {
    const { data, error } = await sb.from('bookings').select('id, required_crew_size').in('id', ids);
    if (error) throw error;
    for (const row of data || []) {
      const n = Number(row.required_crew_size);
      sizes.set(row.id, Number.isInteger(n) && n >= 1 ? n : 1);
    }
  } catch (error) {
    console.error('[engagement] crew size unreadable:', error?.message || error);
    return null;
  }
  return sizes;
}

async function planCredit(sb, ctx, program, { customers, now, deps = {}, force = false }) {
  const plan = { considered: [], idle: null, error: null, info: null };
  const holders = await creditHoldersFor(sb, ctx, { now, deps });
  if (holders === null) {
    plan.error = SKIP_REASONS.credit_unavailable;
    return plan;
  }
  const soon = new Date(new Date(now).getTime() + (CREDIT_RULES.STAGES[0].toDays + 1) * 86400000);
  for (const customer of customers) {
    const lots = holders.get(customer.email);
    if (!lots) continue;
    const expiringSoon = lots.some(at => at && Date.parse(at) <= soon.getTime());
    if (!expiringSoon && !force) continue;
    const person = personFor(customer, ctx.ex);
    const base = { email: person.email, name: person.name, person, bookingRef: null };
    const pre = decideEngagementSend(person, program, { alreadySent: false }, now);
    if (!pre.send) {
      plan.considered.push({ ...base, periodKey: 'credit', periodKeys: [], notificationPeriod: 'credit', skip: skipOf(pre.reason, pre.detail) });
      continue;
    }
    let expiry;
    try {
      expiry = await (deps.loadAssembleCashExpiry || loadAssembleCashExpiry)(sb, person.email);
    } catch (error) {
      console.error('[engagement] AssembleCash expiry unreadable:', error?.message || error);
      plan.considered.push({ ...base, periodKey: 'credit', periodKeys: [], notificationPeriod: 'credit', skip: skipOf('credit_unavailable') });
      continue;
    }
    let due = creditDue(expiry, now);
    let notDue = false;
    if (!due.length && force) {
      // The owner's preview of a balance not yet in a reminder window.
      due = creditStillGoodLots(expiry);
      notDue = true;
    }
    if (!due.length) continue;
    // Per lot: sent or queued is never sent again; failed for good is not
    // retried; cancelled before sending is planned again under a new key.
    const rows = (ctx.ex.sends?.get(person.email) || []).filter(r => r.program_key === program.key);
    const statusOf = key => rows.filter(r => r.period_key === key);
    const sent = new Set(rows.filter(r => ENGAGEMENT_SENT_STATUSES.includes(r.status)).map(r => r.period_key));
    const failed = rows.filter(r => r.status === 'failed' && !sent.has(r.period_key));
    const failedKeys = new Set(failed.map(r => r.period_key));
    const fresh = notDue ? due : due.filter(lot => !sent.has(lot.periodKey) && !failedKeys.has(lot.periodKey));
    const keys = (fresh.length ? fresh : due).map(lot => lot.periodKey).sort();
    const retried = keys.flatMap(key => statusOf(key).filter(r => r.status === 'skipped').map(r => r.delivery_key || r.sent_at || key));
    const entry = {
      ...base, periodKey: keys.join(','), periodKeys: keys,
      notificationPeriod: `lots-${shortHash([...keys, ...retried].join('|'))}`,
      due: fresh, balanceCents: expiry.balanceCents,
      snapshot: { lots: fresh.map(lot => ({ lotId: lot.lotId, expiringCents: lot.expiringCents })), balanceCents: expiry.balanceCents },
      skip: null,
    };
    const total = fresh.reduce((sum, lot) => sum + lot.expiringCents, 0);
    const failedHere = failed.filter(r => due.some(lot => lot.periodKey === r.period_key));
    if (!fresh.length && failedHere.length) entry.skip = skipOf('previous_attempt_failed', failedHere[0].skip_reason || null);
    else if (!fresh.length) entry.skip = skipOf('already_sent');
    else if (total < CREDIT_RULES.MIN_CENTS) entry.skip = skipOf('credit_below_minimum', `${(total / 100).toFixed(2)} would expire`);
    else if (notDue) entry.skip = skipOf('not_due', 'No AssembleCash expires in the next 30 days.');
    entry.build = recipientEmail => buildAssembleCashExpiring({ person, due: fresh, balanceCents: expiry.balanceCents, recipientEmail, now });
    plan.considered.push(entry);
  }
  if (!plan.considered.length) plan.idle = 'No AssembleCash reminder is due today.';
  return plan;
}

// Every lot that would lose credit, shaped like creditDue(), whatever its date (preview only).
function creditStillGoodLots(expiry) {
  return expiringCredit(expiry).filter(lot => lot.expiringCents > 0)
    .map(lot => ({ ...lot, stage: null, daysLeft: null, periodKey: `${lot.lotId}:preview` }));
}

function planSeasonal(ctx, program, { customers, now, mode = 'live', force = false, noteKey: wanted = null }) {
  const plan = { considered: [], idle: null, error: null, info: null };
  const today = centralDay(now);
  let note = dueSeasonalNote(now, ctx.overrides);
  let notDue = false;
  if (force && (!note || (wanted && note.noteKey !== wanted))) {
    const upcoming = upcomingCustomerNotes(today, 366, ctx.overrides).filter(n => !n.skipped);
    note = (wanted ? upcoming.find(n => n.noteKey === wanted) : upcoming[0]) || null;
    notDue = true;
  }
  if (!note || !SEASONAL_NOTES[note.noteKey]) {
    plan.idle = 'No seasonal note is due today.';
    return plan;
  }
  const periodKey = `${note.noteKey}:${note.year}`;
  const block = resolveBlock(ctx.blockRows, program.key, `note:${note.noteKey}`, note.year);
  const usedPhotos = photosInUse(ctx.blockRows, note.year, note.noteKey);
  const build = person => recipientEmail => buildSeasonalNote({
    person, noteKey: note.noteKey, year: note.year, noteBlock: block, overrides: ctx.overrides, usedPhotos, recipientEmail, now,
  });
  plan.info = { noteKey: note.noteKey, year: note.year, date: note.date, label: SEASONAL_NOTES[note.noteKey].label, version: block.version };
  const refusal = buildRefusal(() => build(SAMPLE_PERSON)(SAMPLE_PERSON.email));
  if (refusal) plan.error = refusal;
  const extra = updatesFor(ctx, mode);
  for (const customer of customers) {
    if (!customer.pastJobs.length) continue;
    const person = personFor(customer, ctx.ex);
    const history = historyFor(person, ctx.ex, program.key, [periodKey], { extraUpdates: extra(person.email) });
    const decision = decideEngagementSend(person, program, history, now);
    let skip = decision.send ? null : skipOf(decision.reason, decision.detail);
    if (!skip && refusal) skip = skipOf('build_failed', refusal);
    if (!skip && notDue) skip = skipOf('not_due', `This note goes on ${note.date}.`);
    plan.considered.push({
      email: person.email, name: person.name, person, bookingRef: null, blockKey: `note:${note.noteKey}`,
      periodKey, periodKeys: [periodKey], notificationPeriod: retryPeriod(periodKey, history.retryOf), skip, build: build(person),
    });
  }
  if (!plan.considered.length) plan.idle = 'There are no past customers yet.';
  return plan;
}

async function planWinBack(sb, ctx, program, { customers, now, deps = {}, mode = 'live', force = false, stage: wantedStage = null }) {
  const plan = { considered: [], idle: null, error: null, info: null };
  const today = centralDay(now);
  const year = Number(today.slice(0, 4));
  // The season's idea for today (an event's idea ends with its event), and
  // the next one for a customer who already had that idea as a seasonal note.
  const ideas = winBackIdeasFor(today, ctx.overrides);
  const intro = stage => resolveBlock(ctx.blockRows, program.key, `intro:${stage}`);
  const build = (person, stage, ideaKey, credit) => recipientEmail => buildWinBack({
    person, stage, introBlock: intro(stage), ideaKey, ideaBlock: resolveBlock(ctx.blockRows, SEASONAL, `note:${ideaKey}`, year),
    year, overrides: ctx.overrides, credit, recipientEmail, now,
  });
  const refusals = new Map();
  const refusalFor = (stage, ideaKey) => {
    const key = `${stage}:${ideaKey}`;
    if (!refusals.has(key)) refusals.set(key, buildRefusal(() => build(SAMPLE_PERSON, stage, ideaKey, null)(SAMPLE_PERSON.email)));
    return refusals.get(key);
  };
  plan.info = { ideaKey: ideas[0], ideaLabel: SEASONAL_NOTES[ideas[0]]?.label || ideas[0] };
  plan.error = refusalFor(90, ideas[0]) || refusalFor(180, ideas[0]);
  const extra = updatesFor(ctx, mode);
  const holders = await creditHoldersFor(sb, ctx, { now, deps });
  for (const customer of customers) {
    if (!customer.lastJob) continue;
    const days = daysSinceCompleted(customer.lastJob, now);
    let stage = winBackStage(days);
    let notDue = false;
    if (force && (!stage || (wantedStage && Number(wantedStage) !== stage))) {
      stage = [90, 180].includes(Number(wantedStage)) ? Number(wantedStage) : 90;
      notDue = true;
    }
    if (!stage) continue;
    const lastId = customer.lastJob.id;
    const periodKey = `${stage}:${lastId}`;
    const person = personFor(customer, ctx.ex);
    const history = historyFor(person, ctx.ex, program.key, stage === 90 ? [periodKey, `180:${lastId}`] : [periodKey], { extraUpdates: extra(person.email) });
    const decision = decideEngagementSend(person, program, history, now);
    const since = Date.parse(customer.lastCompletedAt);
    const bookedSince = customer.bookings.some(b => b.is_test_booking !== true && Date.parse(b.created_at) > since);
    // Never the idea this address had as a seasonal note in the last 45 days.
    const hadNote = ideaKey => (ctx.ex.sends?.get(person.email) || []).some(r => r.program_key === SEASONAL
      && String(r.period_key || '').startsWith(`${ideaKey}:`) && ENGAGEMENT_SENT_STATUSES.includes(r.status)
      && Number.isFinite(Date.parse(r.sent_at)) && new Date(now).getTime() - Date.parse(r.sent_at) <= 45 * 86400000);
    const ideaKey = ideas.find(key => !hadNote(key)) || ideas[ideas.length - 1];
    let skip = decision.send ? null : skipOf(decision.reason, decision.detail);
    if (!skip && bookedSince) skip = skipOf('booked_since');
    let credit = null;
    if (!skip || force) {
      if (holders === null) skip = skip || skipOf('credit_unavailable');
      else if (holders.has(person.email)) {
        try {
          credit = winBackCredit(await (deps.loadAssembleCashExpiry || loadAssembleCashExpiry)(sb, person.email));
        } catch (error) {
          console.error('[engagement] win-back AssembleCash unreadable:', error?.message || error);
          skip = skip || skipOf('credit_unavailable');
        }
      }
    }
    const refusal = refusalFor(stage, ideaKey);
    if (!skip && refusal) skip = skipOf('build_failed', refusal);
    if (!skip && notDue) skip = skipOf('not_due', days === null ? 'No completed job.' : `The last job was completed ${days} days ago.`);
    const named = credit && credit.balanceCents >= CREDIT_RULES.MIN_CENTS ? credit : null;
    plan.considered.push({
      email: person.email, name: person.name, person, bookingRef: customer.lastJob.ref || null, blockKey: `intro:${stage}`,
      periodKey, periodKeys: [periodKey], notificationPeriod: retryPeriod(periodKey, history.retryOf), stage, ideaKey,
      snapshot: { lastCompletedAt: customer.lastCompletedAt, stage, lastJobId: lastId, ideaKey, credit: named },
      skip, build: build(person, stage, ideaKey, named),
    });
  }
  if (!plan.considered.length) plan.idle = 'No customer is at 90 or 180 days since their last job.';
  return plan;
}

function buildRefusal(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error?.message || 'The email could not be built.';
  }
}

/** Plans one program for these customers. */
export async function planProgram(sb, ctx, program, options = {}) {
  const customers = [...(options.customers || ctx.customers.values())];
  const args = { ...options, customers };
  if (program.key === CARE) return planCare(sb, ctx, program, args);
  if (program.key === CREDIT) return planCredit(sb, ctx, program, args);
  if (program.key === SEASONAL) return planSeasonal(ctx, program, args);
  if (program.key === WIN_BACK) return planWinBack(sb, ctx, program, args);
  return { considered: [], idle: null, error: SKIP_REASONS.unknown_program, info: null };
}

/* ---------- sending ---------- */

/** The row the owner reads for one person. No closures, no html. */
function rowOf(c, extra = {}) {
  return {
    email: c.email, name: c.name || null, periodKey: c.periodKey, bookingRef: c.bookingRef || null,
    ...(c.stage ? { stage: c.stage } : {}), ...extra,
  };
}

function skippedRow(c, skip) {
  return rowOf(c, { reason: skip.reason, label: skip.label, detail: skip.detail ?? null });
}

/** The message sendEmail() receives for one planned person. */
export function engagementMessage(program, c, built) {
  const meta = {
    notificationType: program.notificationType,
    recipientType: 'customer',
    notificationKey: engagementNotificationKey(program.key, c.notificationPeriod, c.email),
    routine: true,
    preheader: built.preheader,
    timeZone: CENTRAL,
    engagement: {
      programKey: program.key, periodKey: c.notificationPeriod, periodKeys: c.periodKeys,
      category: program.category, snapshot: c.snapshot || {},
    },
  };
  if (program.key !== CARE) meta.priority = 'bulk';
  if (c.bookingId) meta.bookingId = c.bookingId;
  if (built.listUnsubscribe) meta.listUnsubscribe = built.listUnsubscribe;
  return { to: c.email, subject: built.subject, html: built.html, replyTo: SUPPORT_EMAIL, meta };
}

async function writeSends(sb, program, c, status, { deliveryKey, reason = null, now }) {
  const rows = c.periodKeys.map(periodKey => ({
    program_key: program.key, period_key: periodKey, recipient_type: 'customer', recipient_id: null,
    email: c.email, block_key: c.blockKey || null, category: program.category, status,
    skip_reason: reason ? String(reason).slice(0, 300) : null, delivery_key: deliveryKey,
    sent_at: new Date(now).toISOString(),
  }));
  if (!rows.length) return true;
  const { error } = await sb.from('engagement_sends').upsert(rows, { onConflict: 'program_key,period_key,email' });
  if (error) {
    // The delivery key still stops a second send: the next run finds it already sent.
    console.error('[engagement] send record not written:', error.message || error);
    return false;
  }
  return true;
}

function emptyOutcome() {
  return { eligible: [], sent: [], queued: [], failed: [], wouldSend: [], skipped: [] };
}

/**
 * Sends (live) or counts (shadow) one program's plan. Every eligible row ends
 * in exactly one of sent, queued, failed, wouldSend (shadow) or skipped.
 */
async function deliverPlan(sb, program, mode, plan, ctx, run) {
  const out = emptyOutcome();
  let stop = null;
  for (const c of plan.considered) {
    if (c.skip) { out.skipped.push(skippedRow(c, c.skip)); continue; }
    out.eligible.push(rowOf(c));
    const skip = (reason, detail = null) => out.skipped.push(skippedRow(c, skipOf(reason, detail)));
    if (mode === 'shadow') {
      if (run.shadowLeft <= 0) { skip('budget'); continue; }
      run.shadowLeft -= 1;
      out.wouldSend.push(rowOf(c));
      if (program.capped) pushUpdate(ctx.shadowUpdates, c.email, run.now);
      continue;
    }
    if (stop) { skip(stop.reason, stop.detail); continue; }
    if (run.clock() - run.startedAt > RUN_TIME_LIMIT_MS) { stop = skipOf('time_limit'); skip('time_limit'); continue; }
    if (run.liveLeft <= 0) { stop = skipOf('budget', run.budgetError); skip('budget', run.budgetError); continue; }
    const state = await run.readState(sb, program.key);
    if (!state.ok || state.mode !== 'live' || state.paused) { stop = skipOf('paused'); skip('paused'); continue; }
    let built;
    try {
      built = c.build(c.email);
    } catch (error) {
      skip('build_failed', error?.message || 'The email could not be built.');
      continue;
    }
    await run.pace();
    let raw = null;
    let governed;
    try {
      governed = await run.governedSend([c], async () => {
        raw = await run.send(engagementMessage(program, c, built));
        // A send the delivery path has queued is not retried here.
        return raw && typeof raw === 'object' ? { ...raw, deferred: Boolean(raw.deferred || raw.retryScheduled) } : raw;
      }, { sb, maxPerRun: 1, label: `engagement:${program.key}` });
    } catch (error) {
      console.error('[engagement] daily email count unreadable:', error?.message || error);
      stop = skipOf('budget', 'The daily email count could not be read.');
      skip(stop.reason, stop.detail);
      continue;
    }
    if (!governed?.attempted) {
      stop = skipOf('budget', 'The platform daily email ceiling was reached.');
      skip(stop.reason, stop.detail);
      continue;
    }
    run.liveLeft -= 1;
    const deliveryKey = engagementDeliveryKey(program.key, c.notificationPeriod, c.email);
    const why = String(raw?.error || raw?.skipped || 'The email provider did not accept it.');
    if (raw?.ok && (raw.providerAccepted || (raw.suppressed && raw.reason === 'already_sent'))) {
      await writeSends(sb, program, c, 'sent', { deliveryKey, now: run.now });
      out.sent.push(rowOf(c, raw.suppressed ? { detail: 'Sent earlier; recorded now.' } : {}));
      if (program.capped) pushUpdate(ctx.liveUpdates, c.email, run.now);
    } else if (raw?.ok && raw.suppressed) {
      skip(raw.reason === 'blocked' ? 'blocked' : 'suppressed');
    } else if (raw?.deferred || raw?.retryScheduled) {
      await writeSends(sb, program, c, 'queued', { deliveryKey, reason: raw.skipped || null, now: run.now });
      out.queued.push(rowOf(c, { detail: raw.nextAttemptAt ? `Goes out after ${raw.nextAttemptAt}.` : 'Queued for the next delivery attempt.' }));
      if (program.capped) pushUpdate(ctx.liveUpdates, c.email, run.now);
    } else if (raw?.logged === true) {
      // The delivery path recorded a refusal for this key; it is final.
      await writeSends(sb, program, c, 'failed', { deliveryKey, reason: why, now: run.now });
      out.failed.push(rowOf(c, { detail: why }));
    } else {
      // Nothing was recorded, so nothing blocks the next run from trying again.
      out.failed.push(rowOf(c, { detail: `${why.replace(/\.+$/, '')}. Tried again on the next run.` }));
    }
  }
  return out;
}

function pushUpdate(map, email, now) {
  if (!map.has(email)) map.set(email, []);
  map.get(email).push(new Date(now).toISOString());
}

/* ---------- queued sends ---------- */

/** notification_log statuses that mean the provider took the email (it went). */
export const SENT_LOG_STATUSES = Object.freeze(new Set([...NOTIFICATION_SUCCESS_STATUSES, 'bounced', 'complained']));

/**
 * Settles engagement_sends rows still 'queued' from notification_log, which
 * holds the delivery truth: sent, cancelled before sending (skipped), or
 * failed for good. Rows still waiting are left. Returns { ok, settled, error }.
 */
export async function reconcileQueuedSends(sb, { now = new Date() } = {}) {
  const { data, error } = await sb.from('engagement_sends')
    .select('id, program_key, period_key, email, delivery_key, sent_at').eq('status', 'queued').limit(1000);
  if (error) return { ok: false, settled: 0, error: error.message || String(error) };
  const rows = (data || []).filter(r => r.delivery_key);
  const logs = new Map();
  const keys = [...new Set(rows.map(r => r.delivery_key))];
  for (let i = 0; i < keys.length; i += 100) {
    const { data: found, error: logError } = await sb.from('notification_log')
      .select('notification_key, status, sent_at, provider_accepted_at, next_attempt_at, error_text')
      .in('notification_key', keys.slice(i, i + 100));
    if (logError) return { ok: false, settled: 0, error: logError.message || String(logError) };
    for (const log of found || []) logs.set(log.notification_key, log);
  }
  let settled = 0;
  for (const row of rows) {
    const log = logs.get(row.delivery_key);
    let patch = null;
    if (!log) {
      if (daysBetween(centralDay(row.sent_at), centralDay(now)) >= 3) patch = { status: 'failed', skip_reason: 'No delivery record was found.' };
    } else if (SENT_LOG_STATUSES.has(log.status)) {
      patch = { status: 'sent', skip_reason: null, sent_at: log.provider_accepted_at || log.sent_at || row.sent_at };
    } else if (log.status === 'cancelled') {
      patch = { status: 'skipped', skip_reason: String(log.error_text || 'Cancelled before sending.').slice(0, 300) };
    } else if (log.status === 'uncertain' || (log.status === 'failed' && !log.next_attempt_at)) {
      patch = { status: 'failed', skip_reason: String(log.error_text || log.status).slice(0, 300) };
    }
    if (!patch) continue;
    const { error: updateError } = await sb.from('engagement_sends').update(patch).eq('id', row.id).eq('status', 'queued');
    if (updateError) console.error('[engagement] queued send not settled:', updateError.message || updateError);
    else settled += 1;
  }
  return { ok: true, settled, error: null };
}

/* ---------- the run record ---------- */

const OUTCOME_RANK = Object.freeze({ sent: 4, queued: 3, failed: 2, wouldSend: 1 });
const rowKey = row => `${row.email}|${row.periodKey}`;

/**
 * One run row per program, run day and mode. A second run the same day merges
 * into it: a person keeps their strongest outcome (sent, queued, failed,
 * wouldSend), and appears under skipped only with no outcome. Pure.
 */
export function mergeRunDetail(previous = {}, next = {}) {
  const eligible = new Map();
  for (const row of [...(previous.eligible || []), ...(next.eligible || [])]) eligible.set(rowKey(row), row);
  const outcome = new Map();
  for (const source of [previous, next]) {
    for (const list of Object.keys(OUTCOME_RANK)) {
      for (const row of source[list] || []) {
        const key = rowKey(row);
        const held = outcome.get(key);
        if (!held || OUTCOME_RANK[list] >= OUTCOME_RANK[held.list]) outcome.set(key, { list, row });
      }
    }
  }
  const skipped = new Map();
  const flatSkipped = source => (Array.isArray(source.skipped) ? source.skipped : Object.values(source.skipped || {}).flat());
  for (const row of [...flatSkipped(previous), ...flatSkipped(next)]) {
    if (!outcome.has(rowKey(row))) skipped.set(rowKey(row), row);
  }
  const merged = { eligible: [...eligible.values()], sent: [], queued: [], failed: [], wouldSend: [], skipped: {} };
  for (const { list, row } of outcome.values()) merged[list].push(row);
  for (const row of skipped.values()) {
    if (!merged.skipped[row.reason]) merged.skipped[row.reason] = [];
    merged.skipped[row.reason].push(row);
  }
  return merged;
}

async function recordRun(sb, program, mode, runDay, outcome, { startedAt, finishedAt, error = null, info = null }) {
  try {
    const { data: existing, error: readError } = await sb.from('engagement_runs')
      .select('id, detail, started_at, error').eq('program_key', program.key).eq('period_key', runDay).eq('mode', mode).maybeSingle();
    if (readError) throw readError;
    const merged = mergeRunDetail(existing?.detail || {}, outcome);
    const row = {
      program_key: program.key, period_key: runDay, mode,
      started_at: existing?.started_at || new Date(startedAt).toISOString(),
      finished_at: new Date(finishedAt).toISOString(),
      eligible: merged.eligible.length,
      sent: merged.sent.length,
      skipped: Object.fromEntries(Object.entries(merged.skipped).map(([reason, rows]) => [reason, rows.length])),
      detail: { ...merged, info: info || existing?.detail?.info || null },
      error: error ? String(error).slice(0, 1000) : null,
    };
    const { error: writeError } = await sb.from('engagement_runs').upsert(row, { onConflict: 'program_key,period_key,mode' });
    if (writeError) throw writeError;
    return { ok: true, merged };
  } catch (failure) {
    console.error('[engagement] run record not written:', failure?.message || failure);
    return { ok: false, error: failure?.message || String(failure) };
  }
}

/* ---------- the daily run ---------- */

/**
 * The cron's whole job. Returns { status, body } for the response:
 *   master switch off     200 { ok, disabled, reason }
 *   migration 147 missing 200 { ok, skipped, code }       (cron health shows a skipped run)
 *   nothing on            200 { ok, disabled, reason }
 *   customers unreadable  503 { error }                    (each active program's run carries the error)
 *   otherwise             200 { ok, runDay, sent, programs[] } (+ partial when a program could not run)
 */
export async function runEngagement(sb, { now: nowArg = null, env = process.env, deps = {} } = {}) {
  const clock = deps.clock || (() => Date.now());
  const now = nowArg ? new Date(nowArg) : new Date(clock());
  if (!engagementEnabled(env)) {
    return { status: 200, body: { ok: true, disabled: true, reason: `${ENGAGEMENT_MASTER_ENV} is not true, so nothing was sent.` } };
  }
  const schema = await (deps.schemaState || engagementSchemaState)(sb);
  if (schema.ready === false) return { status: 200, body: { ok: true, skipped: MIGRATION_147_MESSAGE, code: MIGRATION_147_REQUIRED } };
  if (schema.ready !== true) return { status: 200, body: { ok: false, skipped: schema.error || 'Whether migration 147 is applied could not be checked.' } };

  const { states } = await (deps.loadProgramStates || loadProgramStates)(sb);
  const active = ENGAGEMENT_PROGRAMS
    .map(program => ({ program, state: states.get(program.key) }))
    .filter(({ state }) => state && state.mode !== 'off' && !state.paused);
  if (!active.length) return { status: 200, body: { ok: true, disabled: true, reason: 'Every engagement program is off or paused.' } };

  const runDay = centralDay(now);
  const startedAt = clock();
  const reconcile = await reconcileQueuedSends(sb, { now });
  if (!reconcile.ok) console.error('[engagement] queued sends not settled:', reconcile.error);

  let ctx;
  try {
    ctx = await (deps.loadRunContext || loadRunContext)(sb, { now, deps });
  } catch (error) {
    const message = `The customer list or its exclusions could not be read, so nothing was sent: ${error?.message || error}`;
    for (const { program, state } of active) {
      await recordRun(sb, program, state.mode, runDay, emptyOutcome(), { startedAt, finishedAt: clock(), error: message });
    }
    return { status: 503, body: { error: message } };
  }

  let allowance = 0;
  let budgetError = null;
  try {
    const budget = await (deps.budget || remainingDailyBudget)(sb);
    allowance = Math.max(0, Math.min(CUSTOMER_CAPS.MAX_PER_RUN, Math.floor(CUSTOMER_CAPS.BUDGET_SHARE * Number(budget.remaining || 0))));
  } catch (error) {
    budgetError = 'The daily email count could not be read.';
    console.error('[engagement] budget unreadable:', error?.message || error);
  }
  const interval = (deps.minSendIntervalMs || minSendIntervalMs)();
  const sleep = deps.sleep || sleepFor;
  let lastStart = 0;
  const run = {
    now, clock, startedAt, budgetError,
    liveLeft: allowance, shadowLeft: budgetError ? CUSTOMER_CAPS.MAX_PER_RUN : allowance,
    readState: deps.readProgramState || readProgramState,
    send: deps.sendEmail || sendEmail,
    governedSend: deps.governedSend || governedSend,
    pace: async () => {
      const wait = interval - (clock() - lastStart);
      if (lastStart && wait > 0) await sleep(wait);
      lastStart = clock();
    },
  };

  const programs = [];
  let sent = 0;
  const problems = [];
  for (const { program, state } of active) {
    const programStarted = clock();
    let plan;
    let outcome = emptyOutcome();
    let error = null;
    try {
      plan = await planProgram(sb, ctx, program, { now, deps, mode: state.mode });
      error = plan.error;
      outcome = await deliverPlan(sb, program, state.mode, plan, ctx, run);
    } catch (failure) {
      error = `The run stopped: ${failure?.message || failure}`;
      console.error(`[engagement] ${program.key} failed:`, failure?.message || failure);
    }
    const recorded = await recordRun(sb, program, state.mode, runDay, outcome, {
      startedAt: programStarted, finishedAt: clock(), error, info: plan?.info || (plan?.idle ? { idle: plan.idle } : null),
    });
    if (!recorded.ok) problems.push(`${program.name}: the run record was not saved.`);
    if (error) problems.push(`${program.name}: ${error}`);
    sent += outcome.sent.length;
    programs.push({
      key: program.key, mode: state.mode, idle: plan?.idle || null, error,
      eligible: outcome.eligible.length, sent: outcome.sent.length, queued: outcome.queued.length,
      failed: outcome.failed.length, wouldSend: outcome.wouldSend.length,
      skipped: countBy(outcome.skipped, row => row.reason),
    });
  }
  const body = { ok: true, runDay, sent, settledQueued: reconcile.settled, programs };
  if (problems.length) body.partial = problems.join(' ').slice(0, 1000);
  return { status: 200, body };
}

function countBy(rows, keyOf) {
  const out = {};
  for (const row of rows) out[keyOf(row)] = (out[keyOf(row)] || 0) + 1;
  return out;
}

/* ---------- preview and the owner's test copy ---------- */

/** Switches off every per-person link in a preview, so opening one changes nothing. */
export function disablePreviewLinks(html) {
  return String(html || '')
    .replace(/(\/api\/(?:unsubscribe|email-preferences)\?[^"'\s<>]*?(?:[?&;])t=)[0-9a-f]+/g, '$1preview')
    .replace(/(\/track\?[^"'\s<>]*?)(?:&amp;|&)token=[^"'\s<>&]+/g, '$1');
}

function sampleCustomer(program, now) {
  const completed = new Date(new Date(now).getTime() - CARE_RULES.FROM_DAY * 86400000).toISOString();
  const booking = {
    id: '00000000-0000-4000-8000-000000000000', ref: 'AAE-SAMPLE01', status: 'completed', payment_status: 'captured',
    customer_email: SAMPLE_PERSON.email, customer_name: SAMPLE_PERSON.name, service: 'Furniture Assembly',
    completed_at: completed, created_at: addCalendarDays(centralDay(completed), -3), assembler_name: SAMPLE_PRO,
    is_test_booking: false, guest_mutation_token_hash: null,
  };
  return {
    email: SAMPLE_PERSON.email, name: SAMPLE_PERSON.name, firstName: SAMPLE_PERSON.firstName, bookings: [booking],
    pastJobs: [booking], lastJob: booking, lastCompletedAt: completed, lastBookingAt: booking.created_at,
    openBooking: false, phones: new Set(), sample: true, program: program.key,
  };
}

/**
 * The email one person would get from a program today, with the decision:
 *   { status, body: { ok, program, recipient:{ email, name, sample }, wouldSend, skip, subject, preheader,
 *                     html, text, category, notificationType, note, setupRequired } }
 * email picks the customer; without it, the first person the program would
 * send to today, else the latest past customer, else an invented sample.
 * Built for the person's own address (links switched off), or, with
 * forOwner, for the owner's address (used by the test copy).
 */
export async function previewEngagement(sb, { programKey, email = null, noteKey = null, stage = null, now: nowArg = null, deps = {}, forOwner = false } = {}) {
  const program = findProgram(programKey);
  if (!program) return { status: 400, body: { error: 'Choose a program from the list.' } };
  const now = nowArg ? new Date(nowArg) : new Date();
  const schema = await (deps.schemaState || engagementSchemaState)(sb);
  let ctx;
  try {
    ctx = await (deps.loadRunContext || loadRunContext)(sb, { now, deps });
  } catch (error) {
    console.error('[engagement] preview context unreadable:', error?.message || error);
    return { status: 503, body: { error: 'The customer list could not be read, so no preview was made.' } };
  }
  const options = { now, deps, force: true, noteKey, stage, mode: 'live' };
  let pool;
  let sample = false;
  if (email) {
    const customer = ctx.customers.get(normalizeEmail(email));
    if (!customer) return { status: 404, body: { error: 'No booking has that email address.' } };
    pool = [customer];
  } else {
    const today = await planProgram(sb, ctx, program, { now, deps, mode: 'live', noteKey, stage });
    const going = today.considered.find(c => !c.skip);
    const holders = program.key === CREDIT ? await creditHoldersFor(sb, ctx, { now, deps }) : null;
    const past = [...ctx.customers.values()].filter(c => c.pastJobs.length && (!holders || holders.has(c.email)))
      .sort((a, b) => Date.parse(b.lastCompletedAt) - Date.parse(a.lastCompletedAt));
    pool = going ? [ctx.customers.get(going.email)] : past.length ? [past[0]] : null;
    if (!pool) {
      sample = true;
      pool = [sampleCustomer(program, now)];
    }
  }
  const plan = await planProgram(sb, ctx, program, { ...options, customers: pool });
  const entry = plan.considered.find(c => !c.skip) || plan.considered[0] || null;
  const recipient = pool[0];
  const base = {
    ok: true, program: program.key,
    recipient: { email: sample ? null : recipient.email, name: recipient.name || null, sample },
    setupRequired: schema.ready === false ? { code: MIGRATION_147_REQUIRED, message: MIGRATION_147_MESSAGE } : null,
    note: [
      sample ? 'There is no past customer yet, so this shows an invented sample.' : null,
      schema.ready === false ? 'Migration 147 is not applied: this uses the default text.' : null,
    ].filter(Boolean).join(' ') || null,
  };
  if (!entry) {
    const why = plan.error || plan.idle || (program.key === CREDIT ? 'This customer has no AssembleCash that would expire.' : 'This customer has no completed, paid job.');
    return { status: 200, body: { ...base, wouldSend: false, skip: { reason: 'not_applicable', label: why, detail: null }, subject: null, preheader: null, html: null, text: null } };
  }
  const wouldSend = !entry.skip && !sample;
  const skip = sample ? { reason: 'sample', label: 'Invented sample, never sent', detail: null } : entry.skip;
  if (!entry.build) {
    return { status: 200, body: { ...base, wouldSend: false, skip, subject: null, preheader: null, html: null, text: null } };
  }
  const to = forOwner ? ownerEmail() : (sample ? SAMPLE_PERSON.email : entry.email);
  let built;
  try {
    built = entry.build(to, { forOwner });
  } catch (error) {
    return {
      status: 200,
      body: { ...base, wouldSend: false, skip: skipOf('build_failed', error?.message || 'The email could not be built.'), subject: null, preheader: null, html: null, text: null },
    };
  }
  const html = forOwner ? built.renderedHtml : disablePreviewLinks(built.renderedHtml);
  const text = forOwner ? built.text : disablePreviewLinks(built.text);
  return {
    status: 200,
    body: {
      ...base, wouldSend, skip: skip || null, subject: built.subject, preheader: built.preheader, html, text,
      category: built.category, notificationType: built.notificationType, periodKey: entry.periodKey,
      linksDisabled: !forOwner,
    },
    built,
  };
}

/**
 * A copy of the preview to the owner's own address, "[TEST]" in the subject.
 * Never to anyone else, never counted: no engagement_sends row, no run row.
 */
export async function sendEngagementTest(sb, { programKey, email = null, noteKey = null, stage = null, now = null, deps = {} } = {}) {
  const preview = await previewEngagement(sb, { programKey, email, noteKey, stage, now, deps, forOwner: true });
  if (preview.status !== 200) return preview;
  if (!preview.built) return { status: 409, body: { error: `There is nothing to send: ${preview.body.skip?.detail || preview.body.skip?.label || 'the email could not be built'}.` } };
  const to = ownerEmail();
  const send = deps.sendEmail || sendEmail;
  const result = await Promise.resolve(send({
    to,
    subject: `[TEST] ${preview.built.subject}`,
    html: preview.built.html,
    replyTo: SUPPORT_EMAIL,
    meta: {
      notificationType: ENGAGEMENT_TEST_TYPE, recipientType: 'customer', ownerInitiated: true, dedupeWindowMin: 1,
      preheader: preview.built.preheader,
    },
  })).catch(error => ({ ok: false, error: error?.message || String(error) }));
  if (result?.ok && result.suppressed) {
    return { status: 200, body: { ok: true, message: `A test copy already went to ${to} in the last minute. Check that inbox.` } };
  }
  if (!result?.ok) {
    const why = result?.deferred ? 'it is queued and will be retried' : String(result?.error || 'the email provider did not accept it').replace(/\.+$/, '');
    return { status: 502, body: { error: `The test copy was not sent: ${why}.` } };
  }
  const who = preview.body.recipient.sample ? 'an invented sample customer' : `${preview.body.recipient.name || preview.body.recipient.email}'s details`;
  return { status: 200, body: { ok: true, message: `Test copy sent to ${to}, with ${who}.`, subject: `[TEST] ${preview.built.subject}` } };
}

/** How many past customers the preview picker lists (newest job first). */
export const PREVIEW_CUSTOMER_LIMIT = 300;

/**
 * The people the owner can pick for a preview, decided here so the panel never
 * builds its own list: past customers (a completed, paid, non-test job), newest
 * job first; for the AssembleCash reminder, only those holding credit. Plus
 * the choices a program previews by (a seasonal note, a win-back stage).
 *   { customers: [{ email, name, lastJobAt, lastJobRef, jobs }], truncated, choices, note }
 * Throws on a failed read.
 */
export async function previewCustomers(sb, { programKey, now = new Date(), deps = {} } = {}) {
  const program = findProgram(programKey);
  if (!program) throw new Error(SKIP_REASONS.unknown_program);
  const customers = await (deps.loadCustomerBase || loadCustomerBase)(sb, { now });
  let holders = null;
  if (program.key === CREDIT) holders = await (deps.loadCreditHolders || loadCreditHolders)(sb, { now });
  const all = [...customers.values()]
    .filter(c => c.pastJobs.length && (!holders || holders.has(c.email)))
    .sort((a, b) => Date.parse(b.lastCompletedAt) - Date.parse(a.lastCompletedAt) || a.email.localeCompare(b.email))
    .map(c => ({ email: c.email, name: c.name || null, lastJobAt: c.lastCompletedAt || null, lastJobRef: c.lastJob?.ref || null, jobs: c.pastJobs.length }));
  const choices = program.key === SEASONAL
    ? { kind: 'noteKey', label: 'Seasonal note', options: Object.entries(SEASONAL_NOTES).map(([value, n]) => ({ value, label: n.label })) }
    : program.key === WIN_BACK
      ? { kind: 'stage', label: 'Win-back note', options: [90, 180].map(value => ({ value: String(value), label: `${value} days after the last job` })) }
      : null;
  return {
    customers: all.slice(0, PREVIEW_CUSTOMER_LIMIT),
    truncated: all.length > PREVIEW_CUSTOMER_LIMIT,
    choices,
    note: program.key === CREDIT ? 'Customers holding AssembleCash, newest job first.' : 'Past customers, newest job first.',
  };
}

/**
 * Builds one block's text into its email for an invented sample customer.
 * Returns the built email; throws EngagementBuildError (or a copy refusal)
 * when the email could not be sent as written.
 */
export function sampleBlockEmail(programKey, block, { year, overrides = [], usedPhotos = new Map(), now = new Date() } = {}) {
  const program = findProgram(programKey);
  if (!program) throw new Error(SKIP_REASONS.unknown_program);
  const sample = sampleCustomer(program, now);
  const person = { email: SAMPLE_PERSON.email, name: SAMPLE_PERSON.name, firstName: SAMPLE_PERSON.firstName };
  if (programKey === CARE) {
    return buildCareCheckIn({ person, booking: sample.lastJob, itemGroups: [], tipsBlock: block, crew: false, manageUrl: `${SITE}/track`, recipientEmail: person.email });
  }
  if (programKey === SEASONAL) {
    return buildSeasonalNote({ person, noteKey: block.blockKey.replace(/^note:/, ''), year, noteBlock: block, overrides, usedPhotos, recipientEmail: person.email });
  }
  if (programKey === WIN_BACK) {
    const ideaKey = winBackIdeaFor(centralDay(now), overrides);
    return buildWinBack({
      person, stage: Number(block.blockKey.replace(/^intro:/, '')), introBlock: block, ideaKey,
      ideaBlock: resolveBlock([], SEASONAL, `note:${ideaKey}`, year), year, overrides, credit: null, recipientEmail: person.email,
    });
  }
  throw new Error('This program has no text to edit.');
}

/** The invented person a text preview is shown with. */
export const SAMPLE_PREVIEW_NAME = SAMPLE_PERSON.name;

/**
 * Builds one block's text into its email for an invented sample customer, so
 * a save is refused when the email could not be sent (a price that moved, a
 * placeholder with no value). Returns null, or the reason in the owner's words.
 */
export function trialBuildBlock(programKey, block, options = {}) {
  if (!findProgram(programKey)) return SKIP_REASONS.unknown_program;
  return buildRefusal(() => sampleBlockEmail(programKey, block, options));
}

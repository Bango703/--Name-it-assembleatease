/**
 * The engagement email program (docs/decisions/2026-12-22-engagement-email-program.md):
 * one owner for who receives which engagement email, and when.
 *
 * What lives here, and nothing else decides:
 *   - the program registry (key, category, preference, notification type);
 *   - the customer caps (Chairman ruling, section 17: the owner may tighten
 *     them, never loosen them);
 *   - the exclusions applied before any send (test bookings, owner and staff
 *     addresses, demo accounts, test addresses, the block list, opt-outs, open
 *     cases);
 *   - decideEngagementSend(person, program, history, now), the ONE pure
 *     decision the cron, the owner's preview and the tests all call;
 *   - the loaders that build a person and their history from the database;
 *   - whether migration 147 is applied (MIGRATION_147_REQUIRED);
 *   - the re-check the notification retry worker runs before a queued
 *     engagement email goes out late (engagementRetryEligibility).
 *
 * Builders (api/_engagement-builders.js) say what an email contains; the run
 * engine (api/_engagement-run.js) sends. Neither decides who.
 *
 * Money is never computed here. AssembleCash amounts come from
 * api/_assemblecash.js (the balance rule of migration 037); prices come from
 * the catalog by item name, in the builders.
 */
import { normalizeEmail } from './_broadcast.js';
import { ownerEmail, isMarketingNotificationType } from './_email.js';
import { isProtectedAddress, normalizeContactEmail, loadContactBlocks, matchContactBlock } from './_contact-blocks.js';
import { isTestEaserAccount } from './_easer-notices.js';
import { normalizeUsPhone } from './_phone.js';
import { greetingFirstName, normalizePersonName } from './_person-name.js';
import { POSTJOB_GATE_FIELDS, postjobBlockReason, loadPostjobSuppressions, jobHoldReason } from './_postjob-notifications.js';
import { loadDemoAccountEmails } from './_demo-accounts.js';
import { loadReviewCases, isOpenCase, caseHoldsReviewAsk } from './_review-asks.js';
import { loadPreferences, isEngagementSchemaMissing, PREFERENCE_CATEGORIES } from './_email-preferences.js';
import { loadAssembleCashExpiry, expiringCredit } from './_assemblecash.js';
import { centralDay, daysBetween, monthOf, customerNoteDate, CUSTOMER_NOTE_KEYS } from './_engagement-calendar.js';
import { ACTIVE_BOOKING_STATUSES, BOOKING_STATUS } from './_source-of-truth.js';
import { NOTIFICATION_SUCCESS_STATUSES, notificationDeliveryKey } from './_notification-policy.js';

/* ---------- switches and setup ---------- */

/** The master switch. Anything but the exact word true is off. */
export const ENGAGEMENT_MASTER_ENV = 'ENGAGEMENT_EMAILS_ENABLED';
export function engagementEnabled(env = process.env) {
  return String(env?.[ENGAGEMENT_MASTER_ENV] || '').trim().toLowerCase() === 'true';
}

export const ENGAGEMENT_MIGRATION = 147;
export const MIGRATION_147_REQUIRED = 'MIGRATION_147_REQUIRED';
export const MIGRATION_147_MESSAGE = 'The engagement emails need database migration 147. Run api/migrations/147_engagement_email_program.sql in Supabase, then reload this page. Nothing is saved or sent until then.';

/** The owner's test copy: always to the owner's address, never counted. */
export const ENGAGEMENT_TEST_TYPE = 'customer_engagement_test';

export const PROGRAM_MODES = Object.freeze(['off', 'shadow', 'live']);

/** The daily run's hour, UTC (vercel.json "0 15 * * *"; a guard holds the two together). */
export const ENGAGEMENT_CRON_HOUR_UTC = 15;

/* ---------- registry ---------- */

/**
 * The customer programs built. Order is send priority within one run.
 * category: the email category (section 4 of the design). preference: the
 * category a person can turn off on the preference page (null: cannot).
 * capped: counts toward, and is held by, the customer marketing cap.
 */
export const ENGAGEMENT_PROGRAMS = Object.freeze([
  Object.freeze({
    key: 'customer_care_check_in', code: 'C1', name: 'Care check-in', audience: 'customer',
    category: 'transactional', preference: null, notificationType: 'customer_care_check_in',
    commercial: false, capped: false,
    schedule: 'Day 5 after a completed, charged job. Skipped when a case is open or the customer reported an issue.',
  }),
  Object.freeze({
    key: 'customer_assemblecash_expiring', code: 'C2', name: 'AssembleCash reminder', audience: 'customer',
    category: 'account', preference: 'customer_reminders', notificationType: 'customer_assemblecash_expiring',
    commercial: false, capped: false,
    schedule: '30 days and 7 days before AssembleCash expires, when at least $1.00 would expire and nothing is booked.',
  }),
  Object.freeze({
    key: 'customer_seasonal', code: 'C3', name: 'Seasonal notes', audience: 'customer',
    category: 'customer_updates', preference: 'customer_updates', notificationType: 'customer_seasonal',
    commercial: true, capped: true,
    schedule: 'Eight dates a year from the calendar, to past customers.',
  }),
  Object.freeze({
    key: 'customer_win_back', code: 'C5 / C6', name: 'Win-back', audience: 'customer',
    category: 'customer_updates', preference: 'customer_updates', notificationType: 'customer_win_back',
    commercial: true, capped: true,
    schedule: '90 and 180 days after the last completed job, with nothing booked since. The 180-day note carries no offer. The 90 and 180 days are estimates, not yet measured.',
  }),
]);

export const ENGAGEMENT_NOTIFICATION_TYPES = Object.freeze(ENGAGEMENT_PROGRAMS.map(p => p.notificationType));
export const findProgram = key => ENGAGEMENT_PROGRAMS.find(p => p.key === String(key || '')) || null;
export const programForType = type => ENGAGEMENT_PROGRAMS.find(p => p.notificationType === String(type || '')) || null;

export const CATEGORY_LABELS = Object.freeze({
  transactional: 'Transactional (no unsubscribe)',
  account: 'Account (can be turned off)',
  customer_updates: 'Customer Updates (marketing)',
  easer_updates: 'Easer Updates',
});

/* ---------- rules ---------- */

/** The customer caps. Part of the product; tighten here, never loosen. */
export const CUSTOMER_CAPS = Object.freeze({
  MIN_GAP_DAYS: 14,           // at most one customer_updates email per 14 days
  MAX_PER_MONTH: 2,           // and two per calendar month (Central)
  POST_JOB_QUIET_DAYS: 7,     // none in the 7 days after a completed job
  DORMANT_AFTER_DAYS: 365,    // seasonal mail stops after 12 months with no click and no booking
  CARE_SAME_BOOKING_HOURS: 24,
  BUDGET_SHARE: 0.6,          // engagement spends at most 60% of what remains of the daily ceiling
  MAX_PER_RUN: 200,
});

export const CARE_RULES = Object.freeze({ FROM_DAY: 5, UNTIL_DAY: 6, REPORT_WITHIN_DAYS: 7 });
export const CREDIT_RULES = Object.freeze({
  MIN_CENTS: 100,
  STAGES: Object.freeze([
    Object.freeze({ stage: 30, fromDays: 8, toDays: 30 }),
    Object.freeze({ stage: 7, fromDays: 1, toDays: 7 }),
  ]),
});
export const WIN_BACK_RULES = Object.freeze({ FIRST_DAYS: 90, SECOND_DAYS: 180 });
export const SEASONAL_RULES = Object.freeze({ CATCH_UP_DAYS: 7 });

/** Payment states of a job the customer paid for. */
export const CHARGED_PAYMENT_STATUSES = Object.freeze(['captured', 'offline_recorded']);
/** Past customers include a job later partly refunded. */
export const PAST_CUSTOMER_PAYMENT_STATUSES = Object.freeze([...CHARGED_PAYMENT_STATUSES, 'partially_refunded']);

/** Why a person did not get an email, in the owner's words. */
export const SKIP_REASONS = Object.freeze({
  no_email: 'No valid email address',
  owner_address: 'Your own or a staff address',
  demo_account: 'Demo account',
  test_address: 'Test address or test name',
  blocked: 'On your block list',
  suppressed: 'Unsubscribed from all marketing email',
  opted_out: 'Turned this kind of email off',
  already_sent: 'Already sent for this date or job',
  previous_attempt_failed: 'The email for this date or job failed earlier and is not sent again',
  open_case: 'Has an open case',
  issue_reported: 'Reported an issue on this job',
  job_on_hold: 'This job has a hold on it',
  open_booking: 'Has a booking coming up',
  booked_since: 'Booked again since the last job',
  recent_job: `Job completed in the last ${CUSTOMER_CAPS.POST_JOB_QUIET_DAYS} days`,
  dormant: `No booking or click in ${Math.round(CUSTOMER_CAPS.DORMANT_AFTER_DAYS / 30.4)} months`,
  recent_update: `Had an update email in the last ${CUSTOMER_CAPS.MIN_GAP_DAYS} days`,
  monthly_limit: `Had ${CUSTOMER_CAPS.MAX_PER_MONTH} update emails this month`,
  care_recent_email: `Had another email about this job in the last ${CUSTOMER_CAPS.CARE_SAME_BOOKING_HOURS} hours (tried again tomorrow)`,
  not_due: 'Not due today',
  credit_below_minimum: `Less than $${(CREDIT_RULES.MIN_CENTS / 100).toFixed(2)} would expire`,
  credit_unavailable: 'AssembleCash could not be read, so nothing was sent',
  build_failed: 'The email could not be built',
  budget: 'Daily email budget reached (tried again tomorrow)',
  paused: 'Program paused or turned off during the run',
  time_limit: 'Run time limit reached (tried again tomorrow)',
  unknown_program: 'Unknown program',
});

/** What each job hold means, in the owner's words (the holds: api/_postjob-notifications.js). */
export const JOB_HOLD_LABELS = Object.freeze({
  return_visit: 'A return visit is scheduled',
  payout_paused: 'You paused this job',
  card_dispute: 'The card payment is disputed',
  damage_review: 'A damage review is open',
});

/** engagement_sends statuses that mean the email went, or is on its way. */
export const ENGAGEMENT_SENT_STATUSES = Object.freeze(['sent', 'queued']);

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Statuses that mean an email reached, or is still on its way to, the person.
const COUNTED_STATUSES = Object.freeze([...NOTIFICATION_SUCCESS_STATUSES, 'queued', 'deferred', 'uncertain', 'complained']);

const latest = (...values) => values.filter(v => v && Number.isFinite(Date.parse(v))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;

/* ---------- the decision ---------- */

/**
 * Whether one person gets one program's email now. Pure.
 *
 * person:  { email, isOwner, isDemo, isTest, blocked, suppressed, optedOut:Set,
 *            openCase, jobHold:{ reason, ref }|null, openBooking, lastCompletedAt,
 *            lastServiceAt, lastBookingAt, lastClickAt }
 *          lastServiceAt: the latest completed job whatever its payment state
 *          (a job refunded in full still starts the post-job quiet).
 * program: a registry entry
 * history: { alreadySent, previousFailure:{ detail }|null, updatesSentAt:[ISO], bookingEmailsAt:[ISO] }
 *          updatesSentAt: every marketing email to this address (any sender),
 *          and any sent earlier in this run. bookingEmailsAt: every email about
 *          the booking a care check-in is for.
 * Returns { send: true } or { send: false, reason, label, detail }.
 * The order is the order the owner reads reasons in; the first that applies wins.
 *
 * Transactional mail (the care check-in) is booking mail: a marketing opt-out,
 * a job hold elsewhere, an upcoming booking and the post-job quiet do not stop
 * it (the postjob gate in careGateReason checks its own job). Every other
 * program is held by all of them (Chairman ruling: only C1 is exempt).
 */
export function decideEngagementSend(person = {}, program = null, history = {}, now = new Date()) {
  const skip = (reason, detail = null) => ({ send: false, reason, label: SKIP_REASONS[reason] || reason, detail });
  if (!program || !findProgram(program.key)) return skip('unknown_program');
  const email = normalizeEmail(person.email);
  const today = centralDay(now);
  const transactional = program.category === 'transactional';
  if (!VALID_EMAIL.test(email)) return skip('no_email');
  if (person.isOwner) return skip('owner_address');
  if (person.isDemo) return skip('demo_account');
  if (person.isTest) return skip('test_address');
  if (person.blocked) return skip('blocked');
  if (person.suppressed && !transactional) return skip('suppressed');
  if (program.preference && person.optedOut instanceof Set && person.optedOut.has(program.preference)) {
    return skip('opted_out', PREFERENCE_CATEGORIES[program.preference]?.label || program.preference);
  }
  if (history.alreadySent) return skip('already_sent');
  if (history.previousFailure) return skip('previous_attempt_failed', history.previousFailure.detail || null);
  if (person.openCase) return skip('open_case');
  if (!transactional) {
    if (person.jobHold) {
      const label = JOB_HOLD_LABELS[person.jobHold.reason] || person.jobHold.reason;
      return skip('job_on_hold', person.jobHold.ref ? `${label} (${person.jobHold.ref})` : label);
    }
    if (person.openBooking) return skip('open_booking');
    const lastService = latest(person.lastServiceAt, person.lastCompletedAt);
    if (lastService && daysBetween(centralDay(lastService), today) < CUSTOMER_CAPS.POST_JOB_QUIET_DAYS) {
      return skip('recent_job');
    }
  }
  if (program.capped) {
    const lastTouch = latest(person.lastBookingAt, person.lastClickAt);
    if (!lastTouch || daysBetween(centralDay(lastTouch), today) > CUSTOMER_CAPS.DORMANT_AFTER_DAYS) return skip('dormant');
    const updates = (history.updatesSentAt || []).filter(at => Number.isFinite(Date.parse(at))).map(at => centralDay(at)).sort();
    const lastUpdate = updates[updates.length - 1];
    if (lastUpdate && daysBetween(lastUpdate, today) < CUSTOMER_CAPS.MIN_GAP_DAYS) return skip('recent_update', lastUpdate);
    if (updates.filter(day => monthOf(day) === monthOf(today)).length >= CUSTOMER_CAPS.MAX_PER_MONTH) return skip('monthly_limit');
  }
  if (program.key === 'customer_care_check_in') {
    const cutoff = new Date(now).getTime() - CUSTOMER_CAPS.CARE_SAME_BOOKING_HOURS * 3600000;
    if ((history.bookingEmailsAt || []).some(at => Date.parse(at) > cutoff)) return skip('care_recent_email');
  }
  return { send: true, reason: null, label: null, detail: null };
}

/* ---------- small pure helpers the planner and the builders share ---------- */

/** Days since a job was completed, in Central calendar days. */
export function daysSinceCompleted(booking, now = new Date()) {
  if (!booking?.completed_at || !Number.isFinite(Date.parse(booking.completed_at))) return null;
  return daysBetween(centralDay(booking.completed_at), centralDay(now));
}

/** A booking still ahead of the customer: staffed or under way, or pending for today or later. */
export function isOpenBooking(booking, now = new Date()) {
  if (!booking || booking.is_test_booking === true) return false;
  if (ACTIVE_BOOKING_STATUSES.includes(booking.status)) return true;
  if (booking.status !== BOOKING_STATUS.PENDING) return false;
  const day = String(booking.date || '').slice(0, 10);
  return !/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= centralDay(now);
}

export function isChargedCompleted(booking) {
  return booking?.status === BOOKING_STATUS.COMPLETED && booking.is_test_booking !== true
    && CHARGED_PAYMENT_STATUSES.includes(booking.payment_status);
}

export function isPastCustomerJob(booking) {
  return booking?.status === BOOKING_STATUS.COMPLETED && booking.is_test_booking !== true
    && PAST_CUSTOMER_PAYMENT_STATUSES.includes(booking.payment_status)
    && Number.isFinite(Date.parse(booking.completed_at || ''));
}

/** The latest completed, non-test job of these bookings, whatever its payment state, or null. */
export function lastServiceAt(bookings = []) {
  return latest(...bookings.filter(b => b && b.is_test_booking !== true && b.status === BOOKING_STATUS.COMPLETED).map(b => b.completed_at));
}

/** The first hold on any non-test booking of these: { reason, ref } or null. */
export function jobHoldOf(bookings = []) {
  for (const booking of bookings) {
    if (!booking || booking.is_test_booking === true) continue;
    const reason = jobHoldReason(booking);
    if (reason) return { reason, ref: booking.ref || null };
  }
  return null;
}

/** The note due today (or in its 7-day catch-up), with the owner's moves and skips applied. */
export function dueSeasonalNote(now = new Date(), overrides = []) {
  const today = centralDay(now);
  const year = Number(today.slice(0, 4));
  const due = [];
  for (const y of [year - 1, year]) {
    for (const key of CUSTOMER_NOTE_KEYS) {
      const note = customerNoteDate(key, y, overrides);
      if (!note || note.skipped) continue;
      const age = daysBetween(note.date, today);
      if (age >= 0 && age < SEASONAL_RULES.CATCH_UP_DAYS) due.push(note);
    }
  }
  return due.sort((a, b) => (a.date < b.date ? 1 : -1))[0] || null;
}

/** C2 stage for a lot expiring on `expiresAt`, or null when no reminder is due. */
export function creditStageFor(expiresAt, now = new Date()) {
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) return null;
  const left = daysBetween(centralDay(now), centralDay(expiresAt));
  const stage = CREDIT_RULES.STAGES.find(s => left >= s.fromDays && left <= s.toDays);
  return stage ? { stage: stage.stage, daysLeft: left } : null;
}

/**
 * The AssembleCash a person would lose per lot, with the reminder stage due
 * today: [{ lotId, expiresAt, expiringCents, stage, daysLeft, periodKey }].
 */
export function creditDue(expiry, now = new Date()) {
  return expiringCredit(expiry)
    .filter(lot => lot.expiringCents > 0)
    .map(lot => ({ ...lot, ...(creditStageFor(lot.expiresAt, now) || {}) }))
    .filter(lot => lot.stage)
    .map(lot => ({ ...lot, periodKey: `${lot.lotId}:${lot.stage}` }));
}

/**
 * The AssembleCash a win-back note names: the whole balance (what /track and
 * checkout show), and the part that expires first with its date.
 *   { balanceCents, firstExpiresAt, firstExpiringCents }
 * firstExpiringCents equals balanceCents when all of it expires that day.
 */
export function winBackCredit(expiry) {
  const balanceCents = Math.max(0, Math.round(Number(expiry?.balanceCents) || 0));
  const byDay = new Map();
  for (const lot of expiringCredit(expiry)) {
    if (lot.expiringCents <= 0) continue;
    const day = centralDay(lot.expiresAt);
    byDay.set(day, (byDay.get(day) || 0) + lot.expiringCents);
  }
  const first = [...byDay.keys()].sort()[0] || null;
  return { balanceCents, firstExpiresAt: first, firstExpiringCents: first ? Math.min(byDay.get(first), balanceCents) : 0 };
}

/** The win-back stage due for a last completed job, or null. */
export function winBackStage(daysSince) {
  if (!Number.isFinite(daysSince)) return null;
  if (daysSince >= WIN_BACK_RULES.SECOND_DAYS) return 180;
  if (daysSince >= WIN_BACK_RULES.FIRST_DAYS) return 90;
  return null;
}

/** The durable notification key one engagement email is sent under. */
export function engagementNotificationKey(programKey, periodKey, email) {
  return `engagement:${programKey}:${periodKey}:${normalizeEmail(email)}`;
}

/** The notification_log.notification_key that key becomes (prepareNotification). */
export function engagementDeliveryKey(programKey, periodKey, email) {
  return notificationDeliveryKey('email', `customer:${normalizeEmail(email)}`, engagementNotificationKey(programKey, periodKey, email));
}

/* ---------- loaders ---------- */

/** Migration 147: { ready: true|false|null, error? } (null: could not be checked). */
export async function engagementSchemaState(sb) {
  try {
    const { data, error } = await sb.from('platform_schema_state')
      .select('migration_number').eq('migration_number', ENGAGEMENT_MIGRATION).maybeSingle();
    if (error) return { ready: null, error: 'Whether migration 147 is applied could not be checked.' };
    return { ready: Boolean(data) };
  } catch {
    return { ready: null, error: 'Whether migration 147 is applied could not be checked.' };
  }
}

/** Every row of a query, 1,000 at a time. build(from, to) returns the ranged query. */
export async function selectAll(build, { pageSize = 1000, max = 50000 } = {}) {
  const rows = [];
  for (let from = 0; from < max; from += pageSize) {
    const { data, error } = await build(from, from + pageSize - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return { data: rows, error: null };
}

const chunks = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

export const CUSTOMER_BOOKING_FIELDS = 'id, ref, status, payment_status, customer_email, customer_name, customer_phone, service, date, time, created_at, completed_at, is_test_booking, return_visit_required, assembler_name, guest_mutation_token_hash, ' + POSTJOB_GATE_FIELDS;

/**
 * Every customer with a booking, grouped by address:
 *   Map(email -> { email, name, firstName, bookings[], pastJobs[], lastJob, lastCompletedAt,
 *                  lastBookingAt, openBooking, phones:Set })
 * pastJobs: completed, paid, non-test jobs. Test bookings never make anyone a customer.
 * Throws on a failed read.
 */
export async function loadCustomerBase(sb, { now = new Date() } = {}) {
  const { data, error } = await selectAll((from, to) => sb.from('bookings').select(CUSTOMER_BOOKING_FIELDS)
    .not('customer_email', 'is', null).order('created_at', { ascending: true }).range(from, to));
  if (error) throw new Error(`bookings could not be read: ${error.message || error}`);
  const customers = new Map();
  for (const booking of data || []) {
    const email = normalizeEmail(booking.customer_email);
    if (!email) continue;
    if (!customers.has(email)) customers.set(email, { email, name: '', bookings: [], pastJobs: [], phones: new Set() });
    const c = customers.get(email);
    c.bookings.push(booking);
    if (booking.is_test_booking === true) continue;
    if (booking.customer_name) c.name = normalizePersonName(booking.customer_name);
    const phone = normalizeUsPhone(booking.customer_phone);
    if (phone) c.phones.add(phone);
    if (isPastCustomerJob(booking)) c.pastJobs.push(booking);
  }
  for (const c of customers.values()) {
    c.pastJobs.sort((a, b) => Date.parse(a.completed_at) - Date.parse(b.completed_at));
    c.lastJob = c.pastJobs[c.pastJobs.length - 1] || null;
    c.lastCompletedAt = c.lastJob?.completed_at || null;
    const real = c.bookings.filter(b => b.is_test_booking !== true);
    c.lastBookingAt = latest(...real.map(b => b.created_at));
    c.openBooking = real.some(b => isOpenBooking(b, now));
    c.firstName = greetingFirstName(c.name, 'there');
  }
  return customers;
}

/**
 * Who is the owner: addresses (ownerEmail(), the owner's own Easer account),
 * names (that account's name) and the owner's personal phone. Never a list
 * typed here. Throws on a failed read: the owner must never be mailed as a
 * customer because a lookup failed.
 */
export async function loadOwnerIdentity(sb, env = process.env) {
  const addresses = new Set([normalizeContactEmail(ownerEmail()), 'service@assembleatease.com'].filter(Boolean));
  const names = new Set();
  const { data, error } = await sb.from('profiles').select('email, full_name').eq('is_owner', true);
  if (error) throw new Error(`owner accounts could not be read: ${error.message || error}`);
  for (const row of data || []) {
    const address = normalizeContactEmail(row.email);
    if (address) addresses.add(address);
    const name = normalizePersonName(row.full_name).toLowerCase();
    if (name && name.includes(' ')) names.add(name);
  }
  return { addresses, names, phone: normalizeUsPhone(env.OWNER_PERSONAL_PHONE) || null };
}

/** Whether a customer is the owner: address, the owner's account name, or the owner's phone on a booking. */
export function isOwnerCustomer(customer, identity) {
  const email = customer?.email;
  if (isProtectedAddress(email, { ownerAddress: ownerEmail() })) return true;
  if (!identity) return false;
  if (identity.addresses.has(normalizeContactEmail(email))) return true;
  const name = normalizePersonName(customer?.name || '').toLowerCase();
  if (name && identity.names.has(name)) return true;
  return Boolean(identity.phone) && Boolean(customer?.phones?.has?.(identity.phone));
}

/** Demo account addresses (api/_demo-accounts.js owns the lookup). Missing column: none. */
export async function loadDemoEmails(sb) {
  const emails = await loadDemoAccountEmails(sb);
  return new Set([...emails].map(normalizeContactEmail).filter(Boolean));
}

/**
 * Cases for these bookings and addresses: { bookingCases: Map(id -> cases[]), openEmails:Set }.
 * Throws on a failed read (the run refuses rather than mail someone mid-dispute).
 */
export async function loadCases(sb, bookingIds = [], emails = []) {
  const bookingCases = new Map();
  for (const ids of chunks([...new Set(bookingIds.filter(Boolean))], 200)) {
    for (const c of await loadReviewCases(sb, ids)) {
      if (!bookingCases.has(c.booking_id)) bookingCases.set(c.booking_id, []);
      bookingCases.get(c.booking_id).push(c);
    }
  }
  const openEmails = new Set();
  for (const list of chunks([...new Set(emails.map(normalizeEmail).filter(Boolean))], 200)) {
    const { data, error } = await sb.from('operations_cases').select('customer_email, status').in('customer_email', list);
    if (error) throw new Error(`case lookup failed: ${error.message || error}`);
    for (const row of data || []) if (isOpenCase(row)) openEmails.add(normalizeEmail(row.customer_email));
  }
  return { bookingCases, openEmails };
}

/**
 * Email history for these addresses:
 *   { updates: Map(email -> [sentAt]), byBooking: Map(bookingId -> [sentAt]), clicks: Map(email -> lastClickAt) }
 * updates: marketing emails (any sender) in the last 40 days that reached, or
 * are still on their way to, the person. Throws on a failed read.
 */
export async function loadEmailHistory(sb, emails = [], { now = new Date() } = {}) {
  const since = new Date(new Date(now).getTime() - 40 * 86400000).toISOString();
  const clickSince = new Date(new Date(now).getTime() - 366 * 86400000).toISOString();
  const updates = new Map();
  const byBooking = new Map();
  const clicks = new Map();
  for (const list of chunks([...new Set(emails.map(normalizeEmail).filter(Boolean))], 100)) {
    const recent = await selectAll((from, to) => sb.from('notification_log')
      .select('recipient_email, notification_type, status, sent_at, booking_id, next_attempt_at')
      .eq('channel', 'email').in('recipient_email', list).gte('sent_at', since)
      .order('sent_at', { ascending: true }).range(from, to));
    if (recent.error) throw new Error(`email history could not be read: ${recent.error.message || recent.error}`);
    for (const row of recent.data || []) {
      const counted = COUNTED_STATUSES.includes(row.status) || (row.status === 'failed' && row.next_attempt_at);
      if (!counted) continue;
      const email = normalizeEmail(row.recipient_email);
      if (isMarketingNotificationType(row.notification_type)) {
        if (!updates.has(email)) updates.set(email, []);
        updates.get(email).push(row.sent_at);
      }
      if (row.booking_id) {
        if (!byBooking.has(row.booking_id)) byBooking.set(row.booking_id, []);
        byBooking.get(row.booking_id).push(row.sent_at);
      }
    }
    const clicked = await selectAll((from, to) => sb.from('notification_log')
      .select('recipient_email, clicked_at')
      .eq('channel', 'email').in('recipient_email', list).not('clicked_at', 'is', null).gte('clicked_at', clickSince)
      .order('clicked_at', { ascending: true }).range(from, to));
    if (clicked.error) {
      // Before migration 147 there is no clicked_at column: no clicks are known.
      if (isEngagementSchemaMissing(clicked.error)) continue;
      throw new Error(`email clicks could not be read: ${clicked.error.message || clicked.error}`);
    }
    for (const row of clicked.data || []) {
      const email = normalizeEmail(row.recipient_email);
      clicks.set(email, latest(clicks.get(email), row.clicked_at));
    }
  }
  return { updates, byBooking, clicks };
}

/** engagement_sends for these addresses: Map(email -> rows). Throws on a failed read. */
export async function loadEngagementSends(sb, emails = []) {
  const sends = new Map();
  for (const list of chunks([...new Set(emails.map(normalizeEmail).filter(Boolean))], 200)) {
    const { data, error } = await selectAll((from, to) => sb.from('engagement_sends')
      .select('program_key, period_key, email, status, sent_at, skip_reason, delivery_key').in('email', list)
      .order('sent_at', { ascending: true }).range(from, to));
    if (error) throw Object.assign(new Error(`engagement sends could not be read: ${error.message || error}`), { schemaMissing: isEngagementSchemaMissing(error) });
    for (const row of data || []) {
      const email = normalizeEmail(row.email);
      if (!sends.has(email)) sends.set(email, []);
      sends.get(email).push(row);
    }
  }
  return sends;
}

/** The program rows (mode, paused). Missing schema: every program off. Throws on any other failure. */
export async function loadProgramStates(sb) {
  const { data, error } = await sb.from('engagement_programs').select('key, mode, settings, updated_by, updated_at');
  if (error) {
    if (isEngagementSchemaMissing(error)) return { available: false, states: defaultProgramStates() };
    throw new Error(`engagement programs could not be read: ${error.message || error}`);
  }
  const states = defaultProgramStates();
  for (const row of data || []) {
    if (!states.has(row.key)) continue;
    states.set(row.key, {
      key: row.key,
      mode: PROGRAM_MODES.includes(row.mode) ? row.mode : 'off',
      paused: row.settings?.paused === true,
      settings: row.settings || {},
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null,
    });
  }
  return { available: true, states };
}

function defaultProgramStates() {
  return new Map(ENGAGEMENT_PROGRAMS.map(p => [p.key, { key: p.key, mode: 'off', paused: false, settings: {}, updatedBy: null, updatedAt: null }]));
}

/** One program's mode right now (re-read before each send). */
export async function readProgramState(sb, key) {
  const { data, error } = await sb.from('engagement_programs').select('key, mode, settings').eq('key', key).maybeSingle();
  if (error || !data) return { ok: false, mode: 'off', paused: false };
  return { ok: true, mode: PROGRAM_MODES.includes(data.mode) ? data.mode : 'off', paused: data.settings?.paused === true };
}

/** The owner's date moves and skips (engagement_calendar_overrides). Missing schema: none. Throws otherwise. */
export async function loadCalendarOverrides(sb) {
  const { data, error } = await sb.from('engagement_calendar_overrides').select('event_key, year, event_date, skip, note, updated_by, updated_at');
  if (error) {
    if (isEngagementSchemaMissing(error)) return [];
    throw new Error(`calendar overrides could not be read: ${error.message || error}`);
  }
  return data || [];
}

/**
 * Everything the exclusions need, for a set of customers:
 *   { identity, demoEmails, blocks, suppressed:Set, prefs, cases, history, sends }
 * Any failed read throws: nothing is sent on a guess.
 */
export async function loadExclusions(sb, customers, { now = new Date(), deps = {} } = {}) {
  const emails = [...customers.keys()];
  const bookingIds = [...customers.values()].flatMap(c => c.bookings.map(b => b.id));
  const identity = await (deps.loadOwnerIdentity || loadOwnerIdentity)(sb);
  const demoEmails = await (deps.loadDemoEmails || loadDemoEmails)(sb);
  const blockState = await (deps.loadContactBlocks || loadContactBlocks)(sb);
  const suppressed = await (deps.loadSuppressions || loadPostjobSuppressions)(sb);
  const prefs = await loadPreferences(sb, emails);
  if (!prefs.ok) throw new Error(prefs.error);
  const cases = await (deps.loadCases || loadCases)(sb, bookingIds, emails);
  const history = await (deps.loadEmailHistory || loadEmailHistory)(sb, emails, { now });
  let sends;
  try {
    sends = await loadEngagementSends(sb, emails);
  } catch (error) {
    // Before migration 147 nothing has been sent by this program; a preview still works.
    if (!error?.schemaMissing) throw error;
    sends = new Map();
  }
  return { identity, demoEmails, blocks: blockState.blocks || [], suppressed, prefs, cases, history, sends };
}

/** A customer as decideEngagementSend reads them. */
export function personFor(customer, ex) {
  const email = normalizeEmail(customer.email);
  const bookingIds = customer.bookings.map(b => b.id);
  const openCase = (ex.cases?.openEmails?.has(email))
    || bookingIds.some(id => (ex.cases?.bookingCases?.get(id) || []).some(isOpenCase));
  return {
    email,
    name: customer.name || '',
    firstName: customer.firstName || greetingFirstName(customer.name, 'there'),
    isOwner: isOwnerCustomer(customer, ex.identity),
    isDemo: ex.demoEmails?.has(normalizeContactEmail(email)) || false,
    isTest: isTestEaserAccount({ email, full_name: customer.name }),
    blocked: Boolean(matchContactBlock(ex.blocks || [], email, { ownerAddress: ownerEmail() })),
    suppressed: ex.suppressed?.has(email) || false,
    optedOut: ex.prefs?.optedOut?.get(email) || new Set(),
    openCase,
    jobHold: jobHoldOf(customer.bookings),
    openBooking: customer.openBooking === true,
    lastCompletedAt: customer.lastCompletedAt || null,
    lastServiceAt: lastServiceAt(customer.bookings),
    lastBookingAt: customer.lastBookingAt || null,
    lastClickAt: ex.history?.clicks?.get(email) || null,
  };
}

/**
 * A person's engagement history for one program and period:
 *   alreadySent      a row sent or still queued (never sent twice);
 *   previousFailure  a row that failed for good: { detail } (never sent again,
 *                    and the owner reads why);
 *   retryOf          the delivery key of a row cancelled before it was sent,
 *                    so the email is planned again under a new key (retryPeriod);
 *   updatesSentAt, bookingEmailsAt  for the caps.
 */
export function historyFor(person, ex, programKey, periodKeys = [], { bookingId = null, extraUpdates = [] } = {}) {
  const keys = new Set(periodKeys);
  const rows = (ex.sends?.get(person.email) || []).filter(r => r.program_key === programKey && keys.has(r.period_key));
  const alreadySent = rows.some(r => ENGAGEMENT_SENT_STATUSES.includes(r.status));
  const failed = alreadySent ? null : rows.find(r => r.status === 'failed') || null;
  const cancelled = alreadySent || failed ? null : rows.find(r => r.status === 'skipped') || null;
  return {
    alreadySent,
    previousFailure: failed ? { detail: failed.skip_reason || null } : null,
    retryOf: cancelled ? (cancelled.delivery_key || `${cancelled.period_key}:${cancelled.sent_at || ''}`) : null,
    updatesSentAt: [...(ex.history?.updates?.get(person.email) || []), ...extraUpdates],
    bookingEmailsAt: bookingId ? (ex.history?.byBooking?.get(bookingId) || []) : [],
  };
}

/**
 * The notification period an email is sent under: the period itself, or, when
 * an earlier attempt was cancelled before sending, a new one derived from that
 * attempt (its delivery key is spent). Deterministic, so a re-run the same day
 * finds the retry already reserved.
 */
export function retryPeriod(periodKey, retryOf = null) {
  if (!retryOf) return periodKey;
  let h = 0;
  for (const ch of String(retryOf)) h = (Math.imul(h, 31) + ch.codePointAt(0)) >>> 0;
  return `${periodKey}~${h.toString(36)}`;
}

/**
 * The postjob gate's reason for a care check-in, in engagement words, or null.
 * The postjob gate (api/_postjob-notifications.js) owns the checks.
 */
export function careGateReason(booking, ex) {
  const openCases = new Set((ex.cases?.bookingCases?.get(booking.id) || []).some(isOpenCase) ? [booking.id] : []);
  // The care check-in is transactional: a marketing opt-out does not stop it.
  const reason = postjobBlockReason(booking, { openCases, suppressed: new Set() });
  if (!reason) {
    const reported = (ex.cases?.bookingCases?.get(booking.id) || []).some(caseHoldsReviewAsk);
    return reported ? { reason: 'issue_reported' } : null;
  }
  if (reason === 'open_case') return { reason: 'open_case' };
  if (reason === 'no_email') return { reason: 'no_email' };
  return { reason: 'job_on_hold', detail: JOB_HOLD_LABELS[reason] || reason };
}

/* ---------- the retry worker's re-check ---------- */

/**
 * Before the notification retry worker sends a queued engagement email late:
 * the program is still live and not paused, the master switch is on, the
 * person has not opted out, and the reason for the email still holds. A read
 * that fails is retryable; anything else that changed stops the email.
 */
export async function engagementRetryEligibility(sb, row, payload, booking, now = new Date()) {
  const meta = payload?.meta || {};
  const type = String(row?.notification_type || meta.notificationType || '');
  const program = programForType(type);
  if (!program) return { ok: false, reason: 'engagement_program_unknown' };
  try {
    if (!engagementEnabled()) return { ok: false, reason: 'engagement_switched_off' };
    const state = await readProgramState(sb, program.key);
    if (!state.ok) return { ok: false, reason: 'engagement_program_unreadable', retryable: true };
    if (state.mode !== 'live' || state.paused) return { ok: false, reason: 'engagement_program_not_live' };
    const email = normalizeEmail(row?.recipient_email || payload?.original?.to);
    if (!email) return { ok: false, reason: 'engagement_recipient_missing' };
    const snapshot = meta.engagement?.snapshot || {};
    if (program.category === 'transactional') {
      // The care check-in: booking mail, so a marketing opt-out does not stop it.
      const current = booking && booking.id === (row?.booking_id || meta.bookingId) ? booking : null;
      if (!current || !isChargedCompleted(current) || normalizeEmail(current.customer_email) !== email) {
        return { ok: false, reason: 'care_check_in_no_longer_eligible' };
      }
      const cases = await loadReviewCases(sb, [current.id]);
      const ex = { cases: { bookingCases: new Map([[current.id, cases]]) } };
      if (careGateReason(current, ex)) return { ok: false, reason: 'care_check_in_no_longer_eligible' };
      const days = daysSinceCompleted(current, now);
      if (days === null || days > CARE_RULES.REPORT_WITHIN_DAYS - 1) return { ok: false, reason: 'care_check_in_window_ended' };
      return { ok: true };
    }
    const suppressed = await loadPostjobSuppressions(sb);
    if (suppressed.has(email)) return { ok: false, reason: 'marketing_opted_out' };
    if (program.preference) {
      const prefs = await loadPreferences(sb, [email]);
      if (!prefs.ok) return { ok: false, reason: 'preferences_unreadable', retryable: true };
      if (prefs.optedOut.get(email)?.has(program.preference)) return { ok: false, reason: 'engagement_category_opted_out' };
    }
    // Anyone with an open case now is not sent a note.
    const { data: open, error: caseError } = await sb.from('operations_cases').select('customer_email, status').eq('customer_email', email);
    if (caseError) return { ok: false, reason: 'open_case_lookup_failed', retryable: true };
    if ((open || []).some(isOpenCase)) return { ok: false, reason: 'engagement_open_case' };
    // Every other program: no hold on a job, no booking ahead, no job in the last 7 days.
    const { data: bookings, error: bookingError } = await sb.from('bookings')
      .select(`id, ref, status, payment_status, date, created_at, completed_at, is_test_booking, return_visit_required, ${POSTJOB_GATE_FIELDS}`)
      .ilike('customer_email', email);
    if (bookingError) return { ok: false, reason: 'bookings_unreadable', retryable: true };
    const list = bookings || [];
    if (jobHoldOf(list)) return { ok: false, reason: 'engagement_job_on_hold' };
    if (list.some(b => isOpenBooking(b, now))) return { ok: false, reason: 'engagement_open_booking' };
    const lastService = lastServiceAt(list);
    if (lastService && daysBetween(centralDay(lastService), centralDay(now)) < CUSTOMER_CAPS.POST_JOB_QUIET_DAYS) {
      return { ok: false, reason: 'engagement_recent_job' };
    }
    if (program.key === 'customer_assemblecash_expiring') {
      const expiry = await loadAssembleCashExpiry(sb, email);
      const due = new Map(expiringCredit(expiry).map(lot => [lot.lotId, lot.expiringCents]));
      const lots = Array.isArray(snapshot.lots) ? snapshot.lots : [];
      if (!lots.length) return { ok: false, reason: 'assemblecash_snapshot_missing' };
      // The email names amounts: any change means it would say something untrue.
      if (lots.some(lot => due.get(lot.lotId) !== lot.expiringCents)) return { ok: false, reason: 'assemblecash_amount_changed' };
      if (Number.isFinite(snapshot.balanceCents) && expiry.balanceCents !== snapshot.balanceCents) return { ok: false, reason: 'assemblecash_amount_changed' };
      return { ok: true };
    }
    if (program.key === 'customer_win_back') {
      if (snapshot.lastCompletedAt) {
        const since = Date.parse(snapshot.lastCompletedAt);
        if (list.some(b => b.is_test_booking !== true && Date.parse(b.created_at) > since)) {
          return { ok: false, reason: 'engagement_booked_since' };
        }
      }
      // A note that names AssembleCash names it as it is now, or does not go.
      if (snapshot.credit) {
        const current = winBackCredit(await loadAssembleCashExpiry(sb, email));
        if (current.balanceCents !== snapshot.credit.balanceCents || current.firstExpiringCents !== snapshot.credit.firstExpiringCents
          || current.firstExpiresAt !== snapshot.credit.firstExpiresAt) {
          return { ok: false, reason: 'assemblecash_amount_changed' };
        }
      }
    }
    return { ok: true };
  } catch (error) {
    console.error('[engagement] retry eligibility unavailable:', error?.message || error);
    return { ok: false, reason: 'engagement_eligibility_unavailable', retryable: true };
  }
}


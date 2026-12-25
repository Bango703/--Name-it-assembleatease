import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { remainingDailyBudget } from '../_send-governor.js';
import { normalizeEmail } from '../_broadcast.js';
import { PREFERENCE_CATEGORIES, CUSTOMER_PREFERENCE_CATEGORIES } from '../_email-preferences.js';
import {
  ENGAGEMENT_PROGRAMS, ENGAGEMENT_MASTER_ENV, MIGRATION_147_MESSAGE, MIGRATION_147_REQUIRED, PROGRAM_MODES,
  CATEGORY_LABELS, CUSTOMER_CAPS, SKIP_REASONS, findProgram, engagementEnabled, engagementSchemaState,
  loadProgramStates, loadCalendarOverrides, selectAll, ENGAGEMENT_CRON_HOUR_UTC,
} from '../_engagement.js';
import {
  BLOCK_SPECS, BLOCK_FIELDS, ENGAGEMENT_PHOTOS, SEASONAL_NOTES, findBlockSpec, checkEngagementCopy,
  loadContentBlocks, resolveBlock, blockVersions, photosInUse,
} from '../_engagement-content.js';
import {
  centralDay, addCalendarDays, daysBetween, seasonalEvents, customerNoteDate, upcomingCustomerNotes,
  upcomingEvents, noteEventKey, CUSTOMER_NOTE_KEYS, formatShortDate, CENTRAL,
} from '../_engagement-calendar.js';
import {
  previewEngagement, sendEngagementTest, trialBuildBlock, sampleBlockEmail, previewCustomers, disablePreviewLinks,
  SAMPLE_PREVIEW_NAME, SENT_LOG_STATUSES,
} from '../_engagement-run.js';

/**
 * The owner's engagement panel API. Owner session only; never cached.
 *
 * GET  /api/owner/engagement                      programs, last runs, calendar, budget, opt-outs
 * GET  /api/owner/engagement?view=run&program=&runDay=&mode=   one run's rows
 * GET  /api/owner/engagement?view=history&program=&days=90     runs, sends and results
 * GET  /api/owner/engagement?view=blocks&program=              the editable text, its versions
 * GET  /api/owner/engagement?view=customers&program=           who the owner can pick for a preview
 * POST /api/owner/engagement { action, ... }
 *   set_mode { program, mode: off|shadow|live }
 *   pause { program, paused }
 *   preview { program, email?, noteKey?, stage? }   the email one real customer would get, or why not
 *   test { program, email?, noteKey?, stage? }      a "[TEST]" copy to the owner's address only
 *   calendar_override { eventKey, year, date?, skip?, note? }
 *   calendar_clear { eventKey, year }
 *   preview_block { program, blockKey, year?, fields }   unsaved text checked and built for a sample
 *   save_block { program, blockKey, year?, fields, baseVersion? }
 *   revert_block { program, blockKey, year?, version? }
 *
 * Every count returned is the length of the list returned beside it. Unknown
 * is null, never zero. Without migration 147 every write answers 409 with the
 * instruction to run it; preview and test still work with the default text.
 * The rules live in api/_engagement.js; sends in api/_engagement-run.js.
 */

// Programs in the design that are not built yet (shown so nothing looks missing by accident).
export const NOT_BUILT_PROGRAMS = Object.freeze([
  { key: 'customer_referral', code: 'C4', name: 'Referral', audience: 'customer', reason: 'Waits for the referral reward to be set.' },
  { key: 'easer_weekly', code: 'E1', name: 'Weekly note', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_welcome_pay', code: 'E2', name: 'Payments explainer', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_welcome_standards', code: 'E3', name: "In customers' homes", audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_milestone', code: 'E4', name: 'Milestones', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_bank_holiday', code: 'E5', name: 'Bank-holiday payout note', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_holiday_note', code: 'E6', name: 'Christmas and New Year note', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_tax_confirm', code: 'E7', name: 'Tax: confirm your details', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_tax_ready', code: 'E8', name: 'Tax: your 1099-NEC is ready', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_year_review', code: 'E9', name: 'Year in review', audience: 'easer', reason: 'Not built yet.' },
  { key: 'easer_reactivation', code: 'E10', name: 'Re-activation', audience: 'easer', reason: 'Not built yet.' },
]);

// The cron's hour (vercel.json "0 15 * * *"; scripts/test-engagement-owner-api.mjs holds the two together).
const CRON_HOUR_UTC = ENGAGEMENT_CRON_HOUR_UTC;
const MAX_HISTORY_DAYS = 400;
const OVERRIDE_MAX_SHIFT_DAYS = 45;
const OPT_OUT_LIST_LIMIT = 500;
const ALL_MARKETING_LABEL = 'All marketing email';

const list = rows => ({ count: (rows || []).length, rows: rows || [] });

/** What each mode does, in the owner's words. Live asks before it is switched on. */
export const MODE_CHOICES = Object.freeze(PROGRAM_MODES.map(value => Object.freeze({
  value,
  label: value.charAt(0).toUpperCase() + value.slice(1),
  description: value === 'live' ? 'Real customers get it at the daily run.'
    : value === 'shadow' ? 'Each daily run lists who would get it. Nothing is sent.'
      : 'Nothing is planned or sent.',
  confirm: value === 'live',
})));
const setupBody = () => ({ error: MIGRATION_147_MESSAGE, code: MIGRATION_147_REQUIRED });

/** The next daily run (CRON_HOUR_UTC) after `now`. */
export function nextCronRun(now = new Date()) {
  const d = new Date(now);
  const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), CRON_HOUR_UTC, 0, 0);
  return new Date(at > d.getTime() ? at : at + 86400000).toISOString();
}

/** "10:00 AM" in Central time, for an instant. */
export function centralTime(at) {
  return new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, hour: 'numeric', minute: '2-digit' }).format(new Date(at));
}

/** The customer caps in one sentence for the owner, from the one place they live. */
export function capsSummary(caps = CUSTOMER_CAPS) {
  return `Seasonal and win-back notes together: at most one per ${caps.MIN_GAP_DAYS} days and ${caps.MAX_PER_MONTH} a calendar month per customer, `
    + `none while a booking is open, and none in the ${caps.POST_JOB_QUIET_DAYS} days after a job. `
    + `Seasonal notes stop after ${Math.round(caps.DORMANT_AFTER_DAYS / 30.4)} months with no click and no booking. `
    + `A run uses at most ${Math.round(caps.BUDGET_SHARE * 100)}% of what is left of the daily email limit, and never more than ${caps.MAX_PER_RUN} emails.`;
}

/** One engagement_runs row as the panel reads it: every figure is its list. */
export function runView(row) {
  if (!row) return null;
  const d = row.detail || {};
  return {
    runDay: row.period_key, mode: row.mode, startedAt: row.started_at || null, finishedAt: row.finished_at || null,
    error: row.error || null, info: d.info || null,
    eligible: list(d.eligible), sent: list(d.sent), queued: list(d.queued), failed: list(d.failed), wouldSend: list(d.wouldSend),
    skipped: Object.entries(d.skipped || {})
      .map(([reason, rows]) => ({ reason, label: SKIP_REASONS[reason] || reason, count: (rows || []).length, rows: rows || [] }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

// The dates a calendar entry can be moved to, and whether its year can be changed at all.
function moveRule(entry, today) {
  const thisYear = Number(today.slice(0, 4));
  const canMove = Number(entry.year) >= thisYear && Number(entry.year) <= thisYear + 1;
  return {
    canMove,
    moveRefusal: canMove ? null : `This belongs to ${entry.year}. Only ${thisYear} and ${thisYear + 1} dates can be changed.`,
    moveWindow: canMove ? { from: addCalendarDays(entry.computedDate, -OVERRIDE_MAX_SHIFT_DAYS), to: addCalendarDays(entry.computedDate, OVERRIDE_MAX_SHIFT_DAYS) } : null,
  };
}

function calendarView(today, overrides) {
  return {
    from: today,
    to: addCalendarDays(today, 90),
    notes: upcomingCustomerNotes(today, 90, overrides).map(n => ({
      ...n, eventKey: noteEventKey(n.noteKey), label: SEASONAL_NOTES[n.noteKey]?.label || n.noteKey, canSkip: true, ...moveRule(n, today),
    })),
    events: upcomingEvents(today, 90, overrides).map(e => ({ ...e, eventKey: e.key, canSkip: false, ...moveRule(e, today) })),
  };
}

function nextSendFor(program, state, { now, enabled, overrides }) {
  const active = enabled && state.mode === 'live' && !state.paused;
  // Why nothing goes, when nothing goes: the first of these that applies.
  const reason = active ? null
    : state.mode === 'off' ? 'Off: nothing is planned or sent.'
      : state.paused ? 'Paused: nothing is planned or sent until it is resumed.'
        : !enabled ? `Nothing runs while ${ENGAGEMENT_MASTER_ENV} is not true in Vercel.`
          : 'Shadow: the daily run lists who would get it and sends nothing.';
  const base = { active, reason };
  if (program.key === 'customer_seasonal') {
    const note = upcomingCustomerNotes(centralDay(now), 366, overrides).find(n => !n.skipped);
    if (!note) return { ...base, at: null, date: null, label: 'No seasonal note in the next year.' };
    const at = `${note.date}T${String(CRON_HOUR_UTC).padStart(2, '0')}:00:00.000Z`;
    return {
      ...base, at, date: note.date, noteKey: note.noteKey,
      label: `${SEASONAL_NOTES[note.noteKey]?.label || note.noteKey} on ${formatShortDate(note.date)}, ${centralTime(at)} Central`,
    };
  }
  const at = nextCronRun(now);
  return { ...base, at, date: null, label: `Checked at every daily run. The next one is at ${centralTime(at)} Central.` };
}

async function latestRun(sb, key) {
  const { data, error } = await sb.from('engagement_runs').select('*').eq('program_key', key)
    .order('started_at', { ascending: false }).limit(1);
  if (error) throw new Error(`runs could not be read: ${error.message || error}`);
  return data?.[0] || null;
}

/**
 * Everyone who turned customer email off, newest first: category opt-outs
 * (email_preferences) and "stop all marketing email" (email_suppressions,
 * including spam complaints), labelled All marketing email.
 */
async function loadOptOuts(sb) {
  const { data, error } = await sb.from('email_preferences').select('email, category, opted_out_at, source')
    .in('category', [...CUSTOMER_PREFERENCE_CATEGORIES]).not('opted_out_at', 'is', null)
    .order('opted_out_at', { ascending: false }).limit(OPT_OUT_LIST_LIMIT);
  if (error) throw new Error(`opt-outs could not be read: ${error.message || error}`);
  const all = await loadAllMarketingOptOuts(sb);
  const rows = [
    ...(data || []).map(r => ({
      email: r.email, category: r.category, label: PREFERENCE_CATEGORIES[r.category]?.label || r.category,
      source: r.source || null, at: r.opted_out_at,
    })),
    ...all,
  ].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, OPT_OUT_LIST_LIMIT);
  return { ...list(rows), truncated: rows.length >= OPT_OUT_LIST_LIMIT || (data || []).length >= OPT_OUT_LIST_LIMIT };
}

/** email_suppressions as opt-out rows (since: only those on or after). Throws on a failed read. */
async function loadAllMarketingOptOuts(sb, { since = null } = {}) {
  let query = sb.from('email_suppressions').select('email, reason, source, created_at');
  if (since) query = query.gte('created_at', since);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(OPT_OUT_LIST_LIMIT);
  if (error) throw new Error(`marketing opt-outs could not be read: ${error.message || error}`);
  return (data || []).map(r => ({
    email: normalizeEmail(r.email), category: 'all_marketing',
    label: r.reason === 'complaint' ? `${ALL_MARKETING_LABEL} (spam report)` : ALL_MARKETING_LABEL,
    source: r.reason === 'complaint' ? 'complaint' : (r.source || null), at: r.created_at || null,
  }));
}

/* ---------- reads ---------- */

async function overview(sb, { now, env, deps }) {
  const schema = await (deps.schemaState || engagementSchemaState)(sb);
  const ready = schema.ready;
  const problems = [];
  let states = null;
  try {
    ({ states } = await loadProgramStates(sb));
  } catch (error) {
    problems.push('Program settings could not be read.');
    console.error('[owner-engagement] programs:', error?.message || error);
  }
  let overrides = [];
  try {
    overrides = await loadCalendarOverrides(sb);
  } catch (error) {
    problems.push('Calendar changes could not be read; dates shown are the computed ones.');
    console.error('[owner-engagement] calendar:', error?.message || error);
  }
  const enabled = engagementEnabled(env);
  const today = centralDay(now);
  const programs = [];
  for (const program of ENGAGEMENT_PROGRAMS) {
    const state = states?.get(program.key) || null;
    let lastRun = null;
    let lastRunError = null;
    if (ready === true) {
      try {
        lastRun = runView(await latestRun(sb, program.key));
      } catch (error) {
        lastRunError = 'The last run could not be read.';
        console.error('[owner-engagement] last run:', error?.message || error);
      }
    }
    programs.push({
      key: program.key, code: program.code, name: program.name, audience: program.audience,
      category: program.category, categoryLabel: CATEGORY_LABELS[program.category] || program.category,
      preference: program.preference, preferenceLabel: program.preference ? PREFERENCE_CATEGORIES[program.preference]?.label || null : null,
      schedule: program.schedule, built: true, editable: (BLOCK_SPECS[program.key] || []).length > 0,
      mode: state ? state.mode : null, paused: state ? state.paused : null,
      updatedAt: state?.updatedAt || null, updatedBy: state?.updatedBy || null,
      nextSend: state ? nextSendFor(program, state, { now, enabled, overrides }) : null,
      lastRun, lastRunError,
    });
  }
  let budget = null;
  try {
    const b = await (deps.budget || remainingDailyBudget)(sb);
    // Nothing is sent while the master switch is off, so nothing is allowed.
    budget = {
      ceiling: b.ceiling, used: b.used, remaining: b.remaining, switchedOff: !enabled,
      engagementAllowance: enabled ? Math.max(0, Math.min(CUSTOMER_CAPS.MAX_PER_RUN, Math.floor(CUSTOMER_CAPS.BUDGET_SHARE * Number(b.remaining || 0)))) : 0,
    };
  } catch (error) {
    problems.push('The daily email count could not be read.');
  }
  let optOuts = null;
  if (ready === true) {
    try {
      optOuts = await loadOptOuts(sb);
    } catch (error) {
      problems.push('Opt-outs could not be read.');
      console.error('[owner-engagement] opt-outs:', error?.message || error);
    }
  }
  return {
    ok: true,
    ready,
    setupRequired: ready === false ? { code: MIGRATION_147_REQUIRED, message: MIGRATION_147_MESSAGE } : null,
    schemaError: ready === null ? (schema.error || 'Whether migration 147 is applied could not be checked.') : null,
    masterSwitch: {
      enabled, env: ENGAGEMENT_MASTER_ENV,
      message: enabled ? 'Engagement emails are switched on. Live programs send at the daily run.'
        : `Nothing is sent while ${ENGAGEMENT_MASTER_ENV} is not true in Vercel, whatever a program's mode.`,
    },
    today,
    caps: CUSTOMER_CAPS,
    capsSummary: capsSummary(CUSTOMER_CAPS),
    modes: MODE_CHOICES,
    programs,
    notBuilt: NOT_BUILT_PROGRAMS,
    calendar: calendarView(today, overrides),
    budget,
    optOuts,
    problems,
  };
}

async function oneRun(sb, program, query) {
  const runDay = String(query.runDay || '');
  const mode = String(query.mode || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(runDay) || !['shadow', 'live'].includes(mode)) {
    return { status: 400, body: { error: 'Choose a run from the history.' } };
  }
  const { data, error } = await sb.from('engagement_runs').select('*')
    .eq('program_key', program.key).eq('period_key', runDay).eq('mode', mode).maybeSingle();
  if (error) return { status: 503, body: { error: 'That run could not be read.' } };
  if (!data) return { status: 404, body: { error: 'There is no run for that day.' } };
  return { status: 200, body: { ok: true, program: program.key, run: runView(data) } };
}

async function history(sb, program, query, { now }) {
  const days = Math.max(1, Math.min(MAX_HISTORY_DAYS, Math.floor(Number(query.days) || 90)));
  const since = new Date(new Date(now).getTime() - days * 86400000).toISOString();
  const runsRead = await selectAll((from, to) => sb.from('engagement_runs')
    .select('program_key, period_key, mode, started_at, finished_at, eligible, sent, skipped, error')
    .eq('program_key', program.key).gte('started_at', since).order('started_at', { ascending: false }).range(from, to));
  if (runsRead.error) return { status: 503, body: { error: 'The run history could not be read.' } };
  const sendsRead = await selectAll((from, to) => sb.from('engagement_sends')
    .select('period_key, email, status, skip_reason, category, block_key, delivery_key, sent_at')
    .eq('program_key', program.key).gte('sent_at', since).order('sent_at', { ascending: false }).range(from, to));
  if (sendsRead.error) return { status: 503, body: { error: 'The send history could not be read.' } };
  const logsRead = await selectAll((from, to) => sb.from('notification_log')
    .select('recipient_email, status, sent_at, provider_accepted_at, clicked_at')
    .eq('channel', 'email').eq('notification_type', program.notificationType).gte('sent_at', since)
    .order('sent_at', { ascending: false }).range(from, to));
  if (logsRead.error) return { status: 503, body: { error: 'Delivery results could not be read.' } };
  const logs = logsRead.data || [];
  const logRow = r => ({ email: normalizeEmail(r.recipient_email), status: r.status, sentAt: r.provider_accepted_at || r.sent_at, clickedAt: r.clicked_at || null });
  const sent = logs.filter(r => SENT_LOG_STATUSES.has(r.status)).map(logRow);

  let unsubscribed = null;
  if (program.preference) {
    const { data, error } = await sb.from('email_preferences').select('email, category, opted_out_at, source')
      .eq('category', program.preference).not('opted_out_at', 'is', null).gte('opted_out_at', since);
    if (error) return { status: 503, body: { error: 'Opt-outs could not be read.' } };
    let all;
    try { all = await loadAllMarketingOptOuts(sb, { since }); } catch { return { status: 503, body: { error: 'Opt-outs could not be read.' } }; }
    unsubscribed = list([
      ...(data || []).map(r => ({ email: r.email, category: r.category, source: r.source || null, at: r.opted_out_at })),
      ...all.map(r => ({ email: r.email, category: r.category, label: r.label, source: r.source, at: r.at })),
    ]);
  }

  // Bookings by the same address within 14 days after an email (a match, not proof the email caused it).
  const bookingsRead = await selectAll((from, to) => sb.from('bookings')
    .select('ref, customer_email, created_at, status, is_test_booking').gte('created_at', since)
    .order('created_at', { ascending: true }).range(from, to));
  if (bookingsRead.error) return { status: 503, body: { error: 'Bookings could not be read.' } };
  const sentByEmail = new Map();
  for (const row of sent) {
    if (!sentByEmail.has(row.email)) sentByEmail.set(row.email, []);
    sentByEmail.get(row.email).push(Date.parse(row.sentAt));
  }
  const matched = [];
  for (const b of bookingsRead.data || []) {
    if (b.is_test_booking === true) continue;
    const email = normalizeEmail(b.customer_email);
    const at = Date.parse(b.created_at);
    const emailAt = (sentByEmail.get(email) || []).filter(t => t < at && at - t <= 14 * 86400000).sort((x, y) => y - x)[0];
    if (emailAt) matched.push({ email, bookingRef: b.ref, bookedAt: b.created_at, status: b.status, emailSentAt: new Date(emailAt).toISOString() });
  }

  return {
    status: 200,
    body: {
      ok: true, program: program.key, days, since,
      runs: list((runsRead.data || []).map(r => ({
        runDay: r.period_key, mode: r.mode, startedAt: r.started_at, finishedAt: r.finished_at, error: r.error || null,
        eligibleCount: r.eligible, sentCount: r.sent, skippedCounts: r.skipped || {},
        open: { view: 'run', program: program.key, runDay: r.period_key, mode: r.mode },
      }))),
      sends: list((sendsRead.data || []).map(r => ({
        email: r.email, periodKey: r.period_key, status: r.status, skipReason: r.skip_reason || null,
        category: r.category, blockKey: r.block_key || null, sentAt: r.sent_at,
      }))),
      stats: {
        sent: list(sent),
        delivered: list(logs.filter(r => r.status === 'delivered').map(logRow)),
        bounced: list(logs.filter(r => r.status === 'bounced').map(logRow)),
        complained: list(logs.filter(r => r.status === 'complained').map(logRow)),
        clicked: list(logs.filter(r => r.clicked_at).map(logRow)),
        unsubscribed,
        bookingsWithin14Days: list(matched),
      },
      basis: {
        bookingsWithin14Days: 'email_match_14_days',
        label: 'Bookings by the same email address within 14 days after this email. A match, not proof the email caused the booking.',
        clicked: 'Counted from the email provider\'s click events. While click tracking is off in Resend, this stays at 0.',
        unsubscribed: program.preference ? `Turned off "${PREFERENCE_CATEGORIES[program.preference]?.label}" in the period.` : 'This email cannot be turned off.',
      },
    },
  };
}

async function blocksView(sb, program, { now }) {
  const specs = BLOCK_SPECS[program.key] || [];
  const loaded = await loadContentBlocks(sb, [program.key, 'customer_seasonal']);
  const rows = loaded.rows || [];
  const year = Number(centralDay(now).slice(0, 4));
  return {
    status: 200,
    body: {
      ok: true, program: program.key, year, available: loaded.available !== false,
      setupRequired: loaded.available === false ? { code: MIGRATION_147_REQUIRED, message: MIGRATION_147_MESSAGE } : null,
      note: program.key === 'customer_win_back' ? "The project rows, small print and button come from that month's seasonal note." : null,
      blocks: specs.map(spec => ({
        key: spec.key, label: spec.label,
        fields: spec.fields.map(name => ({ name, label: BLOCK_FIELDS[name].label, max: BLOCK_FIELDS[name].max, required: spec.required.includes(name) })),
        tokens: spec.tokens, yearly: spec.yearly, bulletsOnly: spec.bulletsOnly === true, defaults: spec.defaults,
        current: resolveBlock(rows, program.key, spec.key, spec.yearly ? year : null),
        next: spec.yearly ? resolveBlock(rows, program.key, spec.key, year + 1) : null,
        versions: blockVersions(rows, program.key, spec.key),
        scopes: blockScopes(rows, program, spec, year),
      })),
      photos: program.key === 'customer_seasonal'
        ? Object.entries(ENGAGEMENT_PHOTOS).map(([path, alt]) => ({ path, alt, usedBy: [...photosInUse(rows, year).entries()].filter(([p]) => p === path).map(([, label]) => label) }))
        : [],
    },
  };
}

/**
 * The ways one block can be saved: every year, or (for a seasonal note) this
 * year or next year only. Each scope carries the text it sends with, where
 * that text comes from, the version a save must name, and its own versions.
 */
function blockScopes(rows, program, spec, year) {
  const own = rows.filter(r => r.program_key === program.key && r.block_key === spec.key);
  return (spec.yearly ? [null, year, year + 1] : [null]).map(scopeYear => {
    const scoped = own.filter(sameScope(scopeYear));
    const newest = scoped.filter(r => r.status === 'active').sort((a, b) => Number(b.version) - Number(a.version))[0] || null;
    const block = resolveBlock(rows, program.key, spec.key, scopeYear);
    const source = block.source === 'default' ? 'Default text.'
      : scopeYear != null && block.year == null ? `The every-year text, version ${block.version}. Saving here makes a ${scopeYear} version.`
        : `Saved version ${block.version}.`;
    return {
      year: scopeYear,
      label: scopeYear == null ? (spec.yearly ? 'Every year' : 'This text') : `${scopeYear} only`,
      baseVersion: newest ? Number(newest.version) : 0,
      canUndo: Boolean(newest),
      block, source,
      versions: blockVersions(scoped, program.key, spec.key),
    };
  });
}

async function customersView(sb, program, { now, deps }) {
  let found;
  try {
    found = await (deps.previewCustomers || previewCustomers)(sb, { programKey: program.key, now, deps });
  } catch (error) {
    console.error('[owner-engagement] preview customers:', error?.message || error);
    return { status: 503, body: { error: 'The customer list could not be read. Try again.' } };
  }
  return {
    status: 200,
    body: { ok: true, program: program.key, customers: list(found.customers), truncated: found.truncated, choices: found.choices, note: found.note },
  };
}

/* ---------- writes ---------- */

async function requireReady(sb, deps) {
  const schema = await (deps.schemaState || engagementSchemaState)(sb);
  if (schema.ready === true) return null;
  if (schema.ready === false) return { status: 409, body: setupBody() };
  return { status: 503, body: { error: `${schema.error || 'Whether migration 147 is applied could not be checked.'} Nothing was saved.` } };
}

async function setMode(sb, program, body, { now, env }) {
  const mode = String(body.mode || '');
  if (!PROGRAM_MODES.includes(mode)) return { status: 400, body: { error: 'Choose Off, Shadow or Live.' } };
  const { data, error } = await sb.from('engagement_programs')
    .update({ mode, updated_by: 'owner', updated_at: new Date(now).toISOString() }).eq('key', program.key).select('key, mode, settings');
  if (error) return { status: 503, body: { error: 'The mode was not saved. Try again.' } };
  if (!data?.length) return { status: 409, body: { error: 'This program has no settings row. Run migration 147 again.' } };
  const off = !engagementEnabled(env);
  const message = mode === 'live'
    ? (off ? `Saved as Live. Nothing sends until ${ENGAGEMENT_MASTER_ENV} is true.` : 'Saved as Live. It sends at the next daily run.')
    : mode === 'shadow' ? 'Saved as Shadow. The next run lists who would get it and sends nothing.' : 'Saved as Off.';
  return { status: 200, body: { ok: true, program: program.key, mode, message } };
}

async function setPaused(sb, program, body, { now }) {
  if (typeof body.paused !== 'boolean') return { status: 400, body: { error: 'Choose pause or resume.' } };
  const { data: row, error: readError } = await sb.from('engagement_programs').select('settings').eq('key', program.key).maybeSingle();
  if (readError) return { status: 503, body: { error: 'The program could not be read. Nothing was changed.' } };
  if (!row) return { status: 409, body: { error: 'This program has no settings row. Run migration 147 again.' } };
  const at = new Date(now).toISOString();
  const settings = { ...(row.settings || {}), paused: body.paused, pausedAt: body.paused ? at : null };
  const { data, error } = await sb.from('engagement_programs')
    .update({ settings, updated_by: 'owner', updated_at: at }).eq('key', program.key).select('key');
  if (error || !data?.length) return { status: 503, body: { error: 'The change was not saved. Try again.' } };
  return {
    status: 200,
    body: { ok: true, program: program.key, paused: body.paused, message: body.paused ? 'Paused. A run in progress stops before its next email.' : 'Resumed.' },
  };
}

/** A real 'YYYY-MM-DD' day: February 30 is not one. */
function isCalendarDay(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return false;
  const at = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return at.getUTCFullYear() === Number(m[1]) && at.getUTCMonth() === Number(m[2]) - 1 && at.getUTCDate() === Number(m[3]);
}

function validateOverride(body, { now, overrides }) {
  const eventKey = String(body.eventKey || '');
  const year = Number(body.year);
  const thisYear = Number(centralDay(now).slice(0, 4));
  if (!Number.isInteger(year) || year < thisYear || year > thisYear + 1) return { error: 'Choose this year or next year.' };
  const noteKey = eventKey.startsWith('note:') ? eventKey.slice(5) : null;
  const isNote = Boolean(noteKey) && CUSTOMER_NOTE_KEYS.includes(noteKey);
  const event = isNote ? null : seasonalEvents(year).find(e => e.key === eventKey && e.overridable);
  if (!isNote && !event) return { error: 'Choose a date from the calendar.' };
  return { eventKey, year, isNote, noteKey, computed: isNote ? customerNoteDate(noteKey, year, overrides).computedDate : event.date };
}

async function calendarOverride(sb, body, { now }) {
  const overrides = await loadCalendarOverrides(sb);
  const v = validateOverride(body, { now, overrides });
  if (v.error) return { status: 400, body: { error: v.error } };
  const skip = body.skip === true;
  if (skip && !v.isNote) return { status: 400, body: { error: 'Only a customer note can be skipped. Move this date instead.' } };
  let date = null;
  if (!skip) {
    const raw = String(body.date || '');
    if (!isCalendarDay(raw)) return { status: 400, body: { error: 'Choose a new date, or skip the note.' } };
    if (Math.abs(daysBetween(v.computed, raw)) > OVERRIDE_MAX_SHIFT_DAYS) {
      return { status: 400, body: { error: `Choose a date within ${OVERRIDE_MAX_SHIFT_DAYS} days of ${v.computed}.` } };
    }
    date = raw;
  }
  const note = String(body.note || '').trim();
  if ([...note].length > 200) return { status: 400, body: { error: 'Keep the note to 200 characters or fewer.' } };
  const { error } = await sb.from('engagement_calendar_overrides').upsert({
    event_key: v.eventKey, year: v.year, event_date: date, skip, note: note || null,
    updated_by: 'owner', updated_at: new Date(now).toISOString(),
  }, { onConflict: 'event_key,year' });
  if (error) return { status: 503, body: { error: 'The date was not saved. Try again.' } };
  return {
    status: 200,
    body: { ok: true, message: skip ? `Skipped for ${v.year}.` : `Moved to ${date} for ${v.year}.`, ...(await calendarReadBack(sb, now)) },
  };
}

async function calendarClear(sb, body, { now }) {
  const overrides = await loadCalendarOverrides(sb);
  const v = validateOverride(body, { now, overrides });
  if (v.error) return { status: 400, body: { error: v.error } };
  const { error } = await sb.from('engagement_calendar_overrides').delete().eq('event_key', v.eventKey).eq('year', v.year);
  if (error) return { status: 503, body: { error: 'The change was not saved. Try again.' } };
  return {
    status: 200,
    body: { ok: true, message: `Back to the computed date, ${v.computed}.`, ...(await calendarReadBack(sb, now)) },
  };
}

// After a saved change: the fresh calendar, or a note that it could not be
// re-read (the change itself was saved).
async function calendarReadBack(sb, now) {
  try {
    return { calendar: calendarView(centralDay(now), await loadCalendarOverrides(sb)) };
  } catch (error) {
    console.error('[owner-engagement] calendar read-back:', error?.message || error);
    return { calendar: null, refreshNote: 'The calendar could not be refreshed; reload the panel to see it.' };
  }
}

function blockScope(spec, body, now) {
  const thisYear = Number(centralDay(now).slice(0, 4));
  if (body.year == null || body.year === '') return { year: null };
  const year = Number(body.year);
  if (!spec.yearly) return { error: 'This text is the same every year. Save it without a year.' };
  if (!Number.isInteger(year) || year < thisYear || year > thisYear + 1) return { error: 'Choose this year or next year.' };
  return { year };
}

const sameScope = year => r => (year == null ? r.year == null : Number(r.year) === Number(year));

/**
 * The text a save or a text preview works on: the typed fields over the text
 * the scope sends with now, normalised as stored, with the copy checks' verdict.
 * Answers { draft } or { refused: { status, body } }.
 */
async function draftBlock(sb, program, body, { now, verb }) {
  const spec = findBlockSpec(program.key, body.blockKey);
  if (!spec) return { refused: { status: 400, body: { error: 'Choose a text block from the list.' } } };
  const scope = blockScope(spec, body, now);
  if (scope.error) return { refused: { status: 400, body: { error: scope.error } } };
  const input = body.fields && typeof body.fields === 'object' ? body.fields : null;
  if (!input) return { refused: { status: 400, body: { error: `There is no text to ${verb}.` } } };
  const unknown = Object.keys(input).filter(name => !spec.fields.includes(name));
  if (unknown.length) return { refused: { status: 400, body: { error: `${spec.label} has no field called ${unknown[0]}.` } } };
  const { rows } = await loadContentBlocks(sb, [program.key, 'customer_seasonal']);
  const current = resolveBlock(rows, program.key, spec.key, scope.year);
  const fields = {};
  for (const name of spec.fields) {
    const value = Object.hasOwn(input, name) ? input[name] : current.fields[name];
    fields[name] = value == null ? '' : String(value).replace(/\r\n?/g, '\n').trim();
  }
  const year = Number(scope.year ?? centralDay(now).slice(0, 4));
  const usedPhotos = program.key === 'customer_seasonal' ? photosInUse(rows, year, spec.key.replace(/^note:/, '')) : new Map();
  const problems = checkEngagementCopy(fields, { tokens: spec.tokens, required: spec.required, bulletsOnly: spec.bulletsOnly, usedPhotos });
  return { draft: { spec, scope, rows, fields, year, usedPhotos, problems } };
}

/** Unsaved text, checked and built for an invented sample customer. Writes nothing. */
async function previewBlock(sb, program, body, { now }) {
  const { draft, refused } = await draftBlock(sb, program, body, { now, verb: 'preview' });
  if (refused) return refused;
  const { spec, fields, year, usedPhotos, problems } = draft;
  const empty = { subject: null, preheader: null, html: null };
  if (problems.length) return { status: 200, body: { ok: true, program: program.key, blockKey: spec.key, problems, error: problems[0].message, ...empty } };
  let built;
  try {
    built = sampleBlockEmail(program.key, { programKey: program.key, blockKey: spec.key, fields }, { year, overrides: await loadCalendarOverrides(sb), usedPhotos, now });
  } catch (error) {
    const message = error?.message || 'The email could not be built.';
    return { status: 200, body: { ok: true, program: program.key, blockKey: spec.key, problems: [{ field: null, rule: 'build', message }], error: message, ...empty } };
  }
  return {
    status: 200,
    body: {
      ok: true, program: program.key, blockKey: spec.key, problems: [], error: null,
      subject: built.subject, preheader: built.preheader, html: disablePreviewLinks(built.renderedHtml),
      note: `Not saved. Shown with an invented sample customer, ${SAMPLE_PREVIEW_NAME}; prices come from the catalog.`,
    },
  };
}

async function saveBlock(sb, program, body, { now }) {
  const { draft, refused } = await draftBlock(sb, program, body, { now, verb: 'save' });
  if (refused) return refused;
  const { spec, scope, rows, fields, year, usedPhotos, problems } = draft;
  const scoped = rows.filter(r => r.program_key === program.key && r.block_key === spec.key).filter(sameScope(scope.year));
  const activeScoped = scoped.filter(r => r.status === 'active').sort((a, b) => Number(b.version) - Number(a.version))[0] || null;
  if (body.baseVersion != null && Number(body.baseVersion) !== Number(activeScoped?.version || 0)) {
    return { status: 409, body: { error: 'This text was changed since you opened it. Reload it, then make your change again.' } };
  }
  if (problems.length) return { status: 422, body: { error: problems[0].message, problems } };
  const overrides = await loadCalendarOverrides(sb);
  const refusal = trialBuildBlock(program.key, { programKey: program.key, blockKey: spec.key, fields }, { year, overrides, usedPhotos, now });
  if (refusal) return { status: 422, body: { error: refusal, problems: [{ field: null, rule: 'build', message: refusal }] } };
  const version = Math.max(0, ...scoped.map(r => Number(r.version) || 0)) + 1;
  const row = {
    program_key: program.key, block_key: spec.key, year: scope.year, version, status: 'active', saved_by: 'owner',
  };
  for (const [name, def] of Object.entries(BLOCK_FIELDS)) row[def.column] = spec.fields.includes(name) ? fields[name] : null;
  const { error } = await sb.from('engagement_content_blocks').insert(row);
  if (error) {
    if (error.code === '23505') return { status: 409, body: { error: 'This text was saved from somewhere else a moment ago. Reload it, then make your change again.' } };
    return { status: 503, body: { error: 'The text was not saved. Try again.' } };
  }
  return blockAnswer(sb, program, spec, scope.year, `Saved as version ${version}. The next email uses it.`);
}

async function revertBlock(sb, program, body, { now }) {
  const spec = findBlockSpec(program.key, body.blockKey);
  if (!spec) return { status: 400, body: { error: 'Choose a text block from the list.' } };
  const scope = blockScope(spec, body, now);
  if (scope.error) return { status: 400, body: { error: scope.error } };
  const { rows } = await loadContentBlocks(sb, [program.key, 'customer_seasonal']);
  const scoped = rows.filter(r => r.program_key === program.key && r.block_key === spec.key).filter(sameScope(scope.year));
  if (body.version != null) {
    // Restore an earlier version: saved again as the newest, through the same checks.
    const old = scoped.find(r => Number(r.version) === Number(body.version));
    if (!old) return { status: 404, body: { error: 'That version does not exist.' } };
    const fields = {};
    for (const name of spec.fields) fields[name] = old[BLOCK_FIELDS[name].column] ?? spec.defaults[name] ?? '';
    return saveBlock(sb, program, { blockKey: spec.key, year: scope.year, fields }, { now });
  }
  const newest = scoped.filter(r => r.status === 'active').sort((a, b) => Number(b.version) - Number(a.version))[0];
  if (!newest) return { status: 409, body: { error: 'This text is already the default.' } };
  const { data, error } = await sb.from('engagement_content_blocks').update({ status: 'retired' })
    .eq('id', newest.id).eq('status', 'active').select('id');
  if (error || !data?.length) return { status: 503, body: { error: 'The change was not saved. Try again.' } };
  return blockAnswer(sb, program, spec, scope.year, `Version ${newest.version} retired. The email now uses the text before it.`);
}

async function blockAnswer(sb, program, spec, year, message) {
  let rows;
  try {
    ({ rows } = await loadContentBlocks(sb, [program.key]));
  } catch (error) {
    // The change was saved; only the fresh copy could not be read.
    console.error('[owner-engagement] block read-back:', error?.message || error);
    return { status: 200, body: { ok: true, message, block: null, versions: null, refreshNote: 'The text could not be refreshed; reload the panel to see it.' } };
  }
  return {
    status: 200,
    body: { ok: true, message, block: resolveBlock(rows, program.key, spec.key, year), versions: blockVersions(rows, program.key, spec.key) },
  };
}

/* ---------- the handler ---------- */

export function createOwnerEngagementHandler({
  getSb = getSupabase, verify = verifyOwner, env = process.env, clock = () => new Date(),
  preview = previewEngagement, test = sendEngagementTest, deps = {},
} = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!verify(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = getSb();
    const now = clock();
    try {
      if (req.method === 'GET') {
        const query = req.query || {};
        const view = String(query.view || '');
        if (!view) return res.status(200).json(await overview(sb, { now, env, deps }));
        const program = findProgram(query.program);
        if (!program) return res.status(400).json({ error: 'Choose a program from the list.' });
        if (view === 'blocks') {
          const out = await blocksView(sb, program, { now });
          return res.status(out.status).json(out.body);
        }
        if (view === 'customers') {
          const out = await customersView(sb, program, { now, deps });
          return res.status(out.status).json(out.body);
        }
        const blocked = await requireReady(sb, deps);
        if (blocked) return res.status(blocked.status).json(blocked.body);
        const out = view === 'run' ? await oneRun(sb, program, query)
          : view === 'history' ? await history(sb, program, query, { now })
          : { status: 400, body: { error: 'Unknown view.' } };
        return res.status(out.status).json(out.body);
      }
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const action = String(body.action || '');
      if (action === 'calendar_override' || action === 'calendar_clear') {
        const blocked = await requireReady(sb, deps);
        if (blocked) return res.status(blocked.status).json(blocked.body);
        const out = action === 'calendar_override' ? await calendarOverride(sb, body, { now }) : await calendarClear(sb, body, { now });
        return res.status(out.status).json(out.body);
      }
      const program = findProgram(body.program);
      if (!program) return res.status(400).json({ error: 'Choose a program from the list.' });
      const args = {
        programKey: program.key, email: body.email ? String(body.email) : null,
        noteKey: body.noteKey ? String(body.noteKey) : null, stage: body.stage ? Number(body.stage) : null, now, deps,
      };
      if (action === 'preview') {
        const out = await preview(sb, args);
        return res.status(out.status).json(out.body);
      }
      if (action === 'test') {
        const out = await test(sb, args);
        return res.status(out.status).json(out.body);
      }
      if (action === 'preview_block') {
        const out = await previewBlock(sb, program, body, { now });
        return res.status(out.status).json(out.body);
      }
      const handlers = { set_mode: setMode, pause: setPaused, save_block: saveBlock, revert_block: revertBlock };
      if (!handlers[action]) return res.status(400).json({ error: 'Unknown action.' });
      const blocked = await requireReady(sb, deps);
      if (blocked) return res.status(blocked.status).json(blocked.body);
      const out = await handlers[action](sb, program, body, { now, env });
      return res.status(out.status).json(out.body);
    } catch (error) {
      console.error('[owner-engagement] failed:', error?.message || error);
      return res.status(503).json({ error: 'The engagement panel could not finish that. Nothing was changed. Try again.' });
    }
  };
}

export default createOwnerEngagementHandler();

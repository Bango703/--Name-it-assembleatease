/**
 * Owner-sent, one-time Easer notices (engagement program PR A, 2026-12-22).
 *
 * One owner for every rule about these notices: who receives each one, when it
 * may be sent, what it says, and how a send is made idempotent. The owner
 * endpoint (api/owner/easer-notices.js) and the owner panel
 * (owner/assets/easer-notices.js) only render and act on what this file decides.
 *
 * These are operational notices (payout timing, tax forms), not marketing:
 * no unsubscribe link, nothing promotional, and the footer says why the Easer
 * receives them. They use the new layout (api/_email-layout.js).
 *
 * Idempotency: every send carries the durable notification key
 * `easer-notice:<key>:<easerId>`, so notification_log (reserve_notification_send_v1)
 * refuses a second email to the same Easer for the same notice, whoever presses
 * Send and however often. "Sent" is read back from notification_log, so a run
 * cut short by a timeout is resumed by pressing Send again: only Easers without
 * a delivered row are in the next run.
 */
import { NOTIFICATION_SUCCESS_STATUSES } from './_notification-policy.js';
import { loadDemoEaserIds } from './_demo-accounts.js';
import { greetingFirstName, normalizePersonName } from './_person-name.js';
import { isStripeConnectEnabled } from './_stripe-connect.js';
import { isEaserClosureBlocking, normalizeEaserClosureStatus } from './_easer-closure.js';
import { loadContractorTaxYear, necThresholdCents } from './owner/_contractor-tax.js';
import { BOOKING_STATUS } from './_source-of-truth.js';
import { addCalendarDays, bankHolidaysForYear, nextBankBusinessDay } from './_bank-holidays.js';
import {
  SITE, renderEmailDocument, eyebrow, h1, h2, p, small, greeting, scheduleRows, bullets,
  moneyTable, button, link,
} from './_email-layout.js';

export const EASER_NOTICE_SENT_EVENT = 'easer_notice_sent';
export const EASER_NOTICE_TEST_EVENT = 'easer_notice_test_sent';
/** The notification type of a test copy sent to the owner. Never counted as sent. */
export const EASER_NOTICE_TEST_TYPE = 'easer_notice_test';
export const EASER_NOTICE_FOOTER = 'This notice is sent to AssembleAtEase Easers about payouts and tax forms.';
/**
 * The notification type of every owner-written notice (api/_easer-custom-notices.js).
 * One type for all of them: which notice an Easer received is told by the
 * durable notification key (easer-notice:custom-<id>:<easerId>), never by the
 * type, so one delivery never marks an Easer "sent" for another notice.
 */
export const CUSTOM_EASER_NOTICE_TYPE = 'easer_notice_custom';
export const CUSTOM_EASER_NOTICE_FOOTER = 'This notice is sent to AssembleAtEase Easers.';

const DASHBOARD_URL = `${SITE}/assembler`;
const SUPPORT_EMAIL = 'service@assembleatease.com';
const PAYOUTS_URL = `${SITE}/assembler/payouts`;
const IRS_URL = 'https://www.irs.gov';
const CENTRAL = 'America/Chicago';

/** The durable key that makes a notice one email per Easer, ever. */
export function noticeNotificationKey(noticeKey, easerId) {
  return `easer-notice:${noticeKey}:${easerId}`;
}

/* ---------- who is never in an audience ---------- */

const TEST_EMAILS = new Set(['testeaser@assembleatease.com']);
const TEST_DOMAINS = /@(?:example\.(?:com|org|net)|test\.com|mailinator\.com)$/i;

/**
 * A test account is not a person who works jobs: the fixed test Easer
 * (api/owner/create-test-easer.js), a +test address, a reserved example
 * domain, or a profile named "Test ...". Demo (App Review) accounts are
 * excluded separately, by their flag (api/_demo-accounts.js).
 */
export function isTestEaserAccount(profile = {}) {
  const email = String(profile.email || '').trim().toLowerCase();
  const name = String(profile.full_name || '').trim();
  return TEST_EMAILS.has(email)
    || /\+test[^@]*@/.test(email)
    || TEST_DOMAINS.test(email)
    || /^test\b/i.test(name);
}

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The kinds of account an audience leaves out, in the order the owner reads them. */
export const EXCLUDED_KINDS = Object.freeze(['owner', 'demo', 'test', 'noEmail', 'closed']);

const byName = (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/**
 * The one audience filter. rows are profiles; demoIds the demo Easer ids.
 * Returns the recipients in a stable order, and every Easer left out, listed
 * by reason (id and name only), so each "Left out" number the owner sees opens
 * into the accounts it counted. keepClosed keeps closed accounts (a closed
 * account still receives its tax form).
 */
export function selectAudience(rows = [], { demoIds = new Set(), facts = () => ({}), keepClosed = false } = {}) {
  const recipients = [];
  const excluded = Object.fromEntries(EXCLUDED_KINDS.map(kind => [kind, []]));
  const seen = new Set();
  for (const row of rows || []) {
    if (!row?.id || seen.has(row.id)) continue;
    seen.add(row.id);
    const name = normalizePersonName(row.full_name || '') || 'Easer';
    const leave = kind => excluded[kind].push({ id: row.id, name });
    // The owner's own Easer account (is_owner, api/_owner-easer.js) never receives an Easer notice.
    if (row.is_owner === true) { leave('owner'); continue; }
    if (demoIds.has(row.id) || row.is_demo_account === true) { leave('demo'); continue; }
    if (isTestEaserAccount(row)) { leave('test'); continue; }
    if (!keepClosed && normalizeEaserClosureStatus(row) === 'completed') { leave('closed'); continue; }
    const email = String(row.email || '').trim().toLowerCase();
    if (!VALID_EMAIL.test(email)) { leave('noEmail'); continue; }
    recipients.push({ id: row.id, email, name, firstName: greetingFirstName(row.full_name), facts: facts(row) });
  }
  recipients.sort(byName);
  for (const kind of EXCLUDED_KINDS) excluded[kind].sort(byName);
  return { recipients, excluded };
}

function isMissingColumn(error) {
  return /42703|PGRST204|is_demo_account/i.test(`${error?.code || ''} ${error?.message || ''}`);
}

/**
 * Easer profiles with the demo flag on the row itself, so a demo account stays
 * out even when the separate demo lookup (loadDemoEaserIds) fails open. A
 * database without the column (before migration 106) has no demo accounts.
 */
export async function loadEaserProfiles(sb, columns, narrow) {
  let result = await narrow(sb.from('profiles').select(`${columns}, is_demo_account`).eq('role', 'assembler'));
  if (result.error && isMissingColumn(result.error)) {
    result = await narrow(sb.from('profiles').select(columns).eq('role', 'assembler'));
  }
  return result;
}

/* ---------- dates ---------- */

function centralDate(now) {
  return new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, month: 'long', day: 'numeric' }).format(now);
}

/* ---------- notice: Christmas and New Year payout dates ---------- */

// Federal Reserve closures, read from the one bank calendar (api/_bank-holidays.js,
// rules from federalreserve.gov/aboutthefed/k8.htm): Christmas, Fri Dec 25, 2026
// and New Year's Day, Fri Jan 1, 2027. A payout due on the closure or the
// weekend after it arrives the next business day, Monday. The payout date an
// Easer is shown (api/booking/payout.js expectedPayoutArrival) skips the same days.
function bankClosure(year, key) {
  const holiday = bankHolidaysForYear(year).find(h => h.key === key);
  const nextBusinessDay = nextBankBusinessDay(holiday.closedOn);
  return Object.freeze({
    name: holiday.name,
    date: holiday.closedOn,
    windowEnd: addCalendarDays(nextBusinessDay, -1),
    nextBusinessDay,
  });
}

export const HOLIDAY_2026_CLOSURES = Object.freeze([
  bankClosure(2026, 'christmas_day'),
  bankClosure(2027, 'new_years_day'),
]);

function utcDay(iso) { return new Date(`${iso}T12:00:00Z`); }
const fmt = (iso, options) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }).format(utcDay(iso));
const longDay = iso => fmt(iso, { weekday: 'long', month: 'long', day: 'numeric' });

function holidayScheduleRows() {
  return HOLIDAY_2026_CLOSURES.map(c => ({
    month: fmt(c.date, { month: 'short' }),
    day: fmt(c.date, { day: 'numeric' }),
    title: `${c.name}: banks closed`,
    detail: `Payouts due ${fmt(c.date, { month: 'short', day: 'numeric' })} to ${fmt(c.windowEnd, { month: 'short', day: 'numeric' })} arrive ${fmt(c.nextBusinessDay, { weekday: 'short', month: 'short', day: 'numeric' })}`,
  }));
}

async function loadHolidayAudience(sb, deps = {}) {
  const demoIds = await (deps.loadDemoEaserIds || loadDemoEaserIds)(sb);
  const { data, error } = await loadEaserProfiles(sb,
    'id, full_name, email, status, is_owner, account_closure_status, stripe_connect_account_id, stripe_connect_payouts_enabled',
    q => q.in('status', ['active', 'suspended']));
  if (error) return { ok: false, error: 'The Easer list could not be read.' };
  const ids = (data || []).map(row => row.id).filter(Boolean);
  // Whether each Easer finished a job this year decides the closing line.
  const worked = new Set();
  if (ids.length) {
    const { data: jobs, error: jobsError } = await sb.from('bookings')
      .select('assembler_id, is_test_booking')
      .eq('status', BOOKING_STATUS.COMPLETED)
      .gte('completed_at', '2026-01-01T06:00:00Z')
      .in('assembler_id', ids);
    if (jobsError) return { ok: false, error: 'Completed jobs could not be read.' };
    for (const job of jobs || []) if (job.assembler_id && job.is_test_booking !== true) worked.add(job.assembler_id);
  }
  const connect = (deps.isStripeConnectEnabled || isStripeConnectEnabled)();
  return {
    ok: true,
    ...selectAudience(data, {
      demoIds,
      facts: row => ({
        // 'suspended' is the owner's suspension (api/assembler/update.js
        // SUSPENSION_REASONS), often for cause: payout dates only.
        suspended: row.status === 'suspended',
        // A closure request in progress: no new offers (api/_easer-closure.js).
        closing: row.status !== 'suspended' && isEaserClosureBlocking(row),
        bankPayouts: connect && row.stripe_connect_payouts_enabled === true,
        workedThisYear: worked.has(row.id),
      }),
    }),
  };
}

function buildHolidayBody(recipient) {
  const f = recipient.facts || {};
  // A suspended Easer gets the payout dates and a holiday wish, never praise
  // for their work: a suspension is often for cause.
  const thanks = f.suspended ? 'We wish you a restful holiday.'
    : f.workedThisYear
      ? 'Thank you for the care you brought to customers&rsquo; homes this year. We wish you a restful holiday.'
      : 'Thank you for being part of AssembleAtEase. We wish you a restful holiday.';
  const offers = !f.suspended && !f.closing;
  return [
    eyebrow('Payout dates'),
    h1('Holiday payout dates'),
    greeting(recipient.firstName),
    p(`${f.bankPayouts ? 'We send payouts as usual through the holidays. ' : ''}Banks are closed on ${longDay(HOLIDAY_2026_CLOSURES[0].date)} and ${longDay(HOLIDAY_2026_CLOSURES[1].date)}. Payouts due on those days arrive the following Monday.`),
    scheduleRows(holidayScheduleRows()),
    // No line about a date on the Payouts page yet. It is held back until the date shows on the
    // website's Payouts page AND the Easer app's Payouts screen (next native build); the
    // EASER-ARRIVAL-DATE backlog entry says how to restore it.
    ...(!offers ? [] : [
      h2('The week after Christmas'),
      p('Furniture and fitness equipment assembly are often in higher demand in the days after Christmas, as gifts and deliveries arrive.'),
      bullets([
        'If you would like offers on those days, be Online in your dashboard.',
        'If you are taking time off, switch to Offline. You will not receive offers until you switch back to Online.',
        'A job you accept is booked for the date and time on the offer. If that time does not work for you, you can decline the offer.',
      ]),
    ]),
    p(thanks),
    offers ? button('Open your dashboard', DASHBOARD_URL) : button('View your payouts', PAYOUTS_URL),
  ].join('');
}

/* ---------- notice: confirm your tax information (2026 Forms 1099-NEC) ---------- */

export const TAX_YEAR = 2026;
// 1099-NEC recipient copies are due Jan 31; in 2027 that is a Sunday, so Mon Feb 1
// (IRS 1099-NEC instructions). The platform files in Stripe before Jan 22, 2027;
// Easers are asked to correct their details a week before that.
export const TAX_FORMS_BY = '2027-02-01';
export const TAX_DETAILS_BY = '2027-01-15';
// The note stops being sendable at the end of Mon Jan 11 (Central), so the last
// Easer to receive it still has four days before TAX_DETAILS_BY.
export const TAX_NOTICE_UNTIL = '2027-01-12T06:00:00Z';

async function loadTaxAudience(sb, deps = {}) {
  const taxYear = await (deps.loadContractorTaxYear || loadContractorTaxYear)(sb, TAX_YEAR);
  if (!taxYear?.available) return { ok: false, error: `${TAX_YEAR} payment totals could not be read, so no Easer can be listed for this notice.` };
  // Without tips every total would be short and a tip-only Easer would be missing.
  if (taxYear.tipsAvailable === false) return { ok: false, error: `${TAX_YEAR} tip totals could not be read, so the amounts in this notice would be wrong.` };
  const threshold = necThresholdCents(TAX_YEAR);
  // Paid through Stripe this year (the payout account holds their tax details),
  // or paid at least the threshold by any rail (agreement 4.3: they get a form).
  const inScope = e => Number(e.stripePaidCents) > 0 || (threshold != null && Number(e.ytdPaidCents) >= threshold);
  const paid = new Map((taxYear.easers || []).filter(inScope).map(e => [e.assemblerId, e]));
  if (!paid.size) return { ok: true, recipients: [], excluded: Object.fromEntries(EXCLUDED_KINDS.map(kind => [kind, []])) };
  const demoIds = await (deps.loadDemoEaserIds || loadDemoEaserIds)(sb);
  const { data, error } = await loadEaserProfiles(sb,
    'id, full_name, email, status, is_owner, account_closure_status, stripe_connect_payouts_enabled',
    q => q.in('id', [...paid.keys()]));
  if (error) return { ok: false, error: 'The Easer list could not be read.' };
  const connect = (deps.isStripeConnectEnabled || isStripeConnectEnabled)();
  return {
    ok: true,
    // A closed account still receives its tax form, so it stays in this audience.
    ...selectAudience(data, {
      demoIds,
      keepClosed: true,
      facts: row => {
        const e = paid.get(row.id) || {};
        const paidCents = Math.max(0, Number(e.ytdPaidCents || 0));
        return {
          paidCents,
          tipCents: Math.max(0, Number(e.tipCents || 0)),
          reimbursedCents: Math.max(0, Number(e.ytdReimbursedCents || 0)),
          formDue: threshold != null && paidCents >= threshold,
          // Only an active Easer with no closure in progress, paid through
          // Stripe and with payouts on, can open Manage payout account
          // (api/assembler/connect-login.js, assembler/payouts.html). Everyone
          // else is given the one step they can take: write to us.
          payoutAccount: connect
            && Number(e.stripePaidCents) > 0
            && row.status === 'active'
            && !isEaserClosureBlocking(row)
            && row.stripe_connect_payouts_enabled === true,
        };
      },
    }),
  };
}

function buildTaxBody(recipient, { now = new Date() } = {}) {
  const f = recipient.facts || {};
  const threshold = `$${(necThresholdCents(TAX_YEAR) / 100).toLocaleString('en-US')}`;
  const yearOver = now.getTime() >= Date.parse(`${TAX_YEAR + 1}-01-01T06:00:00Z`);
  const rows = [{
    label: 'Paid to you',
    amount: f.paidCents || 0,
    note: f.reimbursedCents > 0 ? 'Reimbursed costs are not included.' : undefined,
  }];
  if (f.tipCents > 0) rows.push({ label: 'Of which tips', amount: f.tipCents });
  const formsBy = fmt(TAX_FORMS_BY, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const detailsBy = fmt(TAX_DETAILS_BY, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  // Only what agreement 4.3 says. Whether a form goes to an Easer below the
  // threshold is not decided (FILE_EVEN_IF_BELOW_THRESHOLD, backlog TIP-1099 D3),
  // so the note never says one will not come.
  const formLine = f.formDue
    ? `We have paid you ${threshold} or more in ${TAX_YEAR}, so we will send you a Form 1099-NEC by ${formsBy} (contractor agreement, section 4.3).`
    : `If we paid you ${threshold} or more in ${TAX_YEAR}, we will send you a Form 1099-NEC by ${formsBy} (contractor agreement, section 4.3). Income below that amount is still yours to report.`;
  const details = f.payoutAccount
    ? [
      p(`A Form 1099-NEC uses the legal name, address and tax ID number in your payout account. To check them, open your Payouts page and choose Manage payout account. If any of them has changed, update it by ${detailsBy}.`),
      p(`We do not withhold taxes from your pay (section 4.2). For questions about what you owe, ask a tax professional or visit ${link('irs.gov', IRS_URL)}.`),
      button('Check your tax information', PAYOUTS_URL),
    ]
    : [
      p(`A Form 1099-NEC uses the legal name, address and tax ID number we have on file for you. If any of them has changed, email ${SUPPORT_EMAIL} by ${detailsBy} (contractor agreement, section 4.4).`),
      p(`We do not withhold taxes from your pay (section 4.2). For questions about what you owe, ask a tax professional or visit ${link('irs.gov', IRS_URL)}.`),
      button('Email us', `mailto:${SUPPORT_EMAIL}`),
    ];
  return [
    eyebrow('Tax forms'),
    h1(f.formDue ? 'Confirm your tax information' : 'Your payments and tax information'),
    greeting(recipient.firstName),
    p(formLine),
    moneyTable({ caption: yearOver ? `Your ${TAX_YEAR} payments` : `Your ${TAX_YEAR} so far, as of ${centralDate(now)}`, rows }),
    ...details,
  ].join('');
}

const FORM_SUBJECT = `Confirm your tax information for your ${TAX_YEAR} Form 1099-NEC`;
const NO_FORM_SUBJECT = `Your ${TAX_YEAR} payments and tax information`;

/* ---------- the registry ---------- */

export const EASER_NOTICES = Object.freeze([
  Object.freeze({
    key: 'holiday-payout-dates-2026',
    title: 'Holiday payout dates (Christmas and New Year)',
    notificationType: 'easer_notice_holiday_payout_dates',
    // Payout dates only: the subject is the operational purpose of the note.
    subject: 'Holiday payout dates for Christmas and New Year',
    preheader: 'Here is when payouts arrive over Christmas and New Year.',
    audienceLabel: 'Active and suspended Easers with an email (suspended Easers get the payout dates only). Your own account, demo and test accounts are left out.',
    // Midnight Central on Dec 22 to midnight Central on Dec 25: after that the
    // first date in the note is in the past.
    availableFrom: '2026-12-22T06:00:00Z',
    availableUntil: '2026-12-25T06:00:00Z',
    closedReason: 'Its dates are now in the past, so it is closed.',
    loadAudience: loadHolidayAudience,
    buildBody: buildHolidayBody,
  }),
  Object.freeze({
    key: 'tax-details-2026',
    title: 'Confirm your tax information (2026 Forms 1099-NEC)',
    notificationType: 'easer_notice_tax_details',
    subject: FORM_SUBJECT,
    // Per Easer: only someone already paid the threshold is told a form is coming.
    subjects: Object.freeze([
      Object.freeze({ when: 'Paid $2,000 or more', subject: FORM_SUBJECT }),
      Object.freeze({ when: 'Paid less', subject: NO_FORM_SUBJECT }),
    ]),
    subjectFor: recipient => (recipient?.facts?.formDue === false ? NO_FORM_SUBJECT : FORM_SUBJECT),
    preheader: 'Forms 1099-NEC go out by February 1, 2027.',
    preheaderFor: recipient => (recipient?.facts?.formDue === false
      ? 'Check that your legal name, address and tax ID number are up to date.'
      : `Forms 1099-NEC go out by February 1, 2027, using the details ${recipient?.facts?.payoutAccount === false ? 'we have on file' : 'in your payout account'}.`),
    audienceLabel: 'Easers paid through Stripe in 2026, or paid $2,000 or more by any payout, including closed accounts. Your own account, demo and test accounts are left out.',
    // Closes four days before the date the note asks Easers to update their details by.
    availableFrom: '2026-12-22T06:00:00Z',
    availableUntil: TAX_NOTICE_UNTIL,
    closedReason: 'It closes four days before its January 15 update-by date, so every Easer who gets it has time to act.',
    loadAudience: loadTaxAudience,
    buildBody: buildTaxBody,
  }),
]);

export function findNotice(key) {
  return EASER_NOTICES.find(n => n.key === String(key || '')) || null;
}

/** 'not_yet' | 'open' | 'closed', from the notice's own window. A notice with no window is always open. */
export function noticeWindow(notice, now = new Date()) {
  if (!notice.availableFrom && !notice.availableUntil) return 'open';
  const t = now.getTime();
  if (t < Date.parse(notice.availableFrom)) return 'not_yet';
  if (t >= Date.parse(notice.availableUntil)) return 'closed';
  return 'open';
}

/** The reason a send is refused for the window, in the owner's words, or null. */
export function windowRefusal(notice, now = new Date()) {
  const state = noticeWindow(notice, now);
  const day = ms => new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(ms));
  if (state === 'not_yet') return `This notice can be sent from ${day(Date.parse(notice.availableFrom))} (Central time).`;
  if (state === 'closed') return `This notice could be sent through ${day(Date.parse(notice.availableUntil) - 1)} (Central time). ${notice.closedReason || 'It is closed.'}`;
  return null;
}

/**
 * The email for one Easer: subject, preheader and the full document. The
 * document carries the sign-off slot; sendEmail() / renderEmail() in
 * api/_email.js fill it, exactly once.
 */
export function noticeSubjects(notice) {
  return notice.subjects ? notice.subjects.map(s => ({ ...s })) : [{ when: null, subject: notice.subject }];
}

export function renderNotice(notice, recipient, { now = new Date() } = {}) {
  const subject = notice.subjectFor ? notice.subjectFor(recipient) : notice.subject;
  const preheader = notice.preheaderFor ? notice.preheaderFor(recipient) : notice.preheader;
  return {
    subject,
    preheader,
    html: renderEmailDocument({
      title: subject,
      preheader,
      body: notice.buildBody(recipient, { now }),
      footerNote: notice.footerNote || EASER_NOTICE_FOOTER,
    }),
  };
}

/** The audience, through the notice's own rule. Never throws. */
export async function loadNoticeAudience(sb, notice, deps = {}) {
  try {
    return await notice.loadAudience(sb, deps);
  } catch (error) {
    console.error(`[easer-notices] ${notice.key} audience failed:`, error?.message || error);
    return { ok: false, error: 'The audience for this notice could not be worked out.' };
  }
}

/**
 * Why a notice can never reach an Easer, in the owner's words. status is the
 * notification_log status (or 'blocked' for the owner's block list); text is
 * the recorded reason. A reason that was not recorded is said to be unknown.
 */
export function undeliverableReason(status, text) {
  const t = String(text || '');
  // The reserve reports a refused row by its status when no reason was written.
  const s = String(status || (/^(bounced|complained|uncertain|failed|cancelled)$/i.test(t) ? t : '')).toLowerCase();
  if (s === 'blocked') return 'On your block list, so it is not sent.';
  if (s === 'bounced' || /bounce/i.test(t)) return 'The email bounced. Check this Easer\'s email address.';
  if (s === 'complained' || /complain/i.test(t)) return 'This Easer marked an earlier email from us as spam.';
  if (s === 'uncertain') return 'It may have arrived: the email provider never confirmed it.';
  if (/expired|retry limit/i.test(t)) return 'The email provider did not accept it after several tries.';
  if (t && !/^(failed|cancelled)$/i.test(t)) return `The email provider did not accept it (${t.slice(0, 160)}).`;
  if (s === 'failed' || s === 'cancelled') return 'The email provider did not accept it.';
  return 'It could not be sent. No reason was recorded.';
}

const SUCCESS = new Set(NOTIFICATION_SUCCESS_STATUSES);
// Rows reserve_notification_send_v1 (migration 096) refuses for good: a press
// would only be told 'blocked' again, so these Easers are not "waiting".
const TERMINAL = new Set(['uncertain', 'cancelled', 'bounced', 'complained']);

/**
 * Who has received this notice and who never can: { delivered: Map(id -> when),
 * undeliverable: Map(id -> owner reason) }, read from notification_log. A
 * failed row with no retry scheduled is final. A throw means "unknown", and
 * callers refuse to send rather than guess.
 */
export async function loadNoticeDeliveries(sb, notice, easerIds = []) {
  const delivered = new Map();
  const undeliverable = new Map();
  // Failed with a retry scheduled, or deferred: the retry queue will send it.
  const retrying = new Set();
  const ids = [...new Set(easerIds.filter(Boolean))];
  const take = (id, row) => {
    if (!id) return;
    if (SUCCESS.has(row.status)) {
      const prior = delivered.get(id);
      if (!prior || String(row.sent_at || '') < String(prior)) delivered.set(id, row.sent_at || null);
    } else if (TERMINAL.has(row.status) || (row.status === 'failed' && !row.next_attempt_at)) {
      undeliverable.set(id, undeliverableReason(row.status, row.error_text));
    } else if ((row.status === 'failed' && row.next_attempt_at) || row.status === 'deferred') {
      retrying.add(id);
    }
  };
  if (typeof notice.deliveryKeyFor === 'function') {
    // Notices that share one notification type (the owner-written ones) are
    // told apart by the exact key notification_log stores for each Easer
    // (notificationDeliveryKey in api/_notification-policy.js), never by type.
    const owners = new Map(ids.map(id => [notice.deliveryKeyFor(id), id]));
    const keys = [...owners.keys()];
    for (let i = 0; i < keys.length; i += 100) {
      const { data, error } = await sb.from('notification_log')
        .select('notification_key, status, sent_at, next_attempt_at, error_text')
        .eq('channel', 'email')
        .in('notification_key', keys.slice(i, i + 100));
      if (error) throw new Error(`notice deliveries unreadable: ${error.message}`);
      for (const row of data || []) take(owners.get(row.notification_key), row);
    }
  } else {
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await sb.from('notification_log')
        .select('recipient_user_id, status, sent_at, next_attempt_at, error_text')
        .eq('channel', 'email')
        .eq('notification_type', notice.notificationType)
        .in('recipient_user_id', ids.slice(i, i + 200));
      if (error) throw new Error(`notice deliveries unreadable: ${error.message}`);
      for (const row of data || []) take(row.recipient_user_id, row);
    }
  }
  for (const id of delivered.keys()) { undeliverable.delete(id); retrying.delete(id); }
  for (const id of undeliverable.keys()) retrying.delete(id);
  return { delivered, undeliverable, retrying };
}

/** A fixed sample, used only to preview a notice whose audience is empty. */
export const SAMPLE_RECIPIENT = Object.freeze({
  id: 'sample', email: 'sample@assembleatease.com', name: 'Sample Easer', firstName: 'Alex',
  facts: Object.freeze({ suspended: false, closing: false, bankPayouts: true, workedThisYear: true, paidCents: 248000, tipCents: 6000, reimbursedCents: 0, formDue: true, payoutAccount: true }),
});

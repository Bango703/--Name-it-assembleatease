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
import { loadContractorTaxYear, necThresholdCents } from './owner/_contractor-tax.js';
import { BOOKING_STATUS } from './_source-of-truth.js';
import {
  SITE, renderEmailDocument, eyebrow, h1, h2, p, small, greeting, scheduleRows, bullets,
  moneyTable, button, link,
} from './_email-layout.js';

export const EASER_NOTICE_SENT_EVENT = 'easer_notice_sent';
export const EASER_NOTICE_TEST_EVENT = 'easer_notice_test_sent';
/** The notification type of a test copy sent to the owner. Never counted as sent. */
export const EASER_NOTICE_TEST_TYPE = 'easer_notice_test';
export const EASER_NOTICE_FOOTER = 'This notice is sent to AssembleAtEase Easers about payouts and tax forms.';

const DASHBOARD_URL = `${SITE}/assembler`;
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

/**
 * The one audience filter. rows are profiles; demoIds the demo Easer ids.
 * Returns the recipients in a stable order, and what was left out and why,
 * so the owner sees every Easer the rule skipped.
 */
export function selectAudience(rows = [], { demoIds = new Set(), facts = () => ({}) } = {}) {
  const recipients = [];
  const excluded = { demo: 0, test: 0, noEmail: 0, closed: 0 };
  const seen = new Set();
  for (const row of rows || []) {
    if (!row?.id || seen.has(row.id)) continue;
    seen.add(row.id);
    if (demoIds.has(row.id) || row.is_demo_account === true) { excluded.demo += 1; continue; }
    if (isTestEaserAccount(row)) { excluded.test += 1; continue; }
    if (String(row.account_closure_status || '').toLowerCase() === 'completed') { excluded.closed += 1; continue; }
    const email = String(row.email || '').trim().toLowerCase();
    if (!VALID_EMAIL.test(email)) { excluded.noEmail += 1; continue; }
    const name = normalizePersonName(row.full_name || '') || 'Easer';
    recipients.push({ id: row.id, email, name, firstName: greetingFirstName(row.full_name), facts: facts(row) });
  }
  recipients.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { recipients, excluded };
}

/* ---------- dates ---------- */

function centralDate(now) {
  return new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, month: 'long', day: 'numeric' }).format(now);
}

/* ---------- notice: Christmas and New Year payout dates ---------- */

// Federal Reserve closures (federalreserve.gov/aboutthefed/k8.htm): Christmas,
// Fri Dec 25, 2026 and New Year's Day, Fri Jan 1, 2027. A payout due on the
// closure or the weekend after it arrives the next business day, Monday.
export const HOLIDAY_2026_CLOSURES = Object.freeze([
  Object.freeze({ name: 'Christmas Day', date: '2026-12-25', windowEnd: '2026-12-27', nextBusinessDay: '2026-12-28' }),
  Object.freeze({ name: "New Year's Day", date: '2027-01-01', windowEnd: '2027-01-03', nextBusinessDay: '2027-01-04' }),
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
  const { data, error } = await sb.from('profiles')
    .select('id, full_name, email, status, account_closure_status, stripe_connect_account_id, stripe_connect_payouts_enabled')
    .eq('role', 'assembler')
    .in('status', ['active', 'suspended']);
  if (error) return { ok: false, error: 'The Easer list could not be read. Nothing was sent.' };
  const ids = (data || []).map(row => row.id).filter(Boolean);
  // Whether each Easer finished a job this year decides the closing line.
  const worked = new Set();
  if (ids.length) {
    const { data: jobs, error: jobsError } = await sb.from('bookings')
      .select('assembler_id, is_test_booking')
      .eq('status', BOOKING_STATUS.COMPLETED)
      .gte('completed_at', '2026-01-01T06:00:00Z')
      .in('assembler_id', ids);
    if (jobsError) return { ok: false, error: 'Completed jobs could not be read. Nothing was sent.' };
    for (const job of jobs || []) if (job.assembler_id && job.is_test_booking !== true) worked.add(job.assembler_id);
  }
  const connect = (deps.isStripeConnectEnabled || isStripeConnectEnabled)();
  return {
    ok: true,
    ...selectAudience(data, {
      demoIds,
      facts: row => ({
        paused: row.status === 'suspended',
        bankPayouts: connect && row.stripe_connect_payouts_enabled === true,
        workedThisYear: worked.has(row.id),
      }),
    }),
  };
}

function buildHolidayBody(recipient) {
  const f = recipient.facts || {};
  const thanks = f.workedThisYear
    ? 'Thank you for the care you brought to customers&rsquo; homes this year. We wish you a restful holiday.'
    : 'Thank you for being part of AssembleAtEase. We wish you a restful holiday.';
  return [
    eyebrow('Payout dates'),
    h1('Holiday payout dates'),
    greeting(recipient.firstName),
    p(`Banks are closed on ${longDay(HOLIDAY_2026_CLOSURES[0].date)} and ${longDay(HOLIDAY_2026_CLOSURES[1].date)}. A payout due to arrive on a bank holiday or a weekend arrives on the next business day.`),
    scheduleRows(holidayScheduleRows()),
    f.bankPayouts ? small('Your Payouts page shows the date to expect each payout sent to your bank.', { bottom: 8 }) : '',
    ...(f.paused ? [] : [
      h2('The week after Christmas'),
      p('Furniture assembly, fitness equipment and TV mounting are often in higher demand in the days after Christmas, as gifts and deliveries arrive.'),
      bullets([
        'If you would like offers on those days, stay Online in your dashboard.',
        'If you are taking time off, switch to Offline. You will not receive offers until you switch back to Online.',
      ]),
    ]),
    p(thanks),
    f.paused ? button('View your payouts', PAYOUTS_URL) : button('Open your dashboard', DASHBOARD_URL),
  ].join('');
}

/* ---------- notice: confirm your tax information (2026 Forms 1099-NEC) ---------- */

export const TAX_YEAR = 2026;
// 1099-NEC recipient copies are due Jan 31; in 2027 that is a Sunday, so Mon Feb 1
// (IRS 1099-NEC instructions). The platform files in Stripe before Jan 22, 2027;
// Easers are asked to correct their details a week before that.
export const TAX_FORMS_BY = '2027-02-01';
export const TAX_DETAILS_BY = '2027-01-15';

async function loadTaxAudience(sb, deps = {}) {
  const taxYear = await (deps.loadContractorTaxYear || loadContractorTaxYear)(sb, TAX_YEAR);
  if (!taxYear?.available) return { ok: false, error: `${TAX_YEAR} payment totals could not be read, so no Easer can be listed for this notice. Nothing was sent.` };
  // Paid through Stripe this year: the payout account holds their tax details.
  const paid = new Map((taxYear.easers || []).filter(e => Number(e.stripePaidCents) > 0).map(e => [e.assemblerId, e]));
  if (!paid.size) return { ok: true, recipients: [], excluded: { demo: 0, test: 0, noEmail: 0, closed: 0 } };
  const demoIds = await (deps.loadDemoEaserIds || loadDemoEaserIds)(sb);
  const { data, error } = await sb.from('profiles')
    .select('id, full_name, email, status, account_closure_status')
    .eq('role', 'assembler')
    .in('id', [...paid.keys()]);
  if (error) return { ok: false, error: 'The Easer list could not be read. Nothing was sent.' };
  // A closed account still receives its tax form, so it stays in this audience.
  const rows = (data || []).map(row => ({ ...row, account_closure_status: null }));
  return {
    ok: true,
    ...selectAudience(rows, {
      demoIds,
      facts: row => {
        const e = paid.get(row.id) || {};
        return {
          paidCents: Math.max(0, Number(e.ytdPaidCents || 0)),
          tipCents: Math.max(0, Number(e.tipCents || 0)),
          reimbursedCents: Math.max(0, Number(e.ytdReimbursedCents || 0)),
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
  return [
    eyebrow('Tax forms'),
    h1('Confirm your tax information'),
    greeting(recipient.firstName),
    p(`If we paid you ${threshold} or more in ${TAX_YEAR}, we will send you a Form 1099-NEC by ${fmt(TAX_FORMS_BY, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })} (contractor agreement, section 4.3). If we paid you less, we do not send a form, and the income is still yours to report.`),
    moneyTable({ caption: yearOver ? `Your ${TAX_YEAR} payments` : `Your ${TAX_YEAR} so far, as of ${centralDate(now)}`, rows }),
    p(`The form uses the legal name, address and tax ID number in your payout account. To check them, open your Payouts page and choose Manage payout account. If any of them has changed, update it by ${fmt(TAX_DETAILS_BY, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}.`),
    p(`We do not withhold taxes from your pay (section 4.2). For questions about what you owe, ask a tax professional or visit ${link('irs.gov', IRS_URL)}.`),
    button('Check your tax information', PAYOUTS_URL),
  ].join('');
}

/* ---------- the registry ---------- */

export const EASER_NOTICES = Object.freeze([
  Object.freeze({
    key: 'holiday-payout-dates-2026',
    title: 'Holiday payout dates (Christmas and New Year)',
    notificationType: 'easer_notice_holiday_payout_dates',
    subject: 'Holiday payout dates and the week after Christmas',
    preheader: 'Banks are closed Dec 25 and Jan 1. Here is when payouts arrive.',
    audienceLabel: 'Active and paused Easers with an email. Demo and test accounts are left out.',
    // Midnight Central on Dec 22 to midnight Central on Dec 25: after that the
    // first date in the note is in the past.
    availableFrom: '2026-12-22T06:00:00Z',
    availableUntil: '2026-12-25T06:00:00Z',
    loadAudience: loadHolidayAudience,
    buildBody: buildHolidayBody,
  }),
  Object.freeze({
    key: 'tax-details-2026',
    title: 'Confirm your tax information (2026 Forms 1099-NEC)',
    notificationType: 'easer_notice_tax_details',
    subject: 'Confirm your tax information for your 2026 Form 1099-NEC',
    preheader: 'Forms 1099-NEC go out by February 1, 2027, using the details in your payout account.',
    audienceLabel: 'Easers paid through Stripe in 2026, including closed accounts. Demo and test accounts are left out.',
    // Until the date the note asks Easers to update their details by.
    availableFrom: '2026-12-22T06:00:00Z',
    availableUntil: '2027-01-16T06:00:00Z',
    loadAudience: loadTaxAudience,
    buildBody: buildTaxBody,
  }),
]);

export function findNotice(key) {
  return EASER_NOTICES.find(n => n.key === String(key || '')) || null;
}

/** 'not_yet' | 'open' | 'closed', from the notice's own window. */
export function noticeWindow(notice, now = new Date()) {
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
  if (state === 'closed') return `This notice could be sent through ${day(Date.parse(notice.availableUntil) - 1)} (Central time). Its dates are now in the past, so it is closed.`;
  return null;
}

/**
 * The email for one Easer: subject, preheader and the full document. The
 * document carries the sign-off slot; sendEmail() / renderEmail() in
 * api/_email.js fill it, exactly once.
 */
export function renderNotice(notice, recipient, { now = new Date() } = {}) {
  return {
    subject: notice.subject,
    preheader: notice.preheader,
    html: renderEmailDocument({
      title: notice.subject,
      preheader: notice.preheader,
      body: notice.buildBody(recipient, { now }),
      footerNote: EASER_NOTICE_FOOTER,
    }),
  };
}

/** The audience, through the notice's own rule. Never throws. */
export async function loadNoticeAudience(sb, notice, deps = {}) {
  try {
    return await notice.loadAudience(sb, deps);
  } catch (error) {
    console.error(`[easer-notices] ${notice.key} audience failed:`, error?.message || error);
    return { ok: false, error: 'The audience for this notice could not be worked out. Nothing was sent.' };
  }
}

/**
 * Who has already received this notice: Easer id -> when, read from
 * notification_log rows the provider accepted. A throw means "unknown", and
 * callers refuse to send rather than guess.
 */
export async function loadNoticeDeliveries(sb, notice, easerIds = []) {
  const out = new Map();
  const ids = [...new Set(easerIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('notification_log')
      .select('recipient_user_id, status, sent_at')
      .eq('channel', 'email')
      .eq('notification_type', notice.notificationType)
      .in('status', NOTIFICATION_SUCCESS_STATUSES)
      .in('recipient_user_id', ids.slice(i, i + 200));
    if (error) throw new Error(`notice deliveries unreadable: ${error.message}`);
    for (const row of data || []) {
      if (!row.recipient_user_id) continue;
      const prior = out.get(row.recipient_user_id);
      if (!prior || String(row.sent_at || '') < String(prior)) out.set(row.recipient_user_id, row.sent_at || null);
    }
  }
  return out;
}

/** A fixed sample, used only to preview a notice whose audience is empty. */
export const SAMPLE_RECIPIENT = Object.freeze({
  id: 'sample', email: 'sample@assembleatease.com', name: 'Sample Easer', firstName: 'Alex',
  facts: Object.freeze({ paused: false, bankPayouts: true, workedThisYear: true, paidCents: 248000, tipCents: 6000, reimbursedCents: 0 }),
});

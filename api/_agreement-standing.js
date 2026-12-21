// _agreement-standing.js: the ONE rule for "where does this Easer stand on the
// contractor agreement". Every reader of profiles.contractor_agreement_version
// asks here (scripts/test-agreement-update-window.mjs fails on any other
// comparison of that column).
//
// Owner, 2026-12-20: the agreement changed for platform-charged, shared tips
// (3.13) and review integrity (7.4); on 2026-12-21 the Optional Instant Payout
// terms moved out of the signature checklist into 3.14 (the Company charges
// 1.5% of the balance paid out instantly, measured before the fee, minimum
// $1.00). Nobody who was ready loses anything on the day it ships. An Easer
// who accepted the version immediately before it keeps full standing and is
// asked to review and sign the update. Section 14.2 of the
// agreement allows a change "upon thirty (30) days' prior written notice ... by
// email", so the 30 days are counted per Easer from the day the owner emails
// them the update: the prior version counts until the end of the 30th day after
// that email, Austin time. An Easer never emailed keeps the prior version's
// standing. After the window the prior version no longer counts where a
// current agreement is required (membership, the inactivity reasons, the
// owner's approval note). Job offers and price requests are a separate, older
// owner rule (migrations 115 and 123): an updated agreement is a reminder
// there and never a gate, inside the window or after it.
//
// The notice date is an activity_logs row (AGREEMENT_UPDATE_NOTICE_EVENT),
// written by api/assembler/update.js after the email went out. A reader that
// needs the window loads it with loadAgreementUpdateNotices and passes it as
// noticeSentAt; scripts/test-agreement-update-window.mjs fails on a reader
// that asks about the window without it.
//
// No message is sent by this module or on deploy. The prompt is in the Easer
// dashboard and app; an email goes out only when the owner presses the button
// (api/assembler/update.js, action 'agreement_update_notice').
//
// Leaf module: no imports, so _assembler-onboarding.js and _agreement-versions.js
// can both read it without an import cycle. The loader takes the client.

/** The version every new acceptance records. Migration 143 publishes it. */
export const CONTRACTOR_AGREEMENT_VERSION = '2026-12-20';

/** SHA-256 of assembler/contractor-agreement.html (LF) for that version: what was accepted. */
export const CONTRACTOR_AGREEMENT_CONTENT_HASH = '83c647908ca1c32762ee86d8a9ab8db28682bfcfd0e4f72592b4af63304c1996';

/** The version immediately before it. Only this one gets the window. */
export const CONTRACTOR_AGREEMENT_PRIOR_VERSION = '2026-10-18';

/** Agreement 14.2: thirty days' written notice by email before a change applies. */
export const AGREEMENT_UPDATE_WINDOW_DAYS = 30;

/** The activity_logs event_type of the owner's notice email (actor_id = the Easer). */
export const AGREEMENT_UPDATE_NOTICE_EVENT = 'easer_agreement_update_notice';

export const AGREEMENT_STANDING = Object.freeze({
  CURRENT: 'current',     // signed the newest version
  WINDOW: 'window',       // signed the version before it: not emailed yet, or inside the 30 days after the email
  OUTDATED: 'outdated',   // signed an older version, or the 30 days after the email have ended
  UNSIGNED: 'unsigned',   // never signed
});

const DAY_MS = 86400000;
const TIME_ZONE = 'America/Chicago';

function nowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number') return now;
  if (typeof now === 'string') return Date.parse(now);
  return Date.now();
}

/** The Austin calendar day of an instant, as { y, m, d }. */
function austinDay(ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date(ms));
  const get = type => Number(parts.find(p => p.type === type)?.value);
  return { y: get('year'), m: get('month'), d: get('day') };
}

/** The instant the day after { y, m, d } begins in Austin (05:00Z in daylight time, 06:00Z in standard time). */
function austinMidnightAfter({ y, m, d }) {
  for (const hour of [5, 6]) {
    const at = Date.UTC(y, m - 1, d + 1, hour);
    const local = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour: 'numeric', hourCycle: 'h23' }).format(new Date(at));
    if (Number(local) === 0) return at;
  }
  return Date.UTC(y, m - 1, d + 1, 6);
}

function longDate(ms) {
  return new Date(ms).toLocaleDateString('en-US', { timeZone: TIME_ZONE, month: 'long', day: 'numeric', year: 'numeric' });
}

/**
 * The window that an email sent at noticeSentAt opens: the prior version
 * counts until the end of the 30th day after the email, Austin time. Null when
 * there is no email. The due date an email states comes from here too, so the
 * email and the rule can never name different days.
 */
export function agreementUpdateWindow(noticeSentAt) {
  const sent = Date.parse(noticeSentAt || '');
  if (!Number.isFinite(sent)) return null;
  const dueDay = austinDay(sent + AGREEMENT_UPDATE_WINDOW_DAYS * DAY_MS);
  const endsAt = austinMidnightAfter(dueDay);
  return {
    noticeSentAt: new Date(sent).toISOString(),
    dueDate: longDate(endsAt - 1),
    windowEndsAt: new Date(endsAt).toISOString(),
  };
}

/**
 * Where a profile stands on the contractor agreement.
 *
 *   current          signed the version in force: no prompt
 *   inStanding       counts wherever a current agreement is required
 *                    (current, or the prior version until its window ends)
 *   needsAcceptance  show the "review and sign" prompt
 *
 * noticeSentAt is when this Easer was emailed the update (from
 * loadAgreementUpdateNotices): an ISO time, null for "loaded, never emailed",
 * or left out when the caller did not load it. Only the prior version reads
 * it; without an email the prior version keeps counting (agreement 14.2).
 *
 * requiredVersion is for the one caller that reads the published version from
 * the database (_agreement-versions.js); the window applies only when that is
 * the version this code publishes. Code of Conduct is a separate requirement
 * and is not read here.
 */
export function contractorAgreementStanding(profile = {}, { now, requiredVersion = CONTRACTOR_AGREEMENT_VERSION, noticeSentAt } = {}) {
  const signed = Boolean(profile?.contractor_agreement_signed_at);
  const version = profile?.contractor_agreement_version || null;
  const base = { version, requiredVersion, dueDate: null, windowEndsAt: null, noticeSentAt: null, noticeKnown: noticeSentAt !== undefined };
  if (!signed) {
    return { ...base, state: AGREEMENT_STANDING.UNSIGNED, current: false, inStanding: false, needsAcceptance: true };
  }
  if (version === requiredVersion) {
    return { ...base, state: AGREEMENT_STANDING.CURRENT, current: true, inStanding: true, needsAcceptance: false };
  }
  const windowApplies = requiredVersion === CONTRACTOR_AGREEMENT_VERSION
    && version === CONTRACTOR_AGREEMENT_PRIOR_VERSION;
  if (windowApplies) {
    const window = agreementUpdateWindow(noticeSentAt);
    if (!window || nowMs(now) < Date.parse(window.windowEndsAt)) {
      return { ...base, ...(window || {}), state: AGREEMENT_STANDING.WINDOW, current: false, inStanding: true, needsAcceptance: true };
    }
    return { ...base, ...window, state: AGREEMENT_STANDING.OUTDATED, current: false, inStanding: false, needsAcceptance: true };
  }
  return { ...base, state: AGREEMENT_STANDING.OUTDATED, current: false, inStanding: false, needsAcceptance: true };
}

/**
 * Map<easerId, ISO time> of when each Easer was first emailed the update to
 * this version: the activity_logs rows api/assembler/update.js writes after the
 * email went out (metadata.sentAt, else the row's time). The first email starts
 * the 30 days; a later one never moves them. Easers never emailed are absent.
 * Throws on a failed read: a gate then keeps the prior version counting, and a
 * view says it could not check, never "not emailed".
 */
export async function loadAgreementUpdateNotices(sb, easerIds, { version = CONTRACTOR_AGREEMENT_VERSION } = {}) {
  const ids = [...new Set((easerIds || []).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  const { data, error } = await sb.from('activity_logs')
    .select('actor_id, created_at, metadata')
    .eq('event_type', AGREEMENT_UPDATE_NOTICE_EVENT)
    .in('actor_id', ids)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`Agreement update notices could not be read: ${error.message || error}`);
  for (const row of data || []) {
    if (!row?.actor_id || (row.metadata?.requiredVersion || null) !== version) continue;
    const sentAt = Date.parse(row.metadata?.sentAt || row.created_at || '');
    if (!Number.isFinite(sentAt)) continue;
    const held = out.get(row.actor_id);
    if (!held || sentAt < Date.parse(held)) out.set(row.actor_id, new Date(sentAt).toISOString());
  }
  return out;
}

/** One Easer's notice time for contractorAgreementStanding: ISO, null (never emailed), or undefined (could not be read). */
export async function loadAgreementUpdateNotice(sb, easerId) {
  try {
    return (await loadAgreementUpdateNotices(sb, [easerId])).get(easerId) || null;
  } catch (err) {
    console.error('[agreement] update notice read failed:', err?.message || err);
    return undefined;
  }
}

/** The owner's one-line reading of a standing (owner dashboard, Easer detail). */
export function agreementStandingLabel(standing = {}) {
  const version = standing.version || 'an earlier version';
  if (standing.state === AGREEMENT_STANDING.CURRENT) return 'Signed the current version';
  if (standing.state === AGREEMENT_STANDING.WINDOW) {
    if (standing.dueDate) return `Signed ${version}; emailed the update on ${longDate(Date.parse(standing.noticeSentAt))}; due by ${standing.dueDate}`;
    if (standing.noticeKnown) return `Signed ${version}; the update has not been emailed yet`;
    return `Signed ${version}; the update is not signed yet`;
  }
  if (standing.state === AGREEMENT_STANDING.OUTDATED) {
    return standing.dueDate
      ? `Signed ${version}; the update was due by ${standing.dueDate}`
      : `Signed ${version}; the update is not signed`;
  }
  return 'Not signed';
}

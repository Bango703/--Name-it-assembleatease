/**
 * Email preferences: who has turned which category of email off.
 *
 * One owner for every rule about consent to non-transactional email:
 *   - the categories a person can turn off, and their names on the page;
 *   - reading and writing a category opt-out (email_preferences, migration 147);
 *   - "stop all marketing email" (email_suppressions, migration 046), which
 *     every sender already honours through sendEmail();
 *   - what a spam complaint does: the address joins email_suppressions and
 *     every commercial category is turned off;
 *   - the fallback when migration 147 is not applied: a category opt-out is
 *     written as "stop all marketing email" instead, so an unsubscribe ALWAYS
 *     works.
 *
 *   - which category opt-out stops every marketing email to a kind of
 *     recipient (MARKETING_CATEGORY_BY_RECIPIENT): a customer who turns off
 *     Customer Updates, by the one-click link or the page, gets no marketing
 *     email from any sender (follow-ups, broadcasts, rebook invites,
 *     seasonal notes, win-backs). sendEmail() asks marketingCategoryOptOut().
 *
 * Readers: api/unsubscribe.js (a category link), api/email-preferences.js (the
 * preference page), api/webhooks/resend.js (complaints), api/_engagement.js
 * (every engagement send), api/_email.js (every marketing send).
 * Transactional email (booking, payment, receipts) is never affected by
 * anything here.
 */
import { normalizeEmail } from './_broadcast.js';

export const PREFERENCES_TABLE = 'email_preferences';
export const SUPPRESSIONS_TABLE = 'email_suppressions';

/**
 * The categories a person can turn off. commercial: CAN-SPAM commercial mail
 * (one-click unsubscribe, counts toward the marketing cap). The labels are the
 * words on the preference page.
 */
export const PREFERENCE_CATEGORIES = Object.freeze({
  customer_updates: Object.freeze({
    key: 'customer_updates', audience: 'customer', commercial: true,
    label: 'Project ideas and news',
    description: 'Seasonal project ideas, follow-ups after a job, and news from AssembleAtEase.',
  }),
  customer_reminders: Object.freeze({
    key: 'customer_reminders', audience: 'customer', commercial: false,
    label: 'AssembleCash reminders',
    description: 'A reminder before your AssembleCash expires.',
  }),
  easer_weekly: Object.freeze({
    key: 'easer_weekly', audience: 'easer', commercial: false,
    label: 'Weekly earnings note',
    description: 'Your week: earnings, payouts on the way and upcoming jobs.',
  }),
  easer_updates: Object.freeze({
    key: 'easer_updates', audience: 'easer', commercial: true,
    label: 'Easer Updates',
    description: 'Holiday schedules, milestones and news for Easers.',
  }),
});

export const CUSTOMER_PREFERENCE_CATEGORIES = Object.freeze(
  Object.values(PREFERENCE_CATEGORIES).filter(c => c.audience === 'customer').map(c => c.key));
export const COMMERCIAL_PREFERENCE_CATEGORIES = Object.freeze(
  Object.values(PREFERENCE_CATEGORIES).filter(c => c.commercial).map(c => c.key));

export const isPreferenceCategory = value => Object.hasOwn(PREFERENCE_CATEGORIES, String(value || ''));

/** The category whose opt-out stops every marketing email to this kind of recipient. */
export const MARKETING_CATEGORY_BY_RECIPIENT = Object.freeze({ customer: 'customer_updates', easer: 'easer_updates' });
export const marketingCategoryFor = recipientType => MARKETING_CATEGORY_BY_RECIPIENT[recipientType === 'easer' ? 'easer' : 'customer'];

export const PREFERENCE_SOURCES = Object.freeze(['preference_center', 'one_click', 'owner', 'complaint']);

/**
 * A query error that means the engagement schema (migration 147) is not in
 * the database: a missing table, view, function or column, as Postgres or
 * PostgREST words it.
 */
export function isEngagementSchemaMissing(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || error.details || '');
  return code === '42P01' || code === 'PGRST205' || code === '42883' || code === 'PGRST202'
    || code === '42703' || code === 'PGRST204'
    || /schema cache|could not find the (?:table|function|relation)|does not exist/i.test(message);
}

/**
 * The opt-outs of a set of addresses:
 *   { ok: true, available, optedOut: Map(email -> Set(category)), sources: Map(`${email}:${category}` -> source) }
 * available is false when migration 147 is not applied (nobody has a category
 * opt-out stored; email_suppressions still applies). { ok: false, error } when
 * the rows could not be read: callers refuse to send rather than guess.
 */
export async function loadPreferences(sb, emails = []) {
  const list = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
  const optedOut = new Map();
  const sources = new Map();
  for (let i = 0; i < list.length; i += 200) {
    const { data, error } = await sb.from(PREFERENCES_TABLE)
      .select('email, category, opted_out_at, source')
      .in('email', list.slice(i, i + 200));
    if (error) {
      if (isEngagementSchemaMissing(error)) return { ok: true, available: false, optedOut: new Map(), sources: new Map() };
      return { ok: false, error: 'Email preferences could not be read.' };
    }
    for (const row of data || []) {
      const email = normalizeEmail(row.email);
      if (!row.opted_out_at || !isPreferenceCategory(row.category)) continue;
      if (!optedOut.has(email)) optedOut.set(email, new Set());
      optedOut.get(email).add(row.category);
      sources.set(`${email}:${row.category}`, row.source || null);
    }
  }
  return { ok: true, available: true, optedOut, sources };
}

/** Whether an address has stopped all marketing email. Throws on a failed read. */
export async function isSuppressed(sb, email) {
  const { data, error } = await sb.from(SUPPRESSIONS_TABLE).select('email, reason').eq('email', normalizeEmail(email)).maybeSingle();
  if (error) throw new Error(`suppression lookup failed: ${error.message || error}`);
  return data ? { suppressed: true, reason: data.reason || null } : { suppressed: false, reason: null };
}

/**
 * One address's page state:
 *   { ok, available, suppressed, suppressedReason, categories: { [key]: { optedOut, source } } }
 */
export async function readPreferenceState(sb, email) {
  const address = normalizeEmail(email);
  try {
    const suppression = await isSuppressed(sb, address);
    const prefs = await loadPreferences(sb, [address]);
    if (!prefs.ok) return { ok: false, error: prefs.error };
    const mine = prefs.optedOut.get(address) || new Set();
    const categories = {};
    for (const key of Object.keys(PREFERENCE_CATEGORIES)) {
      categories[key] = { optedOut: mine.has(key), source: prefs.sources.get(`${address}:${key}`) || null };
    }
    return {
      ok: true, available: prefs.available, suppressed: suppression.suppressed,
      suppressedReason: suppression.reason, categories,
    };
  } catch (error) {
    console.error('[email-preferences] state read failed:', error?.message || error);
    return { ok: false, error: 'Your email preferences could not be read.' };
  }
}

/**
 * Whether an address turned off the marketing category of its recipient type
 * (sendEmail asks this for every marketing email):
 *   { ok: true, optedOut, category } or { ok: false, error } (the send is refused).
 * Before migration 147 nobody has a category opt-out (a category unsubscribe
 * then writes email_suppressions, which sendEmail reads first).
 */
export async function marketingCategoryOptOut(sb, email, recipientType = 'customer') {
  const category = marketingCategoryFor(recipientType);
  try {
    const { data, error } = await sb.from(PREFERENCES_TABLE).select('opted_out_at')
      .eq('email', normalizeEmail(email)).eq('category', category).maybeSingle();
    if (error) {
      if (isEngagementSchemaMissing(error)) return { ok: true, optedOut: false, category };
      return { ok: false, error: 'Could not verify the opt-out list. Nothing was sent.' };
    }
    return { ok: true, optedOut: Boolean(data?.opted_out_at), category };
  } catch (error) {
    console.error('[email-preferences] category opt-out read failed:', error?.message || error);
    return { ok: false, error: 'Could not verify the opt-out list. Nothing was sent.' };
  }
}

/** Stop all marketing email: email_suppressions, the list sendEmail() honours. */
export async function unsubscribeAll(sb, email, { source = 'one_click', reason = 'unsubscribe' } = {}) {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: 'No email address.' };
  // A complaint overwrites an earlier unsubscribe; nothing overwrites a complaint.
  const { error } = await sb.from(SUPPRESSIONS_TABLE)
    .upsert({ email: address, reason, source }, { onConflict: 'email', ignoreDuplicates: source !== 'complaint' });
  if (error) {
    console.error('[email-preferences] suppression write failed:', error.message || error);
    return { ok: false, error: 'The opt-out could not be saved.' };
  }
  // Best effort, as before: the opt-in list stops naming them.
  await sb.from('email_marketing_optins').delete().eq('email', address).then(() => {}, () => {});
  return { ok: true, scope: 'all' };
}

/**
 * Receive marketing email again (the preference page). Refused when the
 * address reported our mail as spam: that only changes by a reply to us.
 */
export async function resubscribeAll(sb, email) {
  const address = normalizeEmail(email);
  let state;
  try { state = await isSuppressed(sb, address); } catch { return { ok: false, error: 'Your email preferences could not be read.' }; }
  if (!state.suppressed) return { ok: true, scope: 'all' };
  if (state.reason === 'complaint') return { ok: false, complaint: true, error: 'To receive these emails again, reply to any email from us.' };
  const { error } = await sb.from(SUPPRESSIONS_TABLE).delete().eq('email', address);
  if (error) return { ok: false, error: 'The change could not be saved.' };
  return { ok: true, scope: 'all' };
}

/**
 * Turn one category off (optedOut true) or back on. Without migration 147 a
 * turn-off falls back to "stop all marketing email", so it always works, and
 * the answer says so (fallback: 'all'). A turn-on is refused when the row came
 * from a spam complaint.
 */
export async function setCategoryPreference(sb, email, category, optedOut, { source = 'preference_center', now = new Date() } = {}) {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: 'No email address.' };
  if (!isPreferenceCategory(category)) return { ok: false, error: 'Unknown email category.' };
  if (!PREFERENCE_SOURCES.includes(source)) return { ok: false, error: 'Unknown preference source.' };
  if (source !== 'complaint') {
    const { data, error: readError } = await sb.from(PREFERENCES_TABLE).select('source, opted_out_at')
      .eq('email', address).eq('category', category).maybeSingle();
    if (readError && !isEngagementSchemaMissing(readError)) return { ok: false, error: 'The change could not be saved.' };
    if (readError && !optedOut) return { ok: true, available: false, category, optedOut: false };
    if (!readError && data?.opted_out_at && data.source === 'complaint') {
      // A complaint is never overwritten: it stays off, and only a reply to us changes it.
      if (optedOut) return { ok: true, available: true, category, optedOut: true };
      return { ok: false, complaint: true, error: 'To receive these emails again, reply to any email from us.' };
    }
  }
  const row = { email: address, category, opted_out_at: optedOut ? new Date(now).toISOString() : null, source, updated_at: new Date(now).toISOString() };
  const { error } = await sb.from(PREFERENCES_TABLE).upsert(row, { onConflict: 'email,category' });
  if (error) {
    if (isEngagementSchemaMissing(error)) {
      if (!optedOut) return { ok: true, available: false, category, optedOut: false };
      const all = await unsubscribeAll(sb, address, { source: source === 'complaint' ? 'complaint' : 'one_click', reason: source === 'complaint' ? 'complaint' : 'unsubscribe' });
      return all.ok ? { ok: true, available: false, category, optedOut: true, fallback: 'all' } : all;
    }
    console.error('[email-preferences] preference write failed:', error.message || error);
    return { ok: false, error: 'The change could not be saved.' };
  }
  return { ok: true, available: true, category, optedOut: Boolean(optedOut) };
}

/**
 * A spam complaint (Resend email.complained): the address stops receiving all
 * marketing email and every commercial category is turned off. Idempotent.
 * { ok, suppressed, categories } or { ok: false, error } (the webhook answers
 * 503 so the provider retries).
 */
export async function suppressForComplaint(sb, email, { now = new Date() } = {}) {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: 'No recipient on the complaint.' };
  const all = await unsubscribeAll(sb, address, { source: 'complaint', reason: 'complaint' });
  if (!all.ok) return all;
  const at = new Date(now).toISOString();
  const rows = COMMERCIAL_PREFERENCE_CATEGORIES.map(category => ({ email: address, category, opted_out_at: at, source: 'complaint', updated_at: at }));
  const { error } = await sb.from(PREFERENCES_TABLE).upsert(rows, { onConflict: 'email,category' });
  if (error && !isEngagementSchemaMissing(error)) {
    console.error('[email-preferences] complaint categories write failed:', error.message || error);
    return { ok: false, error: 'The complaint opt-out could not be saved.' };
  }
  return { ok: true, suppressed: true, categories: error ? [] : [...COMMERCIAL_PREFERENCE_CATEGORIES] };
}

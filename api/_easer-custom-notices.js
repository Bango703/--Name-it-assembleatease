/**
 * Owner-written notices to Easers ("Write a notice", owner 2026-12-24).
 *
 * One owner for every rule about a notice the owner writes: what may be saved
 * (lengths, no emojis, the audience choice), what one Easer's email says, who
 * receives it, how a send is made idempotent, and when a notice can no longer
 * be changed. The owner endpoint (api/owner/easer-custom-notice.js) and the
 * panel (owner/assets/easer-notices.js) only act on what this file decides.
 *
 * Shared with the built-in notices (api/_easer-notices.js): the audience filter
 * (selectAudience: owner, demo, test, closed and email-less accounts are left
 * out and listed by name), the delivery read-back, the send engine and its
 * governor. A custom notice is one more notice to that engine: customNotice()
 * turns a stored row into the same shape as a registry entry.
 *
 * Idempotency: each email carries the durable key
 * `easer-notice:custom-<id>:<easerId>`. Every custom notice shares one
 * notification type (CUSTOM_EASER_NOTICE_TYPE), so "sent" is read back by that
 * key (deliveryKeyFor), never by type: one notice never marks an Easer as
 * having received another.
 *
 * Storage: public.easer_custom_notices (migration 154). Until 154 is recorded
 * in platform_schema_state nothing is read or written and every action answers
 * MIGRATION_154_REQUIRED. The built-in notices never depend on it.
 */
import { notificationDeliveryKey } from './_notification-policy.js';
import { loadDemoEaserIds } from './_demo-accounts.js';
import { greeting, p, esc } from './_email-layout.js';
import { EMAIL_SIGN_OFF_TEXT } from './_email.js';
import {
  CUSTOM_EASER_NOTICE_TYPE, CUSTOM_EASER_NOTICE_FOOTER, selectAudience, loadEaserProfiles, noticeNotificationKey,
} from './_easer-notices.js';

export const CUSTOM_NOTICE_MIGRATION = 154;
export const CUSTOM_NOTICE_TABLE = 'easer_custom_notices';
export const CUSTOM_NOTICE_COLUMNS = 'id, subject, body, audience, status, revision, created_at, updated_at, sent_started_at, sent_finished_at, sent_count, retrying_count, cannot_send_count, created_by';
export const CUSTOM_NOTICE_SUBJECT_MAX = 120;
export const CUSTOM_NOTICE_BODY_MAX = 5000;
export const CUSTOM_NOTICE_STATUSES = Object.freeze(['draft', 'sending', 'sent']);
export const MIGRATION_154_REQUIRED = 'MIGRATION_154_REQUIRED';
export const MIGRATION_154_MESSAGE = 'Writing a notice needs database migration 154. Run it, then try again. Nothing was saved.';
// The composer's line under the message, named from the one sign-off sendEmail adds.
export const CUSTOM_NOTICE_SIGNATURE = `Signed ${EMAIL_SIGN_OFF_TEXT.split('\n').pop()}.`;
export const CUSTOM_NOTICE_VOICE_WARNING = 'Notices are sent in the team\'s voice. Use we instead of I.';
export const CUSTOM_NOTICE_EMOJI_REFUSAL = 'Remove emojis before sending.';
export const CUSTOM_NOTICE_LOCKED = 'This notice was sent and cannot be changed. Write a new notice instead.';
export const CUSTOM_NOTICE_CHANGED_ELSEWHERE = 'This notice was changed in another window. Open it again to see the latest text. Nothing was saved.';

/** The audiences the owner may choose. The server decides who is in each. */
export const CUSTOM_NOTICE_AUDIENCES = Object.freeze([
  Object.freeze({
    key: 'active', label: 'Active Easers', statuses: Object.freeze(['active']),
    description: 'Active Easers with an email. Your own account, demo, test and closed accounts are left out.',
  }),
  Object.freeze({
    key: 'active_and_suspended', label: 'Active and suspended Easers', statuses: Object.freeze(['active', 'suspended']),
    description: 'Active and suspended Easers with an email. Your own account, demo, test and closed accounts are left out.',
  }),
]);
export const DEFAULT_CUSTOM_AUDIENCE = 'active';

export function findCustomAudience(key) {
  return CUSTOM_NOTICE_AUDIENCES.find(a => a.key === String(key || '')) || null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isCustomNoticeId = id => UUID.test(String(id || ''));

/** The notice key one stored row sends under (the middle of its notification key). */
export const customNoticeKey = id => `custom-${String(id).toLowerCase()}`;

/** Characters as Postgres char_length counts them (code points, not UTF-16 units). */
export const charCount = value => [...String(value ?? '')].length;

// Characters shown as emoji by default (Emoji_Presentation: faces, hearts,
// flags), keycaps and the emoji presentation selector. Symbols that are text
// unless that selector follows them (arrows, the warning sign, the telephone,
// (C), (R) and TM) are ordinary characters.
const EMOJI = /\p{Emoji_Presentation}|\u20E3|\uFE0F/u;
export const hasEmoji = value => EMOJI.test(String(value ?? ''));

// "I", "I'm", "I've", "I'll", "I'd" as a word (not "I-35"), or the founder's name.
// "I" also ends a sentence or a clause ("Ana and I."). "Phase I" still warns: a warning, not a refusal.
export const FOUNDER_VOICE = /(?:^|[^\w'’-])I(?:[\s.,;:!?)]|$|['’](?:m|ve|ll|d)\b)|\bTravis\b/;
/** A warning, never a refusal: the owner may still send. */
export function customNoticeVoiceWarning({ subject = '', body = '' } = {}) {
  return FOUNDER_VOICE.test(`${subject}\n${body}`) ? CUSTOM_NOTICE_VOICE_WARNING : null;
}

/**
 * The one normaliser for what the owner typed. The subject is one line; the
 * message keeps its line breaks (a blank line starts a new paragraph), loses
 * trailing spaces, control characters and blank lines at either end.
 */
export function normalizeCustomNotice(input = {}) {
  const controls = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
  const subject = String(input.subject ?? '').replace(/\r\n?|\n|\t/g, ' ').replace(controls, '').replace(/\s+/g, ' ').trim();
  const body = String(input.body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(controls, '')
    .replace(/[  ]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');
  const audience = input.audience == null || input.audience === '' ? DEFAULT_CUSTOM_AUDIENCE : String(input.audience);
  return { subject, body, audience };
}

const thousands = n => n.toLocaleString('en-US');

/** Every reason the notice cannot be saved or sent, in the owner's words: [{ field, message }]. */
export function customNoticeProblems({ subject, body, audience }) {
  const problems = [];
  const subjectLength = charCount(subject);
  const bodyLength = charCount(body);
  if (!subjectLength) problems.push({ field: 'subject', message: 'Write a subject.' });
  else if (subjectLength > CUSTOM_NOTICE_SUBJECT_MAX) problems.push({ field: 'subject', message: `The subject is ${thousands(subjectLength)} characters. Keep it to ${CUSTOM_NOTICE_SUBJECT_MAX} or fewer.` });
  if (!bodyLength) problems.push({ field: 'body', message: 'Write the message.' });
  else if (bodyLength > CUSTOM_NOTICE_BODY_MAX) problems.push({ field: 'body', message: `The message is ${thousands(bodyLength)} characters. Keep it to ${thousands(CUSTOM_NOTICE_BODY_MAX)} or fewer.` });
  if (hasEmoji(subject) || hasEmoji(body)) problems.push({ field: hasEmoji(subject) ? 'subject' : 'body', message: CUSTOM_NOTICE_EMOJI_REFUSAL });
  if (!findCustomAudience(audience)) problems.push({ field: 'audience', message: 'Choose Active Easers or Active and suspended Easers.' });
  return problems;
}

/** The message as paragraphs: a blank line starts one, a single line break stays a break. */
export function customNoticeParagraphs(body) {
  return String(body || '').split(/\n[  ]*\n+/).map(s => s.replace(/^\n+|\n+$/g, '')).filter(s => s.trim());
}

/**
 * The inbox preview line: the start of the first paragraph, cut at a word.
 * Escaped by renderEmailDocument.
 */
export function customNoticePreheader(body) {
  const first = (customNoticeParagraphs(body)[0] || '').replace(/\s+/g, ' ').trim();
  if (first.length <= 110) return first;
  const cut = first.slice(0, 108);
  const space = cut.lastIndexOf(' ');
  return `${(space > 60 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

/**
 * One Easer's email body: "Hi <first name>," (or "Hi there,"), then the
 * owner's paragraphs, every character escaped. A web address stays text: no
 * link is built from what the owner typed. The sign-off is not written here:
 * renderEmailDocument leaves the slot and sendEmail fills it once, in the html
 * and in the plain-text copy.
 */
export function buildCustomNoticeBody(row, recipient) {
  return [
    greeting(recipient?.firstName || 'there'),
    ...customNoticeParagraphs(row.body).map(par => p(esc(par).replace(/\n/g, '<br>'))),
  ].join('');
}

/**
 * A stored row as a notice the shared engine (api/owner/easer-notices.js)
 * can preview, test and send: the same fields a registry entry carries, with
 * no send window, the custom footer, and deliveries read by key.
 */
export function customNotice(row, deps = {}) {
  const key = customNoticeKey(row.id);
  const audience = findCustomAudience(row.audience);
  return Object.freeze({
    key,
    id: row.id,
    custom: true,
    title: row.subject,
    notificationType: CUSTOM_EASER_NOTICE_TYPE,
    subject: row.subject,
    preheader: customNoticePreheader(row.body),
    audienceLabel: audience ? audience.description : 'An audience that is no longer offered.',
    footerNote: CUSTOM_EASER_NOTICE_FOOTER,
    loadAudience: sb => loadCustomNoticeAudience(sb, row.audience, deps),
    buildBody: recipient => buildCustomNoticeBody(row, recipient),
    deliveryKeyFor: easerId => customNoticeDeliveryKey(row.id, easerId),
  });
}

/** The key notification_log stores for this notice to this Easer (sendEmail computes the same). */
export function customNoticeDeliveryKey(noticeId, easerId) {
  return notificationDeliveryKey('email', `user:${easerId}`, noticeNotificationKey(customNoticeKey(noticeId), easerId));
}

/** Who is in an audience, through the one filter the built-in notices use. Never throws. */
export async function loadCustomNoticeAudience(sb, audienceKey, deps = {}) {
  const audience = findCustomAudience(audienceKey);
  if (!audience) return { ok: false, error: 'This notice\'s audience is no longer offered.' };
  try {
    const demoIds = await (deps.loadDemoEaserIds || loadDemoEaserIds)(sb);
    const { data, error } = await loadEaserProfiles(sb, 'id, full_name, email, status, is_owner, account_closure_status',
      q => q.in('status', [...audience.statuses]));
    if (error) return { ok: false, error: 'The Easer list could not be read.' };
    return { ok: true, ...selectAudience(data, { demoIds }) };
  } catch (error) {
    console.error('[easer-custom-notices] audience failed:', error?.message || error);
    return { ok: false, error: 'The audience for this notice could not be worked out.' };
  }
}

/* ---------- storage ---------- */

/**
 * Whether migration 154 is recorded. { ready: true } | { ready: false } |
 * { ready: null, error } when it could not be checked (never guessed).
 */
export async function customNoticesReady(sb) {
  try {
    const { data, error } = await sb.from('platform_schema_state')
      .select('migration_number').eq('migration_number', CUSTOM_NOTICE_MIGRATION).maybeSingle();
    if (error) return { ready: null, error: 'Whether the notice table exists could not be checked. Try again in a few minutes. Nothing was saved.' };
    return { ready: !!data };
  } catch {
    return { ready: null, error: 'Whether the notice table exists could not be checked. Try again in a few minutes. Nothing was saved.' };
  }
}

export async function listCustomNotices(sb, { limit = 50 } = {}) {
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE).select(CUSTOM_NOTICE_COLUMNS)
    .order('created_at', { ascending: false }).limit(limit);
  if (error) return { ok: false, error: 'The notices could not be read.' };
  return { ok: true, rows: data || [] };
}

export async function readCustomNotice(sb, id) {
  if (!isCustomNoticeId(id)) return { ok: false, status: 404, error: 'That notice was not found.' };
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE).select(CUSTOM_NOTICE_COLUMNS).eq('id', id).maybeSingle();
  if (error) return { ok: false, status: 503, error: 'The notice could not be read.' };
  if (!data) return { ok: false, status: 404, error: 'That notice was not found.' };
  return { ok: true, row: data };
}

/**
 * Saves a draft. A new notice is inserted; an existing one is changed only
 * while it is still a draft (the status filter makes that one atomic step, so
 * a send that started meanwhile is never edited underneath).
 */
export async function saveCustomNotice(sb, { id = null, subject, body, audience }, { now = new Date() } = {}) {
  const at = now.toISOString();
  if (!id) {
    const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE)
      .insert({ subject, body, audience, status: 'draft', revision: 1, created_at: at, updated_at: at, created_by: 'owner' })
      .select(CUSTOM_NOTICE_COLUMNS).single();
    if (error || !data) return { ok: false, status: 503, error: 'The notice could not be saved. Try again.' };
    return { ok: true, row: data };
  }
  const current = await readCustomNotice(sb, id);
  if (!current.ok) return current;
  if (current.row.status !== 'draft') return { ok: false, status: 409, error: CUSTOM_NOTICE_LOCKED, row: current.row };
  const revision = Number(current.row.revision) || 1;
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE)
    .update({ subject, body, audience, updated_at: at, revision: revision + 1 })
    .eq('id', id).eq('status', 'draft').eq('revision', revision)
    .select(CUSTOM_NOTICE_COLUMNS);
  if (error) return { ok: false, status: 503, error: 'The notice could not be saved. Try again.' };
  if (!data || !data.length) {
    const again = await readCustomNotice(sb, id);
    if (again.ok && again.row.status === 'draft') return { ok: false, status: 409, error: CUSTOM_NOTICE_CHANGED_ELSEWHERE, row: again.row };
    return { ok: false, status: 409, error: CUSTOM_NOTICE_LOCKED, row: again.ok ? again.row : null };
  }
  return { ok: true, row: data[0] };
}

const sameText = (a, b) => a.subject === b.subject && a.body === b.body && a.audience === b.audience;

/**
 * A press claims the notice: draft -> sending, only if the text is still the
 * revision the press read (a save from another window bumps it). Returns
 * { ok, row, moved } with the row as it now stands; { ok:false, changed:true }
 * when the stored text is no longer what the press read.
 */
export async function markCustomNoticeSending(sb, row, { now = new Date() } = {}) {
  if (row.status !== 'draft') return { ok: true, row, moved: false };
  const at = now.toISOString();
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE)
    .update({ status: 'sending', sent_started_at: at, updated_at: at })
    .eq('id', row.id).eq('status', 'draft').eq('revision', Number(row.revision) || 1)
    .select(CUSTOM_NOTICE_COLUMNS);
  if (error) return { ok: false, error: 'The notice could not be marked as sending, so nothing was sent. Try again.' };
  if (data && data.length) return { ok: true, row: data[0], moved: true };
  const fresh = await readCustomNotice(sb, row.id);
  if (!fresh.ok) return { ok: false, error: fresh.error };
  // Another window saved new text, or claimed the send with different text.
  if (fresh.row.status === 'draft' || !sameText(fresh.row, row)) return { ok: false, changed: true, row: fresh.row };
  return { ok: true, row: fresh.row, moved: false };
}

/**
 * A press that claimed the notice and then reached nobody (the day's email
 * count unreadable, the 24-hour limit already reached) hands it back as the
 * draft it was, so it stays editable and is not listed as started.
 */
export async function releaseCustomNoticeClaim(sb, claimed, previous) {
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE)
    .update({ status: 'draft', sent_started_at: null, updated_at: previous.updated_at })
    .eq('id', claimed.id).eq('status', 'sending').eq('updated_at', claimed.updated_at)
    .select(CUSTOM_NOTICE_COLUMNS);
  if (error || !data || !data.length) return { ok: false, row: claimed };
  return { ok: true, row: data[0] };
}

/**
 * The figures as notification_log reads them back, and "sent" once nobody in
 * the audience is waiting. The three counts never overlap: sent (accepted),
 * cannot send (refused for good) and retrying (failed, retry queued).
 * Called after every press and whenever a "sending" notice is read, so a
 * retry that finishes later, or a press cut off before it recorded anything,
 * closes the notice without the owner doing anything.
 */
export async function recordCustomNoticeProgress(sb, row, { sentCount, notSendableCount, retryingCount, pendingCount }, { now = new Date() } = {}) {
  const at = now.toISOString();
  const done = pendingCount === 0;
  const patch = {
    sent_count: sentCount, cannot_send_count: notSendableCount, retrying_count: retryingCount, updated_at: at,
    ...(done ? { status: 'sent', sent_finished_at: row.sent_finished_at || at } : {}),
  };
  const { data, error } = await sb.from(CUSTOM_NOTICE_TABLE).update(patch).eq('id', row.id).in('status', ['sending', 'sent'])
    .select(CUSTOM_NOTICE_COLUMNS);
  if (error || !data || !data.length) return { ok: false, row };
  return { ok: true, row: data[0] };
}

/** Whether the stored figures already say what the read-back says. */
export function customNoticeProgressCurrent(row, live) {
  return row.sent_count === live.sentCount && row.cannot_send_count === live.notSendableCount
    && row.retrying_count === live.retryingCount && !(live.pendingCount === 0 && row.status !== 'sent');
}

/**
 * The status the owner sees, decided here. live is the read-back
 * ({ pendingCount, retryingCount }) when it was read; without it a started
 * notice is described by its stored figures only.
 */
export function customNoticeProgress(row, live = null) {
  if (row.status === 'draft') return 'draft';
  if (row.status === 'sent') return 'sent';
  if (live && live.pendingCount > 0 && live.retryingCount === live.pendingCount) return 'retrying';
  return (row.sent_count || 0) > 0 ? 'partly_sent' : 'not_sent';
}

/** One history row for the owner: what was written, to whom, and the figures as last read back. */
export function customNoticeSummary(row, live = null) {
  const audience = findCustomAudience(row.audience);
  return {
    id: row.id,
    subject: row.subject,
    audience: row.audience,
    audienceLabel: audience ? audience.label : row.audience,
    status: row.status,
    progress: customNoticeProgress(row, live),
    revision: Number(row.revision) || 1,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    sentStartedAt: row.sent_started_at || null,
    sentFinishedAt: row.sent_finished_at || null,
    // Counts are recorded only by a press; a draft has none, so none are shown.
    sentCount: row.status === 'draft' ? null : (row.sent_count ?? null),
    retryingCount: row.status === 'draft' ? null : (row.retrying_count ?? null),
    cannotSendCount: row.status === 'draft' ? null : (row.cannot_send_count ?? null),
  };
}

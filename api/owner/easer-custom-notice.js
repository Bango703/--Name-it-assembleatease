import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { createNoticeEngine } from './easer-notices.js';
import {
  CUSTOM_NOTICE_AUDIENCES, CUSTOM_NOTICE_SUBJECT_MAX, CUSTOM_NOTICE_BODY_MAX, CUSTOM_NOTICE_SIGNATURE,
  MIGRATION_154_REQUIRED, MIGRATION_154_MESSAGE, DEFAULT_CUSTOM_AUDIENCE, CUSTOM_NOTICE_LOCKED,
  customNotice, customNoticeProblems, customNoticeSummary, customNoticeVoiceWarning, normalizeCustomNotice,
  findCustomAudience, loadCustomNoticeAudience, customNoticesReady, listCustomNotices, readCustomNotice,
  saveCustomNotice, markCustomNoticeSending, releaseCustomNoticeClaim, recordCustomNoticeProgress, customNoticeProgressCurrent,
} from '../_easer-custom-notices.js';

const ROUTE = '/api/owner/easer-custom-notice';
const ALREADY_SENT = 'This notice was already sent. Write a new notice to reach more Easers.';
const CHANGED = 'This notice was changed in another window. Review it and press Send again. Nothing was sent.';

/**
 * Notices the owner writes to Easers. Rules: api/_easer-custom-notices.js.
 * Sends go through the same engine as the built-in notices (api/owner/easer-notices.js).
 *
 * GET  /api/owner/easer-custom-notice                     the limits, the audiences and every notice, newest first
 * GET  /api/owner/easer-custom-notice?id=<id>              one notice: its text, status and live audience figures
 * GET  /api/owner/easer-custom-notice?audience=<key>       who an unsaved notice would reach, and who is left out
 * POST { action:'save', id?, subject, body, audience }     a new draft, or changes to a draft
 * POST { action:'preview', id }                            the email one real Easer would get (first name only)
 * POST { action:'test', id }                               a copy to the owner's address only
 * POST { action:'send', id, confirmCount, confirmUpdatedAt }
 *                                                          everyone not yet sent; confirmCount is the number the owner confirmed
 *
 * Before migration 154 every request answers 409 MIGRATION_154_REQUIRED.
 */
export function createOwnerEaserCustomNoticeHandler({ getSb = getSupabase, verify = verifyOwner, now = () => new Date(), audienceDeps = {}, ...deps } = {}) {
  const engine = createNoticeEngine({ ...deps, now, audienceDeps });

  const config = () => ({
    subjectMax: CUSTOM_NOTICE_SUBJECT_MAX,
    bodyMax: CUSTOM_NOTICE_BODY_MAX,
    signature: CUSTOM_NOTICE_SIGNATURE,
    defaultAudience: DEFAULT_CUSTOM_AUDIENCE,
    audiences: CUSTOM_NOTICE_AUDIENCES.map(a => ({ key: a.key, label: a.label, description: a.description })),
  });

  /**
   * A notice still sending, brought up to date with what notification_log says
   * now: the figures are refreshed and, once nobody is waiting, it is closed.
   * A retry that went out after the press, or a press cut off before it
   * recorded anything, needs nothing from the owner. Returns { row, state }.
   */
  async function reconcile(sb, row, state = null) {
    if (row.status !== 'sending') return { row, state };
    const live = state || engine.publicState(await engine.noticeState(sb, customNotice(row, audienceDeps)));
    if (live.status === 'unavailable' || customNoticeProgressCurrent(row, live)) return { row, state: live };
    const progress = await recordCustomNoticeProgress(sb, row, live, { now: now() });
    if (!progress.ok) console.error('[owner-easer-custom-notice] progress not recorded for', row.id);
    return { row: progress.row, state: live };
  }

  /** One notice for the owner: the stored text, its history figures and the live audience state. */
  async function detail(sb, input, known = null) {
    const notice = customNotice(input, audienceDeps);
    const fresh = await reconcile(sb, input, known || engine.publicState(await engine.noticeState(sb, notice)));
    const row = fresh.row;
    const state = fresh.state;
    const live = state && state.status !== 'unavailable' ? state : null;
    // A notice that reached everyone is closed: Easers who join later are not "waiting" for it.
    const closed = row.status === 'sent';
    return {
      ...customNoticeSummary(row, live),
      body: row.body,
      editable: row.status === 'draft',
      lockedReason: row.status === 'draft' ? null : CUSTOM_NOTICE_LOCKED,
      voiceWarning: customNoticeVoiceWarning(row),
      audienceDescription: notice.audienceLabel,
      state: closed ? { ...state, canSend: false, sendRefusal: ALREADY_SENT, pending: [], pendingCount: 0, thisPressCount: 0 } : state,
    };
  }

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!verify(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = getSb();

    const ready = await customNoticesReady(sb);
    if (ready.ready === null) return res.status(503).json({ error: ready.error });
    if (!ready.ready) return res.status(409).json({ error: MIGRATION_154_MESSAGE, code: MIGRATION_154_REQUIRED });

    if (req.method === 'GET') {
      const id = req.query?.id;
      if (id) {
        const found = await readCustomNotice(sb, String(id));
        if (!found.ok) return res.status(found.status).json({ error: found.error });
        return res.status(200).json({ ok: true, notice: await detail(sb, found.row) });
      }
      const audienceKey = req.query?.audience;
      if (audienceKey) {
        if (!findCustomAudience(audienceKey)) return res.status(400).json({ error: 'Choose Active Easers or Active and suspended Easers.' });
        const audience = await loadCustomNoticeAudience(sb, String(audienceKey), audienceDeps);
        if (!audience.ok) return res.status(503).json({ error: audience.error });
        const list = audience.recipients.map(r => ({ id: r.id, name: r.name }));
        return res.status(200).json({ ok: true, audience: { key: String(audienceKey), audience: list, audienceCount: list.length, excluded: audience.excluded } });
      }
      const listed = await listCustomNotices(sb);
      if (!listed.ok) return res.status(503).json({ error: listed.error });
      // Notices still sending are read back and brought up to date; the rest are final or drafts.
      const notices = [];
      for (const listedRow of listed.rows) {
        if (listedRow.status !== 'sending') { notices.push(customNoticeSummary(listedRow)); continue; }
        const fresh = await reconcile(sb, listedRow);
        notices.push(customNoticeSummary(fresh.row, fresh.state && fresh.state.status !== 'unavailable' ? fresh.state : null));
      }
      return res.status(200).json({ ok: true, ...config(), notices });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const action = String(req.body?.action || '');
    const clock = now();

    if (action === 'save') {
      const value = normalizeCustomNotice(req.body || {});
      const problems = customNoticeProblems(value);
      if (problems.length) return res.status(400).json({ error: problems.map(x => x.message).join(' '), problems });
      const saved = await saveCustomNotice(sb, { id: req.body?.id || null, ...value }, { now: clock });
      if (!saved.ok) return res.status(saved.status).json({ error: saved.error, ...(saved.row ? { notice: await detail(sb, saved.row) } : {}) });
      return res.status(200).json({ ok: true, message: 'Draft saved.', notice: await detail(sb, saved.row) });
    }

    if (!['preview', 'test', 'send'].includes(action)) return res.status(400).json({ error: 'Unknown action.' });
    const found = await readCustomNotice(sb, String(req.body?.id || ''));
    if (!found.ok) return res.status(found.status).json({ error: found.status === 404 ? 'Save the notice first.' : found.error });
    let row = found.row;
    const problems = customNoticeProblems(row);
    if (problems.length) return res.status(400).json({ error: problems.map(x => x.message).join(' '), problems });

    if (action === 'preview') {
      const out = await engine.preview(sb, customNotice(row, audienceDeps));
      return res.status(out.status).json(out.body);
    }
    if (action === 'test') {
      const out = await engine.test(sb, customNotice(row, audienceDeps));
      return res.status(out.status).json(out.body);
    }

    // send
    if (row.status === 'sent') return res.status(409).json({ error: ALREADY_SENT, notice: await detail(sb, row) });
    const confirmedAt = req.body?.confirmUpdatedAt;
    if (row.status === 'draft' && confirmedAt && String(confirmedAt) !== String(row.updated_at)) {
      return res.status(409).json({ error: CHANGED, notice: await detail(sb, row) });
    }
    // The draft as this press read it, so a press that reaches nobody hands it back unchanged.
    const before = row;
    let claimed = false;
    const release = async () => {
      if (!claimed) return;
      const back = await releaseCustomNoticeClaim(sb, row, before);
      if (!back.ok) console.error('[owner-easer-custom-notice] claim not released for', row.id);
      row = back.row;
      claimed = false;
    };
    const out = await engine.sendNotice(sb, customNotice(row, audienceDeps), req.body?.confirmCount, {
      route: ROUTE,
      beforeSend: async () => {
        const marked = await markCustomNoticeSending(sb, row, { now: clock });
        if (marked.changed) return { ok: false, status: 409, error: CHANGED };
        if (!marked.ok) return { ok: false, status: 503, error: marked.error };
        if (marked.row.status === 'sent') return { ok: false, status: 409, error: ALREADY_SENT };
        row = marked.row;
        claimed = marked.moved;
        // The emails are built from the row as claimed, so what is stored is what goes out.
        return { ok: true, notice: customNotice(row, audienceDeps) };
      },
      afterSend: async ({ summary, after }) => {
        const reached = summary.sent + summary.alreadySent + summary.notSendable + summary.failed + summary.queued + summary.inProgress + summary.notReached;
        if (!reached) {
          await release();
          return { custom: await detail(sb, row) };
        }
        claimed = false;
        if (after.status === 'unavailable') return { custom: await detail(sb, row) };
        const progress = await recordCustomNoticeProgress(sb, row, after, { now: now() });
        if (!progress.ok) console.error('[owner-easer-custom-notice] progress not recorded for', row.id);
        row = progress.row;
        return { custom: await detail(sb, row, after) };
      },
    });
    if (out.status !== 200) {
      // Refused after the claim (the day's email count unreadable): nothing went out.
      await release();
      const fresh = await readCustomNotice(sb, row.id);
      return res.status(out.status).json({ ...out.body, custom: fresh.ok ? await detail(sb, fresh.row) : undefined });
    }
    return res.status(200).json(out.body);
  };
}

export default createOwnerEaserCustomNoticeHandler();

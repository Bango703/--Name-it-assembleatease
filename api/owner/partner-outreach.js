import { getSupabase } from '../_supabase.js';
import { verifyOwner, ownerEmail } from '../_email.js';
import { mailboxConfig, sendOutreachEmail, newMessageId } from '../_outreach-mailbox.js';
import { readAllRows } from '../_paged-read.js';
import { formatEmailBody } from '../_outreach-writer.js';
import { OUTREACH_STATES, dailySendCap, chicagoDayStartIso, isSendingWindow, outreachSignature } from '../_outreach-facts.js';

/**
 * GET  /api/owner/partner-outreach          what the marketing team is doing
 * GET  /api/owner/partner-outreach?partner= one partner's emails, both ways
 * POST /api/owner/partner-outreach          { action: 'pause' | 'resume' | 'test' }
 *
 * 'test' sends one real email from the outreach mailbox to the owner, never to
 * a partner (owner, 2026-12-03: "can we try one now ... to insure it works"):
 * the first written intro if there is one, so the owner reads what partners
 * will get. No partner, draft or count changes.
 *
 * Every number here is the length of a list or a count the server made; the
 * panel draws it and decides nothing.
 */
const TEST_SAMPLE = 'Hi,\nThis is a test from the AssembleAtEase partner outreach mailbox. When this arrives, sending works. The first written partner email will appear here once research has found one.';

export function createPartnerOutreachHandler({ supabase = getSupabase, authorize = verifyOwner, mailbox = () => mailboxConfig(), send = sendOutreachEmail, now = () => Date.now() } = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!authorize(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = supabase();

    if (req.method === 'POST' && req.body?.action === 'test') {
      const config = mailbox();
      if (!config) return res.status(409).json({ error: 'The outreach mailbox is not set up in Vercel yet.' });
      const { data: drafts } = await sb.from('partner_outreach_messages').select('subject, body')
        .eq('direction', 'out').eq('step', 'intro').eq('status', 'draft').order('created_at', { ascending: true }).limit(1);
      const draft = drafts?.[0];
      const to = ownerEmail();
      try {
        await send(config, {
          to,
          subject: `[Test] ${draft?.subject || 'Partner outreach mailbox'}`,
          text: draft ? formatEmailBody(draft.body) : `${TEST_SAMPLE}\n${outreachSignature()}`,
          messageId: newMessageId(config.domain),
        });
      } catch (error) {
        // The mail server's own words, so the owner knows what to fix.
        return res.status(502).json({ error: `The mail server refused the test: ${String(error?.response || error?.message || error).slice(0, 200)}` });
      }
      return res.status(200).json({ ok: true, to, from: config.email, usedDraft: Boolean(draft) });
    }

    if (req.method === 'POST') {
      const action = req.body?.action;
      if (!['pause', 'resume'].includes(action)) return res.status(400).json({ error: 'Choose pause, resume or test.' });
      const at = new Date(now()).toISOString();
      const { error } = await sb.from('partner_outreach_control')
        .update({ paused: action === 'pause', paused_at: action === 'pause' ? at : null, updated_at: at }).eq('id', 1);
      if (error) return res.status(503).json({ error: 'Outreach could not be updated. Run migration 136 if it is missing.' });
      return res.status(200).json({ ok: true, paused: action === 'pause' });
    }
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed' }); }

    const partnerId = String(req.query?.partner || '').trim();
    if (partnerId) {
      const { data, error } = await sb.from('partner_outreach_messages')
        .select('id, direction, step, status, subject, body, classification, to_email, from_email, sent_at, received_at, send_after, error, created_at')
        .eq('partner_id', partnerId).order('created_at', { ascending: true });
      if (error) return res.status(503).json({ error: 'Emails could not be read.' });
      return res.status(200).json({ messages: data || [] });
    }

    const { data: control, error: controlError } = await sb.from('partner_outreach_control').select('*').eq('id', 1).maybeSingle();
    if (controlError) return res.status(200).json({ ready: false, setup: 'Run migration 136 in Supabase, then refresh.' });

    const [leadsRes, recentRes, todayRes] = await Promise.all([
      readAllRows(() => sb.from('partner_leads').select('id, name, kind, city, stage, outreach_state, email, contact_name, next_touch_at, last_reply_at, outreach_error').order('id', { ascending: true })),
      sb.from('partner_outreach_messages')
        .select('id, partner_id, direction, step, status, subject, body, classification, sent_at, received_at, send_after, created_at, error')
        .in('status', ['sent', 'received', 'failed']).order('created_at', { ascending: false }).limit(40),
      sb.from('partner_outreach_messages').select('id', { count: 'exact', head: true })
        .eq('direction', 'out').in('step', ['intro', 'follow_up_1', 'follow_up_2']).eq('status', 'sent').gte('sent_at', chicagoDayStartIso(now())),
    ]);
    if (leadsRes.error || recentRes.error || todayRes.error) return res.status(503).json({ error: 'Outreach could not be read.' });

    const leads = leadsRes.data || [];
    const names = new Map(leads.map(l => [l.id, l.name]));
    const counts = Object.fromEntries(OUTREACH_STATES.map(s => [s, 0]));
    for (const lead of leads) counts[lead.outreach_state] = (counts[lead.outreach_state] || 0) + 1;
    const { data: waiting, error: waitingError } = await sb.from('partner_outreach_messages')
      .select('partner_id').eq('direction', 'out').eq('step', 'intro').eq('status', 'draft');
    if (waitingError) return res.status(503).json({ error: 'Outreach could not be read.' });

    const needsYou = leads.filter(l => l.outreach_state === 'replied' && l.stage === 'interested')
      .map(l => ({ id: l.id, name: l.name, kind: l.kind, city: l.city, lastReplyAt: l.last_reply_at }));
    const config = mailbox();
    return res.status(200).json({
      ready: true,
      // Configured is not the same as working: signed in only once the inbox
      // job has signed in to send and read (it then records the inbox position).
      mailbox: config ? { connected: true, signedIn: control?.imap_uid_validity != null, address: config.email } : { connected: false, signedIn: false },
      paused: Boolean(control?.paused),
      sendingWindow: isSendingWindow(now()),
      today: { sent: todayRes.count || 0, cap: dailySendCap(control?.first_sent_at, now()) },
      counts,
      introsWaiting: (waiting || []).length,
      needsYou,
      recent: (recentRes.data || []).map(m => ({ ...m, partnerName: names.get(m.partner_id) || 'Partner' })),
    });
  };
}

export default createPartnerOutreachHandler();

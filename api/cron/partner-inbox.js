import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { logCron } from './_cron-logger.js';
import { outreachClient } from '../_outreach-ai.js';
import { decideInbound, matchPartner, INBOX_ACTIONS } from '../_outreach-inbox.js';
import { mailboxConfig, readNewMail, sendOutreachEmail, newMessageId, verifySmtp, saveSentCopies } from '../_outreach-mailbox.js';
import { formatEmailBody } from '../_outreach-writer.js';
import { outreachSignature } from '../_outreach-facts.js';
import { readAllRows } from '../_paged-read.js';
import { checkContactBlock, recordBlockedAttempt } from '../_contact-blocks.js';

/**
 * GET /api/cron/partner-inbox — every 10 minutes.
 *
 * The inbound side of the partner marketing team. Reads the outreach mailbox,
 * matches each answer to the partner it came from, and acts on it (the action
 * table is INBOX_ACTIONS in _outreach-inbox.js): stops the follow-ups, answers
 * interested partners with their booking link, honours "no" at once, marks
 * bounces, and emails the owner only when a person is needed.
 *
 * Mail that is not from a partner we wrote to is left untouched.
 */
const TIME_BUDGET_MS = 240_000;
// How far back the Sent folder is kept complete.
export const SENT_COPY_DAYS = 30;

/**
 * Keep the mailbox's Sent folder holding every outreach email we sent, so the
 * owner sees them in IONOS like any other sent mail (2026-12-04: none were
 * there; SMTP saves no copy). Each email is rebuilt with the exact text that
 * went out: intros and follow-ups through formatEmailBody, as the sender does;
 * replies as stored. Anything already in the folder is left alone.
 */
export async function syncSentFolder({ sb, config, saveSent = saveSentCopies, now = () => Date.now() }) {
  const since = new Date(now() - SENT_COPY_DAYS * 86400000).toISOString();
  const { data, error } = await sb.from('partner_outreach_messages')
    .select('message_id, step, to_email, subject, body, in_reply_to, sent_at')
    .eq('direction', 'out').eq('status', 'sent').not('message_id', 'is', null).gte('sent_at', since)
    .order('sent_at', { ascending: true }).limit(500);
  if (error) throw error;
  const messages = (data || []).map(row => ({
    messageId: row.message_id,
    to: row.to_email,
    subject: row.subject,
    text: row.step === 'reply' ? row.body : formatEmailBody(row.body),
    inReplyTo: row.in_reply_to,
    sentAt: row.sent_at,
  }));
  if (!messages.length) return { saved: 0, alreadyThere: 0, folder: null };
  const result = await saveSent(config, messages);
  return { saved: result.saved.length, alreadyThere: result.alreadyThere, folder: result.folder };
}

function missingTable(error) {
  return /partner_outreach|outreach_state|does not exist|PGRST20[45]|42P01|42703/i.test(`${error?.code || ''} ${error?.message || ''}`);
}

export function createPartnerInbox({
  getSb = getSupabase,
  client = () => outreachClient(),
  mailbox = () => mailboxConfig(),
  read = readNewMail,
  verify = verifySmtp,
  send = sendOutreachEmail,
  saveSent = saveSentCopies,
  notify = (message) => sendEmail(message),
  log = logCron,
  now = () => Date.now(),
  checkBlock = defaultCheckBlock,
} = {}) {
  return async function handler(req, res) {
    if (!process.env.CRON_SECRET || req.headers?.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const started = now();
    const config = mailbox();
    if (!config) return res.status(200).json({ ok: true, mailboxConnected: false });
    const sb = getSb();
    const summary = { read: 0, matched: 0, replied: 0, ownerAlerts: 0, sentCopies: 0, errors: [] };
    try {
      const { data: control, error: controlError } = await sb.from('partner_outreach_control').select('*').eq('id', 1).maybeSingle();
      if (controlError) {
        if (missingTable(controlError)) return res.status(200).json({ ok: true, ready: false, reason: 'migration_136_missing' });
        throw controlError;
      }

      // The first time the mailbox is used, prove sending works too (a sign-in,
      // no email). The panel calls the mailbox signed in only after this run
      // records the inbox position, so it never claims what was not checked.
      let stage = 'reading the inbox';
      if (control?.imap_uid_validity == null) {
        stage = 'signing in to send';
        await verify(config);
        stage = 'reading the inbox';
      }
      let mail;
      try {
        mail = await read(config, { uidValidity: control?.imap_uid_validity ?? null, lastUid: control?.imap_last_uid ?? null });
      } catch (error) {
        error.stage = stage;
        throw error;
      }
      summary.read = mail.messages.length;

      if (mail.messages.length) {
        const { data: ours, error: oursError } = await readAllRows(() => sb.from('partner_outreach_messages').select('message_id, partner_id')
          .eq('direction', 'out').not('message_id', 'is', null).order('id', { ascending: true }));
        if (oursError) throw oursError;
        const byMessageId = new Map((ours || []).map(r => [r.message_id, r.partner_id]));
        const contactedIds = [...new Set((ours || []).map(r => r.partner_id))];
        const { data: contacted, error: contactedError } = contactedIds.length
          ? await sb.from('partner_leads').select('*').in('id', contactedIds) : { data: [], error: null };
        if (contactedError) throw contactedError;
        const partners = new Map((contacted || []).map(p => [p.id, p]));
        const byEmail = new Map((contacted || []).filter(p => p.email).map(p => [String(p.email).toLowerCase(), p.id]));
        const ai = client();

        for (const inbound of mail.messages) {
          if (now() - started > TIME_BUDGET_MS) break;
          const partnerId = matchPartner(inbound, { byMessageId, byEmail });
          if (!partnerId || !partners.has(partnerId)) continue;
          summary.matched += 1;
          if (inbound.messageId) {
            const { data: seen } = await sb.from('partner_outreach_messages').select('id').eq('message_id', inbound.messageId).maybeSingle();
            if (seen) continue;
          }
          try {
            const outcome = await handleInbound({ sb, ai, config, send, notify, control, partner: partners.get(partnerId), inbound, now, checkBlock });
            if (outcome.replied) summary.replied += 1;
            if (outcome.alerted) summary.ownerAlerts += 1;
          } catch (error) {
            summary.errors.push(`${partners.get(partnerId)?.name}: ${error?.message || error}`);
          }
        }
      }

      // Read position moves only after every message was looked at.
      await sb.from('partner_outreach_control').update({
        imap_uid_validity: mail.uidValidity, imap_last_uid: mail.lastUid, updated_at: new Date(now()).toISOString(),
      }).eq('id', 1);

      // A copy of every sent email in the Sent folder. A failure here is
      // recorded on the run and retried next time; it never stops the inbox.
      if (now() - started < TIME_BUDGET_MS) {
        try {
          const copies = await syncSentFolder({ sb, config, saveSent, now });
          summary.sentCopies = copies.saved;
        } catch (error) {
          summary.errors.push(`Sent folder: ${String(error?.response || error?.message || error).slice(0, 200)}`);
        }
      }

      await log('partner-inbox', {
        // Records: replies matched plus copies filed into the Sent folder.
        status: summary.errors.length ? 'partial' : 'ok', records: summary.matched + summary.sentCopies,
        errorText: summary.errors.length ? summary.errors.slice(0, 5).join(' | ').slice(0, 900) : null, duration: now() - started,
      }).catch(() => {});
      return res.status(200).json({ ok: true, mailboxConnected: true, ...summary });
    } catch (error) {
      const reason = String(error?.response || error?.message || error).slice(0, 300);
      await log('partner-inbox', { status: 'error', error, errorText: reason, duration: now() - started }).catch(() => {});
      // A mailbox that cannot sign in means no replies are read and nothing can
      // send: the owner hears, at most every six hours.
      if (/auth|login|credential|password|535|534|ECONN|ETIMEDOUT|ENOTFOUND|certificate|TLS/i.test(`${reason} ${error?.code || ''}`)) {
        await notify({
          to: ownerEmail(),
          subject: 'Partner outreach mailbox could not sign in',
          html: `<p>The outreach mailbox (${esc(config.email)}) could not sign in while ${esc(error?.stage || 'signing in to send')}.</p><p>The mail server said: ${esc(reason)}</p><p>Check the OUTREACH_PASSWORD setting in Vercel (Settings, Environment Variables), then redeploy. Nothing was sent.</p>`,
          meta: { notificationType: 'partner_outreach_mailbox', recipientType: 'owner', dedupeWindowMin: 360 },
        }).catch(() => {});
      }
      return res.status(500).json({ error: 'Partner inbox failed', ...summary });
    }
  };
}

function defaultCheckBlock(sb, email) {
  return checkContactBlock(sb, email, { ownerAddress: ownerEmail() });
}

/**
 * Mail from a sender on the owner's block list (api/_contact-blocks.js): kept
 * only as a marker so the same message is not read twice, never shown to the
 * AI, never answered, never sent to the owner, and the partner's sequence ends.
 */
async function handleBlockedInbound({ sb, partner, inbound, match, now }) {
  const at = new Date(now()).toISOString();
  const { error: logError } = await sb.from('partner_outreach_messages').insert({
    partner_id: partner.id, direction: 'in', step: 'inbound', status: 'received', from_email: inbound.from,
    subject: '(blocked sender)', body: '(not stored: blocked sender)', message_id: inbound.messageId, in_reply_to: inbound.inReplyTo,
    classification: null, received_at: inbound.date || at, error: 'Blocked sender',
  });
  if (logError && logError.code !== '23505') throw logError;
  await sb.from('partner_outreach_messages').update({ status: 'skipped', error: 'Stopped: blocked sender' })
    .eq('partner_id', partner.id).eq('direction', 'out').eq('status', 'draft');
  const history = [...(Array.isArray(partner.history) ? partner.history : []), { at, event: 'outreach_blocked_sender' }].slice(-50);
  await sb.from('partner_leads').update({ next_touch_at: null, outreach_state: 'finished', outreach_error: 'Blocked sender: on the owner block list.', history }).eq('id', partner.id);
  await recordBlockedAttempt(sb, { match, channel: 'inbound', path: 'partner_inbox' });
  return { replied: false, alerted: false, classification: null, blocked: true };
}

export async function handleInbound({ sb, ai, config, send, notify, control, partner, inbound, now = () => Date.now(), checkBlock = defaultCheckBlock }) {
  // Before the AI sees a word: the sender, and the partner's own address.
  for (const address of [inbound.from, partner.email]) {
    if (!address) continue;
    const block = await checkBlock(sb, address);
    if (block?.blocked) return handleBlockedInbound({ sb, partner, inbound, match: block.match, now });
  }
  const { data: thread } = await sb.from('partner_outreach_messages').select('direction, body, message_id, step, sent_at, received_at')
    .eq('partner_id', partner.id).order('created_at', { ascending: true });
  const decision = await decideInbound({ client: ai, partner, thread: thread || [], inbound });
  const action = INBOX_ACTIONS[decision.classification];
  const at = new Date(now()).toISOString();

  const { error: logError } = await sb.from('partner_outreach_messages').insert({
    partner_id: partner.id, direction: 'in', step: 'inbound', status: 'received', from_email: inbound.from,
    subject: inbound.subject, body: inbound.text || '(no text)', message_id: inbound.messageId, in_reply_to: inbound.inReplyTo,
    classification: decision.classification, received_at: inbound.date || at, model: decision.model || null,
  });
  if (logError && logError.code !== '23505') throw logError;
  if (logError) return { replied: false, alerted: false };

  if (action.stopSequence) {
    await sb.from('partner_outreach_messages').update({ status: 'skipped', error: `Stopped: ${decision.classification}` })
      .eq('partner_id', partner.id).eq('direction', 'out').eq('status', 'draft');
  }
  const patch = {};
  if (action.state) patch.outreach_state = action.state;
  if (action.stage) patch.stage = action.stage;
  if (decision.classification !== 'auto_reply' && decision.classification !== 'bounce') patch.last_reply_at = at;
  if (action.stopSequence) patch.next_touch_at = null;
  if (decision.classification === 'opt_out') patch.opted_out_at = at;
  patch.history = [...(Array.isArray(partner.history) ? partner.history : []), { at, event: 'outreach_reply', classification: decision.classification }].slice(-50);
  if (Object.keys(patch).length) await sb.from('partner_leads').update(patch).eq('id', partner.id);
  if (action.suppress && partner.email) {
    await sb.from('email_suppressions').upsert({ email: String(partner.email).toLowerCase(), reason: 'unsubscribe', source: 'partner_outreach' }, { onConflict: 'email' });
  }

  let replied = false;
  if (action.reply && decision.reply && !control?.paused) {
    const messageId = newMessageId(config.domain);
    const subject = /^re:/i.test(inbound.subject) ? inbound.subject : `Re: ${inbound.subject || partner.name}`;
    const body = `${decision.reply}\n${outreachSignature()}`;
    try {
      await send(config, { to: inbound.from, subject, text: body, messageId, inReplyTo: inbound.messageId, references: [...(inbound.references || []), inbound.messageId].filter(Boolean) });
      await sb.from('partner_outreach_messages').insert({
        partner_id: partner.id, direction: 'out', step: 'reply', status: 'sent', to_email: inbound.from, from_email: config.email,
        subject, body, message_id: messageId, in_reply_to: inbound.messageId, sent_at: new Date(now()).toISOString(), model: decision.model || null,
      });
      replied = true;
    } catch (error) {
      decision.needsOwner = true;
      decision.ownerNote = `Our reply could not be sent: ${String(error?.message || error).slice(0, 120)}`;
    }
  }

  let alerted = false;
  if (action.alertOwner || decision.needsOwner) {
    const label = { interested: 'wants to work with us', question: 'asked a question', wrong_person: 'pointed us to someone else', other: 'wrote back' }[decision.classification] || 'wrote back';
    const result = await notify({
      to: ownerEmail(),
      subject: `Partner reply: ${partner.name} ${label}`,
      html: `<p><strong>${esc(partner.name)}</strong> ${esc(label)}.</p>
        <p style="white-space:pre-wrap;border-left:3px solid #e4e4e7;padding-left:12px;color:#3f3f46">${esc(String(inbound.text || '').slice(0, 1500))}</p>
        <p>${replied ? 'We answered with their booking link.' : 'Nothing was sent back. This one needs you.'}${decision.ownerNote ? ` ${esc(decision.ownerNote)}` : ''}</p>
        <p>Reply from the outreach mailbox (${esc(config.email)}), or open Partners in the dashboard.</p>`,
      meta: { notificationType: 'partner_reply', recipientType: 'owner', dedupeWindowMin: 1 },
    }).catch(() => ({ ok: false }));
    alerted = result?.ok !== false;
  }
  return { replied, alerted, classification: decision.classification };
}

export default createPartnerInbox();

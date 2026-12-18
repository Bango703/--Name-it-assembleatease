import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { logCron } from './_cron-logger.js';
import { outreachClient } from '../_outreach-ai.js';
import { researchPartner } from '../_outreach-research.js';
import { writeSequence, sequenceRows, formatEmailBody } from '../_outreach-writer.js';
import { mailboxConfig, sendOutreachEmail, newMessageId } from '../_outreach-mailbox.js';
import {
  dailySendCap, isSendingWindow, chicagoDayStartIso, addBusinessDays, FOLLOW_UP_AFTER_BUSINESS_DAYS,
  OUTREACH_BRAKE, brakeReason, pickAcrossMetros,
} from '../_outreach-facts.js';
import { checkContactBlock, recordBlockedAttempt } from '../_contact-blocks.js';

/**
 * GET /api/cron/partner-outreach — every 15 minutes.
 *
 * The outbound side of the partner marketing team (owner, 2026-12-03: "i need
 * this all automated"). Each run:
 *   1. researches a few new partners from their own websites;
 *   2. writes a short three-email sequence for each one that fits;
 *   3. sends what is due, one-to-one, from the outreach mailbox.
 *
 * Sending needs a connected mailbox, no pause, a weekday between 9 and 4
 * Central, and room under the warm-up cap (_outreach-facts.js). Research and
 * writing run regardless, so emails are ready the moment the mailbox is.
 * Only partners still at "to contact" are written to: anyone the owner already
 * spoke to, signed or ruled out is left alone.
 */
const RESEARCH_PER_RUN = 2;
const WRITE_PER_RUN = 2;
const SEND_PER_RUN = 2;
const RETRY_AFTER_MS = 24 * 3600 * 1000;
const TIME_BUDGET_MS = 240_000;

function missingTable(error) {
  return /partner_outreach|outreach_state|does not exist|PGRST20[45]|42P01|42703/i.test(`${error?.code || ''} ${error?.message || ''}`);
}

export function createPartnerOutreach({
  getSb = getSupabase,
  client = () => outreachClient(),
  fetchImpl = fetch,
  mailbox = () => mailboxConfig(),
  send = sendOutreachEmail,
  // Only ever to the owner: partners are never mailed through Resend.
  notify = (message) => sendEmail({ ...message, to: ownerEmail() }),
  log = logCron,
  now = () => Date.now(),
} = {}) {
  return async function handler(req, res) {
    if (!process.env.CRON_SECRET || req.headers?.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const started = now();
    const timeLeft = () => now() - started < TIME_BUDGET_MS;
    const sb = getSb();
    const summary = { researched: 0, written: 0, sent: 0, skipped: 0, errors: [] };
    // Set when the AI account is out of credit: no more AI calls this run, no
    // partner is marked as failed for it, and the owner is told (below).
    let aiOutOfCredit = null;
    try {
      const { data: control, error: controlError } = await sb.from('partner_outreach_control').select('*').eq('id', 1).maybeSingle();
      if (controlError) {
        if (missingTable(controlError)) {
          await log('partner-outreach', { status: 'ok', records: 0, errorText: 'Migration 136 has not been run.', duration: now() - started }).catch(() => {});
          return res.status(200).json({ ok: true, ready: false, reason: 'migration_136_missing' });
        }
        throw controlError;
      }
      const ai = client();

      // ── 1. Research ───────────────────────────────────────────────────────
      const retryBefore = new Date(started - RETRY_AFTER_MS).toISOString();
      // Each run takes its turn in the metro rotation (a run every 15 minutes),
      // so Houston, Dallas-Fort Worth and San Antonio never wait behind Austin's list.
      const turn = Math.floor(started / (15 * 60 * 1000));
      const { data: freshPool, error: freshError } = await sb.from('partner_leads').select('*')
        .eq('outreach_state', 'new').eq('stage', 'to_contact')
        .or(`researched_at.is.null,researched_at.lt.${retryBefore}`)
        .order('rank', { ascending: true, nullsFirst: false }).limit(1000);
      if (freshError) throw freshError;
      const fresh = pickAcrossMetros(freshPool || [], RESEARCH_PER_RUN, turn);
      for (const partner of fresh) {
        if (!timeLeft()) break;
        if (!partner.website && !partner.email) {
          await sb.from('partner_leads').update({ outreach_state: 'no_email', researched_at: new Date(now()).toISOString() }).eq('id', partner.id);
          continue;
        }
        if (!ai) { summary.errors.push('AI key not set'); break; }
        try {
          const patch = await researchPartner({ client: ai, partner, fetchImpl, now: () => new Date(now()) });
          const { error } = await sb.from('partner_leads').update(patch).eq('id', partner.id).eq('outreach_state', 'new');
          if (error) throw error;
          summary.researched += 1;
        } catch (error) {
          if (error?.code === 'AI_CREDIT_EXHAUSTED') { aiOutOfCredit = error; break; }
          summary.errors.push(`${partner.name}: ${error?.message || error}`);
          await sb.from('partner_leads').update({ researched_at: new Date(now()).toISOString(), outreach_error: String(error?.message || error).slice(0, 300) }).eq('id', partner.id);
        }
      }

      // ── 2. Write ──────────────────────────────────────────────────────────
      const { data: readyPool, error: readyError } = await sb.from('partner_leads').select('*')
        .eq('outreach_state', 'ready').eq('stage', 'to_contact').is('opted_out_at', null)
        .order('rank', { ascending: true, nullsFirst: false }).limit(1000);
      if (readyError) throw readyError;
      // Which of them already have an intro written, asked in batches of 150 ids:
      // short enough for the request URL, and complete however long the list grows.
      const poolIds = (readyPool || []).map(p => p.id);
      const hasIntro = new Set();
      for (let i = 0; i < poolIds.length; i += 150) {
        const { data: written, error: writtenError } = await sb.from('partner_outreach_messages').select('partner_id')
          .eq('direction', 'out').eq('step', 'intro').in('partner_id', poolIds.slice(i, i + 150));
        if (writtenError) throw writtenError;
        for (const r of written || []) hasIntro.add(r.partner_id);
      }
      // Addresses another partner's intro already uses: one business listed twice
      // on Google Maps is one inbox, written to once (2026-12-04: two Einstein
      // Moving listings shared one address).
      const poolEmails = [...new Set((readyPool || []).map(p => String(p.email || '').toLowerCase()).filter(Boolean))];
      const usedEmails = new Set();
      for (let i = 0; i < poolEmails.length; i += 100) {
        const { data: used, error: usedError } = await sb.from('partner_outreach_messages').select('to_email')
          .eq('direction', 'out').eq('step', 'intro').in('to_email', poolEmails.slice(i, i + 100));
        if (usedError) throw usedError;
        for (const r of used || []) usedEmails.add(String(r.to_email || '').toLowerCase());
      }
      const waiting = (readyPool || []).filter(p => !hasIntro.has(p.id) && p.email
        && !usedEmails.has(String(p.email).toLowerCase())
        && !(p.outreach_error && Date.parse(p.researched_at || 0) > started - RETRY_AFTER_MS));
      const ready = pickAcrossMetros(waiting, WRITE_PER_RUN, turn);
      let writes = 0;
      for (const partner of ready) {
        if (aiOutOfCredit || writes >= WRITE_PER_RUN || !timeLeft()) break;
        if (hasIntro.has(partner.id) || !partner.email) continue;
        if (partner.outreach_error && Date.parse(partner.researched_at || 0) > started - RETRY_AFTER_MS) continue;
        if (!ai) { summary.errors.push('AI key not set'); break; }
        writes += 1;
        try {
          const result = await writeSequence({ client: ai, partner });
          if (!result.ok) {
            await sb.from('partner_leads').update({ outreach_error: `Drafts broke the rules: ${result.problems.map(p => p.why).join('; ')}`.slice(0, 300), researched_at: new Date(now()).toISOString() }).eq('id', partner.id);
            continue;
          }
          const { error } = await sb.from('partner_outreach_messages').insert(sequenceRows(partner, result.draft, result.model));
          if (error && error.code !== '23505') throw error;
          await sb.from('partner_leads').update({ outreach_error: null }).eq('id', partner.id);
          summary.written += 1;
        } catch (error) {
          if (error?.code === 'AI_CREDIT_EXHAUSTED') { aiOutOfCredit = error; break; }
          summary.errors.push(`${partner.name}: ${error?.message || error}`);
        }
      }

      if (aiOutOfCredit) {
        summary.errors.push(aiOutOfCredit.message);
        // Every AI feature stops until credit is added; the owner hears once
        // every six hours, with what is paused and what still runs.
        await notify({
          subject: 'AI credit is used up',
          html: `<p>The AI account (Anthropic) is out of credit. The AI service said: ${esc(String(aiOutOfCredit.message || '').slice(0, 300))}</p>
            <p>Until credit is added:</p>
            <ul><li>Partner outreach does not research or write to new partners. Emails already written still go out on schedule.</li>
            <li>The website chat answers every question with "email or call us".</li>
            <li>A partner reply is passed to you instead of answered, and that partner's follow-ups stop.</li>
            <li>The other AI helpers (message suggestions, call summaries, the Monday blog draft) pause too.</li></ul>
            <p>Add credit in the Anthropic Console under Plans &amp; Billing. Turning on auto-reload there keeps it from running out again. Nothing else is needed: everything resumes on its own.</p>`,
          meta: { notificationType: 'ai_credit_exhausted', recipientType: 'owner', dedupeWindowMin: 360 },
        }).catch(() => {});
      }

      // ── 3. Send ───────────────────────────────────────────────────────────
      const config = mailbox();
      // Only once the inbox job has proved the mailbox signs in (it records the inbox position).
      let sendable = config && control?.imap_uid_validity != null && !control?.paused && isSendingWindow(now());
      if (sendable) {
        const since = new Date(now() - OUTREACH_BRAKE.windowDays * 86400000).toISOString();
        const [sendsRes, repliesRes] = await Promise.all([
          sb.from('partner_outreach_messages').select('id', { count: 'exact', head: true })
            .eq('direction', 'out').in('step', ['intro', 'follow_up_1', 'follow_up_2']).eq('status', 'sent').gte('sent_at', since),
          sb.from('partner_outreach_messages').select('classification')
            .eq('direction', 'in').in('classification', ['bounce', 'opt_out']).gte('received_at', since),
        ]);
        if (sendsRes.error || repliesRes.error) throw sendsRes.error || repliesRes.error;
        const replies = repliesRes.data || [];
        const reason = brakeReason({
          sends: sendsRes.count || 0,
          bounces: replies.filter(r => r.classification === 'bounce').length,
          optOuts: replies.filter(r => r.classification === 'opt_out').length,
        });
        if (reason) {
          const at = new Date(now()).toISOString();
          await sb.from('partner_outreach_control').update({ paused: true, paused_at: at, updated_at: at }).eq('id', 1).eq('paused', false);
          await notify({
            subject: 'Partner outreach paused itself',
            html: `<p>Partner outreach stopped sending: ${esc(reason)}</p><p>Replies are still read and answered. Check the latest emails in Partners, then press Resume.</p>`,
            meta: { notificationType: 'partner_outreach_brake', recipientType: 'owner', dedupeWindowMin: 60 },
          }).catch(() => {});
          summary.errors.push(`Paused: ${reason}`);
          sendable = false;
        }
      }
      if (sendable) {
        const dayStart = chicagoDayStartIso(now());
        const { count: sentToday, error: countError } = await sb.from('partner_outreach_messages')
          .select('id', { count: 'exact', head: true })
          .eq('direction', 'out').in('step', ['intro', 'follow_up_1', 'follow_up_2']).eq('status', 'sent').gte('sent_at', dayStart);
        if (countError) throw countError;
        let room = Math.min(SEND_PER_RUN, dailySendCap(control?.first_sent_at, now()) - (sentToday || 0));
        if (room > 0) {
          const nowIso = new Date(now()).toISOString();
          const { data: due, error: dueError } = await sb.from('partner_outreach_messages')
            .select('*, partner:partner_leads(*)')
            .eq('direction', 'out').eq('status', 'draft').in('step', ['follow_up_1', 'follow_up_2']).lte('send_after', nowIso)
            .order('send_after', { ascending: true }).limit(room);
          if (dueError) throw dueError;
          // A follow-up goes only while the owner has not moved the partner on by hand.
          const followUps = (due || []).filter(m => m.partner?.outreach_state === 'active' && m.partner?.stage === 'contacted' && !m.partner?.opted_out_at);
          const queue = [...followUps];
          if (queue.length < room) {
            const { data: intros, error: introError } = await sb.from('partner_outreach_messages')
              .select('*, partner:partner_leads(*)')
              .eq('direction', 'out').eq('status', 'draft').eq('step', 'intro')
              .order('created_at', { ascending: true }).limit(10);
            if (introError) throw introError;
            queue.push(...(intros || []).filter(m => m.partner?.outreach_state === 'ready' && m.partner?.stage === 'to_contact' && !m.partner?.opted_out_at));
          }
          for (const message of queue.slice(0, room)) {
            if (!timeLeft()) break;
            const outcome = await sendOne({ sb, config, send, message, now });
            if (outcome === 'sent') {
              summary.sent += 1;
              if (!control?.first_sent_at) {
                await sb.from('partner_outreach_control').update({ first_sent_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString() }).eq('id', 1).is('first_sent_at', null);
                control.first_sent_at = new Date(now()).toISOString();
              }
            } else if (outcome !== 'claimed_elsewhere') {
              summary.skipped += 1;
            }
          }
        }
      }

      await log('partner-outreach', {
        status: summary.errors.length ? 'partial' : 'ok',
        records: summary.sent,
        errorText: summary.errors.length ? summary.errors.slice(0, 5).join(' | ').slice(0, 900) : null,
        duration: now() - started,
      }).catch(() => {});
      return res.status(200).json({ ok: true, ready: true, mailboxConnected: Boolean(config), paused: Boolean(control?.paused), ...summary });
    } catch (error) {
      await log('partner-outreach', { status: 'error', error, errorText: String(error?.message || error).slice(0, 500), duration: now() - started }).catch(() => {});
      return res.status(500).json({ error: 'Partner outreach failed', ...summary });
    }
  };
}

/**
 * Send one drafted step. Claims the row first so two overlapping runs can
 * never send it twice; checks the opt-out list at the moment of sending.
 */
export async function sendOne({ sb, config, send, message, now = () => Date.now(),
  checkBlock = (client, email) => checkContactBlock(client, email, { ownerAddress: ownerEmail() }) }) {
  const partner = message.partner;
  const { data: claimed, error: claimError } = await sb.from('partner_outreach_messages')
    .update({ status: 'sending' }).eq('id', message.id).eq('status', 'draft').select('id');
  if (claimError) throw claimError;
  if (!claimed?.length) return 'claimed_elsewhere';

  const to = String(partner.email || message.to_email || '').trim().toLowerCase();
  const { data: suppressed, error: suppressError } = await sb.from('email_suppressions').select('email').eq('email', to).maybeSingle();
  if (suppressError || suppressed || !to || partner.opted_out_at) {
    // Unknown opt-out status means no email: mailing someone who opted out cannot be undone.
    await sb.from('partner_outreach_messages').update({ status: suppressError ? 'draft' : 'skipped', error: suppressError ? 'Opt-out list unreadable' : 'Opted out or no address' }).eq('id', message.id);
    if (suppressed) await sb.from('partner_leads').update({ outreach_state: 'opted_out', opted_out_at: new Date(now()).toISOString() }).eq('id', partner.id);
    return 'skipped';
  }

  // The owner's block list (api/_contact-blocks.js): no email, and the rest of
  // this partner's sequence stops. Fails open, so a missing list never halts outreach.
  const block = await checkBlock(sb, to);
  if (block?.blocked) {
    await sb.from('partner_outreach_messages').update({ status: 'skipped', error: 'Blocked sender' }).eq('id', message.id);
    await sb.from('partner_outreach_messages').update({ status: 'skipped', error: 'Stopped: blocked sender' })
      .eq('partner_id', partner.id).eq('direction', 'out').eq('status', 'draft');
    await sb.from('partner_leads').update({ outreach_state: 'not_a_fit', next_touch_at: null, outreach_error: 'Blocked sender: on the owner block list.' }).eq('id', partner.id);
    await recordBlockedAttempt(sb, { match: block.match, channel: 'outbound', path: 'partner_outreach' });
    return 'skipped';
  }

  // An address that already received a first email never gets a second one
  // from another listing of the same business. Unknown means no email.
  if (message.step === 'intro') {
    const { data: same, error: sameError } = await sb.from('partner_outreach_messages').select('id')
      .eq('direction', 'out').eq('step', 'intro').eq('to_email', to).in('status', ['sent', 'sending']).neq('id', message.id).limit(1);
    if (sameError || same?.length) {
      await sb.from('partner_outreach_messages').update({ status: sameError ? 'draft' : 'skipped', error: sameError ? 'Earlier emails unreadable' : 'Same address already contacted' }).eq('id', message.id);
      if (!sameError) {
        await sb.from('partner_outreach_messages').update({ status: 'skipped', error: 'Same address already contacted' })
          .eq('partner_id', partner.id).eq('direction', 'out').eq('status', 'draft');
        await sb.from('partner_leads').update({ outreach_error: 'Same email address as another listing that was already emailed.' }).eq('id', partner.id);
      }
      return 'skipped';
    }
  }

  let threadIds = [];
  if (message.step !== 'intro') {
    const { data: earlier } = await sb.from('partner_outreach_messages').select('message_id, step')
      .eq('partner_id', partner.id).eq('direction', 'out').eq('status', 'sent').order('sent_at', { ascending: true });
    threadIds = (earlier || []).map(r => r.message_id).filter(Boolean);
  }
  const messageId = newMessageId(config.domain);
  try {
    await send(config, {
      to, subject: message.subject, text: formatEmailBody(message.body), messageId,
      inReplyTo: threadIds[threadIds.length - 1] || null, references: threadIds,
    });
  } catch (error) {
    await sb.from('partner_outreach_messages').update({ status: 'failed', error: String(error?.message || error).slice(0, 300) }).eq('id', message.id);
    await sb.from('partner_leads').update({ outreach_error: `Send failed: ${String(error?.message || error).slice(0, 200)}` }).eq('id', partner.id);
    return 'failed';
  }

  const sentAt = new Date(now()).toISOString();
  await sb.from('partner_outreach_messages').update({ status: 'sent', sent_at: sentAt, message_id: messageId, from_email: config.email, to_email: to, error: null }).eq('id', message.id);
  const history = [...(Array.isArray(partner.history) ? partner.history : []), { at: sentAt, event: 'outreach_email', step: message.step }].slice(-50);
  const today = sentAt.slice(0, 10);
  if (message.step === 'intro') {
    const fu1 = addBusinessDays(now(), FOLLOW_UP_AFTER_BUSINESS_DAYS.follow_up_1);
    const fu2 = addBusinessDays(now(), FOLLOW_UP_AFTER_BUSINESS_DAYS.follow_up_2);
    await sb.from('partner_outreach_messages').update({ send_after: fu1 }).eq('partner_id', partner.id).eq('step', 'follow_up_1').eq('status', 'draft');
    await sb.from('partner_outreach_messages').update({ send_after: fu2 }).eq('partner_id', partner.id).eq('step', 'follow_up_2').eq('status', 'draft');
    await sb.from('partner_leads').update({
      outreach_state: 'active', outreach_touches: 1, next_touch_at: fu1, stage: 'contacted',
      first_contacted_on: partner.first_contacted_on || today, last_contacted_on: today, history, outreach_error: null,
    }).eq('id', partner.id);
  } else {
    const last = message.step === 'follow_up_2';
    let next = null;
    if (!last) {
      const { data: fu2 } = await sb.from('partner_outreach_messages').select('send_after').eq('partner_id', partner.id).eq('step', 'follow_up_2').eq('status', 'draft').maybeSingle();
      next = fu2?.send_after || null;
    }
    await sb.from('partner_leads').update({
      outreach_state: last ? 'finished' : 'active', outreach_touches: Number(partner.outreach_touches || 1) + 1,
      next_touch_at: next, last_contacted_on: today, history,
    }).eq('id', partner.id);
  }
  return 'sent';
}

export default createPartnerOutreach();

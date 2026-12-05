import crypto from 'crypto';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { OUTREACH_SENDER_NAME } from './_outreach-facts.js';

/**
 * The outreach mailbox: a real mailbox, never the service that sends booking
 * email. Resend, which sends every customer email, forbids cold outreach
 * outright (resend.com/legal/acceptable-use); one complaint against it could
 * stop booking confirmations. Partner outreach therefore goes out through a
 * mailbox of its own (partners@, an alias of an existing mailbox, 2026-12-03),
 * read and written over plain SMTP and IMAP, so it works with any provider
 * (IONOS, Google Workspace, Microsoft 365). It shares the business domain, so
 * the volume stays low and the brake in _outreach-facts.js stops sending when
 * bounces or opt-outs climb.
 *
 * Until every setting below is present nothing is sent: the agents still
 * research and write, and the owner panel says the mailbox is not connected.
 */
export const MAILBOX_ENV = Object.freeze([
  'OUTREACH_EMAIL', 'OUTREACH_PASSWORD', 'OUTREACH_SMTP_HOST', 'OUTREACH_IMAP_HOST',
]);

export function mailboxConfig(env = process.env) {
  if (MAILBOX_ENV.some(key => !String(env[key] || '').trim())) return null;
  const email = String(env.OUTREACH_EMAIL).trim().toLowerCase();
  return {
    email,
    // The mailbox signed in to, when the outreach address is an alias that
    // delivers into it (partners@ into an existing mailbox).
    login: String(env.OUTREACH_LOGIN || env.OUTREACH_EMAIL).trim().toLowerCase(),
    password: String(env.OUTREACH_PASSWORD),
    smtpHost: String(env.OUTREACH_SMTP_HOST).trim(),
    smtpPort: Number.parseInt(env.OUTREACH_SMTP_PORT || '465', 10),
    imapHost: String(env.OUTREACH_IMAP_HOST).trim(),
    imapPort: Number.parseInt(env.OUTREACH_IMAP_PORT || '993', 10),
    domain: email.split('@')[1],
  };
}

export function newMessageId(domain) {
  return `<${crypto.randomUUID()}@${domain}>`;
}

function smtpTransport(config) {
  return nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpPort === 465,
    // On 587 (IONOS's port) the connection must upgrade to TLS before the
    // password is sent; a server that will not upgrade gets nothing.
    requireTLS: config.smtpPort !== 465,
    auth: { user: config.login || config.email, pass: config.password },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
  });
}

/** Sign in to the outgoing server without sending anything. Throws with the server's reason. */
export async function verifySmtp(config, { transport } = {}) {
  await (transport || smtpTransport(config)).verify();
  return true;
}

/**
 * The headers and body of one outreach email: what is sent, and what the
 * mailbox's Sent folder keeps. One builder so the two cannot differ.
 */
export function outreachMailOptions(config, { to, subject, text, messageId, inReplyTo = null, references = [], date = null }) {
  return {
    from: { name: OUTREACH_SENDER_NAME, address: config.email },
    to,
    subject,
    text,
    messageId,
    ...(inReplyTo ? { inReplyTo, references: references.length ? references : [inReplyTo] } : {}),
    ...(date ? { date } : {}),
    // No List-Unsubscribe header: it marks mail as bulk, and Gmail filed the
    // first test under Promotions (2026-12-03). These are one-to-one emails;
    // the opt-out is the "reply no" line and the postal address in every
    // body (outreachSignature), which is what CAN-SPAM asks of them.
  };
}

/** Send one plain-text email. Resolves { messageId } or throws. */
export async function sendOutreachEmail(config, { to, subject, text, messageId, inReplyTo = null, references = [] }, { transport } = {}) {
  const transporter = transport || smtpTransport(config);
  const info = await transporter.sendMail(outreachMailOptions(config, { to, subject, text, messageId, inReplyTo, references }));
  const rejected = [...(info.rejected || [])];
  if (rejected.length) throw new Error(`The mail server refused ${rejected.join(', ')}`);
  return { messageId: info.messageId || messageId };
}

const BOUNCE_FROM = /^(mailer-daemon|postmaster|mail-daemon)@/i;

/** The facts an inbound email carries that the inbox agent needs. */
export function summarizeParsed(parsed, uid) {
  const from = (parsed.from?.value?.[0]?.address || '').toLowerCase();
  const refs = [].concat(parsed.references || []).flatMap(r => String(r).split(/\s+/)).filter(Boolean);
  const headers = parsed.headers || new Map();
  const autoSubmitted = String(headers.get?.('auto-submitted') || '').toLowerCase();
  const contentType = String(headers.get?.('content-type')?.value || '').toLowerCase();
  const text = String(parsed.text || '').trim();
  const isBounce = BOUNCE_FROM.test(from) || contentType.includes('multipart/report');
  // A bounce quotes the message it is returning; that is how we know whose it was.
  const quotedIds = (String(parsed.text || '') + '\n' + String(parsed.html || '')).match(/<[^<>\s@]+@[^<>\s]+>/g) || [];
  return {
    uid,
    messageId: parsed.messageId || null,
    inReplyTo: parsed.inReplyTo || null,
    references: refs,
    from,
    fromName: parsed.from?.value?.[0]?.name || '',
    subject: String(parsed.subject || '').slice(0, 300),
    text: stripQuoted(text).slice(0, 4000),
    date: parsed.date ? new Date(parsed.date).toISOString() : null,
    autoReply: autoSubmitted && autoSubmitted !== 'no',
    isBounce,
    quotedIds: isBounce ? [...new Set(quotedIds)] : [],
  };
}

/** The new text of a reply, without the quoted thread under it. */
export function stripQuoted(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cut = lines.findIndex(line => /^On .+wrote:\s*$/.test(line.trim()) || /^-{2,}\s*Original Message/i.test(line.trim()) || /^From:\s.+/.test(line.trim()) || /^>/.test(line));
  return (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim();
}

/**
 * Every message in INBOX after `lastUid`. Returns { uidValidity, lastUid, messages }.
 * A changed uidValidity means the mailbox was rebuilt: start over from its newest message.
 */
export async function readNewMail(config, { uidValidity = null, lastUid = null, limit = 40 } = {}, { client } = {}) {
  const imap = client || new ImapFlow({
    host: config.imapHost, port: config.imapPort, secure: config.imapPort === 993,
    auth: { user: config.login || config.email, pass: config.password }, logger: false,
  });
  await imap.connect();
  const messages = [];
  let highest = Number(lastUid || 0);
  let validity = null;
  try {
    const box = await imap.mailboxOpen('INBOX', { readOnly: true });
    validity = Number(box.uidValidity);
    const reset = uidValidity == null || Number(uidValidity) !== validity;
    if (reset) {
      // First connection, or a rebuilt mailbox: begin at what is there now, read nothing old.
      highest = Math.max(0, Number(box.uidNext || 1) - 1);
      return { uidValidity: validity, lastUid: highest, messages };
    }
    for await (const msg of imap.fetch(`${highest + 1}:*`, { uid: true, source: true }, { uid: true })) {
      if (Number(msg.uid) <= highest) continue;
      const parsed = await simpleParser(msg.source);
      messages.push(summarizeParsed(parsed, Number(msg.uid)));
      highest = Math.max(highest, Number(msg.uid));
      if (messages.length >= limit) break;
    }
  } finally {
    await imap.logout().catch(() => {});
  }
  return { uidValidity: validity, lastUid: highest, messages };
}

/**
 * The mailbox's Sent folder: the one the server marks as Sent (IMAP
 * special-use), or the usual names when it marks none. Null if there is none.
 */
export function pickSentFolder(boxes = []) {
  const marked = boxes.find(box => box?.specialUse === '\\Sent');
  if (marked) return marked.path;
  const named = boxes.find(box => /^(sent|sent items|sent messages|sent mail|gesendete objekte|gesendet)$/i.test(String(box?.name || ''))
    || /^inbox[./]sent$/i.test(String(box?.path || '')));
  return named ? named.path : null;
}

/**
 * Put a copy of each sent outreach email into the mailbox's Sent folder.
 *
 * Sending over SMTP does not save a copy anywhere: the owner opened the
 * partners@ mailbox in IONOS on 2026-12-04 and saw none of the emails the
 * agent had sent. The partner-inbox cron calls this every ten minutes with
 * the recent sent emails; one already there (same Message-ID) is skipped, so
 * a run that fails part-way is finished by the next one and nothing is filed
 * twice. It never sends anything.
 *
 * messages: [{ messageId, to, subject, text, inReplyTo, sentAt }]
 * Returns { folder, saved: [messageId], alreadyThere }.
 */
export async function saveSentCopies(config, messages = [], { client, maxAppends = 25 } = {}) {
  const wanted = messages.filter(m => m?.messageId && m?.sentAt && m?.to);
  if (!wanted.length) return { folder: null, saved: [], alreadyThere: 0 };
  const imap = client || new ImapFlow({
    host: config.imapHost, port: config.imapPort, secure: config.imapPort === 993,
    auth: { user: config.login || config.email, pass: config.password }, logger: false,
  });
  await imap.connect();
  const saved = [];
  let alreadyThere = 0;
  let folder = null;
  try {
    folder = pickSentFolder(await imap.list());
    if (!folder) throw new Error('The mailbox has no Sent folder');
    const lock = await imap.getMailboxLock(folder);
    try {
      const earliest = Math.min(...wanted.map(m => Date.parse(m.sentAt)));
      const since = new Date(earliest - 2 * 86400000);
      const present = new Set();
      const uids = await imap.search({ since }, { uid: true });
      if (Array.isArray(uids) && uids.length) {
        for await (const msg of imap.fetch(uids, { envelope: true }, { uid: true })) {
          const id = String(msg.envelope?.messageId || '').trim();
          if (id) present.add(id);
        }
      }
      for (const m of wanted) {
        if (present.has(m.messageId)) { alreadyThere += 1; continue; }
        if (saved.length >= maxAppends) break;
        const sentAt = new Date(m.sentAt);
        const raw = await new MailComposer(outreachMailOptions(config, {
          to: m.to, subject: m.subject || '', text: m.text || '', messageId: m.messageId,
          inReplyTo: m.inReplyTo || null, date: sentAt,
        })).compile().build();
        await imap.append(folder, raw, ['\\Seen'], sentAt);
        saved.push(m.messageId);
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }
  return { folder, saved, alreadyThere };
}

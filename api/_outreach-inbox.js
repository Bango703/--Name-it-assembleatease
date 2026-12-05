import { callOutreachModel } from './_outreach-ai.js';
import { partnerBookingLink } from './_partners.js';
import { REPLY_CLASSES, OUTREACH_LIMITS, outreachCopyViolations, PARTNER_ANGLES } from './_outreach-facts.js';

/**
 * The inbox agent: reads what partners write back and answers it.
 *
 * Code decides what happens; the model only classifies and drafts. A reply that
 * breaks a rule is never sent; the owner is told instead. "No", "stop" and
 * "unsubscribe" are honoured without asking the model, and bounces and
 * auto-replies never reach it.
 */

const INBOX_SCHEMA = {
  type: 'object',
  properties: {
    classification: { type: 'string', enum: REPLY_CLASSES.filter(c => !['bounce', 'auto_reply'].includes(c)) },
    reply: { type: 'string' },
    needs_owner: { type: 'boolean' },
    owner_note: { type: 'string' },
  },
  required: ['classification', 'reply', 'needs_owner', 'owner_note'],
  additionalProperties: false,
};

const OPT_OUT = /^\s*(no|nope|stop|unsubscribe|remove( me)?|not interested|take me off|please remove)\b/i;

/** Which partner an inbound email belongs to, or null. */
export function matchPartner(msg, { byMessageId = new Map(), byEmail = new Map() } = {}) {
  const ids = [msg.inReplyTo, ...(msg.references || []), ...(msg.quotedIds || [])].filter(Boolean);
  for (const id of ids) if (byMessageId.has(id)) return byMessageId.get(id);
  if (!msg.isBounce && byEmail.has(msg.from)) return byEmail.get(msg.from);
  return null;
}

/**
 * What the inbox does with each kind of answer. One table, read by the inbox
 * cron: the partner's outreach state and pipeline stage, whether to reply,
 * whether the owner hears about it, and whether the follow-ups stop.
 */
export const INBOX_ACTIONS = Object.freeze({
  interested: { state: 'replied', stage: 'interested', reply: true, alertOwner: true, stopSequence: true },
  question: { state: 'replied', stage: null, reply: true, alertOwner: false, stopSequence: true },
  not_now: { state: 'finished', stage: null, reply: false, alertOwner: false, stopSequence: true },
  opt_out: { state: 'opted_out', stage: 'not_a_fit', reply: false, alertOwner: false, stopSequence: true, suppress: true },
  wrong_person: { state: 'replied', stage: null, reply: true, alertOwner: true, stopSequence: true },
  auto_reply: { state: null, stage: null, reply: false, alertOwner: false, stopSequence: false },
  bounce: { state: 'bounced', stage: null, reply: false, alertOwner: false, stopSequence: true },
  other: { state: 'replied', stage: null, reply: false, alertOwner: true, stopSequence: true },
});

function threadText(thread = []) {
  return thread.slice(-8).map(m => `[${m.direction === 'out' ? 'AssembleAtEase' : 'Them'}] ${String(m.body || '').split('\nAssembleAtEase Partnerships')[0].slice(0, 1200)}`).join('\n\n');
}

/**
 * Decide what to do with one inbound email. Returns
 * { classification, reply, needsOwner, ownerNote, problems, model }.
 */
export async function decideInbound({ client, partner, thread, inbound }) {
  if (inbound.isBounce) return { classification: 'bounce', reply: '', needsOwner: false, ownerNote: '', problems: [] };
  if (inbound.autoReply) return { classification: 'auto_reply', reply: '', needsOwner: false, ownerNote: '', problems: [] };
  if (OPT_OUT.test(inbound.text || '')) return { classification: 'opt_out', reply: '', needsOwner: false, ownerNote: '', problems: [] };

  const link = partnerBookingLink(partner);
  const angle = PARTNER_ANGLES[partner.kind] || PARTNER_ANGLES.property_manager;
  const userText = [
    `A partner wrote back. Business: ${partner.name} (${angle.who}).`,
    '',
    '<thread>', threadText(thread), '</thread>',
    '',
    '<their_reply>', String(inbound.text || '').slice(0, 3000), '</their_reply>',
    '',
    'classification:',
    '- interested: they want to work with us, want the link, cards or details.',
    '- question: they ask something the facts answer.',
    '- not_now: not a fit or not now, politely.',
    '- opt_out: they do not want emails.',
    '- wrong_person: they point to someone else.',
    '- other: anything else, or anything you cannot answer from the facts.',
    '',
    `reply: for interested, question or wrong_person, a short answer (${OUTREACH_LIMITS.replyMaxWords} words at most) in the business's voice. For interested, give their booking link exactly: ${link} and say it is theirs to share. Answer only from the facts. No sign-off. For other kinds, "".`,
    'needs_owner: true if they ask about money, contracts, insurance, pricing for their own property, a meeting, or anything the facts do not answer. owner_note: one line for the owner, or "".',
  ].join('\n');
  let answer;
  try {
    answer = await callOutreachModel(client, { userText, schema: INBOX_SCHEMA, effort: 'medium', maxTokens: 1500 });
  } catch (error) {
    // A reply the AI cannot read is never dropped: it is recorded, the
    // follow-ups stop (a person wrote back), and the owner gets it to answer.
    // Before 2026-12-05 the failure skipped the reply for good.
    return {
      classification: 'other', reply: '', needsOwner: true, problems: [], model: null,
      ownerNote: `The AI could not read this reply (${String(error?.message || error).slice(0, 160)}). Follow-ups to this partner are stopped.`,
    };
  }
  const { output, model } = answer;
  const classification = REPLY_CLASSES.includes(output.classification) ? output.classification : 'other';
  let reply = String(output.reply || '').trim();
  let needsOwner = output.needs_owner === true;
  const problems = reply ? outreachCopyViolations(reply, { maxWords: OUTREACH_LIMITS.replyMaxWords + 3, links: [link] }) : [];
  if (problems.length || needsOwner) reply = '';
  if (problems.length) needsOwner = true;
  if (INBOX_ACTIONS[classification].reply && !reply) needsOwner = true;
  return { classification, reply, needsOwner, ownerNote: String(output.owner_note || '').slice(0, 300), problems, model };
}

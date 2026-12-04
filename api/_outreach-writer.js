import { callOutreachModel } from './_outreach-ai.js';
import { partnerBookingLink } from './_partners.js';
import {
  PARTNER_ANGLES, OUTREACH_LIMITS, outreachCopyViolations, subjectViolations, outreachSignature, OUTREACH_SENDER_NAME,
} from './_outreach-facts.js';

/**
 * The writing agent: one short intro and two shorter follow-ups for one
 * partner, about that partner. Every word is checked by code before it is
 * kept (api/_outreach-facts.js); a draft that breaks a rule gets one rewrite
 * with the reasons, and is dropped if it breaks one again.
 *
 * The intro carries no link: a first email from a new address with a link in it
 * is the pattern spam filters look for. The first follow-up carries the
 * partner's own booking link; the last one closes the loop.
 */

const WRITE_SCHEMA = {
  type: 'object',
  properties: {
    subject: { type: 'string' },
    intro: { type: 'string' },
    follow_up_1: { type: 'string' },
    follow_up_2: { type: 'string' },
    specific_used: { type: 'string' },
  },
  required: ['subject', 'intro', 'follow_up_1', 'follow_up_2', 'specific_used'],
  additionalProperties: false,
};

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const tokens = s => new Set(norm(s).split(/[^a-z0-9]+/).filter(w => w.length >= 4));

export function firstName(contactName) {
  const first = String(contactName || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'-]{1,20}$/.test(first) ? first : '';
}

/** Everything wrong with a drafted sequence. Empty means it may be saved. */
export function sequenceViolations(draft, partner) {
  const link = partnerBookingLink(partner);
  const out = [];
  const add = (part, list) => list.forEach(v => out.push({ part, ...v }));
  add('subject', subjectViolations(draft.subject));
  add('intro', outreachCopyViolations(draft.intro, { maxWords: OUTREACH_LIMITS.introMaxWords, links: [] }));
  add('follow_up_1', outreachCopyViolations(draft.follow_up_1, { maxWords: OUTREACH_LIMITS.followUpMaxWords + 3, links: [link] }));
  add('follow_up_2', outreachCopyViolations(draft.follow_up_2, { maxWords: OUTREACH_LIMITS.followUpMaxWords, links: [] }));
  if (!/^Hi\b/.test(String(draft.intro || '').trim())) out.push({ part: 'intro', code: 'greeting', why: 'does not open with "Hi"', match: '' });
  if (!String(draft.follow_up_1 || '').includes(link)) out.push({ part: 'follow_up_1', code: 'missing_link', why: 'the partner link is missing', match: '' });

  // Specific to this business: the intro must use something research found
  // (or, with nothing found, the business's own name or city).
  const used = String(draft.specific_used || '').trim();
  const specifics = partner.research?.specifics || [];
  if (!used || !norm(draft.intro).includes(norm(used))) {
    out.push({ part: 'intro', code: 'not_specific', why: 'specific_used is not in the intro', match: used });
  } else if (specifics.length) {
    const usedTokens = tokens(used);
    const grounded = specifics.some(s => {
      const source = tokens(`${s.fact} ${s.evidence}`);
      return [...usedTokens].filter(t => source.has(t)).length >= 1;
    });
    if (!grounded) out.push({ part: 'intro', code: 'ungrounded', why: 'the specific is not one research found', match: used });
  } else if (!norm(draft.intro).includes(norm(partner.name)) && !(partner.city && norm(draft.intro).includes(norm(partner.city)))) {
    out.push({ part: 'intro', code: 'not_specific', why: 'mentions neither the business nor its city', match: '' });
  }
  return out;
}

function brief(partner) {
  const angle = PARTNER_ANGLES[partner.kind] || PARTNER_ANGLES.property_manager;
  const research = partner.research || {};
  const name = firstName(partner.contact_name);
  return [
    '<partner>',
    `Business: ${partner.name}`,
    `Kind: ${angle.who}`,
    partner.city ? `City: ${partner.city}` : null,
    name ? `Contact first name: ${name}` : 'Contact first name: unknown (greet the business: "Hi [Business] team,")',
    research.summary ? `What they do: ${research.summary}` : null,
    ...(research.specifics || []).map(s => `Specific: ${s.fact} (their words: "${s.evidence}")`),
    research.angle ? `What they gain: ${research.angle}` : `What they gain: ${angle.gain}`,
    `The ask: ${angle.ask}`,
    `Their booking link (follow_up_1 only): ${partnerBookingLink(partner)}`,
    '</partner>',
  ].filter(Boolean).join('\n');
}

const INSTRUCTIONS = [
  'Write a three-email sequence to this business.',
  `- subject: ${OUTREACH_LIMITS.subjectMaxWords} words at most, plain, about them, no punctuation tricks.`,
  `- intro: ${OUTREACH_LIMITS.introMaxWords} words at most. Open with "Hi [first name]," or "Hi [Business] team,". One sentence that shows you know their business, using one specific. Then what they gain. Then the ask as a question they can answer by replying. No link.`,
  `- follow_up_1: ${OUTREACH_LIMITS.followUpMaxWords} words at most, sent a few days later in the same thread. A different benefit, then their booking link exactly as given, then the same easy ask.`,
  `- follow_up_2: ${OUTREACH_LIMITS.followUpMaxWords} words at most, the last note. Short, friendly, leaves the door open. No link.`,
  '- specific_used: the exact words from the intro that are specific to this business.',
  'No sign-off, no name, no phone number: the signature is added for you.',
].join('\n');

export async function writeSequence({ client, partner }) {
  let userText = `${brief(partner)}\n\n${INSTRUCTIONS}`;
  let lastProblems = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { output, model } = await callOutreachModel(client, { userText, schema: WRITE_SCHEMA, effort: 'medium', maxTokens: 3000 });
    const draft = {
      subject: String(output.subject || '').trim(),
      intro: String(output.intro || '').trim(),
      follow_up_1: String(output.follow_up_1 || '').trim(),
      follow_up_2: String(output.follow_up_2 || '').trim(),
      specific_used: String(output.specific_used || '').trim(),
    };
    lastProblems = sequenceViolations(draft, partner);
    if (!lastProblems.length) return { ok: true, draft, model };
    userText = `${brief(partner)}\n\n${INSTRUCTIONS}\n\nYour last draft broke these rules. Rewrite it so none apply:\n${lastProblems.map(p => `- ${p.part}: ${p.why}${p.match ? ` ("${p.match}")` : ''}`).join('\n')}`;
  }
  return { ok: false, problems: lastProblems };
}

/**
 * How an email reads on a phone: the greeting on its own line and the closing
 * question as its own paragraph (2026-12-03: a draft arrived as one block, the
 * greeting run into the first sentence). Applied when written and again when
 * sent, so drafts written before this are tidied too. Only the written part
 * changes; the signature is left exactly as it is.
 */
export function formatEmailBody(text) {
  const body = String(text || '').replace(/\r\n/g, '\n');
  const marker = `\n\n${OUTREACH_SENDER_NAME}`;
  const at = body.indexOf(marker);
  let main = at === -1 ? body : body.slice(0, at);
  const rest = at === -1 ? '' : body.slice(at);
  main = main.replace(/^(Hi [^,\n]{1,80},)[ \t]+(?=\S)/, '$1\n\n');
  // A sentence the model ran on from the greeting starts its paragraph with a
  // capital (2026-12-04: "Hi Jesse,\n\nyour crews handle...").
  main = main.replace(/^(Hi [^,\n]{1,80},\n\n)([a-z])/, (_, greeting, letter) => greeting + letter.toUpperCase());
  main = main.replace(/([.!])[ \t]+([^.!?\n]{3,240}\?)\s*$/, '$1\n\n$2');
  return main + rest;
}

/** The three outbound rows for a written sequence (drafts; the sender schedules them). */
export function sequenceRows(partner, draft, model) {
  const signature = outreachSignature();
  const subject = draft.subject;
  const reply = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
  return [
    { step: 'intro', subject, body: formatEmailBody(`${draft.intro}\n${signature}`) },
    { step: 'follow_up_1', subject: reply, body: formatEmailBody(`${draft.follow_up_1}\n${signature}`) },
    { step: 'follow_up_2', subject: reply, body: formatEmailBody(`${draft.follow_up_2}\n${signature}`) },
  ].map(row => ({
    partner_id: partner.id, direction: 'out', status: 'draft', to_email: partner.email, model, ...row,
  }));
}

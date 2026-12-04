import { businessPostalAddress } from './_broadcast.js';
import { findClaimViolations } from './_social-claims.js';
import { partnerMarket } from './_partners.js';

/**
 * THE rules for autonomous partner outreach (owner, 2026-12-03: "i need this all
 * automated ... these emails must be short and can be more specific to the
 * business ... agent writing email must also think business opportunity").
 *
 * What the agents may say, to whom, how often and when lives here and nowhere
 * else. The research, writing and inbox agents read it; the guard below checks
 * every word they produce before anything is sent. A prompt is a request; the
 * guard is the rule.
 */

// Where a lead stands in outreach. migration 136 lists the same values.
export const OUTREACH_STATES = Object.freeze([
  'new',        // not researched yet
  'no_email',   // researched, no address found
  'not_a_fit',  // research found it closed, out of area or not this kind of business
  'ready',      // researched, emails written, waiting to send
  'active',     // intro sent, follow-ups scheduled
  'replied',    // a person answered; the inbox agent took it from there
  'finished',   // every step sent, no answer
  'opted_out',  // asked not to be emailed
  'bounced',    // the address does not exist
]);
export const OUTREACH_STEPS = Object.freeze(['intro', 'follow_up_1', 'follow_up_2']);
export const REPLY_CLASSES = Object.freeze(['interested', 'question', 'not_now', 'opt_out', 'wrong_person', 'auto_reply', 'bounce', 'other']);

// Follow-ups go this many business days after the intro, only while nobody answered.
export const FOLLOW_UP_AFTER_BUSINESS_DAYS = Object.freeze({ follow_up_1: 4, follow_up_2: 10 });

// A new mailbox earns trust slowly: week one sends 5 a day, then 10, 15, then
// the cap. Partner outreach is one-to-one, never a blast (partner-outreach-kit).
export const OUTREACH_HARD_MAX_PER_DAY = 40;
export function dailySendCap(firstSentAt, now = Date.now(), env = process.env) {
  const configured = Number.parseInt(env.OUTREACH_DAILY_MAX || '20', 10);
  const max = Math.max(1, Math.min(OUTREACH_HARD_MAX_PER_DAY, Number.isFinite(configured) ? configured : 20));
  const first = Date.parse(firstSentAt || '');
  if (!Number.isFinite(first)) return Math.min(5, max);
  const week = Math.floor((now - first) / (7 * 86400000));
  return Math.min(max, [5, 10, 15][week] ?? max);
}

// The brake: outreach shares the business's domain, so if too many emails
// bounce or too many businesses say no, sending stops by itself and the owner
// is told. Bad addresses and unwanted mail are what cost a domain its trust.
export const OUTREACH_BRAKE = Object.freeze({ windowDays: 14, minSends: 15, maxBounceRate: 0.08, maxOptOutRate: 0.2 });
export function brakeReason({ sends = 0, bounces = 0, optOuts = 0 } = {}) {
  if (sends < OUTREACH_BRAKE.minSends) return null;
  if (bounces / sends > OUTREACH_BRAKE.maxBounceRate) return `${bounces} of the last ${sends} partner emails bounced.`;
  if (optOuts / sends > OUTREACH_BRAKE.maxOptOutRate) return `${optOuts} of the last ${sends} businesses asked not to be emailed.`;
  return null;
}

const CHICAGO = 'America/Chicago';
function chicagoParts(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO, weekday: 'short', hour: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  return { weekday: parts.weekday, hour: Number(parts.hour) % 24, date: `${parts.year}-${parts.month}-${parts.day}` };
}

/** Business email goes out on weekdays, 9 AM to 4 PM Central. */
export function isSendingWindow(now = Date.now()) {
  const { weekday, hour } = chicagoParts(now);
  return !['Sat', 'Sun'].includes(weekday) && hour >= 9 && hour < 16;
}

/** Midnight Central today, as an ISO instant: where today's send count starts. */
export function chicagoDayStartIso(now = Date.now()) {
  const { date } = chicagoParts(now);
  // Central is UTC-5 or UTC-6; take the later of the two candidate midnights that is not after now.
  for (const offset of [5, 6]) {
    const candidate = Date.parse(`${date}T00:00:00Z`) + offset * 3600000;
    if (chicagoParts(candidate).date === date && candidate <= now) return new Date(candidate).toISOString();
  }
  return new Date(Date.parse(`${date}T06:00:00Z`)).toISOString();
}

/** The date `days` business days after `fromMs`, at 10 AM Central. */
export function addBusinessDays(fromMs, days) {
  let ms = fromMs;
  let left = days;
  while (left > 0) {
    ms += 86400000;
    const { weekday } = chicagoParts(ms);
    if (!['Sat', 'Sun'].includes(weekday)) left -= 1;
  }
  const { date } = chicagoParts(ms);
  const start = Date.parse(chicagoDayStartIso(Date.parse(`${date}T18:00:00Z`)));
  return new Date(start + 10 * 3600000).toISOString();
}

// ── What is true, and what each kind of partner gains ────────────────────────
// From business-artifacts/partner-outreach-kit.md. Nothing here is a price, a
// count, a payment to the partner or a promise the business has not made.
export const OUTREACH_SENDER_NAME = 'AssembleAtEase Partnerships';
export const OUTREACH_PHONE = '(979) 232-5139';
export const OUTREACH_SITE = 'assembleatease.com';

// The four major hubs outreach works in (owner, 2026-10-27 and 2026-12-03:
// "4 major hubs"), as SERVICE_MARKETS keys. Sends rotate between them so no
// metro waits behind another's list.
export const OUTREACH_METROS = Object.freeze(['central_texas', 'houston', 'dallas_fort_worth', 'san_antonio']);

// Nothing here claims pros, an office or coverage in a partner's own area: a
// metro is a place we take bookings, not a promise of who is nearby.
export const OUTREACH_FACTS = Object.freeze([
  'AssembleAtEase is a furniture assembly, TV mounting and home setup service in Texas (smart home devices, fitness equipment, office furniture, outdoor and playsets).',
  'Prices are flat and shown upfront, before the customer books.',
  'The customer pays when the job is done.',
  'The pros are reviewed independent professionals.',
  'If something is not right, we come back and fix it at no charge.',
  'Customers book online in a couple of minutes.',
  'Being a partner costs nothing and there is no contract.',
  'Each partner gets its own booking link, so we can see who sent each customer.',
]);

export const PARTNER_ANGLES = Object.freeze({
  property_manager: {
    who: 'a property management company',
    gain: 'Residents settle in faster and the office fields fewer move-in requests about furniture and TVs. A move-in perk that costs the property nothing.',
    ask: 'Would it help to have our link for your move-in packet or resident portal?',
  },
  apartment: {
    who: 'an apartment community',
    gain: 'New residents get furniture built and TVs mounted in their first week without calling the leasing office. A move-in perk at no cost to the community.',
    ask: 'Would it help to have our link for your move-in packet?',
  },
  realtor: {
    who: 'a real estate agent or team',
    gain: 'A closing gift buyers actually use: the furniture built and the TV mounted in the new house. Buyers remember the agent who made move-in easy.',
    ask: 'Would our link be useful for your closing folders?',
  },
  mover: {
    who: 'a moving company',
    gain: 'Your crews move it in, we put it together, so customers are not left with boxes after the truck leaves. We never do moving, and we send customers who need movers your way.',
    ask: 'Want a link your team can hand customers after a move?',
  },
  furniture: {
    who: 'a furniture, mattress or fitness store',
    gain: 'Staff can answer "can someone put this together?" at the register without the store staffing assembly.',
    ask: 'Would a link your staff can give buyers be useful?',
  },
});

export const OUTREACH_LIMITS = Object.freeze({
  subjectMaxChars: 60,
  subjectMaxWords: 7,
  introMaxWords: 90,
  followUpMaxWords: 60,
  replyMaxWords: 120,
});

/** Added by code to every outbound email, never written by a model. */
export function outreachSignature() {
  return [
    '',
    OUTREACH_SENDER_NAME,
    `${OUTREACH_PHONE} · ${OUTREACH_SITE}`,
    '',
    'Not interested? Reply "no" and we will not email again.',
    businessPostalAddress(),
  ].join('\n');
}

function words(text) { return String(text || '').trim().split(/\s+/).filter(Boolean).length; }

const OFF_BRAND = [
  { code: 'founder_voice', why: 'written as one person, not the business', re: /\b(travis|i|i'm|i'd|i've|i'll|my|me)\b/i },
  { code: 'cheap_positioning', why: 'cheap or discount positioning', re: /\b(cheap|cheapest|bargain|discount\w*|deal|deals|lowest price)\b/i },
  { code: 'money_offer', why: 'offers the partner money or commission', re: /\b(commission|kickback|referral fee|pay you|paid per|revenue share|rev share)\b/i },
  { code: 'pressure', why: 'pressure or hype', re: /!|\b(act now|limited time|don't miss|amazing|incredible|best in)\b/i },
  { code: 'invented_offer', why: 'an offer the business has not made', re: /\b(free (?:service|assembly|installation|job)|\d+\s*%\s*off|coupon|promo code)\b/i },
  { code: 'local_claim', why: 'claims pros, an office or coverage in their area', re: /\b(local (?:pros?|team|crews?|techs?)|(?:pros?|team|crews?) (?:in|near|around) your (?:area|neighborhood|city|community)|we(?:'re| are) (?:local|based (?:in|near))|right (?:here )?in your (?:area|neighborhood|city)|serv(?:e|ing) your (?:area|neighborhood|city))\b/i },
];

/**
 * Every reason a piece of outreach copy may not go out: [{ code, why, match }].
 * Empty means it may. `links` are the only URLs allowed in it.
 */
export function outreachCopyViolations(text, { maxWords, links = [] } = {}) {
  const value = String(text || '');
  const out = findClaimViolations(value);
  for (const rule of OFF_BRAND) {
    const m = value.match(rule.re);
    if (m) out.push({ code: rule.code, why: rule.why, match: m[0] });
  }
  if (maxWords && words(value) > maxWords) out.push({ code: 'too_long', why: `over ${maxWords} words`, match: String(words(value)) });
  const urls = value.match(/https?:\/\/\S+|www\.\S+/gi) || [];
  for (const url of urls) {
    if (!links.some(link => url.replace(/[.,)]+$/, '') === link)) out.push({ code: 'unapproved_link', why: 'a link that is not the partner link', match: url });
  }
  if (!value.trim()) out.push({ code: 'empty', why: 'no text', match: '' });
  return out;
}

export function subjectViolations(subject) {
  const value = String(subject || '').trim();
  const out = outreachCopyViolations(value, {});
  if (!value) out.push({ code: 'empty_subject', why: 'no subject', match: '' });
  if (value.length > OUTREACH_LIMITS.subjectMaxChars) out.push({ code: 'subject_long', why: `over ${OUTREACH_LIMITS.subjectMaxChars} characters`, match: value });
  if (words(value) > OUTREACH_LIMITS.subjectMaxWords) out.push({ code: 'subject_words', why: `over ${OUTREACH_LIMITS.subjectMaxWords} words`, match: value });
  if (/^[^a-z]*$/.test(value) && /[A-Z]{4,}/.test(value)) out.push({ code: 'subject_caps', why: 'all capitals', match: value });
  return out;
}

export function wordCount(text) { return words(text); }

/**
 * Up to `count` partners, taken in turn from each metro (OUTREACH_METROS first,
 * anything else after), so a metro with a long list never crowds out the rest.
 * `turn` rotates which metro goes first from one run to the next.
 */
export function pickAcrossMetros(rows = [], count = 1, turn = 0) {
  const groups = new Map();
  for (const row of rows) {
    const metro = partnerMarket(row) || 'other';
    if (!groups.has(metro)) groups.set(metro, []);
    groups.get(metro).push(row);
  }
  const order = [...OUTREACH_METROS.filter(m => groups.has(m)), ...[...groups.keys()].filter(m => !OUTREACH_METROS.includes(m))];
  if (!order.length) return [];
  const start = ((turn % order.length) + order.length) % order.length;
  const rotated = [...order.slice(start), ...order.slice(0, start)];
  const picked = [];
  for (let round = 0; picked.length < count; round += 1) {
    let added = false;
    for (const metro of rotated) {
      const row = groups.get(metro)[round];
      if (row && picked.length < count) { picked.push(row); added = true; }
    }
    if (!added) break;
  }
  return picked;
}

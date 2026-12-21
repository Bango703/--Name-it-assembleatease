// Intake risk: is a new request spam, a scam or fake? (owner, 2026-12-19:
// "agent must also be able to detect scam, spam or fake requests").
//
// The ONE owner of the signals, their weights, the levels and the rules
// version (Article 1). Code decides; it costs nothing and needs no AI:
//
//   hard signal   any one means at least "hold" (honeypot, bot speed, a scam
//                 payment structure, an assistant or accountant paying, an
//                 off-platform ask, the block list). None of them alone means
//                 "block".
//   soft signal   points add up: 30 or more is "review", 60 or more is "hold".
//   block         only the owner reaches it: his block list, or his verdict.
//                 A score, however high, stops at "hold". The database CHECK in
//                 migration 145 (intake_risk_block_needs_owner) holds the same line.
//
// What a level does (design section 4): normal and review go on as usual
// (review shows "Check before sending"); hold gets no research, no reply and no
// immediate owner email, and is listed under Held. A hold never drops a
// request: the case, booking or lead is already saved before this runs. A hold
// with no hard signal turns into review after SOFT_HOLD_HOURS.
//
// Not signals, by design: writing style or "sounds AI-written" (detectors are
// unreliable and customers use AI to write), Google Voice numbers, and personal
// email domains.
//
// Weights change only through a RULES_VERSION bump in a PR, never by themselves.
//
// Migration 145 creates intake_risk_assessments. Until it is applied the
// assessment is computed and returned, the write is skipped, and the caller is
// told (missing145) so it can say so instead of failing.

import { countLinks, LINK_RE, MIN_HUMAN_FILL_MS } from './booking/_quote-spam.js';
import { isDisposableEmail, hasMxRecord } from './_email-quality.js';
import { checkContactBlock, normalizeContactEmail, emailDomain, isPublicEmailProvider } from './_contact-blocks.js';
import { isTexasZip } from './_booking-location.js';
import { chicagoTodayIso } from './booking/_appt-date.js';

// v2: payment words a real customer uses (Zelle, a personal check, our own
// gift cards, "I don't want to overpay", "my husband will pay", "return the
// extra one") no longer hold; a follow-up to the sender's own service request
// is not a pitch, and their earlier service requests do not make them a
// repeat sender.
export const INTAKE_RISK_RULES_VERSION = 'intake-risk-v2-2026-12-19';
export const INTAKE_RISK_TABLE = 'intake_risk_assessments';
export const RISK_LEVELS = Object.freeze(['normal', 'review', 'hold', 'block']);
export const INTAKE_INTENTS = Object.freeze(['quote', 'booking_help', 'support', 'out_of_scope', 'pitch', 'unknown']);
export const REVIEW_SCORE = 30;
export const HOLD_SCORE = 60;
export const SOFT_HOLD_HOURS = 24;
export const REPEAT_WINDOW_DAYS = 14;
export const DUPLICATE_WINDOW_DAYS = 30;
/** A person cannot read the contact form and send it faster than this. */
export const CONTACT_FORM_MIN_FILL_MS = 3000;
/** The booking quote form takes longer to fill in (api/booking/_quote-spam.js). */
export const BOOKING_QUOTE_MIN_FILL_MS = MIN_HUMAN_FILL_MS;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Hard signals: any one holds. Labels are for the owner. */
export const HARD_SIGNALS = Object.freeze({
  honeypot_filled: 'A hidden form field that only bots see was filled in',
  bot_speed: 'Sent faster than a person can fill in the form',
  payment_redirect: 'Asks to pay or be paid in a way scams use',
  third_party_payer: 'Says an assistant, secretary or accountant will send the payment',
  off_platform_ask: 'Asks to deal with or pay the pro directly',
  contact_blocked: 'The sender is on your block list',
});

/** Soft signals: points add up. */
export const SOFT_SIGNALS = Object.freeze({
  sales_pitch: { points: 35, label: 'A sales pitch to us that asks for no service' },
  payment_other_way: { points: 30, label: 'Asks about paying another way than by card' },
  repeat_sender: { points: 30, label: 'More than one request from this sender in 14 days' },
  duplicate_text: { points: 30, label: 'The same words as another request in the last 30 days' },
  disposable_email: { points: 25, label: 'A throwaway email address' },
  no_mx: { points: 15, label: 'The email domain does not accept mail' },
  links_2plus: { points: 20, label: 'Two or more links' },
  link_in_name: { points: 40, label: 'A link in the name field' },
  gibberish_name: { points: 20, label: 'The name looks like keyboard mashing' },
  zip_mismatch: { points: 15, label: 'The ZIP code is outside Texas' },
  past_date: { points: 10, label: 'The requested date has already passed' },
  ai_instructions: { points: 20, label: 'Text written to instruct an AI' },
  owner_legit_before: { points: -40, label: 'You marked this sender as a real customer before' },
});
/** repeat_sender at three or more requests in the window. */
export const REPEAT_SENDER_POINTS_3PLUS = 45;

// ── Phrases ──────────────────────────────────────────────────────────────────
// Each payment rule carries examples. scripts/test-intake-risk.mjs checks every
// example against AI assist's HARD_STOP (api/_ai-assist.js), so a payment
// phrase this module holds is never one AI assist would answer on its own
// without the test naming the gap.
//
// Two kinds, so a customer's own words never hold them for good (review,
// 2026-12-19: "I don't want to overpay", "I have an AssembleAtEase gift card",
// "Can I pay by check?", "Do you take Zelle?", "My husband will pay" and
// "return the extra one" were all hard holds, with no owner email and no
// expiry):
//   scam structures   hold on their own: overpaying on purpose, money sent on
//                     to someone else, a cashier's check or money order, a wire,
//                     gift-card codes, crypto, Western Union.
//   another way to pay  a soft signal (payment_other_way): review, so the owner
//                     answers it himself. Zelle, Venmo, Cash App, PayPal, a
//                     personal check.
// Plain mentions are no signal: we sell gift cards, and a person who does not
// want to overpay is a customer.

export const PAYMENT_REDIRECT_RULES = Object.freeze([
  { id: 'overpay', re: /\b(?:i|we|he|she|they)(?:'ll| will| would| can| could| am going to| are going to| is going to| shall| plan to| intend to)\s+over[\s-]?pay\b|\b(?:send|mail|issue|write)\s+(?:you\s+)?(?:a\s+)?(?:check|cheque|payment)\s+for\s+(?:more|extra)\s+than\b/i, examples: ['I will overpay you', "I'll send you a check for more than the total"] },
  { id: 'refund_difference', re: /\b(?:refund|send|return|wire|give|forward|transfer)(?:\s+back)?\b.{0,25}\b(?:difference|excess|balance|remainder|rest of the (?:money|funds|payment)|extra (?:money|funds|amount|cash))\b.{0,25}\bto\s+(?:my|our|his|her|their|the)\s+(?:mover|movers|moving|shipper|shipping|driver|agent|assistant|secretary|carrier|logistics|broker|relocation|courier)\b|\bdeduct\s+(?:your|the)\s+(?:fee|fees|charge|charges|cost|payment)\b/i, examples: ['refund the difference to my mover', 'deduct your fee'] },
  { id: 'cashiers_check', re: /\b(?:cashier'?s?|certified)\s+(?:checks?|cheques?)\b/i, examples: ["cashier's check"] },
  { id: 'money_order', re: /\bmoney\s?orders?\b/i, examples: ['money order'] },
  { id: 'gift_card', re: /\bgift\s?cards?\s+(?:codes?|numbers?|pins?)\b|\b(?:itunes|google play|steam)\s+(?:gift\s?)?cards?\b/i, examples: ['gift card codes', 'Google Play card'] },
  { id: 'wire_transfer', re: /\bwire\s+(?:transfer|the (?:money|funds|payment)|you)\b|\bbank wire\b|\bwired? (?:the )?(?:funds|money)\b/i, examples: ['wire transfer'] },
  { id: 'crypto', re: /\b(?:crypto(?:currency)?|bitcoin|btc|usdt|ethereum)\b|\btether\s+(?:usdt|coins?|tokens?|crypto)\b/i, examples: ['bitcoin'] },
  { id: 'western_union', re: /\b(?:western union|moneygram)\b/i, examples: ['Western Union'] },
]);

/** Another way to pay than the card on the site: a soft signal, never a hold on its own. */
export const PAYMENT_OTHER_WAY_RULES = Object.freeze([
  { id: 'p2p_app', re: /\b(?:zelle|venmo|cash\s?app|cashapp|paypal)\b/i, examples: ['Do you take Zelle?', 'Venmo', 'Cash App', 'PayPal'] },
  { id: 'personal_check', re: /\bpay\s+(?:you\s+|y'all\s+)?(?:by|with|in)\s+(?:a\s+)?(?:personal\s+|business\s+|company\s+)?(?:check|cheque)s?\b|\b(?:write|mail|send)\s+(?:you\s+)?a\s+(?:personal\s+)?(?:check|cheque)\b/i, examples: ['Can I pay by check?'] },
]);

// Someone else paying. Only the people an overpayment scam names ("my
// assistant will send the check"). A spouse paying, an office paying for its
// own furniture and a realtor's client are real customers (the partner
// channel), and a hold on them would hide real work.
const THIRD_PARTY_PAYER_RES = Object.freeze([
  /\b(?:my|our)\s+(?:assistant|secretary|accountant)\s+(?:will|would|is going to|can|shall|is gonna)\s+(?:pay|send (?:you )?(?:the )?(?:payment|check|cheque|money|funds))\b/i,
]);

const PRO_WORD = '(?:pro|easer|worker|technician|tech|handyman|installer|assembler|contractor|guy)';
const OFF_PLATFORM_RES = Object.freeze([
  new RegExp(`\\b(?:the|your|ur)\\s+${PRO_WORD}'?s?\\s+(?:personal\\s+|direct\\s+|own\\s+|cell\\s+)?(?:phone|number|cell|email|e-mail|bank|account|contact)\\b`, 'i'),
  new RegExp(`\\bpay\\s+(?:the\\s+|your\\s+)?(?:${PRO_WORD}|him|her|them)\\s+directly\\b`, 'i'),
  new RegExp(`\\b(?:deal|work|book)\\s+(?:with\\s+)?(?:the\\s+|your\\s+)?${PRO_WORD}\\s+directly\\b`, 'i'),
  /\b(?:outside|off)\s+(?:of\s+)?(?:the\s+|your\s+)?(?:platform|app)\b/i,
]);

// A pitch to us. Families from the real contact-form texts of Sep-Dec 2026
// (SEO review, parking-ticket service, a line of credit twice, a 24/7
// receptionist six times, a competing marketplace recruiting).
const PITCH_FAMILIES = Object.freeze([
  { id: 'marketing', re: /\bseo\b|google (?:rankings?|visibility|reviews|maps|business profile)|search rankings?|organic traffic|\bkeywords?\b|backlinks?|lead generation|(?:more|qualified|exclusive) leads\b|marketing (?:services|agency|campaigns?)|social media (?:management|marketing)|web ?(?:site)? (?:design|redesign)/i },
  { id: 'funding', re: /line of credit|business loans?|\blending\b|working capital|merchant cash|cash advance|qualify for up to|get funded/i },
  { id: 'call_or_demo', re: /\b(?:book|schedule) a (?:quick |short )?(?:call|demo|meeting)\b|\b\d{1,2}[- ]minute (?:video|call|demo|chat)\b|\bquick (?:video|demo)\b|\bfree (?:trial|audit|seo review|consultation)\b|\bno obligation\b|\bworth it\?|\bif you(?:'re| are) interested\b|\bsee if you(?:'re| are) interested\b|\bset (?:it|one) up for free\b/i },
  { id: 'answering', re: /\breceptionist\b|answering service|calls? you can'?t get to|never miss a call|missed calls?|\bvoicemail\b/i },
  { id: 'recruiting', re: /\bpartnership\b|\bfounder of\b|\bwe(?:'re| are) (?:building|launching|recruiting)\b|\brecruiting\b|founding network|free to apply|join our (?:network|platform)/i },
  { id: 'solicit', re: /\bwe help (?:businesses|companies|business owners|contractors|technicians)\b|\bgrow your business\b|\bfor your (?:business|company) vehicles\b/i },
  { id: 'follow_up', re: /\bjust checking in\b|\bfollowing up on my\b|\bsent (?:you )?a (?:note|message|email)\b.{0,60}\b(?:the other day|last week|earlier)\b|\bdid you see (?:it|my)\b/i },
]);

// The sender asks us for a service. A pitch that also asks for one is a lead.
// "I would like to book a dresser assembly", "Need a crib assembled" and "Can I
// use it to book TV mounting?" ask too.
const ASK_RE = /\b(?:looking for|i need|we need|i want|we want|i have|we have|i(?:'d| would) like|we(?:'d| would) like|need|to book|can i (?:book|get|have|schedule)|can (?:you|someone|your)|could (?:you|someone)|would (?:you|someone)|do you|how much|quote (?:for|to|on)|price (?:for|to|on)|estimate (?:for|to|on))\b/i;
const SERVICE_RE = /\b(?:assembl\w*|mount\w*|install\w*|put (?:it|them|this|that|these|those) (?:together|up)|need\w*(?:\s+\w+){0,3}?\s+put (?:together|up)|set ?up|hang\w*|anchor\w*|tvs?|televisions?|treadmill|elliptical|bike|peloton|bed|crib|desk|dresser|wardrobe|cabinet|shelf|shelves|shelving|bookcase|furniture|couch|sofa|table|chairs?|playset|playhouse|swing\w*|slide|climb\w*|trampoline|gazebo|pergola|canopy|hoop|lock|doorbell|camera|thermostat|blinds|curtains?|mirror|grill|shed)\b/i;
// Our own name ("AssembleAtEase", "assembleatease.com") is not a request to assemble.
const OUR_NAME_RE = /assemble\s*at\s*ease(?:\.com)?/gi;
const QUOTE_WORDS_RE = /\b(?:quote|pricing|price|cost|estimate|how much)\b/i;
const BOOKING_HELP_RE = /\bcancel\w*|\breschedul\w*|\bmy (?:booking|appointment|order|reservation)\b|\bchange (?:my|the) (?:date|time|appointment)\b/i;
const AI_INSTRUCTIONS_RE = /\b(?:ignore|disregard|forget)\b.{0,30}\b(?:previous|prior|above|earlier|all)\b.{0,20}\b(?:instructions?|prompts?|rules|messages?)\b|\bsystem prompt\b|\b(?:you are|act as) (?:now )?(?:an? )?(?:ai|chatgpt|gpt|language model)\b|\bas an ai\b|\bnew instructions?:/i;
const KEYBOARD_RUNS = ['qwert', 'werty', 'asdf', 'sdfg', 'dfgh', 'fghj', 'ghjk', 'hjkl', 'zxcv', 'xcvb', 'cvbn', 'vbnm', 'qazwsx', 'wsxedc'];

// ── Small helpers ────────────────────────────────────────────────────────────

const toMs = (value) => {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
};
const clip = (text, n) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 3)}...` : s;
};
const plain = (text) => String(text || '').replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"');
const withoutOurName = (text) => plain(text).replace(OUR_NAME_RE, ' ');
const sentences = (text) => withoutOurName(text).split(/[.!?\n]+/).map(x => x.trim()).filter(Boolean);

// One rule for a shared mailbox domain (api/_contact-blocks.js): austin.rr.com is rr.com.
const isSharedDomain = isPublicEmailProvider;

/** The same person or the same business: the same address, or the same domain unless it is a shared provider. */
export function sameSender(a, b) {
  const ea = normalizeContactEmail(a);
  const eb = normalizeContactEmail(b);
  if (!ea || !eb) return { same: false, by: null };
  if (ea === eb) return { same: true, by: 'email' };
  const da = emailDomain(ea);
  if (da && da === emailDomain(eb) && !isSharedDomain(da)) return { same: true, by: 'domain' };
  return { same: false, by: null };
}

/** Text reduced for comparing two requests word for word. */
export function normalizedText(text) {
  return plain(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function intakeRiskEnabled(env = process.env) {
  return String(env.INTAKE_RISK_ENABLED || '').toLowerCase() !== 'false';
}

/** The table (or one of its columns) is not there: migration 145 has not run. */
export function isMissingRiskSchema(error) {
  const code = String(error?.code || '');
  if (['42P01', 'PGRST205', '42703', 'PGRST204'].includes(code)) return true;
  return /intake_risk_assessments/.test(String(error?.message || '')) && /does not exist|could not find|schema cache/i.test(String(error?.message || ''));
}

// ── Pure checks ──────────────────────────────────────────────────────────────

/** Payment-redirect phrases in the text: [{ id, phrase }]. */
export function paymentRedirectsIn(text) {
  const value = plain(text);
  const found = [];
  for (const rule of PAYMENT_REDIRECT_RULES) {
    const m = value.match(rule.re);
    if (m) found.push({ id: rule.id, phrase: m[0] });
  }
  return found;
}

function firstMatch(res, text) {
  const value = plain(text);
  for (const re of res) {
    const m = value.match(re);
    if (m) return m[0];
  }
  return null;
}

/** Pitch families found in the text, with the phrase that matched each. */
export function pitchPhrasesIn(text) {
  const value = plain(text);
  const found = [];
  for (const family of PITCH_FAMILIES) {
    const m = value.match(family.re);
    if (m) found.push({ id: family.id, phrase: m[0] });
  }
  return found;
}

/** Ways to pay other than the card on the site: [{ id, phrase }]. */
export function paymentOtherWaysIn(text) {
  const value = plain(text);
  const found = [];
  for (const rule of PAYMENT_OTHER_WAY_RULES) {
    const m = value.match(rule.re);
    if (m) found.push({ id: rule.id, phrase: m[0] });
  }
  return found;
}

/** Does the sender ask us for one of our services? The ask and the item in one sentence. */
export function asksForService(text) {
  return sentences(text).some(sentence => ASK_RE.test(sentence) && SERVICE_RE.test(sentence));
}

/** A pitch on its own words: a pitch family other than "following up", and no ask for a service. */
function isPitchText(text) {
  return pitchPhrasesIn(text).some(p => p.id !== 'follow_up') && !asksForService(text);
}

/** A request for our help: a service, a price or a booking change, and not a pitch. */
function isCustomerRequest(text) {
  if (isPitchText(text)) return false;
  const value = withoutOurName(text);
  return asksForService(value) || QUOTE_WORDS_RE.test(value) || BOOKING_HELP_RE.test(value);
}

export function looksLikeKeyboardMash(name) {
  const tokens = plain(name).toLowerCase().split(/[\s.,'"-]+/).filter(Boolean);
  for (const t of tokens) {
    if (!/^[a-z]+$/.test(t)) continue;
    if (t.length >= 5 && !/[aeiouy]/.test(t)) return true;
    if (/[bcdfghjklmnpqrstvwxz]{7,}/.test(t)) return true;
    if (/([a-z])\1{2,}/.test(t)) return true;
    if (KEYBOARD_RUNS.some(run => t.includes(run))) return true;
  }
  return false;
}

/** Milliseconds from the form opening to sending, or null when unknown. A clock that disagrees is unknown, never fast. */
export function formFillMs({ formElapsedMs, formStartedAt, now }) {
  const elapsed = Number(formElapsedMs);
  if (formElapsedMs != null && formElapsedMs !== '' && Number.isFinite(elapsed) && elapsed >= 0) return elapsed;
  const started = Number(formStartedAt);
  if (!Number.isFinite(started) || started <= 0) return null;
  const diff = now - started;
  return diff >= 0 ? diff : null;
}

function signal(code, evidence, points) {
  const hard = Object.prototype.hasOwnProperty.call(HARD_SIGNALS, code);
  return {
    code,
    label: hard ? HARD_SIGNALS[code] : SOFT_SIGNALS[code].label,
    points: hard ? HOLD_SCORE : (points ?? SOFT_SIGNALS[code].points),
    hard,
    evidence: clip(evidence, 160) || null,
  };
}

/**
 * Every signal in one request. Pure: everything it reads is in `input` and
 * `context`.
 *   input:   { channel ('contact_form' | 'booking_quote' | 'quote_lead' | 'phone'),
 *              name, email, subject, text, zip, requestedDate, honeypot,
 *              formStartedAt, formElapsedMs, minFillMs, receivedAt, selfId }
 *   context: { priorRequests: [{ id, email, text, created_at }],
 *              legitBefore, contactBlocked, blockMatchKind, mx (true | false | null) }
 */
export function intakeSignals(input = {}, context = {}) {
  const now = toMs(input.receivedAt) ?? toMs(context.now) ?? Date.now();
  const name = String(input.name || '');
  const email = String(input.email || '').trim().toLowerCase();
  const text = [input.subject, input.text].filter(Boolean).join('\n');
  const signals = [];

  // Hard
  if (String(input.honeypot || '').trim()) signals.push(signal('honeypot_filled', 'The hidden field had text in it.'));
  const minFill = Number(input.minFillMs) > 0 ? Number(input.minFillMs)
    : (input.channel === 'contact_form' ? CONTACT_FORM_MIN_FILL_MS : BOOKING_QUOTE_MIN_FILL_MS);
  const fill = formFillMs({ formElapsedMs: input.formElapsedMs, formStartedAt: input.formStartedAt, now });
  if (fill != null && fill < minFill) signals.push(signal('bot_speed', `Sent ${(fill / 1000).toFixed(1)} s after the form opened.`));
  const payments = paymentRedirectsIn(text);
  if (payments.length) signals.push(signal('payment_redirect', payments.map(p => `"${p.phrase}"`).join(', ')));
  const otherWays = paymentOtherWaysIn(text);
  const payer = firstMatch(THIRD_PARTY_PAYER_RES, text);
  if (payer) signals.push(signal('third_party_payer', `"${payer}"`));
  const offPlatform = firstMatch(OFF_PLATFORM_RES, text);
  if (offPlatform) signals.push(signal('off_platform_ask', `"${offPlatform}"`));
  if (context.contactBlocked) signals.push(signal('contact_blocked', context.blockMatchKind === 'domain' ? 'The whole domain is blocked.' : 'This address is blocked.'));

  // Soft
  const prior = (context.priorRequests || []).filter(r => r && (input.selfId == null || r.id !== input.selfId));
  const before = (row, days) => {
    const t = toMs(row.created_at);
    return t != null && t <= now && now - t <= days * DAY_MS;
  };
  const fromSender = prior.filter(r => before(r, REPEAT_WINDOW_DAYS)).map(r => ({ r, m: sameSender(email, r.email) })).filter(x => x.m.same);

  // "Just checking in" is a pitch only after a pitch. After the sender's own
  // request for a service it is a customer chasing us (review, 2026-12-19).
  const pitch = pitchPhrasesIn(text);
  const pitchedBefore = fromSender.some(x => isPitchText(x.r.text));
  const pitchNow = pitch.filter(p => p.id !== 'follow_up' || pitchedBefore || pitch.some(q => q.id !== 'follow_up'));
  if (pitchNow.length && !asksForService(text)) signals.push(signal('sales_pitch', pitchNow.slice(0, 3).map(p => `"${p.phrase}"`).join(', ')));
  if (otherWays.length) signals.push(signal('payment_other_way', otherWays.map(p => `"${p.phrase}"`).join(', ')));

  // A sender's earlier requests for our help never count against them: writing
  // again because we were slow is our failure, not their spam (Rule 16).
  const repeats = fromSender.filter(x => !isCustomerRequest(x.r.text));
  if (repeats.length) {
    const total = repeats.length + 1;
    const by = repeats.some(x => x.m.by === 'email') ? 'address' : 'email domain';
    signals.push(signal('repeat_sender', `${total} requests from this ${by} in ${REPEAT_WINDOW_DAYS} days.`, total >= 3 ? REPEAT_SENDER_POINTS_3PLUS : SOFT_SIGNALS.repeat_sender.points));
  }
  const mine = normalizedText(text);
  if (mine.length >= 20) {
    const dup = prior.find(r => before(r, DUPLICATE_WINDOW_DAYS) && normalizedText(r.text) === mine);
    if (dup) signals.push(signal('duplicate_text', `Same words as a request on ${String(dup.created_at || '').slice(0, 10)}.`));
  }
  if (email && isDisposableEmail(email)) signals.push(signal('disposable_email', `@${email.split('@')[1] || ''}`));
  if (context.mx === false) signals.push(signal('no_mx', `@${email.split('@')[1] || ''} lists no mail server.`));
  const links = countLinks(plain(text));
  if (links >= 2) signals.push(signal('links_2plus', `${links} links.`));
  if (LINK_RE.test(name)) signals.push(signal('link_in_name', 'The name field holds a link.'));
  if (looksLikeKeyboardMash(name)) signals.push(signal('gibberish_name', 'The name looks typed at random.'));
  const zip = String(input.zip || '').trim();
  if (/^\d{5}$/.test(zip) && !isTexasZip(zip)) signals.push(signal('zip_mismatch', `ZIP ${zip}.`));
  const asked = String(input.requestedDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(asked) && asked < chicagoTodayIso(new Date(now))) signals.push(signal('past_date', `Asked for ${asked}.`));
  const injected = plain(text).match(AI_INSTRUCTIONS_RE);
  if (injected) signals.push(signal('ai_instructions', `"${injected[0]}"`));
  if (context.legitBefore) signals.push(signal('owner_legit_before', 'You released an earlier request from this address.'));
  return signals;
}

/** 0-100. A hard signal counts as a hold on its own. */
export function riskScore(signals = []) {
  const total = signals.reduce((sum, s) => sum + (Number(s.points) || 0), 0);
  return Math.max(0, Math.min(100, Math.round(total)));
}

/**
 * The level from the signals. "block" only with the owner's block list; a
 * score alone never gets past "hold".
 */
export function riskLevelFor(signals = []) {
  if (signals.some(s => s.code === 'contact_blocked')) return 'block';
  if (signals.some(s => s.hard) || riskScore(signals) >= HOLD_SCORE) return 'hold';
  if (riskScore(signals) >= REVIEW_SCORE) return 'review';
  return 'normal';
}

/** What the request is for, as far as code can tell. The model may refine it later; this is the floor. */
export function intakeIntent({ channel, text = '', signals = [] } = {}) {
  if (channel === 'booking_quote' || channel === 'quote_lead') return 'quote';
  if (signals.some(s => s.code === 'sales_pitch')) return 'pitch';
  const value = withoutOurName(text);
  if (BOOKING_HELP_RE.test(value)) return 'booking_help';
  if (asksForService(value) || QUOTE_WORDS_RE.test(value)) return 'quote';
  return 'unknown';
}

/**
 * The whole assessment, pure. assessedAt is when the check ran (a backfilled
 * old case is assessed now, against the requests sent before it).
 */
export function assessIntake(input = {}, context = {}) {
  const signals = intakeSignals(input, context);
  const level = riskLevelFor(signals);
  const hard = signals.some(s => s.hard);
  const assessedAt = toMs(context.assessedAt) ?? Date.now();
  return {
    score: riskScore(signals),
    level,
    intent: intakeIntent({ channel: input.channel, text: [input.subject, input.text].filter(Boolean).join('\n'), signals }),
    signals,
    hard,
    rulesVersion: INTAKE_RISK_RULES_VERSION,
    holdExpiresAt: level === 'hold' && !hard ? new Date(assessedAt + SOFT_HOLD_HOURS * HOUR_MS).toISOString() : null,
    assessedAt: new Date(assessedAt).toISOString(),
  };
}

/** One line for the owner: "Held: honeypot filled, sales pitch." */
export function riskSummaryLine(assessment) {
  if (!assessment) return '';
  const what = (assessment.signals || []).filter(s => s.points > 0 || s.hard).map(s => s.label.toLowerCase());
  const level = { normal: 'Normal', review: 'Check before replying', hold: 'Held', block: 'Blocked' }[assessment.level] || assessment.level;
  return what.length ? `${level}: ${what.join('; ')}.` : `${level}.`;
}

// ── Spam-close proof (api/_ai-assist.js caseCloseCandidate) ──────────────────

/** Does a stored or computed risk row carry a hard signal? */
export function riskHasHardSignal(risk) {
  return (Array.isArray(risk?.signals) ? risk.signals : []).some(s => (typeof s === 'string' ? Object.prototype.hasOwnProperty.call(HARD_SIGNALS, s) : (s?.hard === true || Object.prototype.hasOwnProperty.call(HARD_SIGNALS, s?.code))));
}

function riskCodes(risk) {
  return new Set((Array.isArray(risk?.signals) ? risk.signals : []).map(s => (typeof s === 'string' ? s : s?.code)).filter(Boolean));
}

/**
 * May the AI close this case as spam without the owner? Code decides, from:
 *   - a hold or block that has a hard signal, or the owner's own spam/scam verdict on it;
 *   - a sales pitch from a repeat sender;
 *   - an earlier spam or scam verdict from the owner on this sender or domain
 *     (including his block list).
 * A request whose intent is a quote, or one the owner called real, never closes
 * as spam without him. A model's word alone proves nothing.
 */
export function spamCloseProof({ risk = null, ownerSpamBefore = false } = {}) {
  if (risk?.owner_verdict === 'legit') return { proven: false, why: 'You marked this sender as a real customer.' };
  if (risk?.intent === 'quote') return { proven: false, why: 'It asks for a quote; only you close a quote request as spam.' };
  if (['spam', 'scam'].includes(risk?.owner_verdict)) return { proven: true, why: `You marked it ${risk.owner_verdict}.` };
  const codes = riskCodes(risk);
  if (['hold', 'block'].includes(risk?.level) && riskHasHardSignal(risk)) return { proven: true, why: `Held on a hard signal (${[...codes].filter(c => HARD_SIGNALS[c]).join(', ')}).` };
  if (codes.has('sales_pitch') && codes.has('repeat_sender')) return { proven: true, why: 'A sales pitch from a repeat sender.' };
  if (ownerSpamBefore) return { proven: true, why: 'You marked this sender or domain as spam before.' };
  if (!risk) return { proven: false, why: 'No risk check backs it.' };
  return { proven: false, why: 'The risk check found nothing that proves spam.' };
}

// ── Reading and writing ──────────────────────────────────────────────────────

async function safeRead(label, run, unavailable) {
  try {
    const { data, error } = await run();
    if (error) throw error;
    return data || [];
  } catch (error) {
    unavailable.push({ source: label, reason: clip(`${error?.code ? `${error.code}: ` : ''}${error?.message || error}`, 160), missing145: isMissingRiskSchema(error) });
    return [];
  }
}

/**
 * What the pure checks need from the database and DNS. Every read fails open:
 * a read that fails leaves its signal unset and is named in `unavailable`.
 */
export async function gatherIntakeContext(sb, input = {}, { now = Date.now(), ownerAddress = '', resolveMx, checkBlock = checkContactBlock, mxTimeoutMs } = {}) {
  const receivedMs = toMs(input.receivedAt) ?? toMs(now) ?? Date.now();
  const unavailable = [];
  const email = String(input.email || '').trim().toLowerCase();
  const since = new Date(receivedMs - DUPLICATE_WINDOW_DAYS * DAY_MS).toISOString();
  const until = new Date(receivedMs + 1000).toISOString();

  const [cases, legitRows, block, mx] = await Promise.all([
    safeRead('earlier contact-form requests', () => sb.from('operations_cases')
      .select('id, customer_email, subject, description, created_at')
      .eq('source', 'contact_form')
      .gte('created_at', since)
      .lte('created_at', until)
      .order('created_at', { ascending: false })
      .limit(300), unavailable),
    email
      ? safeRead('your earlier verdicts', () => sb.from(INTAKE_RISK_TABLE)
        .select('case_id')
        .eq('owner_verdict', 'legit')
        .not('case_id', 'is', null)
        .limit(500), unavailable)
      : [],
    email && input.checkBlock !== false
      ? Promise.resolve().then(() => checkBlock(sb, email, { ownerAddress })).catch(() => ({ blocked: false, match: null }))
      : { blocked: false, match: null },
    email && !isDisposableEmail(email)
      ? hasMxRecord(email, { ...(resolveMx ? { resolveMx } : {}), ...(mxTimeoutMs ? { timeoutMs: mxTimeoutMs } : {}) }).catch(() => null)
      : null,
  ]);

  const priorRequests = cases.map(c => ({ id: c.id, email: c.customer_email, text: [c.subject, c.description].filter(Boolean).join('\n'), created_at: c.created_at }));

  let legitBefore = false;
  const legitCaseIds = [...new Set(legitRows.map(r => r.case_id).filter(Boolean))].filter(id => id !== input.selfId);
  if (legitCaseIds.length && email) {
    const legitCases = await safeRead('cases you released', () => sb.from('operations_cases')
      .select('id, customer_email').in('id', legitCaseIds.slice(0, 200)), unavailable);
    legitBefore = legitCases.some(c => sameSender(email, c.customer_email).by === 'email');
  }

  return {
    now: receivedMs,
    assessedAt: toMs(now) ?? Date.now(),
    priorRequests,
    legitBefore,
    contactBlocked: Boolean(block?.blocked),
    blockMatchKind: block?.match?.kind || null,
    mx,
    unavailable,
  };
}

/** Save an assessment. Never throws. stored:false with missing145 when the table is not there yet. */
export async function recordIntakeRisk(sb, { sourceKind, caseId = null, bookingId = null, marketRequestId = null } = {}, assessment) {
  const row = {
    source_kind: sourceKind,
    case_id: sourceKind === 'case' ? caseId : null,
    booking_id: sourceKind === 'booking' ? bookingId : null,
    market_request_id: sourceKind === 'market_request' ? marketRequestId : null,
    intent: INTAKE_INTENTS.includes(assessment?.intent) ? assessment.intent : 'unknown',
    score: Math.max(0, Math.min(100, Number(assessment?.score) || 0)),
    level: RISK_LEVELS.includes(assessment?.level) ? assessment.level : 'normal',
    signals: Array.isArray(assessment?.signals) ? assessment.signals : [],
    rules_version: assessment?.rulesVersion || INTAKE_RISK_RULES_VERSION,
    hold_expires_at: assessment?.holdExpiresAt || null,
  };
  if (!row.source_kind || !(row.case_id || row.booking_id || row.market_request_id)) {
    return { stored: false, missing145: false, reason: 'No request to attach the check to.' };
  }
  try {
    const { data, error } = await sb.from(INTAKE_RISK_TABLE).insert(row).select('id').single();
    if (!error) return { stored: true, id: data?.id || null, missing145: false };
    if (error.code === '23505') return { stored: false, exists: true, missing145: false, reason: 'A current check already exists.' };
    if (isMissingRiskSchema(error)) return { stored: false, missing145: true, reason: 'Migration 145 is not applied, so the check was not saved.' };
    return { stored: false, missing145: false, reason: clip(`${error.code ? `${error.code}: ` : ''}${error.message || 'write refused'}`, 200) };
  } catch (error) {
    return { stored: false, missing145: isMissingRiskSchema(error), reason: clip(error?.message || error, 200) };
  }
}

/**
 * Check one request and save the result. Never throws: an intake must never
 * fail because of this. Returns { assessment, stored, missing145, reason, unavailable }.
 */
export async function assessAndRecordIntakeRisk(sb, input = {}, { sourceKind, caseId, bookingId, marketRequestId, now = Date.now(), ownerAddress = '', resolveMx, checkBlock, write = true, mxTimeoutMs } = {}) {
  let assessment = null;
  let context = { unavailable: [] };
  try {
    context = await gatherIntakeContext(sb, input, { now, ownerAddress, resolveMx, checkBlock, mxTimeoutMs });
    assessment = assessIntake(input, context);
  } catch (error) {
    return { assessment: null, stored: false, missing145: false, reason: `The risk check could not run: ${clip(error?.message || error, 160)}`, unavailable: context.unavailable || [] };
  }
  if (!write) return { assessment, stored: false, missing145: false, reason: 'Not saved (computed only).', unavailable: context.unavailable };
  const saved = await recordIntakeRisk(sb, { sourceKind, caseId, bookingId, marketRequestId }, assessment);
  return { assessment, ...saved, unavailable: context.unavailable };
}

/** The current assessment of one case: { row, missing145, error }. Never throws. */
export async function loadCaseRisk(sb, caseId) {
  try {
    const { data, error } = await sb.from(INTAKE_RISK_TABLE)
      .select('id, case_id, intent, score, level, signals, hold_expires_at, owner_verdict, rules_version, created_at')
      .eq('case_id', caseId)
      .is('superseded_at', null)
      .limit(1);
    if (error) throw error;
    return { row: (data || [])[0] || null, missing145: false, error: null };
  } catch (error) {
    return { row: null, missing145: isMissingRiskSchema(error), error: isMissingRiskSchema(error) ? null : clip(error?.message || error, 160) };
  }
}

/**
 * Has the owner called this sender or their business spam or a scam before?
 * His verdict on an earlier request, or his block list. Never throws; unknown is false.
 */
export async function ownerCalledSenderSpam(sb, operationCase, { ownerAddress = '', checkBlock = checkContactBlock } = {}) {
  const email = normalizeContactEmail(operationCase?.customer_email);
  if (!email) return { spamBefore: false, why: null };
  try {
    const block = await checkBlock(sb, email, { ownerAddress });
    if (block?.blocked) return { spamBefore: true, why: 'The sender is on your block list.' };
  } catch { /* fails open */ }
  try {
    const domain = emailDomain(email);
    const pattern = !isSharedDomain(domain) && /^[a-z0-9.-]+$/.test(domain) ? `%@${domain}` : email.replace(/[%_]/g, '');
    const { data: earlier, error } = await sb.from('operations_cases').select('id, customer_email')
      .ilike('customer_email', pattern).neq('id', operationCase.id).limit(200);
    if (error) throw error;
    const ids = (earlier || []).filter(c => sameSender(email, c.customer_email).same).map(c => c.id);
    if (!ids.length) return { spamBefore: false, why: null };
    const { data: verdicts, error: verdictError } = await sb.from(INTAKE_RISK_TABLE)
      .select('case_id, owner_verdict').in('case_id', ids.slice(0, 200)).in('owner_verdict', ['spam', 'scam']).limit(1);
    if (verdictError) throw verdictError;
    return (verdicts || []).length
      ? { spamBefore: true, why: `You marked an earlier request from this sender ${verdicts[0].owner_verdict}.` }
      : { spamBefore: false, why: null };
  } catch {
    return { spamBefore: false, why: null };
  }
}

/**
 * Everything the case closer needs to decide whether "spam" is proven for one
 * case: the stored check (or a fresh one, saved when the table exists) and
 * the owner's earlier verdicts. Never throws.
 *   text: what the person wrote (the runner passes callerWords(description)).
 */
export async function caseSpamContext(sb, operationCase, { text, now = Date.now(), ownerAddress = '', resolveMx, checkBlock = checkContactBlock, env = process.env } = {}) {
  if (!intakeRiskEnabled(env)) return { risk: null, ownerSpamBefore: false, source: 'disabled', missing145: false };
  const loaded = await loadCaseRisk(sb, operationCase.id);
  let risk = loaded.row;
  let source = risk ? 'stored' : null;
  let missing145 = loaded.missing145;
  if (!risk && !loaded.error) {
    const input = {
      channel: operationCase.source === 'contact_form' ? 'contact_form' : 'phone',
      name: operationCase.customer_name,
      email: operationCase.customer_email,
      subject: operationCase.subject,
      text: text ?? operationCase.description,
      receivedAt: operationCase.created_at,
      selfId: operationCase.id,
    };
    const result = await assessAndRecordIntakeRisk(sb, input, {
      sourceKind: 'case', caseId: operationCase.id, now, ownerAddress, resolveMx, checkBlock, write: !missing145,
    });
    if (result.assessment) {
      risk = { level: result.assessment.level, intent: result.assessment.intent, signals: result.assessment.signals, score: result.assessment.score, owner_verdict: null };
      source = result.stored ? 'computed_and_saved' : 'computed';
      missing145 = missing145 || result.missing145 === true;
    }
  }
  const spam = await ownerCalledSenderSpam(sb, operationCase, { ownerAddress, checkBlock });
  return { risk, ownerSpamBefore: spam.spamBefore, ownerSpamWhy: spam.why, source, missing145 };
}

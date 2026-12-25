/**
 * The copy rules for campaign words, in English and Spanish
 * (docs/decisions/2026-12-25-seasonal-campaigns.md, section 6, G7).
 *
 * One function, campaignCopyProblems(), for every place campaign words are
 * written: the registry (checked by scripts/test-campaign-registry.mjs), and
 * from seasonal PR 2b/5 the owner's saved copy, the App Store promotional
 * text, the social season post and the seasonal notes. Kept off the booking
 * path on purpose: api/_campaigns.js does not import it.
 *
 * Each problem is { field, rule, message }; the message names the words and
 * what to do.
 */
import { findCustomerLanguageViolations, JUSTIFYING_PHRASES } from './_customer-language.js';
import { hardwarePromisesIn } from './_quote-agent.js';
import { hasEmoji, FOUNDER_VOICE } from './_easer-custom-notices.js';
import { ALL_TEXAS_CITIES } from '../scripts/lib/texas-cities.mjs';

/** Character limits per field (equal to the campaign_copy checks planned for migration 155). */
export const CAMPAIGN_COPY_LIMITS = Object.freeze({
  title: 32, headline: 60, support: 120, ctaLabel: 24, cue: 80, promoText: 170,
});

// Offers and urgency. No price in the system honours a sale, and the tone is
// premium-but-fair.
const CAMPAIGN_WORDS_EN = /\b(?:sales?|on sale|deals?|doorbusters?|discount(?:s|ed)?|cheap(?:er|est)?|bargains?|clearance|coupons?|promo(?:tion)?s?|limited[- ]time|hurry|last chance|while supplies last|free|save|savings)\b|\d+\s?%|\bpercent off\b|\b\d+\s?off\b/i;
const CAMPAIGN_WORDS_ES = /\b(?:descuentos?|ofertas?|rebajas?|promoci[oó]n(?:es)?|promos?|barat[oa]s?|gratis|ahorr[ao]s?|[uú]ltima oportunidad|tiempo limitado|apres[uú]rate)\b|\d+\s?%/i;
// Event names that belong to someone else. Say "the big game".
const EVENT_MARKS = /\bsuper\s*bowl\b|\bprime\s+(?:big\s+deal\s+)?days?\b|\bcyber\s+monday\b/i;
// A promise that the work is done before a date or event. "Before you book" is fine.
const COMPLETION_PROMISE_EN = /\bbefore (?:the (?:big )?(?:game|day|holidays?|season)|your guests|thanksgiving|christmas|the new year|the cooler months)\b/i;
const COMPLETION_PROMISE_ES = /\bantes (?:de|del) (?:la |las |el |los )?(?:navidad|partido|gran partido|fiestas?|acci[oó]n de gracias|a[nñ]o nuevo|tus invitados|invitados|temporada)\b/i;
const FIRST_PERSON_EXTRA = /\b(?:my|me|mine|myself)\b/i;
const MONEY = /[$¢£€]|\bUSD\b|\b\d+\s?(?:dollars?|bucks|d[oó]lares)\b/i;
const LINK = /https?:\/\/|\bwww\.|<[a-z/][^>]*>|\b[a-z0-9-]+\.(?:com|net|org|co|io)\b/i;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SENTENCES = /(?<=[.!?])\s+/;

// Ordinary words that are also Texas city names.
const COMMON_WORD_CITIES = new Set(['Manor', 'Temple']);
const CITY = new RegExp(`\\b(?:${[...new Set(ALL_TEXAS_CITIES.map(c => c?.name).filter(n => n && !COMMON_WORD_CITIES.has(n)))]
  .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`);

const LABELS = Object.freeze({
  title: 'The title', headline: 'The headline', support: 'The support line', ctaLabel: 'The button label',
  cue: 'The date line', promoText: 'The promotional text',
});

function sentenceWith(text, match) {
  return String(text).split(SENTENCES).find(s => s.includes(match)) || String(text);
}

/**
 * Every reason a set of campaign fields cannot be shown:
 *   fields: { title, headline, support, ctaLabel, cue, promoText } (any subset)
 *   lang:   'en' or 'es'
 * The cue may hold the one placeholder {anchor_long}.
 */
export function campaignCopyProblems(fields = {}, { lang = 'en' } = {}) {
  const problems = [];
  const add = (field, rule, message) => problems.push({ field, rule, message });
  for (const [field, raw] of Object.entries(fields)) {
    if (raw == null || raw === '') continue;
    const limit = CAMPAIGN_COPY_LIMITS[field];
    const label = LABELS[field] || field;
    if (!limit) { add(field, 'unknown_field', `There is no campaign field called ${field}.`); continue; }
    const text = String(raw);
    const length = [...text].length;
    if (length > limit) add(field, 'length', `${label} is ${length} characters. Keep it to ${limit} or fewer.`);
    if (/[\r\n]/.test(text)) add(field, 'one_line', `${label} must be one line.`);
    const tokens = [...text.matchAll(/\{([a-z_]+)\}/g)].map(m => m[1]);
    for (const token of tokens) {
      if (!(field === 'cue' && token === 'anchor_long')) add(field, 'token', `{${token}} is not a placeholder ${label.toLowerCase()} can use.`);
    }
    const words = text.replace(/\{[a-z_]+\}/g, 'Sunday');
    if (hasEmoji(words) || PICTOGRAPH.test(words.replace(/[©®™]/g, ''))) add(field, 'emoji', `Remove the emoji from: "${text}"`);
    const founder = words.match(FOUNDER_VOICE) || words.match(FIRST_PERSON_EXTRA);
    if (founder) add(field, 'first_person', `Write as we, the team, not as one person: "${sentenceWith(words, founder[0].trim())}"`);
    for (const hit of findCustomerLanguageViolations(words)) {
      add(field, 'customer_language', `"${hit.term}" is not shown to customers. Instead, ${hit.say}: "${sentenceWith(words, hit.term)}"`);
    }
    for (const sentence of words.split(SENTENCES)) {
      const phrase = JUSTIFYING_PHRASES.find(re => re.test(sentence));
      if (phrase) add(field, 'explains_rule', `Say the fact without the reason. Remove "${sentence.match(phrase)[0]}" from: "${sentence.trim()}"`);
    }
    for (const promise of hardwarePromisesIn(words)) add(field, 'hardware', `Pros bring tools only. Remove "${promise}" from: "${sentenceWith(words, promise)}"`);
    const offer = words.match(lang === 'es' ? CAMPAIGN_WORDS_ES : CAMPAIGN_WORDS_EN) || (lang === 'es' ? words.match(CAMPAIGN_WORDS_EN) : null);
    if (offer) add(field, 'offer', `Keep the tone premium. Remove "${offer[0]}" from: "${sentenceWith(words, offer[0])}"`);
    const mark = words.match(EVENT_MARKS);
    if (mark) add(field, 'event_mark', `"${mark[0]}" is another company's name. Say "the big game", or name the date: "${sentenceWith(words, mark[0])}"`);
    const promise = words.match(COMPLETION_PROMISE_EN) || words.match(COMPLETION_PROMISE_ES);
    if (promise) add(field, 'before_promise', `Do not promise the work before a date. Remove "${promise[0]}" from: "${sentenceWith(words, promise[0])}"`);
    const money = words.match(MONEY);
    if (money) add(field, 'money', `Prices come from the catalog, never the words. Remove "${money[0]}" from: "${sentenceWith(words, money[0])}"`);
    const city = words.match(CITY);
    if (city) add(field, 'city', `Keep campaign words city-neutral. Remove "${city[0]}" from: "${sentenceWith(words, city[0])}"`);
    if (LINK.test(words)) add(field, 'link', `Links come from the campaign's button, never the words: "${text}"`);
  }
  return problems;
}

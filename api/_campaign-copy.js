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

/** Character limits per field (equal to the campaign_copy checks planned for seasonal PR 2b's migration). */
export const CAMPAIGN_COPY_LIMITS = Object.freeze({
  title: 32, headline: 60, support: 120, ctaLabel: 24, cue: 80, promoText: 170,
});

// Offers and urgency. No price in the system honours a sale, and the tone is
// premium-but-fair.
const CAMPAIGN_WORDS_EN = /\b(?:sales?|on sale|deals?|doorbusters?|discount(?:s|ed)?|cheap(?:er|est)?|bargains?|clearance|coupons?|promo(?:tion)?s?|limited[- ]time|hurry|last chance|while supplies last|free|save|savings)\b|\d+\s?%|\bpercent off\b|\b\d+\s?off\b/i;
// Spanish words start and end on letters \b does not know (ú, ñ): a Spanish
// pattern is bounded by any Unicode letter or digit instead.
const LETTER = String.raw`[\p{L}\p{N}_]`;
const spanishWords = body => new RegExp(String.raw`(?<!${LETTER})(?:${body})(?!${LETTER})`, 'iu');
const CAMPAIGN_WORDS_ES = new RegExp(String.raw`(?<!${LETTER})(?:descuentos?|ofertas?|rebajas?|promoci[oó]n(?:es)?|promos?|barat[oa]s?|gratis|ahorr[ao]s?|[uú]ltima oportunidad|[uú]ltimos (?:lugares|d[ií]as)|(?:por )?tiempo limitado|apres[uú]rate)(?!${LETTER})|\d+\s?%`, 'iu');
// Event names that belong to someone else. Say "the big game".
const EVENT_MARKS = /\bsuper\s*bowl\b|\bprime\s+(?:big\s+deal\s+)?days?\b|\bcyber\s+monday\b/i;
// A promise that the work is done before, by or in time for a date or event.
// "Before you book" and "before drilling" are fine: neither is an event.
const HOLIDAYS_EN = String.raw`(?:the )?(?:big )?game day|(?:the )?kickoff|the (?:big )?game|the holidays?|the holiday season|thanksgiving(?: eve| day| weekend)?|christmas(?: eve| day| morning)?|(?:the )?new year(?:['’]?s)?(?: day| eve)?|(?:valentine|mother|father)['’]?s day|(?:memorial|labor|independence) day|the (?:4th|fourth) of july|july (?:4th|4|fourth)|halloween|easter|black friday`;
const COMPLETION_PROMISE_EN = new RegExp(String.raw`\b(?:(?:before|ahead of|in time for)\s+(?:${HOLIDAYS_EN}|the (?:big )?day|the season|your guests|(?:the )?guests arrive|the cooler months)|by\s+(?:${HOLIDAYS_EN}))\b`, 'i');
const COMPLETION_PROMISE_ES = spanishWords(String.raw`(?:antes (?:de|del)|a tiempo para) (?:la |las |el |los )?(?:navidad|nochebuena|partido|gran partido|fiestas?|acci[oó]n de gracias|a[nñ]o nuevo|tus invitados|invitados|temporada)`);
const FIRST_PERSON_EXTRA = /\b(?:my|me|mine|myself)\b/i;
const FIRST_PERSON_ES = spanishWords('yo|mi|mis|mí|conmigo');
// Pros bring tools only (api/_quote-agent.js holds the English rules).
const HARDWARE_ES = Object.freeze([
  spanishWords(String.raw`(?:incluimos|llevamos|traemos|ponemos|damos|proporcionamos|incluyen?|traen?|llevan?|proporcionan?)\s+(?:(?:el|la|los|las|un|una|unos|unas|tu|tus|su|sus|todos los|todas las)\s+)?(?:nuev[oa]s?\s+)?(?:soportes?|tornillos?|anclajes?|taquetes?|herrajes?|piezas?|bases? de pared)`),
  new RegExp(String.raw`(?:^|[.!?:¡¿]\s*)(?:(?:el|la|los|las|un|una)\s+)?(?:soportes?|tornillos?|anclajes?|taquetes?|herrajes?|piezas?)(?:\s+de\s+pared)?\s+incluid[oa]s?(?!${LETTER})`, 'iu'),
  spanishWords(String.raw`con\s+(?:el\s+|los\s+)?(?:soportes?|tornillos?|anclajes?|herrajes?)(?:\s+de\s+pared)?\s+incluid[oa]s?`),
]);
// Scarcity and doubt (api/_customer-language.js holds the English rules).
const SUPPLY_ES = spanishWords(String.raw`quedan poc[oa]s|poc[oa]s (?:lugares|horarios|fechas|cupos|espacios)|cupos? limitados?|(?:lugares|horarios|espacios) limitados|se llenan?|se est[aá]n? llenando|antes de que se llenen?|(?:alta|mucha) demanda|reserva (?:pronto|temprano)`);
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
    const founder = words.match(FOUNDER_VOICE) || words.match(FIRST_PERSON_EXTRA) || (lang === 'es' ? words.match(FIRST_PERSON_ES) : null);
    if (founder) add(field, 'first_person', `Write as we, the team, not as one person: "${sentenceWith(words, founder[0].trim())}"`);
    for (const hit of findCustomerLanguageViolations(words)) {
      add(field, 'customer_language', `"${hit.term}" is not shown to customers. Instead, ${hit.say}: "${sentenceWith(words, hit.term)}"`);
    }
    const supply = lang === 'es' ? words.match(SUPPLY_ES) : null;
    if (supply) add(field, 'customer_language', `"${supply[0]}" is not shown to customers. Say what the customer can book: "${sentenceWith(words, supply[0])}"`);
    for (const sentence of words.split(SENTENCES)) {
      const phrase = JUSTIFYING_PHRASES.find(re => re.test(sentence));
      if (phrase) add(field, 'explains_rule', `Say the fact without the reason. Remove "${sentence.match(phrase)[0]}" from: "${sentence.trim()}"`);
    }
    const hardware = [...hardwarePromisesIn(words), ...(lang === 'es' ? HARDWARE_ES.map(re => words.match(re)?.[0]).filter(Boolean) : [])];
    for (const raw of hardware) {
      const promise = raw.replace(/^[.!?:¡¿\s]+/, '');
      add(field, 'hardware', `Pros bring tools only. Remove "${promise}" from: "${sentenceWith(words, promise)}"`);
    }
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

// THE lead queue: every request someone sent us that is waiting on an answer.
//
// Owner, 2026-12-19: "why i dont have an special agent checking all cases or
// booking request for quotes?" A contact-form request from Fischer looked
// unanswered for 46 days. Quote bookings had an hourly alarm; contact-form and
// phone requests had none; started quotes had a daily email; and nothing could
// tell an unanswered request from one the household had already booked under
// another name (it had: AAE-WWWTOIWDQH, the next day, same town, same items).
//
// This module is the ONE owner of lead membership, state, next actor and reply
// deadline. Live Ops, ops-alert, the daily summary and quote-lead-alert all
// call buildLeadQueue(); none of them decides for itself what a lead is, so
// they cannot disagree (Articles 1-3). The queue is computed from the source
// tables on every call and never stored. It reads only: it never closes,
// sends or changes anything.
//
// Sources:
//   booking_quote  bookings: a custom quote waiting for its price, or sent and
//                  waiting for the customer's approval
//   started_quote  market_requests source quote_started: the person stopped
//                  before sending (listed, never contacted automatically)
//   booking_wait   market_requests source booking_wait: the booking page asked
//                  them to wait and they have not booked since
//                  (api/booking/_wait-lead.js; listed like a started quote)
//   contact_form   operations_cases from the website contact form
//   phone          operations_cases from the phone assistant asking for service,
//                  and from a price text sent by a number we have no record of
// Never a lead: test bookings, cases the owner or an Easer opened, cases about
// an existing booking, and anything the owner already closed.
//
// Lanes (state): agent_working, needs_you, waiting_customer, held,
// likely_booked. A count is always the length of the list it names.
//
// Household match, rounds 3 and 4 (Chairman, 2026-12-20): only the exact same
// customer (identical email or phone) confirming a booking for the same kind of
// job after the request silences it (Likely booked). Every other link is a hint
// the request keeps in its lane, still paging, with a one-tap close the owner
// may choose. See householdLinks below and
// docs/decisions/2026-12-19-quote-case-agent.md.
//
// Migration 145 adds intake risk (held leads) and agent drafts. Until it is
// applied those reads come back missing; the queue still works without them
// and says so in migration145.

import { isQuoteAwaitingPrice } from './booking/_quote-state.js';
import { bookingStage, BOOKING_STAGE } from './booking/_booking-stage.js';
import { loadBookingItems } from './booking/_booking-items.js';
import { QUOTE_LEAD_SOURCE } from './booking/quote-lead.js';
import { WAIT_LEAD_SOURCE } from './booking/_wait-lead.js';
import { GMAIL_DOMAINS as GMAIL_DOMAIN_LIST, isPublicEmailProvider } from './_contact-blocks.js';
import { INTAKE_ITEMS_NOTE, INTAKE_SYSTEM_LINES } from './_ai-intake-validation.js';
import { quoteThreadTimes, waitingOnCustomer, loadQuoteThreads } from './booking/_quote-turn.js';
import { normalizePersonName } from './_person-name.js';
import { ownerEmail } from './_email.js';
import { supportHours, replyDeadline, formatDueLabel, calendarDaysBetween } from './_business-hours.js';
import { ACTIVE_BOOKING_STATUSES, BOOKING_STATUS } from './_source-of-truth.js';
import { getBookingCatalog } from './_pricing.js';
import { ALL_TEXAS_CITIES } from '../scripts/lib/texas-cities.mjs';

export const LEAD_SOURCES = Object.freeze({
  BOOKING_QUOTE: 'booking_quote',
  STARTED_QUOTE: 'started_quote',
  BOOKING_WAIT: 'booking_wait',
  CONTACT_FORM: 'contact_form',
  PHONE: 'phone',
});

export const LEAD_SOURCE_LABELS = Object.freeze({
  booking_quote: 'Quote request',
  started_quote: 'Started quote',
  booking_wait: 'Unfinished booking',
  contact_form: 'Contact form',
  phone: 'Phone request',
});

export const LEAD_STATES = Object.freeze({
  AGENT_WORKING: 'agent_working',
  NEEDS_YOU: 'needs_you',
  WAITING_CUSTOMER: 'waiting_customer',
  HELD: 'held',
  LIKELY_BOOKED: 'likely_booked',
});

export const LEAD_LANE_ORDER = Object.freeze(['needs_you', 'agent_working', 'waiting_customer', 'held', 'likely_booked']);

export const LEAD_LANE_LABELS = Object.freeze({
  agent_working: 'Agent working',
  needs_you: 'Needs you',
  waiting_customer: 'Waiting on customer',
  held: 'Held',
  likely_booked: 'Likely booked',
});

/** The close reason the owner's one-tap close records (api/owner/case-action.js). */
export const BOOKED_BY_HOUSEHOLD = 'booked_by_household';

/** activity_logs event that marks one step of the alarm ladder as sent (api/cron/ops-alert.js). */
export const LEAD_ALERT_EVENT = 'lead_alert_sent';

export const STARTED_QUOTE_QUIET_HOURS = 2;

// Leads from market_requests: a quote started and not sent, and a booking the
// page asked the customer to wait on. Both are listed once a day in the owner's
// email (api/cron/quote-lead-alert.js), never on the reply clock, and nobody
// writes to them automatically.
const MARKET_REQUEST_LEAD_SOURCES = Object.freeze({
  [QUOTE_LEAD_SOURCE]: LEAD_SOURCES.STARTED_QUOTE,
  [WAIT_LEAD_SOURCE]: LEAD_SOURCES.BOOKING_WAIT,
});
const LISTED_DAILY = new Set([LEAD_SOURCES.STARTED_QUOTE, LEAD_SOURCES.BOOKING_WAIT]);
// "Asked to wait at booking." is written by the server (api/booking/_wait-lead.js), not the customer.
const WAIT_PREFIX_RE = /^Asked to wait at [^.]*\.\s*/;
export const HOUSEHOLD_WINDOW_DAYS = 30;
export const FIRST_ALARM_MINUTES = 60;
export const OVERDUE_REPEAT_HOURS = 6;
export const AGENT_STALL_MINUTES = 30;

// The words for a quote agent draft's status and outcome (ai_quote_proposals,
// migration 145). One map for the Leads board card (proposalView below) and the
// proposal card (api/_quote-agent.js proposalOwnerView); the browser never
// turns a code into words of its own.
export const PROPOSAL_STATUS_LABELS = Object.freeze({
  pending: 'The agent is working on it',
  drafted: 'Draft ready',
  sent: 'Sent',
  edited_sent: 'Sent with your changes',
  auto_sent: 'Sent automatically',
  dismissed: 'Dismissed',
  superseded: 'Replaced by a newer draft',
  failed: 'The agent could not prepare this',
});
export const PROPOSAL_OUTCOME_LABELS = Object.freeze({
  priced: 'Priced',
  needs_info: 'Needs answers first',
  out_of_scope: 'Not a job we do',
  not_a_quote: 'Not a price request',
});
// A failed draft whose stored reason is missing still gets words, never a code.
export const PROPOSAL_FAILED_TEXT = 'The agent could not prepare this.';

const ACTIVE_CASE_STATUSES = Object.freeze(['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer']);
const PHONE_SERVICE_TOPICS = /^Topic: (New service request|Custom quote enquiry)$/m;
const PHONE_SOURCE_REF = /^telnyx-ai:/;
const RECEPTIONIST_CREATOR = 'Sora (AI intake)';
// A text from a number we have no record of, asking what a job costs: AI assist
// opens a case for it (openPriceCaseForText in api/_quote-agent.js, design
// section 1). It is a request from a phone number, so it joins as a phone request.
export const TEXT_PRICE_SOURCE_REF_PREFIX = 'sms:';
export const TEXT_PRICE_CREATOR = 'Text intake';
export const TEXT_PRICE_TOPIC = 'Custom quote enquiry';
const AI_REVIEW_ACTOR = 'AI assistant';
const NOT_BOOKED = new Set(['cancelled', 'declined', 'refunded']);
// A booking that can silence a request: confirmed or further along. A pending
// booking (an open custom quote, a booking waiting on the owner) is a hint.
const SILENCING_STATUSES = new Set([...ACTIVE_BOOKING_STATUSES, BOOKING_STATUS.COMPLETED]);
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const BOOKING_LEAD_FIELDS = 'id, ref, status, payment_status, payment_method_type, is_test_booking, service, details, customer_name, customer_email, customer_phone, service_city, service_zip, date, time, quote_sent_at, created_at';
const CASE_LEAD_FIELDS = 'id, case_ref, case_type, source, source_ref, status, severity, subject, description, booking_id, customer_name, customer_email, customer_phone, created_by_type, created_by_name, last_public_update_at, created_at';
// The name a failed read of case replies is reported under (unavailable).
const CASE_REPLIES_SOURCE = 'case replies';
const STARTED_QUOTE_FIELDS = 'id, request_ref, status, source, customer_name, customer_email, customer_phone, requested_service, services, details, city, zip_code, created_at, last_contacted_at';
const CANDIDATE_FIELDS = 'id, ref, status, payment_status, payment_method_type, is_test_booking, customer_name, customer_email, customer_phone, service, service_city, service_zip, created_at';

const ms = (value) => {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
};
const iso = (t) => (t == null ? null : new Date(t).toISOString());
const clip = (text, n) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 3)}...` : s;
};

// ── Missing schema (migration 145 not applied, or an older table missing) ────

/** A read that failed because a table, column or function does not exist yet. */
export function isMissingSchemaError(error) {
  const code = String(error?.code || '');
  if (['42P01', 'PGRST205', '42703', 'PGRST204', '42883', 'PGRST202'].includes(code)) return true;
  return /does not exist|could not find the (table|column|function)|schema cache/i.test(String(error?.message || ''));
}

/**
 * Why a read failed, in the owner's words: never a code or a database message
 * (Article 16). The raw error goes to the server log.
 */
export function describeError(error) {
  if (isMissingSchemaError(error)) return 'A table or column it needs is missing.';
  const code = String(error?.code || '');
  const message = String(error?.message || error || '');
  if (code === '57014' || /time(?:d)? ?out/i.test(message)) return 'The database took too long to answer.';
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(message)) return 'The database could not be reached.';
  return 'The database did not answer the read.';
}

function noteUnreadable(ctx, source, error) {
  console.error('Lead queue read failed:', source, error?.code || '', error?.message || error);
  ctx.unavailable.push({ source, reason: describeError(error) });
}

// Contact details written into a request stay off the board, as names do
// (first name and last initial): an email address or a phone number in the
// text reads as [email] or [phone].
export function withoutContactDetails(text) {
  return String(text || '')
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi, '[email]')
    .replace(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone]');
}

// ── People ────────────────────────────────────────────────────────────────────

/**
 * "Josh B.", "Mark", "H. family": the first name and the family initial,
 * never more. Read by the same rule the household match keys names with
 * (personName): titles and suffixes dropped, "Smith, John" is John S., and
 * "<Surname> Family" is "H. family", so no family name is ever printed whole.
 */
export function leadDisplayName(name) {
  const text = normalizePersonName(name);
  if (!text || text.includes('@') || !/\p{L}/u.test(text)) return 'Name not given';
  const p = personName(text);
  if (p.business) {
    // A firm: its first word and the last word's initial, as for a person.
    const parts = text.split(' ').filter(Boolean);
    return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0];
  }
  if (p.firstDisplay && p.familyInitial) return `${p.firstDisplay} ${p.familyInitial}.`;
  if (p.familyInitial) return `${p.familyInitial}. family`;
  return p.firstDisplay || 'Name not given';
}

function emailDomain(email) {
  const at = String(email || '').trim().toLowerCase().split('@');
  return at.length === 2 ? at[1] : '';
}

// Accents folded, lowercase: "María" -> "maria", "Łukasz" -> "lukasz". Every
// name key goes through it, so no letter is ever dropped from a name.
const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\u00df/g, 'ss').replace(/\u00f8/g, 'o').replace(/\u0142/g, 'l').replace(/\u00e6/g, 'ae').replace(/\u0111/g, 'd');

// A name or an email reduced to plain lowercase letters: "O'Brien" -> "obrien",
// "jane.hartwell92" -> "janehartwell".
function lettersOnly(value) {
  return fold(value).replace(/[^a-z]/g, '');
}

// ── Household match: the asymmetric rule (round 3) ───────────────────────────
// Chairman, 2026-12-20, after two review rounds found the fuzzy routes
// silencing real customers: the two errors are not symmetric. Silencing a real
// customer loses a booking; a false hint costs the owner one tap. So:
//
//   ONE route silences a request (Likely booked lane, no alarm, one-tap close
//   offered as the default): the EXACT same customer (an identical email or
//   phone, exactEmailKey / exactPhoneKey) AND the same kind of job (the
//   requested service categories are in the booking, or, when either side has
//   no category, at least one item in common that names one kind of job in the
//   catalog, one head concept per item) AND the timing (not cancelled,
//   declined or refunded; created after the request and no later than
//   HOUSEHOLD_WINDOW_DAYS after it).
//
//   Round 4 (review, 2026-12-20) narrowed it further. The exact shape still
//   does not silence when: the booking was made before the request (a booking
//   cannot have covered a request sent after it: a damage report, a question,
//   a second job); the booking is not confirmed yet (an open custom quote, a
//   pending booking); the request names another City or ZIP than the
//   booking's; both sides give a full name and they differ; the email or phone
//   is on bookings under more than one name; or the customer wrote again after
//   the booking (or their messages could not be read). Placeholder phones
//   (5555555555, 1234567890) are no phone.
//
//   Every other link is a HINT: the same email or phone for another job, the
//   same full name, the family name, a private email domain, or the same place
//   and items. A hinted request stays in its lane, keeps its deadline and still
//   pages; the board and the alerts show "Already booked? AAE-..., H. family,
//   same city ..." with a one-tap close the owner may choose. The ranking
//   decides which hint shows first: links that cover the job before links that
//   only share the person. confirmHouseholdBooking accepts the owner's close
//   for any linked booking and refuses every other ref.
//
//   Any automatic customer reply or quote waits while a link exists
//   (householdHoldsAutomation).
//
// Hints must still be accurate, so the names, places and items they cite
// follow the rules below.

export const HOUSEHOLD_BEFORE_DAYS = 30;

const GMAIL_DOMAINS = new Set(GMAIL_DOMAIN_LIST);

/**
 * An email as one key, exactly: trimmed and lowercased; for Gmail only, the
 * dots and a +tag in the local part are dropped (Gmail delivers those to one
 * mailbox). Nothing else is folded: gmail.com and mail.com are two people.
 */
export function exactEmailKey(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  if (parts.length !== 2 || !parts[0] || !/^[^.\s]+(\.[^.\s]+)+$/.test(parts[1])) return '';
  let [local, domain] = parts;
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.split('+')[0].replace(/\./g, '');
    domain = GMAIL_DOMAIN_LIST[0];
  }
  return local ? `${local}@${domain}` : '';
}

/**
 * A number typed to get past a form, which nobody owns: one digit repeated
 * ("0000000000"), the 555 area code ("555-555-5555"), digits counted up or down
 * ("1234567890"), or an area code or exchange that starts with 0 or 1 (no US
 * number does). booking.js accepts any ten digits, so these reach bookings.
 */
export function isPlaceholderPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const national = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
  if (national.length !== 10) return false;
  if (/^(\d)\1{9}$/.test(national)) return true;
  if (national.startsWith('555')) return true;
  if ('01234567890'.includes(national) || '09876543210'.includes(national)) return true;
  return /^[01]/.test(national) || /^[01]/.test(national.slice(3));
}

/** A phone as E.164 digits ("15125550123"), or '' when it has fewer than 10 or is a placeholder. */
export function exactPhoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || isPlaceholderPhone(digits)) return '';
  return digits.length === 10 ? `1${digits}` : digits;
}

// Domains many unrelated people share: public mailboxes (one rule with the
// block list, isPublicEmailProvider) and the large brokerages, franchises and
// property managers whose agents and residents write from one domain. Never a
// household signal. Add a domain here when two strangers are seen sharing it.
export const SHARED_EMAIL_DOMAINS = Object.freeze([
  'kw.com', 'kwrealty.com', 'compass.com', 'exprealty.com', 'remax.com', 'remax.net', 'coldwellbanker.com',
  'cbrealty.com', 'century21.com', 'bhhs.com', 'sothebysrealty.com', 'greystar.com', 'camdenliving.com',
  'maac.com', 'avalonbay.com', 'equityapartments.com', 'lincolnapts.com',
]);
const SHARED_DOMAIN_SET = new Set(SHARED_EMAIL_DOMAINS);

/** Is this domain shared by many people (a public mailbox or a large firm), also as a subdomain? */
export function isSharedEmailDomain(domain) {
  const d = String(domain || '').trim().toLowerCase();
  if (!d) return true;
  if (isPublicEmailProvider(d)) return true;
  const labels = d.split('.');
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (SHARED_DOMAIN_SET.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

// ── Names (hints only) ────────────────────────────────────────────────────────
// A family name links a request to a booking made under another first name
// (Mark's case: a first name on the form, the family name in his email, the
// booking under that family name). It is a hint, never a silence. The rule:
//   - a surname is the last word of a person's name after titles and suffixes
//     (Jr, Sr, II-IV, 2nd-4th, Junior, Senior, MD, PhD, DDS, Esq) are dropped,
//     joined with a particle before it (de, del, de la, della, van, von, da,
//     dos, du, le, la, st, saint: "Del Rio" and "DelRio" are one name), split
//     at hyphens and apostrophes into parts of 4+ letters; a Spanish family
//     name before it also counts ("García López"); "<Surname> Family" is the
//     surname; accents are folded; a business name has none
//   - names link surname to surname, never to a first name
//   - an email names a family only when its owner gave no family name: then a
//     whole word (or a run of whole words) of its local part, the owner's own
//     first name dropped, or the whole local part in a usual shape of the
//     owner's name (first+surname, initial+surname, surname+first,
//     surname+initial, the surname alone). An owner who gave a full name
//     ("Jim Nguyen" at james.nguyen@) has no other family in their email: no
//     given, middle or spouse name is read as a surname. Never a substring.

// Role words: what someone types instead of a family name. Only these.
const ROLE_WORDS = new Set(['customer', 'customers', 'client', 'owner', 'homeowner', 'tenant', 'resident', 'easer']);
// A whole name that is only one of these names nobody ("Guest", "Family").
const PLACEHOLDER_NAMES = new Set([...ROLE_WORDS, 'guest', 'family']);
const FAMILY_WORDS = new Set(['family', 'household']);
const NAME_TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'the']);
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v', '2nd', '3rd', '4th', 'junior', 'senior', 'md', 'phd', 'dds', 'esq']);
// Longest first: "de la" before "de".
const SURNAME_PARTICLES = [['de', 'la'], ['de', 'las'], ['de', 'los'], ['van', 'der'], ['van', 'den'],
  ['de'], ['del'], ['della'], ['van'], ['von'], ['da'], ['dos'], ['du'], ['le'], ['la'], ['st'], ['saint']];
// A word of a business name: the name belongs to a company, which has no
// family name ("Hill Country Property Management", "Lakeside Homes").
const BUSINESS_WORDS = new Set(['management', 'property', 'properties', 'realty', 'realtor', 'realtors', 'homes', 'group',
  'rentals', 'apartments', 'company', 'co', 'construction', 'design', 'staging', 'interiors', 'living', 'llc', 'inc',
  'corp', 'ltd', 'services', 'solutions', 'partners', 'associates']);
// Common Spanish family names, for a two-word family name ("María García
// López"): the word before the last counts when it is one of these or ends in
// -ez, -az, -iz or -oz.
const SPANISH_SURNAMES = new Set(['garcia', 'rodriguez', 'martinez', 'hernandez', 'lopez', 'gonzalez', 'perez', 'sanchez',
  'ramirez', 'torres', 'flores', 'rivera', 'gomez', 'diaz', 'reyes', 'morales', 'cruz', 'ortiz', 'gutierrez', 'chavez',
  'ramos', 'ruiz', 'alvarez', 'mendoza', 'castillo', 'jimenez', 'vasquez', 'vazquez', 'moreno', 'herrera', 'medina',
  'aguilar', 'vargas', 'guzman', 'mendez', 'romero', 'castro', 'salazar', 'rojas', 'soto', 'contreras', 'delgado',
  'vega', 'nunez', 'rios', 'silva', 'dominguez', 'estrada', 'navarro', 'sandoval', 'juarez', 'cortez', 'acosta',
  'guerrero', 'campos', 'ayala', 'figueroa', 'fuentes', 'cabrera', 'molina', 'trevino', 'garza', 'villarreal', 'cantu',
  'saenz', 'zamora', 'galvan', 'ibarra', 'carrillo', 'valdez', 'luna', 'pena', 'rangel', 'ochoa', 'cervantes']);
const looksSpanishSurname = word => word.length >= 4 && (SPANISH_SURNAMES.has(word) || /(?:ez|az|iz|oz)$/.test(word));

const bareKey = word => fold(word).replace(/[^a-z0-9]/g, '');

/**
 * A person's name, for the household rule and for display:
 * { first, surnames, lastKey, firstDisplay, familyInitial, business }.
 * `first` is the first word as plain letters ('' for a business, an email
 * typed as a name, or a role word); `surnames` the set of family-name keys of
 * 4+ letters (empty for a single name or a business); `lastKey` the family
 * name as one key of any length ('' when none was given); `firstDisplay` the
 * first word as typed; `familyInitial` the family name's first letter as
 * typed ('' when none); `business` a firm's name, which has no family.
 * "Smith, John" is John Smith; "Ann Hill, MD" is Ann Hill.
 */
function personName(name) {
  const none = { first: '', surnames: new Set(), lastKey: '', firstDisplay: '', familyInitial: '', business: false };
  let text = normalizePersonName(name);
  if (!text || text.includes('@')) return none;
  const commaParts = text.split(',');
  if (commaParts.length === 2) {
    const [before, after] = commaParts.map(s => s.trim());
    const afterWords = after.split(/\s+/).filter(Boolean);
    if (afterWords.length && afterWords.every(w => NAME_SUFFIXES.has(bareKey(w)))) text = before;
    else if (before && !/\s/.test(before) && afterWords.length && !afterWords.some(w => NAME_SUFFIXES.has(bareKey(w)))) text = `${after} ${before}`;
  }
  // Each word as typed (for display) and as a key (for matching).
  const tokens = text.replace(/[‐-―]/g, '-').split(/[\s,]+/)
    .map(raw => ({ raw: raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''), key: fold(raw).replace(/[^a-z0-9'’-]/g, '').replace(/^[-'’]+|[-'’]+$/g, '') }))
    .filter(t => /[a-z]/.test(t.key));
  const bare = t => t.key.replace(/[^a-z0-9]/g, '');
  if (tokens.some(t => BUSINESS_WORDS.has(bare(t)))) return { ...none, business: true };
  while (tokens.length > 1 && NAME_TITLES.has(bare(tokens[0]))) tokens.shift();
  while (tokens.length > 1 && NAME_SUFFIXES.has(bare(tokens[tokens.length - 1]))) tokens.pop();
  let familyForm = false;
  if (tokens.length > 1 && FAMILY_WORDS.has(bare(tokens[tokens.length - 1]))) { tokens.pop(); familyForm = true; }
  if (!tokens.length) return none;
  if (tokens.length === 1 && !familyForm) {
    const only = lettersOnly(tokens[0].key);
    return { ...none, first: PLACEHOLDER_NAMES.has(only) ? '' : only, firstDisplay: tokens[0].raw };
  }
  let surnameTokens = [tokens[tokens.length - 1]];
  let rest = tokens.slice(0, -1);
  for (const particle of SURNAME_PARTICLES) {
    const tail = rest.slice(-particle.length).map(bare);
    if (tail.length === particle.length && particle.every((p, i) => p === tail[i]) && (rest.length > particle.length || familyForm)) {
      surnameTokens = [...rest.slice(-particle.length), ...surnameTokens];
      rest = rest.slice(0, -particle.length);
      break;
    }
  }
  const surnames = new Set();
  const add = key => { if (key.length >= 4 && !ROLE_WORDS.has(key)) surnames.add(key); };
  const joined = lettersOnly(surnameTokens.map(t => t.key).join('')).replace(/^saint/, 'st');
  let familyStart = surnameTokens[0];
  if (surnameTokens.length > 1) {
    add(joined);
  } else {
    for (const part of surnameTokens[0].key.split(/[-'’]+/)) add(lettersOnly(part));
    add(joined);
    const before = rest.length >= 2 ? lettersOnly(rest[rest.length - 1].key) : '';
    if (looksSpanishSurname(before) && !ROLE_WORDS.has(before)) {
      add(before);
      add(before + joined);
      familyStart = rest[rest.length - 1];
    }
  }
  const firstKey = rest.length ? lettersOnly(rest[0].key) : '';
  const lastKey = ROLE_WORDS.has(joined) ? '' : joined;
  const first = ROLE_WORDS.has(firstKey) ? '' : firstKey;
  return {
    first,
    surnames,
    lastKey,
    firstDisplay: rest.length ? rest[0].raw : '',
    familyInitial: lastKey ? (familyStart.raw[0] || '').toUpperCase() : '',
    business: false,
  };
}

/** The family name of a name, as the set of its keys (empty = none). */
export function surnameOf(name) {
  return personName(name).surnames;
}

/**
 * The same full name: first name and family name, accents folded, titles,
 * suffixes and business names left out ("Robert X Jr" is not "Robert Y Jr";
 * "María Martínez" is not "María Jiménez"). '' when there is no full name.
 */
export function fullNameKey(name) {
  const p = personName(name);
  return p.first && p.lastKey ? `${p.first} ${p.lastKey}` : '';
}

/**
 * Does this email name the family `surname`? `owner` is the person the email
 * belongs to (personName). Only an owner who gave no family name can have one
 * read from their email; their own first name never counts.
 */
function emailNamesSurname(email, surname, owner) {
  const at = String(email || '').trim().split('@');
  if (at.length !== 2 || !surname || owner.lastKey) return false;
  const local = fold(at[0]);
  const first = owner.first || '';
  const words = local.split(/[^a-z]+/).filter(w => w && w !== first);
  for (let i = 0; i < words.length; i += 1) {
    let run = '';
    for (let j = i; j < Math.min(words.length, i + 3); j += 1) {
      run += words[j];
      if (run === surname) return true;
    }
  }
  const whole = local.replace(/[^a-z]/g, '');
  const shapes = [surname];
  if (first) shapes.push(first + surname, first[0] + surname, surname + first, surname + first[0]);
  return shapes.includes(whole);
}

/** "Hartwell" -> "H.": evidence names a family by its initial, as the board names people. */
const surnameInitial = part => `${part[0].toUpperCase()}.`;

function surnameLinkParts(contact = {}, booking = {}) {
  const requester = personName(contact.name);
  const customer = personName(booking.customer_name);
  const shared = [...customer.surnames].find(p => requester.surnames.has(p));
  if (shared) return [{ part: shared, reason: `Same surname ${surnameInitial(shared)}` }];
  const links = [];
  for (const part of customer.surnames) {
    if (part === requester.first) continue;
    if (emailNamesSurname(contact.email, part, requester)) {
      links.push({ part, reason: `Surname ${surnameInitial(part)} in the request's email` });
      break;
    }
  }
  for (const part of requester.surnames) {
    if (part === customer.first || links.some(l => l.part === part)) continue;
    if (emailNamesSurname(booking.customer_email, part, customer)) {
      links.push({ part, reason: `Surname ${surnameInitial(part)} in the booking's email` });
      break;
    }
  }
  return links;
}

/**
 * The family name links the two people. Returns the reasons, in words, or [].
 *   "Same surname H."                     a family name of each matches
 *   "Surname H. in the request's email"   the requester gave no family name
 *                                         and their email names the booking's
 *   "Surname H. in the booking's email"   the reverse
 */
export function surnameLinks(contact = {}, booking = {}) {
  return surnameLinkParts(contact, booking).map(l => l.reason);
}

// ── What was asked for: one head concept per item ────────────────────────────
// Each requested item and each booked item counts once, by its head noun
// ("queen bed" is a bed, "6-drawer dresser" a dresser, "dome climbing
// structure" a climbing frame), so one item can never count twice. Synonyms
// meet ("playhouse" and "backyard playset", "dome" and "monkey bars"). Generic
// words (assembly, outdoor, wall, frame, set, small) never count. Concepts come
// only from what the customer wrote about the job: the subject, the message
// (sign-offs and contact lines cut), a phone request's Summary, project notes
// and item lines; never from the lines our own intake writes, nor the caller,
// email or address lines.

const STOP_WORDS = new Set(`a an the and or for to of in on at by with from into over under up out off down per via
my our your his her their its me we you they them i it is are was were be been being am im
can could would will should shall may might must do does did done have has had having
need needs needed want wants wanted like would please thanks thank hi hello hey dear help
get got put set sets setting up some any someone something anyone this that these those there here
what when where which who how why just also very really much many more most
quote quotes pricing price prices cost costs estimate fee fees pay paid budget
appointment appointments schedule scheduling available availability day days week weeks today tomorrow time times
service services assembly assemble assembled assembling install installs installation installed installing
setup mount mounts mounted mounting hang hanging build building built put
new old small large big little heavy light medium size sized full half
one two three four five six seven eight nine ten first second third another other
piece pieces item items unit units box boxes kit kits part parts thing things stuff pair couple bunch lot
home house apartment condo room rooms floor floors wall walls area yard backyard front back side
outdoor outdoors indoor inside outside
structure structures equipment furniture office smart fitness general custom project projects
work job jobs task tasks scope detail details link links photo photos picture pictures info information
clarity better discuss reach contact call text email phone number provide provided
year years month months old age kid kids child children toddler baby
texas tx usa
add ons addon addons hardware anchoring anchor anchors leveling level safety securing secure
standard basic simple single double multi only same additional extra
frame frames bar bars base stand stands top bottom
inch inches ft feet foot lbs lb pound pounds
amazon wayfair ikea target walmart costco
request requests requested inquiry enquiry question questions
note notes ready readiness window windows before after preferred confirm confirmed verify outcome
living bedroom bedrooms kitchen bathroom dining garage basement attic nursery hallway entryway upstairs downstairs master guest
queen king twin california cal`.split(/\s+/).filter(Boolean));

// Words that name the same kind of thing.
const ITEM_SYNONYMS = new Map(Object.entries({
  playset: 'play', playhouse: 'play', swing: 'play', swingset: 'play', slide: 'play', sandbox: 'play',
  fort: 'play', treehouse: 'play', jungle: 'play', playground: 'play', play: 'play',
  climb: 'climb', dome: 'climb', monkey: 'climb',
  tv: 'tv', television: 'tv', tvs: 'tv',
  bicycle: 'bike', bike: 'bike', peloton: 'bike',
  couch: 'sofa', sofa: 'sofa', sectional: 'sofa', loveseat: 'sofa', futon: 'sofa',
  // A headboard is its own item: "headboard mounted to the wall" is not a bed frame.
  bedframe: 'bed', bed: 'bed', bunk: 'bed',
  armoire: 'wardrobe', wardrobe: 'wardrobe', pax: 'wardrobe', closet: 'wardrobe',
  bookcase: 'shelf', bookshelf: 'shelf', shelf: 'shelf', shelve: 'shelf', shelv: 'shelf', shelving: 'shelf',
  pergola: 'gazebo', gazebo: 'gazebo', canopy: 'gazebo',
  deadbolt: 'lock', lock: 'lock', smartlock: 'lock',
  blind: 'blind', shade: 'blind', curtain: 'curtain', drape: 'curtain',
  hoop: 'hoop', basketball: 'hoop',
}));

// A phrase ends at a place ("in Fischer") and, once it has named a thing, at a
// clause ("playhouse for a 2 year old", "desk with drawers", "climber I need")
// or at a word that places it beside something else ("a TV over my bed", "a
// mirror above the dresser": the thing asked for is the TV and the mirror).
const PLACE_BREAKS = new Set(['in', 'at', 'near', 'around', 'located']);
const CLAUSE_BREAKS = new Set(['for', 'with', 'on', 'of', 'to', 'from', 'by', 'into', 'that', 'which', 'who', 'i', 'we', 'so', 'because', 'but', 'if', 'when', 'please',
  'above', 'over', 'under', 'below', 'behind', 'beside', 'besides', 'next', 'across', 'between', 'beneath', 'onto', 'against', 'underneath', 'atop']);

function stem(word) {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith('ers')) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith('er')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w;
}

function conceptOf(raw) {
  if (raw.length < 2 || STOP_WORDS.has(raw)) return null;
  const s = stem(raw);
  if (STOP_WORDS.has(s)) return null;
  const concept = ITEM_SYNONYMS.get(raw) || ITEM_SYNONYMS.get(s) || s;
  if (concept.length < 3 && concept !== 'tv') return null;
  return concept;
}

// The head concept of one phrase: the last thing it names before a place or a
// clause. Returns { concept, words } or null.
function phraseConcept(phrase) {
  const words = fold(phrase).replace(/\([^)]*\)/g, ' ').split(/[^a-z]+/).filter(Boolean);
  let head = null;
  const byConcept = new Map();
  for (let i = 0; i < words.length; i += 1) {
    const raw = words[i];
    // "in Fischer" ends the phrase; "in the bedroom" or "in need of" does not.
    if (PLACE_BREAKS.has(raw) && (head || (words[i + 1] && !STOP_WORDS.has(words[i + 1])))) break;
    if (head && CLAUSE_BREAKS.has(raw)) break;
    const concept = conceptOf(raw);
    if (!concept) continue;
    head = concept;
    if (!byConcept.has(concept)) byConcept.set(concept, new Set());
    byConcept.get(concept).add(raw);
  }
  return head ? { concept: head, words: byConcept.get(head) } : null;
}

/**
 * The one concept a catalog item (or a phone request's item line) names:
 * "Bed frame — queen" -> bed, "Swing set or playset (manual says 4 to 8 hours)" -> play,
 * "Dresser (up to 6 drawers)" -> dresser. Returns { concept, words } or null.
 */
export function itemHeadConcept(name) {
  const text = String(name || '').replace(/\([^)]*\)/g, ' ');
  for (const segment of text.split(/\s[–—-]\s|[,:;]/)) {
    for (const alternative of segment.split('/')) {
      const found = phraseConcept(alternative);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The items a free text names, one concept per phrase: Map of concept -> Set
 * of the words that named it. Emails, links and numbers are ignored.
 */
export function itemConcepts(text) {
  const out = new Map();
  const cleaned = String(text || '').replace(/https?:\/\/\S+|www\.\S+/gi, ' ').replace(/\S+@\S+/g, ' ');
  for (const phrase of cleaned.split(/\n|[;,.!?/&+]|\band\b|\bplus\b|\balso\b/i)) {
    const found = phraseConcept(phrase);
    if (!found) continue;
    if (!out.has(found.concept)) out.set(found.concept, new Set());
    found.words.forEach(w => out.get(found.concept).add(w));
  }
  return out;
}

function addConcept(map, found) {
  if (!found) return;
  if (!map.has(found.concept)) map.set(found.concept, new Set());
  found.words.forEach(w => map.get(found.concept).add(w));
}

// ── Service categories ───────────────────────────────────────────────────────
// The catalog's categories (assets/js/booking-source-of-truth.js) and the
// names they had before. "Other" and "Custom quote" are no category.
const CATEGORY_KEYS = new Map([
  ['furniture assembly', 'furniture'], ['furniture', 'furniture'],
  ['mounting & hanging', 'mounting'], ['mounting and hanging', 'mounting'], ['tv mounting', 'mounting'], ['mounting', 'mounting'],
  ['smart home', 'smart_home'], ['smart home setup', 'smart_home'], ['smart home installation', 'smart_home'],
  ['outdoor & playsets', 'outdoor'], ['outdoor and playsets', 'outdoor'], ['outdoor', 'outdoor'], ['outdoor / playsets', 'outdoor'],
  ['office assembly', 'office'], ['office furniture assembly', 'office'], ['office', 'office'],
  ['fitness equipment', 'fitness'], ['fitness equipment assembly', 'fitness'], ['fitness', 'fitness'],
]);

/** The service categories named in a booking's or a request's service field(s), as keys. */
export function serviceCategories(value) {
  const list = Array.isArray(value) ? value : [value];
  const out = new Set();
  for (const entry of list) {
    for (const name of String(entry || '').split(/[,;]/)) {
      const key = CATEGORY_KEYS.get(fold(name).replace(/\s+/g, ' ').trim());
      if (key) out.add(key);
    }
  }
  return out;
}

// ── Which shared item proves the same job (the silence route only) ───────────
// A request with no service category (every contact form) is the same job as a
// booking only through an item that names one kind of job. The catalog decides:
// a head concept filed under two categories ("TV stand / media console" and the
// TV mounts both give tv; a bookcase and floating shelves both give shelf; a
// desk, a chair, a table, a cabinet) never proves the job by itself. Neither do
// the heads customers use for more than one job even where the catalog files
// them once (MIXED_HEADS: a bed frame, a headboard and a TV over the bed; an
// exercise bike and a bike rack). When the booking (or else the request) has a
// category, the item must be filed under it. Hints use every shared item.

const MIXED_HEADS = new Set(['tv', 'shelf', 'bed', 'bike']);
let catalogConcepts;

/**
 * Head concept -> the catalog categories its items are filed under; null when
 * the catalog cannot be read. `load` is for tests; only the real catalog is cached.
 */
export function catalogConceptCategories({ load = null } = {}) {
  if (!load && catalogConcepts !== undefined) return catalogConcepts;
  let result;
  try {
    const subcategories = (load || getBookingCatalog)()?.subcategories || {};
    const map = new Map();
    for (const [service, groups] of Object.entries(subcategories)) {
      const categories = serviceCategories(service);
      for (const group of Array.isArray(groups) ? groups : Object.values(groups || {})) {
        for (const item of group?.items || []) {
          const head = itemHeadConcept(item?.name);
          if (!head) continue;
          if (!map.has(head.concept)) map.set(head.concept, new Set());
          categories.forEach(c => map.get(head.concept).add(c));
        }
      }
    }
    result = map.size ? map : null;
  } catch (error) {
    // Unknown is never "the same job": with no catalog, no item silences a request.
    console.error('Lead queue: the booking catalog could not be read; no shared item silences a request.', error?.message || error);
    result = null;
  }
  if (!load) catalogConcepts = result;
  return result;
}

/**
 * May this shared head concept prove the same kind of job? Only an item the
 * catalog files under exactly one kind of job, the booking's (or else the
 * request's) when one is known. `catalog` is for tests.
 */
export function conceptProvesJob(concept, bookedCategories = new Set(), requestCategories = new Set(), catalog = catalogConceptCategories()) {
  if (!concept || MIXED_HEADS.has(concept)) return false;
  if (!catalog) return false;
  const filed = catalog.get(concept) || new Set();
  if (filed.size !== 1) return false;
  const known = bookedCategories.size ? bookedCategories : requestCategories;
  if (known.size) return [...filed].some(c => known.has(c));
  return true;
}

// ── Places ───────────────────────────────────────────────────────────────────

/** A ZIP code as its five digits ("78623-1234" -> "78623"), or ''. */
export function normalizeZip(value) {
  const m = /^\s*(\d{5})(?:-\d{4})?\s*$/.exec(String(value || ''));
  return m ? m[1] : '';
}

/** Texas ZIP codes written in a text (75xxx-79xxx, 885xx), ZIP+4 included. */
export function zipCodesIn(text) {
  return [...new Set([...String(text || '').matchAll(/(?:^|[^\d-])((?:7[5-9]\d{3})|(?:885\d{2}))(?:-\d{4})?(?![\d-])/g)].map(m => m[1]))];
}

const cityKey = value => fold(value).replace(/,?\s*(?:tx|texas)\.?\s*$/, '').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
const STREET_WORDS = 'st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pkwy|parkway|hwy|highway|trl|trail|cir|circle|loop|pl|place';

// The city named in the customer's words, as a place: "in Austin", "Austin
// 78704"; never "Austin Street".
function cityNamedIn(text, city) {
  const key = cityKey(city);
  if (key.length < 3) return false;
  const pattern = key.split(' ').map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const re = new RegExp(`(^|[^a-z0-9])${pattern}(?!\\s+(?:${STREET_WORDS})\\b)([^a-z0-9]|$)`);
  return re.test(fold(text));
}

// Texas cities a request may name in its words (scripts/lib/texas-cities.mjs),
// used only to tell that it names ANOTHER place than a booking's: "our Round
// Rock property" is not the Austin unit booked. Never a link by itself.
const TEXAS_CITY_NAMES = [...new Set(ALL_TEXAS_CITIES.map(c => c?.name).filter(Boolean))];

// ── What a request says, field by field ──────────────────────────────────────
// A phone request is written by our intake in labelled lines
// (api/ai/support.js supportDescription); a contact-form request is the
// customer's own message. Labels are read from both; a label we do not know
// is the customer's own words.

const LABEL_LINE = /^([A-Za-z][A-Za-z /()'-]{0,60}?)\s*:\s*(.*)$/;
const ITEM_LINE = /^-\s*\d+\s*x\s*(.+?)\s*\[([^\]]+)\]\s*$/i;
const ITEM_LABELS = new Set(['summary', 'product / project notes', 'project', 'project notes', 'product notes', 'items', 'item']);
const CATEGORY_LABELS = new Set(['services', 'service']);
const CITY_LABELS = new Set(['city']);
const ZIP_LABELS = new Set(['zip code', 'zip', 'zipcode', 'postal code']);
const SKIP_LABELS = new Set(['caller', 'callback', 'email', 'e-mail', 'phone', 'phone number', 'name', 'address',
  'service address', 'street', 'state', 'topic', 'active job reported', 'job reference', 'requested outcome',
  'preferred callback time', 'preferred service date', 'preferred service window', 'readiness', 'site notes',
  'still to clarify']);
const INTAKE_LINES = new Set([INTAKE_ITEMS_NOTE, ...INTAKE_SYSTEM_LINES].map(l => l.trim()));
const INTAKE_HEADER = /^Sora (?:Customer|Easer \/ Service Pro) request\./;
const SIGN_OFF = /^(?:thanks|thank you|thank u|thx|many thanks|regards|best|best regards|kind regards|warm regards|warmly|sincerely|cheers|respectfully|blessings|god bless|talk soon|sent from my)\b/i;
const NOT_GIVEN = /^(?:not provided|not specified|none|n\/a|unknown)$/i;
const labelKey = label => fold(label).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();

function contactOnly(line) {
  return !String(line)
    .replace(/\[(?:email|phone)\]/gi, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi, ' ')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g, ' ')
    .replace(/[\s,;:|/\\.\-–—]+/g, '');
}

/**
 * What a request says, read from its subject and description:
 * { statedCity, statedZip, items, categories, itemText, placeText }.
 *   statedCity / statedZip  a City or ZIP code field ('' when absent)
 *   items                   a phone request's item lines, one item each
 *   categories              its Services field and the item lines' categories
 *   itemText                the customer's words about the job: the subject,
 *                           the message with its sign-off, contact lines and
 *                           links cut, and the Summary and project-note fields
 *   placeText               the same words, where a city or ZIP may be named
 */
export function requestFields(subject, description) {
  const items = [];
  const categories = [];
  const projectLines = [];
  const free = [];
  let statedCity = '';
  let statedZip = '';
  let signedOff = false;
  for (const raw of String(description || '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const item = ITEM_LINE.exec(line);
    if (item) { items.push(item[1]); categories.push(item[2]); continue; }
    if (INTAKE_LINES.has(line) || INTAKE_HEADER.test(line)) continue;
    const labelled = LABEL_LINE.exec(line);
    if (labelled) {
      const label = labelKey(labelled[1]);
      const value = labelled[2].trim();
      const given = Boolean(value) && !NOT_GIVEN.test(value);
      if (ITEM_LABELS.has(label)) { if (given) projectLines.push(value); continue; }
      if (CATEGORY_LABELS.has(label)) { if (given) categories.push(...value.split(/[;,]/)); continue; }
      if (CITY_LABELS.has(label)) { if (given && !statedCity) statedCity = value; continue; }
      if (ZIP_LABELS.has(label)) { if (given && !statedZip) statedZip = normalizeZip(value) || zipCodesIn(value)[0] || ''; continue; }
      if (SKIP_LABELS.has(label)) continue;
    }
    if (signedOff) continue;
    // A sign-off ends the message once it has said something about the job.
    if ((free.length || items.length || projectLines.length) && line.length <= 60 && SIGN_OFF.test(line)) { signedOff = true; continue; }
    if (contactOnly(line)) continue;
    free.push(line);
  }
  const words = [String(subject || '').trim(), ...free, ...projectLines].filter(Boolean).join('\n');
  return {
    statedCity,
    statedZip,
    items,
    categories: categories.map(c => c.trim()).filter(Boolean),
    itemText: words.replace(/https?:\/\/\S+|www\.\S+/gi, ' '),
    // An email address or a link is never a place ("austin.reed@...").
    placeText: words.replace(/https?:\/\/\S+|www\.\S+/gi, ' ').replace(/\S+@\S+/g, ' '),
  };
}

/** The household rule's view of an operations case (the Leads board and the AI's research read the same). */
export function householdLeadFromCase(operationCase = {}) {
  const c = operationCase || {};
  return {
    receivedAt: c.created_at,
    bookingId: null,
    contact: { name: c.customer_name || '', email: c.customer_email || '', phone: c.customer_phone || '' },
    ...requestFields(c.subject, c.description),
  };
}

/** The household-match input for a started quote or an unfinished booking (market_requests). */
export function householdLeadFromStartedQuote(r) {
  const fields = requestFields('', String(r.details || '').replace(WAIT_PREFIX_RE, ''));
  return {
    receivedAt: r.created_at,
    bookingId: null,
    contact: { name: r.customer_name || '', email: r.customer_email || '', phone: r.customer_phone || '' },
    statedCity: r.city || '',
    statedZip: normalizeZip(r.zip_code),
    items: [],
    categories: [...(Array.isArray(r.services) ? r.services : []), ...String(r.requested_service || '').split(',')],
    itemText: fields.itemText,
    placeText: fields.placeText,
  };
}

/**
 * The household-match input for a booking quote: the quote is a booking, so it
 * is never silenced, but the same customer may book the job another way, and
 * any automatic quote waits while that link shows (householdHoldsAutomation).
 */
export function householdLeadFromBooking(b) {
  const fields = requestFields('', b.details);
  return {
    receivedAt: b.created_at,
    bookingId: b.id,
    contact: { name: b.customer_name || '', email: b.customer_email || '', phone: b.customer_phone || '' },
    statedCity: b.service_city || '',
    statedZip: normalizeZip(b.service_zip),
    items: [],
    categories: [b.service].filter(Boolean),
    itemText: fields.itemText,
    placeText: fields.placeText,
  };
}

// Older callers (and quick checks) hand { contact, zip, city, text }: read the
// text as a request description.
function matchInput(lead = {}) {
  if (lead.itemText !== undefined) {
    return { ...lead, statedCity: lead.statedCity || '', statedZip: normalizeZip(lead.statedZip), items: lead.items || [], categories: lead.categories || [], placeText: lead.placeText || '' };
  }
  const fields = requestFields('', lead.text);
  return {
    ...lead,
    ...fields,
    statedCity: lead.city || fields.statedCity,
    statedZip: normalizeZip(lead.zip) || fields.statedZip,
  };
}

// ── Household match ──────────────────────────────────────────────────────────

/**
 * Every booking linked to this request, ranked, as
 * [{ strength, silences, booking, summary, evidence, reasons, matchedWords, ambiguous, before }].
 *
 * strength 'exact' (silences: true)  the same email or phone, the same kind
 *          of job, the timing, a confirmed booking and nothing that says
 *          otherwise (module comment above). The only link that takes a
 *          request off the reply clock.
 * strength 'hint'  any other link within HOUSEHOLD_WINDOW_DAYS after the
 *          request: the same email or phone for another job, the same full
 *          name, the family name (surnameLinks), a private email domain with
 *          the place or an item, or the same place and an item; and the same
 *          email or phone with the same job up to HOUSEHOLD_BEFORE_DAYS
 *          before it (before: true, "booked before this request").
 *
 * Ranked: exact; then a person or the same email or phone with the job and
 * the place; then the place and the job (another family); then a person with
 * the job elsewhere; then a person at the place for another job; then a
 * person alone. Within a rank: a booking made after the request, the stronger
 * person link, more items in common, the booking nearest the request.
 *
 * Bookings that were cancelled, declined or refunded, unfinished checkouts and
 * tests never count. A request that is itself a booking (a booking quote,
 * bookingId) is never silenced, and links to it only through the person, after
 * it was made. lead: householdLeadFromCase() (plus lastCustomerAt, when the
 * customer wrote again, or repliesUnknown, when that could not be read),
 * householdLeadFromBooking(), or the
 * { receivedAt, bookingId?, contact, zip, city, text } shape.
 */
export function householdLinks(lead, candidates = [], { timeZone = 'America/Chicago' } = {}) {
  const input = matchInput(lead);
  const received = ms(input.receivedAt);
  if (received == null) return [];
  const earliest = received - HOUSEHOLD_BEFORE_DAYS * DAY_MS;
  const latest = received + HOUSEHOLD_WINDOW_DAYS * DAY_MS;
  const isBooking = Boolean(input.bookingId);
  const lastCustomerAt = ms(input.lastCustomerAt);
  const contact = input.contact || {};
  const requester = personName(contact.name);
  const leadEmail = exactEmailKey(contact.email);
  const leadPhone = exactPhoneKey(contact.phone);
  const leadNameKey = fullNameKey(contact.name);
  const domain = emailDomain(contact.email);
  const privateDomain = domain && !isSharedEmailDomain(domain) ? domain : '';
  const statedCity = cityKey(input.statedCity);
  // A city that is the requester's own name ("Austin Reed", "This is Dallas")
  // is never read from their words as the place.
  const nameWords = new Set(fold(contact.name).split(/[^a-z]+/).filter(Boolean));
  const isTheirName = key => key.split(' ').every(w => nameWords.has(w));
  const leadZips = new Set(input.statedZip ? [input.statedZip] : zipCodesIn(input.placeText));
  // Every Texas city the request names, to see that it names another place
  // than a booking's (never a link by itself).
  const namedCities = statedCity ? [statedCity]
    : TEXAS_CITY_NAMES.map(cityKey).filter(key => !isTheirName(key) && cityNamedIn(input.placeText, key));
  const leadCategories = serviceCategories(input.categories);
  // The requester's own name and their stated city are never items.
  const notItems = new Set([requester.first, requester.lastKey, ...requester.surnames, ...statedCity.split(' ')].filter(Boolean));
  const asked = new Map();
  for (const item of input.items || []) addConcept(asked, itemHeadConcept(item));
  for (const [concept, words] of itemConcepts(input.itemText)) addConcept(asked, { concept, words });
  const leadConcepts = new Map([...asked].filter(([concept]) => !notItems.has(concept)));

  // An email or phone on bookings under more than one name is not one person
  // (a leasing office, a realtor's inbox, a family's shared number).
  const namesOn = { email: new Set(), phone: new Set() };
  for (const b of candidates || []) {
    if (!b || b.is_test_booking === true) continue;
    const n = fullNameKey(b.customer_name);
    if (!n) continue;
    if (leadEmail && exactEmailKey(b.customer_email) === leadEmail) namesOn.email.add(n);
    if (leadPhone && exactPhoneKey(b.customer_phone) === leadPhone) namesOn.phone.add(n);
  }

  const scored = [];
  for (const b of candidates || []) {
    if (!b || b.id === input.bookingId || b.is_test_booking === true) continue;
    const status = String(b.status || '').toLowerCase();
    if (NOT_BOOKED.has(status)) continue;
    if (bookingStage(b) === BOOKING_STAGE.PAYMENT_UNFINISHED) continue;
    const created = ms(b.created_at);
    if (created == null || created < earliest || created > latest) continue;
    // A booking made before the request cannot have covered it.
    const after = created >= received;
    if (isBooking && !after) continue;

    const sameMail = Boolean(leadEmail) && leadEmail === exactEmailKey(b.customer_email);
    const samePhone = Boolean(leadPhone) && leadPhone === exactPhoneKey(b.customer_phone);
    const identity = sameMail || samePhone;
    const oneCustomer = (sameMail && namesOn.email.size <= 1) || (samePhone && namesOn.phone.size <= 1);

    const city = String(b.service_city || '').trim();
    const bookedCity = cityKey(city);
    const cityWords = new Set(bookedCity.split(' ').filter(Boolean));
    const booked = new Map();
    if ((b.items || []).length) (b.items || []).forEach(name => addConcept(booked, itemHeadConcept(name)));
    else for (const [concept, words] of itemConcepts(b.itemText)) addConcept(booked, { concept, words });
    const shared = [...booked.keys()].filter(c => leadConcepts.has(c) && !cityWords.has(c));
    const overlap = shared.length;
    const bookedCategories = serviceCategories(b.service);
    const bothCategories = leadCategories.size > 0 && bookedCategories.size > 0;
    const sameService = bothCategories && [...leadCategories].every(c => bookedCategories.has(c));
    const coversJob = sameService || overlap >= 1;
    // The job, as the silence route reads it: equal categories when both sides
    // have one, else an item that names one kind of job in the catalog.
    const provenJob = bothCategories ? sameService : shared.some(c => conceptProvesJob(c, bookedCategories, leadCategories));
    // Before the request, only the same customer's same job is kept, as a hint.
    if (!after && !(identity && coversJob)) continue;

    const sameName = Boolean(leadNameKey) && leadNameKey === fullNameKey(b.customer_name);
    const bookedNameKey = fullNameKey(b.customer_name);
    const sameDomain = Boolean(privateDomain) && privateDomain === emailDomain(b.customer_email);
    const surname = sameName ? [] : surnameLinkParts(contact, b);
    const sameSurname = surname.length > 0;
    const zip = normalizeZip(b.service_zip);
    const sameZip = Boolean(zip) && leadZips.has(zip);
    const sameCity = Boolean(bookedCity) && (statedCity ? statedCity === bookedCity : !isTheirName(bookedCity) && cityNamedIn(input.placeText, city));
    const samePlace = sameZip || sameCity;
    const domainLink = sameDomain && (samePlace || overlap >= 1);
    const personRank = sameName ? 3 : domainLink ? 2 : sameSurname ? 1 : 0;
    const placeOnly = !identity && !personRank;
    if (placeOnly && !(samePlace && overlap >= 1)) continue;
    // A booking quote is the customer's own booking: a stranger's booking at
    // the same place is not news about it.
    if (isBooking && placeOnly) continue;

    // What keeps the exact shape from silencing, in the owner's words.
    const notSilenced = [];
    if (identity && provenJob) {
      if (isBooking) notSilenced.push('the request is a booking itself');
      if (!after) notSilenced.push('booked before this request');
      if (!SILENCING_STATUSES.has(status)) notSilenced.push('the booking is not confirmed');
      const otherZip = leadZips.size > 0 && Boolean(zip) && !leadZips.has(zip);
      const otherCity = Boolean(bookedCity) && !sameCity && (statedCity ? statedCity !== bookedCity : namedCities.length > 0 && !namedCities.includes(bookedCity));
      if (otherZip || otherCity) notSilenced.push('the request names another place');
      if (leadNameKey && bookedNameKey && leadNameKey !== bookedNameKey) notSilenced.push('the booking is under another name');
      if (!oneCustomer) notSilenced.push(`this ${sameMail && namesOn.email.size > 1 ? 'email' : 'phone'} is on bookings under more than one name`);
      if (lastCustomerAt != null && lastCustomerAt > created) notSilenced.push('they wrote again after this booking');
      // Their later messages could not be read: unknown is never "they did not write".
      if (input.repliesUnknown) notSilenced.push('their later messages could not be read');
    }
    const silences = identity && provenJob && notSilenced.length === 0;

    const reasons = [];
    if (sameMail) reasons.push('Same email');
    if (samePhone) reasons.push('Same phone');
    if (sameName) reasons.push('Same name');
    if (domainLink) reasons.push(`Same email domain ${privateDomain}`);
    reasons.push(...surname.map(l => l.reason));
    if (sameCity) reasons.push(`Same city ${city}`);
    if (sameZip) reasons.push(`Same ZIP ${zip}`);
    if (sameService) reasons.push('Same service');
    const person = sameMail && samePhone ? 'same email and phone' : sameMail ? 'same email' : samePhone ? 'same phone'
      : sameName ? 'same name' : sameSurname ? `${surnameInitial(surname[0].part)} family`
        : domainLink ? `same email domain ${privateDomain}` : '';
    const place = sameZip ? `same ZIP ${zip}` : sameCity ? `same city ${city}` : '';
    const job = overlap >= 1 ? 'same items' : sameService ? 'same service' : '';
    scored.push({
      b,
      created,
      after,
      silences,
      identity,
      personRank,
      surnameOnly: sameSurname && !identity && !sameName,
      placeOnly,
      samePlace,
      coversJob,
      overlap,
      reasons,
      notSilenced,
      summary: [person, place, job, after ? '' : 'booked before this request'].filter(Boolean).join(', '),
      matchedWords: [...new Set(shared.flatMap(c => [...leadConcepts.get(c)]))],
    });
  }
  if (!scored.length) return [];

  // Two or more bookings that share only the place and items, or only the
  // family name, are named as such: the link does not say which one it is.
  const placeOnly = scored.filter(s => s.placeOnly);
  const surnameOnly = scored.filter(s => s.surnameOnly);
  // Links that cover the job come before links that only share the person
  // (review, 2026-12-20: Mark's own later TV booking outranked the household's
  // playset booking and took the one-tap close).
  const personOf = s => s.identity || s.personRank > 0;
  const tier = s => (s.silences ? 0
    : personOf(s) && s.coversJob && s.samePlace ? 1
      : s.placeOnly ? 2
        : personOf(s) && s.coversJob ? 3
          : personOf(s) && s.samePlace ? 4 : 5);
  const strength = s => (s.identity ? 4 : s.personRank);
  scored.sort((x, y) => (tier(x) - tier(y))
    || (Number(y.after) - Number(x.after))
    || (strength(y) - strength(x))
    || (y.overlap - x.overlap)
    || (Math.abs(x.created - received) - Math.abs(y.created - received)));

  return scored.map(s => {
    const b = s.b;
    const days = calendarDaysBetween(received, s.created, timeZone);
    const when = days === 0 ? 'the same day' : days === 1 ? 'the next day' : days > 1 ? `${days} days later`
      : days === -1 ? 'the day before' : `${-days} days before`;
    const items = (b.items || []).slice(0, 3).join(', ');
    const parts = [...s.reasons];
    if (s.matchedWords.length) parts.push(`asked about ${s.matchedWords.slice(0, 4).join(', ')}`);
    // The booking's ref and status travel beside the evidence (link.booking),
    // so every reader names them once (the card header, the close note).
    parts.push(`booked ${when}${items ? `: ${items}` : ''}`);
    const placeAmbiguous = s.placeOnly && placeOnly.length > 1;
    const surnameAmbiguous = s.surnameOnly && surnameOnly.length > 1;
    if (placeAmbiguous) parts.push(`${placeOnly.length} bookings match the same place and items`);
    if (surnameAmbiguous) parts.push('More than one booking shares this surname');
    if (s.notSilenced.length) parts.push(`Not counted as booked: ${s.notSilenced.join(', ')}`);
    return {
      strength: s.silences ? 'exact' : 'hint',
      silences: s.silences,
      before: !s.after,
      booking: { id: b.id, ref: b.ref, status: b.status, createdAt: b.created_at, service: b.service || null, items: b.items || [] },
      summary: s.summary,
      evidence: `${parts.join('; ')}.`,
      reasons: s.reasons,
      matchedWords: s.matchedWords,
      ambiguous: placeAmbiguous || surnameAmbiguous,
    };
  });
}

/** The first-ranked link (householdLinks), or null. */
export function householdMatch(lead, candidates = [], options = {}) {
  return householdLinks(lead, candidates, options)[0] || null;
}

/**
 * Must an automatic reply or quote to this customer wait? Yes while any
 * household link exists, exact or hint: the owner looks first. Every automatic
 * customer send on a lead (the agent's drafts, an automatic quote) checks it.
 */
export function householdHoldsAutomation(match) {
  return Boolean(match && match.booking && match.booking.ref);
}

/** The hint line the board, the alerts and the daily email share: "Already booked? AAE-..., H. family, same city Fischer". */
export function householdHintLine(match) {
  if (!match?.booking?.ref) return '';
  return `Already booked? ${match.booking.ref}${match.summary ? `, ${match.summary}` : ''}`;
}

/**
 * What a booking booked, from the loader's grouped shape, add-ons excluded:
 * { items: item names, itemText: names with their groups, for matching }.
 */
export function bookedItems(groups = []) {
  const items = [];
  const words = [];
  for (const group of groups || []) {
    for (const item of group.items || []) {
      if (item.isAddOn) continue;
      items.push(item.name);
      words.push(item.name, item.subgroup || '');
    }
  }
  return { items, itemText: words.filter(Boolean).join(' / ') };
}

// ── Source rows to leads ─────────────────────────────────────────────────────

/** Is this operations case a lead, and from which source? Returns the source or null. */
export function caseLeadSource(c = {}, { ownerAddress = '' } = {}) {
  if (!ACTIVE_CASE_STATUSES.includes(String(c.status || ''))) return null;
  if (c.booking_id) return null;
  if (c.created_by_type === 'owner' || c.source === 'owner') return null;
  if (/^\s*\[TEST\]/i.test(String(c.subject || ''))) return null;
  const email = String(c.customer_email || '').trim().toLowerCase();
  if (email && ownerAddress && email === String(ownerAddress).trim().toLowerCase()) return null;
  if (c.source === 'contact_form') return LEAD_SOURCES.CONTACT_FORM;
  if (c.source === 'system' && PHONE_SOURCE_REF.test(String(c.source_ref || '')) && (c.customer_name || c.customer_phone)) {
    if (c.created_by_name === RECEPTIONIST_CREATOR) return LEAD_SOURCES.PHONE;
    if (PHONE_SERVICE_TOPICS.test(String(c.description || ''))) return LEAD_SOURCES.PHONE;
  }
  if (c.source === 'system' && String(c.source_ref || '').startsWith(TEXT_PRICE_SOURCE_REF_PREFIX)
    && c.created_by_name === TEXT_PRICE_CREATOR && c.customer_phone
    && PHONE_SERVICE_TOPICS.test(String(c.description || ''))) {
    return LEAD_SOURCES.PHONE;
  }
  return null;
}

function lineValue(text, label) {
  const m = new RegExp(`^${label}:\\s*(.+)$`, 'm').exec(String(text || ''));
  const v = m ? m[1].trim() : '';
  return /^not provided$/i.test(v) ? '' : v;
}

// Our last answer the customer could see, and whether they wrote after it.
function caseConversation(c, events) {
  const ours = (events || []).filter(e => e.event_type !== 'created'
    && ['owner', 'system'].includes(e.actor_type)
    && e.actor_name !== AI_REVIEW_ACTOR
    && String(e.public_message || '').trim());
  let answeredAt = ours.length ? Math.max(...ours.map(e => ms(e.created_at) || 0)) : null;
  if (!answeredAt) answeredAt = ms(c.last_public_update_at);
  const theirs = (events || []).filter(e => e.actor_type === 'customer' && e.event_type !== 'created')
    .map(e => ms(e.created_at)).filter(t => t != null);
  const lastCustomerAt = theirs.length ? Math.max(...theirs) : null;
  return { answeredAt, lastCustomerAt };
}

// Who moves next, and since when the customer has been waiting on us. The
// "we wrote last" rule is booking/_quote-turn.js, shared with the customer's
// own status line.
function waitFrom({ receivedAt, answeredAt, lastCustomerAt, statusWaitingCustomer = false }) {
  if (waitingOnCustomer({ answeredAt, lastCustomerAt })) {
    return { waitingOn: 'customer', answeredAt, clockStartedAt: null, customerReplied: false };
  }
  if (!answeredAt && statusWaitingCustomer && !lastCustomerAt) {
    return { waitingOn: 'customer', answeredAt: null, clockStartedAt: null, customerReplied: false };
  }
  const replied = Boolean(answeredAt && lastCustomerAt && lastCustomerAt > answeredAt);
  return { waitingOn: 'us', answeredAt, clockStartedAt: replied ? lastCustomerAt : receivedAt, customerReplied: replied };
}

function baseFromBooking(b, messages, automaticIds) {
  const receivedAt = ms(b.created_at);
  const convo = quoteThreadTimes(b.id, messages, { automaticIds });
  let wait;
  if (isQuoteAwaitingPrice(b)) {
    wait = waitFrom({ receivedAt, answeredAt: convo.lastOwnerAt, lastCustomerAt: convo.lastCustomerAt });
  } else {
    // Sent: waiting for the customer's approval, unless they wrote since.
    const sentAt = Math.max(ms(b.quote_sent_at) || receivedAt, convo.lastOwnerAt || 0);
    wait = waitFrom({ receivedAt, answeredAt: sentAt, lastCustomerAt: convo.lastCustomerAt });
  }
  const asked = b.date ? `${b.date}${b.time ? ` ${b.time}` : ''}` : null;
  return {
    key: `booking:${b.id}`,
    source: LEAD_SOURCES.BOOKING_QUOTE,
    ref: b.ref,
    bookingId: b.id,
    caseId: null,
    marketRequestId: null,
    caseStatus: null,
    priced: !isQuoteAwaitingPrice(b),
    receivedAt,
    contact: { name: b.customer_name || '', email: b.customer_email || '', phone: b.customer_phone || '' },
    item: b.service || 'Custom quote',
    detail: clip(withoutContactDetails(b.details), 240),
    city: b.service_city || null,
    zip: b.service_zip || null,
    requestedFor: asked,
    // A booking quote is a booking: never silenced, but the same customer
    // booking the job another way shows as a hint and holds any automatic quote.
    match: householdLeadFromBooking(b),
    ...wait,
  };
}

function baseFromCase(c, source, events, { repliesUnknown = false } = {}) {
  const receivedAt = ms(c.created_at);
  const convo = caseConversation(c, events);
  const wait = waitFrom({ receivedAt, answeredAt: convo.answeredAt, lastCustomerAt: convo.lastCustomerAt, statusWaitingCustomer: c.status === 'waiting_customer' });
  // A customer who wrote again after a booking asked something it does not
  // answer: that booking cannot silence the request (householdLinks). When
  // their messages could not be read, no booking silences it.
  const match = { ...householdLeadFromCase(c), lastCustomerAt: convo.lastCustomerAt, repliesUnknown };
  const phoneTopic = lineValue(c.description, 'Topic') || lineValue(c.description, 'Service');
  return {
    key: `case:${c.id}`,
    source,
    ref: c.case_ref,
    bookingId: null,
    caseId: c.id,
    marketRequestId: null,
    caseStatus: c.status,
    priced: false,
    receivedAt,
    contact: { name: c.customer_name || '', email: c.customer_email || '', phone: c.customer_phone || '' },
    item: source === LEAD_SOURCES.PHONE ? (phoneTopic || c.subject || 'Phone request') : (c.subject || 'General inquiry'),
    detail: clip(withoutContactDetails(source === LEAD_SOURCES.PHONE ? (lineValue(c.description, 'Summary') || lineValue(c.description, 'Project') || c.description) : c.description), 240),
    city: match.statedCity || null,
    zip: match.statedZip || zipCodesIn(match.placeText)[0] || null,
    requestedFor: null,
    match,
    ...wait,
  };
}

function baseFromStartedQuote(r) {
  const receivedAt = ms(r.created_at);
  const contacted = r.status === 'contacted';
  const services = Array.isArray(r.services) ? r.services.join(', ') : '';
  return {
    key: `market_request:${r.id}`,
    source: MARKET_REQUEST_LEAD_SOURCES[r.source],
    ref: r.request_ref || null,
    bookingId: null,
    caseId: null,
    marketRequestId: r.id,
    caseStatus: null,
    priced: false,
    receivedAt,
    contact: { name: r.customer_name || '', email: r.customer_email || '', phone: r.customer_phone || '' },
    item: r.requested_service || services || (r.source === WAIT_LEAD_SOURCE ? 'Online booking' : 'Custom quote'),
    detail: clip(withoutContactDetails(r.details), 240),
    city: r.city || null,
    zip: r.zip_code || null,
    requestedFor: null,
    match: householdLeadFromStartedQuote(r),
    waitingOn: contacted ? 'customer' : 'us',
    answeredAt: contacted ? (ms(r.last_contacted_at) || receivedAt) : null,
    clockStartedAt: contacted ? null : receivedAt,
    customerReplied: false,
  };
}

// ── Risk and agent drafts (migration 145) ────────────────────────────────────

function sourceKeyOf(row) {
  if (row.booking_id) return `booking:${row.booking_id}`;
  if (row.case_id) return `case:${row.case_id}`;
  if (row.market_request_id) return `market_request:${row.market_request_id}`;
  return null;
}

/** The level that applies now: a release wins; a hold that has run its course becomes review. */
export function effectiveRisk(row, now = Date.now()) {
  if (!row) return null;
  let level = String(row.level || 'normal');
  if (row.owner_verdict === 'legit') level = 'normal';
  const expires = ms(row.hold_expires_at);
  if (level === 'hold' && expires != null && expires <= now) level = 'review';
  return {
    id: row.id || null,
    level,
    assessedLevel: row.level || null,
    score: Number(row.score) || 0,
    intent: row.intent || 'unknown',
    signals: (Array.isArray(row.signals) ? row.signals : []).map(s => (typeof s === 'string' ? s : s?.code)).filter(Boolean),
    // What each signal found, as the intake check stored it (api/_intake-risk.js
    // writes code, label and evidence), so the owner's card can say why a
    // request is held instead of naming a code.
    signalDetails: (Array.isArray(row.signals) ? row.signals : [])
      .map(s => (typeof s === 'string'
        ? { code: s, label: null, evidence: null, hard: null }
        : { code: s?.code || null, label: s?.label || null, evidence: s?.evidence || null, hard: typeof s?.hard === 'boolean' ? s.hard : null }))
      .filter(s => s.code),
    ownerVerdict: row.owner_verdict || null,
    holdExpiresAt: row.hold_expires_at || null,
  };
}

function proposalView(row, now) {
  if (!row) return null;
  const updated = ms(row.updated_at) || ms(row.created_at) || now;
  return {
    id: row.id,
    status: row.status,
    outcome: row.outcome || null,
    totalCents: row.total_cents ?? null,
    confidence: row.confidence || null,
    updatedAt: row.updated_at || null,
    stalled: row.status === 'pending' && now - updated > AGENT_STALL_MINUTES * MINUTE_MS,
    statusLabel: PROPOSAL_STATUS_LABELS[row.status] || null,
    outcomeLabel: row.outcome ? PROPOSAL_OUTCOME_LABELS[row.outcome] || null : null,
    // The owner reads words: the stored reason (api/_quote-agent.js failureText
    // wrote it), never the error code.
    error: row.status === 'failed' ? (String(row.error_text || '').trim() || PROPOSAL_FAILED_TEXT) : null,
  };
}

// ── The queue ────────────────────────────────────────────────────────────────

// The steps that say only what the lane's name already says. The board draws
// a card's step only when it adds to its lane (`nextStepIsLane` false); alerts
// and emails, which carry no lane, still read every step.
const LANE_ONLY_STEPS = Object.freeze({
  [LEAD_STATES.WAITING_CUSTOMER]: 'Waiting for their reply.',
  [LEAD_STATES.AGENT_WORKING]: 'The agent is preparing a draft.',
});

function nextStepFor(lead) {
  const step = laneStepFor(lead);
  // A hinted request keeps its own step; the hint adds what to check first.
  if (!lead.hint || lead.state === LEAD_STATES.HELD) return step;
  const ref = lead.hint.booking.ref;
  return lead.close
    ? `${step} If ${ref} already covers it, tap Already booked, close.`
    : `${step} If ${ref} already covers it, no reply is needed.`;
}

function laneStepFor(lead) {
  switch (lead.state) {
    // The card's header names the booking and its button closes it, so the
    // step says only what the owner would not otherwise know. A started quote
    // or an unfinished booking has no close (it is not a case): nothing to do.
    case 'likely_booked': return lead.close ? 'No reply needed.' : 'No reply needed. Nothing to close.';
    // The board's verdicts (api/owner/quote-agent.js): "Real customer" on any
    // held request, and Spam and Scam on a contact-form or phone request (they
    // close its case), so the step names what the card offers. A blocked
    // request cannot be released from the board, so its step never offers that.
    case 'held': {
      if (lead.risk?.level === 'block') {
        if ((lead.risk.signals || []).includes('contact_blocked')) return 'The sender is on your block list. Close it, or remove the block in Cases to release it.';
        if (['spam', 'scam'].includes(lead.risk.ownerVerdict)) return `You marked it ${lead.risk.ownerVerdict}. Close it.`;
        return 'Blocked. Open it and close it.';
      }
      return lead.caseId && lead.risk?.id
        ? 'Held for review. Mark it a real customer, spam or scam.'
        : 'Held for review. Mark it a real customer, or open it and close it.';
    }
    case 'waiting_customer':
      return lead.source === LEAD_SOURCES.BOOKING_QUOTE && lead.priced ? 'Quote sent. Waiting for their approval.' : LANE_ONLY_STEPS[LEAD_STATES.WAITING_CUSTOMER];
    case 'agent_working': return LANE_ONLY_STEPS[LEAD_STATES.AGENT_WORKING];
    default: break;
  }
  const check = lead.risk?.level === 'review' ? 'Check before sending. ' : '';
  if (lead.proposal?.status === 'drafted') return `${check}Draft ready. Review and send.`;
  if (lead.proposal?.stalled || lead.proposal?.status === 'failed') return `${check}The agent could not prepare this. Price it yourself.`;
  if (lead.customerReplied) return `${check}They replied. Answer them.`;
  if (lead.source === LEAD_SOURCES.STARTED_QUOTE) return 'They stopped before sending. Reach out if you want the job.';
  if (lead.source === LEAD_SOURCES.BOOKING_WAIT) return 'They were asked to wait while booking and have not booked since. Call or email to finish the booking.';
  if (lead.source === LEAD_SOURCES.BOOKING_QUOTE) return `${check}Price it, or ask one question.`;
  if (lead.source === LEAD_SOURCES.PHONE) return `${check}Call or email them back with a price, a question or a decline.`;
  return `${check}Reply with a price, a question or a decline.`;
}

/**
 * Pure: decide every lead from rows already read. Exported for tests and for
 * callers that already hold the rows; buildLeadQueue() reads and calls this.
 */
export function computeLeadQueue({
  now = Date.now(),
  hours = supportHours(),
  ownerAddress = '',
  bookings = [],
  bookingMessages = [],
  automaticReplyIds = [],
  cases = [],
  caseEvents = [],
  startedQuotes = [],
  candidates = [],
  risks = [],
  proposals = [],
  unavailable = [],
  migration145 = { applied: true, missing: [] },
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const eventsByCase = new Map();
  for (const e of caseEvents || []) {
    if (!eventsByCase.has(e.case_id)) eventsByCase.set(e.case_id, []);
    eventsByCase.get(e.case_id).push(e);
  }

  const automaticIds = automaticReplyIds instanceof Set ? automaticReplyIds : new Set(automaticReplyIds || []);
  const bases = [];
  for (const b of bookings || []) {
    if (!b || b.is_test_booking === true || b.status !== 'pending') continue;
    if (!isQuoteAwaitingPrice(b) && b.payment_status !== 'quote_pending_approval') continue;
    bases.push(baseFromBooking(b, bookingMessages, automaticIds));
  }
  // The case replies read failed (buildLeadQueue names it in unavailable).
  const repliesUnknown = (unavailable || []).some(u => u?.source === CASE_REPLIES_SOURCE);
  for (const c of cases || []) {
    const source = caseLeadSource(c, { ownerAddress });
    if (source) bases.push(baseFromCase(c, source, eventsByCase.get(c.id), { repliesUnknown }));
  }
  for (const r of startedQuotes || []) {
    if (!r || !MARKET_REQUEST_LEAD_SOURCES[r.source] || !['new', 'contacted'].includes(r.status)) continue;
    const created = ms(r.created_at);
    if (created == null || (r.status === 'new' && nowMs - created < STARTED_QUOTE_QUIET_HOURS * 3600 * 1000)) continue;
    bases.push(baseFromStartedQuote(r));
  }

  const riskByKey = new Map();
  for (const row of risks || []) {
    const key = sourceKeyOf(row);
    if (key && !row.superseded_at) riskByKey.set(key, row);
  }
  const proposalByKey = new Map();
  for (const row of proposals || []) {
    const key = sourceKeyOf(row);
    if (!key) continue;
    const prior = proposalByKey.get(key);
    if (!prior || (ms(row.updated_at) || 0) > (ms(prior.updated_at) || 0)) proposalByKey.set(key, row);
  }

  const leads = bases.map(base => {
    const risk = effectiveRisk(riskByKey.get(base.key), nowMs);
    const proposal = proposalView(proposalByKey.get(base.key), nowMs);
    // The best household link: exact (the same customer, the same job) or a hint.
    const match = base.match ? householdMatch(base.match, candidates, { timeZone: hours.timeZone }) : null;
    const silenced = match?.silences === true;

    let state;
    if (risk && ['hold', 'block'].includes(risk.level)) state = LEAD_STATES.HELD;
    else if (silenced) state = LEAD_STATES.LIKELY_BOOKED;
    else if (base.waitingOn === 'customer') state = LEAD_STATES.WAITING_CUSTOMER;
    else if (proposal?.status === 'pending' && !proposal.stalled) state = LEAD_STATES.AGENT_WORKING;
    else state = LEAD_STATES.NEEDS_YOU;

    // A reply is owed only in the lanes that page. A held request is not owed
    // one until it is released (then the clock counts from when it came in),
    // so it carries no deadline and is never drawn as overdue: "Overdue: N"
    // is exactly the cards drawn overdue (review, 2026-12-19).
    const owesReply = base.waitingOn === 'us' && (state === LEAD_STATES.NEEDS_YOU || state === LEAD_STATES.AGENT_WORKING);
    const deadline = owesReply && !LISTED_DAILY.has(base.source) && base.clockStartedAt != null
      ? replyDeadline(base.clockStartedAt, { hours })
      : null;
    const dueMs = deadline ? deadline.dueAt.getTime() : null;
    const overdue = dueMs != null && nowMs >= dueMs;
    const pages = deadline != null;
    let alarmChannel = null;
    if (pages) alarmChannel = 'ladder';
    else if (state === LEAD_STATES.NEEDS_YOU && LISTED_DAILY.has(base.source)) alarmChannel = 'daily_started_quote';

    const lead = {
      key: base.key,
      source: base.source,
      sourceLabel: LEAD_SOURCE_LABELS[base.source],
      ref: base.ref,
      bookingId: base.bookingId,
      caseId: base.caseId,
      marketRequestId: base.marketRequestId,
      caseStatus: base.caseStatus,
      state,
      stateLabel: LEAD_LANE_LABELS[state],
      nextActor: state === LEAD_STATES.AGENT_WORKING ? 'agent'
        : state === LEAD_STATES.WAITING_CUSTOMER ? 'customer' : 'owner',
      customer: { displayName: leadDisplayName(base.contact.name) },
      contact: base.contact,
      item: clip(base.item, 120),
      detail: base.detail,
      city: base.city || null,
      zip: base.zip || null,
      requestedFor: base.requestedFor,
      priced: base.priced,
      receivedAt: iso(base.receivedAt),
      answeredAt: iso(base.answeredAt),
      customerReplied: base.customerReplied,
      clockStartedAt: deadline ? iso(base.clockStartedAt) : null,
      deadline: deadline ? {
        dueAt: deadline.dueAt.toISOString(),
        dueSoonAt: deadline.dueSoonAt.toISOString(),
        businessMinutes: deadline.businessMinutes,
      } : null,
      dueLabel: deadline ? formatDueLabel(deadline.dueAt, new Date(nowMs), hours.timeZone) : null,
      overdue,
      pages,
      alarmChannel,
      risk,
      proposal,
      // household: the exact match that put the request in Likely booked.
      // hint: any other link, shown on the card; the request still pages.
      household: silenced ? match : null,
      hint: match && !silenced ? match : null,
      automationHeld: householdHoldsAutomation(match),
      // The one-tap close: the default for an exact match, the owner's choice
      // for a hint. The server re-checks the link before closing.
      close: match && base.caseId
        ? { endpoint: '/api/owner/case-action', caseId: base.caseId, expectedStatus: base.caseStatus, action: 'resolve', reason: BOOKED_BY_HOUSEHOLD, bookingRef: match.booking.ref, confirmed: true }
        : null,
    };
    lead.nextStep = nextStepFor(lead);
    lead.nextStepIsLane = lead.nextStep === LANE_ONLY_STEPS[state];
    return lead;
  });

  const byDue = (a, b) => (ms(a.deadline?.dueAt) ?? Infinity) - (ms(b.deadline?.dueAt) ?? Infinity)
    || (ms(a.receivedAt) || 0) - (ms(b.receivedAt) || 0);
  const byReceived = (a, b) => (ms(a.receivedAt) || 0) - (ms(b.receivedAt) || 0);
  const lanes = Object.fromEntries(LEAD_LANE_ORDER.map(state => [state, []]));
  for (const lead of leads) lanes[lead.state].push(lead);
  lanes.needs_you.sort(byDue);
  lanes.agent_working.sort(byDue);
  lanes.waiting_customer.sort((a, b) => (ms(b.answeredAt) || 0) - (ms(a.answeredAt) || 0));
  lanes.held.sort(byReceived);
  lanes.likely_booked.sort(byReceived);
  const ordered = LEAD_LANE_ORDER.flatMap(state => lanes[state]);
  const overdue = ordered.filter(lead => lead.overdue && lead.pages);
  const paging = ordered.filter(lead => lead.alarmChannel === 'ladder');
  const hinted = ordered.filter(lead => lead.hint);
  const startedQuotesToTell = ordered.filter(lead => lead.alarmChannel === 'daily_started_quote');

  const counts = Object.fromEntries(LEAD_LANE_ORDER.map(state => [state, lanes[state].length]));
  counts.overdue = overdue.length;
  counts.hinted = hinted.length;
  counts.total = ordered.length;

  const missing145 = [...new Set(migration145?.missing || [])];
  // The Agent working lane is drawn only while it holds a request: until the
  // agent drafts (PR 2) it is always empty and would take a fifth of the board.
  const laneOrder = LEAD_LANE_ORDER.filter(state => state !== LEAD_STATES.AGENT_WORKING || lanes[state].length > 0);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    complete: !(unavailable || []).length,
    unavailable: unavailable || [],
    migration145: {
      applied: missing145.length === 0,
      missing: missing145,
      note: missing145.length
        ? 'Migration 145 is not applied: held requests and agent drafts are not shown. Every request still appears and still has its reply deadline.'
        : null,
    },
    supportHours: { label: hours.label, timeZone: hours.timeZone, valid: hours.valid, reason: hours.reason || null },
    laneOrder,
    laneLabels: LEAD_LANE_LABELS,
    lanes,
    counts,
    overdue,
    paging,
    hinted,
    startedQuotesToTell,
    leads: ordered,
  };
}

// ── Reading the rows ─────────────────────────────────────────────────────────

async function readRows(label, build, ctx, { schema145 = false } = {}) {
  try {
    const { data, error } = await build();
    if (error) throw error;
    return data || [];
  } catch (error) {
    if (schema145 && isMissingSchemaError(error)) {
      ctx.migration145.missing.push(label);
      return [];
    }
    noteUnreadable(ctx, label, error);
    return [];
  }
}

function chunks(list, size = 150) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Bookings that could show the household booked, with their booked item names. */
const CANDIDATE_LIMIT = 2000;

export async function loadHouseholdCandidates(sb, sinceIso, ctx = { unavailable: [] }, { untilIso = null, loadItems = loadBookingItems } = {}) {
  if (!sinceIso) return [];
  const rows = await readRows('bookings since the requests', () => {
    let q = sb.from('bookings').select(CANDIDATE_FIELDS).gte('created_at', sinceIso);
    if (untilIso) q = q.lte('created_at', untilIso);
    return q.order('created_at', { ascending: true }).limit(CANDIDATE_LIMIT);
  }, ctx);
  if (rows.length >= CANDIDATE_LIMIT) {
    ctx.unavailable.push({ source: 'bookings since the requests', reason: `Only the first ${CANDIDATE_LIMIT} bookings were compared; a later booking by the same household may be missed.` });
  }
  const usable = rows.filter(b => b.is_test_booking !== true && !NOT_BOOKED.has(String(b.status || '')));
  const items = new Map();
  try {
    for (const ids of chunks(usable.map(b => b.id))) {
      const grouped = await loadItems(ids, { sb });
      grouped.forEach((groups, id) => items.set(id, bookedItems(groups)));
    }
  } catch (error) {
    noteUnreadable(ctx, 'booked items', error);
  }
  return usable.map(b => ({ ...b, items: items.get(b.id)?.items || [], itemText: items.get(b.id)?.itemText || '' }));
}

/**
 * Read every source and decide the queue. Never throws: a source that cannot be
 * read is named in `unavailable` and the rest still come back.
 */
export async function buildLeadQueue(sb, { now = new Date(), env = process.env, loadItems = loadBookingItems } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const ctx = { unavailable: [], migration145: { applied: true, missing: [] } };
  const hours = supportHours(env);

  const [bookings, cases, startedQuotes] = await Promise.all([
    readRows('quote bookings', () => sb.from('bookings').select(BOOKING_LEAD_FIELDS)
      .eq('status', 'pending')
      .in('payment_status', ['card_saved', 'not_required', 'quote_pending_approval'])
      .order('created_at', { ascending: true })
      .limit(500), ctx),
    readRows('contact-form and phone cases', () => sb.from('operations_cases').select(CASE_LEAD_FIELDS)
      .in('status', ACTIVE_CASE_STATUSES)
      .in('source', ['contact_form', 'system'])
      .order('created_at', { ascending: true })
      .limit(500), ctx),
    readRows('started quotes', () => sb.from('market_requests').select(STARTED_QUOTE_FIELDS)
      .in('source', Object.keys(MARKET_REQUEST_LEAD_SOURCES))
      .in('status', ['new', 'contacted'])
      .order('created_at', { ascending: true })
      .limit(200), ctx),
  ]);

  const ownerAddress = ownerEmail();
  const leadBookings = bookings.filter(b => b.is_test_booking !== true);
  const leadCases = cases.filter(c => caseLeadSource(c, { ownerAddress }));
  const bookingIds = leadBookings.map(b => b.id);
  const caseIds = leadCases.map(c => c.id);
  const earliestOf = rows => {
    const t = Math.min(...rows.map(r => ms(r.created_at) ?? Infinity));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  const earliestIso = earliestOf([...leadBookings, ...leadCases, ...startedQuotes]);
  // Every request is matched, booking quotes included (as hints only). A
  // booking made up to HOUSEHOLD_BEFORE_DAYS before a request is read too: the
  // same customer's earlier booking for the same job shows as a hint.
  const householdFrom = earliestOf([...leadBookings, ...leadCases, ...startedQuotes]);
  const householdSince = householdFrom ? iso(Date.parse(householdFrom) - HOUSEHOLD_BEFORE_DAYS * DAY_MS) : null;

  const [threads, caseEvents, candidates, risks, proposals] = await Promise.all([
    // The quote threads and which replies AI assist sent on its own: the same
    // reader the customer's status line uses (booking/_quote-turn.js).
    loadQuoteThreads(sb, bookingIds).then(t => {
      for (const f of t.failures) noteUnreadable(ctx, f.source, f.error);
      return t;
    }),
    caseIds.length
      ? Promise.all(chunks(caseIds).map(ids => readRows(CASE_REPLIES_SOURCE, () => sb.from('operations_case_events')
        .select('case_id, event_type, actor_type, actor_name, public_message, created_at')
        .in('case_id', ids)
        .order('created_at', { ascending: true })
        .limit(3000), ctx))).then(parts => parts.flat())
      : [],
    loadHouseholdCandidates(sb, householdSince, ctx, { loadItems }),
    earliestIso
      ? readRows('intake_risk_assessments', () => sb.from('intake_risk_assessments')
        .select('id, booking_id, case_id, market_request_id, intent, score, level, signals, hold_expires_at, owner_verdict, superseded_at, created_at')
        .is('superseded_at', null)
        .gte('created_at', earliestIso)
        .limit(1000), ctx, { schema145: true })
      : [],
    earliestIso
      ? readRows('ai_quote_proposals', () => sb.from('ai_quote_proposals')
        .select('id, booking_id, case_id, market_request_id, status, outcome, total_cents, confidence, error_text, updated_at, created_at')
        .in('status', ['pending', 'drafted', 'failed'])
        .gte('created_at', earliestIso)
        .limit(1000), ctx, { schema145: true })
      : [],
  ]);

  // With no leads there is nothing to read from 145; probe it so the owner
  // still learns whether the migration is in.
  if (!earliestIso) {
    await readRows('ai_quote_proposals', () => sb.from('ai_quote_proposals').select('id').limit(1), ctx, { schema145: true });
    await readRows('intake_risk_assessments', () => sb.from('intake_risk_assessments').select('id').limit(1), ctx, { schema145: true });
  }

  return computeLeadQueue({
    now: nowMs,
    hours,
    ownerAddress,
    bookings: leadBookings,
    bookingMessages: threads.messages,
    automaticReplyIds: threads.automaticIds,
    cases: leadCases,
    caseEvents,
    startedQuotes,
    candidates,
    risks,
    proposals,
    unavailable: ctx.unavailable,
    migration145: ctx.migration145,
  });
}

/**
 * The owner's one-tap close, checked again on the server
 * (api/owner/case-action.js): is this booking linked to this case, exactly or
 * by a hint? Recomputes every link from the database and returns the link for
 * `bookingRef`, or null when the booking is not linked (refused). The
 * browser's word is never taken.
 */
export async function confirmHouseholdBooking(sb, operationCase, bookingRef, { loadItems = loadBookingItems, ownerAddress = ownerEmail(), timeZone = supportHours().timeZone } = {}) {
  const source = caseLeadSource(operationCase, { ownerAddress });
  if (!source || !bookingRef) return null;
  const received = ms(operationCase.created_at);
  if (received == null) return null;
  const ctx = { unavailable: [] };
  const candidates = await loadHouseholdCandidates(sb, iso(received - HOUSEHOLD_BEFORE_DAYS * DAY_MS), ctx, {
    untilIso: iso(received + HOUSEHOLD_WINDOW_DAYS * DAY_MS),
    loadItems,
  });
  if (ctx.unavailable.length) {
    const error = new Error(`The bookings could not be read: ${ctx.unavailable.map(u => u.reason).join('; ')}`);
    error.status = 503;
    throw error;
  }
  // What the board read too: when the customer last wrote. A read that fails
  // makes the link a hint (the note then says the owner confirmed it), and
  // never blocks the owner's close.
  const { data: events, error: eventsError } = await sb.from('operations_case_events')
    .select('case_id, event_type, actor_type, actor_name, public_message, created_at')
    .eq('case_id', operationCase.id)
    .limit(3000);
  const lead = {
    ...householdLeadFromCase(operationCase),
    lastCustomerAt: eventsError ? null : caseConversation(operationCase, events).lastCustomerAt,
    repliesUnknown: Boolean(eventsError),
  };
  const ref = String(bookingRef).trim().toUpperCase();
  return householdLinks(lead, candidates, { timeZone }).find(link => link.booking.ref === ref) || null;
}

/** The resolution note a one-tap close writes: the booking, how it is linked, and the evidence. */
export function householdCloseNote(match, ownerNote = '') {
  const extra = String(ownerNote || '').trim();
  const head = match.silences
    ? `Booked by the same customer as ${match.booking.ref}.`
    : `Closed by the owner as booked by the same household as ${match.booking.ref} (a hint they confirmed).`;
  return clip(`${head} ${match.evidence} No reply needed.${extra ? ` ${extra}` : ''}`, 4000);
}

// ── The alarm ladder ─────────────────────────────────────────────────────────
// 60 minutes unanswered, then 75% of the reply deadline, then the deadline,
// then every six hours. Email from ops-alert, which needs no AI, so the alarms
// keep running when the agent is down. Held, waiting and likely-booked leads
// never page.

const STAGE_ORDER = ['waiting', 'due_soon', 'overdue'];

/** The ladder step this lead has reached, or null. */
export function leadAlarmStage(lead, now = Date.now()) {
  if (!lead?.pages || lead.alarmChannel !== 'ladder' || !lead.deadline) return null;
  const t = now instanceof Date ? now.getTime() : Number(now);
  if (t >= Date.parse(lead.deadline.dueAt)) return 'overdue';
  if (t >= Date.parse(lead.deadline.dueSoonAt)) return 'due_soon';
  const start = ms(lead.clockStartedAt);
  if (start != null && t - start >= FIRST_ALARM_MINUTES * MINUTE_MS) return 'waiting';
  return null;
}

/** The owner-facing line for one ladder step. */
export function leadAlarmLabel(lead, stage) {
  const what = lead.source === LEAD_SOURCES.BOOKING_QUOTE
    ? (lead.priced ? 'Quote question waiting for your answer' : 'Quote request waiting for your price')
    : `${lead.sourceLabel} waiting for a reply`;
  const asked = lead.requestedFor ? ` — customer asked for ${lead.requestedFor}` : '';
  if (stage === 'overdue') return `Reply overdue (was due ${lead.dueLabel}) — ${what.charAt(0).toLowerCase()}${what.slice(1)}`;
  if (stage === 'due_soon') return `Reply due by ${lead.dueLabel} — ${what.charAt(0).toLowerCase()}${what.slice(1)}`;
  return `${what}${asked}. Reply due by ${lead.dueLabel}`;
}

/**
 * Should this lead's current step be emailed now? `sent`: earlier
 * LEAD_ALERT_EVENT rows as { leadKey, stage, clockStartedAt, created_at }.
 * Each step goes once per wait; overdue repeats every OVERDUE_REPEAT_HOURS.
 */
export function leadAlarmDue(lead, sent = [], now = Date.now()) {
  const stage = leadAlarmStage(lead, now);
  if (!stage) return null;
  const t = now instanceof Date ? now.getTime() : Number(now);
  const mine = (sent || []).filter(row => row.leadKey === lead.key && row.clockStartedAt === lead.clockStartedAt);
  if (stage === 'overdue') {
    const recent = mine.some(row => row.stage === 'overdue' && t - (ms(row.created_at) || 0) < OVERDUE_REPEAT_HOURS * 3600 * 1000);
    if (recent) return null;
  } else {
    const reached = STAGE_ORDER.indexOf(stage);
    if (mine.some(row => STAGE_ORDER.indexOf(row.stage) >= reached)) return null;
  }
  return { stage, label: leadAlarmLabel(lead, stage), severity: 'HIGH' };
}

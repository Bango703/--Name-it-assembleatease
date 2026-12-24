// What the AI may look up before it answers a message or closes a case
// (owner, 2026-11-30: "ai must research account detail before responding or
// closing"). Every tool here READS; none writes, sends or moves money. Each
// returns a short, plain summary so the model sees the facts a person would
// open on the dashboard: who this is, their bookings, where each one stands,
// what was paid, which Easer, what was said, and why a booking was lost.
//
// The model chooses which tools to call (api/_ai-agent.js). What it may DO
// with the answer is decided in code afterwards, never by the model.

import { customerStatusLabel } from './booking/_customer-status.js';
import { formatAppointmentDate } from './booking/_appt-date.js';
import { loadLossCauses, loadEaserLostJobs } from './booking/_loss-cause.js';
import { loadEaserStrikeSummary, reliabilityWindowStartIso } from './_easer-reliability.js';
import { operationCaseTypeLabel, operationCaseOwnerStatusLabel } from './_operation-cases.js';
// The household rule has one owner (api/_lead-queue.js). Owner, 2026-12-19: a
// Fischer request read "no bookings" nine times while the same household had
// booked it under another name and email.
import { householdLeadFromCase, householdLinks, loadHouseholdCandidates, exactEmailKey, exactPhoneKey, HOUSEHOLD_BEFORE_DAYS, HOUSEHOLD_WINDOW_DAYS } from './_lead-queue.js';
// Money in plain, true words has one owner (api/_case-playbook.js). Owner,
// 2026-12-21: the AI wrote "Phil Hawkins is due $105.00" ten times from the
// timeline's "Easer due" line while the payout had been paid in October.
import { customerPaymentState, easerPayState } from './_case-playbook.js';
import { withoutContactDetails } from './_lead-queue.js';
import { callTool } from './_mcp-tools.js';
import { formatCents } from './booking/_quote-draft.js';

const MAX_RESULT_CHARS = 6000;
// en_route_location: whether an Easer shared their location on the way is never
// AI input (the en-route location isolation guard holds this).
const NOISE_EVENTS = /email|notification|sms|push|reminder|viewed|tracking|ops_alert|terms|nudge|relay_sent|escalated|en_route_location/i;
const CLOSED = new Set(['completed', 'cancelled', 'declined', 'refunded']);

const digits = (value) => String(value || '').replace(/\D/g, '');
const last10 = (value) => digits(value).slice(-10);
/** Search text with nothing PostgREST reads as syntax. */
const safeTerm = (value) => String(value || '').replace(/[^\p{L}\p{N}@._+\- ]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const money = (cents) => (Number.isFinite(Number(cents)) && Number(cents) > 0 ? `$${(Number(cents) / 100).toFixed(2)}` : null);
// Times go to the model already in America/Chicago, with "days ago" counted
// by code (design 2026-12-19, section 2 "Dates"): the prompt forbids date
// arithmetic, so the tools do it.
const CHICAGO = 'America/Chicago';
const plainSpaces = (text) => text.replace(/[\u202f\u00a0]/g, ' ');
const chicagoDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: CHICAGO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
/** Whole calendar days between two instants, in Chicago. */
function chicagoDaysBetween(fromMs, toMs) {
  return Math.round((Date.parse(`${chicagoDate(toMs)}T00:00:00Z`) - Date.parse(`${chicagoDate(fromMs)}T00:00:00Z`)) / 86400000);
}
function agoWords(days) {
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days > 1) return `${days} days ago`;
  if (days === -1) return 'tomorrow';
  return `in ${-days} days`;
}
/** "2026-12-19 (2 days ago)": the Chicago calendar day of an instant. */
export function chicagoDay(iso, now = Date.now()) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return null;
  return `${chicagoDate(ms)} (${agoWords(chicagoDaysBetween(ms, now))})`;
}
/** "2026-12-19 3:04 PM CT": the Chicago wall time of an instant. */
export function chicagoStamp(iso) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return 'time unknown';
  const time = plainSpaces(new Intl.DateTimeFormat('en-US', { timeZone: CHICAGO, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)));
  return `${chicagoDate(ms)} ${time} CT`;
}
/** "2026-12-19 3:04 PM CT (2 days ago)": the Chicago wall time and how long ago. */
export function chicagoStampAgo(iso, now = Date.now()) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return 'time unknown';
  return `${chicagoStamp(iso)} (${agoWords(chicagoDaysBetween(ms, now))})`;
}
const day = (iso, now) => chicagoDay(iso, now);
const clip = (text, n) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 3)}...` : s;
};
const out = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS - 20)} ...(truncated)` : text;
};

export const RESEARCH_TOOLS = Object.freeze([
  {
    name: 'find_person',
    description: 'Look someone up by phone number, email address or name. Returns their bookings (newest first, with status and why any were lost), price requests, support cases, and any Easer account. Call it with each detail you have: phone first, then email, then name.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A phone number, an email address, or a name.' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_booking',
    description: 'Open one booking by its reference (AAE-...). Returns the service, items, appointment, where it stands, the Easer, payment, why it was lost if it was, what happened on it (timeline) and the messages on it.',
    input_schema: {
      type: 'object',
      properties: { ref: { type: 'string', description: 'The booking reference, for example AAE-KGHIYYXOOY.' } },
      required: ['ref'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_easer',
    description: 'Open an Easer (pro) by name or id. Returns their status, availability, area, upcoming jobs, reliability strikes and jobs lost in the last 90 days.',
    input_schema: {
      type: 'object',
      properties: { name_or_id: { type: 'string' } },
      required: ['name_or_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_case',
    description: 'Open a support case by its reference (AAE-CS-..., AAE-AI-..., AAE-OP-...). Returns what was reported and everything added to it since.',
    input_schema: {
      type: 'object',
      properties: { case_ref: { type: 'string' } },
      required: ['case_ref'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_texts',
    description: 'Read the text-message conversation with a phone number, newest last.',
    input_schema: {
      type: 'object',
      properties: { phone: { type: 'string' } },
      required: ['phone'],
      additionalProperties: false,
    },
  },
]);

export const RESEARCH_TOOL_NAMES = Object.freeze(RESEARCH_TOOLS.map((tool) => tool.name));

/**
 * Run one research tool. `seen` collects what was opened, so code can check
 * that anything the AI cites was actually looked at:
 *   seen.bookings: Map<ref, booking row>   seen.cases: Map<ref, case row>
 */
export async function runResearchTool(sb, name, input = {}, seen = newSeen()) {
  try {
    switch (name) {
      case 'find_person': return out(await findPerson(sb, input.query, seen));
      case 'get_booking': return out(await getBooking(sb, input.ref, seen));
      case 'get_easer': return out(await getEaser(sb, input.name_or_id));
      case 'get_case': return out(await getCase(sb, input.case_ref, seen));
      case 'get_texts': return out(await getTexts(sb, input.phone, seen));
      default: return out({ error: `Unknown tool ${name}.` });
    }
  } catch (error) {
    return out({ error: `This could not be read: ${clip(error?.message || error, 200)}. Treat it as unknown, not as none.` });
  }
}

export function newSeen({ focusCase = null, now = Date.now() } = {}) {
  // households: case id -> householdBookingsForCase result, read once per run.
  // focusCase: the case under review, so find_person also checks its household.
  // now: the clock "days ago" is counted from.
  return { bookings: new Map(), cases: new Map(), households: new Map(), focusCase, now };
}

const DAY_MS = 86400000;

/**
 * Bookings linked to an unlinked case by the household rule
 * (api/_lead-queue.js householdLinks, the same links the Leads board shows),
 * best first, at most three. Never throws. Returns
 *   { matches: [{ ref, status, created, strength, summary, evidence, items, matched_words }], unavailable: [reason] }
 * strength 'exact': the same email or phone and the same kind of job. 'hint':
 * any other link (the family name, the same place and items). An unavailable
 * read means unknown, never none. Every match is for the owner to confirm;
 * nothing here closes a case.
 */
export async function householdBookingsForCase(sb, operationCase, { seen = null, loadItems } = {}) {
  const c = operationCase || {};
  if (!c.id || c.booking_id) return { matches: [], unavailable: [] };
  if (seen?.households?.has(c.id)) return seen.households.get(c.id);
  let result;
  const received = Date.parse(c.created_at || '');
  if (!Number.isFinite(received)) {
    result = { matches: [], unavailable: ['The case has no opening time.'] };
  } else {
    const ctx = { unavailable: [] };
    try {
      const candidates = await loadHouseholdCandidates(sb, new Date(received - HOUSEHOLD_BEFORE_DAYS * DAY_MS).toISOString(), ctx, {
        untilIso: new Date(received + HOUSEHOLD_WINDOW_DAYS * DAY_MS).toISOString(),
        ...(loadItems ? { loadItems } : {}),
      });
      const found = householdLinks(householdLeadFromCase(c), candidates).slice(0, 3);
      result = {
        matches: found.map((m) => ({
          ref: m.booking.ref,
          status: m.booking.status,
          created: day(m.booking.createdAt, seen?.now),
          strength: m.strength,
          summary: m.summary,
          evidence: clip(m.evidence, 300),
          items: (m.booking.items || []).slice(0, 4).map((i) => clip(i, 60)),
          matched_words: (m.matchedWords || []).slice(0, 6),
        })),
        unavailable: ctx.unavailable.map((u) => clip(`${u.source}: ${u.reason}`, 200)),
      };
    } catch (error) {
      result = { matches: [], unavailable: [clip(error?.message || error, 200)] };
    }
  }
  seen?.households?.set(c.id, result);
  return result;
}

/** The household lines a tool result carries for an unlinked case. */
function householdFields(household) {
  if (!household) return {};
  const fields = { possible_household_bookings: household.matches };
  if (household.unavailable.length) {
    fields.household_check = `Could not be completed (${household.unavailable.join('; ')}). Treat a household booking as unknown, not as none.`;
  }
  return fields;
}

function bookingSummary(booking, loss, now = Date.now()) {
  const status = customerStatusLabel(booking);
  return {
    ref: booking.ref,
    status: booking.status,
    customer_view: status.label,
    lost_because: loss ? `${loss.label}${loss.detail ? ` (${clip(loss.detail, 160)})` : ''}` : undefined,
    service: clip(booking.service, 80),
    appointment: booking.date ? `${formatAppointmentDate(booking.date)}${booking.time ? `, ${booking.time}` : ''}` : null,
    city: booking.service_city || null,
    created: day(booking.created_at, now),
    test_booking: booking.is_test_booking === true ? true : undefined,
  };
}

async function findPerson(sb, rawQuery, seen) {
  const query = safeTerm(rawQuery);
  if (!query || query.length < 3) return { error: 'Give a phone number, an email address or a name of at least 3 characters.' };
  const phone = last10(query).length === 10 ? last10(query) : null;
  const email = /@/.test(query) ? query.toLowerCase() : null;
  const name = !phone && !email ? query : null;

  let bookingsQuery = sb.from('bookings').select('*').order('created_at', { ascending: false }).limit(10);
  if (phone) bookingsQuery = bookingsQuery.like('customer_phone', `%${phone}`);
  else if (email) bookingsQuery = bookingsQuery.ilike('customer_email', email);
  else bookingsQuery = bookingsQuery.ilike('customer_name', `%${name}%`);
  const { data: bookings, error } = await bookingsQuery;
  if (error) throw error;
  for (const booking of bookings || []) seen.bookings.set(booking.ref, booking);
  let losses = new Map();
  try { losses = await loadLossCauses(sb, bookings || []); } catch { /* shown without the reason */ }

  let requestsQuery = sb.from('market_requests').select('request_ref, status, requested_service, city, created_at, converted_booking_id').order('created_at', { ascending: false }).limit(5);
  if (phone) requestsQuery = requestsQuery.like('customer_phone', `%${phone}`);
  else if (email) requestsQuery = requestsQuery.ilike('customer_email', email);
  else requestsQuery = requestsQuery.ilike('customer_name', `%${name}%`);
  const { data: requests } = await requestsQuery;

  let casesQuery = sb.from('operations_cases').select('id, case_ref, case_type, status, subject, created_at, booking_id, customer_email, customer_phone').order('created_at', { ascending: false }).limit(8);
  if (phone) casesQuery = casesQuery.like('customer_phone', `%${phone}`);
  else if (email) casesQuery = casesQuery.ilike('customer_email', email);
  else casesQuery = casesQuery.or(`subject.ilike.%${name}%,description.ilike.%${name}%`);
  const { data: cases } = await casesQuery;
  for (const c of cases || []) seen.cases.set(c.case_ref, c);

  let easersQuery = sb.from('profiles').select('id, full_name, status, application_status, city, zip').eq('role', 'assembler').limit(5);
  if (phone) easersQuery = easersQuery.like('phone', `%${phone}`);
  else if (email) easersQuery = easersQuery.ilike('email', email);
  else easersQuery = easersQuery.ilike('full_name', `%${name}%`);
  const { data: easers } = await easersQuery;

  const focus = seen?.focusCase && !seen.focusCase.booking_id ? seen.focusCase : null;
  const household = focus ? await householdBookingsForCase(sb, focus, { seen }) : null;
  const householdCount = household?.matches.length || 0;

  return {
    searched_by: phone ? 'phone' : email ? 'email' : 'name',
    bookings: (bookings || []).map((b) => bookingSummary(b, losses.get(b.id), seen.now)),
    price_requests: (requests || []).map((r) => ({ ref: r.request_ref, status: r.status, service: clip(r.requested_service, 60), city: r.city, created: day(r.created_at, seen.now), became_booking: Boolean(r.converted_booking_id) })),
    support_cases: (cases || []).map((c) => ({ ref: c.case_ref, type: operationCaseTypeLabel(c.case_type), status: operationCaseOwnerStatusLabel(c.status), subject: clip(c.subject, 80), created: day(c.created_at, seen.now) })),
    easer_accounts: (easers || []).map((e) => ({ id: e.id, name: e.full_name, status: e.status, application: e.application_status, city: e.city })),
    ...(focus ? householdFields(household) : {}),
    note: (bookings || []).length
      ? undefined
      : householdCount
        ? `No bookings under this ${phone ? 'phone' : email ? 'email' : 'name'}, but ${householdCount === 1 ? 'a booking' : `${householdCount} bookings`} that may be the same household's ${householdCount === 1 ? 'is' : 'are'} listed in possible_household_bookings (each with why it is linked). The household may have booked under another name. Open ${householdCount === 1 ? 'it' : 'them'} with get_booking; do not say they have no bookings.`
        : 'No bookings found for this search. Try the other details you have before concluding they have none.',
  };
}

async function getBooking(sb, rawRef, seen) {
  const ref = safeTerm(rawRef).toUpperCase().replace(/\s/g, '');
  if (!/^AAE-[A-Z0-9]+$/.test(ref)) return { error: 'Give a booking reference like AAE-XXXXXXXXXX.' };
  const { data: booking, error } = await sb.from('bookings').select('*').eq('ref', ref).maybeSingle();
  if (error) throw error;
  if (!booking) return { error: `No booking ${ref}.` };
  seen.bookings.set(booking.ref, booking);
  let loss = null;
  if (CLOSED.has(booking.status) && booking.status !== 'completed') {
    try { loss = (await loadLossCauses(sb, [booking])).get(booking.id) || null; } catch { loss = null; }
  }
  const { data: events } = await sb.from('activity_logs')
    .select('event_type, actor_type, actor_name, description, created_at')
    .eq('booking_id', booking.id).order('created_at', { ascending: true }).limit(200);
  const timeline = (events || []).filter((e) => !NOISE_EVENTS.test(e.event_type)).slice(-25)
    .map((e) => `${chicagoStamp(e.created_at)} ${e.event_type}${e.actor_name ? ` (${e.actor_name})` : ''}: ${clip(e.description, 160)}`);
  const { data: messages } = await sb.from('messages')
    .select('sender, recipient_type, body, created_at')
    .eq('booking_id', booking.id).order('created_at', { ascending: true }).limit(80);
  const { data: cases } = await sb.from('operations_cases').select('case_ref, status, subject, created_at').eq('booking_id', booking.id).limit(10);
  const easerFirst = booking.assembler_name ? String(booking.assembler_name).trim().split(/\s+/)[0] : null;
  return {
    ...bookingSummary(booking, loss, seen.now),
    customer: { name: booking.customer_name || null, email: booking.customer_email || null, phone: booking.customer_phone || null },
    zip: booking.service_zip || null,
    easer: booking.assembler_id ? { name: booking.assembler_name || null, first_name: easerFirst, accepted: Boolean(booking.assembler_accepted_at) } : null,
    payment: {
      status: booking.payment_status || null,
      total: money(booking.total_price),
      charged: money(booking.amount_charged),
      refunded: money(booking.refund_amount ?? booking.amount_refunded),
    },
    // Where the money stands now, in plain words. A timeline line such as
    // "Easer due" is what was owed at that moment, not now.
    customer_payment: customerPaymentState(booking).words,
    easer_pay: booking.assembler_id || booking.assembler_name ? easerPayState(booking).words : 'No Easer is assigned.',
    customer_notes: booking.details ? clip(booking.details, 500) : null,
    timeline,
    messages: (messages || []).slice(-15).map((m) => `${chicagoStamp(m.created_at)} ${m.sender} to ${m.recipient_type || 'team'}: ${clip(m.body, 300)}`),
    cases: (cases || []).map((c) => ({ ref: c.case_ref, status: operationCaseOwnerStatusLabel(c.status), subject: clip(c.subject, 80), created: day(c.created_at, seen.now) })),
  };
}

async function getEaser(sb, rawKey) {
  const key = safeTerm(rawKey);
  if (!key) return { error: 'Give an Easer name or id.' };
  const isId = /^[0-9a-f-]{36}$/i.test(key);
  let query = sb.from('profiles').select('id, full_name, status, application_status, city, zip, is_available, created_at').eq('role', 'assembler').limit(3);
  query = isId ? query.eq('id', key) : query.ilike('full_name', `%${key}%`);
  const { data: easers, error } = await query;
  if (error) throw error;
  if (!easers?.length) return { error: `No Easer matches ${key}.` };
  const results = [];
  for (const easer of easers) {
    const today = new Date().toISOString().slice(0, 10);
    const { data: jobs } = await sb.from('bookings').select('ref, status, service, date, time, service_city')
      .eq('assembler_id', easer.id).gte('date', today).not('status', 'in', '(cancelled,declined,refunded,completed)').order('date').limit(10);
    let strikes = null;
    let lost = null;
    try { strikes = await loadEaserStrikeSummary(sb, easer.id); } catch { strikes = null; }
    try { lost = await loadEaserLostJobs(sb, easer.id, { sinceIso: reliabilityWindowStartIso() }); } catch { lost = null; }
    results.push({
      id: easer.id,
      name: easer.full_name,
      status: easer.status,
      application: easer.application_status,
      available_now: easer.is_available === true,
      area: [easer.city, easer.zip].filter(Boolean).join(' '),
      upcoming_jobs: (jobs || []).map((j) => `${j.ref} ${j.status} ${j.date || ''} ${j.time || ''} ${clip(j.service, 50)} ${j.service_city || ''}`.trim()),
      reliability: strikes ? `${strikes.strikes} strike(s) in ${strikes.windowDays} days` : 'could not be read',
      lost_jobs_90_days: lost == null ? 'could not be read' : lost.map((j) => `${j.ref}: ${j.text}`),
    });
  }
  return { easers: results };
}

async function getCase(sb, rawRef, seen) {
  const ref = safeTerm(rawRef).toUpperCase().replace(/\s/g, '');
  const { data: c, error } = await sb.from('operations_cases').select('*').eq('case_ref', ref).maybeSingle();
  if (error) throw error;
  if (!c) return { error: `No case ${ref}.` };
  seen.cases.set(c.case_ref, c);
  const { data: events } = await sb.from('operations_case_events')
    .select('event_type, actor_type, actor_name, note, public_message, created_at')
    .eq('case_id', c.id).order('created_at', { ascending: true }).limit(60);
  let bookingRef = null;
  if (c.booking_id) {
    const { data: booking } = await sb.from('bookings').select('*').eq('id', c.booking_id).maybeSingle();
    if (booking) { bookingRef = booking.ref; seen.bookings.set(booking.ref, booking); }
  }
  const household = c.booking_id ? null : await householdBookingsForCase(sb, c, { seen });
  return {
    ref: c.case_ref,
    type: operationCaseTypeLabel(c.case_type),
    status: operationCaseOwnerStatusLabel(c.status),
    severity: c.severity,
    subject: clip(c.subject, 120),
    description: clip(c.description, 1500),
    person: { name: c.customer_name || c.created_by_name || null, email: c.customer_email || null, phone: c.customer_phone || null },
    booking: bookingRef,
    created: chicagoStampAgo(c.created_at, seen.now),
    history: (events || []).filter((e) => e.event_type !== 'notification_attempted').slice(-15)
      .map((e) => `${chicagoStamp(e.created_at)} ${e.event_type} by ${e.actor_name || e.actor_type}: ${clip(e.public_message || e.note, 300)}`),
    ...householdFields(household),
  };
}

async function getTexts(sb, rawPhone, seen = newSeen()) {
  const phone = last10(rawPhone);
  if (phone.length !== 10) return { error: 'Give a 10-digit US phone number.' };
  const { data: conversations, error } = await sb.from('sms_conversations').select('id, phone, booking_id, easer_id').like('phone', `%${phone}`).limit(1);
  if (error) throw error;
  const conversation = conversations?.[0];
  if (!conversation) return { texts: [], note: 'No text conversation with this number.' };
  const { data: texts } = await sb.from('sms_messages').select('direction, body, occurred_at')
    .eq('conversation_id', conversation.id).order('occurred_at', { ascending: true }).limit(200);
  return {
    with_easer: Boolean(conversation.easer_id),
    texts: (texts || []).slice(-15).map((t) => `${chicagoStamp(t.occurred_at)} ${t.direction === 'outbound' ? 'us' : 'them'}: ${clip(t.body, 300)}`),
  };
}

/**
 * Does this booking belong to the person a case is about? The case's own
 * booking, or the exact same email or phone (api/_lead-queue.js exact keys: a
 * placeholder phone is nobody's). It authorizes a close, so a near-miss email
 * (sameEmail) never counts here; verifyCaseClose names it for the owner.
 */
export function bookingMatchesCasePerson(booking, operationCase) {
  if (!booking || !operationCase) return false;
  if (operationCase.booking_id && operationCase.booking_id === booking.id) return true;
  const email = exactEmailKey(operationCase.customer_email);
  if (email && email === exactEmailKey(booking.customer_email)) return true;
  const phone = exactPhoneKey(operationCase.customer_phone);
  return Boolean(phone) && phone === exactPhoneKey(booking.customer_phone);
}

/**
 * The same address, or the same name before the @ with a one- or two-letter
 * slip in the domain (live, 2026-11-30: a case typed leeb721@yhotmail.com for
 * the booking's leeb721@hotmail.com). The part before the @ must match exactly.
 * A near miss is shown to the owner; it never closes a case on its own.
 */
export function sameEmail(a, b) {
  const [localA, domainA] = String(a || '').trim().toLowerCase().split('@');
  const [localB, domainB] = String(b || '').trim().toLowerCase().split('@');
  if (!localA || !domainA || !localB || !domainB) return false;
  if (localA !== localB) return false;
  if (domainA === domainB) return true;
  return localA.length >= 5 && editDistance(domainA, domainB) <= 2;
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = temp;
    }
  }
  return row[b.length];
}

export { last10 };

// ── Quote research (api/_quote-agent.js) ─────────────────────────────────────
// The quote agent's own tools. They never return an email address, a phone
// number or a street: the sender's contact details stay in code (design
// 2026-12-19, section 2 "Privacy"), which is why the agent does not get
// find_person, get_booking, get_case or get_texts.

/** A catalog line as the model writes it: exact names from match_catalog. */
export const QUOTE_LINE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    service: { type: 'string', description: 'The service name exactly as match_catalog returns it.' },
    item: { type: 'string', description: 'The item name exactly as match_catalog returns it.' },
    qty: { type: 'integer', description: 'How many, 1 to 99.' },
  },
  required: ['service', 'item', 'qty'],
  additionalProperties: false,
});

/** Labor for work the catalog does not list. Code sets the rate. */
export const QUOTE_LABOR_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    needed: { type: 'boolean', description: 'True only when the work is not covered by catalog lines.' },
    hours: { type: 'number', description: 'Hours each person works on site, 0.5 to 24 in half hours. 0 when not needed.' },
    crew: { type: 'integer', description: 'People the labor needs, 1 to 4. 0 when not needed.' },
  },
  required: ['needed', 'hours', 'crew'],
  additionalProperties: false,
});

export const QUOTE_RESEARCH_TOOLS = Object.freeze([
  {
    name: 'match_catalog',
    description: 'Search our catalog for items that match the job, for example "treadmill", "65 inch TV wall mount" or "dresser". Returns each item\'s exact service and item name, its fixed price, whether it is an add-on, and whether it has no fixed price (custom quote). A catalog item is always the price when the job matches it.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A few words describing the item or job.' },
        service: { type: 'string', description: 'Optional: search within one service, by its exact name.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'price_preview',
    description: 'Price a proposal with the engine checkout uses: catalog items, any multi-service discount, the service-call fee, a first-booking promo the sender qualifies for, labor at our rate, Texas sales tax, the Easer\'s pay per person-hour against our floor, and our profit floor. These are the only prices. You cannot change them: to change the price, change the lines, the labor, the crew or the time on site.',
    input_schema: {
      type: 'object',
      properties: {
        catalog_lines: { type: 'array', items: QUOTE_LINE_SCHEMA },
        labor: QUOTE_LABOR_SCHEMA,
        crew_size: { type: 'integer', description: 'People on site, 1 to 4.' },
        onsite_minutes_high: { type: 'integer', description: 'The longest the job should take on site, in minutes.' },
      },
      required: ['catalog_lines', 'labor', 'crew_size', 'onsite_minutes_high'],
      additionalProperties: false,
    },
  },
  {
    name: 'lead_history',
    description: 'This sender\'s earlier requests, bookings and quotes with us, and what our team decided about them (a real customer, spam, a sent or dismissed quote). No contact details.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
]);

export const QUOTE_RESEARCH_TOOL_NAMES = Object.freeze(QUOTE_RESEARCH_TOOLS.map((tool) => tool.name));

/** The pricer's input from a price_preview call or a decision. */
export function quotePriceInput(input = {}) {
  const labor = input.labor && input.labor.needed === true ? { hours: Number(input.labor.hours), crew: Number(input.labor.crew) } : null;
  return {
    catalogLines: Array.isArray(input.catalog_lines) ? input.catalog_lines.map((l) => ({ service: l?.service, item: l?.item, qty: Number(l?.qty) })) : [],
    labor,
    crewSize: Number.isFinite(Number(input.crew_size)) && Number(input.crew_size) > 0 ? Number(input.crew_size) : null,
    onsiteMinutesHigh: Number.isFinite(Number(input.onsite_minutes_high)) && Number(input.onsite_minutes_high) > 0 ? Number(input.onsite_minutes_high) : null,
  };
}

/** What the model reads from the pricer: the server's numbers, as text it cannot edit into the decision. */
export function pricePreviewView(priced) {
  if (!priced?.ok) return { errors: priced?.errors || ['This could not be priced.'] };
  return {
    total: formatCents(priced.totalCents),
    subtotal: formatCents(priced.subtotalCents),
    tax: formatCents(priced.taxCents),
    catalog_lines: priced.lines.map((l) => `${l.qty} x ${l.item} (${l.service}) ${formatCents(l.lineTotalCents)}`),
    multi_service_discount: priced.catalog?.multiServiceDiscountCents ? `-${formatCents(priced.catalog.multiServiceDiscountCents)}` : null,
    service_call_fee: priced.catalog ? formatCents(priced.catalog.serviceCallFeeCents) : null,
    promo: priced.promoCode ? `${priced.promoCode} -${formatCents(priced.promoDiscountCents)} (catalog items only)` : null,
    labor: priced.labor ? `${priced.labor.crew} x ${priced.labor.hours} h at ${formatCents(priced.labor.rateCents)} per person-hour: ${formatCents(priced.labor.subtotalCents)} before tax` : null,
    easer_pay_per_person_hour: priced.perPersonHourCents == null ? 'unknown (give crew_size and onsite_minutes_high)' : `${formatCents(priced.perPersonHourCents)} (floor ${formatCents(priced.crewFloorCents)}: ${priced.meetsCrewFloor ? 'met' : 'NOT met, under-priced for the crew'})`,
    profit_floor: priced.meetsProfitFloor ? 'met' : 'NOT met',
    zip: priced.zipAssumed ? 'No Texas ZIP is known; priced for Texas. Ask for the ZIP if the job may be outside Texas.' : priced.zip,
    note: 'Server prices. The customer message uses {total}; code fills it from these numbers.',
  };
}

async function matchCatalog(input = {}) {
  const query = String(input.query || '').trim();
  if (!query) return { error: 'Give a few words describing the item.' };
  const result = callTool('search_services', { query: query.slice(0, 120), ...(input.service ? { service: String(input.service) } : {}) }, { source: 'ai_assistant' });
  if (result.isError) return { error: clip(result.content?.[0]?.text || 'The search could not run.', 300) };
  const found = result.structuredContent || {};
  return {
    match: found.match,
    results: (found.results || []).map((r) => ({
      service: r.service, group: r.group, item: r.item, price: r.price, add_on: r.addOn === true, no_fixed_price: r.customQuote === true,
      ...(r.pros ? { pros: r.pros } : {}),
      ...(r.hours ? { hours: r.hours } : {}),
    })),
    more_results: found.moreResults || 0,
  };
}

/**
 * The sender's earlier requests and bookings, and the owner's verdicts. The
 * lookup uses the email and phone in code; none of it is returned.
 */
async function leadHistory(sb, lead = {}, now = Date.now()) {
  const email = String(lead.contact?.email || '').trim().toLowerCase();
  const phone = last10(lead.contact?.phone);
  if (!email && phone.length !== 10) return { note: 'No email or phone is on this request, so earlier requests cannot be matched.' };
  const unknown = [];
  const read = async (label, build) => {
    try {
      const { data, error } = await build();
      if (error) throw error;
      return data || [];
    } catch {
      if (!unknown.includes(label)) unknown.push(label);
      return [];
    }
  };
  // One read per contact detail, merged: the same email OR the same phone.
  const byContact = async (label, table, fields) => {
    const rows = new Map();
    // The database match is wide (an underscore in ilike matches any letter);
    // only an identical email or the same last 10 digits is kept.
    if (email) {
      for (const r of await read(label, () => sb.from(table).select(`${fields}, customer_email`).ilike('customer_email', safeTerm(email)).order('created_at', { ascending: false }).limit(10))) {
        if (String(r.customer_email || '').trim().toLowerCase() === email) rows.set(r.id, r);
      }
    }
    if (phone.length === 10) {
      // Phones are stored as +1 and ten digits, and on a few older bookings as
      // 512-555-0100 (read-only production check, 2026-12-21): both are read.
      for (const pattern of [`%${phone}`, `%${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}`]) {
        for (const r of await read(label, () => sb.from(table).select(`${fields}, customer_phone`).like('customer_phone', pattern).order('created_at', { ascending: false }).limit(10))) {
          if (last10(r.customer_phone) === phone) rows.set(r.id, r);
        }
      }
    }
    return [...rows.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  };
  const [bookings, cases, requests] = await Promise.all([
    byContact('bookings', 'bookings', 'id, ref, status, service, service_city, created_at, is_test_booking'),
    byContact('cases', 'operations_cases', 'id, case_ref, status, subject, source, created_at'),
    byContact('price requests', 'market_requests', 'id, request_ref, status, requested_service, created_at'),
  ]);
  const earlierBookings = bookings.filter((b) => b.id !== lead.bookingId && b.is_test_booking !== true).slice(0, 10);
  const earlierCases = cases.filter((c) => c.id !== lead.caseId).slice(0, 10);
  const earlierRequests = requests.filter((r) => r.id !== lead.marketRequestId).slice(0, 5);
  const verdicts = new Map();
  const proposals = new Map();
  for (const [column, list] of [['case_id', earlierCases.map((c) => c.id)], ['booking_id', earlierBookings.map((b) => b.id)]]) {
    if (!list.length) continue;
    for (const row of await read('owner verdicts', () => sb.from('intake_risk_assessments').select('case_id, booking_id, owner_verdict').in(column, list).limit(50))) {
      if (row.owner_verdict) verdicts.set(row[column], row.owner_verdict);
    }
    for (const row of await read('earlier quotes', () => sb.from('ai_quote_proposals').select('case_id, booking_id, status, outcome, total_cents, dismiss_reason, updated_at').in(column, list).in('status', ['sent', 'edited_sent', 'auto_sent', 'dismissed']).order('updated_at', { ascending: false }).limit(50))) {
      if (!proposals.has(row[column])) proposals.set(row[column], row);
    }
  }
  const quoteLine = (row) => (row ? `${row.status === 'dismissed' ? 'dismissed' : 'sent'}${row.total_cents ? ` at ${formatCents(row.total_cents)}` : ''}${row.dismiss_reason ? ` (${clip(withoutContactDetails(row.dismiss_reason), 120)})` : ''}` : undefined);
  const verdictLine = (v) => (v ? { legit: 'marked a real customer', spam: 'marked spam', scam: 'marked a scam' }[v] : undefined);
  return {
    earlier_bookings: earlierBookings.map((b) => ({ ref: b.ref, status: b.status, service: clip(b.service, 80), city: b.service_city || null, created: day(b.created_at, now), our_verdict: verdictLine(verdicts.get(b.id)), our_quote: quoteLine(proposals.get(b.id)) })),
    earlier_requests: [
      ...earlierCases.map((c) => ({ ref: c.case_ref, kind: c.source === 'contact_form' ? 'contact form' : 'phone or other', status: operationCaseOwnerStatusLabel(c.status), subject: clip(withoutContactDetails(c.subject), 100), created: day(c.created_at, now), our_verdict: verdictLine(verdicts.get(c.id)), our_quote: quoteLine(proposals.get(c.id)) })),
      ...earlierRequests.map((r) => ({ ref: r.request_ref, kind: 'started a quote online', status: r.status, subject: clip(withoutContactDetails(r.requested_service), 100), created: day(r.created_at, now) })),
    ],
    ...(unknown.length ? { could_not_read: `${unknown.join(', ')}. Treat those as unknown, not as none.` } : {}),
  };
}

/**
 * Run one quote research tool. ctx: { lead, price(input) -> priced result
 * (api/booking/_quote-draft.js through the agent), now, priceCalls }.
 * Never throws.
 */
export async function runQuoteResearchTool(sb, name, input = {}, ctx = {}) {
  try {
    switch (name) {
      case 'match_catalog': return out(await matchCatalog(input));
      case 'price_preview': {
        const priced = await ctx.price(quotePriceInput(input));
        if (Array.isArray(ctx.priceCalls)) ctx.priceCalls.push(priced);
        return out(pricePreviewView(priced));
      }
      case 'lead_history': return out(await leadHistory(sb, ctx.lead, ctx.now ?? Date.now()));
      default: return out({ error: `Unknown tool ${name}.` });
    }
  } catch (error) {
    return out({ error: `This could not be read: ${clip(error?.message || error, 200)}. Treat it as unknown, not as none.` });
  }
}

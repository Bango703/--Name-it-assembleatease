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

const MAX_RESULT_CHARS = 6000;
const NOISE_EVENTS = /email|notification|sms|push|reminder|viewed|tracking|ops_alert|terms|nudge|relay_sent|escalated/i;
const CLOSED = new Set(['completed', 'cancelled', 'declined', 'refunded']);

const digits = (value) => String(value || '').replace(/\D/g, '');
const last10 = (value) => digits(value).slice(-10);
/** Search text with nothing PostgREST reads as syntax. */
const safeTerm = (value) => String(value || '').replace(/[^\p{L}\p{N}@._+\- ]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const money = (cents) => (Number.isFinite(Number(cents)) && Number(cents) > 0 ? `$${(Number(cents) / 100).toFixed(2)}` : null);
const day = (iso) => (iso ? String(iso).slice(0, 10) : null);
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
      case 'get_texts': return out(await getTexts(sb, input.phone));
      default: return out({ error: `Unknown tool ${name}.` });
    }
  } catch (error) {
    return out({ error: `This could not be read: ${clip(error?.message || error, 200)}. Treat it as unknown, not as none.` });
  }
}

export function newSeen({ focusCase = null } = {}) {
  // households: case id -> householdBookingsForCase result, read once per run.
  // focusCase: the case under review, so find_person also checks its household.
  return { bookings: new Map(), cases: new Map(), households: new Map(), focusCase };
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
          created: day(m.booking.createdAt),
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

function bookingSummary(booking, loss) {
  const status = customerStatusLabel(booking);
  return {
    ref: booking.ref,
    status: booking.status,
    customer_view: status.label,
    lost_because: loss ? `${loss.label}${loss.detail ? ` (${clip(loss.detail, 160)})` : ''}` : undefined,
    service: clip(booking.service, 80),
    appointment: booking.date ? `${formatAppointmentDate(booking.date)}${booking.time ? `, ${booking.time}` : ''}` : null,
    city: booking.service_city || null,
    created: day(booking.created_at),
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
    bookings: (bookings || []).map((b) => bookingSummary(b, losses.get(b.id))),
    price_requests: (requests || []).map((r) => ({ ref: r.request_ref, status: r.status, service: clip(r.requested_service, 60), city: r.city, created: day(r.created_at), became_booking: Boolean(r.converted_booking_id) })),
    support_cases: (cases || []).map((c) => ({ ref: c.case_ref, type: operationCaseTypeLabel(c.case_type), status: operationCaseOwnerStatusLabel(c.status), subject: clip(c.subject, 80), created: day(c.created_at) })),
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
    .map((e) => `${String(e.created_at).slice(0, 16).replace('T', ' ')} ${e.event_type}${e.actor_name ? ` (${e.actor_name})` : ''}: ${clip(e.description, 160)}`);
  const { data: messages } = await sb.from('messages')
    .select('sender, recipient_type, body, created_at')
    .eq('booking_id', booking.id).order('created_at', { ascending: true }).limit(80);
  const { data: cases } = await sb.from('operations_cases').select('case_ref, status, subject, created_at').eq('booking_id', booking.id).limit(10);
  const easerFirst = booking.assembler_name ? String(booking.assembler_name).trim().split(/\s+/)[0] : null;
  return {
    ...bookingSummary(booking, loss),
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
    messages: (messages || []).slice(-15).map((m) => `${String(m.created_at).slice(0, 16).replace('T', ' ')} ${m.sender} to ${m.recipient_type || 'team'}: ${clip(m.body, 300)}`),
    cases: (cases || []).map((c) => ({ ref: c.case_ref, status: operationCaseOwnerStatusLabel(c.status), subject: clip(c.subject, 80), created: day(c.created_at) })),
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
    created: c.created_at,
    history: (events || []).filter((e) => e.event_type !== 'notification_attempted').slice(-15)
      .map((e) => `${String(e.created_at).slice(0, 16).replace('T', ' ')} ${e.event_type} by ${e.actor_name || e.actor_type}: ${clip(e.public_message || e.note, 300)}`),
    ...householdFields(household),
  };
}

async function getTexts(sb, rawPhone) {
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
    texts: (texts || []).slice(-15).map((t) => `${String(t.occurred_at).slice(0, 16).replace('T', ' ')} ${t.direction === 'outbound' ? 'us' : 'them'}: ${clip(t.body, 300)}`),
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

import { messageNeedsOwner } from './_owner-inbox.js';
import { createOwnerSessionToken, ownerEmail } from './_email.js';
import { loadBookingItems } from './booking/_booking-items.js';
import { appendOperationCaseEvent, canTransitionOperationCase, transitionOperationCase } from './_operation-cases.js';
import {
  AI_CASE_CLOSE_PREFIX,
  AI_CASE_CLOSE_REASONS,
  AI_REVIEW_ACTOR,
  AUTO_REPLY_NOTE,
  AiAssistError,
  aiAssistClient,
  assessCase,
  callerWords,
  caseCloseCandidate,
} from './_ai-assist.js';
import { researchMessage, researchCase, verifyCaseClose, laterBookingsFor, softStopsOnly, AI_RESEARCH_CLOSE_REASONS } from './_ai-agent.js';
import { findSmsContact } from './_sms-conversations.js';
import { isAiOutage } from './_ai-outage.js';
import { caseSpamContext } from './_intake-risk.js';
import { staleLeadAgeProblem, adviseCase, adviceNote, loadPayoutResumes, loadRepliesAfterAsk, replyParties, lastAnswerToPerson } from './_ai-agent.js';
export { loadRepliesAfterAsk };
import { REREVIEW_BACKSTOP_MS, correctPayClaims, easerPayState, isContactShareCase } from './_case-playbook.js';
import { SOLICITATION_EVENT } from './booking/_solicitation-alert.js';
import { meteredClient } from './_ai-cost.js';
import { quoteAgentOwnedCaseIds, openPriceCaseForText } from './_quote-agent.js';

// AI assist, the database side: which messages, texts and cases need a
// suggestion, saving it, and recording what the owner did with it. The rules
// for what a suggestion says and when it may send live in api/_ai-assist.js.
//
// Flags (Vercel env):
//   AI_ASSIST_ENABLED      on unless set to "false"; needs ANTHROPIC_API_KEY.
//   AI_AUTO_REPLY_ENABLED  on unless set to "false" (owner, 2026-11-30: "ai
//                          must ... act just like a human"). A routine reply
//                          the AI researched (a booking thread or a text, to a
//                          customer or an Easer) sends without the owner,
//                          through the owner's own send path.
//   AI_CASE_AUTOCLOSE_ENABLED  on unless set to "false" (owner, 2026-11-26:
//                          "close it without me"). Closes only cases the
//                          records AND the AI both clear (api/_ai-assist.js).
//
// With the quote agent (api/_quote-agent.js, QUOTE_AGENT_ENABLED=true):
//   - a contact-form or phone request the agent is drafting gets no generic
//     suggestion and no close review here (quoteAgentOwnedCaseIds); once the
//     agent's draft is sent or dismissed, the case is AI assist's again;
//   - a text from a number we have no record of, asking what a job costs,
//     opens a case (openPriceCaseForText), so it joins the lead queue and the
//     agent drafts a priced proposal for the owner. Nothing is sent.
// Every model call made here is recorded in ai_runs (api/_ai-cost.js
// meteredClient): one run per suggestion or case review; before migration 145
// recording turns itself off and the call goes ahead.

const ACTIVE = ['pending', 'drafted'];
const LOOKBACK_HOURS = 48;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 10 * 60 * 1000;

export function aiAssistEnabled(env = process.env) {
  return String(env.AI_ASSIST_ENABLED || '').toLowerCase() !== 'false' && Boolean(env.ANTHROPIC_API_KEY);
}

export function autoReplyEnabled(env = process.env) {
  return aiAssistEnabled(env) && String(env.AI_AUTO_REPLY_ENABLED || '').toLowerCase() !== 'false';
}

export function caseAutoCloseEnabled(env = process.env) {
  return aiAssistEnabled(env) && String(env.AI_CASE_AUTOCLOSE_ENABLED || '').toLowerCase() !== 'false';
}

export function isMissingAiAssistTable(error) {
  const text = `${error?.code || ''} ${error?.message || ''}`;
  return error?.code === '42P01' || error?.code === 'PGRST205' || /ai_assist_drafts/.test(text) && /does not exist|schema cache|could not find/i.test(text);
}

const sameText = (a, b) => String(a || '').replace(/\s+/g, ' ').trim() === String(b || '').replace(/\s+/g, ' ').trim();

// ── Pure decisions (tested directly) ─────────────────────────────────────────

/**
 * The latest message from each party (customer, Easer) in each booking thread
 * that is still waiting for the owner. A message the owner has answered, or one
 * followed by a newer message from the same party, needs nothing here.
 */
export function messagesNeedingReply(messages = []) {
  const latest = new Map();
  const sorted = [...messages].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  for (const m of sorted) {
    if (!m?.booking_id) continue;
    const party = m.sender === 'owner' ? m.recipient_type : m.sender;
    if (!['customer', 'assembler'].includes(party)) continue;
    // Only the owner thread with that party counts; a direct customer-Easer
    // exchange is not waiting for the owner.
    const ownerThread = m.sender === 'owner' || messageNeedsOwner(m);
    if (!ownerThread) continue;
    latest.set(`${m.booking_id}:${party}`, { message: m, party });
  }
  return [...latest.values()]
    .filter(({ message }) => messageNeedsOwner(message))
    .map(({ message, party }) => ({ message, audience: party }));
}

/**
 * What became of an open suggestion, given what was written after the message
 * it answers: the owner's reply (same text or edited), a newer message from the
 * same person (the suggestion is out of date), or nothing yet (null).
 */
export function draftOutcome(draft, laterMessages = []) {
  const ownerReply = laterMessages.find((m) => m.sender === 'owner'
    && (draft.kind === 'sms' || m.recipient_type === draft.audience));
  if (ownerReply) {
    const auto = String(ownerReply.body || '').includes(AUTO_REPLY_NOTE);
    return {
      status: auto ? 'auto_sent' : (sameText(ownerReply.body, draft.draft_body) ? 'sent' : 'edited_sent'),
      sentMessageId: ownerReply.id || null,
    };
  }
  const newer = laterMessages.find((m) => m.sender !== 'owner'
    && (draft.kind === 'sms' || m.sender === draft.audience));
  if (newer) return { status: 'superseded', sentMessageId: null };
  return null;
}

/** The newest inbound text per conversation that has no reply after it. */
export function textsNeedingReply(texts = []) {
  const byConversation = new Map();
  for (const t of [...texts].sort((a, b) => new Date(a.occurred_at) - new Date(b.occurred_at))) {
    if (t?.conversation_id) byConversation.set(t.conversation_id, t);
  }
  return [...byConversation.values()].filter((t) => t.direction === 'inbound');
}

// ── Sending as the owner ─────────────────────────────────────────────────────

/**
 * Send through POST /api/booking/message exactly as the dashboard does, with a
 * short-lived owner session, so an automatic reply gets the same checks,
 * notifications and history as one the owner typed.
 */
export async function sendAsOwner({ bookingId, target, body }) {
  const session = createOwnerSessionToken();
  if (!session) throw new AiAssistError('Owner sessions are not configured, so nothing can send automatically.', 'OWNER_SESSION_MISSING');
  const { default: messageHandler } = await import('./booking/message.js');
  let status = 200;
  let payload = null;
  const res = {
    status(code) { status = code; return this; },
    json(data) { payload = data; return this; },
    setHeader() { return this; },
  };
  await messageHandler({
    method: 'POST',
    headers: { authorization: `Bearer ${session.token}`, 'x-forwarded-for': 'ai-assist' },
    body: { bookingId, sender: 'owner', target, body },
    query: {},
    socket: {},
  }, res);
  if (status !== 200 || !payload?.success) {
    throw new AiAssistError(payload?.error || `The reply was not sent (${status}).`, 'AUTO_SEND_FAILED');
  }
  return payload;
}

/** Reply to a text conversation through POST /api/owner/sms-messages, as the owner's Messages screen does. */
export async function sendTextAsOwner({ conversationId, body }) {
  const session = createOwnerSessionToken();
  if (!session) throw new AiAssistError('Owner sessions are not configured, so nothing can send automatically.', 'OWNER_SESSION_MISSING');
  const { default: smsHandler } = await import('./owner/sms-messages.js');
  let status = 200;
  let payload = null;
  const res = {
    status(code) { status = code; return this; },
    json(data) { payload = data; return this; },
    setHeader() { return this; },
  };
  await smsHandler({
    method: 'POST',
    headers: { authorization: `Bearer ${session.token}`, 'x-forwarded-for': 'ai-assist' },
    body: { conversationId, body },
    query: { conversationId },
    socket: {},
  }, res);
  if (status !== 200 || payload?.error) {
    throw new AiAssistError(payload?.error || `The text was not sent (${status}).`, 'AUTO_SEND_FAILED');
  }
  return payload;
}

// ── Database ─────────────────────────────────────────────────────────────────

async function loadBookingContext(sb, bookingId) {
  if (!bookingId) return null;
  const { data: booking } = await sb.from('bookings').select('*').eq('id', bookingId).maybeSingle();
  if (!booking) return null;
  // Items through the one reader the owner and Easer screens use.
  let items = [];
  try {
    const groups = (await loadBookingItems(bookingId, { sb })).get(bookingId) || [];
    items = groups.flatMap((group) => group.items.map((item) => ({ name: item.addOnName ? `${item.name} (${item.addOnName})` : item.name, quantity: item.quantity })));
  } catch (error) {
    console.error('[ai-assist] booking items could not be read:', error?.message || error);
  }
  return { ...booking, items };
}

/** Claim a row so two runs never write two suggestions for one source. */
async function claim(sb, row) {
  const { data, error } = await sb.from('ai_assist_drafts').insert({ ...row, status: 'pending' }).select('*').single();
  if (!error) return { draft: data, claimed: true };
  if (error.code === '23505') return { draft: null, claimed: false };
  throw error;
}

async function retryFailed(sb, draft) {
  if (draft.status !== 'failed' || draft.attempts >= MAX_ATTEMPTS) return null;
  if (Date.now() - new Date(draft.updated_at).getTime() < RETRY_AFTER_MS) return null;
  const { data } = await sb.from('ai_assist_drafts')
    .update({ status: 'pending', attempts: draft.attempts + 1, updated_at: new Date().toISOString() })
    .eq('id', draft.id).eq('status', 'failed').eq('attempts', draft.attempts)
    .select('*').maybeSingle();
  return data || null;
}

async function saveFailure(sb, draft, error) {
  // An outage (no credit, key rejected) is not this draft's fault: it keeps
  // its tries, so it is written once the AI works again.
  const keepTry = isAiOutage(error) && Number.isFinite(Number(draft?.attempts));
  await sb.from('ai_assist_drafts').update({
    status: 'failed',
    error_text: String(error?.message || error || 'Unknown error').slice(0, 500),
    ...(keepTry ? { attempts: Math.max(1, Number(draft.attempts) - 1) } : {}),
    updated_at: new Date().toISOString(),
  }).eq('id', draft.id).eq('status', 'pending');
}

/** Write (or rewrite) the suggestion for one booking message. */
export async function draftForMessage(sb, { message, audience }, { client: baseClient = aiAssistClient(), force = false, timeLeft = () => true } = {}) {
  let { draft, claimed } = await claim(sb, {
    kind: 'message',
    booking_id: message.booking_id,
    source_message_id: message.id,
    source_created_at: message.created_at,
    audience,
  });
  if (!claimed) {
    const { data: existing } = await sb.from('ai_assist_drafts').select('*').eq('source_message_id', message.id).maybeSingle();
    if (!existing) return null;
    if (force && ['drafted', 'failed', 'dismissed'].includes(existing.status)) {
      const { data } = await sb.from('ai_assist_drafts')
        .update({ status: 'pending', attempts: Math.min((existing.attempts || 1) + 1, 10), error_text: null, updated_at: new Date().toISOString() })
        .eq('id', existing.id).eq('status', existing.status).select('*').maybeSingle();
      draft = data;
    } else {
      draft = await retryFailed(sb, existing);
    }
    if (!draft) return existing;
  }
  try {
    const booking = await loadBookingContext(sb, message.booking_id);
    const { data: thread } = await sb.from('messages')
      .select('id, sender, recipient_type, body, created_at')
      .eq('booking_id', message.booking_id)
      .order('created_at', { ascending: true })
      .limit(60);
    // Research the account first: the person, their bookings, the Easer (api/_ai-agent.js).
    const client = meteredClient(baseClient, sb, { agent: 'ai_assist', step: 'message_reply', bookingId: message.booking_id || null });
    const result = await researchMessage({ client, sb, kind: 'message', audience, booking, thread: thread || [], inbound: message, timeLeft });
    const { data: saved } = await sb.from('ai_assist_drafts').update({
      status: 'drafted',
      category: result.category,
      routine: result.routine,
      urgent: result.urgent,
      summary: result.summary,
      draft_body: result.reply,
      review_note: result.reviewNote,
      model: result.model,
      error_text: null,
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('status', 'pending').select('*').maybeSingle();
    // Older open suggestions for the same person on this booking are out of date.
    await sb.from('ai_assist_drafts').update({ status: 'superseded', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('booking_id', message.booking_id).eq('kind', 'message').eq('audience', audience)
      .in('status', ACTIVE).neq('id', draft.id).lt('source_created_at', message.created_at);
    return saved || draft;
  } catch (error) {
    await saveFailure(sb, draft, error);
    return { ...draft, status: 'failed', error_text: error?.message || String(error), error_code: error?.code || null };
  }
}

/** Write (or rewrite) the suggestion for one inbound text. It may send only when the number is on record. */
export async function draftForText(sb, text, { client: baseClient = aiAssistClient(), force = false, timeLeft = () => true, env = process.env, openPriceCase = openPriceCaseForText } = {}) {
  const { data: conversation } = await sb.from('sms_conversations').select('id, phone, booking_id, easer_id').eq('id', text.conversation_id).maybeSingle();
  const audience = conversation?.easer_id ? 'easer' : 'customer';
  let { draft, claimed } = await claim(sb, {
    kind: 'sms',
    booking_id: text.booking_id || conversation?.booking_id || null,
    source_sms_id: text.id,
    sms_conversation_id: text.conversation_id,
    source_created_at: text.occurred_at,
    audience,
  });
  if (!claimed) {
    const { data: existing } = await sb.from('ai_assist_drafts').select('*').eq('source_sms_id', text.id).maybeSingle();
    if (!existing) return null;
    if (force && ['drafted', 'failed', 'dismissed'].includes(existing.status)) {
      const { data } = await sb.from('ai_assist_drafts')
        .update({ status: 'pending', attempts: Math.min((existing.attempts || 1) + 1, 10), error_text: null, updated_at: new Date().toISOString() })
        .eq('id', existing.id).eq('status', existing.status).select('*').maybeSingle();
      draft = data;
    } else {
      draft = await retryFailed(sb, existing);
    }
    if (!draft) return existing;
  }
  try {
    // Who is this number? A customer on a booking or an Easer on record (the
    // same lookup the owner's text reply uses).
    let contact = { booking: null, easer: null };
    let contactKnown = null;
    try {
      contact = conversation?.phone ? await findSmsContact(sb, conversation.phone) : contact;
      contactKnown = Boolean(contact.booking || contact.easer);
    } catch { /* unknown number */ }
    // A price request from a number we have no record of becomes a lead for
    // the quote agent. Only when the lookup answered: a failed lookup opens nothing.
    let priceCase = null;
    if (audience === 'customer' && contactKnown === false) {
      try { priceCase = await openPriceCase(sb, { conversation, text, knownContact: false }, { env }); } catch { priceCase = null; }
    }
    const booking = await loadBookingContext(sb, draft.booking_id || contact.booking?.id || null);
    const { data: texts } = await sb.from('sms_messages')
      .select('direction, sender, body, occurred_at')
      .eq('conversation_id', text.conversation_id)
      .order('occurred_at', { ascending: true })
      .limit(40);
    const thread = (texts || []).map((t) => ({
      sender: t.direction === 'outbound' ? 'owner' : (audience === 'easer' ? 'easer' : 'customer'),
      recipient_type: t.direction === 'outbound' ? audience : 'owner',
      body: t.body,
    }));
    const client = meteredClient(baseClient, sb, { agent: 'ai_assist', step: 'text_reply', bookingId: draft.booking_id || contact.booking?.id || null });
    const result = await researchMessage({
      client, sb, kind: 'sms', audience: audience === 'easer' ? 'assembler' : 'customer', booking, thread, inbound: text,
      phone: conversation?.phone || null, knownContact: Boolean(contact.booking || contact.easer), timeLeft,
    });
    const priceCaseNote = priceCase?.caseRef
      ? `${priceCase.opened ? 'Opened' : 'Added to'} price request ${priceCase.caseRef} on the Leads board; the quote agent prepares the price.`
      : null;
    const { data: saved } = await sb.from('ai_assist_drafts').update({
      status: 'drafted',
      category: result.category,
      routine: result.routine,
      urgent: result.urgent,
      summary: result.summary,
      draft_body: result.reply,
      review_note: [result.reviewNote, priceCaseNote].filter(Boolean).join(' ') || null,
      model: result.model,
      error_text: null,
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('status', 'pending').select('*').maybeSingle();
    await sb.from('ai_assist_drafts').update({ status: 'superseded', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('sms_conversation_id', text.conversation_id).eq('kind', 'sms')
      .in('status', ACTIVE).neq('id', draft.id).lt('source_created_at', text.occurred_at);
    return saved || draft;
  } catch (error) {
    await saveFailure(sb, draft, error);
    return { ...draft, status: 'failed', error_text: error?.message || String(error), error_code: error?.code || null };
  }
}

/** Write the summary and suggested update for one case. Cases never send on their own. */
export async function draftForCase(sb, operationCase, { client: baseClient = aiAssistClient(), force = false } = {}) {
  if (force) {
    await sb.from('ai_assist_drafts').update({ status: 'superseded', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('case_id', operationCase.id).in('status', ACTIVE);
  }
  const { draft, claimed } = await claim(sb, {
    kind: 'case',
    case_id: operationCase.id,
    booking_id: operationCase.booking_id || null,
    source_created_at: operationCase.created_at,
  });
  if (!claimed) {
    const { data: existing } = await sb.from('ai_assist_drafts').select('*').eq('case_id', operationCase.id).in('status', ACTIVE).maybeSingle();
    return existing || null;
  }
  try {
    const booking = await loadBookingContext(sb, operationCase.booking_id);
    const { data: events } = await sb.from('operations_case_events')
      .select('event_type, actor_type, note, public_message, created_at')
      .eq('case_id', operationCase.id)
      .order('created_at', { ascending: true })
      .limit(30);
    const client = meteredClient(baseClient, sb, { agent: 'ai_assist', step: 'case_summary', caseId: operationCase.id, bookingId: operationCase.booking_id || null });
    const result = await assessCase({ client, operationCase, booking, events: events || [] });
    const { data: saved } = await sb.from('ai_assist_drafts').update({
      status: 'drafted',
      category: result.priority,
      urgent: result.urgent,
      audience: result.recipient,
      summary: result.summary,
      next_step: result.nextStep,
      draft_body: result.update || null,
      review_note: result.reviewNote,
      model: result.model,
      error_text: null,
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('status', 'pending').select('*').maybeSingle();
    return saved || draft;
  } catch (error) {
    await saveFailure(sb, draft, error);
    return { ...draft, status: 'failed', error_text: error?.message || String(error), error_code: error?.code || null };
  }
}

/** Record what became of open message and text suggestions. */
export async function reconcileDrafts(sb, { bookingId = null, smsConversationId = null } = {}) {
  // The columns this loop and draftOutcome read; summary and review_note are not.
  let query = sb.from('ai_assist_drafts').select('id, kind, booking_id, sms_conversation_id, source_created_at, audience, draft_body').eq('status', 'drafted').in('kind', ['message', 'sms']).limit(200);
  if (bookingId) query = query.eq('booking_id', bookingId).eq('kind', 'message');
  if (smsConversationId) query = query.eq('sms_conversation_id', smsConversationId);
  const { data: drafts, error } = await query;
  if (error) throw error;
  let changed = 0;
  for (const draft of drafts || []) {
    let later = [];
    if (draft.kind === 'message') {
      const { data } = await sb.from('messages')
        .select('id, sender, recipient_type, body, created_at')
        .eq('booking_id', draft.booking_id)
        .gt('created_at', draft.source_created_at)
        .order('created_at', { ascending: true })
        .limit(20);
      later = data || [];
    } else {
      const { data } = await sb.from('sms_messages')
        .select('id, direction, body, occurred_at')
        .eq('conversation_id', draft.sms_conversation_id)
        .gt('occurred_at', draft.source_created_at)
        .order('occurred_at', { ascending: true })
        .limit(20);
      later = (data || []).map((t) => ({ id: null, sender: t.direction === 'outbound' ? 'owner' : 'customer', body: t.body }));
    }
    const outcome = draftOutcome(draft, later);
    if (!outcome) continue;
    const { error: updateError } = await sb.from('ai_assist_drafts').update({
      status: outcome.status,
      sent_message_id: outcome.sentMessageId,
      decided_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('status', 'drafted');
    if (!updateError) changed += 1;
  }
  // A case update the owner sent, or a case that closed, retires its suggestion.
  if (!bookingId && !smsConversationId) {
    const { data: caseDrafts } = await sb.from('ai_assist_drafts').select('id, case_id, draft_body, created_at').eq('kind', 'case').eq('status', 'drafted').limit(100);
    for (const draft of caseDrafts || []) {
      const { data: c } = await sb.from('operations_cases').select('status').eq('id', draft.case_id).maybeSingle();
      const { data: updates } = await sb.from('operations_case_events')
        .select('public_message, created_at').eq('case_id', draft.case_id).eq('event_type', 'public_update')
        .gt('created_at', draft.created_at).order('created_at', { ascending: true }).limit(1);
      const sent = updates?.[0];
      const status = sent ? (sameText(sent.public_message, draft.draft_body) ? 'sent' : 'edited_sent')
        : (['resolved', 'closed'].includes(c?.status) ? 'superseded' : null);
      if (!status) continue;
      await sb.from('ai_assist_drafts').update({ status, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', draft.id).eq('status', 'drafted');
      changed += 1;
    }
  }
  return changed;
}

/** Send a routine customer reply when automatic replies are on. */
export async function maybeAutoSend(sb, draft, { env = process.env, send = sendAsOwner, sendText = sendTextAsOwner } = {}) {
  if (!autoReplyEnabled(env)) return { sent: false, reason: 'Automatic replies are off.' };
  if (!['message', 'sms'].includes(draft?.kind) || draft.status !== 'drafted' || !draft.routine) {
    return { sent: false, reason: 'Not a routine reply.' };
  }
  if (draft.kind === 'message' && !['customer', 'assembler'].includes(draft.audience)) return { sent: false, reason: 'No one to send it to.' };
  // Still the latest thing they said, and still unanswered.
  const later = draft.kind === 'sms'
    ? (await sb.from('sms_messages').select('id').eq('conversation_id', draft.sms_conversation_id).gt('occurred_at', draft.source_created_at).limit(5)).data
    : (await sb.from('messages').select('id, sender, recipient_type, body, created_at').eq('booking_id', draft.booking_id).gt('created_at', draft.source_created_at).limit(5)).data;
  if ((later || []).length) return { sent: false, reason: 'The thread moved on.' };
  // Claim before sending, so two runs never send twice.
  const { data: claimedRow } = await sb.from('ai_assist_drafts')
    .update({ status: 'auto_sent', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', draft.id).eq('status', 'drafted').select('id').maybeSingle();
  if (!claimedRow) return { sent: false, reason: 'Already handled.' };
  const body = `${draft.draft_body}\n\n${AUTO_REPLY_NOTE}`;
  try {
    const result = draft.kind === 'sms'
      ? await sendText({ conversationId: draft.sms_conversation_id, body })
      : await send({ bookingId: draft.booking_id, target: draft.audience === 'assembler' ? 'assembler' : 'customer', body });
    await sb.from('ai_assist_drafts').update({ sent_message_id: result?.message?.id || null, updated_at: new Date().toISOString() }).eq('id', draft.id);
    return { sent: true };
  } catch (error) {
    // Nothing went out: put it back in front of the owner with the reason.
    await sb.from('ai_assist_drafts').update({
      status: 'drafted',
      routine: false,
      decided_at: null,
      review_note: `Automatic send failed: ${String(error?.message || error).slice(0, 300)}`,
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('status', 'auto_sent');
    return { sent: false, reason: error?.message || 'Send failed.' };
  }
}

/** One pass: record outcomes, write new suggestions, send routine replies when allowed. */
export async function runAiAssist(sb, { env = process.env, client = aiAssistClient(env), deadlineMs = 230_000, limits = { messages: 4, texts: 3, cases: 2, closeReviews: 3 } } = {}) {
  const started = Date.now();
  // Research takes up to a minute: start a new one only with that much left.
  const timeLeft = () => Date.now() - started < deadlineMs - 60_000;
  const summary = { enabled: aiAssistEnabled(env), autoReply: autoReplyEnabled(env), autoClose: caseAutoCloseEnabled(env), reconciled: 0, drafted: 0, failed: 0, autoSent: 0, casesReviewed: 0, casesClosed: 0, casesAdvised: 0, casesUnchanged: 0, errors: [] };
  if (!summary.enabled) return summary;

  // Close the easy cases first, so no suggestion is written for a case that is about to close.
  // An outage (no credit, key rejected) stops every AI call for the rest of the
  // run; the cron tells the owner (api/_ai-outage.js).
  const outage = (draftOrError) => {
    const code = draftOrError?.error_code || draftOrError?.code;
    if (!isAiOutage({ code })) return false;
    summary.aiOutage = { code, message: String(draftOrError.error_text || draftOrError.message || '').slice(0, 300) };
    return true;
  };
  if (summary.autoClose) {
    const closing = await reviewCasesForClosing(sb, { client, env, limit: limits.closeReviews ?? 3, timeLeft, deadline: () => Date.now() - started < deadlineMs });
    summary.casesReviewed = closing.reviewed;
    summary.casesClosed = closing.closed;
    summary.casesAdvised = closing.advised || 0;
    summary.casesUnchanged = closing.unchanged || 0;
    summary.failed += closing.failed;
    summary.errors.push(...closing.errors);
    if (closing.aiOutage) outage(closing.aiOutage);
  }

  summary.reconciled = await reconcileDrafts(sb);
  if (summary.aiOutage) return summary;
  const since = new Date(Date.now() - LOOKBACK_HOURS * 3600 * 1000).toISOString();

  // Booking messages.
  const { data: recent, error: messageError } = await sb.from('messages')
    .select('id, booking_id, sender, recipient_type, body, created_at')
    .gte('created_at', since).order('created_at', { ascending: true }).limit(800);
  if (messageError) throw messageError;
  const waiting = messagesNeedingReply(recent || []);
  const ids = waiting.map((w) => w.message.id);
  const { data: existing } = ids.length
    ? await sb.from('ai_assist_drafts').select('source_message_id, status, attempts, updated_at').in('source_message_id', ids)
    : { data: [] };
  const known = new Map((existing || []).map((row) => [row.source_message_id, row]));
  let messageBudget = limits.messages;
  for (const item of waiting) {
    if (!timeLeft() || messageBudget <= 0) break;
    const row = known.get(item.message.id);
    if (row && !(row.status === 'failed' && row.attempts < MAX_ATTEMPTS)) continue;
    messageBudget -= 1;
    const draft = await draftForMessage(sb, item, { client, timeLeft: () => Date.now() - started < deadlineMs });
    if (draft?.status === 'drafted') {
      summary.drafted += 1;
      const auto = await maybeAutoSend(sb, draft, { env });
      if (auto.sent) summary.autoSent += 1;
    } else if (draft?.status === 'failed') {
      summary.failed += 1;
      summary.errors.push(draft.error_text);
      if (outage(draft)) return summary;
    }
  }

  // Inbound texts.
  const { data: texts } = await sb.from('sms_messages')
    .select('id, conversation_id, booking_id, direction, body, occurred_at')
    .gte('occurred_at', since).order('occurred_at', { ascending: true }).limit(400);
  const textWaiting = textsNeedingReply(texts || []);
  const textIds = textWaiting.map((t) => t.id);
  const { data: textRows } = textIds.length
    ? await sb.from('ai_assist_drafts').select('source_sms_id, status, attempts').in('source_sms_id', textIds)
    : { data: [] };
  const knownTexts = new Map((textRows || []).map((row) => [row.source_sms_id, row]));
  let textBudget = limits.texts;
  for (const text of textWaiting) {
    if (!timeLeft() || textBudget <= 0) break;
    const row = knownTexts.get(text.id);
    if (row && !(row.status === 'failed' && row.attempts < MAX_ATTEMPTS)) continue;
    textBudget -= 1;
    const draft = await draftForText(sb, text, { client, env, timeLeft: () => Date.now() - started < deadlineMs });
    if (draft?.status === 'drafted') {
      summary.drafted += 1;
      const auto = await maybeAutoSend(sb, draft, { env });
      if (auto.sent) summary.autoSent += 1;
    } else if (draft?.status === 'failed') {
      summary.failed += 1;
      summary.errors.push(draft.error_text);
      if (outage(draft)) return summary;
    }
  }

  // Open cases without a suggestion.
  const caseSince = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
  const { data: cases } = await sb.from('operations_cases')
    .select('*')
    .in('status', ['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer'])
    .gte('created_at', caseSince).order('created_at', { ascending: false }).limit(30);
  const caseIds = (cases || []).map((c) => c.id);
  const { data: caseRows } = caseIds.length
    ? await sb.from('ai_assist_drafts').select('case_id').in('case_id', caseIds)
    : { data: [] };
  const assessed = new Set((caseRows || []).map((row) => row.case_id));
  // A request the quote agent is drafting gets its priced proposal there, not a generic suggestion here.
  const agentOwned = await quoteAgentOwnedCaseIds(sb, cases || [], { env });
  summary.quoteAgentCases = agentOwned.size;
  let caseBudget = limits.cases;
  for (const operationCase of cases || []) {
    if (!timeLeft() || caseBudget <= 0) break;
    if (assessed.has(operationCase.id) || agentOwned.has(operationCase.id)) continue;
    caseBudget -= 1;
    const draft = await draftForCase(sb, operationCase, { client });
    if (draft?.status === 'drafted') summary.drafted += 1;
    else if (draft?.status === 'failed') {
      summary.failed += 1;
      summary.errors.push(draft.error_text);
      if (outage(draft)) return summary;
    }
  }
  return summary;
}

// ── Closing easy cases ───────────────────────────────────────────────────────

const sameSet = (a = [], b = []) => a.length === b.length && a.every((x) => b.includes(x));
// How many of a case's newest events a review reads. The oldest 60 used to be
// read, so on a long case the newest events (the ones that matter) were cut.
const CASE_EVENT_WINDOW = 200;

/** Events newest-first from the database, returned oldest first. */
function oldestFirst(rows) {
  return [...(rows || [])].sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0));
}

/**
 * What a review is judged against: the linked booking's money and status, the
 * reasons code proved, and the clocks that have run (a stale lead's 21 days).
 * Stored on every AI review, so the next pass can tell whether anything moved.
 */
export function caseReviewState({ booking = null, clocks = [] } = {}) {
  const bookingState = booking
    ? [booking.status, booking.payment_status, booking.payout_status, booking.payout_paused_at, booking.stripe_transfer_id].map((v) => (v == null ? '' : String(v))).join('|')
    : null;
  return { bookingState, clocks: [...clocks].sort() };
}

/** The clocks that have run on a case (re-review when one passes). */
export function caseClocks(operationCase, events = [], now = Date.now()) {
  return !operationCase.booking_id && staleLeadAgeProblem(operationCase, events, now) === null ? ['stale_lead'] : [];
}

function lastAiReview(events = []) {
  const reviews = events.filter((e) => e.actor_name === AI_REVIEW_ACTOR && e.metadata?.aiReview === true && e.metadata?.researched === true);
  return reviews[reviews.length - 1] || null;
}

// A review that failed (the AI gave no decision, the research threw, the note
// could not be written) is tried again a day later, and not at all after three
// failures in a row, until someone adds to the case. Before, it was retried
// every five minutes and three such cases took every slot of every run.
const FAILED_RETRY_MS = 24 * 3600 * 1000;
const MAX_FAILURES = 3;

/** Why the review of this case is resting after failures, or null. */
export function failureBackoff(events = [], now = Date.now()) {
  const ai = (e) => e.actor_name === AI_REVIEW_ACTOR;
  const lastOther = [...events].reverse().find((e) => !ai(e) && e.event_type !== 'notification_attempted');
  const lastReview = lastAiReview(events);
  const since = Math.max(Date.parse(lastOther?.created_at || '') || 0, Date.parse(lastReview?.created_at || '') || 0);
  const failures = events.filter((e) => ai(e) && e.metadata?.reviewFailed === true && (Date.parse(e.created_at) || 0) > since);
  if (!failures.length) return null;
  if (failures.length >= MAX_FAILURES) return 'failed three times; waits for new case activity';
  if (now - Date.parse(failures[failures.length - 1].created_at) < FAILED_RETRY_MS) return 'failed less than a day ago';
  return null;
}

/** The note a failed review leaves, so the next runs back off and the owner sees it. */
async function recordReviewFailure(sb, operationCase, { mode, error, trigger }) {
  try {
    await appendOperationCaseEvent(sb, {
      caseId: operationCase.id,
      eventType: 'internal_note',
      actorType: 'system',
      actorName: AI_REVIEW_ACTOR,
      note: 'AI review could not finish. It tries again in a day, or sooner if someone adds to the case.',
      metadata: { aiReview: true, researched: false, reviewFailed: true, mode, trigger, error: String(error?.message || error).slice(0, 300) },
    });
  } catch (writeError) {
    console.error('[ai-case-review] failure note could not be written:', operationCase.case_ref, writeError?.message || writeError);
  }
}

/**
 * Why the AI should look at this case again, or null when nothing changed
 * (owner, 2026-12-21: eleven near-identical notes on one finished job). It looks
 * again when: it never researched it; someone other than the AI added to the
 * case; the proven reasons changed; the linked booking's status, payment,
 * payout, pause or transfer changed; a clock ran (a stale lead's 21 days); or,
 * unless backstop is false, seven days passed.
 */
export function reviewTrigger(events = [], reasons = [], now = Date.now(), state = {}) {
  if (failureBackoff(events, now)) return null;
  const lastReview = lastAiReview(events);
  if (!lastReview) return 'first review';
  const lastOther = [...events].reverse().find((e) => e.actor_name !== AI_REVIEW_ACTOR && e.event_type !== 'notification_attempted');
  if (lastOther && Date.parse(lastOther.created_at) > Date.parse(lastReview.created_at)) return 'new case activity';
  const meta = lastReview.metadata || {};
  // recorded: compare the reasons the case records proved before the replies
  // were read (metadata.recordReasons), so an unchanged case costs no reads.
  const stored = state.recorded ? (meta.recordReasons || meta.reasons || []) : (meta.reasons || []);
  if (!sameSet(stored, reasons)) return 'the proof changed';
  // A review written before the booking was recorded cannot be compared on it.
  if (state.bookingState !== undefined && Object.prototype.hasOwnProperty.call(meta, 'bookingState') && meta.bookingState !== state.bookingState) return 'the booking changed';
  if (state.clocks && !sameSet(meta.clocks || [], state.clocks)) return 'a clock ran';
  if (state.backstop !== false && now - Date.parse(lastReview.created_at) >= REREVIEW_BACKSTOP_MS) return 'the weekly check';
  return null;
}

/**
 * Has the AI already looked at this case with nothing changed since? The cron
 * runs every five minutes; an unchanged case is looked at again only by the
 * weekly check (reviewTrigger).
 */
export function alreadyReviewed(events = [], reasons = [], now = Date.now(), state = {}) {
  return reviewTrigger(events, reasons, now, state) === null;
}

const normWords = (text) => new Set(String(text || '').toLowerCase().replace(/[^a-z0-9$ ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2));

/** Two next steps that say the same thing in other words. */
export function similarStep(a, b) {
  const x = normWords(a);
  const y = normWords(b);
  if (!x.size && !y.size) return true;
  if (!x.size || !y.size) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  return shared / (x.size + y.size - shared) >= 0.5;
}

function nextStepOf(review) {
  if (!review) return '';
  if (typeof review.metadata?.nextStep === 'string') return review.metadata.nextStep;
  const m = /\b(?:Next|Decision needed): ([\s\S]+?)(?:\s+Checked [A-Z0-9, -]+\.)?$/.exec(String(review.note || ''));
  return m ? m[1].trim() : '';
}

/**
 * Did this review reach what the last one did: the same decision, reason,
 * proven reasons and next step? Then it is recorded in one line.
 */
export function sameReviewOutcome(previous, { decision, reason = null, reasons = [], nextStep = '' }) {
  if (!previous) return false;
  const meta = previous.metadata || {};
  if (meta.decision !== decision) return false;
  if ((meta.reason || null) !== (reason || null)) return false;
  if (!sameSet(meta.reasons || [], reasons)) return false;
  return similarStep(nextStepOf(previous), nextStep);
}

const dayOf = (value) => {
  const t = typeof value === 'number' ? value : Date.parse(value || '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : 'an unknown date';
};

/** The one line an unchanged review leaves; the full text stays in metadata. */
export function unchangedNote(previous, { trigger, outcome, nextStep }) {
  return `AI review (${trigger}): same as the check on ${dayOf(previous.created_at)}, ${outcome}.${nextStep ? ` Next: ${nextStep}` : ''}`.slice(0, 600);
}

/** The internal note a close leaves; the case list reads its prefix as "Closed by AI". */
export function aiCloseNote(reason, note) {
  return `${AI_CASE_CLOSE_PREFIX} (${AI_CASE_CLOSE_REASONS[reason] || AI_RESEARCH_CLOSE_REASONS[reason] || reason}). ${String(note || '').trim()}`.trim();
}

/**
 * What a close says, from the records first. hold_released names the owner's
 * decision and where the Easer's pay stands now; request_lapsed names our ask
 * and where we looked. The AI's own note follows, with any sentence that
 * misstates the Easer's pay removed (correctPayClaims).
 */
export function closeNoteFor({ review, proof, booking = null, elsewhere = null }) {
  if (review.reason === 'hold_released' && proof?.resume) {
    // The note states the pay itself, so a wrong AI sentence is only dropped.
    const aiNote = correctPayClaims(review.note, booking, { appendTruth: false }).text;
    const decided = String(proof.resume.description || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    return aiCloseNote('hold_released', `The owner resumed the Easer's pay on ${dayOf(proof.resume.at)}${decided ? `: ${decided}` : '.'} Easer pay now: ${easerPayState(booking).words} ${aiNote}`);
  }
  const aiNote = correctPayClaims(review.note, booking).text;
  if (review.reason === 'request_lapsed' && proof?.lastAskAt) {
    const where = ['the case', ...((elsewhere?.checked) || [])].join(', ');
    const texts = elsewhere?.unlinkedTexts?.length || 0;
    const messages = elsewhere?.otherMessages?.length || 0;
    const read = [
      texts ? `The AI read the ${texts} text${texts === 1 ? '' : 's'} they sent since that code could not tie to this booking, and found no answer to it.` : '',
      messages ? `The AI read the ${messages} booking message${messages === 1 ? '' : 's'} between the customer and the Easer since, and found no answer to it.` : '',
      elsewhere?.notRead?.length ? 'Email replies and phone calls are not checked by the AI.' : '',
    ].filter(Boolean).join(' ');
    return aiCloseNote('request_lapsed', `Our last message to them was on ${dayOf(proof.lastAskAt)}; no answer came back on ${where}.${read ? ` ${read}` : ''} ${aiNote}`);
  }
  return aiCloseNote(review.reason, aiNote);
}

/**
 * The AI's next step without a false word about the Easer's pay: the wrong
 * sentence is dropped; the note it goes with states the pay (see below).
 */
export function cleanNextStep(nextStep, booking) {
  return correctPayClaims(String(nextStep || '').trim(), booking, { appendTruth: false });
}

/**
 * Every blocked contact share by the Easer on a contact-sharing case: later
 * attempts on this case, cases on other bookings, and the total the message
 * guard logged. Never throws; what could not be read is named.
 */
export async function loadContactShareHistory(sb, operationCase, events = []) {
  const out = {
    onThisCase: 1 + events.filter((e) => e.event_type === 'internal_note' && /^Another blocked attempt/.test(String(e.note || ''))).length,
    otherCases: [],
    blockedEvents: null,
    unavailable: [],
  };
  const easerId = operationCase.easer_id || String(operationCase.source_ref || '').split(':')[1] || null;
  if (!easerId) { out.unavailable.push('no Easer is linked to the case'); return out; }
  try {
    const { data, error } = await sb.from('operations_cases').select('case_ref, status, created_at, source_ref')
      .like('source_ref', `relay-contact:${easerId}:%`).limit(50);
    if (error) throw error;
    out.otherCases = (data || [])
      .filter((row) => row.case_ref !== operationCase.case_ref && String(row.source_ref || '').startsWith(`relay-contact:${easerId}:`))
      .map((row) => ({ ref: row.case_ref, status: row.status, created: dayOf(row.created_at) }));
  } catch (error) {
    out.unavailable.push(`other cases: ${String(error?.message || error).slice(0, 120)}`);
  }
  try {
    const { data, error } = await sb.from('operational_events').select('created_at, payload')
      .eq('event_type', SOLICITATION_EVENT).eq('payload->>easer_id', easerId).limit(500);
    if (error) throw error;
    out.blockedEvents = (data || []).filter((row) => !row.payload || row.payload.easer_id === undefined || row.payload.easer_id === easerId).length;
  } catch (error) {
    out.unavailable.push(`blocked message log: ${String(error?.message || error).slice(0, 120)}`);
  }
  return out;
}

/**
 * Advise mode: one recommendation for a case only the owner may close. It
 * never closes and never sends. Returns 'advised' or 'unchanged'.
 */
async function adviseOnCase(sb, { client, operationCase, booking, events, proof, state, trigger, timeLeft, advise, contactHistory, payoutResumes }) {
  const contactShare = isContactShareCase(operationCase);
  const history = contactShare ? await contactHistory(sb, operationCase, events) : null;
  // Recorded in ai_runs like the close review (api/_ai-cost.js): one run per advice.
  const metered = meteredClient(client, sb, { agent: 'case_review', step: 'advise', caseId: operationCase.id, bookingId: operationCase.booking_id || null });
  const advice = await advise({ client: metered, sb, operationCase, booking, events, contactHistory: history, payoutResumes, timeLeft });
  const full = adviceNote(advice, { contactHistory: history, booking, contactShare });
  const checked = [...advice.seen.bookings.keys(), ...advice.seen.cases.keys()].filter((r) => r !== operationCase.case_ref).slice(0, 6);
  const metadata = {
    aiReview: true, researched: true, mode: 'advise', decision: 'advise', reasons: proof.reasons, reason: null,
    bookingState: state.bookingState, clocks: state.clocks, nextStep: advice.decisionNeeded,
    recipient: advice.recipient, draft: advice.draft || null, draftProblems: advice.draftProblems, scenario: advice.scenario,
    evidence: advice.evidence, checked, model: advice.model,
    ...(advice.softened ? { softenedSentencesRemoved: advice.softened } : {}),
    ...(history ? { contactShare: { onThisCase: history.onThisCase, otherCases: history.otherCases.length, blockedEvents: history.blockedEvents, unavailable: history.unavailable } } : {}),
  };
  const previous = lastAiReview(events);
  // A fresh draft never repeats the last one word for word: the same
  // recommendation is the same decision, the same recipient and a draft that
  // says the same thing (similarStep), recorded in one line.
  const unchanged = sameReviewOutcome(previous, { decision: 'advise', reason: null, reasons: proof.reasons, nextStep: advice.decisionNeeded })
    && (previous.metadata?.recipient || null) === (advice.recipient || null)
    && Boolean(previous.metadata?.draft) === Boolean(advice.draft)
    && (!advice.draft || similarStep(previous.metadata?.draft, advice.draft));
  await appendOperationCaseEvent(sb, {
    caseId: operationCase.id,
    eventType: 'internal_note',
    actorType: 'system',
    actorName: AI_REVIEW_ACTOR,
    note: unchanged ? unchangedNote(previous, { trigger, outcome: 'the same recommendation', nextStep: advice.decisionNeeded }) : full,
    metadata: unchanged ? { ...metadata, unchanged: true, trigger, fullNote: full } : { ...metadata, trigger },
  });
  return unchanged ? 'unchanged' : 'advised';
}

/**
 * Look at open cases, close the ones the records and the AI both clear, and
 * leave an internal note either way. Closing goes through the same domain
 * function the owner's Close uses (transitionOperationCase), as the system
 * actor "AI assistant", and sends nobody a message. Cases only the owner may
 * close (high, critical, and the never-close types) get one recommendation
 * instead (advise mode). A case is looked at again only when something
 * changed, or by the weekly check (reviewTrigger).
 */
export async function reviewCasesForClosing(sb, { client = aiAssistClient(), env = process.env, limit = 3, timeLeft = () => true, deadline = timeLeft, now = Date.now(), research = researchCase, laterBookings = laterBookingsFor, spamContext = caseSpamContext, ownerAddress, ownedCaseIds = quoteAgentOwnedCaseIds, advise = adviseCase, payoutResumes = loadPayoutResumes, repliesAfter = loadRepliesAfterAsk, contactHistory = loadContactShareHistory } = {}) {
  const result = { reviewed: 0, closed: 0, advised: 0, unchanged: 0, failed: 0, errors: [], closedRefs: [], aiOutage: null };
  // Every case, whatever its age: an open case from two months ago is exactly
  // the kind that needed closing (owner, 2026-11-27: seven open cases from
  // October sat outside a 30-day window and were never reviewed). Closed cases
  // are read too, as the earlier cases a new one may duplicate, but only when a
  // case gets past the cheap blockers, and only the columns caseCloseCandidate
  // compares (2026-12-25, egress: every column of every case was read every five
  // minutes).
  const OPEN_STATUSES = ['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer'];
  const { data: openRows, error } = await sb.from('operations_cases')
    .select('*').in('status', OPEN_STATUSES).order('created_at', { ascending: true }).limit(1000);
  if (error) throw error;
  const open = (openRows || []).filter((c) => OPEN_STATUSES.includes(c.status));
  let earlierRows = null;
  const earlierCases = async () => {
    if (earlierRows) return earlierRows;
    const { data, error: earlierError } = await sb.from('operations_cases')
      .select('id, case_ref, case_type, status, booking_id, customer_email, customer_phone, created_at')
      .order('created_at', { ascending: false }).limit(1000);
    if (earlierError) throw earlierError;
    earlierRows = data || [];
    return earlierRows;
  };
  // A request the quote agent is drafting is never reviewed for closing while it works on it.
  let agentOwned = new Set();
  try { agentOwned = await ownedCaseIds(sb, open, { env, now, ...(ownerAddress ? { ownerAddress } : {}) }); } catch { agentOwned = new Set(); }
  for (const operationCase of open) {
    if (result.reviewed >= limit || !timeLeft()) break;
    if (agentOwned.has(operationCase.id)) continue;
    // Cheap blockers first: no database reads for a case that can never close.
    // A case whose only stop words are "cancel" or a price question is still
    // researched: a finished booking or an old unbooked lead may settle it
    // (verifyCaseClose allows nothing else for it). A case only the owner may
    // close is read for advice (quick.adviseOnly).
    const personText = `${operationCase.subject || ''} ${callerWords(operationCase.description)}`;
    const softOnly = softStopsOnly(personText);
    const quick = caseCloseCandidate({ operationCase, now });
    if (!quick.adviseOnly && quick.blockers.some((b) => /always wait|not open|less than 2 hours/.test(b) || (/mentions/.test(b) && !softOnly))) continue;

    // The newest events, oldest first, so a long case never hides its latest;
    // delivery rows do not take up the window. Every message the person wrote
    // is read too, for the hard-stop words (caseCloseCandidate personEvents).
    const { data: eventRows } = await sb.from('operations_case_events')
      .select('event_type, actor_type, actor_name, from_status, to_status, note, public_message, metadata, created_at')
      .eq('case_id', operationCase.id).neq('event_type', 'notification_attempted')
      .order('created_at', { ascending: false }).limit(CASE_EVENT_WINDOW);
    const events = oldestFirst(eventRows);
    const { data: personEvents } = await sb.from('operations_case_events')
      .select('event_type, actor_type, actor_name, note, public_message, created_at')
      .eq('case_id', operationCase.id).in('actor_type', ['customer', 'easer']).limit(1000);
    const { data: booking } = operationCase.booking_id
      ? await sb.from('bookings').select('*').eq('id', operationCase.booking_id).maybeSingle()
      : { data: null };
    const resumes = booking?.id ? await payoutResumes(sb, booking.id) : [];
    let proof = caseCloseCandidate({ operationCase, booking, events, earlierCases: await earlierCases(), now, payoutResumes: resumes, personEvents: personEvents || [] });

    if (quick.adviseOnly) {
      // Advice is written once and again only when something changed: never
      // on a timer (it would only repeat itself).
      const state = { ...caseReviewState({ booking }), backstop: false };
      const trigger = reviewTrigger(events, proof.reasons, now, state);
      if (!trigger) continue;
      result.reviewed += 1;
      try {
        const outcome = await adviseOnCase(sb, { client, operationCase, booking, events, proof, state, trigger, timeLeft: deadline, advise, contactHistory, payoutResumes: resumes });
        if (outcome === 'unchanged') result.unchanged += 1; else result.advised += 1;
      } catch (adviseError) {
        result.failed += 1;
        result.errors.push(`${operationCase.case_ref}: ${adviseError?.message || adviseError}`);
        if (isAiOutage(adviseError)) { result.aiOutage = adviseError; break; }
        await recordReviewFailure(sb, operationCase, { mode: 'advise', error: adviseError, trigger });
      }
      continue;
    }

    const blockers = proof.blockers.filter((b) => !(softOnly && /mentions/.test(b)));
    if (blockers.length) continue;
    // Spam is proven only by the intake check or the owner's own verdicts
    // (api/_intake-risk.js), never by where the case came from. Read only for
    // a case that could close as spam.
    let spam = null;
    if (proof.spamProof) {
      spam = await spamContext(sb, operationCase, { text: callerWords(operationCase.description), now, ownerAddress: ownerAddress ?? ownerEmail() });
      proof = caseCloseCandidate({ operationCase, booking, events, earlierCases: await earlierCases(), now, risk: spam?.risk || null, ownerSpamBefore: spam?.ownerSpamBefore === true, payoutResumes: resumes, personEvents: personEvents || [] });
    }
    // Every reason that says "nobody wrote since" (answered, booking_finished,
    // request_lapsed, hold_released) holds only if nothing came back after its
    // moment in the booking messages, by text or as a new case either. Read
    // before the AI is asked, so it is never offered a reason code would
    // refuse, and so it is shown what came back; an unreadable source counts
    // as a reply (unknown, never none).
    const recordReasons = [...proof.reasons];
    const state = caseReviewState({ booking, clocks: caseClocks(operationCase, events, now) });
    // Nothing changed since the last review, by the records alone: no reads.
    if (!reviewTrigger(events, recordReasons, now, { ...state, recorded: true })) continue;
    let elsewhere = null;
    const anchors = proof.replyAnchors || {};
    const anchored = proof.reasons.filter((r) => Number.isFinite(anchors[r]));
    if (booking && operationCase.booking_id && anchored.length) {
      const since = Math.min(...anchored.map((r) => anchors[r]));
      elsewhere = await repliesAfter(sb, operationCase, booking, since, { parties: replyParties(operationCase, { askRecipient: proof.askRecipient, reasons: proof.reasons }) });
      const blocked = (r) => elsewhere.unavailable.length > 0 || elsewhere.replies.some((x) => Date.parse(x.at) > anchors[r]);
      proof = { ...proof, reasons: proof.reasons.filter((r) => !anchored.includes(r) || !blocked(r)) };
    }
    const trigger = reviewTrigger(events, proof.reasons, now, state);
    if (!trigger) continue;

    result.reviewed += 1;
    let review;
    let verdict;
    try {
      const metered = meteredClient(client, sb, { agent: 'case_review', step: 'close_review', caseId: operationCase.id, bookingId: operationCase.booking_id || null });
      review = await research({ client: metered, sb, operationCase, booking, events: events || [], provenReasons: proof.reasons, duplicateOf: proof.duplicateOf, timeLeft: deadline, ...(elsewhere ? { elsewhere } : {}) });
      const later = review.close && review.reason === 'stale_lead' ? await laterBookings(sb, operationCase) : [];
      // A linked case the AI would close as booked: what came back since our
      // last answer is read now (verifyCaseClose refuses anything unshown).
      if (!elsewhere && booking && operationCase.booking_id && review.close && review.reason === 'booking_resolved') {
        const since = lastAnswerToPerson(operationCase, events) ?? Date.parse(operationCase.created_at);
        elsewhere = await repliesAfter(sb, operationCase, booking, since, { parties: replyParties(operationCase, { askRecipient: proof.askRecipient, reasons: proof.reasons }) });
      }
      verdict = verifyCaseClose({ review, operationCase, events: events || [], provenReasons: proof.reasons, softStopOnly: softOnly, laterBookings: later, now, booking, elsewhere, anchors });
    } catch (reviewError) {
      result.failed += 1;
      result.errors.push(`${operationCase.case_ref}: ${reviewError?.message || reviewError}`);
      // No credit or a rejected key: every later case would fail the same way.
      if (isAiOutage(reviewError)) { result.aiOutage = reviewError; break; }
      await recordReviewFailure(sb, operationCase, { mode: 'close', error: reviewError, trigger });
      continue;
    }
    const checked = [...review.seen.bookings.keys(), ...review.seen.cases.keys()].filter((r) => r !== operationCase.case_ref).slice(0, 6);
    const household = Array.isArray(review.household) ? review.household : [];
    // Never a false word about the Easer's pay in the next step either.
    const nextStep = cleanNextStep(review.nextStep, booking);
    const metadata = {
      aiReview: true, researched: true, mode: 'close', decision: verdict.ok ? 'close' : 'keep_open', reasons: proof.reasons, recordReasons, reason: review.reason, evidence: review.evidence, checked, model: review.model,
      bookingState: state.bookingState, clocks: state.clocks, nextStep: verdict.ok ? '' : nextStep.text, trigger,
      ...(elsewhere ? { repliesAfterAsk: { count: elsewhere.replies.length, first: elsewhere.replies[0] || null, unlinkedTexts: elsewhere.unlinkedTexts.length, otherMessages: (elsewhere.otherMessages || []).length, checked: elsewhere.checked, unavailable: elsewhere.unavailable } } : {}),
      ...(proof.spamProof ? { spamProof: { proven: proof.spamProof.proven, why: proof.spamProof.why, riskSource: spam?.source || null, riskLevel: spam?.risk?.level || null, missing145: spam?.missing145 === true } } : {}),
      ...(household.length ? { householdBookings: household.map((m) => ({ ref: m.ref, strength: m.strength, evidence: m.evidence })) } : {}),
    };
    try {
      if (verdict.ok && canTransitionOperationCase(operationCase.status, 'closed')) {
        await transitionOperationCase(sb, {
          caseId: operationCase.id,
          expectedStatus: operationCase.status,
          targetStatus: 'closed',
          actorType: 'system',
          actorName: AI_REVIEW_ACTOR,
          note: closeNoteFor({ review, proof, booking, elsewhere }),
          confirmed: true,
        });
        // The status change carries the note; this records the review for the
        // next pass (reviewTrigger) and for the owner's audit.
        await appendOperationCaseEvent(sb, {
          caseId: operationCase.id,
          eventType: 'internal_note',
          actorType: 'system',
          actorName: AI_REVIEW_ACTOR,
          note: `AI review: closed. ${verdict.why}.${checked.length ? ` Checked ${checked.join(', ')}.` : ''}`,
          metadata,
        });
        result.closed += 1;
        result.closedRefs.push(operationCase.case_ref);
      } else {
        const why = review.close ? ` Not closed: ${verdict.why}` : '';
        // A household booking is named for the owner every time, whatever the AI wrote.
        const householdLine = household.length && !/same household/i.test(verdict.why || '')
          ? ` Possible booking by the same household: ${household.map((m) => `${m.ref} (${m.evidence})`).join('; ')} Confirm it to close the case.`
          : '';
        const next = nextStep.text ? ` Next: ${nextStep.text}` : '';
        // Never a false word about the Easer's pay (correctPayClaims). A wrong
        // next step was dropped above; the note then states the true pay.
        const corrected = correctPayClaims(review.note, booking);
        const truth = nextStep.removed && !corrected.removed && booking ? ` Easer pay (from the booking): ${easerPayState(booking).words}` : '';
        const aiNote = `${corrected.text}${truth}`.trim();
        const full = `AI review: left open. ${aiNote || 'The AI was not certain it needs nothing more.'}${why}${householdLine}${next}${checked.length ? ` Checked ${checked.join(', ')}.` : ''}`.slice(0, 2000);
        const previous = lastAiReview(events);
        // The same decision, reason and next step as last time: one line, the
        // full text kept in metadata, so copies of one note never pile up.
        const unchanged = !householdLine && sameReviewOutcome(previous, { decision: 'keep_open', reason: review.reason, reasons: proof.reasons, nextStep: nextStep.text });
        await appendOperationCaseEvent(sb, {
          caseId: operationCase.id,
          eventType: 'internal_note',
          actorType: 'system',
          actorName: AI_REVIEW_ACTOR,
          note: unchanged ? unchangedNote(previous, { trigger, outcome: 'left open', nextStep: nextStep.text }) : full,
          metadata: unchanged ? { ...metadata, unchanged: true, fullNote: full } : metadata,
        });
        if (unchanged) result.unchanged += 1;
      }
    } catch (writeError) {
      result.failed += 1;
      result.errors.push(`${operationCase.case_ref}: ${writeError?.message || writeError}`);
      await recordReviewFailure(sb, operationCase, { mode: 'close', error: writeError, trigger });
    }
  }
  return result;
}

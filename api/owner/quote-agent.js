// GET  /api/owner/quote-agent?leadKey=<source>:<id>   the agent's drafts for one request
// GET  /api/owner/quote-agent?view=agent              the agent's switches and today's AI spend
// POST /api/owner/quote-agent  { action: 'release', riskId, leadKey, note? }
// POST /api/owner/quote-agent  { action: 'spam' | 'scam', riskId, leadKey, note? }
// POST /api/owner/quote-agent  { action: 'dismiss', leadKey, proposalId, reason, updatedAt? }
// POST /api/owner/quote-agent  { action: 'rerun', leadKey }
// POST /api/owner/quote-agent  { action: 'pause' | 'resume' }
//
// The owner's actions on the Leads board (Live Ops; owner/assets/leads.js).
// Design section 8.5 gives the agent's owner actions this one route.
//
//   GET       The proposal card's data: every draft for the request, newest
//             first, with the server's price for it NOW (today's catalog and
//             promo check, api/_quote-agent.js previewProposal). The browser
//             renders it and never prices.
//   dismiss   The owner's Dismiss, with a reason. A compare-and-set on the
//             draft, so a stale card changes nothing.
//   rerun     A fresh draft on the next run, for a request still on the
//             queue that the agent drafts. Any open draft is replaced.
//   pause /   The instant switch (ai_agent_controls). QUOTE_AGENT_ENABLED in
//   resume    Vercel is the deploy-level switch above it.
//   release   "Real customer". The owner's legit verdict on a request the
//             intake check (api/_intake-risk.js) held or flagged. The verdict is
//             written on that request's current risk row; api/_lead-queue.js
//             effectiveRisk reads it, so the request leaves Held and waits for
//             a reply like any other, with its deadline. A later request from
//             the same sender starts lower (owner_legit_before).
//   spam /    The owner's spam or scam verdict on a contact-form or phone
//   scam      request (design section 4, "False positives"). The verdict is
//             written on the request's current risk row (level block, which
//             migration 145 allows only with the owner's verdict) and the case
//             is closed through the case domain service, with no message to
//             anyone. A later request from the sender starts higher
//             (owner_spam_before). Scam adds the case to the answer so the board
//             offers the existing Block sender in Cases; nothing here blocks.
//
// Nothing is sent to the customer: this route has no send action (sending a
// draft is PR 3). No booking, case status, payment or Easer pay changes. A
// release on a request the owner's block list holds is refused: the block is
// lifted in Cases, where it was set.
//
// Before migration 145 there is no risk table and no drafts; every action says
// "Migration 145 is not applied" instead of failing.
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { appendOperationCaseEvent, transitionOperationCase } from '../_operation-cases.js';
import { INTAKE_RISK_TABLE, isMissingRiskSchema } from '../_intake-risk.js';
import { loadLeadProposals, dismissProposal, rerunLead, setAgentPaused, agentStatus } from '../_quote-agent.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The lead keys api/_lead-queue.js gives a request: "<source>:<id>".
const LEAD_KEY_RE = /^(booking|case|market_request):([0-9a-f-]{36})$/i;
const RISK_FIELDS = 'id, booking_id, case_id, market_request_id, level, signals, owner_verdict, owner_verdict_at, superseded_at';

export const LEAD_ACTIONS = Object.freeze(['release', 'spam', 'scam']);
/** The owner's verdicts that close a request without a reply. */
export const CLOSING_VERDICTS = Object.freeze(['spam', 'scam']);
/** The agent's actions (PR 2). None of them sends anything. */
export const AGENT_ACTIONS = Object.freeze(['dismiss', 'rerun', 'pause', 'resume']);
/** activity_logs event for an owner verdict on a lead. */
export const LEAD_VERDICT_EVENT = 'lead_verdict_recorded';
const RELEASE_NOTE = 'Marked a real customer on the Leads board.';

export function normalizeLeadAction(body = {}) {
  return {
    action: String(body.action || '').trim().toLowerCase(),
    riskId: String(body.riskId || '').trim(),
    leadKey: String(body.leadKey || '').trim(),
    note: String(body.note || '').replace(/\s+/g, ' ').trim().slice(0, 500),
  };
}

export function validateLeadAction(input = {}) {
  if (!LEAD_ACTIONS.includes(input.action)) return 'That action is not available.';
  if (!UUID_RE.test(String(input.riskId || ''))) return 'This request has no risk check to mark. Refresh Live Ops.';
  if (!LEAD_KEY_RE.test(String(input.leadKey || ''))) return 'The request is missing its reference. Refresh Live Ops.';
  return null;
}

export function normalizeAgentAction(body = {}) {
  return {
    action: String(body.action || '').trim().toLowerCase(),
    leadKey: String(body.leadKey || '').trim(),
    proposalId: String(body.proposalId || '').trim(),
    reason: String(body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    // The draft's updatedAt as the owner's card showed it (a stale card is refused).
    updatedAt: String(body.updatedAt || '').trim().slice(0, 40),
  };
}

export function validateAgentAction(input = {}) {
  if (!AGENT_ACTIONS.includes(input.action)) return 'That action is not available.';
  if (input.action === 'pause' || input.action === 'resume') return null;
  if (!LEAD_KEY_RE.test(String(input.leadKey || ''))) return 'The request is missing its reference. Refresh Live Ops.';
  if (input.action === 'dismiss') {
    if (!UUID_RE.test(String(input.proposalId || ''))) return 'The draft is missing its reference. Refresh Live Ops.';
    if (String(input.reason || '').length < 3) return 'Say why you are dismissing it.';
  }
  return null;
}

/** One agent action, pure of HTTP: { ok, status, ... }. */
export async function agentAction(sb, input, { env = process.env, now = Date.now() } = {}) {
  switch (input.action) {
    case 'dismiss': return dismissProposal(sb, { proposalId: input.proposalId, leadKey: input.leadKey, reason: input.reason, expectedUpdatedAt: input.updatedAt || null }, { now });
    case 'rerun': return rerunLead(sb, { leadKey: input.leadKey }, { env, now });
    case 'pause': return setAgentPaused(sb, { paused: true }, { now });
    case 'resume': return setAgentPaused(sb, { paused: false }, { now });
    default: return refusal(400, 'BAD_ACTION', 'That action is not available.');
  }
}

function rowBelongsToLead(row, leadKey) {
  const [, kind, id] = LEAD_KEY_RE.exec(leadKey) || [];
  if (!kind) return false;
  const column = { booking: 'booking_id', case: 'case_id', market_request: 'market_request_id' }[kind.toLowerCase()];
  return String(row?.[column] || '').toLowerCase() === String(id).toLowerCase();
}

function isOnBlockList(row) {
  return (Array.isArray(row?.signals) ? row.signals : [])
    .some(s => (typeof s === 'string' ? s : s?.code) === 'contact_blocked');
}

function refusal(status, code, error) {
  return { ok: false, status, code, error };
}

/**
 * Record the owner's "real customer" verdict on one request. Pure of HTTP:
 * returns { ok, status, ... } for the handler and for the tests.
 * The write is a compare-and-set: it lands only on the current check, and only
 * when no verdict is there yet, so a second tap or a stale board changes nothing.
 */
export async function releaseLead(sb, input, { now = new Date() } = {}) {
  let row;
  try {
    const { data, error } = await sb.from(INTAKE_RISK_TABLE).select(RISK_FIELDS).eq('id', input.riskId).maybeSingle();
    if (error) throw error;
    row = data;
  } catch (error) {
    if (isMissingRiskSchema(error) || ['42P01', 'PGRST205'].includes(error?.code)) {
      return refusal(503, 'MIGRATION_145_MISSING', 'Migration 145 is not applied, so no request is held. Nothing was changed.');
    }
    return refusal(503, 'RISK_UNAVAILABLE', 'The risk check could not be read. Nothing was changed. Try again.');
  }
  if (!row) return refusal(404, 'RISK_NOT_FOUND', 'This risk check no longer exists. Refresh Live Ops.');
  if (!rowBelongsToLead(row, input.leadKey)) return refusal(409, 'RISK_LEAD_MISMATCH', 'This risk check belongs to another request. Refresh Live Ops.');
  if (row.superseded_at) return refusal(409, 'RISK_SUPERSEDED', 'A newer check replaced this one. Refresh Live Ops.');
  if (row.owner_verdict === 'legit') {
    return { ok: true, status: 200, alreadyReleased: true, riskId: row.id, leadKey: input.leadKey, verdict: 'legit', verdictAt: row.owner_verdict_at };
  }
  if (row.owner_verdict) {
    // No screen changes a verdict yet (backlog LEAD-VERDICT-UNDO), so the refusal promises none.
    return refusal(409, 'RISK_VERDICT_EXISTS', `You already marked this request ${row.owner_verdict}. Nothing was changed.`);
  }
  if (row.level === 'block' || isOnBlockList(row)) {
    return refusal(409, 'SENDER_BLOCKED', 'The sender is on your block list. Remove the block in Cases before releasing this request.');
  }

  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const note = input.note || RELEASE_NOTE;
  let updated;
  try {
    const { data, error } = await sb.from(INTAKE_RISK_TABLE)
      .update({ owner_verdict: 'legit', owner_verdict_at: at, owner_note: note, updated_at: at })
      .eq('id', row.id)
      .is('owner_verdict', null)
      .is('superseded_at', null)
      .select(RISK_FIELDS);
    if (error) throw error;
    updated = Array.isArray(data) ? data[0] : data;
  } catch (error) {
    // The write may or may not have landed (a dropped connection after the
    // commit looks the same as a refused write), so this never says which.
    return refusal(503, 'RISK_WRITE_FAILED', 'The release could not be confirmed. Refresh Live Ops to see where this request stands.');
  }
  if (!updated) return refusal(409, 'RISK_CHANGED', 'This request changed while you were looking. Refresh Live Ops.');

  // The verdict on the risk row is the record. These two add who and when to the
  // places the owner already reads; a failure is reported, never undone.
  const warnings = [];
  const signalCodes = (Array.isArray(row.signals) ? row.signals : []).map(s => (typeof s === 'string' ? s : s?.code)).filter(Boolean);
  const logged = await logActivity(sb, {
    bookingId: row.booking_id || null,
    eventType: LEAD_VERDICT_EVENT,
    actorType: 'owner',
    actorName: 'Owner',
    description: `Owner marked ${input.leadKey} a real customer (was ${row.level})`,
    metadata: { leadKey: input.leadKey, riskId: row.id, verdict: 'legit', previousLevel: row.level, signals: signalCodes },
  });
  if (!logged?.ok) warnings.push('the activity log');
  if (row.case_id) {
    try {
      await appendOperationCaseEvent(sb, {
        caseId: row.case_id,
        eventType: 'internal_note',
        actorType: 'owner',
        actorName: 'Owner',
        note: `${note} It was ${row.level === 'hold' ? 'held' : 'flagged for a check'}${signalCodes.length ? ` (${signalCodes.join(', ')})` : ''}. It now waits for a reply.`,
        metadata: { leadVerdict: 'legit', riskId: row.id, leadKey: input.leadKey, previousLevel: row.level },
      });
    } catch {
      warnings.push('the case timeline');
    }
  }
  return {
    ok: true,
    status: 200,
    riskId: row.id,
    leadKey: input.leadKey,
    verdict: 'legit',
    verdictAt: updated.owner_verdict_at || at,
    previousLevel: row.level,
    warning: warnings.length ? `Released. The note was not added to ${warnings.join(' or ')}.` : null,
  };
}

const CLOSABLE_CASE_STATUSES = Object.freeze(['open', 'acknowledged', 'in_progress', 'waiting_customer', 'waiting_easer']);

/**
 * The owner's Spam or Scam on one contact-form or phone request. Pure of HTTP.
 * The verdict is a compare-and-set on the current risk check (no verdict yet),
 * then the case closes through transition_operations_case_v1 with no public
 * message: nothing is sent to anyone. A close that fails leaves the verdict in
 * place and says so; the board then shows "You marked it spam. Close it."
 */
export async function markLeadVerdict(sb, input, { now = new Date() } = {}) {
  const verdict = input.action;
  if (!CLOSING_VERDICTS.includes(verdict)) return refusal(400, 'BAD_ACTION', 'That action is not available.');
  const [, kind, caseId] = LEAD_KEY_RE.exec(input.leadKey) || [];
  if (String(kind || '').toLowerCase() !== 'case') {
    return refusal(409, 'VERDICT_NEEDS_CASE', 'Spam and Scam close a contact-form or phone request. Decline a booking from Bookings.');
  }
  let row;
  try {
    const { data, error } = await sb.from(INTAKE_RISK_TABLE).select(RISK_FIELDS).eq('id', input.riskId).maybeSingle();
    if (error) throw error;
    row = data;
  } catch (error) {
    if (isMissingRiskSchema(error) || ['42P01', 'PGRST205'].includes(error?.code)) {
      return refusal(503, 'MIGRATION_145_MISSING', 'Migration 145 is not applied, so there is no risk check to mark. Nothing was changed.');
    }
    return refusal(503, 'RISK_UNAVAILABLE', 'The risk check could not be read. Nothing was changed. Try again.');
  }
  if (!row) return refusal(404, 'RISK_NOT_FOUND', 'This risk check no longer exists. Refresh Live Ops.');
  if (!rowBelongsToLead(row, input.leadKey)) return refusal(409, 'RISK_LEAD_MISMATCH', 'This risk check belongs to another request. Refresh Live Ops.');
  if (row.superseded_at) return refusal(409, 'RISK_SUPERSEDED', 'A newer check replaced this one. Refresh Live Ops.');
  if (row.owner_verdict && row.owner_verdict !== verdict) {
    return refusal(409, 'RISK_VERDICT_EXISTS', row.owner_verdict === 'legit'
      ? 'You already marked this request a real customer. Nothing was changed. To drop it, close it in Cases.'
      : `You already marked this request ${row.owner_verdict}. Nothing was changed.`);
  }

  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const note = input.note || `Marked ${verdict} on the Leads board.`;
  let verdictAt = row.owner_verdict_at || null;
  if (!row.owner_verdict) {
    let updated;
    try {
      const { data, error } = await sb.from(INTAKE_RISK_TABLE)
        .update({ owner_verdict: verdict, owner_verdict_at: at, owner_note: note, level: 'block', hold_expires_at: null, updated_at: at })
        .eq('id', row.id)
        .is('owner_verdict', null)
        .is('superseded_at', null)
        .select(RISK_FIELDS);
      if (error) throw error;
      updated = Array.isArray(data) ? data[0] : data;
    } catch {
      return refusal(503, 'RISK_WRITE_FAILED', `The ${verdict} mark could not be confirmed. Refresh Live Ops to see where this request stands.`);
    }
    if (!updated) return refusal(409, 'RISK_CHANGED', 'This request changed while you were looking. Refresh Live Ops.');
    verdictAt = updated.owner_verdict_at || at;
  }

  // The close: the case's own status, through the domain service. No public message.
  let caseRef = null;
  let caseClosed = false;
  let closeProblem = null;
  try {
    const { data: current, error } = await sb.from('operations_cases').select('id, case_ref, status').eq('id', caseId).maybeSingle();
    if (error) throw error;
    caseRef = current?.case_ref || null;
    if (!current) closeProblem = 'the case could not be found';
    else if (['resolved', 'closed'].includes(current.status)) caseClosed = true;
    else if (!CLOSABLE_CASE_STATUSES.includes(current.status)) closeProblem = `the case is ${String(current.status).replace(/_/g, ' ')}`;
    else {
      await transitionOperationCase(sb, {
        caseId,
        expectedStatus: current.status,
        targetStatus: 'closed',
        actorType: 'owner',
        actorName: 'Owner',
        note: `Closed as ${verdict} on the Leads board. Nothing was sent to the sender.`,
        confirmed: true,
      });
      caseClosed = true;
    }
  } catch {
    closeProblem = 'the case did not close';
  }

  const signalCodes = (Array.isArray(row.signals) ? row.signals : []).map(s => (typeof s === 'string' ? s : s?.code)).filter(Boolean);
  const logged = await logActivity(sb, {
    bookingId: null,
    eventType: LEAD_VERDICT_EVENT,
    actorType: 'owner',
    actorName: 'Owner',
    description: `Owner marked ${input.leadKey} ${verdict} (was ${row.level})`,
    metadata: { leadKey: input.leadKey, riskId: row.id, verdict, previousLevel: row.level, signals: signalCodes, caseClosed },
  });
  const warnings = [];
  if (closeProblem) warnings.push(`Marked ${verdict}, but ${closeProblem}. Close it in Cases.`);
  if (!logged?.ok) warnings.push('The activity log was not updated.');
  return {
    ok: true,
    status: 200,
    riskId: row.id,
    leadKey: input.leadKey,
    verdict,
    verdictAt,
    alreadyMarked: row.owner_verdict === verdict,
    previousLevel: row.level,
    caseId,
    caseRef,
    caseClosed,
    // Scam: the board offers the sender block, which lives in Cases (api/owner/contact-blocks.js).
    offerBlock: verdict === 'scam',
    warning: warnings.length ? warnings.join(' ') : null,
  };
}

function reply(res, result) {
  if (!result.ok) return res.status(result.status).json({ error: result.error, code: result.code });
  const { ok, status, ...body } = result;
  return res.status(200).json({ success: true, ...body });
}

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method === 'GET') {
    const view = String(req.query?.view || '').trim().toLowerCase();
    try {
      if (view === 'agent') return reply(res, await agentStatus(getSupabase()));
      const leadKey = String(req.query?.leadKey || '').trim();
      if (!LEAD_KEY_RE.test(leadKey)) return res.status(400).json({ error: 'The request is missing its reference. Refresh Live Ops.' });
      return reply(res, await loadLeadProposals(getSupabase(), leadKey));
    } catch (error) {
      console.error('[owner/quote-agent] read failed:', error?.message || error);
      return res.status(500).json({ error: 'The drafts could not be read. Try again.' });
    }
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const agentInput = normalizeAgentAction(req.body || {});
  if (AGENT_ACTIONS.includes(agentInput.action)) {
    const invalid = validateAgentAction(agentInput);
    if (invalid) return res.status(400).json({ error: invalid });
    try {
      return reply(res, await agentAction(getSupabase(), agentInput));
    } catch (error) {
      console.error('[owner/quote-agent] action failed:', agentInput.action, error?.message || error);
      return res.status(500).json({ error: 'The action could not be confirmed. Refresh Live Ops to see where the request stands.' });
    }
  }

  const input = normalizeLeadAction(req.body || {});
  const invalid = validateLeadAction(input);
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    if (CLOSING_VERDICTS.includes(input.action)) return reply(res, await markLeadVerdict(getSupabase(), input));
    return reply(res, await releaseLead(getSupabase(), input));
  } catch (error) {
    console.error('[owner/quote-agent] lead verdict failed:', input.action, error?.message || error);
    return res.status(500).json({ error: 'The change could not be confirmed. Refresh Live Ops to see where the request stands.' });
  }
}

// POST /api/owner/quote-agent  { action: 'release', riskId, leadKey, note? }
//
// The owner's actions on the Leads board (Live Ops; owner/assets/leads.js).
// Design section 8.5 gives the agent's owner actions this one route. PR 1 has
// one action:
//
//   release   "Real customer". The owner's legit verdict on a request the
//             intake check (api/_intake-risk.js) held or flagged. The verdict is
//             written on that request's current risk row; api/_lead-queue.js
//             effectiveRisk reads it, so the request leaves Held and waits for
//             a reply like any other, with its deadline. A later request from
//             the same sender starts lower (owner_legit_before).
//
// Nothing is sent to the customer. No booking, case status, payment or payout
// changes. A release on a request the owner's block list holds is refused: the
// block is lifted in Cases, where it was set.
//
// Before migration 145 there is no risk table and so nothing can be held; the
// route says so instead of failing.
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { appendOperationCaseEvent } from '../_operation-cases.js';
import { INTAKE_RISK_TABLE, isMissingRiskSchema } from '../_intake-risk.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The lead keys api/_lead-queue.js gives a request: "<source>:<id>".
const LEAD_KEY_RE = /^(booking|case|market_request):([0-9a-f-]{36})$/i;
const RISK_FIELDS = 'id, booking_id, case_id, market_request_id, level, signals, owner_verdict, owner_verdict_at, superseded_at';

export const LEAD_ACTIONS = Object.freeze(['release']);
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
  if (!UUID_RE.test(String(input.riskId || ''))) return 'This request has no risk check to release. Refresh Live Ops.';
  if (!LEAD_KEY_RE.test(String(input.leadKey || ''))) return 'The request is missing its reference. Refresh Live Ops.';
  return null;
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
    return refusal(409, 'RISK_VERDICT_EXISTS', `You already marked this request ${row.owner_verdict}. Open it to change that.`);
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

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const input = normalizeLeadAction(req.body || {});
  const invalid = validateLeadAction(input);
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    const result = await releaseLead(getSupabase(), input);
    if (!result.ok) return res.status(result.status).json({ error: result.error, code: result.code });
    const { ok, status, ...body } = result;
    return res.status(200).json({ success: true, ...body });
  } catch (error) {
    console.error('[owner/quote-agent] release failed:', error?.message || error);
    return res.status(500).json({ error: 'The release could not be confirmed. Refresh Live Ops to see where the request stands.' });
  }
}

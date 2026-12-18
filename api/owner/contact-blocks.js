// GET    /api/owner/contact-blocks                 every block, with blocked attempts
// GET    /api/owner/contact-blocks?target=<email>  ...plus how that address can be blocked
// POST   /api/owner/contact-blocks  { target, reason?, caseId? }  block an address or domain
// DELETE /api/owner/contact-blocks  { id }                        unblock
//
// Owner-only (owner, 2026-12-17: "i need to block this email from sending any
// case or recieving any information"). The rule is ../_contact-blocks.js; this
// route only lists, adds and removes rows. Blocking also closes the sender's
// open contact-form cases through the case domain service. Booking-linked cases
// are never touched, and no booking, payment or payout is changed.
import { getSupabase } from '../_supabase.js';
import { verifyOwner, ownerEmail } from '../_email.js';
import { recordOperationalEvents } from '../_observability.js';
import { appendOperationCaseEvent, transitionOperationCase } from '../_operation-cases.js';
import {
  CONTACT_BLOCK_EVENT,
  addContactBlock,
  blockOptionsFor,
  emailDomain,
  isContactBlocksTableMissing,
  listContactBlocks,
  matchContactBlock,
  normalizeContactEmail,
  removeContactBlock,
} from '../_contact-blocks.js';

const SETUP_ERROR = 'Run migration 140 in Supabase first.';
const CLOSABLE_STATUSES = Object.freeze(['open', 'acknowledged', 'in_progress']);
const CLOSE_NOTE = 'Blocked sender';

function escapeLike(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

/** The ILIKE pattern that finds every candidate address a block can cover. */
function candidatePattern(block) {
  const domain = block.kind === 'email' ? emailDomain(block.value) : block.value;
  return block.kind === 'email' ? `%@${escapeLike(domain)}` : `%${escapeLike(domain)}`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

async function attemptsByBlock(sb, ids) {
  if (!ids.length) return { ok: true, map: new Map() };
  try {
    const { data, error } = await sb.from('operational_events')
      .select('reason_detail, created_at')
      .eq('event_type', CONTACT_BLOCK_EVENT)
      .in('reason_detail', ids)
      .order('created_at', { ascending: false })
      .limit(5000);
    if (error) throw error;
    const map = new Map();
    for (const row of data || []) {
      const entry = map.get(row.reason_detail) || { attempts: 0, lastAttemptAt: null };
      entry.attempts += 1;
      if (!entry.lastAttemptAt || String(row.created_at) > entry.lastAttemptAt) entry.lastAttemptAt = row.created_at;
      map.set(row.reason_detail, entry);
    }
    return { ok: true, map };
  } catch (error) {
    console.warn('[owner/contact-blocks] attempts could not be read:', error?.message || error);
    return { ok: false, map: new Map() };
  }
}

async function caseRefsById(sb, ids) {
  if (!ids.length) return new Map();
  try {
    const { data, error } = await sb.from('operations_cases').select('id, case_ref').in('id', ids);
    if (error) throw error;
    return new Map((data || []).map(row => [row.id, row.case_ref]));
  } catch {
    return new Map();
  }
}

async function describeBlocks(sb, rows) {
  const ids = rows.map(row => String(row.id));
  const [attempts, refs] = await Promise.all([
    attemptsByBlock(sb, ids),
    caseRefsById(sb, [...new Set(rows.map(row => row.source_case_id).filter(Boolean))]),
  ]);
  return {
    attemptsKnown: attempts.ok,
    blocks: rows.map((row) => {
      const hits = attempts.map.get(String(row.id));
      return {
        id: row.id,
        kind: row.kind,
        value: row.value,
        reason: row.reason || null,
        createdAt: row.created_at || null,
        sourceCaseRef: row.source_case_id ? (refs.get(row.source_case_id) || null) : null,
        // null = could not be read; never shown as zero (Article 16).
        attempts: attempts.ok ? (hits?.attempts || 0) : null,
        lastAttemptAt: attempts.ok ? (hits?.lastAttemptAt || null) : null,
      };
    }),
  };
}

/** Rows whose `column` the new block covers, found by ILIKE and confirmed by the module's matcher. */
async function coveredRows(sb, table, column, block, { ownerAddress, extra } = {}) {
  let query = sb.from(table).select(`id, ${column}`).ilike(column, candidatePattern(block));
  if (extra) query = extra(query);
  const { data, error } = await query.limit(5000);
  if (error) throw error;
  return (data || []).filter(row => matchContactBlock([block], row[column], { ownerAddress }));
}

async function closeSenderCases(sb, block, { caseId, ownerAddress }) {
  const closed = [];
  const warnings = [];
  let rows;
  try {
    const { data, error } = await sb.from('operations_cases')
      .select('id, case_ref, status, source, booking_id, customer_email')
      .eq('source', 'contact_form')
      .in('status', CLOSABLE_STATUSES)
      .is('booking_id', null)
      .limit(1000);
    if (error) throw error;
    rows = data || [];
  } catch (error) {
    console.warn('[owner/contact-blocks] open cases could not be read:', error?.message || error);
    return { closed, warnings: ['Open cases could not be checked. Close this sender\'s cases by hand.'] };
  }
  const targets = rows.filter(row => row.source === 'contact_form'
    && !row.booking_id
    && CLOSABLE_STATUSES.includes(row.status)
    && (row.id === caseId || matchContactBlock([block], row.customer_email, { ownerAddress })));
  for (const row of targets) {
    try {
      await transitionOperationCase(sb, {
        caseId: row.id,
        expectedStatus: row.status,
        targetStatus: 'closed',
        actorType: 'owner',
        actorName: 'Owner',
        note: CLOSE_NOTE,
        confirmed: true,
      });
      closed.push(row.case_ref);
    } catch (error) {
      warnings.push(`${row.case_ref} could not be closed: ${error?.message || 'unknown reason'}.`);
      continue;
    }
    try {
      await appendOperationCaseEvent(sb, {
        caseId: row.id,
        eventType: 'internal_note',
        actorType: 'owner',
        actorName: 'Owner',
        note: `Sender blocked (${block.kind} ${block.value}). Case closed.`,
        metadata: { contactBlockId: block.id },
      });
    } catch (error) {
      console.warn('[owner/contact-blocks] close note not recorded:', error?.message || error);
    }
  }
  return { closed, warnings };
}

/**
 * What a block would reach beyond contact forms: { bookings, easers }, each a
 * count or null when it could not be read. Measured before the block is saved
 * (GET ?target=, shown in the confirm) and again after (POST result).
 */
async function measureImpact(sb, block, { ownerAddress }) {
  const impact = { bookings: null, easers: null };
  try {
    impact.bookings = (await coveredRows(sb, 'bookings', 'customer_email', block, { ownerAddress })).length;
  } catch (error) {
    console.warn('[owner/contact-blocks] bookings check failed:', error?.message || error);
  }
  try {
    impact.easers = (await coveredRows(sb, 'profiles', 'email', block, { ownerAddress, extra: q => q.eq('role', 'assembler') })).length;
  } catch (error) {
    console.warn('[owner/contact-blocks] easer check failed:', error?.message || error);
  }
  return impact;
}

// Exactly what the block does, and no more (Article 16). The block stops
// EMAIL. Dispatch does not read contact_blocks, so a matched Easer is still
// offered jobs by app push and text and can still accept them.
export function impactSentences(block, impact, { existing, ownerAddress } = {}) {
  const warnings = [];
  const subject = block.kind === 'email' ? 'This address' : 'This domain';
  if (impact.bookings == null) warnings.push('Bookings could not be checked for this address.');
  else if (impact.bookings > 0) warnings.push(`${subject} has ${plural(impact.bookings, 'booking')}; booking emails to it will stop.`);
  if (impact.easers == null) warnings.push('Easer accounts could not be checked for this address.');
  else if (impact.easers > 0) {
    warnings.push(`${subject} matches ${plural(impact.easers, 'Easer account')}; every email to ${impact.easers === 1 ? 'that Easer' : 'those Easers'} will stop. Job offers by app and text continue; deactivate the Easer to stop offers.`);
  }
  if (block.kind === 'email' && existing) {
    const covering = matchContactBlock(existing.filter(row => row.id !== block.id), block.value, { ownerAddress });
    if (covering) warnings.push(`Already covered by the ${covering.kind} block ${covering.value}.`);
  }
  return warnings;
}

async function impactWarnings(sb, block, { ownerAddress, existing }) {
  return impactSentences(block, await measureImpact(sb, block, { ownerAddress }), { existing, ownerAddress });
}

async function recordOwnerAction(record, sb, eventType, block) {
  await record(sb, {
    event_type: eventType,
    route: '/api/owner/contact-blocks',
    method: eventType === 'contact_block_removed' ? 'DELETE' : 'POST',
    actor_role: 'owner',
    stage: 'owner_action',
    status_code: 200,
    reason_code: 'owner_action',
    reason_detail: String(block.id),
    mutation_result: 'applied',
    payload: { block_id: String(block.id), kind: block.kind },
  });
}

export function createContactBlocksHandler(dependencies = {}) {
  const supabase = dependencies.getSupabase || getSupabase;
  const ownerAuthorized = dependencies.verifyOwner || verifyOwner;
  const ownerAddress = dependencies.ownerEmail || ownerEmail;
  const record = dependencies.recordOperationalEvents || recordOperationalEvents;

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!ownerAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = supabase();
    const owner = ownerAddress();

    try {
      if (req.method === 'GET') {
        const target = normalizeContactEmail(req.query?.target);
        let rows;
        try {
          rows = await listContactBlocks(sb);
        } catch (error) {
          if (isContactBlocksTableMissing(error)) return res.status(503).json({ error: SETUP_ERROR, setupNeeded: true });
          throw error;
        }
        const body = await describeBlocks(sb, rows);
        if (target) {
          const options = blockOptionsFor(target, { ownerAddress: owner });
          // The same impact the POST reports, measured BEFORE the owner
          // confirms, so the confirm says what the block will stop.
          const impact = {};
          for (const key of ['email', 'domain']) {
            if (!options[key]) continue;
            // matchContactBlock only trusts rows with an id; this one is not saved yet.
            const preview = { id: 'preview', kind: options[key].kind, value: options[key].value };
            impact[key] = impactSentences(preview, await measureImpact(sb, preview, { ownerAddress: owner }), { ownerAddress: owner });
          }
          body.target = {
            email: target,
            options,
            impact,
            blockedBy: matchContactBlock(rows, target, { ownerAddress: owner }),
          };
        }
        return res.status(200).json(body);
      }

      if (req.method === 'POST') {
        const { target, reason, caseId } = req.body || {};
        let existing = null;
        try { existing = await listContactBlocks(sb); } catch { existing = null; }
        const result = await addContactBlock(sb, { target, reason, sourceCaseId: caseId, ownerAddress: owner });
        if (!result.ok) return res.status(result.status).json({ error: result.error, ...(result.setupNeeded ? { setupNeeded: true } : {}) });
        const block = result.block;
        await recordOwnerAction(record, sb, 'contact_block_added', block);
        const cases = await closeSenderCases(sb, block, { caseId: typeof caseId === 'string' ? caseId : null, ownerAddress: owner });
        const warnings = [...cases.warnings, ...await impactWarnings(sb, block, { ownerAddress: owner, existing })];
        const described = await describeBlocks(sb, [block]);
        return res.status(200).json({ ok: true, block: described.blocks[0], closedCases: cases.closed, warnings });
      }

      if (req.method === 'DELETE') {
        const id = (req.body && req.body.id) || req.query?.id;
        const result = await removeContactBlock(sb, id);
        if (!result.ok) return res.status(result.status).json({ error: result.error, ...(result.setupNeeded ? { setupNeeded: true } : {}) });
        await recordOwnerAction(record, sb, 'contact_block_removed', result.removed);
        return res.status(200).json({ ok: true, removed: { id: result.removed.id, kind: result.removed.kind, value: result.removed.value } });
      }

      return res.status(405).json({ error: 'Method not allowed' });
    } catch (error) {
      console.error('[owner/contact-blocks] failed:', error?.message || error);
      if (isContactBlocksTableMissing(error)) return res.status(503).json({ error: SETUP_ERROR, setupNeeded: true });
      return res.status(500).json({ error: 'The block list could not be read or saved just now. Nothing else was changed. Try again.' });
    }
  };
}

export default createContactBlocksHandler();

// The RPCs the per-pro payout route calls, as migration 151 defines them,
// over plain in-memory tables ({ bookings: [], booking_crew: [], payout_ledger: [] }).
// Shared by the fake query builder (scripts/lib/fake-supabase.mjs) and the
// PostgREST stand-in (scripts/lib/owner-crew-harness.mjs). The SQL itself is
// proven against PGlite in scripts/test-crew-payout-route.mjs; these mirror
// the parts the cron depends on, so a cron test fails where the database would.

const fail = (code, message) => ({ data: null, error: { code, message } });
let seq = 0;
const newId = () => `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`;

/** reserve_booking_financial_operation (151): 'partial' only for the per-pro key. */
export function reserveFinancialOperation(args, db) {
  const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
  if (!b) return fail('P0002', 'Booking not found');
  if (Array.isArray(args.p_expected_statuses) && args.p_expected_statuses.length && !args.p_expected_statuses.includes(b.status)) {
    return fail('55P03', 'Booking state changed before financial operation');
  }
  if (args.p_check_assembler_id !== false && (b.assembler_id ?? null) !== (args.p_expected_assembler_id ?? null)) {
    return fail('55P03', 'Booking assignee changed before financial operation');
  }
  if (['payout_manual', 'payout_connect'].includes(args.p_operation_type)) {
    const open = b.payout_status === 'pending'
      || (b.payout_status === 'partial' && args.p_operation_type === 'payout_connect'
        && String(args.p_operation_key).trim() === `payout:crew:${b.id}`);
    if (!open || b.stripe_transfer_id) return fail('55P03', 'Booking payout state changed before payout reservation');
  }
  if (b.financial_operation_key && b.financial_operation_key !== args.p_operation_key) {
    return fail('55P03', 'Another financial operation is already in progress');
  }
  if (!b.financial_operation_key) {
    b.financial_operation_key = args.p_operation_key;
    b.financial_operation_type = args.p_operation_type;
    b.financial_operation_started_at = new Date().toISOString();
  }
  return { data: [{ booking_id: b.id }], error: null };
}

export function releaseFinancialOperation(args, db) {
  const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
  if (!b || b.financial_operation_key !== args.p_operation_key) return { data: false, error: null };
  b.financial_operation_key = null;
  b.financial_operation_type = null;
  b.financial_operation_started_at = null;
  return { data: true, error: null };
}

function recompute(db, bookingId) {
  const rows = (db.booking_crew || []).filter(r => r.booking_id === bookingId && !r.removed_at && r.payout_status !== 'void');
  if (!rows.length) return null;
  const paid = rows.filter(r => r.payout_status === 'paid').length;
  const next = paid === 0 ? 'pending' : paid < rows.length ? 'partial' : 'paid';
  const b = db.bookings.find(r => r.id === bookingId);
  b.payout_status = next;
  b.paid_out_at = next === 'paid' ? (b.paid_out_at || new Date().toISOString()) : null;
  return next;
}

/** record_crew_payout (151, 11 arguments). */
export function recordCrewPayout(args, db) {
  const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
  if (!b) return fail('P0002', 'Booking not found');
  if (b.status !== 'completed') return fail('22000', 'Only completed bookings can be paid out');
  const key = String(args.p_operation_key || '').trim();
  if (!key && b.financial_operation_key) return fail('55P03', 'A payment, cancellation or payout is in progress on this booking.');
  if (key && b.financial_operation_key !== key) return fail('55P03', 'The payout lock on this booking changed. Nothing was recorded.');
  const method = args.p_payout_method || 'manual';
  if (method === 'stripe_connect' && (!key || !String(args.p_transfer_id || '').trim())) {
    return fail('22000', 'A Stripe Connect payout is recorded only by the hourly run, with its transfer.');
  }
  const boost = Number(b.easer_bonus_cents || 0);
  if (args.p_bonus_cents != null && (args.p_bonus_cents < 0 || args.p_bonus_cents > boost)) return fail('22000', 'boost part out of range');
  if (b.stripe_transfer_id) return fail('22000', 'A Stripe transfer already exists for this booking.');
  const isLead = b.assembler_id && args.p_easer_id === b.assembler_id;
  const reimb = Number(b.easer_reimbursement_cents || 0);
  const jobExtra = boost + reimb;
  const bonusPart = args.p_bonus_cents != null ? args.p_bonus_cents : isLead ? boost : 0;
  const leadExtra = bonusPart + reimb;
  db.booking_crew = db.booking_crew || [];
  let row = db.booking_crew.find(r => r.booking_id === b.id && r.easer_id === args.p_easer_id && !r.removed_at);
  if (!row) {
    if (!isLead) return fail('22000', 'That Easer is not on this booking');
    row = { id: newId(), booking_id: b.id, easer_id: args.p_easer_id, role: 'lead', due_cents: args.p_amount_cents - leadExtra, payout_status: 'owed', removed_at: null, transfer_revision: 0, added_by: args.p_recorded_by };
    db.booking_crew.push(row);
  }
  if (row.payout_status === 'paid') return fail('23505', 'Payout already recorded for this Easer on this booking.');
  const amount = row.role === 'lead' ? args.p_amount_cents : (args.p_amount_cents ?? row.due_cents + bonusPart);
  const expected = row.role === 'lead' ? row.due_cents + leadExtra : row.due_cents + bonusPart;
  if (amount !== expected) return fail('22000', `payout must equal ${expected} cents`);
  db.payout_ledger = db.payout_ledger || [];
  if (db.payout_ledger.some(l => l.booking_id === b.id && l.assembler_id === args.p_easer_id)) {
    return fail('23505', 'duplicate key value violates unique constraint idx_payout_ledger_booking_easer_unique');
  }
  const owed = db.booking_crew.filter(r => r.booking_id === b.id && !r.removed_at && r.payout_status !== 'void').reduce((s, r) => s + r.due_cents, 0);
  const total = db.payout_ledger.filter(l => l.booking_id === b.id).reduce((s, l) => s + l.payout_amount, 0) + amount;
  if (total > owed + jobExtra) return fail('22000', 'The pros on this job would be paid more than the job owes. Nothing was recorded.');
  db.payout_ledger.push({ id: newId(), booking_id: b.id, assembler_id: args.p_easer_id, payout_amount: amount, assembler_due: row.due_cents, reimbursement_cents: row.role === 'lead' ? reimb : 0, payout_method: method, payout_notes: args.p_notes, recorded_by: args.p_recorded_by });
  const transferId = String(args.p_transfer_id || '').trim() || null;
  Object.assign(row, {
    payout_status: 'paid',
    paid_at: new Date().toISOString(),
    stripe_transfer_id: transferId || row.stripe_transfer_id || null,
    source_charge_id: String(args.p_source_charge_id || '').trim() || row.source_charge_id || null,
    transfer_created_at: transferId ? (args.p_transfer_created_at || new Date().toISOString()) : row.transfer_created_at || null,
    transfer_status: ['stripe_connect', 'stripe_dashboard'].includes(method) && transferId ? 'transferred' : 'manual',
    transfer_last_error: null,
  });
  const state = recompute(db, b.id);
  return { data: [{ out_booking_id: b.id, out_easer_id: args.p_easer_id, out_payout_amount: amount, out_booking_state: state }], error: null };
}

/** ensure_crew_payout_lead_row (151): the owed lead row of a one-pro job, under the run's lock. */
export function ensureCrewPayoutLeadRow(args, db) {
  const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
  if (!b) return fail('P0002', 'Booking not found');
  const key = String(args.p_operation_key || '').trim();
  if (!key || b.financial_operation_key !== key) return fail('55P03', 'The payout lock on this booking changed. Nothing was written.');
  if (b.status !== 'completed') return fail('22000', 'Only a completed booking gets a lead row here.');
  if (!b.assembler_id) return fail('22000', 'This booking has no lead.');
  if (!['pending', 'partial'].includes(b.payout_status)) return fail('22000', 'payout settled');
  db.booking_crew = db.booking_crew || [];
  const rows = db.booking_crew.filter(r => r.booking_id === b.id);
  if (rows.some(r => r.role === 'helper' && !r.removed_at && r.payout_status !== 'void')) return fail('22000', 'This job has a helper.');
  const mine = rows.find(r => r.easer_id === b.assembler_id);
  if (mine) return mine.role === 'lead' && !mine.removed_at ? { data: [mine], error: null } : fail('22000', 'earlier crew row');
  if (rows.some(r => r.role === 'lead' && !r.removed_at)) return fail('22000', 'Another Easer holds the lead row.');
  if (b.assembler_due == null || b.assembler_due < 0) return fail('22000', 'Cannot determine the lead share');
  const row = {
    id: newId(), booking_id: b.id, easer_id: b.assembler_id, role: 'lead', due_cents: b.assembler_due, fee_pct_snapshot: null,
    funded_from: 'labor_pool', payout_status: 'owed', added_by: 'cron_release_payouts', added_reason: 'Lead row written for a job paid one pro at a time',
    added_at: new Date().toISOString(), removed_at: null, removed_reason: null,
    stripe_transfer_id: null, transfer_status: null, transfer_created_at: null, source_charge_id: null, paid_at: null, transfer_last_error: null, transfer_revision: 0,
  };
  db.booking_crew.push(row);
  return { data: [row], error: null };
}

/** For createFakeSupabase({ rpc }). */
export const crewRouteRpc = {
  reserve_booking_financial_operation: reserveFinancialOperation,
  release_booking_financial_operation: releaseFinancialOperation,
  record_crew_payout: recordCrewPayout,
  ensure_crew_payout_lead_row: ensureCrewPayoutLeadRow,
};

/** For withCrewStandIn(state, rpcs): an error becomes a PostgREST 400. */
export const crewRouteStandInRpcs = Object.fromEntries(Object.entries(crewRouteRpc).map(([name, fn]) => [name, (body, state) => {
  const { data, error } = fn(body, state);
  if (error) return new Response(JSON.stringify({ code: error.code, message: error.message }), { status: 400, headers: { 'content-type': 'application/json' } });
  return data;
}]));

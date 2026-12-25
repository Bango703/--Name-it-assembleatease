// A local PostgreSQL engine (PGlite: no network, no production data) holding
// just enough of the schema for the crew RPCs: bookings, booking_crew with its
// 077 indexes and checks, payout_ledger with its 077 key, recompute_booking_
// payout_status, record_crew_payout and the ledger trigger (077), the lead
// handoff guard (101), and then migration 150.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const read = rel => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function between(text, start, end) {
  const i = text.indexOf(start);
  if (i < 0) throw new Error(`fixture: ${start} not found`);
  const j = text.indexOf(end, i);
  return text.slice(i, j + end.length);
}

export const MIGRATION_150 = 'api/migrations/150_crew_pool_ceiling_and_lead_row.sql';
export const MIGRATION_151 = 'api/migrations/151_crew_payout_route.sql';

// The booking columns reserve_booking_financial_operation (092, then 151)
// reads, for databases that run 151.
const RESERVATION_COLUMNS = `
  ALTER TABLE bookings
    ADD COLUMN time TEXT, ADD COLUMN payment_status TEXT, ADD COLUMN service_call_fee INTEGER,
    ADD COLUMN is_deposit BOOLEAN, ADD COLUMN deposit_amount INTEGER, ADD COLUMN cancellation_fee INTEGER,
    ADD COLUMN stripe_customer_id TEXT, ADD COLUMN stripe_payment_intent_id TEXT, ADD COLUMN stripe_deposit_intent_id TEXT,
    ADD COLUMN stripe_balance_payment_intent_id TEXT, ADD COLUMN stripe_balance_amount_captured INTEGER,
    ADD COLUMN payout_mode_snapshot TEXT, ADD COLUMN payout_review_status TEXT, ADD COLUMN payout_reviewed_at TIMESTAMPTZ,
    ADD COLUMN payout_reviewed_by TEXT, ADD COLUMN payout_review_notes TEXT, ADD COLUMN evidence_requested_at TIMESTAMPTZ,
    ADD COLUMN job_started_at TIMESTAMPTZ, ADD COLUMN damage_review_status TEXT DEFAULT 'not_required',
    ADD COLUMN damage_claim_opened_at TIMESTAMPTZ, ADD COLUMN damage_reviewed_at TIMESTAMPTZ, ADD COLUMN damage_reviewed_by TEXT,
    ADD COLUMN damage_review_notes TEXT, ADD COLUMN cancellation_easer_payout_status TEXT, ADD COLUMN cancellation_easer_due_cents INTEGER,
    ADD COLUMN assemblecash_redeemed_cents INTEGER, ADD COLUMN reschedule_count INTEGER, ADD COLUMN rescheduled_at TIMESTAMPTZ,
    ADD COLUMN easer_fee_snapshot_easer_id UUID, ADD COLUMN financial_operation_type TEXT,
    ADD COLUMN financial_operation_started_at TIMESTAMPTZ, ADD COLUMN financial_reconciliation_required_at TIMESTAMPTZ,
    ADD COLUMN stripe_transfer_created_at TIMESTAMPTZ;
  CREATE TABLE booking_evidence (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), booking_id UUID, evidence_type TEXT,
    uploaded_by UUID, uploaded_on_behalf_of UUID, created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE booking_change_orders (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), booking_id UUID NOT NULL, status TEXT NOT NULL,
    stripe_payment_intent_id TEXT, captured_amount_cents INTEGER, captured_at TIMESTAMPTZ);
`;

/**
 * with151: also the booking columns, tables and data the 151 migration reads,
 * then migration 151. beforeMigration151 runs between 150 and 151 (rows the
 * backfill should see).
 */
export async function crewDb({ beforeMigration = '', with151 = false, beforeMigration151 = '' } = {}) {
  const db = new PGlite();
  const m077 = read('api/migrations/077_booking_crew.sql');
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE platform_schema_state (migration_number INTEGER PRIMARY KEY, migration_name TEXT);
    CREATE TABLE bookings (
      id UUID PRIMARY KEY,
      status TEXT NOT NULL,
      assembler_id UUID,
      financial_operation_key TEXT,
      easer_fee_pct_snapshot INTEGER,
      easer_estimated_due_snapshot INTEGER,
      payout_status TEXT,
      paid_out_at TIMESTAMPTZ,
      ref TEXT, service TEXT, date DATE,
      amount_charged INTEGER, total_price NUMERIC, refund_amount INTEGER, tax_amount INTEGER, stripe_fee INTEGER,
      assembler_due INTEGER, easer_bonus_cents INTEGER NOT NULL DEFAULT 0, easer_reimbursement_cents INTEGER NOT NULL DEFAULT 0,
      stripe_transfer_id TEXT, payout_amount INTEGER, platform_revenue INTEGER
    );
    CREATE TABLE profiles (id UUID PRIMARY KEY, full_name TEXT, tier TEXT);
    CREATE TABLE payout_ledger (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      booking_ref TEXT, assembler_id UUID NOT NULL, assembler_name TEXT, assembler_tier TEXT,
      service TEXT, booking_date TEXT, amount_charged INTEGER NOT NULL DEFAULT 0,
      assembler_due INTEGER NOT NULL DEFAULT 0, payout_amount INTEGER NOT NULL,
      platform_revenue INTEGER NOT NULL, payout_notes TEXT, recorded_by TEXT NOT NULL DEFAULT 'owner',
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), payout_method TEXT DEFAULT 'manual',
      reimbursement_cents INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX idx_payout_ledger_booking_easer_unique ON payout_ledger (booking_id, assembler_id);
    CREATE TABLE booking_crew (
      id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
      booking_id       UUID        NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      easer_id         UUID        NOT NULL,
      role             TEXT        NOT NULL CHECK (role IN ('lead', 'helper')),
      due_cents        INTEGER     NOT NULL CHECK (due_cents >= 0),
      fee_pct_snapshot INTEGER     CHECK (fee_pct_snapshot IS NULL OR fee_pct_snapshot BETWEEN 10 AND 30),
      funded_from      TEXT        NOT NULL DEFAULT 'labor_pool'
                         CHECK (funded_from IN ('labor_pool', 'platform_margin', 'change_order')),
      payout_status    TEXT        NOT NULL DEFAULT 'owed' CHECK (payout_status IN ('owed', 'paid', 'void')),
      added_by         TEXT        NOT NULL DEFAULT 'owner',
      added_reason     TEXT,
      added_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_at       TIMESTAMPTZ,
      removed_reason   TEXT,
      CHECK (removed_at IS NULL OR removed_reason IS NOT NULL)
    );
    CREATE UNIQUE INDEX idx_booking_crew_unique_person ON booking_crew (booking_id, easer_id);
    CREATE UNIQUE INDEX idx_booking_crew_one_active_lead ON booking_crew (booking_id) WHERE role = 'lead' AND removed_at IS NULL;
    ${between(m077, 'CREATE OR REPLACE FUNCTION public.recompute_booking_payout_status', '$fn$;')}
    ${between(m077, 'CREATE OR REPLACE FUNCTION public.record_crew_payout', '$fn$;')}
    ${between(m077, 'CREATE OR REPLACE FUNCTION public.sync_lead_crew_payout', 'FOR EACH ROW EXECUTE FUNCTION public.sync_lead_crew_payout();')}
  `);
  await db.exec(read('api/migrations/101_guard_crew_assignment_handoff.sql'));
  if (with151) await db.exec(RESERVATION_COLUMNS);
  if (beforeMigration) await db.exec(beforeMigration);
  await db.exec(read(MIGRATION_150));
  if (with151) {
    if (beforeMigration151) await db.exec(beforeMigration151);
    await db.exec(read(MIGRATION_151));
  }
  return db;
}

export const ids = {
  booking: (n = 1) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  lead: '11111111-1111-4111-8111-111111111111',
  helper: '22222222-2222-4222-8222-222222222222',
  helper2: '33333333-3333-4333-8333-333333333333',
};

/** Call add_booking_crew_member; resolves to the result row or rejects with the database error. */
export async function addCrew(db, { bookingId, easerId, funding = 'labor_pool', allocations, poolCents }) {
  const { rows } = await db.query(
    'SELECT * FROM public.add_booking_crew_member($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)',
    [bookingId, easerId, 'helper', funding, JSON.stringify(allocations), poolCents, 30, 'owner', 'test'],
  );
  return rows[0];
}

/** Call record_crew_payout; resolves to the result row or rejects with the database error. */
export async function recordCrewPayoutSql(db, { bookingId, easerId, amountCents, notes = 'ACH 1', method = 'manual' }) {
  const { rows } = await db.query(
    'SELECT * FROM public.record_crew_payout($1, $2, $3, $4, $5, $6)',
    [bookingId, easerId, amountCents, notes, 'owner', method],
  );
  return rows[0];
}

export async function crewRows(db, bookingId, { includeRemoved = false } = {}) {
  const { rows } = await db.query(
    `SELECT easer_id, role, due_cents, funded_from, payout_status, removed_at, added_by FROM booking_crew WHERE booking_id = $1 ${includeRemoved ? '' : 'AND removed_at IS NULL'} ORDER BY role, easer_id`,
    [bookingId],
  );
  return rows;
}

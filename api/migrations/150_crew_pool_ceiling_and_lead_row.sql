-- ============================================================
-- Migration 150: crew pay can never exceed the pool, and the lead always has a row
--
-- Three faults in add_booking_crew_member (last defined in 131), one in
-- remove_booking_crew_member (078), and record_crew_payout (077) brought up
-- to the manual payout's rules before its first caller:
--
-- 1. The pool ceiling only bound when funded_from = 'labor_pool'. A helper
--    marked 'change_order' could be given any amount, with nothing checking it
--    against the money the customer approved. The ceiling now binds for every
--    funding source. p_pool_cents is the pool INCLUDING authorized and captured
--    change orders (api/booking/_crew.js laborPoolCents); the handler decides
--    funded_from (change_order when the allocations exceed the base pool).
-- 2. A lead row exists only where one was written (077 backfilled the bookings
--    assigned at the time). On any later booking the first helper found zero
--    crew rows, so the count check accepted one allocation and the lead was
--    never named: the helper's pay was recorded, the lead's was not. When there
--    is no active lead row and assembler_id is set, the RPC now writes the lead
--    row first, from the allocation for assembler_id, which must be present.
-- 3. A helper could be added while completion, a cancellation or a payout held
--    the booking's financial reservation, or after the job was completed.
--    Completion divides the pool by the crew it reads, so both are refused.
-- 4. remove_booking_crew_member ignored the booking's state, and removing the
--    last helper left a lone lead row that blocks every later reassignment
--    (trigger 101). Removal is refused on a completed booking or during a
--    financial operation, and the lead row is closed when the last helper
--    leaves (an unpaid lead row only; the lead is then paid from the booking).
-- 5. Open jobs that already have a helper and no lead row get one now. Completed
--    ones are listed by the verification query at the end, not changed; the
--    owner records the lead from the crew panel, which writes the row (6).
-- 6. record_crew_payout (077) had no caller. The owner's "Record payout for
--    this pro" (api/owner/_crew-payout.js) now calls it, so it is brought up
--    to record_booking_payout's rules: the lead's row is written when it is
--    missing, the lead's amount is bounded by what the booking owes them, the
--    reimbursement is stored on the ledger row (never 1099 pay), platform
--    revenue nets out tax and the Stripe fee, and the booking's payout_amount
--    and platform_revenue are written once every pro is recorded.
--
-- Signatures are unchanged, so no caller changes shape. The add function is
-- copied from 131 with only the changes above; the remove function from 078;
-- record_crew_payout from 077. Before running in production, compare all
-- three with pg_get_functiondef so no change made outside this folder is lost.
--
-- No table, column or CHECK constraint is added or changed.
--
-- Safe before the code, and the code works before this migration:
-- api/owner/crew.js sends the lead's allocation either way. Before 150 the
-- RPC refuses that allocation set ("Allocations must cover all 0 existing
-- crew member(s)..."), and the handler turns that into a stated refusal
-- (MIGRATION_150_REQUIRED) instead of writing a helper with no lead row.
-- "Record payout for this pro" reads platform_schema_state and refuses, with
-- that same code, until this migration is recorded there.
--
-- Rollback: re-run the add_booking_crew_member definition from 131, the
-- remove_booking_crew_member definition from 078 and the record_crew_payout
-- definition from 077, then
-- DELETE FROM public.platform_schema_state WHERE migration_number = 150;
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.add_booking_crew_member(
  p_booking_id   UUID,
  p_easer_id     UUID,
  p_role         TEXT,
  p_funded_from  TEXT,
  p_allocations  JSONB,
  p_pool_cents   INTEGER,
  p_fee_pct      INTEGER DEFAULT NULL,
  p_added_by     TEXT    DEFAULT 'owner',
  p_reason       TEXT    DEFAULT NULL
)
RETURNS TABLE (
  out_crew_id      UUID,
  out_headcount    INTEGER,
  out_total_due    INTEGER,
  out_pool_cents   INTEGER
)
LANGUAGE plpgsql
AS $fn$
DECLARE
  booking_row   public.bookings%ROWTYPE;
  alloc         JSONB;
  alloc_total   INTEGER := 0;
  alloc_count   INTEGER := 0;
  active_count  INTEGER;
  new_crew_id   UUID;
  touched       INTEGER;
  lead_due      INTEGER;
  lead_old      public.booking_crew%ROWTYPE;
BEGIN
  IF p_role NOT IN ('lead', 'helper') THEN
    RAISE EXCEPTION 'role must be lead or helper' USING ERRCODE = '22000';
  END IF;
  IF p_funded_from NOT IN ('labor_pool', 'platform_margin', 'change_order') THEN
    RAISE EXCEPTION 'funded_from must be labor_pool, platform_margin or change_order' USING ERRCODE = '22000';
  END IF;

  -- Lock the booking first, then the crew, so two concurrent adds serialise
  -- rather than both reading the same pool and both spending it.
  SELECT * INTO booking_row FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  IF booking_row.status IN ('cancelled', 'declined', 'refunded') THEN
    RAISE EXCEPTION 'This booking is %. Nobody can be added to it.', booking_row.status
      USING ERRCODE = '22000';
  END IF;

  IF booking_row.status = 'completed' THEN
    RAISE EXCEPTION 'This job is completed. Crew and pay splits are locked once the work is done.'
      USING ERRCODE = '22000';
  END IF;

  IF booking_row.financial_operation_key IS NOT NULL THEN
    RAISE EXCEPTION 'A payment, cancellation or payout is in progress on this booking. Try again when it finishes.'
      USING ERRCODE = '55P03';
  END IF;

  IF booking_row.assembler_id IS NULL THEN
    RAISE EXCEPTION 'Assign a lead Easer before adding anyone else to this job.' USING ERRCODE = '22000';
  END IF;

  IF p_easer_id = booking_row.assembler_id THEN
    RAISE EXCEPTION 'That Easer is already on this booking' USING ERRCODE = '23505';
  END IF;

  PERFORM 1 FROM public.booking_crew
   WHERE booking_id = p_booking_id
     FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.booking_crew
     WHERE booking_id = p_booking_id AND easer_id = p_easer_id AND removed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'That Easer is already on this booking' USING ERRCODE = '23505';
  END IF;

  -- ── Validate the proposed allocation against the real pool ────────────────
  FOR alloc IN SELECT * FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb))
  LOOP
    IF (alloc->>'due_cents')::INTEGER < 0 THEN
      RAISE EXCEPTION 'An allocation cannot be negative' USING ERRCODE = '22000';
    END IF;
    alloc_total := alloc_total + (alloc->>'due_cents')::INTEGER;
    alloc_count := alloc_count + 1;
  END LOOP;

  -- The ceiling binds for EVERY funding source. p_pool_cents already includes
  -- authorized and captured change orders, so change-order funding is bounded
  -- by what the customer approved, never by nothing.
  IF alloc_total > COALESCE(p_pool_cents, 0) THEN
    RAISE EXCEPTION 'Allocations total % exceed the labor pool of %. The job cannot pay out more than it collected.',
      alloc_total, COALESCE(p_pool_cents, 0) USING ERRCODE = '22000';
  END IF;

  -- ── The lead's row, written once, when the first helper joins ─────────────
  IF NOT EXISTS (
    SELECT 1 FROM public.booking_crew
     WHERE booking_id = p_booking_id AND role = 'lead' AND removed_at IS NULL
  ) THEN
    SELECT (a->>'due_cents')::INTEGER INTO lead_due
      FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb)) a
     WHERE a->>'easer_id' = booking_row.assembler_id::text
     LIMIT 1;
    IF lead_due IS NULL THEN
      RAISE EXCEPTION 'Allocations must include the lead Easer.' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO lead_old
      FROM public.booking_crew
     WHERE booking_id = p_booking_id AND easer_id = booking_row.assembler_id;

    IF FOUND THEN
      -- One row per person per booking (077 unique index): an earlier row for
      -- this lead is reopened rather than duplicated. A paid row is settled
      -- money and is never reopened.
      IF lead_old.payout_status = 'paid' THEN
        RAISE EXCEPTION 'The lead Easer has already been paid for this job, so it cannot be re-split.'
          USING ERRCODE = '22000';
      END IF;
      UPDATE public.booking_crew
         SET role = 'lead', due_cents = lead_due, payout_status = 'owed',
             funded_from = 'labor_pool', removed_at = NULL, removed_reason = NULL,
             added_by = COALESCE(p_added_by, 'owner'),
             added_reason = 'Lead row written when a helper joined'
       WHERE id = lead_old.id;
    ELSE
      INSERT INTO public.booking_crew (
        booking_id, easer_id, role, due_cents, fee_pct_snapshot,
        funded_from, payout_status, added_by, added_reason
      ) VALUES (
        p_booking_id, booking_row.assembler_id, 'lead', lead_due,
        CASE WHEN booking_row.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN booking_row.easer_fee_pct_snapshot ELSE NULL END,
        'labor_pool', 'owed', COALESCE(p_added_by, 'owner'), 'Lead row written when a helper joined'
      );
    END IF;
  END IF;

  SELECT COUNT(*) INTO active_count
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND removed_at IS NULL AND payout_status <> 'void';

  -- Every existing member plus the new one must be named. A partial set would
  -- silently leave somebody on a stale amount.
  IF alloc_count <> active_count + 1 THEN
    RAISE EXCEPTION 'Allocations must cover all % existing crew member(s) plus the new one; got %',
      active_count, alloc_count USING ERRCODE = '22000';
  END IF;

  -- ── Apply ─────────────────────────────────────────────────────────────────
  INSERT INTO public.booking_crew (
    booking_id, easer_id, role, due_cents, fee_pct_snapshot,
    funded_from, payout_status, added_by, added_reason
  ) VALUES (
    p_booking_id, p_easer_id, p_role,
    COALESCE((
      SELECT (a->>'due_cents')::INTEGER
        FROM jsonb_array_elements(p_allocations) a
       WHERE a->>'easer_id' = p_easer_id::text
       LIMIT 1
    ), 0),
    CASE WHEN p_fee_pct BETWEEN 10 AND 30 THEN p_fee_pct ELSE NULL END,
    p_funded_from, 'owed', COALESCE(p_added_by, 'owner'), p_reason
  )
  RETURNING id INTO new_crew_id;

  -- Rewrite what everyone else is owed, in the same transaction. A person whose
  -- payout is already recorded is NOT rewritten: their money is settled, and
  -- silently restating a paid amount would put the ledger and the crew table into
  -- disagreement.
  FOR alloc IN SELECT * FROM jsonb_array_elements(p_allocations)
  LOOP
    CONTINUE WHEN (alloc->>'easer_id') = p_easer_id::text;
    UPDATE public.booking_crew
       SET due_cents = (alloc->>'due_cents')::INTEGER
     WHERE booking_id    = p_booking_id
       AND easer_id      = (alloc->>'easer_id')::UUID
       AND removed_at   IS NULL
       AND payout_status = 'owed';
  END LOOP;

  SELECT COUNT(*), COALESCE(SUM(due_cents), 0)
    INTO touched, alloc_total
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND removed_at IS NULL AND payout_status <> 'void';

  -- Rewrites cannot lift the total past the pool either.
  IF alloc_total > COALESCE(p_pool_cents, 0) THEN
    RAISE EXCEPTION 'Crew pay of % would exceed the labor pool of %. Nothing was changed.',
      alloc_total, COALESCE(p_pool_cents, 0) USING ERRCODE = '22000';
  END IF;

  PERFORM public.recompute_booking_payout_status(p_booking_id);

  RETURN QUERY SELECT new_crew_id, touched, alloc_total, COALESCE(p_pool_cents, 0);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.remove_booking_crew_member(
  p_booking_id UUID,
  p_easer_id   UUID,
  p_reason     TEXT
)
RETURNS TABLE (
  out_freed_cents INTEGER,
  out_headcount   INTEGER
)
LANGUAGE plpgsql
AS $fn$
DECLARE
  booking_row public.bookings%ROWTYPE;
  crew_row    public.booking_crew%ROWTYPE;
  remaining   INTEGER;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'A removal reason is required' USING ERRCODE = '22000';
  END IF;

  -- Same lock order as add_booking_crew_member: booking, then crew.
  SELECT * INTO booking_row FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  IF booking_row.status = 'completed' THEN
    RAISE EXCEPTION 'This job is completed. Crew and pay splits are locked once the work is done.'
      USING ERRCODE = '22000';
  END IF;

  IF booking_row.financial_operation_key IS NOT NULL THEN
    RAISE EXCEPTION 'A payment, cancellation or payout is in progress on this booking. Try again when it finishes.'
      USING ERRCODE = '55P03';
  END IF;

  SELECT * INTO crew_row
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND easer_id = p_easer_id AND removed_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That Easer is not on this booking' USING ERRCODE = '22000';
  END IF;

  IF crew_row.role = 'lead' THEN
    RAISE EXCEPTION 'The lead cannot be removed here — reassign or release the booking instead.'
      USING ERRCODE = '22000';
  END IF;

  IF crew_row.payout_status = 'paid' THEN
    RAISE EXCEPTION 'That Easer has already been paid for this job. Use a refund or adjustment instead of removal.'
      USING ERRCODE = '22000';
  END IF;

  UPDATE public.booking_crew
     SET removed_at = NOW(), removed_reason = p_reason
   WHERE id = crew_row.id;

  -- The last helper is gone: close the lead's unpaid row so the booking reads
  -- as a one-person job again (the lead is paid from the booking) and trigger
  -- 101 no longer blocks a reassignment.
  IF NOT EXISTS (
    SELECT 1 FROM public.booking_crew
     WHERE booking_id = p_booking_id AND role = 'helper' AND removed_at IS NULL
  ) THEN
    UPDATE public.booking_crew
       SET removed_at = NOW(), removed_reason = 'No helpers left on the job'
     WHERE booking_id = p_booking_id
       AND role = 'lead'
       AND removed_at IS NULL
       AND payout_status = 'owed';
  END IF;

  SELECT COUNT(*) INTO remaining
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND removed_at IS NULL AND payout_status <> 'void';

  PERFORM public.recompute_booking_payout_status(p_booking_id);

  RETURN QUERY SELECT crew_row.due_cents, remaining;
END;
$fn$;

-- ── record_crew_payout: one pro at a time, with the booking's own truth ─────
-- Copied from 077 with these changes:
--   a. The lead may have no crew row (a one-pro job held because its pay is
--      larger than its source charge, or a crew job whose lead row was never
--      written). The lead's row is then written here, from the share the
--      server computed (p_amount_cents less the booking's job boost and
--      reimbursement), and paid in the same transaction.
--   b. The lead's amount can never exceed what the booking owes the lead
--      (assembler_due + easer_bonus_cents + easer_reimbursement_cents), and
--      must match the lead's row; a helper's amount must equal their row.
--   c. The lead's ledger row carries the reimbursement (reimbursement_cents),
--      so the contractor tax report never counts it as pay.
--   d. platform_revenue uses the record_booking_payout formula (net captured
--      less tax, Stripe fee and every pro's pay), on the lead's row only.
--   e. When the last pro is recorded, bookings.payout_amount and
--      bookings.platform_revenue are written, as record_booking_payout does.
--   f. Refused while a financial operation holds the booking, or when a
--      Stripe transfer already exists for the booking.
CREATE OR REPLACE FUNCTION public.record_crew_payout(
  p_booking_id    UUID,
  p_easer_id      UUID,
  p_amount_cents  INTEGER DEFAULT NULL,
  p_notes         TEXT    DEFAULT NULL,
  p_recorded_by   TEXT    DEFAULT 'owner',
  p_payout_method TEXT    DEFAULT 'manual'
)
RETURNS TABLE (
  out_booking_id    UUID,
  out_easer_id      UUID,
  out_payout_amount INTEGER,
  out_booking_state TEXT
)
LANGUAGE plpgsql
AS $fn$
DECLARE
  booking_row    public.bookings%ROWTYPE;
  crew_row       public.booking_crew%ROWTYPE;
  easer_row      public.profiles%ROWTYPE;
  is_lead        BOOLEAN;
  amount_cents   INTEGER;
  lead_extra     INTEGER;
  lead_share     INTEGER;
  reimbursement  INTEGER := 0;
  charged        INTEGER;
  net_captured   INTEGER;
  remaining_tax  INTEGER;
  stripe_fee     INTEGER;
  crew_owed      INTEGER;
  platform_rev   INTEGER;
  new_status     TEXT;
BEGIN
  SELECT * INTO booking_row FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  IF booking_row.status <> 'completed' THEN
    RAISE EXCEPTION 'Only completed bookings can be paid out. Current status: %', booking_row.status
      USING ERRCODE = '22000';
  END IF;

  IF booking_row.financial_operation_key IS NOT NULL THEN
    RAISE EXCEPTION 'A payment, cancellation or payout is in progress on this booking. Try again when it finishes.'
      USING ERRCODE = '55P03';
  END IF;

  IF booking_row.stripe_transfer_id IS NOT NULL THEN
    RAISE EXCEPTION 'A Stripe transfer already exists for this booking. Reconcile it in Stripe instead.'
      USING ERRCODE = '22000';
  END IF;

  is_lead := booking_row.assembler_id IS NOT NULL AND p_easer_id = booking_row.assembler_id;
  lead_extra := COALESCE(booking_row.easer_bonus_cents, 0) + COALESCE(booking_row.easer_reimbursement_cents, 0);

  SELECT * INTO crew_row
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND easer_id = p_easer_id AND removed_at IS NULL
     FOR UPDATE;

  IF NOT FOUND THEN
    IF NOT is_lead THEN
      RAISE EXCEPTION 'That Easer is not on this booking' USING ERRCODE = '22000';
    END IF;
    lead_share := COALESCE(p_amount_cents, 0) - lead_extra;
    IF p_amount_cents IS NULL OR lead_share < 0 THEN
      RAISE EXCEPTION 'Cannot determine the lead''s share on this booking' USING ERRCODE = '22000';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.booking_crew
       WHERE booking_id = p_booking_id AND role = 'lead' AND removed_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Another Easer holds the lead row on this booking. Nothing was recorded.'
        USING ERRCODE = '22000';
    END IF;

    -- One row per person per booking (077 unique index): an earlier row is
    -- reopened as the lead's, never duplicated. A paid row is settled money.
    SELECT * INTO crew_row
      FROM public.booking_crew
     WHERE booking_id = p_booking_id AND easer_id = p_easer_id
       FOR UPDATE;
    IF FOUND THEN
      IF crew_row.payout_status = 'paid' THEN
        RAISE EXCEPTION 'Payout already recorded for this Easer on this booking.' USING ERRCODE = '23505';
      END IF;
      UPDATE public.booking_crew
         SET role = 'lead', due_cents = lead_share, payout_status = 'owed',
             removed_at = NULL, removed_reason = NULL,
             added_by = COALESCE(p_recorded_by, 'owner'),
             added_reason = 'Lead row written when the lead was paid'
       WHERE id = crew_row.id
      RETURNING * INTO crew_row;
    ELSE
      INSERT INTO public.booking_crew (
        booking_id, easer_id, role, due_cents, fee_pct_snapshot,
        funded_from, payout_status, added_by, added_reason
      ) VALUES (
        p_booking_id, p_easer_id, 'lead', lead_share,
        CASE WHEN booking_row.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN booking_row.easer_fee_pct_snapshot ELSE NULL END,
        'labor_pool', 'owed', COALESCE(p_recorded_by, 'owner'), 'Lead row written when the lead was paid'
      )
      RETURNING * INTO crew_row;
    END IF;
  END IF;

  IF crew_row.payout_status = 'paid' THEN
    RAISE EXCEPTION 'Payout already recorded for this Easer on this booking.' USING ERRCODE = '23505';
  END IF;

  IF crew_row.role = 'lead' THEN
    IF NOT is_lead THEN
      RAISE EXCEPTION 'That Easer is no longer the lead on this booking. Nothing was recorded.' USING ERRCODE = '22000';
    END IF;
    amount_cents := p_amount_cents;
    IF amount_cents IS NULL OR amount_cents <> crew_row.due_cents + lead_extra THEN
      RAISE EXCEPTION 'The lead''s payout must equal their crew row plus the job boost and reimbursement (% cents)',
        crew_row.due_cents + lead_extra USING ERRCODE = '22000';
    END IF;
    IF amount_cents > COALESCE(booking_row.assembler_due, 0) + lead_extra THEN
      RAISE EXCEPTION 'The lead''s payout of % cents is more than the booking owes them (% cents)',
        amount_cents, COALESCE(booking_row.assembler_due, 0) + lead_extra USING ERRCODE = '22000';
    END IF;
    reimbursement := COALESCE(booking_row.easer_reimbursement_cents, 0);
  ELSE
    amount_cents := COALESCE(p_amount_cents, crew_row.due_cents);
    IF amount_cents <> crew_row.due_cents THEN
      RAISE EXCEPTION 'A helper''s payout must equal their crew row (% cents)', crew_row.due_cents
        USING ERRCODE = '22000';
    END IF;
  END IF;

  IF amount_cents IS NULL OR amount_cents <= 0 THEN
    RAISE EXCEPTION 'Cannot determine payout amount for this crew member' USING ERRCODE = '22000';
  END IF;

  SELECT * INTO easer_row FROM public.profiles WHERE id = p_easer_id;

  -- The record_booking_payout formula, over every pro on the job. Computed
  -- from what each pro is owed, not from what has been paid so far, so the
  -- order the pros are recorded in never changes it.
  charged := COALESCE(booking_row.amount_charged, booking_row.total_price::INTEGER, 0);
  net_captured := GREATEST(0, charged - COALESCE(booking_row.refund_amount, 0));
  remaining_tax := CASE
    WHEN charged <= 0 THEN 0
    ELSE ROUND(COALESCE(booking_row.tax_amount, 0)::NUMERIC * net_captured / charged)::INTEGER
  END;
  stripe_fee := COALESCE(
    booking_row.stripe_fee,
    CASE WHEN net_captured > 0 THEN ROUND(net_captured * 0.029)::INTEGER + 30 ELSE 0 END
  );
  SELECT COALESCE(SUM(due_cents), 0) INTO crew_owed
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND removed_at IS NULL AND payout_status <> 'void';
  platform_rev := net_captured - remaining_tax - stripe_fee - (crew_owed + lead_extra);

  INSERT INTO public.payout_ledger (
    booking_id, booking_ref, assembler_id, assembler_name, assembler_tier,
    service, booking_date, amount_charged, assembler_due, payout_amount,
    platform_revenue, payout_notes, recorded_by, payout_method, reimbursement_cents
  ) VALUES (
    booking_row.id, booking_row.ref, p_easer_id,
    COALESCE(easer_row.full_name, 'Easer'), easer_row.tier,
    booking_row.service, booking_row.date::text,
    charged, crew_row.due_cents, amount_cents,
    -- Platform revenue is a booking-level fact, not a per-person one. It is
    -- attributed to the lead only, so SUM(platform_revenue) per booking is
    -- right and a helper row never claims it a second time.
    CASE WHEN crew_row.role = 'lead' THEN platform_rev ELSE 0 END,
    p_notes, COALESCE(p_recorded_by, 'owner'), COALESCE(p_payout_method, 'manual'),
    reimbursement
  );

  UPDATE public.booking_crew SET payout_status = 'paid' WHERE id = crew_row.id;

  new_status := public.recompute_booking_payout_status(p_booking_id);

  IF new_status = 'paid' THEN
    UPDATE public.bookings
       SET payout_amount = (SELECT COALESCE(SUM(l.payout_amount), 0) FROM public.payout_ledger l WHERE l.booking_id = p_booking_id),
           platform_revenue = (SELECT COALESCE(SUM(l.platform_revenue), 0) FROM public.payout_ledger l WHERE l.booking_id = p_booking_id)
     WHERE id = p_booking_id;
  END IF;

  RETURN QUERY SELECT booking_row.id, p_easer_id, amount_cents, new_status;
END;
$fn$;

-- ── Lead rows for open jobs that took a helper before this migration ────────
-- The due is the lead's estimate less the helpers'; completion rewrites it to
-- the pool less the helpers (api/booking/_completion-split.js).
INSERT INTO public.booking_crew (
  booking_id, easer_id, role, due_cents, fee_pct_snapshot,
  funded_from, payout_status, added_by, added_reason
)
SELECT b.id, b.assembler_id, 'lead',
       GREATEST(0, COALESCE(b.easer_estimated_due_snapshot, 0) - h.helper_due)::INTEGER,
       CASE WHEN b.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN b.easer_fee_pct_snapshot ELSE NULL END,
       'labor_pool', 'owed', 'migration_150', 'Lead row written for a job that already had a helper'
  FROM public.bookings b
  JOIN (
    SELECT booking_id, SUM(due_cents) AS helper_due
      FROM public.booking_crew
     WHERE role = 'helper' AND removed_at IS NULL AND payout_status <> 'void'
     GROUP BY booking_id
  ) h ON h.booking_id = b.id
 WHERE b.assembler_id IS NOT NULL
   AND b.status IN ('confirmed', 'en_route', 'arrived', 'in_progress')
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.role = 'lead' AND c.removed_at IS NULL)
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.easer_id = b.assembler_id)
ON CONFLICT DO NOTHING;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (150, 'crew_pool_ceiling_and_lead_row')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ── Verification ────────────────────────────────────────────────────────────
-- Completed jobs with a helper but no lead row were completed before this
-- change, when the lead was paid the whole pool. They are not changed here.
-- Run after applying; each row needs the owner's review before any payout:
-- SELECT b.ref, b.status, b.assembler_due, b.payout_status
--   FROM public.bookings b
--  WHERE EXISTS (SELECT 1 FROM public.booking_crew c WHERE c.booking_id = b.id AND c.role = 'helper' AND c.removed_at IS NULL)
--    AND NOT EXISTS (SELECT 1 FROM public.booking_crew c WHERE c.booking_id = b.id AND c.role = 'lead' AND c.removed_at IS NULL);

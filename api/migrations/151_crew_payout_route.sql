-- ============================================================
-- Migration 151: each pro on a job is paid on their own (P0 CREW-PAYOUT-ROUTE)
--
-- Before this, both payout paths paid ONE person, bookings.assembler_id, the
-- amount on the booking. A job with a helper, or a one-pro job whose pay was
-- larger than its own card charge (extra work charged separately), was held
-- for the owner to pay by hand (PR-0a, api/booking/_payout-route-hold.js).
-- This migration lets the hourly Connect run send one transfer per pro, drawn
-- from a charge with room left (api/booking/_crew-payout-route.js), and record
-- each one on its own ledger row.
--
-- 1. booking_crew gets each pro's own payout facts: stripe_transfer_id (one id,
--    or two joined by a comma when the pay was split across two charges),
--    transfer_status (CHECK below), transfer_created_at, source_charge_id,
--    paid_at, transfer_last_error (the reason this pro is waiting) and
--    transfer_revision (the idempotency-key revision after Stripe definitively
--    refused a transfer, as bookings.connect_transfer_revision does for one
--    payee, migration 141).
-- 2. reserve_booking_financial_operation (last defined in 092) lets the per-pro
--    route, and only it, reserve a crew job that is 'partial' (some pros paid).
--    Copied from 092 with that one change.
-- 3. record_crew_payout (last defined in 150) takes the pro's part of the job
--    boost (p_bonus_cents, split by the server), and for the hourly run its
--    lock key and the Stripe transfer(s). It refuses while any other operation
--    holds the booking, refuses a 'stripe_connect' record without a transfer,
--    and refuses when every pro together would be paid more than the crew rows
--    plus the boost and reimbursement. It writes the pro's transfer facts and
--    paid_at on their crew row. Without the new arguments it behaves as 150.
--    The old signature is dropped first so PostgREST never sees two. A pro's
--    row reads 'transferred' only with a transfer id (the hourly run's, or one
--    the owner entered that Stripe confirmed); any other record is 'manual'.
-- 3b. ensure_crew_payout_lead_row: under the hourly run's lock, writes the
--    owed lead row of a completed one-pro job the per-pro route pays (its pay
--    is larger than its own charge), so that pro's waiting state, refusal and
--    key revision have a row to live on. Never on a job with a helper (the
--    owner checks that split), never on an open job (trigger 101).
-- 4. Lead rows, written deterministically from assembler_id and the booking's
--    due (assembler_due, else the accepted estimate):
--      - every COMPLETED booking whose payout is settled (paid or transferred)
--        and has no lead row, written as paid;
--      - every completed Connect booking still owed with no lead row whose pay
--        is larger than its own charge because a change order was charged
--        separately (the one-pro jobs the per-pro route takes), written owed;
--      - an existing lead row left 'owed' on a booking with no helper whose
--        payout is settled is marked paid (077 rows the one-payee Connect
--        transfer never updated).
--    Bookings that are not completed are NOT given a lead row: trigger 101
--    refuses any change of lead while a crew row exists, so a row on an open
--    job would block every reassignment, release and drop. Completed one-pro
--    jobs still owed whose pay fits their own charge are not given one either: their
--    one transfer (api/cron/release-payouts.js) does not write booking_crew,
--    so the row would read "owed" after the money moved.
-- 5. Recorded as (151, 'crew_payout_route') in platform_schema_state. The code
--    reads that row: until it exists the PR-0a holds stand and per-pro
--    transfers are refused with MIGRATION_151_REQUIRED.
--
-- BEFORE RUNNING IN PRODUCTION
--   a. Record every pro already paid by hand ("Record payout for this pro").
--      From the next hourly run after this migration, any crew pro not
--      recorded is sent their pay through Stripe.
--   b. Compare reserve_booking_financial_operation and record_crew_payout with
--      pg_get_functiondef, so no change made outside this folder is lost.
--
-- Rollback: re-run reserve_booking_financial_operation from 092 and
-- record_crew_payout from 150 (after DROP FUNCTION of the 11-argument
-- record_crew_payout), DROP FUNCTION public.ensure_crew_payout_lead_row(UUID, TEXT),
-- then
-- DELETE FROM public.platform_schema_state WHERE migration_number = 151;
-- The columns can stay: nothing reads them until 151 is recorded. Lead rows
-- written here carry added_by = 'migration_151'.
-- ============================================================

BEGIN;

-- ── 1. Each pro's own payout facts ──────────────────────────────────────────
ALTER TABLE public.booking_crew
  ADD COLUMN IF NOT EXISTS stripe_transfer_id  TEXT,
  ADD COLUMN IF NOT EXISTS transfer_status     TEXT,
  ADD COLUMN IF NOT EXISTS transfer_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS source_charge_id    TEXT,
  ADD COLUMN IF NOT EXISTS paid_at             TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS transfer_last_error TEXT,
  ADD COLUMN IF NOT EXISTS transfer_revision   SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE public.booking_crew
  DROP CONSTRAINT IF EXISTS booking_crew_transfer_status_check;
ALTER TABLE public.booking_crew
  ADD CONSTRAINT booking_crew_transfer_status_check
  CHECK (transfer_status IS NULL OR transfer_status IN ('waiting_connect', 'waiting_funds', 'refused', 'held', 'transferred', 'manual'));

ALTER TABLE public.booking_crew
  DROP CONSTRAINT IF EXISTS booking_crew_transfer_revision_check;
ALTER TABLE public.booking_crew
  ADD CONSTRAINT booking_crew_transfer_revision_check
  CHECK (transfer_revision BETWEEN 0 AND 50);

-- ── 2. The reservation: a 'partial' crew job, for the per-pro route only ─────
CREATE OR REPLACE FUNCTION public.reserve_booking_financial_operation(
  p_booking_id UUID,
  p_operation_key TEXT,
  p_operation_type TEXT,
  p_expected_statuses TEXT[],
  p_expected_assembler_id UUID DEFAULT NULL,
  p_check_assembler_id BOOLEAN DEFAULT TRUE,
  p_expected_date TEXT DEFAULT NULL,
  p_expected_time TEXT DEFAULT NULL,
  p_check_appointment BOOLEAN DEFAULT FALSE,
  p_expected_financial_snapshot JSONB DEFAULT NULL
)
RETURNS TABLE (
  booking_id UUID,
  booking_status TEXT,
  assembler_id UUID,
  operation_key TEXT,
  operation_type TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
BEGIN
  IF COALESCE(BTRIM(p_operation_key), '') = '' THEN
    RAISE EXCEPTION 'Financial operation key is required' USING ERRCODE = '22000';
  END IF;
  IF p_operation_type NOT IN (
    'completion_owner', 'completion_easer',
    'cancel_owner', 'cancel_customer', 'cancel_guest',
    'payout_manual', 'payout_connect', 'refund_owner',
    'reauth_payment', 'expire_payment'
  ) THEN
    RAISE EXCEPTION 'Unsupported financial operation type: %', p_operation_type USING ERRCODE = '22000';
  END IF;

  SELECT * INTO v_booking
    FROM public.bookings
   WHERE id = p_booking_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_expected_statuses IS NOT NULL
     AND array_length(p_expected_statuses, 1) IS NOT NULL
     AND NOT (v_booking.status = ANY(p_expected_statuses)) THEN
    RAISE EXCEPTION 'Booking state changed before financial operation. Current status: %', v_booking.status USING ERRCODE = '55P03';
  END IF;
  IF p_check_assembler_id
     AND v_booking.assembler_id IS DISTINCT FROM p_expected_assembler_id THEN
    RAISE EXCEPTION 'Booking assignee changed before financial operation' USING ERRCODE = '55P03';
  END IF;
  IF p_check_appointment
     AND (
       v_booking.date::TEXT IS DISTINCT FROM p_expected_date
       OR v_booking.time::TEXT IS DISTINCT FROM p_expected_time
     ) THEN
    RAISE EXCEPTION 'Booking appointment changed before financial operation' USING ERRCODE = '55P03';
  END IF;
  IF p_expected_financial_snapshot IS NOT NULL
     AND jsonb_build_object(
       'payment_status', v_booking.payment_status,
       'total_price', v_booking.total_price,
       'tax_amount', v_booking.tax_amount,
       'service_call_fee', v_booking.service_call_fee,
       'amount_charged', v_booking.amount_charged,
       'refund_amount', v_booking.refund_amount,
       'is_deposit', v_booking.is_deposit,
       'deposit_amount', v_booking.deposit_amount,
       'cancellation_fee', v_booking.cancellation_fee,
       'stripe_customer_id', v_booking.stripe_customer_id,
       'stripe_payment_intent_id', v_booking.stripe_payment_intent_id,
       'stripe_deposit_intent_id', v_booking.stripe_deposit_intent_id,
       'stripe_balance_payment_intent_id', v_booking.stripe_balance_payment_intent_id,
       'stripe_balance_amount_captured', v_booking.stripe_balance_amount_captured,
       'payout_status', v_booking.payout_status,
       'payout_amount', v_booking.payout_amount,
       'payout_mode_snapshot', v_booking.payout_mode_snapshot,
       'payout_review_status', v_booking.payout_review_status,
       'payout_reviewed_at', v_booking.payout_reviewed_at,
       'payout_reviewed_by', v_booking.payout_reviewed_by,
       'payout_review_notes', v_booking.payout_review_notes,
       'evidence_requested_at', v_booking.evidence_requested_at,
       'job_started_at', v_booking.job_started_at,
       'damage_review_status', v_booking.damage_review_status,
       'damage_claim_opened_at', v_booking.damage_claim_opened_at,
       'damage_reviewed_at', v_booking.damage_reviewed_at,
       'damage_reviewed_by', v_booking.damage_reviewed_by,
       'damage_review_notes', v_booking.damage_review_notes,
       'paid_out_at', v_booking.paid_out_at,
       'stripe_transfer_id', v_booking.stripe_transfer_id,
       'assembler_due', v_booking.assembler_due,
       'cancellation_easer_payout_status', v_booking.cancellation_easer_payout_status,
       'cancellation_easer_due_cents', v_booking.cancellation_easer_due_cents,
       'assemblecash_redeemed_cents', v_booking.assemblecash_redeemed_cents,
       'reschedule_count', v_booking.reschedule_count,
       'rescheduled_at', v_booking.rescheduled_at,
       'easer_fee_snapshot_easer_id', v_booking.easer_fee_snapshot_easer_id,
       'easer_fee_pct_snapshot', v_booking.easer_fee_pct_snapshot,
       'easer_estimated_due_snapshot', v_booking.easer_estimated_due_snapshot
     ) IS DISTINCT FROM p_expected_financial_snapshot THEN
    RAISE EXCEPTION 'Booking financial state changed before financial operation' USING ERRCODE = '55P03';
  END IF;
  IF p_operation_type IN ('payout_manual', 'payout_connect')
     AND (
       -- 151: a crew job part-way through being paid one pro at a time is
       -- 'partial'; only the per-pro Connect route (key payout:crew:<id>)
       -- may reserve it. Every other payout still needs 'pending'.
       NOT (
         v_booking.payout_status = 'pending'
         OR (
           v_booking.payout_status = 'partial'
           AND p_operation_type = 'payout_connect'
           AND BTRIM(p_operation_key) = ('payout:crew:' || v_booking.id::TEXT)
         )
       )
       OR v_booking.stripe_transfer_id IS NOT NULL
       OR v_booking.damage_review_status = 'review_required'
       OR v_booking.payout_review_status = 'review_required'
       OR (
         v_booking.damage_review_status = 'resolved'
         AND (
           v_booking.damage_claim_opened_at IS NULL
           OR v_booking.damage_reviewed_at IS NULL
           OR COALESCE(BTRIM(v_booking.damage_reviewed_by), '') = ''
           OR CHAR_LENGTH(BTRIM(COALESCE(v_booking.damage_review_notes, ''))) < 10
         )
       )
       OR (
         v_booking.payout_review_status = 'approved_full'
         AND (
           v_booking.payout_reviewed_at IS NULL
           OR COALESCE(BTRIM(v_booking.payout_reviewed_by), '') = ''
           OR CHAR_LENGTH(BTRIM(COALESCE(v_booking.payout_review_notes, ''))) < 10
         )
       )
       OR (
         v_booking.status = 'completed'
         AND v_booking.evidence_requested_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
             FROM public.booking_evidence evidence
            WHERE evidence.booking_id = v_booking.id
              AND evidence.evidence_type = 'completion_photo'
              AND (
                evidence.uploaded_by = v_booking.assembler_id
                OR evidence.uploaded_on_behalf_of = v_booking.assembler_id
              )
              AND v_booking.job_started_at IS NOT NULL
              AND evidence.created_at >= GREATEST(v_booking.job_started_at, v_booking.evidence_requested_at)
         )
       )
       OR (p_operation_type = 'payout_manual' AND v_booking.payout_mode_snapshot IS DISTINCT FROM 'manual')
       OR (p_operation_type = 'payout_connect' AND v_booking.payout_mode_snapshot IS DISTINCT FROM 'stripe_connect')
     ) THEN
    RAISE EXCEPTION 'Booking payout state changed before payout reservation' USING ERRCODE = '55P03';
  END IF;
  IF p_operation_type IN ('cancel_owner', 'cancel_customer', 'cancel_guest')
     AND (
       v_booking.payout_status IN ('paid', 'transferred')
       OR v_booking.cancellation_easer_payout_status IN ('paid', 'transferred')
       OR v_booking.stripe_transfer_id IS NOT NULL
       OR COALESCE(v_booking.payout_amount, 0) > 0
       OR v_booking.paid_out_at IS NOT NULL
       OR EXISTS (SELECT 1 FROM public.payout_ledger ledger WHERE ledger.booking_id = v_booking.id)
     ) THEN
    RAISE EXCEPTION 'Booking payout must be reconciled before cancellation' USING ERRCODE = '55P03';
  END IF;
  IF p_operation_type = 'reauth_payment'
     AND (
       v_booking.status IS DISTINCT FROM 'confirmed'
       OR v_booking.payment_status IS DISTINCT FROM 'authorized'
       OR v_booking.stripe_payment_intent_id IS NULL
       OR BTRIM(p_operation_key) IS DISTINCT FROM ('reauth:' || v_booking.id::TEXT)
     ) THEN
    RAISE EXCEPTION 'Booking is not eligible for payment reauthorization' USING ERRCODE = '55P03';
  END IF;
  IF p_operation_type = 'expire_payment'
     AND (
       v_booking.status IS DISTINCT FROM 'pending'
       OR BTRIM(p_operation_key) IS DISTINCT FROM ('expire:pending:' || v_booking.id::TEXT)
     ) THEN
    RAISE EXCEPTION 'Booking is not eligible for pending-payment expiration' USING ERRCODE = '55P03';
  END IF;

  IF v_booking.financial_reconciliation_required_at IS NOT NULL
     AND v_booking.financial_operation_key IS NULL THEN
    RAISE EXCEPTION 'A malformed financial reconciliation hold blocks new financial operations'
      USING ERRCODE = '55P03';
  END IF;

  IF (v_booking.financial_operation_key IS NULL)
       IS DISTINCT FROM (v_booking.financial_operation_type IS NULL)
     OR (v_booking.financial_operation_key IS NULL)
       IS DISTINCT FROM (v_booking.financial_operation_started_at IS NULL) THEN
    RAISE EXCEPTION 'Booking has a malformed financial operation lock' USING ERRCODE = '55P03';
  ELSIF v_booking.financial_operation_key IS NULL THEN
    UPDATE public.bookings
       SET financial_operation_key = BTRIM(p_operation_key),
           financial_operation_type = p_operation_type,
           financial_operation_started_at = NOW()
     WHERE id = v_booking.id;
  ELSIF v_booking.financial_operation_key IS DISTINCT FROM BTRIM(p_operation_key) THEN
    RAISE EXCEPTION 'Another financial operation is already in progress: %', v_booking.financial_operation_type USING ERRCODE = '55P03';
  ELSIF v_booking.financial_operation_type IS DISTINCT FROM p_operation_type
     AND NOT COALESCE(
       v_booking.financial_operation_type IN ('completion_owner', 'completion_easer')
       AND p_operation_type IN ('completion_owner', 'completion_easer'),
       FALSE
     ) THEN
    RAISE EXCEPTION 'Another financial operation is already in progress: %', v_booking.financial_operation_type USING ERRCODE = '55P03';
  END IF;

  RETURN QUERY SELECT v_booking.id, v_booking.status, v_booking.assembler_id,
    BTRIM(p_operation_key), p_operation_type;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_booking_financial_operation(
  UUID, TEXT, TEXT, TEXT[], UUID, BOOLEAN, TEXT, TEXT, BOOLEAN, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_booking_financial_operation(
  UUID, TEXT, TEXT, TEXT[], UUID, BOOLEAN, TEXT, TEXT, BOOLEAN, JSONB
) TO service_role;

-- ── 3. record_crew_payout: the boost split, and the hourly run's transfers ──
DROP FUNCTION IF EXISTS public.record_crew_payout(UUID, UUID, INTEGER, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.record_crew_payout(
  p_booking_id    UUID,
  p_easer_id      UUID,
  p_amount_cents  INTEGER DEFAULT NULL,
  p_notes         TEXT    DEFAULT NULL,
  p_recorded_by   TEXT    DEFAULT 'owner',
  p_payout_method TEXT    DEFAULT 'manual',
  p_bonus_cents         INTEGER     DEFAULT NULL,
  p_operation_key       TEXT        DEFAULT NULL,
  p_transfer_id         TEXT        DEFAULT NULL,
  p_source_charge_id    TEXT        DEFAULT NULL,
  p_transfer_created_at TIMESTAMPTZ DEFAULT NULL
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
  bonus_part     INTEGER;
  job_extra      INTEGER;
  ledger_total   INTEGER;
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

  -- The hourly per-pro route records under its own lock (p_operation_key);
  -- anyone else is refused while any operation holds the booking.
  IF NULLIF(BTRIM(COALESCE(p_operation_key, '')), '') IS NULL THEN
    IF booking_row.financial_operation_key IS NOT NULL THEN
      RAISE EXCEPTION 'A payment, cancellation or payout is in progress on this booking. Try again when it finishes.'
        USING ERRCODE = '55P03';
    END IF;
  ELSIF booking_row.financial_operation_key IS DISTINCT FROM BTRIM(p_operation_key) THEN
    RAISE EXCEPTION 'The payout lock on this booking changed. Nothing was recorded.'
      USING ERRCODE = '55P03';
  END IF;

  IF COALESCE(p_payout_method, 'manual') = 'stripe_connect'
     AND (NULLIF(BTRIM(COALESCE(p_operation_key, '')), '') IS NULL OR NULLIF(BTRIM(COALESCE(p_transfer_id, '')), '') IS NULL) THEN
    RAISE EXCEPTION 'A Stripe Connect payout is recorded only by the hourly run, with its transfer.'
      USING ERRCODE = '22000';
  END IF;

  IF p_bonus_cents IS NOT NULL
     AND (p_bonus_cents < 0 OR p_bonus_cents > COALESCE(booking_row.easer_bonus_cents, 0)) THEN
    RAISE EXCEPTION 'This pro''s part of the job boost (% cents) is outside the boost on the job (% cents)',
      p_bonus_cents, COALESCE(booking_row.easer_bonus_cents, 0) USING ERRCODE = '22000';
  END IF;

  IF booking_row.stripe_transfer_id IS NOT NULL THEN
    RAISE EXCEPTION 'A Stripe transfer already exists for this booking. Reconcile it in Stripe instead.'
      USING ERRCODE = '22000';
  END IF;

  is_lead := booking_row.assembler_id IS NOT NULL AND p_easer_id = booking_row.assembler_id;
  job_extra := COALESCE(booking_row.easer_bonus_cents, 0) + COALESCE(booking_row.easer_reimbursement_cents, 0);
  -- The job boost is split between the pros by the server (api/booking/_crew.js
  -- splitBoostByShares) and passed in; without it the lead takes the whole
  -- boost, as before 151.
  bonus_part := CASE
    WHEN p_bonus_cents IS NOT NULL THEN p_bonus_cents
    WHEN is_lead THEN COALESCE(booking_row.easer_bonus_cents, 0)
    ELSE 0
  END;
  lead_extra := bonus_part + COALESCE(booking_row.easer_reimbursement_cents, 0);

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
    IF amount_cents > COALESCE(booking_row.assembler_due, 0) + job_extra THEN
      RAISE EXCEPTION 'The lead''s payout of % cents is more than the booking owes them (% cents)',
        amount_cents, COALESCE(booking_row.assembler_due, 0) + job_extra USING ERRCODE = '22000';
    END IF;
    reimbursement := COALESCE(booking_row.easer_reimbursement_cents, 0);
  ELSE
    amount_cents := COALESCE(p_amount_cents, crew_row.due_cents + bonus_part);
    IF amount_cents <> crew_row.due_cents + bonus_part THEN
      RAISE EXCEPTION 'A helper''s payout must equal their crew row plus their part of the job boost (% cents)', crew_row.due_cents + bonus_part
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
  platform_rev := net_captured - remaining_tax - stripe_fee - (crew_owed + job_extra);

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

  -- Every pro together is never paid more than the job owes them: the crew
  -- rows plus the job boost and the reimbursement.
  SELECT COALESCE(SUM(l.payout_amount), 0) INTO ledger_total
    FROM public.payout_ledger l WHERE l.booking_id = p_booking_id;
  IF ledger_total > crew_owed + job_extra THEN
    RAISE EXCEPTION 'The pros on this job would be paid % cents, more than the job owes (% cents). Nothing was recorded.',
      ledger_total, crew_owed + job_extra USING ERRCODE = '22000';
  END IF;

  UPDATE public.booking_crew
     SET payout_status = 'paid',
         paid_at = NOW(),
         stripe_transfer_id = COALESCE(NULLIF(BTRIM(COALESCE(p_transfer_id, '')), ''), stripe_transfer_id),
         source_charge_id = COALESCE(NULLIF(BTRIM(COALESCE(p_source_charge_id, '')), ''), source_charge_id),
         transfer_created_at = CASE
           WHEN NULLIF(BTRIM(COALESCE(p_transfer_id, '')), '') IS NOT NULL THEN COALESCE(p_transfer_created_at, NOW())
           ELSE transfer_created_at
         END,
         transfer_status = CASE
           WHEN COALESCE(p_payout_method, 'manual') IN ('stripe_connect', 'stripe_dashboard')
                AND NULLIF(BTRIM(COALESCE(p_transfer_id, '')), '') IS NOT NULL THEN 'transferred'
           ELSE 'manual'
         END,
         transfer_last_error = NULL
   WHERE id = crew_row.id;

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

REVOKE ALL ON FUNCTION public.record_crew_payout(
  UUID, UUID, INTEGER, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_crew_payout(
  UUID, UUID, INTEGER, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ
) TO service_role;

-- ── 3b. The lead row of a one-pro job paid one pro at a time ────────────────
CREATE OR REPLACE FUNCTION public.ensure_crew_payout_lead_row(
  p_booking_id    UUID,
  p_operation_key TEXT
)
RETURNS SETOF public.booking_crew
LANGUAGE plpgsql
AS $fn$
DECLARE
  booking_row public.bookings%ROWTYPE;
  crew_row    public.booking_crew%ROWTYPE;
BEGIN
  SELECT * INTO booking_row FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;
  IF NULLIF(BTRIM(COALESCE(p_operation_key, '')), '') IS NULL
     OR booking_row.financial_operation_key IS DISTINCT FROM BTRIM(p_operation_key) THEN
    RAISE EXCEPTION 'The payout lock on this booking changed. Nothing was written.'
      USING ERRCODE = '55P03';
  END IF;
  IF booking_row.status <> 'completed' THEN
    RAISE EXCEPTION 'Only a completed booking gets a lead row here. Current status: %', booking_row.status
      USING ERRCODE = '22000';
  END IF;
  IF booking_row.assembler_id IS NULL THEN
    RAISE EXCEPTION 'This booking has no lead.' USING ERRCODE = '22000';
  END IF;
  IF booking_row.payout_status NOT IN ('pending', 'partial') THEN
    RAISE EXCEPTION 'This booking''s payout is %, so no lead row is written.', booking_row.payout_status
      USING ERRCODE = '22000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.booking_crew
     WHERE booking_id = p_booking_id AND role = 'helper' AND removed_at IS NULL AND payout_status <> 'void'
  ) THEN
    RAISE EXCEPTION 'This job has a helper. Check the split, then pay each pro.' USING ERRCODE = '22000';
  END IF;

  SELECT * INTO crew_row
    FROM public.booking_crew
   WHERE booking_id = p_booking_id AND easer_id = booking_row.assembler_id
     FOR UPDATE;
  IF FOUND THEN
    IF crew_row.role = 'lead' AND crew_row.removed_at IS NULL THEN
      RETURN NEXT crew_row;
      RETURN;
    END IF;
    RAISE EXCEPTION 'This pro has an earlier crew row on this booking. Check the crew, then pay them.'
      USING ERRCODE = '22000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.booking_crew
     WHERE booking_id = p_booking_id AND role = 'lead' AND removed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Another Easer holds the lead row on this booking. Nothing was written.'
      USING ERRCODE = '22000';
  END IF;
  IF booking_row.assembler_due IS NULL OR booking_row.assembler_due < 0 THEN
    RAISE EXCEPTION 'Cannot determine the lead''s share on this booking' USING ERRCODE = '22000';
  END IF;

  INSERT INTO public.booking_crew (
    booking_id, easer_id, role, due_cents, fee_pct_snapshot,
    funded_from, payout_status, added_by, added_reason
  ) VALUES (
    p_booking_id, booking_row.assembler_id, 'lead', booking_row.assembler_due,
    CASE WHEN booking_row.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN booking_row.easer_fee_pct_snapshot ELSE NULL END,
    'labor_pool', 'owed', 'cron_release_payouts', 'Lead row written for a job paid one pro at a time'
  )
  RETURNING * INTO crew_row;
  RETURN NEXT crew_row;
END;
$fn$;

REVOKE ALL ON FUNCTION public.ensure_crew_payout_lead_row(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_crew_payout_lead_row(UUID, TEXT) TO service_role;

-- ── 4. Lead rows ─────────────────────────────────────────────────────────────
-- Settled completed jobs with no lead row: written as paid.
INSERT INTO public.booking_crew (
  booking_id, easer_id, role, due_cents, fee_pct_snapshot,
  funded_from, payout_status, added_by, added_reason,
  paid_at, stripe_transfer_id, transfer_status, transfer_created_at
)
SELECT b.id, b.assembler_id, 'lead',
       GREATEST(0, COALESCE(b.assembler_due, b.easer_estimated_due_snapshot, 0))::INTEGER,
       CASE WHEN b.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN b.easer_fee_pct_snapshot ELSE NULL END,
       'labor_pool', 'paid', 'migration_151', 'Lead row written for a paid job that had none',
       COALESCE(b.paid_out_at, b.stripe_transfer_created_at),
       b.stripe_transfer_id,
       CASE WHEN b.stripe_transfer_id IS NOT NULL THEN 'transferred' ELSE 'manual' END,
       b.stripe_transfer_created_at
  FROM public.bookings b
 WHERE b.assembler_id IS NOT NULL
   AND b.status = 'completed'
   AND b.payout_status IN ('paid', 'transferred')
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.role = 'lead' AND c.removed_at IS NULL)
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.easer_id = b.assembler_id)
ON CONFLICT DO NOTHING;

-- Completed Connect jobs still owed whose pay is larger than the booking's own
-- charge because a change order was charged separately (the per-pro route's
-- payout_exceeds_source_charge case): written owed, so each pro's waiting
-- state has a row to live on. A one-pro job whose pay fits its own charge is
-- paid by the one-payee transfer and is not given a row.
INSERT INTO public.booking_crew (
  booking_id, easer_id, role, due_cents, fee_pct_snapshot,
  funded_from, payout_status, added_by, added_reason
)
SELECT b.id, b.assembler_id, 'lead',
       GREATEST(0, COALESCE(b.assembler_due, b.easer_estimated_due_snapshot, 0))::INTEGER,
       CASE WHEN b.easer_fee_pct_snapshot BETWEEN 10 AND 30 THEN b.easer_fee_pct_snapshot ELSE NULL END,
       'labor_pool', 'owed', 'migration_151', 'Lead row written for a job paid one pro at a time'
  FROM public.bookings b
 WHERE b.assembler_id IS NOT NULL
   AND b.status = 'completed'
   AND b.payout_status IN ('pending', 'partial')
   AND b.payout_mode_snapshot = 'stripe_connect'
   AND EXISTS (
     SELECT 1 FROM public.booking_change_orders co
      WHERE co.booking_id = b.id AND co.status = 'captured')
   -- api/_source-of-truth.js easerPayoutDueCents against
   -- api/booking/_payout-route-hold.js sourceChargeCents.
   AND GREATEST(0, COALESCE(b.assembler_due, 0)) + GREATEST(0, COALESCE(b.easer_bonus_cents, 0))
         + GREATEST(0, COALESCE(b.easer_reimbursement_cents, 0))
       > GREATEST(0, COALESCE(b.amount_charged, 0)
           - (SELECT COALESCE(SUM(GREATEST(0, COALESCE(co.captured_amount_cents, 0))), 0)
                FROM public.booking_change_orders co
               WHERE co.booking_id = b.id AND co.status = 'captured')
           - CASE WHEN b.stripe_balance_payment_intent_id IS NOT NULL
                  THEN GREATEST(0, COALESCE(b.stripe_balance_amount_captured, 0)) ELSE 0 END)
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.role = 'lead' AND c.removed_at IS NULL)
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew c
      WHERE c.booking_id = b.id AND c.easer_id = b.assembler_id)
ON CONFLICT DO NOTHING;

-- A lead row left owed on a settled one-pro job.
UPDATE public.booking_crew c
   SET payout_status = 'paid',
       paid_at = COALESCE(c.paid_at, b.paid_out_at, b.stripe_transfer_created_at),
       stripe_transfer_id = COALESCE(c.stripe_transfer_id, b.stripe_transfer_id),
       transfer_status = COALESCE(c.transfer_status, CASE WHEN b.stripe_transfer_id IS NOT NULL THEN 'transferred' ELSE 'manual' END),
       transfer_created_at = COALESCE(c.transfer_created_at, b.stripe_transfer_created_at)
  FROM public.bookings b
 WHERE b.id = c.booking_id
   AND c.role = 'lead'
   AND c.removed_at IS NULL
   AND c.payout_status = 'owed'
   AND c.easer_id = b.assembler_id
   AND b.payout_status IN ('paid', 'transferred')
   AND NOT EXISTS (
     SELECT 1 FROM public.booking_crew h
      WHERE h.booking_id = b.id AND h.role = 'helper' AND h.removed_at IS NULL AND h.payout_status <> 'void');

-- ── 5. Recorded ──────────────────────────────────────────────────────────────
INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (151, 'crew_payout_route')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ── Read-back (run after applying) ──────────────────────────────────────────
-- 1. The migration is recorded:
--   SELECT migration_number, migration_name, applied_at
--     FROM public.platform_schema_state WHERE migration_number = 151;
--
-- 2. The new columns and the CHECK exist:
--   SELECT column_name, data_type FROM information_schema.columns
--    WHERE table_schema = 'public' AND table_name = 'booking_crew'
--      AND column_name IN ('stripe_transfer_id', 'transfer_status', 'transfer_created_at',
--                          'source_charge_id', 'paid_at', 'transfer_last_error', 'transfer_revision');
--   SELECT conname FROM pg_constraint WHERE conname = 'booking_crew_transfer_status_check';
--
-- 3. One record_crew_payout, with 11 arguments, and the lead-row function:
--   SELECT oid::regprocedure FROM pg_proc WHERE proname IN ('record_crew_payout', 'ensure_crew_payout_lead_row');
--
-- 4. The lead rows this migration wrote:
--   SELECT b.ref, b.status, b.payout_status, c.due_cents, c.payout_status, c.transfer_status
--     FROM public.booking_crew c JOIN public.bookings b ON b.id = c.booking_id
--    WHERE c.added_by = 'migration_151' ORDER BY b.completed_at;
--
-- 5. Settled completed jobs still without a lead row (should return 0 rows):
--   SELECT b.ref FROM public.bookings b
--    WHERE b.status = 'completed' AND b.assembler_id IS NOT NULL
--      AND b.payout_status IN ('paid', 'transferred')
--      AND NOT EXISTS (SELECT 1 FROM public.booking_crew c
--                       WHERE c.booking_id = b.id AND c.role = 'lead' AND c.removed_at IS NULL);
--
-- 6. No open job was given a lead row by this migration (should return 0 rows):
--   SELECT b.ref FROM public.booking_crew c JOIN public.bookings b ON b.id = c.booking_id
--    WHERE c.added_by = 'migration_151' AND b.status <> 'completed';

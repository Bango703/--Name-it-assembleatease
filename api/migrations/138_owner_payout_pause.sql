-- 138: The owner can pause an Easer's payout on one booking (owner, 2026-12-17).
--
-- A customer reported that a fitness machine was not assembled correctly
-- (AAE-JMVJPSQXFJ) and the Easer's payout was due to leave automatically within
-- hours. Nothing let the owner stop one payout without refunding the customer or
-- marking the books as broken. A pause holds only the Easer's money: the
-- customer's payment, the sales tax and the platform fee are untouched.
--
-- Rules (api/_payout-pause.js owns them; this file makes them hold in the database):
--   - a pause has a time, a reason of 10 to 1000 characters, and who set it;
--   - an Easer payout cannot be recorded as paid while it is paused.
-- The automatic Stripe transfer (api/cron/release-payouts.js) checks the pause
-- before it creates a transfer. A trigger cannot guard that one: the transfer
-- happens in Stripe before the booking row is written.

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS payout_paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payout_pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS payout_paused_by TEXT;

ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_payout_pause_truth_check;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_payout_pause_truth_check
  CHECK (
    (payout_paused_at IS NULL AND payout_pause_reason IS NULL AND payout_paused_by IS NULL)
    OR
    (payout_paused_at IS NOT NULL
      AND CHAR_LENGTH(BTRIM(COALESCE(payout_pause_reason, ''))) BETWEEN 10 AND 1000
      AND COALESCE(BTRIM(payout_paused_by), '') <> '')
  );

CREATE INDEX IF NOT EXISTS idx_bookings_payout_paused
  ON public.bookings (payout_paused_at, id)
  WHERE payout_paused_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.refuse_paid_while_payout_paused()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- A recorded (manual) payout while paused. A Stripe transfer that already
  -- exists is recorded regardless: refusing it would hide money that moved.
  IF NEW.payout_paused_at IS NOT NULL
     AND NEW.payout_status = 'paid'
     AND OLD.payout_status IS DISTINCT FROM 'paid'
     AND NEW.stripe_transfer_id IS NULL THEN
    RAISE EXCEPTION 'This Easer payout is paused. Resume it before recording a payout.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_refuse_paid_while_payout_paused ON public.bookings;
CREATE TRIGGER trg_refuse_paid_while_payout_paused
  BEFORE UPDATE OF payout_status ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.refuse_paid_while_payout_paused();

-- The first pause was placed by hand on 2026-12-17 as a reconciliation hold,
-- before this column existed. Carry it over as a pause. The reconciliation hold
-- stays until the code that reads this column is live, then it is cleared.
UPDATE public.bookings
   SET payout_paused_at = financial_reconciliation_required_at,
       payout_pause_reason = 'The customer reported the equipment was not assembled correctly (email of Dec 17, 2026). Paused while it is investigated.',
       payout_paused_by = 'owner'
 WHERE ref = 'AAE-JMVJPSQXFJ'
   AND payout_paused_at IS NULL
   AND payout_status = 'pending'
   AND stripe_transfer_id IS NULL
   AND financial_reconciliation_required_at IS NOT NULL
   AND financial_reconciliation_reason LIKE 'Owner paused the Easer payout%';

-- Make the new columns visible to the API now (scripts guard: migrations reload the schema cache).
NOTIFY pgrst, 'reload schema';

-- 139: An owner pause names its ground, so the Easer is shown the reason
-- (owner, 2026-12-17).
--
-- Contractor Agreement 3.10 (version 2026-10-18): "The Company will show the
-- reason for a hold in the Easer dashboard." A pause (migration 138) carried
-- only the owner's private note, so the Easer saw a generic "On Hold". A pause
-- now records one of the 3.10 grounds; the Easer is shown that ground in plain
-- words and never the owner's note. api/_payout-pause.js owns the list
-- (PAYOUT_PAUSE_CATEGORIES); this file makes it hold in the database.

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS payout_pause_category TEXT;

-- The one pause placed before this column existed (AAE-JMVJPSQXFJ) was a
-- customer report that the work was not done correctly.
UPDATE public.bookings
   SET payout_pause_category = 'work_problem'
 WHERE payout_paused_at IS NOT NULL
   AND payout_pause_category IS NULL;

ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_payout_pause_category_check;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_payout_pause_category_check
  CHECK (payout_pause_category IS NULL
    OR payout_pause_category IN ('work_problem', 'damage_reported', 'refund_requested', 'card_dispute'));

ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_payout_pause_truth_check;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_payout_pause_truth_check
  CHECK (
    (payout_paused_at IS NULL AND payout_pause_reason IS NULL AND payout_paused_by IS NULL AND payout_pause_category IS NULL)
    OR
    (payout_paused_at IS NOT NULL
      AND CHAR_LENGTH(BTRIM(COALESCE(payout_pause_reason, ''))) BETWEEN 10 AND 1000
      AND COALESCE(BTRIM(payout_paused_by), '') <> ''
      AND payout_pause_category IS NOT NULL)
  );

-- Make the new column visible to the API now.
NOTIFY pgrst, 'reload schema';

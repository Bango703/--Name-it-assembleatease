-- 152_dispatch_exclusions.sql
-- An Easer who must not be offered one booking again (owner, 2026-12-23).
--
-- Dispatch kept an Easer off a booking only when they held a dispatch_offers
-- row. An owner assignment has none, and an owner removal lived only in
-- activity metadata, so an Easer the owner had removed could be offered the
-- same job again by the next automatic round.
--
-- One row = one Easer kept off one booking, for one reason:
--   owner_removed        the owner reassigned or released them (assign.js,
--                        release-assignment.js); every date
--   proposed_other_time  they proposed another time; applies_to_date is the
--                        date they could not make, so the row stops applying
--                        once the booking moves (time-proposal.js)
--   dropped              they gave the job back (drop-job.js)
--   scope_reported       they reported the job is bigger than booked
--                        (scope-report.js)
--   declined_assignment  they declined a job the owner assigned (decline-dispatch.js),
--                        or did not answer it within 24 hours (cron/stale-booking.js)
-- applies_to_date NULL means every date. The owner clears a row from the
-- booking (cleared_at, cleared_by). The rules live in
-- api/booking/_dispatch-exclusions.js; dispatchBooking reads the active rows
-- next to the offer-history exclusion.
--
-- Safe before the code, and the code works before this migration: a missing
-- table is logged and dispatch runs exactly as before; no write blocks a drop,
-- a decline, a reassignment or a time proposal.
--
-- No price, fee, tax, payout or booking column is touched.

BEGIN;

CREATE TABLE IF NOT EXISTS public.dispatch_exclusions (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id       UUID        NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  easer_id         UUID        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reason           TEXT        NOT NULL CHECK (reason IN ('owner_removed', 'proposed_other_time', 'dropped', 'scope_reported', 'declined_assignment')),
  applies_to_date  DATE,
  note             TEXT        CHECK (note IS NULL OR char_length(note) <= 500),
  created_by       TEXT        NOT NULL CHECK (created_by IN ('owner', 'easer', 'system')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at       TIMESTAMPTZ,
  cleared_by       TEXT        CHECK (cleared_by IS NULL OR cleared_by IN ('owner', 'easer', 'system')),
  CHECK ((cleared_at IS NULL) = (cleared_by IS NULL))
);

-- One active row per Easer, booking, reason and date, so a retried write is a
-- no-op (the code reads 23505 as "already recorded").
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_exclusions_active
  ON public.dispatch_exclusions (booking_id, easer_id, reason, COALESCE(applies_to_date, DATE '1900-01-01'))
  WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dispatch_exclusions_booking_active
  ON public.dispatch_exclusions (booking_id)
  WHERE cleared_at IS NULL;

ALTER TABLE public.dispatch_exclusions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dispatch_exclusions FROM PUBLIC, anon, authenticated;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (152, 'dispatch_exclusions')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK (the code reads a missing table as before this migration):
-- BEGIN;
-- DROP TABLE IF EXISTS public.dispatch_exclusions;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 152;
-- COMMIT; NOTIFY pgrst, 'reload schema';

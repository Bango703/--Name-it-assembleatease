-- 153_easer_scope_reports.sql
-- An Easer reports that a job is bigger than the booking says (owner, 2026-12-23).
--
-- An Easer offered a job far bigger than its booking had no way to say so: no
-- decline reason fit, and giving the job back cost a strike. Now the Easer
-- sends a size report (POST /api/booking/scope-report). The booking is
-- held, the owner reviews it, and a cancellation that follows it carries no
-- strike while it is open or after the owner confirms it
-- (classifyEaserCancellation in api/_source-of-truth.js).
--
--   reason   what differs (SCOPE_REPORT_REASONS in api/_source-of-truth.js)
--   status   open -> confirmed | rejected, set only by the owner's review
--            (SCOPE_REPORT_STATUS)
--   photo_path  the manual cover or box label, in the private booking-evidence
--            bucket; required by the endpoint until a known-model table exists
-- One open report per booking (partial unique index below).
--
-- Safe before the code, and the code works before this migration: the endpoint
-- answers that size reports are not available yet, and every reader (dispatch,
-- drop, Live Ops, the Easer app) reads a missing table as "no report".
--
-- No price, fee, tax, payout or booking column is touched.

BEGIN;

CREATE TABLE IF NOT EXISTS public.easer_scope_reports (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id      UUID        NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  reporter_id     UUID        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reporter_role   TEXT        NOT NULL CHECK (reporter_role IN ('offer', 'assigned')),
  reason          TEXT        NOT NULL CHECK (reason IN ('bigger_set', 'more_pieces', 'needs_two_people', 'site')),
  brand           TEXT        CHECK (brand IS NULL OR char_length(brand) <= 120),
  model           TEXT        NOT NULL CHECK (char_length(model) BETWEEN 2 AND 160),
  manual_hours    NUMERIC(5,1) CHECK (manual_hours IS NULL OR (manual_hours > 0 AND manual_hours <= 200)),
  note            TEXT        CHECK (note IS NULL OR char_length(note) <= 1200),
  photo_path      TEXT,
  status          TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'rejected')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at     TIMESTAMPTZ,
  review_note     TEXT        CHECK (review_note IS NULL OR char_length(review_note) <= 1200),
  strike_applied  BOOLEAN     NOT NULL DEFAULT false,
  CHECK ((status = 'open') = (reviewed_at IS NULL)),
  CHECK (strike_applied = false OR status = 'rejected')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_easer_scope_reports_one_open
  ON public.easer_scope_reports (booking_id)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_easer_scope_reports_booking
  ON public.easer_scope_reports (booking_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_easer_scope_reports_reporter
  ON public.easer_scope_reports (reporter_id, created_at DESC);

ALTER TABLE public.easer_scope_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.easer_scope_reports FROM PUBLIC, anon, authenticated;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (153, 'easer_scope_reports')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK (the code reads a missing table as before this migration):
-- BEGIN;
-- DROP TABLE IF EXISTS public.easer_scope_reports;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 153;
-- COMMIT; NOTIFY pgrst, 'reload schema';

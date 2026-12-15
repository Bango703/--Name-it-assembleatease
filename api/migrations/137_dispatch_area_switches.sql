-- 137: Owner switches for automatic dispatch, one per service area.
--
-- WHY. Owner, 2026-12-14: "i feel like i should have a button or something to
-- enable auto dispatch rather than waiting on you or letting you do it".
-- Which areas send job offers to Easers on their own was a list in
-- api/_source-of-truth.js, so opening Dallas or closing Houston needed a code
-- change and a deploy. This table holds the owner's switch for each area.
--
-- One row per area the owner has switched. An area with no row keeps its
-- default (DEFAULT_AUTOMATIC_DISPATCH_MARKETS: Central Texas, San Antonio and
-- Houston on, the rest off). Area keys are the keys of SERVICE_MARKETS; the
-- server refuses any other key before writing (api/_dispatch-areas.js).
--
-- No booking, payment, payout or price column is touched. Code is safe before
-- this runs: every reader falls back to the defaults, and the switch reports
-- that it cannot be saved yet.

BEGIN;

CREATE TABLE IF NOT EXISTS public.dispatch_area_switches (
  market              TEXT        PRIMARY KEY CHECK (market ~ '^[a-z_]{2,40}$'),
  automatic_dispatch  BOOLEAN     NOT NULL,
  changed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_by          TEXT        NOT NULL DEFAULT 'owner' CHECK (length(changed_by) BETWEEN 1 AND 80)
);

COMMENT ON TABLE public.dispatch_area_switches IS
  'Owner switch per service area: automatic dispatch on or off. No row = the code default (api/_source-of-truth.js DEFAULT_AUTOMATIC_DISPATCH_MARKETS).';

-- Server-only. The owner dashboard reads and writes through /api/owner/dispatch-areas.
ALTER TABLE public.dispatch_area_switches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dispatch_area_switches FROM PUBLIC, anon, authenticated;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (137, 'dispatch_area_switches')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

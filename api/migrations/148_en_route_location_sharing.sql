-- 148_en_route_location_sharing.sql
-- Optional Easer location from "On the way" until "Arrived" (owner, 2026-12-22).
--
-- One row per booking holds only the LATEST point. booking_id is the primary
-- key, so there is still nowhere to keep a route (079). An ended share holds no
-- coordinates and no token (CHECKs below). The 2-hour cap, staleness and
-- throttles live once in api/_en-route-location.js; the RPCs take the cap as a
-- parameter. Dispatch, tiers, reliability and AI never read this table
-- (scripts/test-en-route-location.mjs). Kill switch: EN_ROUTE_SHARING_ENABLED.
--
-- Safe before the code, and the code works before this migration: a missing
-- table or column reads as "not shared" everywhere, and On the way, Arrived,
-- cancel, reassign, Live Ops and the tracking page never depend on it.
--
-- No price, fee, tax or payout column is touched.

BEGIN;

CREATE TABLE IF NOT EXISTS public.booking_en_route_location (
  booking_id        UUID PRIMARY KEY REFERENCES public.bookings(id) ON DELETE CASCADE,
  easer_id          UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  en_route_at       TIMESTAMPTZ NOT NULL,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  token_hash        TEXT,
  token_issued_at   TIMESTAMPTZ,
  client            TEXT,
  lat               DOUBLE PRECISION,
  lng               DOUBLE PRECISION,
  accuracy_m        INTEGER,
  recorded_at       TIMESTAMPTZ,
  eta_seconds       INTEGER,
  eta_source        TEXT,
  point_count       INTEGER NOT NULL DEFAULT 0,
  tracker_minutes   INTEGER,
  tracker_pushed_at TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  end_reason        TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_point_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_point_check CHECK (
  (lat IS NULL AND lng IS NULL AND accuracy_m IS NULL AND recorded_at IS NULL AND eta_seconds IS NULL AND eta_source IS NULL)
  OR (lat IS NOT NULL AND lng IS NOT NULL AND recorded_at IS NOT NULL AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_accuracy_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_accuracy_check CHECK (accuracy_m IS NULL OR accuracy_m >= 0);
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_eta_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_eta_check CHECK (eta_seconds IS NULL OR eta_seconds BETWEEN 0 AND 14400);
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_eta_source_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_eta_source_check CHECK (eta_source IS NULL OR eta_source IN ('device_route','distance_estimate'));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_client_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_client_check CHECK (client IS NULL OR client IN ('ios','android','web'));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_end_reason_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_end_reason_check CHECK (end_reason IS NULL OR end_reason IN ('arrived','cancelled','reassigned','status_changed','time_limit','easer_stopped','consent_withdrawn','sharing_disabled','no_signal'));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_ended_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_ended_check CHECK ((ended_at IS NULL) = (end_reason IS NULL));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_ended_no_point_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_ended_no_point_check CHECK (ended_at IS NULL OR (lat IS NULL AND lng IS NULL AND token_hash IS NULL));
ALTER TABLE public.booking_en_route_location DROP CONSTRAINT IF EXISTS booking_en_route_location_point_count_check;
ALTER TABLE public.booking_en_route_location ADD CONSTRAINT booking_en_route_location_point_count_check CHECK (point_count >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_en_route_location_token ON public.booking_en_route_location (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_booking_en_route_location_open ON public.booking_en_route_location (en_route_at) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_booking_en_route_location_easer_open ON public.booking_en_route_location (easer_id) WHERE ended_at IS NULL;
ALTER TABLE public.booking_en_route_location ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_en_route_location FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.booking_en_route_location IS 'Latest point only, while en_route; one row per booking; owner module api/_en-route-location.js; never read by dispatch, tiers, reliability or AI. Migration 148.';

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS en_route_location_consent_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS en_route_location_consent_source  TEXT,
  ADD COLUMN IF NOT EXISTS en_route_location_consent_version TEXT,
  ADD COLUMN IF NOT EXISTS en_route_location_declined_at     TIMESTAMPTZ;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_en_route_location_consent_coherent_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_en_route_location_consent_coherent_check CHECK (
  en_route_location_declined_at IS NULL OR en_route_location_consent_at IS NULL
  OR en_route_location_declined_at >= en_route_location_consent_at);
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_en_route_location_consent_source_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_en_route_location_consent_source_check CHECK (
  en_route_location_consent_source IS NULL OR en_route_location_consent_source IN ('ios_app','android_app','easer_web'));

-- Start or resume a share under the booking row lock. A resume on the same trip
-- rotates the token; a new trip (different en_route_at or Easer) replaces the row.
-- The consent is read again with the Easer's profile row locked FOR SHARE: a
-- "turn it off" that commits first is seen here, and one that commits after
-- waits for this start, then ends what it opened. p_consent_sources NULL means
-- any recorded yes (the website); an app passes its own source.
DROP FUNCTION IF EXISTS public.start_en_route_share(UUID, UUID, TEXT, TEXT, INTEGER);
CREATE OR REPLACE FUNCTION public.start_en_route_share(
  p_booking_id UUID, p_easer_id UUID, p_token_hash TEXT, p_client TEXT, p_max_seconds INTEGER,
  p_consent_version TEXT, p_consent_sources TEXT[])
RETURNS TEXT LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE b RECORD; s RECORD; c RECORD;
BEGIN
  SELECT status, assembler_id, en_route_at INTO b FROM public.bookings WHERE id = p_booking_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF b.assembler_id IS DISTINCT FROM p_easer_id THEN RETURN 'not_assigned'; END IF;
  IF b.status IS DISTINCT FROM 'en_route' OR b.en_route_at IS NULL THEN RETURN 'not_on_the_way'; END IF;
  IF now() >= b.en_route_at + make_interval(secs => p_max_seconds) THEN RETURN 'time_limit'; END IF;
  SELECT en_route_location_consent_at, en_route_location_consent_source, en_route_location_consent_version, en_route_location_declined_at
    INTO c FROM public.profiles WHERE id = p_easer_id FOR SHARE;
  IF NOT FOUND OR c.en_route_location_declined_at IS NOT NULL OR c.en_route_location_consent_at IS NULL
     OR c.en_route_location_consent_version IS DISTINCT FROM p_consent_version
     OR (p_consent_sources IS NOT NULL AND NOT COALESCE(c.en_route_location_consent_source = ANY (p_consent_sources), false))
  THEN RETURN 'not_consented'; END IF;
  SELECT * INTO s FROM public.booking_en_route_location WHERE booking_id = p_booking_id FOR UPDATE;
  IF FOUND AND s.easer_id = p_easer_id AND s.en_route_at = b.en_route_at THEN
    UPDATE public.booking_en_route_location
       SET token_hash = p_token_hash, token_issued_at = now(), client = p_client,
           ended_at = NULL, end_reason = NULL, updated_at = now()
     WHERE booking_id = p_booking_id;
    RETURN CASE WHEN s.ended_at IS NULL THEN 'resumed' ELSE 'restarted' END;
  END IF;
  INSERT INTO public.booking_en_route_location (booking_id, easer_id, en_route_at, started_at, token_hash, token_issued_at, client)
  VALUES (p_booking_id, p_easer_id, b.en_route_at, now(), p_token_hash, now(), p_client)
  ON CONFLICT (booking_id) DO UPDATE SET
    easer_id = EXCLUDED.easer_id, en_route_at = EXCLUDED.en_route_at, started_at = now(),
    token_hash = EXCLUDED.token_hash, token_issued_at = now(), client = EXCLUDED.client,
    lat = NULL, lng = NULL, accuracy_m = NULL, recorded_at = NULL, eta_seconds = NULL, eta_source = NULL,
    point_count = 0, tracker_minutes = NULL, tracker_pushed_at = NULL, ended_at = NULL, end_reason = NULL, updated_at = now();
  RETURN 'started';
END $$;

-- Store one point. Locks the booking first (same order as start), so a point can
-- never land after Arrived, a cancel or a reassign commits, and none is kept
-- once the Easer has turned sharing off.
CREATE OR REPLACE FUNCTION public.record_en_route_location(
  p_token_hash TEXT, p_lat DOUBLE PRECISION, p_lng DOUBLE PRECISION, p_accuracy_m INTEGER,
  p_recorded_at TIMESTAMPTZ, p_eta_seconds INTEGER, p_eta_source TEXT, p_max_seconds INTEGER)
RETURNS TEXT LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE v_booking UUID; b RECORD; s RECORD; v_declined TIMESTAMPTZ;
BEGIN
  SELECT booking_id INTO v_booking FROM public.booking_en_route_location WHERE token_hash = p_token_hash;
  IF v_booking IS NULL THEN RETURN 'ended'; END IF;
  SELECT status, assembler_id, en_route_at INTO b FROM public.bookings WHERE id = v_booking FOR NO KEY UPDATE;
  SELECT * INTO s FROM public.booking_en_route_location WHERE booking_id = v_booking FOR UPDATE;
  IF NOT FOUND OR s.token_hash IS DISTINCT FROM p_token_hash OR s.ended_at IS NOT NULL THEN RETURN 'ended'; END IF;
  SELECT en_route_location_declined_at INTO v_declined FROM public.profiles WHERE id = s.easer_id;
  IF v_declined IS NOT NULL THEN RETURN 'consent_withdrawn'; END IF;
  IF b.status IS DISTINCT FROM 'en_route' OR b.assembler_id IS DISTINCT FROM s.easer_id
     OR b.en_route_at IS DISTINCT FROM s.en_route_at THEN RETURN 'not_on_the_way'; END IF;
  IF now() >= s.en_route_at + make_interval(secs => p_max_seconds) THEN RETURN 'time_limit'; END IF;
  IF s.recorded_at IS NOT NULL AND p_recorded_at <= s.recorded_at THEN RETURN 'older_than_saved'; END IF;
  UPDATE public.booking_en_route_location
     SET lat = p_lat, lng = p_lng, accuracy_m = p_accuracy_m, recorded_at = p_recorded_at,
         eta_seconds = p_eta_seconds, eta_source = p_eta_source, point_count = point_count + 1, updated_at = now()
   WHERE booking_id = v_booking;
  RETURN 'stored';
END $$;

REVOKE ALL ON FUNCTION public.start_en_route_share(UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_en_route_share(UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT[]) TO service_role;
REVOKE ALL ON FUNCTION public.record_en_route_location(TEXT, DOUBLE PRECISION, DOUBLE PRECISION, INTEGER, TIMESTAMPTZ, INTEGER, TEXT, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_en_route_location(TEXT, DOUBLE PRECISION, DOUBLE PRECISION, INTEGER, TIMESTAMPTZ, INTEGER, TEXT, INTEGER) TO service_role;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (148, 'en_route_location_sharing')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK (preferred: set EN_ROUTE_SHARING_ENABLED=false). Full:
-- BEGIN;
-- DROP FUNCTION IF EXISTS public.record_en_route_location(TEXT, DOUBLE PRECISION, DOUBLE PRECISION, INTEGER, TIMESTAMPTZ, INTEGER, TEXT, INTEGER);
-- DROP FUNCTION IF EXISTS public.start_en_route_share(UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT[]);
-- DROP TABLE IF EXISTS public.booking_en_route_location;
-- ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_en_route_location_consent_coherent_check,
--   DROP CONSTRAINT IF EXISTS profiles_en_route_location_consent_source_check,
--   DROP COLUMN IF EXISTS en_route_location_consent_at, DROP COLUMN IF EXISTS en_route_location_consent_source,
--   DROP COLUMN IF EXISTS en_route_location_consent_version, DROP COLUMN IF EXISTS en_route_location_declined_at;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 148;
-- COMMIT; NOTIFY pgrst, 'reload schema';

-- 154_easer_custom_notices.sql
-- Notices the owner writes to Easers from Easer Notices > Write a notice
-- (owner, 2026-12-24).
--
-- One row per notice: the subject, the message and the audience the owner
-- chose, its status (draft, sending, sent), a revision that every saved change
-- bumps (a send claims only the revision it read), and the figures as last read
-- back. Who received it is never stored here: it is read back from
-- notification_log by each Easer's durable key (easer-notice:custom-<id>:<easerId>),
-- so sent_count, retrying_count and cannot_send_count are a copy of that
-- read-back, refreshed after every press and whenever a notice still sending is
-- opened, not the source of truth. The rules live in api/_easer-custom-notices.js.
--
-- Safe before the code, and the code works before this migration: until 154
-- is recorded in platform_schema_state the owner endpoint answers
-- MIGRATION_154_REQUIRED and saves nothing. The built-in notices never read it.
--
-- Only the service role reads or writes it (owner endpoints). No price, fee,
-- tax or payout column is touched.

BEGIN;

CREATE TABLE IF NOT EXISTS public.easer_custom_notices (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject            TEXT NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 120),
  body               TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  audience           TEXT NOT NULL CHECK (audience IN ('active', 'active_and_suspended')),
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent')),
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_started_at    TIMESTAMPTZ,
  sent_finished_at   TIMESTAMPTZ,
  sent_count         INTEGER CHECK (sent_count IS NULL OR sent_count >= 0),
  retrying_count     INTEGER CHECK (retrying_count IS NULL OR retrying_count >= 0),
  cannot_send_count  INTEGER CHECK (cannot_send_count IS NULL OR cannot_send_count >= 0),
  created_by         TEXT DEFAULT 'owner'
);

-- A draft has not started; a notice that is sending or sent has.
ALTER TABLE public.easer_custom_notices DROP CONSTRAINT IF EXISTS easer_custom_notices_started_check;
ALTER TABLE public.easer_custom_notices ADD CONSTRAINT easer_custom_notices_started_check
  CHECK ((status = 'draft') = (sent_started_at IS NULL));
ALTER TABLE public.easer_custom_notices DROP CONSTRAINT IF EXISTS easer_custom_notices_finished_check;
ALTER TABLE public.easer_custom_notices ADD CONSTRAINT easer_custom_notices_finished_check
  CHECK ((status = 'sent') = (sent_finished_at IS NOT NULL));

CREATE INDEX IF NOT EXISTS idx_easer_custom_notices_created ON public.easer_custom_notices (created_at DESC);

ALTER TABLE public.easer_custom_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.easer_custom_notices FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.easer_custom_notices IS 'Owner-written notices to Easers; rules in api/_easer-custom-notices.js; deliveries are read from notification_log by key, never from this table. Migration 154.';

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (154, 'easer_custom_notices')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK (the built-in notices keep working; Write a notice shows the migration sentence again):
-- BEGIN;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 154;
-- DROP TABLE IF EXISTS public.easer_custom_notices;
-- COMMIT; NOTIFY pgrst, 'reload schema';

-- 147_engagement_email_program.sql
-- The engagement email program (docs/decisions/2026-12-22-engagement-email-program.md,
-- section 12.2; customer programs built 2026-12-24).
--
-- What lives here, and who reads it:
--   email_preferences              per-address, per-category opt-outs. Written by
--                                  /api/unsubscribe (a category link), /api/email-preferences
--                                  (the preference page) and the Resend webhook
--                                  (a spam complaint opts out of every commercial
--                                  category). Rules: api/_email-preferences.js.
--   engagement_programs            one row per program: its mode (off, shadow, live)
--                                  and settings ({ paused }). Every program starts
--                                  OFF. Rules: api/_engagement.js.
--   engagement_content_blocks      the owner's edits to a program's text, one row per
--                                  saved version; the newest active version wins and
--                                  Revert retires it. No price is ever stored here:
--                                  prices are read from the catalog at send time.
--   engagement_calendar_overrides  the owner moving or skipping a computed date for
--                                  one year (api/_engagement-calendar.js computes it).
--   engagement_runs                one row per program, run day and mode: what the run
--                                  found eligible, sent and skipped (with the rows).
--   engagement_sends               one row per (program, period, address) once the email
--                                  has been handed to the delivery path; the unique key
--                                  is what makes a re-run send nothing twice. Delivery,
--                                  bounces, complaints and clicks are read from
--                                  notification_log by delivery_key, never stored twice.
--   notification_log.clicked_at    the first click Resend reported (email.clicked).
--   assemblecash_expiring_lots_v1  the spendable AssembleCash lots of one address and
--                                  its balance, read in one statement so the email's
--                                  expiring amount comes from the same rule as the
--                                  balance (migration 037 assemblecash_available_balance).
--
-- Safe before the code, and the code works before this migration: until 147 is
-- recorded in platform_schema_state the engagement cron logs a skipped run and
-- sends nothing, the owner panel shows the instruction to run 147, and every
-- unsubscribe falls back to email_suppressions (migration 046), so an unsubscribe
-- always works.
--
-- Only the service role reads or writes these tables. No price, fee, tax or
-- payout column is touched.
--
-- Differences from the design SQL, decided at build time:
--   - BEGIN/COMMIT and the platform_schema_state record (as migration 151 ends).
--   - engagement_content_blocks: eyebrow, footnote and photo columns (the owner
--     edits the note's label line, its small print and swaps its photo); no
--     action_target (a link the owner types is never sent); the uniqueness is an
--     index on COALESCE(year, 0) so a year-less block cannot be inserted twice
--     (a plain UNIQUE treats two NULL years as different).
--   - engagement_runs.detail holds the eligible, sent, queued and failed rows, so
--     every figure on the panel opens the rows it counts.
--   - engagement_sends: delivery_key (the notification_log key) in place of
--     notification_log_id, and status 'queued' (handed over, waiting for daytime);
--     no clicked_at / converted_booking_id (clicks live in notification_log,
--     bookings in bookings: one place each).

BEGIN;

CREATE TABLE IF NOT EXISTS public.email_preferences (
  email        TEXT NOT NULL,
  category     TEXT NOT NULL CHECK (category IN ('easer_weekly', 'easer_updates', 'customer_updates', 'customer_reminders')),
  opted_out_at TIMESTAMPTZ,
  source       TEXT NOT NULL DEFAULT 'preference_center'
               CHECK (source IN ('preference_center', 'one_click', 'owner', 'complaint')),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (email, category)
);

CREATE TABLE IF NOT EXISTS public.engagement_programs (
  key        TEXT PRIMARY KEY,
  audience   TEXT NOT NULL CHECK (audience IN ('easer', 'customer')),
  category   TEXT NOT NULL CHECK (category IN ('transactional', 'account', 'easer_updates', 'customer_updates')),
  mode       TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'shadow', 'live')),
  settings   JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every program starts off. The owner turns each one on from the panel.
INSERT INTO public.engagement_programs (key, audience, category) VALUES
  ('easer_weekly', 'easer', 'account'),
  ('easer_welcome_pay', 'easer', 'account'),
  ('easer_welcome_standards', 'easer', 'easer_updates'),
  ('easer_milestone', 'easer', 'easer_updates'),
  ('easer_bank_holiday', 'easer', 'account'),
  ('easer_holiday_note', 'easer', 'easer_updates'),
  ('easer_tax_confirm', 'easer', 'account'),
  ('easer_tax_ready', 'easer', 'account'),
  ('easer_year_review', 'easer', 'easer_updates'),
  ('easer_reactivation', 'easer', 'easer_updates'),
  ('customer_care_check_in', 'customer', 'transactional'),
  ('customer_assemblecash_expiring', 'customer', 'account'),
  ('customer_seasonal', 'customer', 'customer_updates'),
  ('customer_referral', 'customer', 'customer_updates'),
  ('customer_win_back', 'customer', 'customer_updates')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.engagement_content_blocks (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_key TEXT NOT NULL REFERENCES public.engagement_programs(key),
  block_key   TEXT NOT NULL CHECK (char_length(block_key) BETWEEN 1 AND 80),
  year        INT,
  version     INT NOT NULL DEFAULT 1 CHECK (version >= 1),
  subject     TEXT CHECK (subject IS NULL OR char_length(subject) <= 120),
  preheader   TEXT CHECK (preheader IS NULL OR char_length(preheader) <= 90),
  eyebrow     TEXT CHECK (eyebrow IS NULL OR char_length(eyebrow) <= 60),
  headline    TEXT CHECK (headline IS NULL OR char_length(headline) <= 120),
  body_md     TEXT NOT NULL CHECK (char_length(body_md) <= 2000),
  footnote    TEXT CHECK (footnote IS NULL OR char_length(footnote) <= 600),
  action_label TEXT CHECK (action_label IS NULL OR char_length(action_label) <= 40),
  photo       TEXT CHECK (photo IS NULL OR photo ~ '^images/[a-z0-9-]+\.(jpg|png)$'),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'skipped', 'retired')),
  saved_by    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS engagement_content_blocks_version_key
  ON public.engagement_content_blocks (program_key, block_key, COALESCE(year, 0), version);

CREATE TABLE IF NOT EXISTS public.engagement_calendar_overrides (
  event_key  TEXT NOT NULL,
  year       INT NOT NULL,
  event_date DATE,
  skip       BOOLEAN NOT NULL DEFAULT false,
  note       TEXT CHECK (note IS NULL OR char_length(note) <= 200),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_key, year)
);
-- A row moves a date or skips it; one with neither says nothing.
ALTER TABLE public.engagement_calendar_overrides DROP CONSTRAINT IF EXISTS engagement_calendar_overrides_says_something;
ALTER TABLE public.engagement_calendar_overrides ADD CONSTRAINT engagement_calendar_overrides_says_something
  CHECK (skip OR event_date IS NOT NULL);

CREATE TABLE IF NOT EXISTS public.engagement_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_key TEXT NOT NULL REFERENCES public.engagement_programs(key),
  period_key  TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('shadow', 'live')),
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  eligible    INT NOT NULL DEFAULT 0 CHECK (eligible >= 0),
  sent        INT NOT NULL DEFAULT 0 CHECK (sent >= 0),
  skipped     JSONB NOT NULL DEFAULT '{}'::jsonb,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  error       TEXT,
  UNIQUE (program_key, period_key, mode)
);
CREATE INDEX IF NOT EXISTS engagement_runs_program_started_idx ON public.engagement_runs (program_key, started_at DESC);

CREATE TABLE IF NOT EXISTS public.engagement_sends (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_key    TEXT NOT NULL REFERENCES public.engagement_programs(key),
  period_key     TEXT NOT NULL,
  recipient_type TEXT NOT NULL CHECK (recipient_type IN ('easer', 'customer')),
  recipient_id   UUID,
  email          TEXT NOT NULL,
  block_key      TEXT,
  category       TEXT NOT NULL CHECK (category IN ('transactional', 'account', 'easer_updates', 'customer_updates')),
  status         TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'skipped', 'failed')),
  skip_reason    TEXT,
  delivery_key   TEXT,
  sent_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (program_key, period_key, email)
);
CREATE INDEX IF NOT EXISTS engagement_sends_email_sent_idx ON public.engagement_sends (email, sent_at DESC);
CREATE INDEX IF NOT EXISTS engagement_sends_program_sent_idx ON public.engagement_sends (program_key, sent_at DESC);

ALTER TABLE public.notification_log ADD COLUMN IF NOT EXISTS clicked_at TIMESTAMPTZ;

-- The spendable lots of one address, and its balance from the one balance rule.
-- The lot filter is the FILTER of assemblecash_available_balance (migration 037),
-- word for word; scripts/test-engagement-emails.mjs fails if the two drift.
CREATE OR REPLACE FUNCTION public.assemblecash_expiring_lots_v1(p_email TEXT)
RETURNS TABLE (lot_id UUID, booking_ref TEXT, amount_cents INTEGER, expires_at TIMESTAMPTZ, balance_cents INTEGER)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH spendable AS (
    SELECT ledger.id, ledger.booking_ref, ledger.amount_earned_cents, ledger.expires_at
      FROM public.assemblecash_ledger ledger
      LEFT JOIN public.bookings source_booking ON source_booking.id = ledger.booking_id
     WHERE ledger.customer_email = LOWER(BTRIM(COALESCE(p_email, '')))
       AND ledger.status = 'available'
       AND (ledger.expires_at IS NULL OR ledger.expires_at > NOW())
       AND ledger.amount_earned_cents > 0
       AND source_booking.status = 'completed'
       AND source_booking.payment_status = 'captured'
       AND source_booking.financial_operation_key IS NULL
       AND source_booking.financial_reconciliation_required_at IS NULL
       AND source_booking.assemblecash_earned_cents = ledger.amount_earned_cents
  ), balance AS (
    SELECT public.assemblecash_available_balance(p_email) AS cents
  )
  SELECT s.id, s.booking_ref, s.amount_earned_cents, s.expires_at, b.cents
    FROM spendable s CROSS JOIN balance b
  UNION ALL
  SELECT NULL::UUID, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, b.cents
    FROM balance b
   WHERE NOT EXISTS (SELECT 1 FROM spendable);
$$;

REVOKE ALL ON FUNCTION public.assemblecash_expiring_lots_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assemblecash_expiring_lots_v1(TEXT) TO service_role;

ALTER TABLE public.email_preferences             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_programs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_content_blocks     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_calendar_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_runs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_sends              ENABLE ROW LEVEL SECURITY;
-- No policies: service role only, matching migrations 046 and 057.
REVOKE ALL ON TABLE public.email_preferences FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.engagement_programs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.engagement_content_blocks FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.engagement_calendar_overrides FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.engagement_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.engagement_sends FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.email_preferences IS 'Per-category email opt-outs; rules in api/_email-preferences.js; email_suppressions stays the all-marketing list. Migration 147.';
COMMENT ON TABLE public.engagement_programs IS 'Engagement program modes (off, shadow, live) and settings; rules in api/_engagement.js. Migration 147.';
COMMENT ON TABLE public.engagement_content_blocks IS 'Owner edits to engagement email text, one row per version; never a price. Migration 147.';
COMMENT ON TABLE public.engagement_calendar_overrides IS 'Owner moves or skips of computed engagement dates, per year; dates in api/_engagement-calendar.js. Migration 147.';
COMMENT ON TABLE public.engagement_runs IS 'One row per engagement program, run day and mode, with the rows behind every figure. Migration 147.';
COMMENT ON TABLE public.engagement_sends IS 'One row per program, period and address handed to the delivery path; delivery is read from notification_log by delivery_key. Migration 147.';

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (147, 'engagement_email_program')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-back (run after applying):
--   SELECT migration_number, migration_name FROM public.platform_schema_state WHERE migration_number = 147;
--   SELECT key, audience, category, mode FROM public.engagement_programs ORDER BY key;   -- 15 rows, every mode 'off'
--
-- ROLLBACK (the cron then logs "migration 147 is not applied" and sends nothing;
-- unsubscribe keeps working through email_suppressions):
-- BEGIN;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 147;
-- DROP FUNCTION IF EXISTS public.assemblecash_expiring_lots_v1(TEXT);
-- DROP TABLE IF EXISTS public.engagement_sends;
-- DROP TABLE IF EXISTS public.engagement_runs;
-- DROP TABLE IF EXISTS public.engagement_calendar_overrides;
-- DROP TABLE IF EXISTS public.engagement_content_blocks;
-- DROP TABLE IF EXISTS public.engagement_programs;
-- DROP TABLE IF EXISTS public.email_preferences;
-- ALTER TABLE public.notification_log DROP COLUMN IF EXISTS clicked_at;
-- COMMIT; NOTIFY pgrst, 'reload schema';

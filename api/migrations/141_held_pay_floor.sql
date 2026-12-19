-- 141: Held-Pay Floor. Easer pay that is owed stays in Stripe.
--
-- WHY. AAE-JMVJPSQXFJ (2026-12): an owner pause held an Easer's $352.37 past the
-- day the customer's charge settled. Stripe's automatic daily payout then sent
-- that money to the bank, and the resumed transfer was refused with
-- balance_insufficient. The release cron kept its lock on the booking, so the
-- payout could never be retried, re-paused or refunded.
--
-- This migration adds:
--   - bookings: the charge settlement cache, the "waiting for Stripe funds"
--     state, the last Stripe answer, and a transfer revision so a refused
--     transfer is retried under a new idempotency key;
--   - platform_held_pay_floor: every decision about the platform's Stripe
--     minimum balance, applied or not (history and rollback baseline);
--   - easer_pay_funding: one row per automatic top-up that funds an Easer payout.
--
-- The rules live in api/_easer-pay-in-stripe.js. Crons: api/cron/release-payouts.js
-- and api/cron/held-pay-floor.js. Code is safe before this runs: release-payouts
-- falls back to its old select and keeps paying; the floor cron records nothing
-- and writes nothing to Stripe.
--
-- No price, fee, tax or payout amount column is touched.

BEGIN;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS stripe_source_charge_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_funds_available_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS connect_transfer_waiting_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS connect_transfer_last_error TEXT,
  ADD COLUMN IF NOT EXISTS connect_transfer_last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS connect_transfer_revision INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_connect_transfer_revision_check;
ALTER TABLE public.bookings ADD CONSTRAINT bookings_connect_transfer_revision_check
  CHECK (connect_transfer_revision >= 0 AND connect_transfer_revision <= 50);

CREATE INDEX IF NOT EXISTS idx_bookings_connect_waiting
  ON public.bookings (connect_transfer_waiting_since)
  WHERE connect_transfer_waiting_since IS NOT NULL;

-- Every floor decision, applied or not. History for the owner, rollback baseline.
CREATE TABLE IF NOT EXISTS public.platform_held_pay_floor (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL,
  floor_cents INTEGER,
  previous_floor_cents INTEGER,
  stripe_confirmed_floor_cents INTEGER,
  base_cents INTEGER NOT NULL,
  owed_cents INTEGER NOT NULL DEFAULT 0,
  owed_booking_ids UUID[] NOT NULL DEFAULT '{}',
  available_cents INTEGER,
  pending_cents INTEGER,
  payout_interval TEXT,
  error TEXT
);
ALTER TABLE public.platform_held_pay_floor DROP CONSTRAINT IF EXISTS platform_held_pay_floor_status_check;
ALTER TABLE public.platform_held_pay_floor ADD CONSTRAINT platform_held_pay_floor_status_check
  CHECK (status IN ('baseline','applied','unchanged','computed_only','capped','refused','restored','skipped_read_error'));
CREATE INDEX IF NOT EXISTS idx_platform_held_pay_floor_created ON public.platform_held_pay_floor (created_at DESC);

-- One row per automatic top-up that funds a specific Easer payout.
CREATE TABLE IF NOT EXISTS public.easer_pay_funding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES public.bookings(id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  due_cents INTEGER NOT NULL CHECK (due_cents > 0),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  available_cents_at_request INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested',
  stripe_topup_id TEXT UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  expected_available_at TIMESTAMPTZ,
  failure_code TEXT,
  failure_message TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (booking_id, seq)
);
ALTER TABLE public.easer_pay_funding DROP CONSTRAINT IF EXISTS easer_pay_funding_status_check;
ALTER TABLE public.easer_pay_funding ADD CONSTRAINT easer_pay_funding_status_check
  CHECK (status IN ('requested','needs_owner_ok','pending','succeeded','used','failed','canceled','reversed','refused','not_needed'));
CREATE UNIQUE INDEX IF NOT EXISTS easer_pay_funding_one_open_per_booking
  ON public.easer_pay_funding (booking_id)
  WHERE status IN ('requested','needs_owner_ok','pending','succeeded');

ALTER TABLE public.platform_held_pay_floor ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.easer_pay_funding ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_held_pay_floor FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.easer_pay_funding FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.platform_held_pay_floor IS
  'Stripe platform minimum balance decisions. Rule: api/_easer-pay-in-stripe.js. Cron: api/cron/held-pay-floor.js.';
COMMENT ON TABLE public.easer_pay_funding IS
  'Automatic Stripe top-ups that fund an Easer payout whose charge was already paid to the bank. Rule: api/_easer-pay-in-stripe.js.';

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (141, 'held_pay_floor')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

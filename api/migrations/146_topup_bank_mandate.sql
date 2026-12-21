-- 146: The bank automatic Easer-pay top-ups pull from, and the owner's OK.
--
-- WHY. 2026-12-21, AAE-JMVJPSQXFJ: Stripe refused the automatic top-up for
-- Luis's $352.37: the platform's default bank account "must have an active
-- mandate". A top-up names no bank, so Stripe pulls from the default one, and
-- that now needs the owner's OK (a mandate) set up through a SetupIntent. The
-- owner gives it by pressing Allow bank pulls in Live Ops; only that press
-- creates it, never a deploy or a cron. Every new top-up then names the bank
-- as a PaymentMethod (api/_topup-bank-mandate.js owns the rule).
--
-- One row per currency (only USD): which PaymentMethod top-ups name, the
-- SetupIntent and mandate Stripe made for it, whether Stripe may pull now,
-- and why not when it may not. Stripe stays the truth: a stored state that
-- waits on Stripe (requires_action, confirming) is read again from Stripe,
-- and a top-up Stripe refused with this PaymentMethod for a reason only the
-- owner fixes sets it back to needs_owner.
--
-- Safe before the code, and the code works before this migration: without
-- the table the OK is read from Stripe on each run (read-only) and the floor
-- cron logs "migration 146 is not applied".
--
-- No price, fee, tax or payout amount column is touched.

BEGIN;

CREATE TABLE IF NOT EXISTS public.platform_topup_funding_source (
  currency TEXT PRIMARY KEY DEFAULT 'usd',
  status TEXT NOT NULL,
  reason TEXT,
  payment_method_id TEXT,
  bank_account_id TEXT,
  setup_intent_id TEXT,
  mandate_id TEXT,
  mandate_status TEXT,
  microdeposit_type TEXT,
  microdeposit_arrival_at TIMESTAMPTZ,
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  activated_at TIMESTAMPTZ,
  set_by TEXT,
  consented_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.platform_topup_funding_source DROP CONSTRAINT IF EXISTS platform_topup_funding_source_currency_check;
ALTER TABLE public.platform_topup_funding_source ADD CONSTRAINT platform_topup_funding_source_currency_check
  CHECK (currency IN ('usd'));

ALTER TABLE public.platform_topup_funding_source DROP CONSTRAINT IF EXISTS platform_topup_funding_source_status_check;
ALTER TABLE public.platform_topup_funding_source ADD CONSTRAINT platform_topup_funding_source_status_check
  CHECK (status IN ('active','needs_owner','requires_action','confirming'));

ALTER TABLE public.platform_topup_funding_source DROP CONSTRAINT IF EXISTS platform_topup_funding_source_reason_check;
ALTER TABLE public.platform_topup_funding_source ADD CONSTRAINT platform_topup_funding_source_reason_check
  CHECK (reason IN ('bank_unverified','mandate_missing','payment_method_not_enabled','invalid_payment_method','verification_failed','refused'));

ALTER TABLE public.platform_topup_funding_source DROP CONSTRAINT IF EXISTS platform_topup_funding_source_microdeposit_type_check;
ALTER TABLE public.platform_topup_funding_source ADD CONSTRAINT platform_topup_funding_source_microdeposit_type_check
  CHECK (microdeposit_type IN ('amounts','descriptor_code'));

ALTER TABLE public.platform_topup_funding_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_topup_funding_source FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.platform_topup_funding_source IS
  'The bank automatic Easer-pay top-ups pull from (a us_bank_account PaymentMethod of the platform) and whether Stripe may pull from it (the mandate the owner gave with Allow bank pulls). One row per currency. Owner: api/_topup-bank-mandate.js. Migration 146.';

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (146, 'topup_bank_mandate')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================
-- Migration 143: tips charged by AssembleAtEase and passed to the Easers
--
-- Owner rulings, 2026-12-20: a tip is charged by us and passed in full to the
-- Easers on the job (split between them on a crew job, in proportion to each
-- one's pay); tips are the Easers' income and their tax. The rules live in
-- api/booking/_tips.js. The contractor agreement is NOT changed here: its tips
-- clause and the review-integrity clause wait for the owner's sign-off and
-- will ship with their own migration (backlog AGREEMENT-TIPS-REVIEW-INTEGRITY).
--
-- 1. booking_tip_transfers: one row per Easer per tip (their share, the Stripe
--    transfer that paid it, what was taken back). Before this runs, the code
--    records the same facts as financial_event_audit rows (event_type
--    'tip_allocation') and reads them from there; verified against the real
--    missing-table error PGRST205 on 2026-12-20.
-- 2. booking_tips.status gains partially_refunded, dispute_won, dispute_lost.
--    Before this runs, the code writes the nearest older status (succeeded,
--    succeeded, disputed) and refunded_cents carries the exact amount.
-- 3. Corrects migration 081's header: new tips are platform charges
--    (stripe_account_id = 'platform'); rows charged on an Easer's own account
--    keep their acct_ id. stripe_fee_cents on a platform tip is OUR cost.
--
-- No booking, payment, payout or price column is touched. Safe to re-run.
-- ============================================================

BEGIN;

-- 1. Each Easer's share of a tip ------------------------------------------
CREATE TABLE IF NOT EXISTS public.booking_tip_transfers (
  id                            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tip_id                        UUID        NOT NULL REFERENCES public.booking_tips(id) ON DELETE RESTRICT,
  booking_id                    UUID        NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  easer_id                      UUID        NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  role                          TEXT,
  amount_cents                  INTEGER     NOT NULL,
  share_basis                   TEXT        NOT NULL,
  pay_cents                     INTEGER,
  stripe_transfer_id            TEXT,
  stripe_destination_account_id TEXT,
  status                        TEXT        NOT NULL DEFAULT 'pending',
  status_reason                 TEXT,
  reversed_cents                INTEGER     NOT NULL DEFAULT 0,
  attempts                      INTEGER     NOT NULL DEFAULT 0,
  funds_available_at            TIMESTAMPTZ,
  sent_at                       TIMESTAMPTZ,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT booking_tip_transfers_tip_easer_key UNIQUE (tip_id, easer_id)
);

-- Separate ALTERs so scripts/check-status-constraint-drift.mjs can see them.
ALTER TABLE public.booking_tip_transfers DROP CONSTRAINT IF EXISTS booking_tip_transfers_status_check;
ALTER TABLE public.booking_tip_transfers ADD CONSTRAINT booking_tip_transfers_status_check
  CHECK (status IN ('pending', 'sending', 'sent', 'waiting', 'cancelled'));

ALTER TABLE public.booking_tip_transfers DROP CONSTRAINT IF EXISTS booking_tip_transfers_share_basis_check;
ALTER TABLE public.booking_tip_transfers ADD CONSTRAINT booking_tip_transfers_share_basis_check
  CHECK (share_basis IN ('solo', 'pay_share', 'equal'));

ALTER TABLE public.booking_tip_transfers DROP CONSTRAINT IF EXISTS booking_tip_transfers_amounts_check;
ALTER TABLE public.booking_tip_transfers ADD CONSTRAINT booking_tip_transfers_amounts_check
  CHECK (amount_cents >= 0 AND reversed_cents >= 0 AND reversed_cents <= amount_cents AND attempts >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_tip_transfers_transfer
  ON public.booking_tip_transfers (stripe_transfer_id)
  WHERE stripe_transfer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_booking_tip_transfers_easer
  ON public.booking_tip_transfers (easer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_booking_tip_transfers_unsent
  ON public.booking_tip_transfers (status)
  WHERE status IN ('pending', 'sending', 'waiting');

COMMENT ON TABLE public.booking_tip_transfers IS
  'Each Easer''s share of a tip: amount, the Stripe transfer that paid it (source_transaction = the tip charge), and what a refund or lost dispute took back. Rules: api/booking/_tips.js. Never platform revenue, never payout_ledger.';

-- Server-only. Easers and the owner read through the API.
ALTER TABLE public.booking_tip_transfers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_tip_transfers FROM PUBLIC, anon, authenticated;

-- Shares written before this table existed live in financial_event_audit
-- (event_type 'tip_allocation'); the newest row per tip and Easer is the state.
INSERT INTO public.booking_tip_transfers
  (tip_id, booking_id, easer_id, role, amount_cents, share_basis, pay_cents, stripe_transfer_id,
   stripe_destination_account_id, status, status_reason, reversed_cents, attempts, funds_available_at, sent_at, created_at, updated_at)
SELECT DISTINCT ON ((a.metadata->>'tipId'), (a.metadata->>'easerId'))
       (a.metadata->>'tipId')::uuid,
       t.booking_id,
       (a.metadata->>'easerId')::uuid,
       a.metadata->>'role',
       COALESCE((a.metadata->>'amountCents')::int, 0),
       COALESCE(a.metadata->>'basis', 'solo'),
       NULLIF(a.metadata->>'payCents', '')::int,
       NULLIF(a.metadata->>'stripeTransferId', ''),
       NULLIF(a.metadata->>'destinationAccountId', ''),
       COALESCE(a.metadata->>'status', 'pending'),
       NULLIF(a.metadata->>'statusReason', ''),
       COALESCE((a.metadata->>'reversedCents')::int, 0),
       COALESCE((a.metadata->>'attempts')::int, 0),
       NULLIF(a.metadata->>'fundsAvailableAt', '')::timestamptz,
       NULLIF(a.metadata->>'sentAt', '')::timestamptz,
       a.created_at,
       a.created_at
  FROM public.financial_event_audit a
  JOIN public.booking_tips t ON t.id = (a.metadata->>'tipId')::uuid
 WHERE a.event_type = 'tip_allocation'
   AND a.metadata ? 'tipId'
   AND a.metadata ? 'easerId'
 ORDER BY (a.metadata->>'tipId'), (a.metadata->>'easerId'), a.created_at DESC
ON CONFLICT (tip_id, easer_id) DO NOTHING;

-- 2. Tip statuses for partial refunds and dispute outcomes ----------------
ALTER TABLE public.booking_tips DROP CONSTRAINT IF EXISTS booking_tips_status_check;
ALTER TABLE public.booking_tips ADD CONSTRAINT booking_tips_status_check
  CHECK (status IN ('pending', 'succeeded', 'partially_refunded', 'refunded', 'disputed', 'dispute_won', 'dispute_lost', 'failed'));

-- 3. What a tip row means now ---------------------------------------------
COMMENT ON TABLE public.booking_tips IS
  'A customer tip. Since 2026-12-20 charged on the platform account (stripe_account_id = ''platform'') and passed in full to the Easers by Stripe transfer (booking_tip_transfers); stripe_fee_cents is then our cost and easer_net_cents the full amount. Rows with an acct_ id were charged on the Easer''s own account (migration 081). Never platform revenue. Rules: api/booking/_tips.js.';

DO $do$
BEGIN
  IF to_regclass('public.platform_schema_state') IS NOT NULL THEN
    INSERT INTO public.platform_schema_state (migration_number, migration_name)
    VALUES (143, '143_tips_platform_charges_2026_12_20')
    ON CONFLICT (migration_number) DO NOTHING;
  END IF;
END;
$do$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- -- Verify -----------------------------------------------------------------
SELECT to_regclass('public.booking_tip_transfers') AS tip_transfers_table;
-- Expected: booking_tip_transfers

SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'booking_tips_status_check';
-- Expected: includes partially_refunded, dispute_won, dispute_lost

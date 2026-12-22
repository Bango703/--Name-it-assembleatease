-- 144: Low-rating review cases get their own source; reviews stop being
-- readable with the public key.
--
-- WHY (two changes, one review flow):
--
-- 1. A 1-2 star review now opens a quality case (api/_review-alerts.js,
--    openReviewCase) with source 'customer_review' and source_ref
--    'customer_review:<booking id>'. operations_cases_source_check (migration
--    053) does not list that source, so the database refuses it. Until this
--    migration runs, the code catches the refusal (23514) and opens the same
--    case as 'customer_report' with the same source_ref. Live Ops and the
--    review-ask rules read the source_ref, so nothing is lost either way; this
--    only lets Cases label the case as what it is.
--
-- 2. Policy "public_read_approved" (migrations 003 and 007) let anyone holding
--    the public anon key read every approved review row: customer name, booking
--    id, Easer id, rating and comment. No browser, app or page reads reviews
--    with that key (checked 2026-12-21: every reader is a server route using the
--    service role). GET /api/review, the one public reader, now returns a first
--    name and last initial only. Dropping the policy leaves RLS on with no
--    policy for anon or authenticated, so both read nothing; the service role
--    bypasses RLS and is unaffected.
--
-- Safe before the code and after it: the code never depends on this migration
-- (the case falls back as above; no route reads reviews with the anon key).
-- Reversible: re-create the policy from migration 007 and restore the old
-- source list.
--
-- No price, fee, tax, payout or booking status column is touched.

BEGIN;

ALTER TABLE public.operations_cases
  DROP CONSTRAINT IF EXISTS operations_cases_source_check;
ALTER TABLE public.operations_cases
  ADD CONSTRAINT operations_cases_source_check CHECK (
    source IN (
      'contact_form', 'booking', 'customer_report', 'customer_review',
      'easer_report', 'stripe', 'owner', 'system'
    )
  );

DROP POLICY IF EXISTS "public_read_approved" ON public.reviews;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (144, 'review_flow')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

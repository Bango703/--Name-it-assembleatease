-- 155_close_public_execute_and_waitlist_insert.sql
-- Two openings the Supabase Security Advisor listed on 2026-12-25, both
-- reachable with the public (anon) key that ships in the site's JavaScript.
--
-- 1. Migration 068 meant apply_resend_delivery_event_v1 and
--    reconcile_resend_delivery_events_v1 for the server only. It revoked them
--    FROM PUBLIC, but Supabase grants EXECUTE on public functions to anon and
--    authenticated directly, so both roles could still call them through
--    /rest/v1/rpc. Anyone holding the anon key could insert rows into
--    email_provider_events and, given a Resend message id, rewrite that
--    email's delivery status. The only callers are the Resend webhook
--    (api/webhooks/resend.js) and sendEmail's early-event reconcile
--    (api/_email.js), both on the service role (getSupabase). Every other
--    definer function in api/migrations already revokes from anon and
--    authenticated; scripts/test-definer-revoke-anon.mjs now holds that.
--
-- 2. The policy waitlist_insert_public let anon and authenticated insert
--    straight into assembler_waitlist, skipping /api/waitlist's validation
--    and rate limit. Nothing uses it: the apply page posts to /api/waitlist,
--    and every reader and writer of the table is a server route on the
--    service role, which bypasses RLS. RLS stays on, so with no policy the
--    table is closed to the anon key, like the 51 other server-only tables.
--
-- No behavior changes for any customer, Easer or owner screen. No price, fee,
-- tax, payout or booking column is touched.

BEGIN;

REVOKE EXECUTE ON FUNCTION public.apply_resend_delivery_event_v1(TEXT, TEXT, TEXT, TIMESTAMPTZ, JSONB)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reconcile_resend_delivery_events_v1(TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_resend_delivery_event_v1(TEXT, TEXT, TEXT, TIMESTAMPTZ, JSONB)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_resend_delivery_events_v1(TEXT)
  TO service_role;

-- Already closed in production (by hand, never in a migration): recorded here
-- so a rebuilt database matches. The active-jobs pair is called only by
-- adjustActiveJobs (api/booking/_active-jobs.js) with the service client;
-- no code calls increment_completed_jobs.
REVOKE EXECUTE ON FUNCTION public.increment_completed_jobs(UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.increment_active_jobs(UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.decrement_active_jobs(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_completed_jobs(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_active_jobs(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.decrement_active_jobs(UUID) TO service_role;

DROP POLICY IF EXISTS waitlist_insert_public ON public.assembler_waitlist;
ALTER TABLE public.assembler_waitlist ENABLE ROW LEVEL SECURITY;

-- 3. Records only. The 2026-12-25 audit checked these four against production
--    (read-only) and found their effect in place, but no row for them:
--      071  nothing left to repair (0 stuck waived Easers, 0 with no status);
--      101  trg_guard_crew_assignment_handoff present and enabled (it was
--           installed by an earlier copy that recorded itself as row 98, the
--           name row 98 still carries; 098_payment_recovery_replacement's
--           constraint is also in place);
--      116  owner_business_expenses table and its function present;
--      117  reserve_review_reward_v1 has the fix that keeps one code off two
--           bookings.
--    No code reads these rows; this only makes the record match production.
INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (71, '071_fix_owner_added_easer_fee_waiver_state'),
       (101, '101_guard_crew_assignment_handoff'),
       (116, '116_owner_business_expenses'),
       (117, '117_review_reward_codes'),
       (155, 'close_public_execute_and_waitlist_insert')
ON CONFLICT (migration_number) DO NOTHING;
COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-back (run after applying): every row false, then 0 policies.
--   SELECT p.oid::regprocedure,
--          has_function_privilege('anon', p.oid, 'execute') AS anon_exec,
--          has_function_privilege('authenticated', p.oid, 'execute') AS auth_exec
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('apply_resend_delivery_event_v1', 'reconcile_resend_delivery_events_v1');
--   SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'assembler_waitlist';
--
-- ROLLBACK (reopens both; only if a server call starts failing with 42501):
-- BEGIN;
-- GRANT EXECUTE ON FUNCTION public.apply_resend_delivery_event_v1(TEXT, TEXT, TEXT, TIMESTAMPTZ, JSONB) TO anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.reconcile_resend_delivery_events_v1(TEXT) TO anon, authenticated;
-- CREATE POLICY waitlist_insert_public ON public.assembler_waitlist FOR INSERT TO anon, authenticated WITH CHECK (true);
-- DELETE FROM public.platform_schema_state WHERE migration_number IN (71, 101, 116, 117, 155);
-- COMMIT;

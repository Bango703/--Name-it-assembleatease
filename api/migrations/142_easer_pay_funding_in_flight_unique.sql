-- 142: A bank transfer that arrived no longer blocks the next one for its booking.
--
-- WHY. Migration 141 allowed one bank transfer (top-up) per booking while it
-- was requested, waiting for the owner's OK, pending OR succeeded. A succeeded
-- top-up stays succeeded until a transfer uses it, so a payout still short
-- after its top-up arrived (the balance was drawn by an older payout, or the
-- owner's OK sent less than the payout needed) could never be asked for the
-- rest: the second row was refused by this index.
--
-- The planner now counts Stripe's own money (the available balance plus
-- top-ups whose money is still on its way, read from Stripe's list) and asks
-- only for what is still missing, under the next seq. One request in flight
-- per booking is still the rule; an arrived one is no longer in flight.
-- The rule lives in api/_easer-pay-in-stripe.js (IN_FLIGHT_FUNDING_STATUSES).
--
-- Safe before the code: the old code never writes a second row while one is
-- succeeded, so the narrower index changes nothing it does. Without this
-- migration the new code fails closed: the second insert is refused, nothing
-- is asked, and the floor cron logs "Migration 142 is not applied".
--
-- No price, fee, tax or payout amount column is touched.

BEGIN;

DROP INDEX IF EXISTS public.easer_pay_funding_one_open_per_booking;
CREATE UNIQUE INDEX IF NOT EXISTS easer_pay_funding_one_in_flight_per_booking
  ON public.easer_pay_funding (booking_id)
  WHERE status IN ('requested','needs_owner_ok','pending');

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (142, 'easer_pay_funding_in_flight_unique')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

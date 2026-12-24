-- 149_required_crew_size.sql
-- How many pros a booking was sold as (owner build, 2026-12-24, playset sizes).
--
-- api/booking.js writes the largest crew any cart line needs in the catalog
-- (assets/js/booking-source-of-truth.js `crew`, read through
-- requiredCrewSizeForLines in api/_pricing.js). A booking needing more than one
-- pro is never offered to a single pro: dispatchBooking in
-- api/booking/_dispatch-internal.js refuses it with CREW_ASSIGNMENT_REQUIRED
-- ("2-person job: assign both pros") and sets needs_manual_dispatch, for the
-- automatic round and the owner's Dispatch Now alike. Approving a quote does not
-- clear it.
--
-- Safe before the code, and the code works before this migration: a missing
-- column is retried without it on insert (PGRST204 / 42703), and dispatch then
-- derives the crew from booking_items through the same catalog lookup.
-- Every earlier booking defaults to 1, except one carrying the two-pro size
-- (backfilled below), so nothing already booked changes otherwise.
--
-- No price, fee, tax or payout column is touched.

BEGIN;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS required_crew_size SMALLINT NOT NULL DEFAULT 1;

ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_required_crew_size_check;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_required_crew_size_check CHECK (required_crew_size BETWEEN 1 AND 4);

-- A booking made after the code shipped but before this ran was saved without
-- the column; give it the crew its lines need, so applying this never lifts a
-- hold. The two-pro playset size is the only catalog line with crew 2.
UPDATE public.bookings b
   SET required_crew_size = 2
 WHERE b.required_crew_size = 1
   AND EXISTS (
     SELECT 1 FROM public.booking_items i
      WHERE i.booking_id = b.id
        AND i.item_name = 'Playset, two pros (manual says 9 hours or more): custom quote'
   );

COMMENT ON COLUMN public.bookings.required_crew_size IS
  'Pros the booking was sold as, from the catalog crew of its largest line. Above 1, dispatch holds it for the owner to assign every pro.';

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (149, 'required_crew_size')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

-- The API sees the new column at once, not after the next cache reload.
NOTIFY pgrst, 'reload schema';

-- ROLLBACK (code keeps working without the column):
-- BEGIN;
-- ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_required_crew_size_check;
-- ALTER TABLE public.bookings DROP COLUMN IF EXISTS required_crew_size;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 149;
-- COMMIT; NOTIFY pgrst, 'reload schema';

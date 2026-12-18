-- 140: The owner's block list for senders.
--
-- WHY. Owner, 2026-12-17: "i need to block this email from sending any case or
-- recieving any information". One sender submitted the website contact form six
-- times in nine days. Each submission opened a case, emailed the owner, emailed
-- the sender a confirmation and added them to the CRM. There was no way to stop
-- it: email_suppressions is the marketing unsubscribe list and does not apply
-- to support mail.
--
-- One row per blocked address or domain. A domain block covers its subdomains.
-- The rule (who is blocked, and which addresses can never be) lives in
-- api/_contact-blocks.js; the owner adds and removes rows through
-- /api/owner/contact-blocks. Blocked inbound forms create nothing and answer
-- like a normal success; blocked outbound email is not sent.
--
-- No booking, payment, payout or price column is touched. Code is safe before
-- this runs: every reader fails open (nobody is treated as blocked), and the
-- owner API answers that this migration is needed.
--
-- No seed row: the owner blocks addresses from the dashboard after deploy.

BEGIN;

CREATE TABLE IF NOT EXISTS public.contact_blocks (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            TEXT        NOT NULL,
  value           TEXT        NOT NULL,
  reason          TEXT,
  source_case_id  UUID        REFERENCES public.operations_cases(id) ON DELETE SET NULL,
  created_by      TEXT        NOT NULL DEFAULT 'owner',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT contact_blocks_kind_value_key UNIQUE (kind, value)
);

-- Separate ALTERs so scripts/check-status-constraint-drift.mjs can see them.
ALTER TABLE public.contact_blocks DROP CONSTRAINT IF EXISTS contact_blocks_kind_check;
ALTER TABLE public.contact_blocks ADD CONSTRAINT contact_blocks_kind_check CHECK (kind IN ('email', 'domain'));

ALTER TABLE public.contact_blocks DROP CONSTRAINT IF EXISTS contact_blocks_value_check;
ALTER TABLE public.contact_blocks ADD CONSTRAINT contact_blocks_value_check
  CHECK (value = lower(value) AND char_length(value) BETWEEN 3 AND 254);

ALTER TABLE public.contact_blocks DROP CONSTRAINT IF EXISTS contact_blocks_reason_check;
ALTER TABLE public.contact_blocks ADD CONSTRAINT contact_blocks_reason_check
  CHECK (reason IS NULL OR char_length(reason) <= 500);

COMMENT ON TABLE public.contact_blocks IS
  'Owner block list: an address or a domain that may not open cases or receive email. Rule: api/_contact-blocks.js. Managed at /api/owner/contact-blocks.';

-- Server-only. The owner dashboard reads and writes through /api/owner/contact-blocks.
ALTER TABLE public.contact_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contact_blocks FROM PUBLIC, anon, authenticated;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (140, 'contact_blocks')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

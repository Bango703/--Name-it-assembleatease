-- 136: Autonomous partner outreach.
--
-- WHY. Owner, 2026-12-03: "i need this all automated ... outbound and inbound,
-- just fully operating like a marketing team." The Partners panel (104) was a
-- manual tracker: 533 leads, 10 contacted by hand, nothing sent by the platform.
--
-- Agents research each partner from its own website, write short emails about
-- that business, send them from a separate outreach mailbox, follow up, read the
-- replies and answer them. This migration holds what they need:
--   * partner_leads: what research found and where each lead stands in outreach;
--   * partner_outreach_messages: every email sent and received, threaded;
--   * partner_outreach_control: one row with the pause switch, the date the
--     mailbox first sent (for the warm-up ramp), and the inbox read position.
--
-- State values are owned by api/_outreach-facts.js; the CHECKs below list the
-- same values (scripts/test-partner-outreach.mjs holds them equal). No booking,
-- payment, payout or dispatch column is touched.
--
-- Code is safe before this runs: the outreach cron and the owner panel report
-- the tables as missing and nothing is researched, written or sent.

BEGIN;

ALTER TABLE public.partner_leads
  ADD COLUMN IF NOT EXISTS email_source      TEXT,
  ADD COLUMN IF NOT EXISTS contact_name      TEXT,
  ADD COLUMN IF NOT EXISTS research          JSONB,
  ADD COLUMN IF NOT EXISTS researched_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS outreach_state    TEXT NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS outreach_touches  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_touch_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_reply_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS opted_out_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS outreach_error    TEXT;

ALTER TABLE public.partner_leads DROP CONSTRAINT IF EXISTS partner_leads_outreach_state_check;
ALTER TABLE public.partner_leads ADD CONSTRAINT partner_leads_outreach_state_check
  CHECK (outreach_state IN ('new', 'no_email', 'not_a_fit', 'ready', 'active', 'replied', 'finished', 'opted_out', 'bounced'));

ALTER TABLE public.partner_leads DROP CONSTRAINT IF EXISTS partner_leads_email_source_check;
ALTER TABLE public.partner_leads ADD CONSTRAINT partner_leads_email_source_check
  CHECK (email_source IS NULL OR email_source IN ('maps', 'website', 'manual'));

CREATE INDEX IF NOT EXISTS idx_partner_leads_outreach_state ON public.partner_leads(outreach_state);
CREATE INDEX IF NOT EXISTS idx_partner_leads_next_touch ON public.partner_leads(next_touch_at)
  WHERE next_touch_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.partner_outreach_messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id      UUID NOT NULL REFERENCES public.partner_leads(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL,
  step            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'draft',
  to_email        TEXT,
  from_email      TEXT,
  subject         TEXT,
  body            TEXT NOT NULL,
  message_id      TEXT UNIQUE,
  in_reply_to     TEXT,
  classification  TEXT,
  send_after      TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ,
  received_at     TIMESTAMPTZ,
  error           TEXT,
  model           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.partner_outreach_messages DROP CONSTRAINT IF EXISTS partner_outreach_messages_direction_check;
ALTER TABLE public.partner_outreach_messages ADD CONSTRAINT partner_outreach_messages_direction_check
  CHECK (direction IN ('out', 'in'));
ALTER TABLE public.partner_outreach_messages DROP CONSTRAINT IF EXISTS partner_outreach_messages_step_check;
ALTER TABLE public.partner_outreach_messages ADD CONSTRAINT partner_outreach_messages_step_check
  CHECK (step IN ('intro', 'follow_up_1', 'follow_up_2', 'reply', 'inbound'));
ALTER TABLE public.partner_outreach_messages DROP CONSTRAINT IF EXISTS partner_outreach_messages_status_check;
ALTER TABLE public.partner_outreach_messages ADD CONSTRAINT partner_outreach_messages_status_check
  CHECK (status IN ('draft', 'sending', 'sent', 'failed', 'skipped', 'received'));
ALTER TABLE public.partner_outreach_messages DROP CONSTRAINT IF EXISTS partner_outreach_messages_classification_check;
ALTER TABLE public.partner_outreach_messages ADD CONSTRAINT partner_outreach_messages_classification_check
  CHECK (classification IS NULL OR classification IN ('interested', 'question', 'not_now', 'opt_out', 'wrong_person', 'auto_reply', 'bounce', 'other'));

-- One intro and one of each follow-up per partner, ever: a retried run can never
-- write or send the same step twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_partner_outreach_step
  ON public.partner_outreach_messages(partner_id, step)
  WHERE direction = 'out' AND step IN ('intro', 'follow_up_1', 'follow_up_2');
CREATE INDEX IF NOT EXISTS idx_partner_outreach_partner ON public.partner_outreach_messages(partner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_partner_outreach_due ON public.partner_outreach_messages(status, send_after);

ALTER TABLE public.partner_outreach_messages ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.partner_outreach_control (
  id                 INTEGER PRIMARY KEY DEFAULT 1,
  paused             BOOLEAN NOT NULL DEFAULT false,
  paused_at          TIMESTAMPTZ,
  first_sent_at      TIMESTAMPTZ,
  imap_uid_validity  BIGINT,
  imap_last_uid      BIGINT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.partner_outreach_control DROP CONSTRAINT IF EXISTS partner_outreach_control_single_row;
ALTER TABLE public.partner_outreach_control ADD CONSTRAINT partner_outreach_control_single_row CHECK (id = 1);
INSERT INTO public.partner_outreach_control (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.partner_outreach_control ENABLE ROW LEVEL SECURITY;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (136, 'partner_outreach')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

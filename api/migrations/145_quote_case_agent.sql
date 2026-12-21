-- ============================================================
-- Migration 145: Quote and Case Agent
--
-- Owner, 2026-12-19: "why i dont have an special agent checking all cases or
-- booking request for quotes? ... agent must also be able to detect scam,
-- spam or fake requests".
--
-- Additive. bookings, operations_cases and market_requests stay the source of
-- truth for what was asked, said and charged. These tables record what the
-- agent found, what the server priced for it, what risk the code measured,
-- what each model run cost, and what became of each proposal. Written only by
-- the service role. No customer or Easer reads them.
--
--   1. ai_runs                   one row per model call (cost, outcome)
--   2. intake_risk_assessments   spam / scam / fake score per request
--   3. ai_quote_proposals        agent recommendations and the server price
--   4. ai_agent_controls         pause switches the owner flips
--   5. row level security        service role only
--
-- No pricing change: this migration does not alter bookings or
-- prepare_hybrid_quote. The price-provenance columns
-- (bookings.quote_price_source, bookings.quote_proposal_id) and the
-- prepare_hybrid_quote change go in PR 2's migration, with the code that
-- writes them (backlog QUOTE-PROVENANCE).
--
-- Code is safe before this runs: every reader (api/_lead-queue.js and the
-- Leads board) treats a missing table as "migration 145 not applied" and
-- still shows every request with its reply deadline.
--
-- Differences from the approved design (section 8.1), each because the
-- design's text would not do what it says:
--   * intake_risk_block_needs_owner wraps the verdict test in COALESCE. As
--     written, level 'block' with no owner verdict evaluated to NULL, and a
--     CHECK that evaluates to NULL passes, so code could block on its own.
--   * A prerequisite check stops the migration if 053 or 129 is missing.
--   * REVOKE on the four new tables, and the platform_schema_state row,
--     as every migration since 129 does.
--
-- Rollback: at the end of this file.
-- ============================================================

BEGIN;

-- ── 0. Prerequisites ────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
    OR to_regclass('public.operations_cases') IS NULL
    OR to_regclass('public.market_requests') IS NULL
    OR to_regclass('public.quote_price_offers') IS NULL
    OR to_regclass('public.platform_schema_state') IS NULL THEN
    RAISE EXCEPTION 'Migration 145 needs 017 (market_requests), 053 (operations_cases) and 129 (quote_price_offers) first';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'bookings' AND column_name = 'selected_quote_offer_id'
  ) THEN
    RAISE EXCEPTION 'Migration 145 needs 129 (bookings.selected_quote_offer_id) first';
  END IF;
END;
$$;

-- ── 1. Every model run: cost, outcome, provenance, privacy audit ────────────
CREATE TABLE IF NOT EXISTS public.ai_runs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent               TEXT NOT NULL,
  step                TEXT NOT NULL,
  booking_id          UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  case_id             UUID REFERENCES public.operations_cases(id) ON DELETE SET NULL,
  market_request_id   UUID REFERENCES public.market_requests(id) ON DELETE SET NULL,
  model_requested     TEXT NOT NULL,
  model_used          TEXT,
  effort              TEXT,
  status              TEXT NOT NULL DEFAULT 'running',
  error_code          TEXT,
  error_text          TEXT,
  stop_reason         TEXT,
  turns               SMALLINT NOT NULL DEFAULT 0,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  web_search_requests SMALLINT NOT NULL DEFAULT 0,
  web_fetch_requests  SMALLINT NOT NULL DEFAULT 0,
  cost_microusd       BIGINT NOT NULL DEFAULT 0,
  price_table_version TEXT NOT NULL,
  search_queries      JSONB NOT NULL DEFAULT '[]'::jsonb,
  privacy_flags       JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  duration_ms         INTEGER,
  CONSTRAINT ai_runs_agent_check CHECK (agent IN ('quote_agent', 'intake_risk', 'ai_assist', 'case_review', 'partner_outreach', 'call_summary', 'blog')),
  CONSTRAINT ai_runs_status_check CHECK (status IN ('running', 'ok', 'failed', 'refused', 'no_decision', 'budget_stopped', 'timeout')),
  CONSTRAINT ai_runs_effort_check CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  CONSTRAINT ai_runs_counts_check CHECK (input_tokens >= 0 AND cache_write_tokens >= 0 AND cache_read_tokens >= 0
    AND output_tokens >= 0 AND web_search_requests >= 0 AND web_fetch_requests >= 0 AND cost_microusd >= 0)
);
COMMENT ON TABLE public.ai_runs IS 'One row per AI model call: tokens, web tool use, cost, outcome. Never the record of what was said.';
CREATE INDEX IF NOT EXISTS idx_ai_runs_agent_started ON public.ai_runs (agent, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_runs_case ON public.ai_runs (case_id, started_at DESC) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_runs_booking ON public.ai_runs (booking_id, started_at DESC) WHERE booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_runs_running ON public.ai_runs (started_at) WHERE status = 'running';

-- ── 2. Intake risk: one current assessment per request ──────────────────────
-- Code sets the level; the model can only raise it; 'block' exists only with
-- the owner's verdict or the owner's block list (contact_blocks, 140).
CREATE TABLE IF NOT EXISTS public.intake_risk_assessments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind       TEXT NOT NULL,
  booking_id        UUID REFERENCES public.bookings(id) ON DELETE CASCADE,
  case_id           UUID REFERENCES public.operations_cases(id) ON DELETE CASCADE,
  market_request_id UUID REFERENCES public.market_requests(id) ON DELETE CASCADE,
  intent            TEXT NOT NULL DEFAULT 'unknown',
  score             SMALLINT NOT NULL,
  level             TEXT NOT NULL,
  signals           JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_view        JSONB,
  model_run_id      UUID REFERENCES public.ai_runs(id) ON DELETE SET NULL,
  rules_version     TEXT NOT NULL,
  hold_expires_at   TIMESTAMPTZ,
  owner_verdict     TEXT,
  owner_verdict_at  TIMESTAMPTZ,
  owner_note        TEXT,
  superseded_at     TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT intake_risk_source_check CHECK (
    (source_kind = 'booking' AND booking_id IS NOT NULL AND case_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'case' AND case_id IS NOT NULL AND booking_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'market_request' AND market_request_id IS NOT NULL AND booking_id IS NULL AND case_id IS NULL)
  ),
  CONSTRAINT intake_risk_intent_check CHECK (intent IN ('quote', 'booking_help', 'support', 'out_of_scope', 'pitch', 'unknown')),
  CONSTRAINT intake_risk_level_check CHECK (level IN ('normal', 'review', 'hold', 'block')),
  CONSTRAINT intake_risk_score_check CHECK (score BETWEEN 0 AND 100),
  CONSTRAINT intake_risk_signals_check CHECK (jsonb_typeof(signals) = 'array'),
  CONSTRAINT intake_risk_owner_verdict_check CHECK (owner_verdict IS NULL OR owner_verdict IN ('legit', 'spam', 'scam')),
  CONSTRAINT intake_risk_verdict_time_check CHECK ((owner_verdict IS NULL) = (owner_verdict_at IS NULL)),
  -- COALESCE: without it a NULL verdict makes this CHECK NULL, which passes.
  CONSTRAINT intake_risk_block_needs_owner CHECK (
    level <> 'block'
    OR COALESCE(owner_verdict IN ('spam', 'scam'), FALSE)
    OR signals @> '[{"code": "contact_blocked"}]'::jsonb
  )
);
COMMENT ON TABLE public.intake_risk_assessments IS 'Spam/scam/fake score per request. Code decides; the model can only escalate; only the owner blocks.';
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_booking ON public.intake_risk_assessments (booking_id) WHERE booking_id IS NOT NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_case ON public.intake_risk_assessments (case_id) WHERE case_id IS NOT NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_market ON public.intake_risk_assessments (market_request_id) WHERE market_request_id IS NOT NULL AND superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_intake_risk_open_levels ON public.intake_risk_assessments (level, created_at DESC) WHERE superseded_at IS NULL;

-- ── 3. Proposals: what the agent recommended (never a price) and what the
--       server priced for it ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ai_quote_proposals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind           TEXT NOT NULL,
  booking_id            UUID REFERENCES public.bookings(id) ON DELETE CASCADE,
  case_id               UUID REFERENCES public.operations_cases(id) ON DELETE CASCADE,
  market_request_id     UUID REFERENCES public.market_requests(id) ON DELETE CASCADE,
  status                TEXT NOT NULL DEFAULT 'pending',
  outcome               TEXT,
  catalog_lines         JSONB NOT NULL DEFAULT '[]'::jsonb,
  labor                 JSONB,
  crew_size             SMALLINT,
  onsite_minutes_low    SMALLINT,
  onsite_minutes_high   SMALLINT,
  scope_included        JSONB NOT NULL DEFAULT '[]'::jsonb,
  price_changes_if      JSONB NOT NULL DEFAULT '[]'::jsonb,
  questions             JSONB NOT NULL DEFAULT '[]'::jsonb,
  easer_notes           JSONB NOT NULL DEFAULT '[]'::jsonb,
  product_facts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  market_anchors        JSONB NOT NULL DEFAULT '[]'::jsonb,
  sources               JSONB NOT NULL DEFAULT '[]'::jsonb,
  rationale             TEXT,
  customer_message      TEXT,
  zip                   TEXT,
  subtotal_cents        INTEGER,
  tax_cents             INTEGER,
  total_cents           INTEGER,
  promo_code            TEXT,
  promo_discount_cents  INTEGER,
  easer_due_cents       INTEGER,
  platform_fee_cents    INTEGER,
  est_card_fee_cents    INTEGER,
  contribution_cents    INTEGER,
  fee_pct               NUMERIC(5,2),
  per_person_hour_cents INTEGER,
  meets_profit_floor    BOOLEAN,
  market_position       TEXT,
  pricing_version       TEXT,
  catalog_hash          TEXT,
  priced_at             TIMESTAMPTZ,
  confidence            TEXT,
  confidence_reasons    JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_assessment_id    UUID REFERENCES public.intake_risk_assessments(id) ON DELETE SET NULL,
  autosend_eligible     BOOLEAN NOT NULL DEFAULT FALSE,
  autosend_blockers     JSONB NOT NULL DEFAULT '[]'::jsonb,
  autosend_at           TIMESTAMPTZ,
  link_token_hash       TEXT,
  link_expires_at       TIMESTAMPTZ,
  link_used_booking_id  UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  sent_total_cents      INTEGER,
  sent_via              TEXT,
  decided_by            TEXT,
  decided_at            TIMESTAMPTZ,
  dismiss_reason        TEXT,
  attempts              SMALLINT NOT NULL DEFAULT 1,
  next_attempt_at       TIMESTAMPTZ,
  error_code            TEXT,
  error_text            TEXT,
  run_id                UUID REFERENCES public.ai_runs(id) ON DELETE SET NULL,
  model                 TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_quote_proposals_source_check CHECK (
    (source_kind = 'booking' AND booking_id IS NOT NULL AND case_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'case' AND case_id IS NOT NULL AND booking_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'market_request' AND market_request_id IS NOT NULL AND booking_id IS NULL AND case_id IS NULL)
  ),
  CONSTRAINT ai_quote_proposals_status_check CHECK (status IN ('pending', 'drafted', 'sent', 'edited_sent', 'auto_sent', 'dismissed', 'superseded', 'failed')),
  CONSTRAINT ai_quote_proposals_outcome_check CHECK (outcome IS NULL OR outcome IN ('priced', 'needs_info', 'out_of_scope', 'not_a_quote')),
  CONSTRAINT ai_quote_proposals_priced_check CHECK (outcome IS DISTINCT FROM 'priced' OR (total_cents IS NOT NULL AND pricing_version IS NOT NULL AND priced_at IS NOT NULL)),
  CONSTRAINT ai_quote_proposals_money_check CHECK (
    total_cents IS NULL OR (subtotal_cents IS NOT NULL AND tax_cents IS NOT NULL
      AND total_cents = subtotal_cents + tax_cents AND total_cents BETWEEN 100 AND 2500000)
  ),
  CONSTRAINT ai_quote_proposals_questions_check CHECK (jsonb_typeof(questions) = 'array' AND jsonb_array_length(questions) <= 2),
  CONSTRAINT ai_quote_proposals_crew_check CHECK (crew_size IS NULL OR crew_size BETWEEN 1 AND 4),
  CONSTRAINT ai_quote_proposals_confidence_check CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  CONSTRAINT ai_quote_proposals_market_check CHECK (market_position IS NULL OR market_position IN ('below_band', 'in_band', 'above_band', 'no_band')),
  CONSTRAINT ai_quote_proposals_decided_by_check CHECK (decided_by IS NULL OR decided_by IN ('owner', 'agent')),
  CONSTRAINT ai_quote_proposals_decided_check CHECK (status NOT IN ('sent', 'edited_sent', 'auto_sent', 'dismissed') OR (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CONSTRAINT ai_quote_proposals_auto_check CHECK (status <> 'auto_sent' OR decided_by = 'agent'),
  CONSTRAINT ai_quote_proposals_sent_via_check CHECK (sent_via IS NULL OR sent_via IN ('quote_approve', 'auto_quote_approve', 'case_update', 'auto_case_update')),
  CONSTRAINT ai_quote_proposals_attempts_check CHECK (attempts BETWEEN 1 AND 10)
);
COMMENT ON TABLE public.ai_quote_proposals IS 'Agent quote recommendations with the server price, sources, confidence and outcome. bookings stay the quote record.';
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_booking ON public.ai_quote_proposals (booking_id) WHERE booking_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_case ON public.ai_quote_proposals (case_id) WHERE case_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_market ON public.ai_quote_proposals (market_request_id) WHERE market_request_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_link ON public.ai_quote_proposals (link_token_hash) WHERE link_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_quote_proposals_status ON public.ai_quote_proposals (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_quote_proposals_autosend ON public.ai_quote_proposals (autosend_at) WHERE autosend_at IS NOT NULL AND status = 'drafted';

-- ── 4. Instant pause switches the owner flips from the dashboard ────────────
CREATE TABLE IF NOT EXISTS public.ai_agent_controls (
  agent           TEXT PRIMARY KEY,
  paused          BOOLEAN NOT NULL DEFAULT FALSE,
  autosend_paused BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by      TEXT NOT NULL DEFAULT 'owner',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_agent_controls_agent_check CHECK (agent IN ('quote_agent', 'intake_risk', 'ai_assist'))
);
INSERT INTO public.ai_agent_controls (agent, paused, autosend_paused)
  VALUES ('quote_agent', FALSE, TRUE), ('intake_risk', FALSE, TRUE)
  ON CONFLICT (agent) DO NOTHING;

-- ── 5. Service role only ────────────────────────────────────────────────────
ALTER TABLE public.ai_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.intake_risk_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_quote_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_agent_controls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.intake_risk_assessments FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ai_quote_proposals FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ai_agent_controls FROM PUBLIC, anon, authenticated;

INSERT INTO public.platform_schema_state (migration_number, migration_name)
VALUES (145, 'quote_case_agent')
ON CONFLICT (migration_number) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================
-- ROLLBACK (do not run with the migration)
--
-- Preferred: turn the agent flags off and keep these tables for the audit
-- trail. The Leads board and the alarm ladder need none of them.
--
-- Full rollback:
--
-- BEGIN;
-- DROP TABLE IF EXISTS public.ai_agent_controls;
-- DROP TABLE IF EXISTS public.ai_quote_proposals;
-- DROP TABLE IF EXISTS public.intake_risk_assessments;
-- DROP TABLE IF EXISTS public.ai_runs;
-- DELETE FROM public.platform_schema_state WHERE migration_number = 145;
-- COMMIT;
-- NOTIFY pgrst, 'reload schema';
-- ============================================================

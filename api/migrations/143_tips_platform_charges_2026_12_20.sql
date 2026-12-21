-- ============================================================
-- Migration 143: tips charged by AssembleAtEase and passed to the Easers
--
-- Owner rulings, 2026-12-20: a tip is charged by us and passed in full to the
-- Easers on the job (split between them on a crew job, in proportion to each
-- one's pay); tips are the Easers' income and their tax. The rules live in
-- api/booking/_tips.js. Owner, 2026-12-20: "do the contracting thing review
-- thing", so the contractor agreement changes with it (part 4).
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
-- 4. Publishes contractor agreement 2026-12-20: section 3.13 (tips charged by
--    AssembleAtEase, passed in full, shared on a crew job in proportion to
--    pay, recovered in proportion on a refund or lost dispute; the Easer's
--    income and tax), new section 7.4 (review integrity), and section 3.14
--    (Optional Instant Payout, moved out of the signature checklist: the
--    Company charges 1.5% of the balance paid out instantly, measured before
--    the fee, minimum $1.00, deducted from that balance and retained by the
--    Company). Nobody loses
--    standing: an Easer who signed 2026-10-18 keeps it until 30 days after
--    the owner emails them the update (agreement 14.2), and is asked to sign
--    (api/_agreement-standing.js, the one rule; job offers and price requests
--    never depend on the version, migrations 115 and 123). The code runs the same
--    before and after this part: no database guard compares the version, and
--    acceptance ledger rows for 2026-12-20 need no published row. No email,
--    text or push is sent; the owner emails an Easer from their detail page.
--    content is the exact assembler/contractor-agreement.html; content_hash is
--    its SHA-256 (CONTRACTOR_AGREEMENT_CONTENT_HASH in the same module). Every
--    acceptance on a profile is copied to agreement_acceptances first (the
--    signing pages had stopped writing it), so no 2026-10-18 signature is lost
--    when its Easer signs 2026-12-20; the code does the same per signature.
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

-- 4. Contractor agreement 2026-12-20 ------------------------------------
-- First keep every acceptance on file. Since migration 090 the signing pages
-- wrote only the profile columns, so the 2026-10-18 signatures exist nowhere
-- else, and signing 2026-12-20 overwrites those columns. Same backfill as 090;
-- rows already in the ledger are left alone.
INSERT INTO public.agreement_acceptances
  (profile_id, document, version, accepted_at, signed_name, ip, user_agent, source)
SELECT p.id,
       'easer_agreement',
       p.contractor_agreement_version,
       p.contractor_agreement_signed_at,
       p.contractor_agreement_signed_name,
       p.contractor_agreement_ip,
       p.contractor_agreement_user_agent,
       'backfill'
  FROM public.profiles p
 WHERE p.role = 'assembler'
   AND p.contractor_agreement_version IS NOT NULL
   AND p.contractor_agreement_signed_at IS NOT NULL
ON CONFLICT (profile_id, document, version) DO NOTHING;

UPDATE public.agreement_versions
   SET status = 'superseded', updated_at = NOW()
 WHERE document = 'easer_agreement'
   AND status = 'published'
   AND version <> '2026-12-20';

INSERT INTO public.agreement_versions
  (document, version, status, is_material, content, content_hash, change_summary, published_at, effective_at, published_by)
VALUES
  ('easer_agreement', '2026-12-20', 'published', TRUE,
   $agreement_2026_12_20$<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="/assets/js/sentry-init.js"></script>
  <script src="https://js.sentry-cdn.com/d5e773248c17d9f13dcf8b0a5f5dd73f.min.js" crossorigin="anonymous"></script>
  <title>Independent Contractor Agreement | AssembleAtEase</title>
  <meta name="robots" content="noindex, nofollow" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="Review the AssembleAtEase independent contractor agreement and complete the required acknowledgment before receiving jobs." />
    <link rel="icon" href="/favicon.ico" sizes="any"/><link rel="icon" type="image/svg+xml" href="/images/favicon.svg" />

  <link rel="apple-touch-icon" href="/images/apple-touch-icon.png" />
  <link rel="manifest" href="/manifest.json" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="Easer App" />
  <meta name="theme-color" content="#00BFFF" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <script src="/assets/js/app.js?v=20260818a" defer></script>
  <link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:wght@300;400;500;600;700;800&display=swap" rel="stylesheet" />
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      background: #f5f7f9;
      color: #111827;
      font-family: "DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 15px;
      line-height: 1.75;
    }

    /* ── Nav ── */
    .ica-nav {
      background: #001f2b;
      padding: 0.9rem 1.5rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      position: sticky;
      top: 0;
      z-index: 100;
    }
    .ica-logo {
      display: inline-flex;
      align-items: center;
      gap: 0.6rem;
      color: #fff;
      text-decoration: none;
      font-family: "DM Serif Display", serif;
      font-size: 1.25rem;
    }
    .ica-logo-mark {
      width: 34px; height: 34px; border-radius: 50%;
      overflow: hidden; background: #fff;
      display: grid; place-items: center; flex-shrink: 0;
    }
    .ica-logo-mark img { width: 100%; height: 100%; object-fit: cover; }
    .ica-logo span { color: #00BFFF; }
    .ica-nav-cta {
      display: inline-flex; align-items: center; gap: 0.4rem;
      min-height: 44px;
      background: #00BFFF; color: #001f2b;
      font-size: 0.82rem; font-weight: 800;
      padding: 0.5rem 1rem; border-radius: 999px;
      text-decoration: none; white-space: nowrap;
    }

    /* ── Hero banner ── */
    .ica-hero {
      background: linear-gradient(135deg, #001f2b 0%, #003d57 60%, #005c80 100%);
      color: #fff;
      padding: 2.5rem 1.5rem 3rem;
      text-align: center;
    }
    .ica-hero-eyebrow {
      display: inline-flex; align-items: center; gap: 0.5rem;
      font-size: 0.7rem; font-weight: 800; text-transform: uppercase;
      letter-spacing: 0.14em; color: #7ee8ff;
      background: rgba(0,191,255,0.12); border: 1px solid rgba(0,191,255,0.2);
      border-radius: 999px; padding: 0.35rem 0.85rem;
      margin-bottom: 1.25rem;
    }
    .ica-hero h1 {
      margin: 0 auto 0.75rem;
      max-width: 680px;
      font-family: "DM Serif Display", serif;
      font-size: clamp(2rem, 5vw, 3.2rem);
      line-height: 1.1;
      color: #fff;
    }
    .ica-hero p {
      margin: 0 auto;
      max-width: 560px;
      color: rgba(255,255,255,0.78);
      font-size: 1rem;
    }
    .ica-meta-row {
      display: flex; flex-wrap: wrap; justify-content: center;
      gap: 1rem; margin-top: 1.75rem;
    }
    .ica-meta-chip {
      display: inline-flex; align-items: center; gap: 0.4rem;
      background: rgba(255,255,255,0.09);
      border: 1px solid rgba(255,255,255,0.15);
      border-radius: 999px;
      padding: 0.38rem 0.85rem;
      font-size: 0.78rem; color: rgba(255,255,255,0.88);
    }

    /* ── Main layout ── */
    .ica-wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 2.5rem 1.25rem 5rem;
    }

    /* ── TOC ── */
    .ica-toc {
      background: #fff;
      border: 1px solid #dce8ee;
      border-radius: 14px;
      padding: 1.5rem 1.75rem;
      margin-bottom: 2.5rem;
      box-shadow: 0 2px 12px rgba(0,0,0,0.05);
    }
    .ica-toc h2 {
      margin: 0 0 1rem;
      font-size: 0.75rem;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: #00BFFF;
    }
    .ica-toc ol {
      margin: 0; padding-left: 1.1rem;
      column-count: 2; column-gap: 2rem;
    }
    .ica-toc li {
      margin-bottom: 0.4rem;
      font-size: 0.875rem;
      color: #374151;
    }
    .ica-toc a { color: #0099cc; text-decoration: none; }
    .ica-toc a:hover { text-decoration: underline; }
    @media (max-width: 600px) {
      .ica-toc ol { column-count: 1; }
    }

    /* ── Document sections ── */
    .ica-doc {
      background: #fff;
      border: 1px solid #dce8ee;
      border-radius: 14px;
      padding: 2.5rem 2.25rem;
      box-shadow: 0 2px 12px rgba(0,0,0,0.05);
    }
    @media (max-width: 640px) {
      .ica-doc { padding: 1.5rem 1.25rem; }
    }
    @media (max-width: 480px) {
      .ica-nav { padding:0.75rem; gap:0.5rem; }
      .ica-logo { font-size:1rem; gap:0.4rem; min-width:0; }
      .ica-logo-mark { width:30px; height:30px; }
      .ica-nav-cta { padding:0.55rem 0.7rem; font-size:0; min-height:44px; }
      .ica-nav-cta::after { content:"Application"; font-size:0.78rem; }
      .ica-hero { padding:2rem 1rem 2.5rem; }
      .ica-wrap { padding:1.5rem 0.75rem 4rem; }
      .ica-doc { padding:1.25rem 1rem; }
    }

    .ica-doc-header {
      text-align: center;
      padding-bottom: 2rem;
      border-bottom: 2px solid #001f2b;
      margin-bottom: 2.5rem;
    }
    .ica-doc-header .doc-title {
      font-family: "DM Serif Display", serif;
      font-size: clamp(1.5rem, 4vw, 2.2rem);
      line-height: 1.15;
      color: #001f2b;
      margin: 0 0 0.5rem;
    }
    .ica-doc-header .doc-sub {
      font-size: 0.92rem;
      color: #64748b;
      margin: 0;
    }
    .ica-doc-header .doc-brand {
      display: inline-block;
      margin-top: 0.75rem;
      font-size: 0.78rem;
      font-weight: 700;
      color: #fff;
      background: #001f2b;
      border-radius: 4px;
      padding: 0.25rem 0.6rem;
      letter-spacing: 0.04em;
    }

    .ica-section {
      margin-bottom: 2.5rem;
      scroll-margin-top: 80px;
    }
    .ica-section:last-of-type { margin-bottom: 0; }

    .section-number {
      display: inline-flex; align-items: center;
      background: #001f2b; color: #fff;
      font-size: 0.72rem; font-weight: 800;
      padding: 0.22rem 0.6rem;
      border-radius: 4px;
      margin-bottom: 0.5rem;
      text-transform: uppercase; letter-spacing: 0.07em;
    }
    .ica-section h2 {
      margin: 0 0 1rem;
      font-family: "DM Serif Display", serif;
      font-size: 1.35rem;
      color: #001f2b;
      line-height: 1.25;
    }
    .ica-section p {
      margin: 0 0 0.85rem;
      color: #374151;
    }
    .ica-section p:last-child { margin-bottom: 0; }

    .ica-clause {
      display: flex;
      gap: 0.75rem;
      margin-bottom: 0.85rem;
    }
    .clause-num {
      flex-shrink: 0;
      font-size: 0.82rem;
      font-weight: 700;
      color: #00BFFF;
      min-width: 2.2rem;
      padding-top: 0.1rem;
    }
    .clause-body { flex: 1; color: #374151; }

    .sub-clause {
      display: flex;
      gap: 0.6rem;
      margin: 0.5rem 0 0.5rem 1rem;
    }
    .sub-clause-letter {
      flex-shrink: 0;
      font-size: 0.82rem;
      color: #64748b;
      min-width: 1.5rem;
    }
    .sub-clause-body { flex: 1; color: #374151; }

    .ica-section hr {
      border: none;
      border-top: 1px solid #e2e8f0;
      margin: 1.5rem 0;
    }

    /* Highlight box */
    .ica-highlight {
      background: #f0f9ff;
      border: 1px solid #bae6fd;
      border-radius: 10px;
      padding: 1.1rem 1.25rem;
      margin: 1rem 0;
    }
    .ica-highlight.warning {
      background: #fefce8;
      border-color: #fde047;
    }
    .ica-highlight.important {
      background: #fff7ed;
      border-color: #fdba74;
    }
    .ica-highlight p {
      margin: 0;
      font-size: 0.9rem;
      color: #1e3a4a;
    }
    .ica-highlight.warning p { color: #713f12; }
    .ica-highlight.important p { color: #7c2d12; }

    /* Fee table */
    .fee-table {
      width: 100%;
      border-collapse: collapse;
      margin: 1rem 0;
      font-size: 0.9rem;
    }
    .fee-table th {
      background: #001f2b;
      color: #fff;
      padding: 0.6rem 1rem;
      text-align: left;
      font-size: 0.78rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }
    .fee-table th:last-child { text-align: right; }
    .fee-table td {
      padding: 0.65rem 1rem;
      border-bottom: 1px solid #e2e8f0;
      color: #374151;
    }
    .fee-table td:last-child { text-align: right; font-weight: 700; }
    .fee-table tr:last-child td { border-bottom: none; }
    .fee-table tr:nth-child(even) td { background: #f8fafc; }

    /* Signature block */
    .sig-block {
      background: linear-gradient(135deg, #001f2b 0%, #003d57 100%);
      border-radius: 12px;
      padding: 2rem;
      margin-top: 2.5rem;
      color: #fff;
    }
    .sig-block h2 {
      font-family: "DM Serif Display", serif;
      font-size: 1.4rem;
      margin: 0 0 1rem;
      color: #fff;
    }
    .sig-block p { margin: 0 0 0.75rem; color: rgba(255,255,255,0.82); font-size: 0.9rem; }
    .sig-checklist { margin: 1rem 0 0; padding: 0; list-style: none; }
    .sig-checklist li {
      display: flex; gap: 0.7rem;
      padding: 0.55rem 0;
      border-bottom: 1px solid rgba(255,255,255,0.1);
      font-size: 0.875rem;
      color: rgba(255,255,255,0.9);
    }
    .sig-checklist li:last-child { border-bottom: none; }
    .sig-check { color: #00BFFF; font-weight: 800; flex-shrink: 0; }

    .sig-cta {
      display: inline-flex; align-items: center; gap: 0.5rem;
      background: #00BFFF; color: #001f2b;
      font-weight: 800; font-size: 0.95rem;
      padding: 0.875rem 1.75rem;
      border-radius: 10px; text-decoration: none;
      margin-top: 1.5rem;
      -webkit-tap-highlight-color: transparent;
    }
    .sig-cta:hover { background: #0bbfff; }

    /* Effective date banner */
    .eff-date-bar {
      background: #f0fdf4;
      border: 1px solid #bbf7d0;
      border-radius: 8px;
      padding: 0.75rem 1.25rem;
      margin-bottom: 2rem;
      font-size: 0.85rem;
      color: #166534;
      display: flex; align-items: center; gap: 0.5rem;
    }
    .eff-date-bar strong { font-weight: 700; }

    /* Print notice */
    .print-notice {
      text-align: center;
      margin: 2rem 0 1rem;
      font-size: 0.8rem;
      color: #94a3b8;
    }
    @media (max-width: 480px) {
      .fee-table { table-layout:fixed; font-size:0.75rem; }
      .fee-table th,
      .fee-table td { padding:0.55rem 0.35rem; overflow-wrap:anywhere; vertical-align:top; }
      .fee-table th { font-size:0.65rem; letter-spacing:0.02em; }
      .sig-block { padding:1.25rem; }
      .sig-cta { white-space:normal; text-align:center; }
    }

    @media print {
      .ica-nav, .sig-cta { display: none !important; }
      body { background: #fff; }
      .ica-doc { box-shadow: none; border: none; }
    }
  </style>
</head>
<body>

<!-- Navigation -->
<nav class="ica-nav">
  <a href="/assembler/apply" class="ica-logo" id="agreement-home-link">
    <span class="ica-logo-mark"><img src="/images/logo.jpg" alt="AssembleAtEase" /></span>
    AssembleAtEase
  </a>
  <a href="/assembler/apply" class="ica-nav-cta" id="agreement-return-link">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
    <span id="agreement-return-label">Back to Application</span>
  </a>
</nav>

<!-- Hero -->
<div class="ica-hero">
  <div class="ica-hero-eyebrow">Legal Document</div>
  <h1>Independent Contractor Agreement</h1>
  <p id="agreement-hero-copy">Read this agreement carefully before accepting it for your Easer application or acknowledging an updated version for an existing Easer account. Acceptance creates a binding legal contract.</p>
  <div class="ica-meta-row">
    <span class="ica-meta-chip">Governed by Texas Law</span>
    <span class="ica-meta-chip">Travis County Jurisdiction</span>
    <span class="ica-meta-chip">E-Sign Act Compliant</span>
    <span class="ica-meta-chip">Effective on Acceptance</span>
  </div>
</div>

<!-- Main document -->
<div class="ica-wrap">

  <div class="eff-date-bar">
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#166534" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
    <span>This Agreement is effective on the date of electronic acceptance through the Easer application or a required account-update process. <strong>Please read the entire document before signing.</strong></span>
  </div>

  <!-- Table of Contents -->
  <div class="ica-toc">
    <h2>Table of Contents</h2>
    <ol>
      <li><a href="#s1">Independent Contractor Relationship</a></li>
      <li><a href="#s2">Services and Scope of Work</a></li>
      <li><a href="#s3">Compensation and Platform Fees</a></li>
      <li><a href="#s4">Taxes and Withholding</a></li>
      <li><a href="#s5">Tools, Equipment, and Transportation</a></li>
      <li><a href="#s6">Identity Verification and Background Requirements</a></li>
      <li><a href="#s7">Standards of Professional Conduct</a></li>
      <li><a href="#s8">Customer Data and Privacy</a></li>
      <li><a href="#s9">Intellectual Property</a></li>
      <li><a href="#s10">Insurance and Liability</a></li>
      <li><a href="#s11">Non-Solicitation</a></li>
      <li><a href="#s12">Term and Termination</a></li>
      <li><a href="#s13">Disputes and Governing Law</a></li>
      <li><a href="#s14">Miscellaneous Provisions</a></li>
      <li><a href="#s15">Electronic Signature and Acceptance</a></li>
    </ol>
  </div>

  <!-- Document Body -->
  <div class="ica-doc">

    <!-- Header -->
    <div class="ica-doc-header">
      <p class="doc-title">Independent Contractor Agreement</p>
      <p class="doc-sub">Between AssembleAtEase LLC and the Easer Applicant</p>
      <span class="doc-brand">AssembleAtEase &bull; Texas Service Network</span>
    </div>

    <p style="color:#374151;margin:0 0 2rem"><strong>PARTIES.</strong> This Independent Contractor Agreement ("Agreement") is entered into as of the date of electronic acceptance, between <strong>AssembleAtEase LLC</strong>, a Texas limited liability company operating at assembleatease.com ("Company" or "Platform"), and the individual who applies to and registers as an "Easer" on the AssembleAtEase platform ("Contractor"). By electronically accepting this Agreement through the Easer application or a required account-update process, the parties agree to be bound by the terms set forth herein.</p>

    <!-- Section 1 -->
    <div class="ica-section" id="s1">
      <span class="section-number">Section 1</span>
      <h2>Independent Contractor Relationship</h2>

      <div class="ica-clause">
        <span class="clause-num">1.1</span>
        <span class="clause-body">The Contractor is an independent contractor and not an employee, partner, joint venturer, agent, or representative of the Company. Nothing in this Agreement shall be construed to create an employment relationship, partnership, joint venture, franchise, or agency relationship between the parties.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">1.2</span>
        <span class="clause-body">The Contractor shall have full control over the manner and means of performing services, subject only to the result requirements specified by customers and the Platform's quality standards and Code of Conduct. The Contractor determines their own schedule, hours, and methods of work.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">1.3</span>
        <span class="clause-body">The Company shall not have the right to direct the Contractor as to the specific hours of work, the order in which work shall be performed, or the precise means by which results are accomplished, beyond specifying the customer-required outcome and quality standards.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">1.4</span>
        <span class="clause-body">The Contractor acknowledges and agrees that they are not entitled to any employee benefits from the Company, including but not limited to: health, dental, or vision insurance; retirement or 401(k) benefits; paid time off, vacation, or sick leave; disability insurance; workers' compensation as an employee; unemployment insurance; or any other employee benefit program.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">1.5</span>
        <span class="clause-body">The Contractor may work for and provide services to other companies, platforms, or individuals simultaneously, provided such work does not directly conflict with the Contractor's obligations under this Agreement or violate any non-solicitation provisions herein.</span>
      </div>

      <div class="ica-highlight important">
        <p><strong>Important Notice:</strong> You are applying as an independent contractor, not an employee. You are solely responsible for your own taxes, insurance, equipment, and compliance with all applicable laws. This is not an employment agreement.</p>
      </div>
    </div>

    <!-- Section 2 -->
    <div class="ica-section" id="s2">
      <span class="section-number">Section 2</span>
      <h2>Services and Scope of Work</h2>

      <div class="ica-clause">
        <span class="clause-num">2.1</span>
        <span class="clause-body"><strong>Service Categories.</strong> The Contractor agrees to provide the following types of services to customers of the AssembleAtEase platform as assigned, subject to the Contractor's acceptance of individual job offers:</span>
      </div>

      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">Furniture Assembly — flat-pack and ready-to-assemble furniture including IKEA, Wayfair, Amazon, and similar brands;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">TV and Display Mounting — wall mounting of televisions, monitors, and displays;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">Smart Home Installation — setup and installation of smart devices, hubs, cameras, and connected home equipment;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Fitness Equipment Assembly — assembly of exercise machines, weight racks, and fitness equipment;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Outdoor and Playset Assembly — assembly of outdoor furniture, playsets, trampolines, and related structures;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(f)</span><span class="sub-clause-body">Office Assembly — assembly of office furniture, shelving, and workspace equipment.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.2</span>
        <span class="clause-body"><strong>Job Acceptance.</strong> The Contractor is not required to accept any particular job offer and retains the right to decline individual assignments. However, a sustained pattern of declining job offers will negatively affect the Contractor's dispatch priority score and tier status on the Platform, potentially resulting in fewer or no job opportunities.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.3</span>
        <span class="clause-body"><strong>Completion Standard.</strong> Once the Contractor accepts a job offer, they agree to complete the assigned work in a professional, workmanlike manner consistent with industry standards and in accordance with the Platform's Code of Conduct and quality requirements. Accepted jobs shall not be abandoned without prior authorization from the Company.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.4</span>
        <span class="clause-body"><strong>Service Area.</strong> Services are offered only at customer addresses inside active Texas coverage areas published in the booking flow. The Company may activate, pause, or expand coverage areas over time. The Contractor chooses whether to accept each offer and is not required to travel outside the area shown in that offer.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.5</span>
        <span class="clause-body"><strong>No Exclusivity.</strong> This Agreement does not grant the Contractor exclusive rights to any geographic area or service category. The Company may contract with multiple Easers for the same services in the same areas.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.6</span>
        <span class="clause-body"><strong>Licenses, Permits, and Registrations.</strong> The Contractor is solely responsible for obtaining and keeping current, at the Contractor&rsquo;s own expense, every license, permit, registration, certification, and insurance policy that applicable law requires for each service the Contractor accepts. The Company does not verify licenses unless it states otherwise in writing. By accepting a job, the Contractor represents that the Contractor is legally permitted to perform all of it. The Contractor shall decline any job, or any part of a job, that the Contractor is not licensed or qualified to perform.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.7</span>
        <span class="clause-body"><strong>Work Outside the Platform&rsquo;s Scope.</strong> Services offered through the Platform do not include connecting, extending, or altering line-voltage electrical wiring, gas lines, plumbing, structural elements, or any work that requires a building permit. If a job turns out to require such work, the Contractor shall stop before performing it and report it to the Company through the Platform.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.8</span>
        <span class="clause-body"><strong>Finishing Accepted Work and Return Visits.</strong> The Contractor shall finish each accepted job. If the work cannot be finished in one visit, the Contractor shall arrange a return visit through the Platform and finish the agreed work at the original booking price, unless the customer approves a change through the Platform. Contractor Earnings for a job become payable when the whole job is marked complete.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.9</span>
        <span class="clause-body"><strong>Unfinished Work and Reassignment.</strong> If the Contractor does not finish an accepted job, the Company may reassign the remaining work to another Contractor. Contractor Earnings are payable only after the whole booking is marked complete and the payout amount is recorded for that booking. The Platform does not calculate or record separate Contractor Earnings for an incomplete booking. The Contractor may dispute the recorded payout amount under Section 3.8.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.10</span>
        <span class="clause-body"><strong>Corrections.</strong> If a customer reports a workmanship issue within seven (7) days after completion and the Company determines that the issue results from the Contractor&rsquo;s work, the Contractor shall perform a reasonable correction visit at no additional charge. If the Contractor declines or is unavailable, the Company may arrange the correction with another Contractor and recover its reasonable cost under Section 3.11.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">2.11</span>
        <span class="clause-body"><strong>Cancellation of Accepted Jobs.</strong> Cancelling an accepted job within fifteen (15) minutes of accepting it carries no consequence. After that, a cancellation less than twenty-four (24) hours before the appointment counts as one (1) reliability strike, a cancellation on the calendar day of the appointment (Central time) counts as two (2), and a no-show confirmed by the Company counts as three (3). Strikes count for ninety (90) days. Each active strike lowers dispatch priority, and at three (3) active strikes new job offers are paused pending review. No fee is charged to the Contractor for a cancellation.</span>
      </div>
    </div>

    <!-- Section 3 -->
    <div class="ica-section" id="s3">
      <span class="section-number">Section 3</span>
      <h2>Compensation and Platform Fees</h2>

      <div class="ica-clause">
        <span class="clause-num">3.1</span>
        <span class="clause-body"><strong>Job Compensation.</strong> The Contractor will be compensated from the booking's <em>Contractor Compensation Base</em>. This base is the actual pre-tax service amount for the completed booking, including any service-call fee collected and any AssembleCash credit funded by the Company, after applicable item, bundle, or promotional discounts. Sales tax, refunds, chargebacks, and amounts not collected from the customer are excluded. Contractor Earnings equal: <em>Contractor Compensation Base &minus; Platform Fee</em>.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.2</span>
        <span class="clause-body"><strong>Platform Fee Schedule.</strong> The Company deducts a platform fee from the Contractor Compensation Base to cover marketplace operations, customer acquisition, payment processing, dispatch technology, and support infrastructure. The current fee schedule is as follows:</span>
      </div>

      <table class="fee-table">
        <thead>
          <tr>
            <th>Contractor Status</th>
            <th>Platform Fee</th>
            <th style="text-align:right">Contractor Earns</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Current Launch Terms</td>
            <td>30%</td>
            <td>70% of Contractor Compensation Base</td>
          </tr>
        </tbody>
      </table>

      <div class="ica-clause">
        <span class="clause-num">3.3</span>
        <span class="clause-body"><strong>Fee Changes.</strong> The Company reserves the right to modify the platform fee schedule with thirty (30) days' prior written notice to active Contractors. Continued acceptance of job offers after the effective date of any fee change constitutes acceptance of the revised fee schedule.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.4</span>
        <span class="clause-body"><strong>No Easer Membership at Launch.</strong> AssembleAtEase does not currently offer or charge Contractors for an Easer membership. The standard platform fee above applies to all newly accepted jobs. If the Company introduces an optional Contractor membership later, it will provide the price, benefits, fee effect, and updated terms before enrollment; no Contractor will be enrolled automatically.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.5</span>
        <span class="clause-body"><strong>Application Fee.</strong> AssembleAtEase may charge a one-time application fee to cover identity verification processing and application review. During the Founding Easer launch program, this fee may be waived, deferred, or otherwise credited at AssembleAtEase's discretion. If an application fee is charged, the fee terms shown at submission control.</span>
      </div>

      <div class="ica-highlight warning">
        <p><strong>Application Fee Policy:</strong> If an application fee is charged at submission, the displayed fee policy applies. If the Founding Easer launch program waives the fee, no application payment is collected at submission.</p>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.6</span>
        <span class="clause-body"><strong>Payment Method.</strong> Payments to the Contractor may be made through Stripe Connect or, when Stripe Connect is unavailable or not enabled for a particular payment, manually by the Company through a mutually agreed-upon method such as bank transfer, check, Zelle, or another lawful payment method. Stripe Connect payout onboarding, bank account collection, debit card collection, payout eligibility checks, and related verification steps are handled by Stripe. All Contractor payouts are recorded in the Platform's payout ledger and may be visible in the Easer dashboard.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.7</span>
        <span class="clause-body"><strong>Payment Schedule.</strong> Payments are typically issued within two (2) to four (4) business days after job completion and customer payment capture, and in no event later than seven (7) business days, except while a payout is held under Section 3.10. Timing depends in part on when the customer's card payment settles with the Company's payment processor, which is outside the Company's control. The Company will notify the Contractor of available payout amounts via the Easer dashboard and email. The Contractor is responsible for confirming that their payment information on file is accurate and up to date.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.8</span>
        <span class="clause-body"><strong>Disputes About Compensation.</strong> The Contractor must raise any dispute about compensation in writing within thirty (30) days of the date the disputed payment was or was not made. Disputes not raised within this period are waived.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.9</span>
        <span class="clause-body"><strong>No Guarantee of Work or Income.</strong> The Company makes no guarantee of any minimum number of jobs, hours, or earnings. The availability of work depends on customer demand, the Contractor's availability, performance metrics, geographic location, tier status, and other market factors beyond the Company's control. The Contractor understands that income from the Platform may be irregular and unpredictable.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.10</span>
        <span class="clause-body"><strong>Payout Holds.</strong> The Company may hold a payout, in whole or in part, while a required completion photo is missing, while a customer dispute, chargeback, damage claim, or refund review concerning the job is open, or while tax information the Company has requested under Section 4.4 is outstanding. The Company will show the reason for a hold in the Easer dashboard and will release the payout promptly once the matter is resolved.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.11</span>
        <span class="clause-body"><strong>Adjustments After Payment.</strong> If, after a payout, a customer receives a refund or a chargeback for a job because of the Contractor&rsquo;s work or conduct, or the Company confirms that the Contractor caused damage under Section 10.3, the Company may recover the corresponding amount by deducting it from the Contractor&rsquo;s future earnings, after written notice that states the amount and the reason. A recovery for a refund or chargeback does not exceed the Contractor Earnings for that job; a recovery for damage does not exceed the confirmed damage amount. The Contractor may dispute an adjustment under Section 3.8.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.12</span>
        <span class="clause-body"><strong>Customer Cancellation Earnings.</strong> When a customer cancels within two (2) hours of the appointment, after the Contractor is on the way or on site, or by not being present at the scheduled time, and a cancellation fee is collected, the Contractor receives the Contractor share of that fee under the Platform Fee Schedule in Section 3.2.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.13</span>
        <span class="clause-body"><strong>Tips.</strong> A customer may add a tip for a completed job. The Company charges the tip to the customer and passes the full amount to the Contractor, or to the Contractors who performed the job; the Company takes no fee from a tip and pays the card processing fee on it. When more than one Contractor performs a job, the tip is divided among them in proportion to each Contractor&rsquo;s Contractor Earnings for that job (in equal shares if those earnings are not recorded), and any remaining cent goes to the Contractor who led the job. A Contractor&rsquo;s share is held for that Contractor until the Contractor can receive payouts and is never paid to another Contractor. If a tip is refunded, disputed, or charged back, the Company may recover the amount refunded or lost by reversing each Contractor&rsquo;s share in the same proportion, never more than that Contractor received from the tip. Tips are the Contractor&rsquo;s income, and the Contractor is responsible for any tax on them under Section 4. The Company reports tips to tax authorities where the law requires.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">3.14</span>
        <span class="clause-body"><strong>Optional Instant Payout.</strong> When the Company&rsquo;s payment processor makes instant payout available for the Contractor&rsquo;s payout account and the debit card or bank account on file, the Contractor may choose to have an available balance paid out immediately instead of on the schedule in Section 3.7. Instant payout is optional, is made only at the Contractor&rsquo;s request, and is never required. Instant payout is subject to the minimum and maximum amounts that the payment processor and the Platform allow. For each instant payout, the Company charges a fee of one and one-half percent (1.5%) of the balance the Contractor chooses to pay out instantly, measured before the fee is deducted, with a minimum fee of one dollar ($1.00), and may waive or reduce that fee. The fee is deducted from that balance before it is paid out and is retained by the Company, and the Company charges no other fee for an instant payout. Before the Contractor confirms an instant payout, the fee and the amount the Contractor will receive are shown. If an instant payout fails, the fee is refunded. Instant payouts typically arrive within thirty (30) minutes, including on weekends and holidays, but the receiving bank may delay them, and the Company does not guarantee an arrival time. Payouts on the schedule in Section 3.7 remain available at no cost. Section 3.3 applies to any change to this fee.</span>
      </div>
    </div>

    <!-- Section 4 -->
    <div class="ica-section" id="s4">
      <span class="section-number">Section 4</span>
      <h2>Taxes and Withholding</h2>

      <div class="ica-clause">
        <span class="clause-num">4.1</span>
        <span class="clause-body"><strong>Contractor's Tax Responsibility.</strong> As an independent contractor, the Contractor is solely and exclusively responsible for all federal, state, and local income taxes, self-employment taxes (Social Security and Medicare), and any other taxes or assessments arising from compensation received under this Agreement.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">4.2</span>
        <span class="clause-body"><strong>No Withholding.</strong> The Company will not withhold any income taxes, Social Security taxes, Medicare taxes, or other federal, state, or local taxes from compensation paid to the Contractor. The Contractor is responsible for making estimated quarterly tax payments to the Internal Revenue Service and the Texas Comptroller (if applicable) as required by law.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">4.3</span>
        <span class="clause-body"><strong>Form 1099-NEC.</strong> For payments made after December 31, 2025, the Company will issue the Contractor a Form 1099-NEC when total reportable compensation paid during a calendar year equals or exceeds $2,000.00, or another threshold required by then-applicable federal law. The Contractor remains responsible for reporting all taxable income, including amounts below the information-reporting threshold.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">4.4</span>
        <span class="clause-body"><strong>Form W-9.</strong> The Contractor agrees to provide the Company with a completed and accurate IRS Form W-9 upon request and within ten (10) business days of such request. The Contractor agrees to promptly notify the Company of any change in their tax identification number, legal name, or business entity status.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">4.5</span>
        <span class="clause-body"><strong>Indemnification for Tax Liability.</strong> The Contractor agrees to indemnify, defend, and hold harmless the Company from any liability, claims, assessments, penalties, fines, or interest arising from the Contractor's failure to pay any taxes owed on compensation received under this Agreement.</span>
      </div>

      <div class="ica-highlight">
        <p><strong>Tax Notice:</strong> As a 1099 independent contractor, you should expect to owe self-employment tax of approximately 15.3% on your net earnings, plus applicable federal and state income taxes. We recommend consulting a tax professional to understand your estimated tax obligations.</p>
      </div>
    </div>

    <!-- Section 5 -->
    <div class="ica-section" id="s5">
      <span class="section-number">Section 5</span>
      <h2>Tools, Equipment, and Transportation</h2>

      <div class="ica-clause">
        <span class="clause-num">5.1</span>
        <span class="clause-body">The Contractor is solely responsible for providing all tools, equipment, materials, and transportation necessary to perform the services described in this Agreement. The Company does not supply tools, vehicles, fuel, or any other operational resources.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">5.2</span>
        <span class="clause-body">The Contractor represents and warrants that they possess, or will possess prior to performing any job, the tools, equipment, and reliable transportation necessary to perform the services they have indicated in their application profile.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">5.3</span>
        <span class="clause-body">The Contractor is responsible for maintaining their tools and equipment in safe, functional, and good working condition. The Contractor shall replace or repair any tools or equipment that become unsafe, worn, defective, or otherwise unfit for professional use.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">5.4</span>
        <span class="clause-body">All costs and expenses related to tools, equipment, transportation, fuel, parking, tolls, and supplies are the sole responsibility of the Contractor. The Company will not reimburse any such expenses unless expressly agreed upon in writing in advance. An approved reimbursement is paid with the job&rsquo;s payout and is not Contractor Earnings.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">5.5</span>
        <span class="clause-body">The Contractor shall not use subcontractors or helpers on any job without prior written consent from the Company. Only the approved Contractor may perform services under this Agreement.</span>
      </div>
    </div>

    <!-- Section 6 -->
    <div class="ica-section" id="s6">
      <span class="section-number">Section 6</span>
      <h2>Identity Verification and Background Requirements</h2>

      <div class="ica-clause">
        <span class="clause-num">6.1</span>
        <span class="clause-body"><strong>Identity Verification Requirement.</strong> As a condition of activation and the right to receive job offers, the Contractor must complete identity verification through Stripe Identity, a third-party identity verification service operated by Stripe, Inc. Stripe may collect a government-issued identity document, images, and facial identifiers or other biometric information to compare the Contractor&rsquo;s identity document and selfie. Stripe presents its own verification notice and consent flow. AssembleAtEase generally receives verification status and session identifiers rather than copies of raw identity documents. Additional details, retention information, and a contact path for an alternative verification method are provided in the <a href="/privacy" target="_blank" rel="noopener">Privacy Notice</a>.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">6.2</span>
        <span class="clause-body"><strong>Background Representations.</strong> The Contractor represents and warrants that, to the best of their knowledge:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">They have not been convicted of any felony offense within the past seven (7) years;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">They have not been convicted of any crime involving theft, fraud, dishonesty, violence, sexual misconduct, or harm to persons within the past seven (7) years;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">They are not currently subject to any criminal charges, indictment, or pending proceedings for any offense listed in (a) or (b) above;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">They are legally authorized to work in the United States and are at least eighteen (18) years of age.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">6.3</span>
        <span class="clause-body"><strong>Ongoing Disclosure Obligation.</strong> The Contractor agrees to immediately notify the Company in writing if, during the term of this Agreement, they are arrested, charged with, or convicted of any criminal offense. Failure to make such disclosure within forty-eight (48) hours of the event constitutes a material breach of this Agreement and grounds for immediate termination.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">6.4</span>
        <span class="clause-body"><strong>Right to Require Additional Screening.</strong> The Company reserves the right, where lawful, to require criminal-history, driving-record, reference, credential, sanctions, or other background screening before approval or at any time during the term of this Agreement, at the Company&rsquo;s expense. This Agreement gives notice that screening may be required, but it is not a substitute for a standalone disclosure or authorization required by the Fair Credit Reporting Act or other applicable law. Before obtaining a third-party consumer report, the Company will provide any required separate disclosure and obtain the Contractor&rsquo;s written authorization. Refusal to authorize a lawfully required future screen may make the Contractor ineligible for new work, but the Company will not represent identity verification as a completed background check.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">6.5</span>
        <span class="clause-body"><strong>Misrepresentation.</strong> Any misrepresentation or omission in the Contractor's application or in any representation made under this Section constitutes a material breach of this Agreement and grounds for immediate termination without refund of any fees paid.</span>
      </div>
    </div>

    <!-- Section 7 -->
    <div class="ica-section" id="s7">
      <span class="section-number">Section 7</span>
      <h2>Standards of Professional Conduct</h2>

      <div class="ica-clause">
        <span class="clause-num">7.1</span>
        <span class="clause-body"><strong>Professional Standards.</strong> The Contractor agrees at all times to maintain the highest standards of professionalism in all interactions with customers, the Company, and Company representatives. Without limiting the foregoing, the Contractor specifically agrees to:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">Arrive to all accepted jobs on time and notify the customer and the Company promptly via the Platform if a delay is unavoidable;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">Treat customers, their family members, their property, and their homes with respect, care, and courtesy at all times;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">Complete all accepted work to the specifications agreed upon with the customer and to professional quality standards;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Maintain a clean and organized work area throughout the job and thoroughly clean up all debris, packaging, and materials upon completion;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Not bring additional persons, subcontractors, or helpers to job sites without prior written approval from the Company;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(f)</span><span class="sub-clause-body">Not engage in harassing, discriminatory, threatening, or unprofessional conduct of any kind toward customers or Company personnel;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(g)</span><span class="sub-clause-body">Not consume alcohol, controlled substances, or any substance that impairs judgment or performance while on the way to or at any job site;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(h)</span><span class="sub-clause-body">Wear appropriate attire and maintain a professional appearance at all job sites;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(i)</span><span class="sub-clause-body">Carry and use appropriate tools in a safe manner and in accordance with manufacturer guidelines;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(j)</span><span class="sub-clause-body">Use the AssembleAtEase Platform application and communications system as the designated channel for all job-related communications;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(k)</span><span class="sub-clause-body">Not take or retain photographs of customers' homes, possessions, or family members without their express permission.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">7.2</span>
        <span class="clause-body"><strong>Platform Communication and Payments.</strong> The Contractor shall use the Platform's official messaging system whenever available. After accepting an active job, the Platform may provide limited customer contact details for access, arrival, delay, or safety coordination. The Contractor may use those details only to perform that booking and must not retain them after the operational need ends, share personal accounts for solicitation, move the relationship off-platform, or solicit, accept, or request cash, Venmo, Zelle, or any other direct customer payment for a Platform booking.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">7.3</span>
        <span class="clause-body"><strong>Performance Metrics.</strong> The Contractor acknowledges that customers may submit ratings and written reviews following each job. The Company uses performance metrics including average customer rating, job completion rate, acceptance rate, and response time to determine the Contractor's tier classification and dispatch priority. Poor performance metrics may result in fewer job offers, tier demotion, suspension, or termination of this Agreement.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">7.4</span>
        <span class="clause-body"><strong>Review Integrity.</strong> Ratings and reviews must reflect each customer&rsquo;s honest experience. The Contractor may ask any customer to leave a review through the Company&rsquo;s own review request. A violation of this Section 7.4 may result in suspension or termination of this Agreement. The Contractor shall not, directly or through anyone else:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">Offer or give a customer money, a discount, extra work, or anything else of value in exchange for a review or rating;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">Ask only satisfied customers to leave a review, or steer a dissatisfied customer away from leaving one;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">Ask a customer to change or remove a review;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Write, post, or arrange reviews of the Contractor&rsquo;s own work or of the Company, under any name; or</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Discourage, pressure, or retaliate against a customer for an honest negative review.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">7.5</span>
        <span class="clause-body"><strong>Property Damage.</strong> The Contractor agrees to exercise reasonable professional care to avoid damage to customer property. The Contractor shall immediately report any property damage caused during a job to both the customer and the Company through the Platform. The Contractor shall cooperate fully with any Company investigation of property damage claims.</span>
      </div>
    </div>

    <!-- Section 8 -->
    <div class="ica-section" id="s8">
      <span class="section-number">Section 8</span>
      <h2>Customer Data and Privacy</h2>

      <div class="ica-clause">
        <span class="clause-num">8.1</span>
        <span class="clause-body">The Contractor acknowledges that in the course of performing services through the Platform, they will have access to customer personal information including, without limitation, names, home addresses, phone numbers, email addresses, and information about customers' residences and possessions ("Customer Data").</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">8.2</span>
        <span class="clause-body"><strong>Confidentiality Obligations.</strong> The Contractor agrees to treat all Customer Data as strictly confidential. The Contractor shall not:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">Use Customer Data for any purpose other than performing the assigned services;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">Disclose Customer Data to any third party for any reason;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">Retain Customer Data beyond what is necessary for the completion of the relevant job;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Use Customer Data to contact customers outside the Platform for any commercial, personal, or other purpose;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Use Customer Data to attempt to circumvent the Platform for direct business solicitation.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">8.3</span>
        <span class="clause-body">The Contractor agrees to comply with all applicable privacy and data protection laws, including the Texas Data Privacy and Security Act, with respect to any Customer Data accessed during the performance of services. The Contractor shall promptly notify the Company if they become aware of any unauthorized access to, disclosure of, or loss of Customer Data.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">8.4</span>
        <span class="clause-body">The Contractor's obligations regarding Customer Data shall survive the termination or expiration of this Agreement for a period of five (5) years.</span>
      </div>
    </div>

    <!-- Section 9 -->
    <div class="ica-section" id="s9">
      <span class="section-number">Section 9</span>
      <h2>Intellectual Property</h2>

      <div class="ica-clause">
        <span class="clause-num">9.1</span>
        <span class="clause-body">All work product, deliverables, and physical results produced by the Contractor for customers in connection with services performed under this Agreement shall be the property of the respective customer upon completion and full payment.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">9.2</span>
        <span class="clause-body">The Contractor grants the Company a non-exclusive, royalty-free, perpetual, worldwide license to use the Contractor's name, profile photo (if provided), ratings, reviews, and aggregated performance data generated through Platform activities for marketing, operational, and promotional purposes.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">9.3</span>
        <span class="clause-body">The Contractor shall not use the AssembleAtEase name, logo, brand marks, trademarks, trade dress, or any other proprietary intellectual property of the Company for any purpose without prior written authorization from the Company, except to identify themselves as a Platform-approved Contractor to customers in the course of performing assigned services.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">9.4</span>
        <span class="clause-body">All information, processes, systems, software, and technology provided by the Company in connection with the Platform are and shall remain the sole property of the Company. The Contractor acquires no ownership interest in any Company intellectual property through this Agreement.</span>
      </div>
    </div>

    <!-- Section 10 -->
    <div class="ica-section" id="s10">
      <span class="section-number">Section 10</span>
      <h2>Insurance and Liability</h2>

      <div class="ica-clause">
        <span class="clause-num">10.1</span>
        <span class="clause-body"><strong>Contractor's Insurance Responsibility.</strong> The Contractor shall maintain any insurance that applicable law or a license held under Section 2.6 requires for the services the Contractor performs, and is strongly encouraged to obtain and maintain, at their own expense, adequate general liability insurance covering property damage and personal injury claims arising from or related to the performance of services. The Contractor acknowledges that the Company does not provide workers' compensation, general liability, professional liability, or any other insurance coverage for the Contractor or any work performed by the Contractor.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">10.2</span>
        <span class="clause-body"><strong>Automobile Insurance.</strong> If the Contractor uses a motor vehicle in connection with performing services, the Contractor agrees to maintain valid automobile liability insurance meeting at least the minimum requirements of the State of Texas.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">10.3</span>
        <span class="clause-body"><strong>Liability for Damage.</strong> The Contractor is personally responsible and financially liable for any damage to customer property caused by the Contractor's negligence, carelessness, willful misconduct, or failure to perform services in a workmanlike manner. The Contractor agrees to cooperate with the Company's investigation of all property damage claims and to respond to such claims within forty-eight (48) hours of notification.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">10.4</span>
        <span class="clause-body"><strong>Limitation of Liability.</strong> To the maximum extent permitted by applicable law, the Company's total cumulative liability to the Contractor arising out of or related to this Agreement, regardless of the theory of liability, shall not exceed the total net compensation actually paid by the Company to the Contractor during the three (3) calendar months immediately preceding the event giving rise to the claim.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">10.5</span>
        <span class="clause-body"><strong>Consequential Damages.</strong> Neither party shall be liable to the other for any indirect, incidental, special, consequential, exemplary, or punitive damages, including lost profits or loss of business opportunity, arising out of or related to this Agreement, even if such party has been advised of the possibility of such damages.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">10.6</span>
        <span class="clause-body"><strong>Indemnification by Contractor.</strong> The Contractor agrees to indemnify, defend (at the Company's option), and hold harmless the Company, its owners, officers, directors, employees, agents, successors, and assigns from and against any and all claims, demands, lawsuits, damages, losses, liabilities, costs, and expenses (including reasonable attorneys' fees and court costs) arising out of or resulting from:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">The Contractor's performance of or failure to perform services under this Agreement;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">Any breach of this Agreement, representation, or warranty by the Contractor;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">The Contractor's negligence, gross negligence, willful misconduct, or fraud;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Any violation of applicable law, regulation, or third-party right by the Contractor;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Any claim by a government authority regarding the Contractor's tax obligations or employment classification.</span></div>
      </div>
    </div>

    <!-- Section 11 -->
    <div class="ica-section" id="s11">
      <span class="section-number">Section 11</span>
      <h2>Non-Solicitation</h2>

      <div class="ica-clause">
        <span class="clause-num">11.1</span>
        <span class="clause-body"><strong>Non-Solicitation of Customers.</strong> During the term of this Agreement and for a period of twelve (12) months following its termination or expiration for any reason, the Contractor agrees not to directly or indirectly solicit, accept, or perform any assembly, mounting, smart home, fitness, outdoor, or office service &mdash; or any other home-improvement, repair, handyman, remodeling, or home-maintenance service &mdash; for any customer, homeowner, property manager, landlord, or real-estate professional that was first introduced to the Contractor through the Platform, other than through the Platform itself and subject to the Platform's fees. This includes offering, advertising, or diverting such customers to any separate business the Contractor owns or works for.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">11.2</span>
        <span class="clause-body"><strong>Non-Solicitation of Easers.</strong> During the term of this Agreement and for a period of twelve (12) months following its termination, the Contractor agrees not to solicit, recruit, or induce any other Platform Contractor to terminate their relationship with the Company or to perform services competing with the Company's business.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">11.3</span>
        <span class="clause-body"><strong>Reasonable Limitation.</strong> This non-solicitation provision is expressly limited to customers introduced through the Platform and does not prohibit the Contractor from: (a) providing services to customers they independently knew and had a pre-existing business relationship with prior to joining the Platform; (b) advertising their services generally to the public through their own independent channels; or (c) accepting work from customers who independently contact the Contractor through channels entirely unrelated to the Platform after the applicable restriction period.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">11.4</span>
        <span class="clause-body"><strong>Remedies.</strong> The Contractor acknowledges that a violation of this Section would cause the Company irreparable harm for which monetary damages would be an inadequate remedy, and the Company shall be entitled to seek injunctive relief, specific performance, and any other legal or equitable remedy available, in addition to any damages.</span>
      </div>
    </div>

    <!-- Section 12 -->
    <div class="ica-section" id="s12">
      <span class="section-number">Section 12</span>
      <h2>Term and Termination</h2>

      <div class="ica-clause">
        <span class="clause-num">12.1</span>
        <span class="clause-body"><strong>Term.</strong> This Agreement is effective on the date of electronic acceptance and, unless sooner terminated in accordance with this Section, shall remain in effect continuously until terminated by either party.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">12.2</span>
        <span class="clause-body"><strong>Termination by Contractor.</strong> The Contractor may terminate this Agreement at any time by providing seven (7) days' prior written notice to the Company at service@assembleatease.com. The Contractor must complete all accepted and in-progress jobs prior to the effective date of termination or arrange for their reassignment through the Company.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">12.3</span>
        <span class="clause-body"><strong>Immediate Termination for Cause.</strong> The Company may terminate this Agreement immediately and without prior notice, effective upon the Company's delivery of written notice to the Contractor, for cause, including but not limited to any of the following events:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">Material violation of the Platform's Code of Conduct or quality standards;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">Material breach of any term of this Agreement;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">Fraud, dishonesty, misrepresentation, or intentional misconduct;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">Criminal arrest, charge, or conviction for any offense described in Section 6.2;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">Multiple credible customer complaints indicating a pattern of unprofessional, unsafe, or substandard conduct;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(f)</span><span class="sub-clause-body">Abandonment of accepted jobs without authorization on two or more occasions;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(g)</span><span class="sub-clause-body">Solicitation of customers or other Easers in violation of Section 11;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(h)</span><span class="sub-clause-body">Any other conduct that the Company reasonably determines poses a material risk to the safety of customers, the integrity of the Platform, or the Company's reputation.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">12.4</span>
        <span class="clause-body"><strong>Termination Without Cause.</strong> The Company may also terminate this Agreement without cause upon fourteen (14) days' prior written notice to the Contractor. No additional compensation beyond earned amounts for completed jobs shall be owed upon termination without cause.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">12.5</span>
        <span class="clause-body"><strong>Effect of Termination.</strong> Upon the effective date of termination: (a) the Contractor's access to the Platform will be deactivated; (b) the Company will pay all undisputed, earned compensation for fully completed jobs within fourteen (14) business days; (c) the Contractor's license to use the Company's intellectual property is immediately revoked; and (d) all provisions of this Agreement that by their nature should survive termination—including without limitation Sections 4 (Taxes), 8 (Privacy), 9 (IP), 10 (Liability), 11 (Non-Solicitation), 13 (Governing Law), and 14 (Miscellaneous)—shall survive and remain in full force and effect.</span>
      </div>
    </div>

    <!-- Section 13 -->
    <div class="ica-section" id="s13">
      <span class="section-number">Section 13</span>
      <h2>Disputes and Governing Law</h2>

      <div class="ica-clause">
        <span class="clause-num">13.1</span>
        <span class="clause-body"><strong>Governing Law.</strong> This Agreement shall be governed by, construed, and enforced in accordance with the laws of the State of Texas, without regard to its conflict of law principles or rules. The United Nations Convention on Contracts for the International Sale of Goods does not apply to this Agreement.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">13.2</span>
        <span class="clause-body"><strong>Exclusive Venue.</strong> Subject to the arbitration provision below, any legal action, proceeding, or claim arising out of or related to this Agreement that is not subject to arbitration shall be brought exclusively in the state or federal courts of competent jurisdiction located in Travis County, Texas. The parties irrevocably consent to the personal jurisdiction of such courts and waive any objection to venue in such courts, including any objection based on inconvenient forum.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">13.3</span>
        <span class="clause-body"><strong>Mandatory Informal Resolution.</strong> Before initiating any formal dispute resolution proceeding, the party asserting a claim must first provide written notice to the other party describing the dispute in reasonable detail and the relief sought. The parties agree to negotiate in good faith for a period of thirty (30) days following receipt of such notice before either party may initiate arbitration or litigation.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">13.4</span>
        <span class="clause-body"><strong>Binding Arbitration.</strong> Except for claims seeking injunctive or other equitable relief, any dispute, controversy, or claim arising out of or related to this Agreement, or the breach, termination, or validity thereof, that cannot be resolved informally pursuant to Section 13.3, shall be submitted to and resolved by binding arbitration. Such arbitration shall be conducted by a single arbitrator in Austin, Texas, in accordance with the Commercial Arbitration Rules of the American Arbitration Association in effect at the time the arbitration is initiated. The award rendered by the arbitrator shall be final, binding, and non-appealable, and judgment upon the award may be entered in any court of competent jurisdiction.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">13.5</span>
        <span class="clause-body"><strong>Arbitration Costs.</strong> Each party shall bear its own costs and attorneys' fees in connection with arbitration, unless the arbitrator determines that a party's position was frivolous or in bad faith, in which case the arbitrator may award reasonable attorneys' fees and costs to the prevailing party.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">13.6</span>
        <span class="clause-body"><strong>Class Action Waiver.</strong> The Contractor expressly waives any right to bring or participate in any class action lawsuit, class-wide arbitration, collective action, representative action, or multi-plaintiff proceeding against the Company. All claims must be brought on an individual basis only.</span>
      </div>
    </div>

    <!-- Section 14 -->
    <div class="ica-section" id="s14">
      <span class="section-number">Section 14</span>
      <h2>Miscellaneous Provisions</h2>

      <div class="ica-clause">
        <span class="clause-num">14.1</span>
        <span class="clause-body"><strong>Entire Agreement.</strong> This Agreement, together with the AssembleAtEase Terms of Service and Code of Conduct as published on the Platform and incorporated herein by reference, constitutes the entire and exclusive agreement between the parties with respect to the subject matter hereof. This Agreement supersedes all prior negotiations, discussions, agreements, representations, understandings, and warranties, whether written or oral, between the parties relating to the subject matter hereof.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.2</span>
        <span class="clause-body"><strong>Amendments.</strong> The Company may modify or update this Agreement upon thirty (30) days' prior written notice to active Contractors by email to the address on file. The Contractor's continued active use of the Platform, including acceptance of job offers, following the effective date of any modification constitutes acceptance of the modified Agreement. If the Contractor does not agree to any modification, the Contractor must cease using the Platform before the effective date and notify the Company in writing.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.3</span>
        <span class="clause-body"><strong>Severability.</strong> If any provision, clause, or portion of this Agreement is found by a court or arbitrator of competent jurisdiction to be invalid, illegal, or unenforceable, such provision shall be limited or eliminated to the minimum extent necessary, and the remainder of this Agreement shall continue in full force and effect as if such invalid or unenforceable provision had not been included.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.4</span>
        <span class="clause-body"><strong>No Waiver.</strong> No failure or delay by either party to exercise any right, power, or remedy under this Agreement shall operate as a waiver of that right, power, or remedy. No single or partial exercise of any right, power, or remedy shall preclude any other or further exercise of that or any other right, power, or remedy.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.5</span>
        <span class="clause-body"><strong>Notices.</strong> All formal notices, demands, and communications required or permitted under this Agreement shall be in writing and delivered by email. Notices to the Company shall be sent to service@assembleatease.com, to the attention of AssembleAtEase Operations. Notices to the Contractor shall be sent to the primary email address on file in the Contractor's Platform profile. Notices are deemed received one (1) business day after the email is transmitted, provided no delivery failure is received by the sender.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.6</span>
        <span class="clause-body"><strong>Assignment.</strong> The Contractor may not assign, transfer, delegate, or subcontract any of their rights, obligations, or duties under this Agreement without the prior written consent of the Company. The Company may freely assign this Agreement in connection with a merger, acquisition, reorganization, or sale of all or substantially all of its assets, without requiring the Contractor's consent.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.7</span>
        <span class="clause-body"><strong>Force Majeure.</strong> Neither party shall be liable for any failure or delay in performance due directly or indirectly to causes beyond their reasonable control, including acts of God, natural disasters, pandemic, epidemic, acts of government, war, terrorism, civil unrest, or Internet or power infrastructure failures, provided the affected party notifies the other promptly and uses commercially reasonable efforts to resume performance as soon as practicable.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.8</span>
        <span class="clause-body"><strong>Truthful Communications and Protected Activity.</strong> The Contractor must not knowingly make false statements of fact about the Company, customers, or other Contractors or unlawfully disclose confidential or personal information. Nothing in this Agreement prohibits an honest review or complaint; a good-faith report of safety, discrimination, harassment, wage, tax, fraud, or legal concerns; communication with an attorney, insurer, regulator, law-enforcement agency, or government body; participation in an investigation or legal proceeding; whistleblowing; or any other activity protected by law.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.9</span>
        <span class="clause-body"><strong>Headings.</strong> The section headings in this Agreement are for convenience of reference only and shall not affect the interpretation or construction of any provision hereof.</span>
      </div>

      <div class="ica-clause">
        <span class="clause-num">14.10</span>
        <span class="clause-body"><strong>Counterparts.</strong> This Agreement may be executed in one or more counterparts, each of which shall be deemed an original and all of which together shall constitute one and the same instrument. Electronic or digital execution is equally valid and binding.</span>
      </div>
    </div>

    <!-- Section 15 -->
    <div class="ica-section" id="s15">
      <span class="section-number">Section 15</span>
      <h2>Electronic Signature and Acceptance</h2>

      <div class="ica-clause">
        <span class="clause-num">15.1</span>
        <span class="clause-body"><strong>Electronic Signature Validity.</strong> The Contractor's act of checking the "I have read and agree to the Independent Contractor Agreement" box during the AssembleAtEase Easer application process, together with the timestamp and IP address recorded by the Platform's systems at the time of such acceptance, shall constitute a valid, binding, and enforceable electronic signature under:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">The Electronic Signatures in Global and National Commerce Act (E-SIGN Act), 15 U.S.C. § 7001 et seq.; and</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">The Texas Uniform Electronic Transactions Act (UETA), Tex. Bus. &amp; Com. Code §§ 322.001–322.021.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">15.2</span>
        <span class="clause-body"><strong>Acknowledgment of Terms.</strong> By electronically accepting this Agreement, the Contractor represents, warrants, and confirms that:</span>
      </div>
      <div style="margin-left:2rem;margin-bottom:1rem">
        <div class="sub-clause"><span class="sub-clause-letter">(a)</span><span class="sub-clause-body">They have read this entire Independent Contractor Agreement thoroughly and understand all of its terms and conditions;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(b)</span><span class="sub-clause-body">They agree to be legally bound by all terms and conditions set forth in this Agreement;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(c)</span><span class="sub-clause-body">They understand and acknowledge that this Agreement constitutes a binding legal contract between themselves and AssembleAtEase;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(d)</span><span class="sub-clause-body">They are at least eighteen (18) years of age and have the full legal capacity to enter into this Agreement;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(e)</span><span class="sub-clause-body">They are legally authorized to work in the United States;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(f)</span><span class="sub-clause-body">They understand they are entering into this relationship as an independent contractor, not as an employee of AssembleAtEase;</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(g)</span><span class="sub-clause-body">They had the opportunity to review this Agreement with an attorney of their choosing before accepting; and</span></div>
        <div class="sub-clause"><span class="sub-clause-letter">(h)</span><span class="sub-clause-body">They have not been induced, pressured, or coerced into accepting this Agreement and do so freely and voluntarily.</span></div>
      </div>

      <div class="ica-clause">
        <span class="clause-num">15.3</span>
        <span class="clause-body"><strong>Record Retention.</strong> The Company will retain a record of the Contractor's electronic acceptance, including the date, time, and IP address of acceptance, for the duration of the Agreement and for a period of seven (7) years following termination. The Contractor may request a copy of their acceptance record by contacting service@assembleatease.com.</span>
      </div>

      <hr />

      <p style="font-size:0.85rem;color:#64748b;line-height:1.7;margin:0"><em>If you have questions about this Agreement before signing, please contact us at <a href="mailto:service@assembleatease.com" style="color:#0099cc">service@assembleatease.com</a> or call <a href="tel:+19792325139" style="color:#0099cc">(979) 232-5139</a>. We recommend consulting with a licensed Texas attorney if you have legal questions about your rights and obligations as an independent contractor.</em></p>
    </div>

    <!-- Signature Block -->
    <div class="sig-block" id="accept">
      <h2>Acknowledgment &amp; Electronic Signature</h2>
      <p id="agreement-signature-copy">To accept this Agreement, return to the secure application or account-update workflow and check the required acknowledgment box. By doing so, you confirm all of the following:</p>
      <ul class="sig-checklist">
        <li><span class="sig-check">&#10003;</span> I have read this entire Independent Contractor Agreement and understand its terms.</li>
        <li><span class="sig-check">&#10003;</span> I agree to be legally bound by this Agreement as an independent contractor.</li>
        <li><span class="sig-check">&#10003;</span> I am at least 18 years old and legally authorized to work in the United States.</li>
        <li><span class="sig-check">&#10003;</span> I understand I am not an employee of AssembleAtEase and am not entitled to employee benefits.</li>
        <li><span class="sig-check">&#10003;</span> I am solely responsible for my own taxes, insurance, tools, and transportation.</li>
        <li><span class="sig-check">&#10003;</span> I accept the platform fee structure and payment terms described in Section 3.</li>
        <li><span class="sig-check">&#10003;</span> I acknowledge the application fee policy shown at submission, including any Founding Easer waiver if applicable.</li>
      </ul>
      <a href="/assembler/apply#contractor-agreement" class="sig-cta" id="agreement-sign-cta">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
        <span id="agreement-sign-label">Return to Application &amp; Sign</span>
      </a>
    </div>

    <p class="print-notice">Last updated: December 20, 2026. Material updates apply prospectively after notice and acceptance as required by law. Acceptance of the current version may be required before receiving new offers; already earned compensation is not forfeited. <a href="javascript:window.print()" style="color:#0099cc">Print this Agreement</a></p>

  </div><!-- /ica-doc -->
</div><!-- /ica-wrap -->

<script>
  (function () {
    if (new URLSearchParams(window.location.search).get('context') !== 'update') return;
    var homeLink = document.getElementById('agreement-home-link');
    var returnLink = document.getElementById('agreement-return-link');
    var returnLabel = document.getElementById('agreement-return-label');
    var signatureCopy = document.getElementById('agreement-signature-copy');
    var signCta = document.getElementById('agreement-sign-cta');
    var signLabel = document.getElementById('agreement-sign-label');
    if (homeLink) homeLink.href = '/assembler/';
    if (returnLink) returnLink.href = '/assembler/verify-identity';
    if (returnLabel) returnLabel.textContent = 'Back to Account Update';
    if (signatureCopy) signatureCopy.textContent = 'To acknowledge this updated Agreement for your existing Easer account, return to the secure account-update page and check the required acknowledgment box.';
    if (signCta) signCta.href = '/assembler/verify-identity';
    if (signLabel) signLabel.textContent = 'Return to Account Update';
  })();
</script>
</body>
</html>
$agreement_2026_12_20$,
   '83c647908ca1c32762ee86d8a9ab8db28682bfcfd0e4f72592b4af63304c1996',
   'Tips are charged by the Company and passed in full to the Contractor or Contractors on the job, divided on a crew job in proportion to each Contractor''s earnings for that job, recovered in the same proportion on a refund or chargeback, and are the Contractor''s income (3.13); review integrity (7.4); Property Damage renumbered 7.5; Optional Instant Payout moved from the signature checklist to 3.14, where the Company charges 1.5% of the balance the Contractor chooses to pay out instantly, measured before the fee (minimum $1.00), deducted from that balance and retained by the Company, shown before the Contractor confirms, with standard payouts at no cost. Contractors who signed 2026-10-18 keep standing until 30 days after they are emailed the update (14.2; api/_agreement-standing.js).',
   NOW(), NOW(), 'migration_143')
ON CONFLICT (document, version) DO UPDATE
   SET status = 'published',
       content = EXCLUDED.content,
       content_hash = EXCLUDED.content_hash,
       change_summary = EXCLUDED.change_summary,
       published_at = COALESCE(public.agreement_versions.published_at, EXCLUDED.published_at),
       effective_at = COALESCE(public.agreement_versions.effective_at, EXCLUDED.effective_at),
       updated_at = NOW();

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

SELECT version, status, content_hash, published_at
  FROM public.agreement_versions
 WHERE document = 'easer_agreement'
 ORDER BY published_at DESC NULLS LAST;
-- Expected: 2026-12-20 published (hash 83c647908ca1c32762ee86d8a9ab8db28682bfcfd0e4f72592b4af63304c1996), every other version superseded.

SELECT public.current_required_agreement_version() AS required_now;
-- Expected: 2026-12-20

SELECT version, source, COUNT(*) FROM public.agreement_acceptances
 WHERE document = 'easer_agreement' GROUP BY version, source ORDER BY version;
-- Expected: a 2026-10-18 backfill row for every Easer whose profile holds it.

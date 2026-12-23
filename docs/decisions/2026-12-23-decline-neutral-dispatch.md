# Decline-neutral dispatch and tiers (2026-12-23)

## What changed
- Dispatch score (`dispatchScore` in `api/booking/_dispatch-internal.js`): the acceptance-rate bonus (`acceptance_rate * 0.5`, up to 50 points) and the 200-point penalty for a decline in the last 2 hours are removed. The eligibility read no longer selects `acceptance_rate` or `last_dispatch_declined_at`.
- Declining an offer (`api/booking/decline-dispatch.js`) no longer writes `last_dispatch_declined_at` to the Easer's profile. The owner Easer detail no longer shows "Warning: declined an offer within the last 2 hours".
- Tiers (`deservedTier` in `api/cron/tier-check.js`, and the Pro Path in `api/assembler/tier-status.js` and `assembler/profile.html`): the 80% (Professional) and 85% (Elite Pro) acceptance gates are removed. Gates are now completed jobs, rating (from 5 reviews) and completion rate on accepted jobs, plus identity. The Pro Path no longer shows an acceptance line.
- Removed from `api/cron/tier-check.js`: the owner's chronic-decliner alert (under 50% acceptance) and the Easer coaching email (acceptance 50-70%). A copy of either still queued is stopped before sending (`RETIRED_NOTIFICATION_TYPES` in `api/_notification-retry-eligibility.js`).
- Tier emails to Easers: the grace and demotion emails name rating and completion rate, not acceptance.
- Guard: `scripts/test-decline-neutral-dispatch.mjs` (end of `test:launch:recent`). It fails 12 of its 15 checks against origin/main 34aa8833; the 3 that pass there are the rules that stay.

## Why
Worker classification is an existential risk for an independent-contractor marketplace. The 2026 DOL independent-contractor rule (91 FR 75646-75742, published 2026-11-23, effective 2027-01-22):
- 29 CFR 795.115(b)(2) (91 FR 75739): demotion "in a tiered rewards program tied to each worker's recorded acceptance rate" indicates employee status.
- 29 CFR 795.115(b)(3) (91 FR 75740): location monitoring while the app is engaged is neutral when workers can decline work without penalty. EASER-EN-ROUTE-LOCATION relies on that condition.

The citations come from the 2026-12-22 research recorded in the backlog (DISPATCH-DECLINE-CLASSIFICATION, EASER-EN-ROUTE-LOCATION). They were not re-checked against the Federal Register in this change.

## What stays
- The same booking is never offered again to an Easer who declined it, let it expire or already had it (`DISPATCH_HISTORY_EXCLUSION_STATUSES`). Other jobs are unaffected.
- Ranking on tier, distance, rating, completed jobs, fairness (time since the last job) and jobs already that day.
- Reliability strikes, which come only from accepted jobs: late and same-day cancellations, owner-confirmed no-shows, late arrivals, workmanship and damage. Each active strike costs `dispatchPenaltyPerStrike` points; 3 pause new jobs. No decline or unanswered offer is a strike (`STRIKE_EVENT_TYPES` in `api/_easer-reliability.js`).
- The owner alert on 2 or more confirmed no-shows.
- Going offline after offers for 3 different jobs in a row expire with no answer (`setOfflineIfUnanswered`, `api/cron/expire-offers.js`). It is availability, not a penalty: no score, tier or strike effect; a decline resets the count; the Easer goes online again with one tap.
- Acceptance rate as information for the owner: `tier-check` still stores `profiles.acceptance_rate`, the owner's Easer detail shows the 30-day and all-time counts, and Dispatch health reports market-wide offer acceptance. Nothing in tiers, dispatch, alerts or Easer emails reads it.
- The owner's inactivity notice (`api/_easer-inactivity.js`, agreement 12.4): owner-sent, 14 days' notice, based on an unsigned agreement, no accepted jobs and being offline, never on declines. Listed for General Counsel in AGREEMENT-TIER-CRITERIA.

## Not changed here
- The contractor agreement (`assembler/contractor-agreement.html`, a critical module) still says, in 2.2: "However, a sustained pattern of declining job offers will negatively affect the Contractor's dispatch priority score and tier status on the Platform, potentially resulting in fewer or no job opportunities." and in 7.3: "The Company uses performance metrics including average customer rating, job completion rate, acceptance rate, and response time to determine the Contractor's tier classification and dispatch priority." Backlog AGREEMENT-TIER-CRITERIA (P1) updates both at the next agreement version.
- `CLAUDE.md` still lists acceptance rate among the dispatch inputs (Dispatch Engine section, step 1: "Eligible Easers are scored by tier, distance (nearer first), rating, fairness, and acceptance rate."). It is the instruction file; the owner updates it.
- No migration. `last_dispatch_declined_at`, `acceptance_alert_at` and `coaching_email_at` stay on `profiles`, no longer written.

## Owner approval
2026-12-23. Asked: "remove the decline penalty and the acceptance-rate requirements from dispatch and tiers, keeping ranking on completed-job reliability". Answered: "just do what you have to please".

## Rollback
Revert the commit. No migration or data change to undo.

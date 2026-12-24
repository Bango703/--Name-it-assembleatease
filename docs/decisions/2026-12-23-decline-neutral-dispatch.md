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
- 29 CFR 795.115(b)(2) (91 FR 75739): a delivery worker "is penalized if she fails to accept a certain percentage of offered delivery orders through demotion in a tiered rewards program tied to each worker's recorded acceptance rate, and such demotion results in the loss of preferred delivery orders." The application: the platform is "pressuring her to accept deliveries using a coercive rewards program", which indicates employee status.
- 29 CFR 795.115(b)(3) (91 FR 75739-75740): a worker who can "decline delivery opportunities without consequence" is an independent contractor even though the app "remotely monitors the individual's locations while the application is engaged" and closes accounts with too many cancelled accepted deliveries; the application calls that closure "a quality control measure". EASER-EN-ROUTE-LOCATION relies on the first condition; strikes on accepted jobs rely on the second.

Checked 2026-12-23 against the Federal Register text: FR Doc 2026-23777, 91 FR 75646-75742, https://www.federalregister.gov/documents/2026/11/23/2026-23777/employee-or-independent-contractor-status-under-the-fair-labor-standards-act-family-and-medical (quotations above are verbatim; the (b)(2) example is on page 75739, and (b)(3) starts on 75739 and ends on 75740).

## What stays
- The same booking is never offered again to an Easer who declined it, let it expire or already had it (`DISPATCH_HISTORY_EXCLUSION_STATUSES`). Other jobs are unaffected.
- Ranking on tier (with a lower score for a Starter Easer on a job over $200), membership (inactive while Easer membership is off), distance, rating, completed jobs, fairness (time since the last job) and jobs already that day.
- Reliability strikes, which come only from accepted jobs: late and same-day cancellations, owner-confirmed no-shows, late arrivals, workmanship and damage. Each active strike costs `dispatchPenaltyPerStrike` points; 3 pause new jobs. No decline or unanswered offer is a strike (`STRIKE_EVENT_TYPES` in `api/_easer-reliability.js`). 795.115(b)(3) treats consequences for cancelling accepted work as quality control.
- The owner alert on 2 or more confirmed no-shows.
- Going offline after offers for 3 different jobs in a row expire with no answer (`setOfflineIfUnanswered`, `api/cron/expire-offers.js`). It is availability, not a penalty: no score, tier or strike effect; a decline resets the count; the Easer goes online again with one tap.
- Acceptance rate as information for the owner: `tier-check` still stores `profiles.acceptance_rate`, the owner's Easer detail shows the 30-day and all-time counts, and Dispatch health reports market-wide offer acceptance. Nothing in tiers, dispatch, alerts or Easer emails reads it.
- The owner's inactivity notice (`api/_easer-inactivity.js`, agreement 12.4): owner-sent, 14 days' notice, then the owner may deactivate. Its reasons are an unsigned agreement, no accepted job since approval (`no_jobs`) or in 30 days (`no_recent_jobs`), and being offline (never a reason on its own). It does not read declines, but an Easer who stays online and declines every offer meets `no_jobs` or `no_recent_jobs`, so it is the one remaining path where declining can end in losing work. Listed for General Counsel in AGREEMENT-TIER-CRITERIA: decide whether those two reasons should apply only to an Easer who was offline or received no offers.

## Not changed here
- The contractor agreement (`assembler/contractor-agreement.html`, a critical module) still says, in 2.2: "However, a sustained pattern of declining job offers will negatively affect the Contractor's dispatch priority score and tier status on the Platform, potentially resulting in fewer or no job opportunities." and in 7.3: "The Company uses performance metrics including average customer rating, job completion rate, acceptance rate, and response time to determine the Contractor's tier classification and dispatch priority." Backlog AGREEMENT-TIER-CRITERIA (P1) updates both at the next agreement version.
- `CLAUDE.md` still lists acceptance rate among the dispatch inputs (Dispatch Engine section, step 1: "Eligible Easers are scored by tier, distance (nearer first), rating, fairness, and acceptance rate."). It is the instruction file; the owner updates it.
- No migration. `last_dispatch_declined_at`, `acceptance_alert_at` and `coaching_email_at` stay on `profiles`, no longer written.
- Ties. Without the acceptance terms, more Easers score the same, and a tie keeps the order the database returned them in. Fairness still adds up to 30 points for time since the last accepted job, so an Easer who declines every offer keeps those points while one who just accepted drops to 0. A tie-break that treats declining and accepting the same is backlog DISPATCH-TIE-BREAK (P2); it changes `_dispatch-internal.js` and needs the owner's Article 10 approval.

## Owner approval
2026-12-23. Asked: "remove the decline penalty and the acceptance-rate requirements from dispatch and tiers, keeping ranking on completed-job reliability". Answered: "just do what you have to please".

## Rollback
Revert the commit. No migration or data change to undo.
